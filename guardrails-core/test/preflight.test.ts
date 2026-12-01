import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../src/exec.js';
import { packageVersion } from '../src/package-root.js';
import {
  isRememberedPreflight,
  PREFLIGHT_ERROR_MARKER,
  PREFLIGHT_FAILED_MARKER,
  preflightErrorLine,
  preflightFailedCommand,
  preflightFailedLine,
  preflightKey,
  runPreflight,
  type PreflightOptions,
} from '../src/preflight.js';
import {
  loadPreflightPass,
  type PreflightPass,
  savePreflightPass,
  stateDirectory,
} from '../src/state-store.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-preflight-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });

interface Call {
  line: string;
  cwd: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
  input: string | undefined;
}

/**
 * A git and sh whose every answer is `answers[<command line prefix>]`, else a
 * success with no output. An array answers in turn. Records every call.
 */
function fakeExec(answers: Record<string, ExecResult | ExecResult[]>): {
  exec: Exec;
  calls: Call[];
} {
  const calls: Call[] = [];
  const exec: Exec = (command, args, options) => {
    const line = [command, ...args].join(' ');
    calls.push({
      line,
      cwd: options?.cwd,
      env: options?.env,
      input: options?.input,
    });
    const key = Object.keys(answers).find((prefix) => line.startsWith(prefix));
    const answer = key === undefined ? ok('') : answers[key];
    const result = Array.isArray(answer)
      ? (answer.shift() ?? ok(''))
      : (answer ?? ok(''));
    return Promise.resolve(result);
  };
  return { exec, calls };
}

/**
The git answers that make a fingerprint of `tree`.
*/
function fingerprinted(
  tree: string | string[] = 'tree1',
): Record<string, ExecResult | ExecResult[]> {
  return {
    'git rev-parse --git-path index': ok('.git/index\n'),
    'git write-tree': Array.isArray(tree)
      ? tree.map((each) => ok(`${each}\n`))
      : ok(`${tree}\n`),
    'git merge-base main HEAD': ok('base1\n'),
  };
}

const COMMANDS = ['npm run build', 'npm test'];

function hashOf(commands: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(commands)).digest('hex');
}

function keyFor(
  tree: string,
  commands: readonly string[] = COMMANDS,
): PreflightPass {
  return {
    fingerprint: `${tree}|${packageVersion()}`,
    commands: hashOf(commands),
    node: process.version,
  };
}

function options(
  exec: Exec,
  over: Partial<PreflightOptions> = {},
): PreflightOptions {
  return {
    exec,
    repoRoot: root,
    commands: COMMANDS,
    env: {},
    remember: true,
    ...over,
  };
}

function shLines(calls: readonly Call[]): string[] {
  return calls
    .filter((call) => call.line.startsWith('sh -c'))
    .map((call) => call.line);
}

function directory(): string {
  return stateDirectory(root);
}

describe('preflightKey (#243, #263)', () => {
  it('keys the tree, the command list and Node', async () => {
    const { exec } = fakeExec(fingerprinted());
    expect(await preflightKey(options(exec))).toEqual(keyFor('tree1'));
  });

  // #263: the commands build and test the working tree, so where the base
  // branch points has no bearing on their verdict. A key that held the
  // merge-base changed whenever a lagging local `main` fast-forwarded past
  // the branch's fork point, and the pre-push hook re-ran the whole preflight
  // on a tree it had just passed.
  it('never asks git about the base branch', async () => {
    const { exec, calls } = fakeExec(fingerprinted());
    await preflightKey(options(exec));
    expect(
      calls.filter(
        (call) =>
          call.line.startsWith('git merge-base') ||
          call.line.startsWith('git rev-parse --verify'),
      ),
    ).toEqual([]);
  });

  it('is undefined when the tree cannot be fingerprinted', async () => {
    const { exec } = fakeExec({});
    expect(await preflightKey(options(exec))).toBeUndefined();
  });
});

describe('isRememberedPreflight (#243)', () => {
  const key = {
    fingerprint: 'F',
    commands: 'C',
    node: 'v1',
  };

  it('matches a record with every field the same', () => {
    expect(isRememberedPreflight(key, { ...key })).toBe(true);
  });

  it.each([
    ['fingerprint', { ...key, fingerprint: 'G' }],
    ['commands', { ...key, commands: 'D' }],
    ['node', { ...key, node: 'v2' }],
  ])('misses a record whose %s differs', (_field, remembered) => {
    expect(isRememberedPreflight(key, remembered)).toBe(false);
  });

  it('misses when either side is absent', () => {
    expect(isRememberedPreflight(undefined, key)).toBe(false);
    expect(isRememberedPreflight(key, undefined)).toBe(false);
  });
});

describe('runPreflight: running the commands (#243)', () => {
  it('runs each command through sh, in order, from the root, with stdin closed', async () => {
    const { exec, calls } = fakeExec(fingerprinted());
    const environment = { MARK: 'yes' };
    const run = await runPreflight(options(exec, { env: environment }));
    expect(run).toEqual({ verdict: 'passed' });
    const ran = calls.filter((call) => call.line.startsWith('sh -c'));
    expect(ran).toEqual([
      {
        line: 'sh -c npm run build',
        cwd: root,
        env: environment,
        input: '',
      },
      { line: 'sh -c npm test', cwd: root, env: environment, input: '' },
    ]);
  });

  it('strips every GIT_* variable from the commands’ environment', async () => {
    const { exec, calls } = fakeExec(fingerprinted());
    await runPreflight(
      options(exec, {
        env: { MARK: 'yes', GIT_DIR: '/elsewhere/.git', GIT_INDEX_FILE: 'x' },
      }),
    );
    const environments = calls
      .filter((call) => call.line.startsWith('sh -c'))
      .map((call) => call.env);
    expect(environments).toEqual([{ MARK: 'yes' }, { MARK: 'yes' }]);
  });

  it('runs nothing, and asks git nothing, for an empty list', async () => {
    const { exec, calls } = fakeExec(fingerprinted());
    expect(await runPreflight(options(exec, { commands: [] }))).toEqual({
      verdict: 'empty',
    });
    expect(calls).toEqual([]);
  });

  it('stops at the first command that exits non-zero', async () => {
    const result = { stdout: 'built\n', stderr: 'boom\n', code: 2 };
    const { exec, calls } = fakeExec({
      ...fingerprinted(),
      'sh -c npm run build': result,
    });
    expect(await runPreflight(options(exec))).toEqual({
      verdict: 'failed',
      command: 'npm run build',
      result,
    });
    expect(shLines(calls)).toEqual(['sh -c npm run build']);
  });

  it('reads a command ended by a signal as an error, never a pass', async () => {
    const result: ExecResult = {
      stdout: '',
      stderr: '',
      code: 0,
      signal: 'SIGTERM',
    };
    const { exec, calls } = fakeExec({
      ...fingerprinted(),
      'sh -c npm run build': result,
    });
    expect(await runPreflight(options(exec))).toEqual({
      verdict: 'error',
      command: 'npm run build',
      result,
      why: 'was ended by SIGTERM before it finished',
    });
    expect(shLines(calls)).toEqual(['sh -c npm run build']);
  });

  it('reads a command that could not start as an error', async () => {
    const result: ExecResult = {
      stdout: '',
      stderr: 'spawn sh ENOENT',
      code: 1,
      spawnFailed: true,
    };
    const { exec } = fakeExec({
      ...fingerprinted(),
      'sh -c npm test': result,
    });
    expect(await runPreflight(options(exec))).toEqual({
      verdict: 'error',
      command: 'npm test',
      result,
      why: 'could not be started',
    });
  });
});

describe('runPreflight: the pass record (#243)', () => {
  it('writes the record once every command passed', async () => {
    const { exec } = fakeExec(fingerprinted());
    await runPreflight(options(exec));
    expect(loadPreflightPass(directory())).toEqual(keyFor('tree1'));
  });

  it('skips every command when the record matches', async () => {
    savePreflightPass(directory(), keyFor('tree1'));
    const { exec, calls } = fakeExec(fingerprinted());
    expect(await runPreflight(options(exec))).toEqual({
      verdict: 'remembered',
    });
    expect(shLines(calls)).toEqual([]);
  });

  // #263: ship's own preflight wrote this record; then another session
  // fast-forwarded the shared local `main`, which moved the merge-base. The
  // pre-push hook must still find the pass: HEAD's tree is the same.
  it('skips every command when only the merge-base moved since the pass', async () => {
    const before = fakeExec(fingerprinted());
    await runPreflight(options(before.exec));
    const { exec, calls } = fakeExec({
      ...fingerprinted(),
      'git merge-base main HEAD': ok('base2\n'),
      'git merge-base origin/main HEAD': ok('base2\n'),
    });
    expect(await runPreflight(options(exec))).toEqual({
      verdict: 'remembered',
    });
    expect(shLines(calls)).toEqual([]);
  });

  it('runs the commands despite a match when not asked to remember', async () => {
    savePreflightPass(directory(), keyFor('tree1'));
    const { exec, calls } = fakeExec(fingerprinted());
    expect(await runPreflight(options(exec, { remember: false }))).toEqual({
      verdict: 'passed',
    });
    expect(shLines(calls)).toHaveLength(2);
  });

  it.each([
    ['a different list', { commands: hashOf(['npm test']) }],
    ['a different tree', { fingerprint: `tree0|${packageVersion()}` }],
    ['a different Node', { node: 'v0.0.1' }],
    // A record written before #263 keyed the merge-base into the fingerprint.
    [
      'the old merge-base format',
      { fingerprint: `tree1|base1|${packageVersion()}` },
    ],
  ])('re-runs the commands for a record of %s', async (_label, over) => {
    savePreflightPass(directory(), { ...keyFor('tree1'), ...over });
    const { exec, calls } = fakeExec(fingerprinted());
    expect(await runPreflight(options(exec))).toEqual({ verdict: 'passed' });
    expect(shLines(calls)).toHaveLength(2);
    expect(loadPreflightPass(directory())).toEqual(keyFor('tree1'));
  });

  it('writes nothing when the tree changed while the commands ran', async () => {
    const { exec } = fakeExec(fingerprinted(['tree1', 'tree2']));
    expect(await runPreflight(options(exec))).toEqual({ verdict: 'passed' });
    expect(loadPreflightPass(directory())).toBeUndefined();
  });

  it('writes nothing when the tree after the run cannot be fingerprinted', async () => {
    const { exec } = fakeExec({
      ...fingerprinted(),
      'git rev-parse --git-path index': [ok('.git/index\n'), ok('')],
    });
    expect(await runPreflight(options(exec))).toEqual({ verdict: 'passed' });
    expect(loadPreflightPass(directory())).toBeUndefined();
  });

  it('writes nothing when a command failed', async () => {
    const { exec } = fakeExec({
      ...fingerprinted(),
      'sh -c npm test': { stdout: '', stderr: 'red', code: 1 },
    });
    await runPreflight(options(exec));
    expect(loadPreflightPass(directory())).toBeUndefined();
  });

  it('runs the commands and writes nothing when the tree has no fingerprint', async () => {
    const { exec, calls } = fakeExec({});
    expect(await runPreflight(options(exec))).toEqual({ verdict: 'passed' });
    expect(shLines(calls)).toHaveLength(2);
    expect(loadPreflightPass(directory())).toBeUndefined();
    // With no fingerprint before the run there is no key to confirm, so git
    // is not asked to fingerprint the tree a second time afterwards.
    expect(
      calls.filter((call) =>
        call.line.startsWith('git rev-parse --git-path index'),
      ),
    ).toHaveLength(1);
  });
});

describe('the preflight-failed line (#243)', () => {
  it('names the command after the marker', () => {
    expect(preflightFailedLine('npm test')).toBe(
      `${PREFLIGHT_FAILED_MARKER} "npm test" failed`,
    );
    expect(PREFLIGHT_FAILED_MARKER).toBe(
      'guardrails: push stopped — preflight',
    );
  });

  it('reads the command back, quotes and all', () => {
    const command = 'echo "a b" && npm test';
    expect(preflightFailedCommand(preflightFailedLine(command))).toBe(command);
  });

  it('keeps a command with a newline on one line, and reads it back', () => {
    const command = 'npm run build\nnpm test';
    const line = preflightFailedLine(command);
    expect(line).not.toContain('\n');
    expect(line).toBe(
      String.raw`${PREFLIGHT_FAILED_MARKER} "npm run build\nnpm test" failed`,
    );
    expect(preflightFailedCommand(line)).toBe(command);
  });

  it('reads back a command holding a double quote', () => {
    const command = 'echo "done';
    expect(preflightFailedLine(command)).toBe(
      String.raw`${PREFLIGHT_FAILED_MARKER} "echo \"done" failed`,
    );
    expect(preflightFailedCommand(preflightFailedLine(command))).toBe(command);
  });

  it('reads nothing out of a line whose command is not a JSON string', () => {
    expect(
      preflightFailedCommand(
        String.raw`${PREFLIGHT_FAILED_MARKER} "abc\" failed`,
      ),
    ).toBeUndefined();
    expect(
      preflightFailedCommand(`${PREFLIGHT_FAILED_MARKER} "a"b" failed`),
    ).toBeUndefined();
  });

  it('reads nothing out of JSON that is not a string', () => {
    expect(
      preflightFailedCommand(`${PREFLIGHT_FAILED_MARKER} 123 failed`),
    ).toBeUndefined();
    expect(
      preflightFailedCommand(`${PREFLIGHT_FAILED_MARKER} ["a"] failed`),
    ).toBeUndefined();
  });

  it('needs both the marker at the start and the failed ending', () => {
    const start = `${PREFLIGHT_FAILED_MARKER} `;
    expect(
      preflightFailedCommand(`${'x'.repeat(start.length)}"a" failed`),
    ).toBeUndefined();
    expect(preflightFailedCommand(`${start}"a" passed`)).toBeUndefined();
    expect(preflightFailedCommand(`${start}"a" failed`)).toBe('a');
  });

  it('reads nothing out of any other line', () => {
    expect(
      preflightFailedCommand('guardrails: push blocked — x'),
    ).toBeUndefined();
    expect(
      preflightFailedCommand(`  ${preflightFailedLine('npm test')}`),
    ).toBeUndefined();
  });
});

describe('the preflight error line (#243)', () => {
  it('names the command after a marker that is not the failed one', () => {
    expect(PREFLIGHT_ERROR_MARKER).toBe(
      'guardrails: push stopped — no preflight verdict from',
    );
    expect(preflightErrorLine('npm\ntest')).toBe(
      String.raw`${PREFLIGHT_ERROR_MARKER} "npm\ntest"`,
    );
    expect(preflightErrorLine('npm test')).not.toContain(
      PREFLIGHT_FAILED_MARKER,
    );
  });
});
