import {
  appendFileSync,
  mkdirSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import type { Exec, ExecResult } from '../src/exec.js';
import { HOLD_CAP_MARKER, holdCapLine } from '../src/hold-cap.js';
import { isRecord } from '../src/is-record.js';
import { answerGitHub, included } from './github-fixture.js';
import { preflightErrorLine, preflightFailedLine } from '../src/preflight.js';
import { parseRuns } from '../src/run-log.js';
import {
  LOCK_TIMEOUT_MARKER,
  NOT_INSTALLED_MARKER,
  classifyPushFailure,
  gateFailures,
  ship,
  SHIP_POINTER_MARKER,
  type ShipOptions,
  type ShipStatus,
  shipSummary,
  writeShipStatus,
} from '../src/ship.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-ship-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });
const failed = (stderr: string, code = 1): ExecResult => ({
  stdout: '',
  stderr,
  code,
});

const PULLS = 'gh api --include repos/{owner}/{repo}/pulls';
const OPEN_PULLS = `${PULLS}?state=open`;
const CHECKS =
  'gh api --include repos/{owner}/{repo}/commits/abc123/check-runs';
const RUNS = 'gh api --include repos/{owner}/{repo}/actions/runs';

/**
How long a green outcome waits for CI to register all it will.
*/
const REGISTRATION = Array.from({ length: 8 }, () => 15_000);

/**
How long ship waits between the tries of a read GitHub keeps failing.
*/
const RETRIES = [60_000, 120_000, 240_000, 480_000];

/**
Whether a command line opens a pull request, by either route.
*/
const isCreate = (line: string) =>
  line.startsWith(`${PULLS} --method POST`) || line.startsWith('gh pr create');

/**
What ship reads when `gh auth status` says no.
*/
const REPOSITORY_READ = 'gh api repos/{owner}/{repo} --silent';

const PR_JSON = JSON.stringify([
  { number: 42, url: 'https://github.com/o/r/pull/42' },
]);

const NO_PULLS = ok('[]');

interface Call {
  line: string;
  cwd: string | undefined;
}

const cloneQuestions = (calls: Call[]) =>
  calls.filter((call) => call.line === 'git rev-parse --git-common-dir');

/**
A git + gh whose every answer is `answers[<command line prefix>]`, else a
success with no output. GitHub's REST API answers through its stand-in, by
the `GitHub …` keys. Records every call.
*/
function fakeExec(answers: Record<string, ExecResult | ExecResult[]>): {
  exec: Exec;
  calls: Call[];
} {
  const calls: Call[] = [];
  const exec: Exec = (command, args, options) => {
    const line = [command, ...args].join(' ');
    calls.push({ line, cwd: options?.cwd });
    if (calls.length > 2000) {
      // A wait that never ends would otherwise hang the suite.
      throw new Error('ship went on asking');
    }
    const gitHub = answerGitHub(line, answers);
    if (gitHub !== undefined) {
      return Promise.resolve(gitHub);
    }
    const key = Object.keys(answers).find((prefix) => line.startsWith(prefix));
    const answer = key === undefined ? ok('') : answers[key];
    const result = Array.isArray(answer)
      ? (answer.shift() ?? ok(''))
      : (answer ?? ok(''));
    return Promise.resolve(result);
  };
  return { exec, calls };
}

const HAPPY_CHECKS = JSON.stringify([
  { name: 'build', bucket: 'pass' },
  { name: 'lint', bucket: 'skipping' },
]);

const HAPPY: Record<string, ExecResult | ExecResult[]> = {
  'git config --get core.sshCommand': failed(''),
  'git rev-parse --abbrev-ref HEAD': ok('feat/x\n'),
  'GitHub open pulls': ok(PR_JSON),
  'GitHub checks': ok(HAPPY_CHECKS),
  'GitHub runs': ok('[]'),
  'git rev-parse HEAD': ok('abc123\n'),
  'git ls-remote': ok('abc123\trefs/heads/feat/x\n'),
};

/**
The push gate every test ship runs, and the command line it shows up as.
*/
const PUSH_GATE = { command: 'node', args: ['cli.mjs', 'gate', '--mode=push'] };
const GATE_LINE = 'node cli.mjs gate --mode=push';

function options(exec: Exec, over: Partial<ShipOptions> = {}): ShipOptions {
  return {
    exec,
    repoRoot: root,
    baseBranch: 'main',
    pushGate: PUSH_GATE,
    now: () => new Date('2026-10-12T12:00:00.000Z'),
    delay: () => Promise.resolve(),
    ...over,
  };
}

describe('ship: gh is checked before anything is pushed', () => {
  it('stops before pushing when gh is not installed', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'gh auth status': {
        stdout: '',
        stderr: 'spawn gh ENOENT',
        code: 1,
        spawnFailed: true,
      },
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).toContain('gh (GitHub CLI) is not installed');
    expect(calls.some((call) => call.line.startsWith('git push'))).toBe(false);
  });

  it('stops before pushing when gh is not logged in', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'gh auth status': failed('You are not logged into any GitHub hosts.'),
      [REPOSITORY_READ]: failed('HTTP 401: Bad credentials'),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).toContain('gh auth login');
    expect(status.tail).toContain('You are not logged into any GitHub hosts.');
    expect(calls.some((call) => call.line.startsWith('git push'))).toBe(false);
  });

  it('ships when gh auth status says no but gh can read the repository', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'gh auth status': failed('The token in GH_TOKEN is invalid.'),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({ state: 'green', warnings: [] });
    const read = indexOf(calls, REPOSITORY_READ);
    expect(calls[read]?.cwd).toBe(root);
    expect(read).toBeGreaterThan(indexOf(calls, 'gh auth status'));
    expect(read).toBeLessThan(indexOf(calls, 'git push'));
  });

  it('stops before pushing when the read of the repository was killed', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'gh auth status': failed('The token in GH_TOKEN is invalid.'),
      [REPOSITORY_READ]: { ...ok(''), signal: 'SIGTERM' },
    });
    const status = await ship(options(exec));
    expect(status.tail).toContain('gh is not logged in');
    expect(indexOf(calls, 'git push')).toBe(-1);
  });

  it('does not read the repository when gh auth status passes', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec));
    expect(indexOf(calls, REPOSITORY_READ)).toBe(-1);
  });

  it('asks gh in the repository it ships', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec));
    const asked = calls.find((call) => call.line === 'gh auth status');
    expect(asked?.cwd).toBe(root);
    expect(
      calls.findIndex((call) => call.line === 'gh auth status'),
    ).toBeLessThan(calls.findIndex((call) => call.line.startsWith('git push')));
  });
});

describe('ship: the body file is checked before anything is pushed', () => {
  it('stops before pushing when the body file does not exist', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const missing = path.join(root, 'missing.md');
    const status = await ship(options(exec, { bodyFile: missing }));
    expect(status).toMatchObject({ state: 'error', pr: null, url: null });
    expect(status.tail).toBe(
      `guardrails ship: --body-file ${missing} does not exist (or is not ` +
        'readable). Nothing was pushed.',
    );
    expect(calls.some((call) => call.line.startsWith('git push'))).toBe(false);
  });

  it('pushes as before when the body file is readable', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const body = path.join(root, 'pr.md');
    writeFileSync(body, 'the body\n');
    const status = await ship(options(exec, { bodyFile: body }));
    expect(status.state).toBe('green');
    expect(calls.map((call) => call.line)).toContain('git push -u origin HEAD');
  });

  it('checks gh before the body file', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'gh auth status': failed('You are not logged into any GitHub hosts.'),
      [REPOSITORY_READ]: failed('HTTP 401: Bad credentials'),
    });
    const missing = path.join(root, 'missing.md');
    const status = await ship(options(exec, { bodyFile: missing }));
    expect(status.tail).toContain('gh auth login');
  });
});

async function stateOf(exec: Exec): Promise<string> {
  const status = await ship(options(exec));
  return status.state;
}

/**
Where the first call starting with `prefix` falls among `calls`; -1 if none.
*/
function indexOf(calls: readonly Call[], prefix: string): number {
  return calls.findIndex((call) => call.line.startsWith(prefix));
}

describe('ship: the push gate runs before git push (#204)', () => {
  it('runs the gate after everything asked before the push, and before it', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec));
    const gate = indexOf(calls, GATE_LINE);
    expect(gate).toBeGreaterThan(indexOf(calls, 'gh auth status'));
    expect(gate).toBeGreaterThan(indexOf(calls, 'git rev-parse HEAD'));
    expect(gate).toBeGreaterThan(
      indexOf(calls, 'git merge-base --is-ancestor'),
    );
    expect(gate).toBeLessThan(indexOf(calls, 'git push'));
  });

  it('runs the gate once, in the repository it ships', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec));
    const gates = calls.filter((call) => call.line === GATE_LINE);
    expect(gates).toEqual([{ line: GATE_LINE, cwd: root }]);
  });

  it('runs no gate when the prechecks stop the ship', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'gh auth status': failed('You are not logged into any GitHub hosts.'),
      [REPOSITORY_READ]: failed('HTTP 401: Bad credentials'),
    });
    await ship(options(exec));
    expect(indexOf(calls, GATE_LINE)).toBe(-1);
  });
});

describe('ship: the push gate decides before anything is pushed (#204)', () => {
  const BLOCK_TEXT =
    'src/a.ts:3 [no-console] Unexpected console statement. (eslint)\n';

  it('reports a blocked gate as gate-blocked and pushes nothing', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': NO_PULLS,
      [GATE_LINE]: failed(BLOCK_TEXT),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'gate-blocked',
      pr: null,
      url: null,
      failing: ['src/a.ts:3 no-console'],
    });
    expect(status.tail).toContain('src/a.ts:3 [no-console]');
    expect(indexOf(calls, 'git push')).toBe(-1);
    expect(calls.findIndex((call) => isCreate(call.line))).toBe(-1);
  });

  it('still names the PR the blocked branch already has', async () => {
    const { exec } = fakeExec({ ...HAPPY, [GATE_LINE]: failed(BLOCK_TEXT) });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'gate-blocked',
      pr: 42,
      url: 'https://github.com/o/r/pull/42',
    });
  });

  it('carries the pointer the gate printed, the last one, and null without one (#422)', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      [GATE_LINE]: [
        failed(
          `${BLOCK_TEXT}${SHIP_POINTER_MARKER} a test printed this\n` +
            `${SHIP_POINTER_MARKER} Spawn the fixer.\n` +
            `not ${SHIP_POINTER_MARKER} at the start\n`,
        ),
        failed(BLOCK_TEXT),
      ],
    });
    const pointed = await ship(options(exec));
    expect(pointed.pointer).toBe('Spawn the fixer.');
    const bare = await ship(options(exec));
    expect(bare.pointer).toBeNull();
  });

  it('reports a gate that gave up on the lock as lock-timeout', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      [GATE_LINE]: failed(`${LOCK_TIMEOUT_MARKER} after 10800s`, 75),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('lock-timeout');
    expect(status.tail).toContain(LOCK_TIMEOUT_MARKER);
    expect(indexOf(calls, 'git push')).toBe(-1);
  });

  it('never reads a killed gate as a pass, though it reports exit 0', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      [GATE_LINE]: { stdout: '', stderr: '', code: 0, signal: 'SIGTERM' },
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).toContain('SIGTERM');
    expect(status.tail).toContain('Nothing was pushed');
    expect(indexOf(calls, 'git push')).toBe(-1);
  });

  it('reports a gate that could not be started as an error', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      [GATE_LINE]: {
        stdout: '',
        stderr: 'spawn node ENOENT',
        code: 1,
        spawnFailed: true,
      },
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).toContain('could not be started');
    expect(status.tail).toContain('spawn node ENOENT');
    expect(indexOf(calls, 'git push')).toBe(-1);
  });

  it('reports any other gate exit as an error', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      [GATE_LINE]: failed('unknown flag', 2),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).toContain('exited 2');
    expect(status.tail).toContain('unknown flag');
    expect(indexOf(calls, 'git push')).toBe(-1);
  });
});

describe('ship: no push connection open while the gate waits (#204)', () => {
  const CACHED =
    'guardrails: push gate skipped — this exact tree already passed it ' +
    'against the same base (cached: true).\n';
  const DROPPED =
    'Connection to git.example.com closed by remote host.\n' +
    'fatal: the remote end hung up unexpectedly\n' +
    'error: failed to push some refs\n';
  const HOOK_BLOCK =
    'src/a.ts:3 [no-console] Unexpected console statement. (eslint)\n' +
    "guardrails: push blocked — resolve violations or run 'guardrails verify'.\n";

  it('gates, then pushes into the hook’s cached verdict, and ends green', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git push': { stdout: '', stderr: CACHED, code: 0 },
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('green');
    expect(indexOf(calls, GATE_LINE)).toBeLessThan(indexOf(calls, 'git push'));
    expect(pushesIn(calls)).toEqual(['git push -u origin HEAD']);
  });

  it('reports a blocked gate as gate-blocked, with no push to drop', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      [GATE_LINE]: failed(HOOK_BLOCK),
      'git push': failed(DROPPED, 128),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('gate-blocked');
    expect(status.failing).toEqual(['src/a.ts:3 no-console']);
    expect(pushesIn(calls)).toEqual([]);
  });

  it('reports gate-blocked when the hook re-gated, blocked and the connection dropped', async () => {
    // ship's pass record missed (the tree changed mid-ship): the hook's own
    // gate ran in full, blocked, and the remote closed the idle connection.
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed(`${HOOK_BLOCK}${DROPPED}`),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('gate-blocked');
    expect(status.failing).toEqual(['src/a.ts:3 no-console']);
    expect(status.tail).not.toContain('the push gate passed');
  });

  it('reports a dropped connection after a green gate as an error that says so', async () => {
    const { exec } = fakeExec({ ...HAPPY, 'git push': failed(DROPPED, 128) });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).toContain('closed by remote host');
    expect(status.tail).toContain(
      'guardrails ship: the push gate passed, but the connection to the ' +
        'remote dropped during the push',
    );
    expect(status.tail).toContain('the pass is remembered');
  });

  it.each([
    'Connection closed by 192.0.2.1 port 22',
    'Connection to git.example.com closed by 192.0.2.1 port 22',
    'Connection reset by peer',
    'ssh: connect to host git.example.com port 22: Connection timed out',
    'fatal: the remote end hung up unexpectedly',
    'client_loop: send disconnect: Broken pipe',
  ])('names the connection for %s', async (line) => {
    const { exec } = fakeExec({ ...HAPPY, 'git push': failed(line, 128) });
    const status = await ship(options(exec));
    expect(status.tail).toContain('the push gate passed');
  });

  it('adds no connection hint to a push refused for another reason', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed('remote: Permission to o/r.git denied.', 128),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).not.toContain('the push gate passed');
  });

  it('leaves a blank stream out of what a refused push printed', async () => {
    const refusal = 'remote: Permission to o/r.git denied.';
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': { stdout: ' \n', stderr: refusal, code: 128 },
    });
    const status = await ship(options(exec));
    expect(status.tail).toBe(refusal);
  });
});

describe('ship: HEAD does not move while the gate runs (#204)', () => {
  it('pushes nothing when HEAD moved under the gate', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git rev-parse HEAD': [ok('abc123\n'), ok('def456\n')],
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({ state: 'error', pr: 42 });
    expect(status.tail).toContain('HEAD moved from abc123 to def456');
    expect(status.tail).toContain('Nothing was pushed');
    expect(indexOf(calls, GATE_LINE)).toBeLessThan(
      calls.findLastIndex((call) => call.line === 'git rev-parse HEAD'),
    );
    expect(pushesIn(calls)).toEqual([]);
  });

  it('pushes nothing when HEAD cannot be read after the gate', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git rev-parse HEAD': [ok('abc123\n'), failed('fatal: bad object', 128)],
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail).toContain('fatal: bad object');
    expect(pushesIn(calls)).toEqual([]);
  });
});

describe('ship: a working tree that is not HEAD (#204)', () => {
  it.each([
    [ok(' M src/a.ts\n?? notes.txt\n'), '2 uncommitted'],
    [failed('fatal: index file corrupt', 128), 'could not tell'],
    [{ ...ok(''), signal: 'SIGTERM' }, 'could not tell'],
  ] as const)(
    'refuses an unverifiable push with %j',
    async (result, reason) => {
      const { exec, calls } = fakeExec({
        ...HAPPY,
        'git status --porcelain': result,
      });
      const status = await ship(options(exec));
      expect(status.state).toBe('preflight-failed');
      expect(status.tail).toContain(reason);
      expect(indexOf(calls, GATE_LINE)).toBe(-1);
      expect(indexOf(calls, 'git push')).toBe(-1);
    },
  );

  it('blocks an edit made while the gate ran', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git status --porcelain': [ok(''), ok('?? new.ts\n')],
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('preflight-failed');
    expect(status.tail).toContain('1 uncommitted');
    expect(indexOf(calls, GATE_LINE)).toBeGreaterThan(-1);
    expect(indexOf(calls, 'git push')).toBe(-1);
  });

  it.each<[string, string | undefined, ExecResult, string | undefined]>([
    [
      'GIT_SSH_COMMAND',
      undefined,
      failed(''),
      'ssh -o ServerAliveInterval=20 -o ServerAliveCountMax=30',
    ],
    ['GIT_SSH_COMMAND', 'ssh -i custom', failed(''), 'ssh -i custom'],
    ['GIT_SSH', 'custom-ssh', failed(''), undefined],
    ['GIT_SSH_VARIANT', 'plink', failed(''), undefined],
    ['GIT_SSH_COMMAND', undefined, ok('customSSH'), undefined],
    ['GIT_SSH_COMMAND', undefined, failed('invalid config'), undefined],
    [
      'GIT_SSH_COMMAND',
      undefined,
      { ...failed(''), signal: 'SIGTERM' },
      undefined,
    ],
  ])(
    'keeps SSH alive respecting %s=%s and Git config %j',
    async (key, value, configured, expected) => {
      vi.stubEnv('GIT_SSH_COMMAND', undefined);
      vi.stubEnv('GIT_SSH', undefined);
      vi.stubEnv('GIT_SSH_VARIANT', undefined);
      vi.stubEnv(key, value);
      const seen: (string | undefined)[] = [];
      const { exec } = fakeExec({
        ...HAPPY,
        'git config --get core.sshCommand': configured,
      });
      try {
        await ship(
          options((bin, args, options_) => {
            if (args[0] === 'push') seen.push(options_?.env?.GIT_SSH_COMMAND);
            return exec(bin, args, options_);
          }),
        );
        expect(seen).toEqual([expected]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('reads the SSH setting from the repository it pushes', async () => {
    vi.stubEnv('GIT_SSH_COMMAND', undefined);
    vi.stubEnv('GIT_SSH', undefined);
    vi.stubEnv('GIT_SSH_VARIANT', undefined);
    const { exec, calls } = fakeExec(HAPPY);
    try {
      await ship(options(exec));
      expect(
        calls.filter(
          (call) => call.line === 'git config --get core.sshCommand',
        ),
      ).toEqual([{ line: 'git config --get core.sshCommand', cwd: root }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('warns nothing about a clean tree', async () => {
    const { exec } = fakeExec(HAPPY);
    const status = await ship(options(exec));
    expect(status.warnings).toEqual([]);
  });
});

describe('gateFailures (#204)', () => {
  it('names each violation by file, line and rule', () => {
    expect(
      gateFailures(
        'src/a.ts:3 [no-console] Unexpected console. (eslint)\n' +
          'src/b.ts:? [ts/2322] Type mismatch (tsc)\n',
      ),
    ).toEqual(['src/a.ts:3 no-console', 'src/b.ts:? ts/2322']);
  });

  it('names each added suppression by file, line and kind', () => {
    expect(
      gateFailures('test/a.test.ts:12 added skipped-test: it.skip(\n'),
    ).toEqual(['test/a.test.ts:12 added skipped-test']);
  });

  it('reads a line number of several digits', () => {
    expect(
      gateFailures(
        'src/a.ts:123 [no-console] Unexpected console. (eslint)\n' +
          'test/a.test.ts:456 added skipped-test: it.skip(\n',
      ),
    ).toEqual([
      'src/a.ts:123 no-console',
      'test/a.test.ts:456 added skipped-test',
    ]);
  });

  it('ignores an added-suppression line that does not start at the line start', () => {
    expect(
      gateFailures('note test/a.test.ts:12 added skipped-test: it.skip(\n'),
    ).toEqual([]);
  });

  it('reads a violation whose message is cut off', () => {
    expect(gateFailures('src/a.ts:1 [no-console]')).toEqual([
      'src/a.ts:1 no-console',
    ]);
  });

  it('ignores every other line', () => {
    expect(
      gateFailures(
        'guardrails: 1 violation(s), 0 added suppression(s).\n' +
          '  src/a.ts:3 [indented] not at the start\n' +
          'error: failed to push some refs to origin\n' +
          'see https://example.com:443 [docs]\n',
      ),
    ).toEqual([]);
  });
});

describe('ship: the happy path', () => {
  it('pushes, finds the PR, watches its checks and reports green', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'green',
      branch: 'feat/x',
      pr: 42,
      url: 'https://github.com/o/r/pull/42',
      failing: [],
      finishedAt: '2026-10-12T12:00:00.000Z',
    });
    const lines = calls.map((call) => call.line);
    expect(lines).toContain('git push -u origin HEAD');
    expect(lines.some((line) => isCreate(line))).toBe(false);
    expect(calls.every((call) => call.cwd === root)).toBe(true);
  });

  it('runs the steps in order: push, then the PR, then its checks', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec));
    const index = (prefix: string) =>
      calls.findIndex((call) => call.line.startsWith(prefix));
    expect(index('git push')).toBeLessThan(index(OPEN_PULLS));
    expect(index(OPEN_PULLS)).toBeLessThan(index(CHECKS));
    // A run that starts while the checks are read must still be seen.
    expect(index(CHECKS)).toBeLessThan(index(RUNS));
  });

  it('keeps the tail of a long list of checks', async () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({
      name: `check ${String(index)}`,
      bucket: 'pass',
    }));
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': ok(JSON.stringify(rows)),
    });
    const status = await ship(options(exec));
    const tail = status.tail.split('\n');
    expect(tail).toHaveLength(40);
    expect(tail[0]).toBe('check 20\tpass');
    expect(tail.at(-1)).toBe('check 59\tpass');
  });
});

describe('ship: finding or creating the pull request', () => {
  it('creates one from the only commit when none exists', async () => {
    const { status, opened } = await openedWith({}, { subject: 'fix: it' });
    expect(status).toMatchObject({ state: 'green', pr: 42, warnings: [] });
    expect(opened).toEqual({
      title: 'fix: it',
      head: 'fix/w13-sec',
      base: 'main',
      body: 'why it was wrong',
    });
  });

  it('lists the commits, oldest first, when there are several', async () => {
    const { opened, lines } = await openedWith(
      {},
      { subject: 'fix: two', subjects: 'fix: one\nfix: two\n' },
    );
    expect(opened.body).toBe('- fix: one\n- fix: two');
    expect(lines).toContain('git log --reverse --format=%s origin/main..HEAD');
  });

  it('names the owner of the fork it pushed to', async () => {
    const { exec, calls } = fakeExec({
      ...newPr(),
      'git remote get-url --push origin': ok('git@github.com:me/r.git\n'),
    });
    await ship(options(exec));
    const lines = calls.map((call) => call.line);
    expect(openedBy(lines.find((line) => isCreate(line)) ?? '').head).toBe(
      'me:feat/x',
    );
    expect(lines.some((line) => line.includes('head=me:feat%2Fx'))).toBe(true);
  });

  it.each([
    [true, 'merged'],
    [false, 'closed'],
  ])(
    'opens a new one, and says so, when the last was closed (merged: %s)',
    async (isMerged, word) => {
      const { exec, calls } = fakeExec({
        ...newPr(),
        'GitHub closed pulls': ok(
          JSON.stringify([
            { number: 41, url: 'u41', isMerged },
            { number: 40, url: 'u40' },
          ]),
        ),
      });
      const status = await ship(options(exec));
      expect(status).toMatchObject({ state: 'green', pr: 42 });
      expect(calls.some((call) => isCreate(call.line))).toBe(true);
      expect(status.warnings).toEqual([
        `feat/x's earlier pull request #41 is ${word}, so ship opened a new one`,
      ]);
    },
  );

  it('says when it cannot tell whether there was an earlier one', async () => {
    const { exec } = fakeExec({
      ...newPr(),
      'GitHub closed pulls': failed('HTTP 502: Bad Gateway'),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('green');
    expect(status.warnings).toEqual([
      'could not tell whether feat/x had an earlier pull request: ' +
        'HTTP 502: Bad Gateway',
    ]);
  });

  it('uses the one GitHub opened when its answer to the create was lost', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': [NO_PULLS, ok(PR_JSON)],
      'GitHub new pull': failed('connection reset'),
    });
    expect(await ship(options(exec))).toMatchObject({
      state: 'green',
      pr: 42,
    });
  });

  // #262: a gate that ran before the PR existed remembered "no PR" for this
  // branch, and kept answering with the configured base for an hour after
  // ship opened one against another.
  it('remembers the base it opened the pull request against (#262)', async () => {
    const remembered: [string, string][] = [];
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': [NO_PULLS, ok(PR_JSON)],
    });
    await ship(
      options(exec, {
        baseBranch: 'feat/parent',
        rememberBase: (branch, base) => {
          remembered.push([branch, base]);
        },
      }),
    );
    expect(remembered).toEqual([['feat/x', 'feat/parent']]);
  });

  it('remembers nothing when the pull request already existed (#262)', async () => {
    const remembered: [string, string][] = [];
    const { exec } = fakeExec(HAPPY);
    await ship(
      options(exec, {
        rememberBase: (branch, base) => {
          remembered.push([branch, base]);
        },
      }),
    );
    expect(remembered).toEqual([]);
  });

  it('creates one from a body file, titled by the last commit', async () => {
    const { opened, cwds } = await openedWith(
      {},
      { body: 'the body\n', subject: 'fix: the thing' },
    );
    expect(opened).toMatchObject({
      title: 'fix: the thing',
      base: 'main',
      body: 'the body\n',
    });
    expect(new Set(cwds)).toEqual(new Set([root]));
  });

  it('is an error when the pull request cannot be created', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': NO_PULLS,
      'GitHub new pull': failed('gh: Validation Failed (HTTP 422)'),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({ state: 'error', pr: null, url: null });
    expect(status.tail).toBe(
      'gh: Validation Failed (HTTP 422)\nguardrails ship: stopped at ' +
        '`gh api repos/{owner}/{repo}/pulls --method POST`.',
    );
  });

  it('is an error when GitHub answers the create with no pull request', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': NO_PULLS,
      'GitHub new pull': ok('null'),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({ state: 'error', pr: null });
    expect(status.tail).toBe(
      'GitHub answered with no pull request\nguardrails ship: stopped at ' +
        '`gh api repos/{owner}/{repo}/pulls --method POST`.',
    );
  });

  it.each([
    ['a number that is not a number', { number: '42', url: 'u' }],
    ['a url that is not a string', { number: 42, url: 7 }],
    ['a blank base', { number: 42, url: 'u', base: ' ' }],
    ['no row at all', null],
  ])(
    'opens none when GitHub lists one with %s: it may be the open one',
    async (_label, row) => {
      const { exec, calls } = fakeExec({
        ...HAPPY,
        'GitHub open pulls': ok(JSON.stringify([row])),
      });
      const status = await ship(options(exec));
      expect(status).toMatchObject({ state: 'error', pr: null });
      expect(status.tail).toBe(
        'GitHub listed a pull request that cannot be read\nguardrails ship: ' +
          'stopped at `gh api repos/{owner}/{repo}/pulls`.',
      );
      expect(calls.some((call) => isCreate(call.line))).toBe(false);
    },
  );
});

/**
A branch with no PR yet, which gh opens; fresh per test because fakeExec consumes the list.
*/
function newPr(): Record<string, ExecResult | ExecResult[]> {
  return {
    ...HAPPY,
    'GitHub open pulls': [NO_PULLS, ok(PR_JSON)],
  };
}

/**
The pull request a REST create asks for.
*/
function openedBy(line: string): {
  title: string;
  head: string;
  base: string;
  body: string;
} {
  const fields =
    / --raw-field title=(.*) --raw-field head=(\S+) --raw-field base=(\S+) --raw-field body=(.*)$/s.exec(
      line,
    );
  const [, title = '', head = '', base = '', body = ''] = fields ?? [];
  return { title, head, base, body };
}

/**
What ship opens a new pull request with, given `over` and a body file
holding `body` (none when `body` is undefined). The commit log answers
`subject`, and the branch is `branch`.
*/
async function openedWith(
  over: Partial<ShipOptions>,
  {
    body,
    subject = 'docs(designs): records the answers',
    subjects = `${subject}\n`,
    branch = 'fix/w13-sec',
  }: {
    body?: string;
    subject?: string;
    subjects?: string;
    branch?: string;
  } = {},
): Promise<{
  opened: { title: string; head: string; base: string; body: string };
  status: ShipStatus;
  logged: boolean;
  lines: string[];
  cwds: (string | undefined)[];
}> {
  const { exec, calls } = fakeExec({
    ...newPr(),
    'git rev-parse --abbrev-ref HEAD': ok(`${branch}\n`),
    'git ls-remote': ok(`abc123\trefs/heads/${branch}\n`),
    'git log -1 --format=%s': ok(`${subject}\n`),
    'git log -1 --format=%b': ok('why it was wrong\n'),
    'git log --reverse': ok(subjects),
  });
  const bodyFile = path.join(root, 'pr.md');
  if (body !== undefined) {
    writeFileSync(bodyFile, body);
  }
  const status = await ship(
    options(exec, body === undefined ? over : { bodyFile, ...over }),
  );
  const lines = calls.map((call) => call.line);
  return {
    opened: openedBy(lines.find((line) => isCreate(line)) ?? ''),
    status,
    logged: lines.includes('git log -1 --format=%s'),
    lines,
    cwds: calls.map((call) => call.cwd),
  };
}

describe('ship: the title a new pull request opens with (#175)', () => {
  it('uses --title as given, without reading the commit log', async () => {
    const opened = await openedWith(
      { title: 'fix(ship): the real change' },
      { body: 'the body\n' },
    );
    expect(opened.opened).toMatchObject({
      title: 'fix(ship): the real change',
      body: 'the body\n',
    });
    expect(opened.logged).toBe(false);
    expect(opened.status.warnings).toEqual([]);
  });

  it('uses --title without a body file, making only the body from the commits', async () => {
    const opened = await openedWith({ title: 'fix: it' });
    expect(opened.opened).toMatchObject({
      title: 'fix: it',
      body: 'why it was wrong',
    });
    expect(opened.logged).toBe(false);
  });

  it.each(['', '  '])(
    'treats a blank --title (%j) as none given',
    async (title) => {
      const opened = await openedWith({ title });
      expect(opened.opened.title).toBe('docs(designs): records the answers');
    },
  );

  it('takes the title from a leading "# " line, and strips it from the body', async () => {
    const opened = await openedWith(
      {},
      { body: '# fix(ship): the real change \n\n\nthe body\n\n## Why\n' },
    );
    expect(opened.opened).toMatchObject({
      title: 'fix(ship): the real change',
      body: 'the body\n\n## Why\n',
    });
    expect(opened.logged).toBe(false);
    expect(opened.status.warnings).toEqual([]);
  });

  it.each([
    ['spaces around it', '#   spaced out  \nb\n', 'spaced out'],
    ['one character', '# x\nb\n', 'x'],
  ])('takes a title with %s', async (_label, body, title) => {
    const opened = await openedWith({}, { body });
    expect(opened.opened).toMatchObject({ title, body: 'b\n' });
  });

  it.each([
    ['only blank lines', '# t\n\n  ', ''],
    ['an indented first line', '# t\n\n    code\nmore', '    code\nmore'],
  ])('keeps a body of %s as written', async (_label, body, kept) => {
    const opened = await openedWith({}, { body });
    expect(opened.opened).toMatchObject({ title: 't', body: kept });
  });

  it('finds the title line past leading blank lines, and leaves an empty body', async () => {
    const opened = await openedWith({}, { body: '\n  \n# fix: only a title' });
    expect(opened.opened).toMatchObject({
      title: 'fix: only a title',
      body: '',
    });
  });

  it.each([
    ['a second-level heading', '## Summary\n\nthe body\n'],
    ['a hash with no space', '#175 is fixed\n'],
    ['a heading with no text', '#   \nthe body\n'],
    ['a heading after the first text', 'the body\n# Not the title\n'],
  ])('does not take a title from %s', async (_label, body) => {
    const opened = await openedWith({}, { body, subject: 'fix: from git' });
    expect(opened.opened).toMatchObject({ title: 'fix: from git', body });
  });

  it('takes no title from a heading in a commit that is the body', async () => {
    const { exec, calls } = fakeExec({
      ...newPr(),
      'git log -1 --format=%s': ok('feat: y\n'),
      'git log -1 --format=%b': ok('# A heading\ntext\n'),
      'git log --reverse': ok('feat: y\n'),
    });
    await ship(options(exec));
    const line = calls.find((call) => isCreate(call.line))?.line ?? '';
    expect(openedBy(line)).toMatchObject({
      title: 'feat: y',
      body: '# A heading\ntext',
    });
  });

  it('lets --title win over the title line, which is still stripped', async () => {
    const opened = await openedWith(
      { title: 'fix: the flag' },
      { body: '# fix: the line\nthe body\n' },
    );
    expect(opened.opened).toMatchObject({
      title: 'fix: the flag',
      body: 'the body\n',
    });
  });

  it('warns when the last commit titles a fix/ branch as docs', async () => {
    const opened = await openedWith({}, { body: 'the body\n' });
    expect(opened.status.warnings).toEqual([
      'PR #42 is titled by the last commit, "docs(designs): records the ' +
        'answers", whose type (docs) is not the branch\'s (fix): retitle it ' +
        'with gh pr edit 42 --title, and pass --title or start the body file ' +
        'with "# <title>" next time',
    ]);
  });

  it.each([
    ['fix/x', 'fix(ship): y'],
    ['feat/x', 'feat!: y'],
    ['feature/x', 'feat(a): y'],
    ['bugfix/x', 'fix: y'],
    ['hotfix/x', 'fix: y'],
    ['175-ship-title', 'docs: y'],
    ['drew/x', 'docs: y'],
    ['fix/x', 'Update the readme'],
    ['fix/x', 'docs y: not a type'],
    ['fix/x', 'a docs: y'],
    ['fix', 'docs: y'],
    ['a/fix/x', 'docs: y'],
    ['release.fix/x', 'docs: y'],
  ])(
    'does not warn for branch %s and last commit %j',
    async (branch, subject) => {
      const opened = await openedWith({}, { body: 'b\n', subject, branch });
      expect(opened.opened.title).toBe(subject);
      expect(opened.status.warnings).toEqual([]);
    },
  );

  it.each([
    ['feature/x', 'fix: y', 'feat', 'fix'],
    ['hotfix/x', 'test(ship): y', 'fix', 'test'],
    ['bugfix/x', 'docs: y', 'fix', 'docs'],
    ['docs/x', 'chore!: y', 'docs', 'chore'],
  ])(
    'warns for branch %s and last commit %j',
    async (branch, subject, wanted, found) => {
      const opened = await openedWith({}, { body: 'b\n', subject, branch });
      expect(opened.status.warnings).toHaveLength(1);
      expect(opened.status.warnings[0]).toContain(
        `whose type (${found}) is not the branch's (${wanted})`,
      );
    },
  );

  it.each([
    'feat',
    'fix',
    'docs',
    'test',
    'chore',
    'refactor',
    'perf',
    'build',
    'ci',
    'style',
    'revert',
  ])('compares a %s/ branch by its type', async (type) => {
    const other = type === 'docs' ? 'fix' : 'docs';
    const differs = await openedWith(
      {},
      { body: 'b\n', branch: `${type}/x`, subject: `${other}: y` },
    );
    expect(differs.status.warnings[0]).toContain(
      `whose type (${other}) is not the branch's (${type})`,
    );
    const agrees = await openedWith(
      {},
      { body: 'b\n', branch: `${other}/x`, subject: `${type}: y` },
    );
    expect(agrees.status.warnings[0]).toContain(
      `whose type (${type}) is not the branch's (${other})`,
    );
  });

  it('does not warn for a subject whose word is not a type', async () => {
    const opened = await openedWith({}, { body: 'b\n', subject: 'Note: y' });
    expect(opened.status.warnings).toEqual([]);
  });

  it('carries an attachment warning and the title warning together', async () => {
    const { exec } = fakeExec({
      ...newPr(),
      'git rev-parse --abbrev-ref HEAD': ok('fix/x\n'),
      'git ls-remote': ok('abc123\trefs/heads/fix/x\n'),
      'git log -1 --format=%s': ok('docs: y\n'),
      'gh pr create': failed('upload failed'),
    });
    const body = path.join(root, 'pr.md');
    writeFileSync(body, 'b\n');
    const status = await ship(
      options(exec, { bodyFile: body, attach: ['a.png'] }),
    );
    expect(status.warnings).toHaveLength(2);
    expect(status.warnings[0]).toBe('attachments not posted: upload failed');
    expect(status.warnings[1]).toContain('is titled by the last commit');
  });

  it('is an error, naming the file, when the body file is gone after the push', async () => {
    const body = path.join(root, 'pr.md');
    writeFileSync(body, '# fix: t\nb\n');
    const { exec: inner, calls } = fakeExec(newPr());
    const exec: Exec = (command, args, execOptions) => {
      if (args[0] === 'push') {
        rmSync(body);
      }
      return inner(command, args, execOptions);
    };
    const status = await ship(options(exec, { bodyFile: body }));
    expect(status).toMatchObject({ state: 'error', pr: null });
    expect(status.tail).toBe(
      `guardrails ship: --body-file ${body} could not be read after the ` +
        'push, so no pull request was opened. Restore it and ship again.',
    );
    expect(calls.some((call) => isCreate(call.line))).toBe(false);
  });

  it('changes nothing on a pull request that is already open', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const body = path.join(root, 'pr.md');
    writeFileSync(body, '# fix: new\nthe body\n');
    const status = await ship(options(exec, { bodyFile: body, title: 'x' }));
    const lines = calls.map((call) => call.line);
    expect(lines.some((line) => isCreate(line))).toBe(false);
    expect(lines.some((line) => line.startsWith('gh pr edit'))).toBe(false);
    expect(status.warnings).toEqual([]);
  });
});

describe('ship: attaching media to the pull request', () => {
  const ATTACH = ['/r/demo.mp4', '/r/after.png#The fixed state'];

  it('opens a new PR with the attachments', async () => {
    const { exec, calls } = fakeExec({
      ...newPr(),
      'git log -1 --format=%s': ok('feat: x\n'),
      'git log -1 --format=%b': ok('why\n'),
    });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status).toMatchObject({ state: 'green', warnings: [] });
    const lines = calls.map((call) => call.line);
    expect(lines).toContain(
      'gh pr create --base main --title feat: x --body why --attach /r/demo.mp4 --attach /r/after.png#The fixed state',
    );
    expect(lines.some((line) => line.startsWith(`${PULLS} --method`))).toBe(
      false,
    );
    expect(calls.some((call) => call.line.startsWith('gh pr comment'))).toBe(
      false,
    );
  });

  const GRAPHQL =
    'gh api graphql --raw-field query={rateLimit{remaining}} --silent';

  it.each<[string, ExecResult]>([
    ['refuses', failed('HTTP 403: GitHub GraphQL is not available')],
    ['is killed', { stdout: '', stderr: '', code: 0, signal: 'SIGTERM' }],
  ])(
    'stops before the gate and the push when GraphQL %s',
    async (_label, answer) => {
      const { exec, calls } = fakeExec({ ...HAPPY, [GRAPHQL]: answer });
      const status = await ship(options(exec, { attach: ATTACH }));
      expect(status).toMatchObject({ state: 'error', pr: null, warnings: [] });
      expect(status.tail).toBe(
        "guardrails ship: --attach needs GitHub's GraphQL API, and gh " +
          'cannot use it here (a Claude cloud session refuses it). Ship ' +
          'without --attach, or ship from another machine. Nothing was ' +
          `pushed.\n${answer.stderr}`.trimEnd(),
      );
      expect(indexOf(calls, GATE_LINE)).toBe(-1);
      expect(indexOf(calls, 'git push')).toBe(-1);
    },
  );

  it('asks nothing of GraphQL when there is nothing to attach', async () => {
    const { exec, calls } = fakeExec(newPr());
    await ship(options(exec));
    const lines = calls.map((call) => call.line);
    expect(lines).not.toContain(GRAPHQL);
    expect(lines.filter((line) => line.startsWith('gh pr'))).toEqual([]);
  });

  it('comments them once on a PR that is already open, before watching', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status).toMatchObject({ state: 'green', warnings: [] });
    const lines = calls.map((call) => call.line);
    const comments = lines.filter((line) => line.startsWith('gh pr comment'));
    expect(comments).toEqual([
      'gh pr comment 42 --attach /r/demo.mp4 --attach /r/after.png#The fixed state',
    ]);
    expect(lines.indexOf(comments[0] ?? '')).toBeLessThan(
      lines.findIndex((line) => line.startsWith(CHECKS)),
    );
  });

  it('keeps the CI outcome and warns when the comment fails', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'gh pr comment': failed('uploading demo.mp4\nHTTP 413: too large'),
    });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status.state).toBe('green');
    expect(status.warnings).toEqual([
      'attachments not posted: HTTP 413: too large',
    ]);
  });

  it('carries on with the PR gh opened even when an upload failed', async () => {
    const { exec } = fakeExec({
      ...newPr(),
      'gh pr create': failed('created\nfailed to upload demo.mp4'),
    });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status).toMatchObject({ state: 'green', pr: 42 });
    expect(status.warnings).toEqual([
      'attachments not posted: failed to upload demo.mp4',
    ]);
  });

  it('warns with the last line of gh output, not a blank or an earlier line', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'gh pr comment': failed('uploading\nretrying\nHTTP 500: boom\n'),
    });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status.warnings).toEqual(['attachments not posted: HTTP 500: boom']);
  });

  it('reports the read-back failure when gh opened the PR but it cannot be read', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': [NO_PULLS, failed('view broke')],
      'gh pr create': ok('https://github.com/o/r/pull/42'),
    });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status).toMatchObject({ state: 'error', pr: null });
    expect(status.tail).toBe(
      'view broke\nguardrails ship: stopped at `gh api ' +
        'repos/{owner}/{repo}/pulls`.',
    );
  });

  it('reports the create failure when an upload failed and the PR cannot be read', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': [NO_PULLS, failed('view broke')],
      'gh pr create': failed('upload exploded'),
    });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status).toMatchObject({ state: 'error', pr: null });
    expect(status.tail).toBe(
      'upload exploded\nguardrails ship: stopped at `gh pr create`.',
    );
  });

  it('is an error when gh said it opened one and GitHub lists none', async () => {
    const { exec } = fakeExec({ ...HAPPY, 'GitHub open pulls': NO_PULLS });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status).toMatchObject({ state: 'error', pr: null });
    expect(status.tail).toBe(
      'the new pull request could not be found\nguardrails ship: stopped at ' +
        '`gh pr create`.',
    );
  });

  it('carries no warnings when gh is unavailable or HEAD is not shippable', async () => {
    const unavailable = fakeExec({
      ...HAPPY,
      'gh auth status': failed('not logged in'),
      [REPOSITORY_READ]: failed('HTTP 401: Bad credentials'),
    });
    const notShippable = fakeExec({
      ...HAPPY,
      'git rev-parse --abbrev-ref HEAD': ok('main\n'),
    });
    for (const { exec } of [unavailable, notShippable]) {
      const status = await ship(options(exec, { attach: ATTACH }));
      expect(status.state).toBe('error');
      expect(status.warnings).toEqual([]);
    }
  });

  it('is still an error when a PR without attachments cannot be opened', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': NO_PULLS,
      'GitHub new pull': failed('HTTP 422'),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({ state: 'error', pr: null, warnings: [] });
  });

  it('posts nothing and warns nothing without --attach', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const status = await ship(options(exec));
    expect(status.warnings).toEqual([]);
    expect(calls.some((call) => call.line.startsWith('gh pr comment'))).toBe(
      false,
    );
  });

  it('warns nothing on a push that failed before any PR step', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git push': failed('fatal: no remote'),
    });
    const status = await ship(options(exec, { attach: ATTACH }));
    expect(status).toMatchObject({ state: 'error', warnings: [] });
    expect(calls.some((call) => call.line.startsWith('gh pr comment'))).toBe(
      false,
    );
  });
});

describe('ship: the branch', () => {
  it.each([
    ['a detached HEAD', ok('HEAD\n')],
    ['the base branch itself', ok('main\n')],
    ['no branch at all', failed('fatal: not a git repository', 128)],
  ])('refuses %s, before pushing anything', async (_label, answer) => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git rev-parse --abbrev-ref HEAD': answer,
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(calls.some((call) => call.line.startsWith('git push'))).toBe(false);
  });
});

describe('ship: a push that did not go through', () => {
  const GATE_BLOCK = failed(
    'src/a.ts:1 [no-console]\nguardrails: push blocked — resolve violations or run guardrails verify.\nerror: failed to push some refs',
  );

  it('reports the gate block, with the hook output', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': NO_PULLS,
      'git push': GATE_BLOCK,
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'gate-blocked',
      pr: null,
      url: null,
      failing: ['src/a.ts:1 no-console'],
    });
    expect(status.tail).toContain('src/a.ts:1 [no-console]');
    // A blocked push only looks the pull request up: it never opens one.
    const lines = calls.map((call) => call.line);
    expect(lines.some((line) => isCreate(line))).toBe(false);
    expect(lines.some((line) => line.startsWith(CHECKS))).toBe(false);
  });

  it('still names the PR the blocked branch already has', async () => {
    const { exec, calls } = fakeExec({ ...HAPPY, 'git push': GATE_BLOCK });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'gate-blocked',
      pr: 42,
      url: 'https://github.com/o/r/pull/42',
      failing: ['src/a.ts:1 no-console'],
    });
    expect(status.tail).toContain('src/a.ts:1 [no-console]');
    const view = calls.find((call) => call.line.startsWith(OPEN_PULLS));
    expect(view?.line).toBe(
      OPEN_PULLS + '&head={owner}:feat%2Fx&per_page=100&page=1',
    );
    expect(view?.cwd).toBe(root);
    expect(calls.some((call) => isCreate(call.line))).toBe(false);
  });

  it('keeps the push state and tail when the PR lookup fails', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': failed('HTTP 502: Bad Gateway'),
      'git push': failed(`${LOCK_TIMEOUT_MARKER} after 10800s`),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'lock-timeout',
      pr: null,
      url: null,
      tail: `${LOCK_TIMEOUT_MARKER} after 10800s`,
    });
  });

  it('ignores a lookup that printed something other than a PR', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': ok('not json'),
      'git push': GATE_BLOCK,
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'gate-blocked',
      pr: null,
      url: null,
    });
  });

  it('reports a lock timeout apart from a block', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed(`${LOCK_TIMEOUT_MARKER} after 10800s\nerror: failed`),
    });
    expect(await stateOf(exec)).toBe('lock-timeout');
  });

  it('reports any other failure as an error', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed('! [rejected] HEAD -> feat/x (non-fast-forward)'),
    });
    expect(await stateOf(exec)).toBe('error');
  });
});

/**
Ship `feat/x` as PR 42 over `HAPPY` plus `answers`, recording each wait.
*/
async function shipped(
  answers: Record<string, ExecResult | ExecResult[]>,
): Promise<{ status: ShipStatus; delays: number[]; calls: Call[] }> {
  const delays: number[] = [];
  const { exec, calls } = fakeExec({ ...HAPPY, ...answers });
  const status = await ship(
    options(exec, {
      delay: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    }),
  );
  return { status, delays, calls };
}

/**
The `git push` command lines among `calls`, in order.
*/
function pushesIn(calls: Call[]): string[] {
  return calls
    .map((call) => call.line)
    .filter((line) => line.startsWith('git push'));
}

describe('ship: a push that exited 0 without reaching the remote (#170)', () => {
  const HEAD_AT = { 'git rev-parse HEAD': ok('abc123\n') };
  const LANDED = ok('abc123\trefs/heads/feat/x\n');
  const KILLED: ExecResult = {
    stdout: '',
    stderr: 'Enumerating objects: 5, done.',
    code: 0,
    signal: 'SIGPIPE',
  };
  it('asks the remote where the branch is, in the repository it ships', async () => {
    const { calls } = await shipped({ ...HEAD_AT, 'git ls-remote': LANDED });
    expect(calls).toContainEqual({
      line: 'git ls-remote origin refs/heads/feat/x',
      cwd: root,
    });
  });

  it('stops before pushing when HEAD cannot be read', async () => {
    const { status, calls } = await shipped({
      'git rev-parse HEAD': failed('fatal: bad object HEAD', 128),
    });
    expect(status).toMatchObject({
      state: 'error',
      pr: null,
      warnings: [],
      tail:
        'guardrails ship: git rev-parse HEAD named no commit, so a push ' +
        'could not be confirmed. Nothing was pushed.\nfatal: bad object HEAD',
    });
    expect(pushesIn(calls)).toEqual([]);
  });

  it('stops before pushing when HEAD reads as nothing', async () => {
    const { status, calls } = await shipped({ 'git rev-parse HEAD': ok('\n') });
    expect(status.state).toBe('error');
    expect(pushesIn(calls)).toEqual([]);
  });

  it('does not take a branch that only ends in the same name for this one', async () => {
    // `git ls-remote` matches a pattern against the END of a ref.
    const { calls } = await shipped({
      'git ls-remote': [
        ok('abc123\trefs/heads/team/refs/heads/feat/x\n'),
        ok('abc123\trefs/heads/feat/x\n'),
      ],
    });
    expect(pushesIn(calls)).toHaveLength(2);
  });

  it('finds this branch after one that only ends in the same name', async () => {
    const { status, calls } = await shipped({
      'git ls-remote': ok(
        '0ld\trefs/heads/team/refs/heads/feat/x\nabc123\trefs/heads/feat/x\n',
      ),
    });
    expect(status.warnings).toEqual([]);
    expect(pushesIn(calls)).toHaveLength(1);
  });

  it('pushes once when the remote has the commit', async () => {
    const { status, calls } = await shipped({
      ...HEAD_AT,
      'git ls-remote': LANDED,
    });
    expect(status).toMatchObject({ state: 'green', warnings: [] });
    expect(pushesIn(calls)).toHaveLength(1);
  });

  it('pushes again when a killed push left the remote without the commit', async () => {
    // Seen three times after a cold push gate: git push ended by a signal,
    // which the exec seam reports as exit 0, and nothing on the remote.
    const { status, calls } = await shipped({
      ...HEAD_AT,
      'git push': [KILLED, ok('')],
      'git ls-remote': [ok(''), LANDED],
    });
    expect(status).toMatchObject({
      state: 'green',
      pr: 42,
      warnings: [
        'the first git push exited 0 without updating origin/feat/x ' +
          '(ended by SIGPIPE); pushed again',
      ],
    });
    expect(pushesIn(calls)).toEqual([
      'git push -u origin HEAD',
      'git push -u origin HEAD',
    ]);
  });

  it('pushes again when the remote still has the previous commit', async () => {
    const { status, calls } = await shipped({
      ...HEAD_AT,
      'git ls-remote': [ok('0ld\trefs/heads/feat/x\n'), LANDED],
    });
    expect(status.warnings).toEqual([
      'the first git push exited 0 without updating origin/feat/x ' +
        '(no signal reported); pushed again',
    ]);
    expect(pushesIn(calls)).toHaveLength(2);
  });

  it('keeps --force-with-lease on the second push', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      ...HEAD_AT,
      'git ls-remote': [ok(''), LANDED],
    });
    await ship(options(exec, { forceWithLease: true }));
    expect(pushesIn(calls)).toEqual([
      'git push --force-with-lease -u origin HEAD',
      'git push --force-with-lease -u origin HEAD',
    ]);
  });

  it('keeps the attachment warnings after the push warning', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      ...HEAD_AT,
      'git ls-remote': [ok(''), LANDED],
      'gh pr comment': failed('upload failed'),
    });
    const status = await ship(options(exec, { attach: ['a.png'] }));
    expect(status.warnings).toEqual([
      'the first git push exited 0 without updating origin/feat/x ' +
        '(no signal reported); pushed again',
      'attachments not posted: upload failed',
    ]);
  });

  it('is an error, not a look at stale checks, when the second push does not land either', async () => {
    const { status, calls } = await shipped({
      ...HEAD_AT,
      'git push': [KILLED, ok('Everything up-to-date')],
      'git ls-remote': ok('0ld\trefs/heads/feat/x\n'),
    });
    expect(status).toMatchObject({
      state: 'error',
      pr: null,
      failing: [],
      warnings: [],
      tail:
        'guardrails ship: git push exited 0 twice, but origin/feat/x is at ' +
        '0ld, not at abc123 (HEAD). Nothing was checked.\n' +
        'Enumerating objects: 5, done.\nEverything up-to-date',
    });
    expect(pushesIn(calls)).toHaveLength(2);
    expect(calls.some((call) => call.line.startsWith('gh pr'))).toBe(false);
  });

  it('says so when the remote has no such branch after both pushes', async () => {
    const { status } = await shipped({ ...HEAD_AT, 'git ls-remote': ok('') });
    expect(status.tail).toContain('origin/feat/x is at nothing, not at abc123');
  });

  it('classifies a second push the gate blocked as any blocked push', async () => {
    const { status } = await shipped({
      ...HEAD_AT,
      'git push': [
        KILLED,
        failed('guardrails: push blocked — resolve violations'),
      ],
      'git ls-remote': ok(''),
    });
    expect(status).toMatchObject({ state: 'gate-blocked', pr: 42 });
  });
});

describe('ship: a branch rewritten since its last push', () => {
  const HINT =
    'guardrails ship: the branch was rewritten since its last push ' +
    '(rebased?); re-run with --force-with-lease';

  it.each([
    '! [rejected]        HEAD -> feat/x (non-fast-forward)\nerror: failed to push some refs',
    '! [rejected]        HEAD -> feat/x (stale info)\nerror: failed to push some refs',
    '! [rejected]        HEAD -> feat/x (fetch first)\nerror: failed to push some refs',
  ])('names --force-with-lease as the fix for %j', async (stderr) => {
    const { exec } = fakeExec({ ...HAPPY, 'git push': failed(stderr) });
    const status = await ship(options(exec));
    expect(status.state).toBe('error');
    expect(status.tail.split('\n').at(-1)).toBe(HINT);
    expect(status.tail).toContain('[rejected]');
  });

  it('adds no hint to a push the gate blocked', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed(
        'guardrails: push blocked — resolve violations or run guardrails verify.',
      ),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('gate-blocked');
    expect(status.tail).not.toContain('--force-with-lease');
  });

  it('adds no hint to any other failed push', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed('fatal: unable to access remote'),
    });
    const status = await ship(options(exec));
    expect(status.tail).toBe('fatal: unable to access remote');
  });

  it('pushes plainly by default', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec));
    expect(calls.find((call) => call.line.startsWith('git push'))?.line).toBe(
      'git push -u origin HEAD',
    );
  });

  it('pushes --force-with-lease when asked', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const status = await ship(options(exec, { forceWithLease: true }));
    expect(status.state).toBe('green');
    expect(calls.find((call) => call.line.startsWith('git push'))?.line).toBe(
      'git push --force-with-lease -u origin HEAD',
    );
  });

  it('still refuses to ship the base branch with --force-with-lease', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git rev-parse --abbrev-ref HEAD': ok('main\n'),
    });
    const status = await ship(options(exec, { forceWithLease: true }));
    expect(status.state).toBe('error');
    expect(calls.some((call) => call.line.startsWith('git push'))).toBe(false);
  });
});

describe('classifyPushFailure', () => {
  it('reads the marker on stdout too', () => {
    expect(
      classifyPushFailure({ stdout: LOCK_TIMEOUT_MARKER, stderr: '', code: 1 }),
    ).toBe('lock-timeout');
    expect(
      classifyPushFailure({
        stdout: 'guardrails: push blocked',
        stderr: '',
        code: 1,
      }),
    ).toBe('gate-blocked');
  });

  it('prefers the lock timeout, which also blocks the push', () => {
    expect(
      classifyPushFailure(
        failed(`${LOCK_TIMEOUT_MARKER}\nguardrails: push blocked`),
      ),
    ).toBe('lock-timeout');
  });

  it('reports an uninstalled checkout as an error, not a gate block', () => {
    expect(
      classifyPushFailure(
        failed(
          `guardrails: push blocked — ${NOT_INSTALLED_MARKER}. Run 'npm ci' here, then push again.`,
        ),
      ),
    ).toBe('error');
  });
});

const checks = (...rows: unknown[]): ExecResult => ok(JSON.stringify(rows));

describe('ship: CI', () => {
  it('reports red checks by name', async () => {
    const { status, delays } = await shipped({
      'GitHub checks': checks(
        { name: 'build', bucket: 'fail' },
        { name: 'lint', bucket: 'pass' },
        { name: 'e2e', bucket: 'cancel' },
      ),
    });
    expect(status).toMatchObject({
      state: 'ci-red',
      failing: ['build', 'e2e'],
      tail: 'build\tfail\nlint\tpass\ne2e\tcancel',
    });
    expect(delays).toEqual([]);
  });

  it('waits for CI to register before it believes a green', async () => {
    const { status, delays } = await shipped({});
    expect(status).toMatchObject({
      state: 'green',
      tail: 'build\tpass\nlint\tskipping',
    });
    expect(delays).toEqual(REGISTRATION);
  });

  it('is red when a check registers late and fails', async () => {
    const { status, delays } = await shipped({
      'GitHub checks': [
        checks({ name: 'lint', bucket: 'pass' }),
        checks(
          { name: 'lint', bucket: 'pass' },
          { name: 'build', bucket: 'fail' },
        ),
      ],
    });
    expect(status).toMatchObject({ state: 'ci-red', failing: ['build'] });
    expect(delays).toEqual([15_000]);
  });

  it('waits on a pending check, a minute a look once CI has registered', async () => {
    const pending = checks(
      { name: 'lint', bucket: 'pass' },
      { name: 'build', bucket: 'pending' },
    );
    const { status, delays } = await shipped({
      'GitHub checks': [
        ...Array.from({ length: 11 }, () => pending),
        checks({ name: 'build', bucket: 'pass' }),
      ],
    });
    expect(status.state).toBe('green');
    expect(delays).toEqual([...REGISTRATION, 60_000, 60_000, 60_000]);
  });

  it('waits on a run that is still going though every check passed', async () => {
    const going = runs(
      { workflowName: 'Docs', conclusion: 'success' },
      { workflowName: 'CI', conclusion: '' },
    );
    const { status, delays } = await shipped({
      'GitHub runs': [
        ...Array.from({ length: 9 }, () => going),
        runs({ workflowName: 'CI', conclusion: 'success' }),
      ],
    });
    expect(status.state).toBe('green');
    expect(delays).toEqual([...REGISTRATION, 60_000]);
  });

  it('is green on one check and one run', async () => {
    const { status } = await shipped({
      'GitHub checks': checks({ name: 'build', bucket: 'pass' }),
      'GitHub runs': runs({ workflowName: 'CI', conclusion: 'success' }),
    });
    expect(status.state).toBe('green');
  });

  it('counts a commit status as a check', async () => {
    const { status } = await shipped({
      'GitHub statuses': ok(
        JSON.stringify([
          { context: 'preview', state: 'success' },
          { context: 'deploy', state: 'error' },
        ]),
      ),
    });
    expect(status).toMatchObject({ state: 'ci-red', failing: ['deploy'] });
  });

  it.each<[string, string, string]>([
    ['GitHub checks', 'commits/abc123/check-runs', 'check_runs'],
    ['GitHub statuses', 'commits/abc123/status', 'statuses'],
    ['GitHub runs', 'actions/runs', 'workflow_runs'],
  ])(
    'is never green over a row of %s it cannot read',
    async (key, api, rows) => {
      const { status, delays } = await shipped({ [key]: ok('["junk"]') });
      expect(status).toMatchObject({ state: 'error', pr: 42, failing: [] });
      expect(status.tail).toBe(
        `GitHub listed one of the ${rows} in a shape ship cannot read\n` +
          'guardrails ship: stopped at `gh api repos/{owner}/{repo}/' +
          `${api}\`.`,
      );
      expect(delays).toEqual(RETRIES);
    },
  );

  it.each(['GitHub checks', 'GitHub statuses', 'GitHub runs'])(
    'is never green when %s cannot be read, and asks again first',
    async (key) => {
      const { status, delays } = await shipped({
        [key]: failed('HTTP 502: Bad Gateway'),
      });
      expect(status).toMatchObject({ state: 'error', pr: 42 });
      expect(status.tail).toContain('HTTP 502: Bad Gateway');
      expect(delays).toEqual(RETRIES);
    },
  );

  it.each(['HTTP 500: Internal Server Error', 'error connecting'])(
    'carries on once a read that failed with %j is answered',
    async (stderr) => {
      const { status, delays } = await shipped({
        'GitHub checks': [failed(stderr), ok(HAPPY_CHECKS)],
      });
      expect(status.state).toBe('green');
      expect(delays).toEqual([60_000, ...REGISTRATION]);
    },
  );

  it('does not ask again when GitHub said no', async () => {
    const { status, delays } = await shipped({
      'GitHub checks': failed('gh: Not Found (HTTP 404)'),
    });
    expect(status.state).toBe('error');
    expect(delays).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ['for a time', { 'Retry-After': '900' }],
    [
      'until a time',
      {
        'X-RateLimit-Remaining': '0',
        // A quarter of an hour after the ship's own clock.
        'X-RateLimit-Reset': String(Date.UTC(2026, 9, 12, 12, 15) / 1000),
      },
    ],
  ])(
    'waits %s when GitHub says it is over the rate limit',
    async (_label, headers) => {
      const inner = fakeExec(HAPPY);
      let refusals = 0;
      const exec: Exec = (command, args, execOptions) => {
        if (refusals === 0 && args.join(' ').includes('/check-runs')) {
          refusals += 1;
          return Promise.resolve({
            stdout: included('{}', { status: 429, headers }),
            stderr: 'gh: HTTP 429',
            code: 1,
          });
        }
        return inner.exec(command, args, execOptions);
      };
      const delays: number[] = [];
      const status = await ship(
        options(exec, {
          delay: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        }),
      );
      expect(status.state).toBe('green');
      expect(delays).toEqual([900_000, ...REGISTRATION]);
    },
  );

  it('is green with nothing reported only when there are no workflows', async () => {
    const { status, delays } = await shipped({
      'GitHub checks': checks(),
      'GitHub workflows': ok('[]'),
    });
    expect(status).toMatchObject({
      state: 'green',
      failing: [],
      tail: 'no checks reported',
    });
    expect(delays).toEqual(REGISTRATION);
  });

  it.each<[string, Record<string, ExecResult>]>([
    ['there are workflows', {}],
    ['workflows cannot be listed', { 'GitHub workflows': failed('HTTP 404') }],
  ])('is an error with nothing reported when %s', async (_label, answers) => {
    const { status } = await shipped({ 'GitHub checks': checks(), ...answers });
    expect(status).toMatchObject({ state: 'error', pr: 42, failing: [] });
    expect(status.tail).toBe(
      'guardrails ship: no check or workflow run appeared on the pushed ' +
        'commit, and the repository has workflows or they could not be ' +
        'listed, so this is not called green. Look at the pull request.',
    );
  });
});

// Each run is newer than the one before it, comes from a pull request, is on
// its first attempt, and is still running only while it has no conclusion,
// unless the row says otherwise.
const runs = (...rows: unknown[]): ExecResult =>
  ok(
    JSON.stringify(
      rows.map((row, index) =>
        isRecord(row)
          ? {
              databaseId: index + 1,
              event: 'pull_request',
              status: row.conclusion === '' ? 'in_progress' : 'completed',
              attempt: 1,
              ...row,
            }
          : row,
      ),
    ),
  );

describe('ship: workflow runs and required checks (#172)', () => {
  const SKIPPED_ONLY = ok(
    JSON.stringify([{ name: 'review', bucket: 'skipping' }]),
  );

  it('is ci-red when a workflow failed to start, though no check failed', async () => {
    // dialed.run #602: every workflow ended in startup_failure, which creates
    // no check runs, so the only checks were another workflow's skipped jobs.
    const { status } = await shipped({
      'GitHub checks': SKIPPED_ONLY,
      'GitHub runs': runs(
        { workflowName: 'CI', conclusion: 'startup_failure' },
        { workflowName: 'Dependabot PR', conclusion: 'skipped' },
        { workflowName: 'Mutation', conclusion: 'startup_failure' },
      ),
    });
    expect(status).toMatchObject({
      state: 'ci-red',
      pr: 42,
      failing: ['CI (startup_failure)', 'Mutation (startup_failure)'],
      tail: 'review\tskipping\nCI\tstartup_failure\nMutation\tstartup_failure',
    });
  });

  it('lists the runs of the commit it pushed, in the repository it ships', async () => {
    const { calls } = await shipped({
      'git rev-parse HEAD': ok('abc123\n'),
      'git ls-remote': ok('abc123\trefs/heads/feat/x\n'),
    });
    // Once before the push gate and once after it, to see it did not move.
    expect(
      calls.filter((call) => call.line === 'git rev-parse HEAD'),
    ).toHaveLength(2);
    expect(calls).toContainEqual({
      line: `${RUNS}?head_sha=abc123&per_page=100&page=1`,
      cwd: root,
    });
  });

  it.each(['failure', 'timed_out', 'cancelled', 'action_required', 'stale'])(
    'counts a run that ended %s as red',
    async (conclusion) => {
      const { status } = await shipped({
        'GitHub runs': runs({ workflowName: 'CI', conclusion }),
      });
      expect(status.state).toBe('ci-red');
      expect(status.failing).toEqual([`CI (${conclusion})`]);
    },
  );

  it.each(['success', 'skipped', 'neutral'])(
    'does not count a run with conclusion "%s" as red',
    async (conclusion) => {
      const { status } = await shipped({
        'GitHub runs': runs({ workflowName: 'CI', conclusion }),
      });
      expect(status).toMatchObject({ state: 'green', failing: [] });
    },
  );

  it.each([['success'], ['', 'success']])(
    'does not count a cancelled run that a later run of its workflow replaced (%s)',
    async (...conclusions) => {
      // `concurrency: cancel-in-progress` leaves the cancelled run on the
      // commit after the run that replaced it has passed.
      const { status } = await shipped({
        'GitHub runs': conclusions.map((conclusion) =>
          runs(
            { workflowName: 'CI', conclusion: 'cancelled' },
            { workflowName: 'CI', conclusion },
          ),
        ),
      });
      expect(status).toMatchObject({ state: 'green', failing: [] });
    },
  );

  it('counts a cancelled run that only another workflow outlived', async () => {
    const { status } = await shipped({
      'GitHub runs': runs(
        { workflowName: 'CI', conclusion: 'cancelled' },
        { workflowName: 'Docs', conclusion: 'success' },
      ),
    });
    expect(status.failing).toEqual(['CI (cancelled)']);
  });

  it('counts a cancelled run when every run of its workflow was cancelled', async () => {
    const { status } = await shipped({
      'GitHub runs': runs(
        { workflowName: 'CI', conclusion: 'cancelled' },
        { workflowName: 'CI', conclusion: 'cancelled' },
      ),
    });
    expect(status.failing).toEqual(['CI (cancelled)']);
  });

  it('judges a workflow by its latest run, not an older failure (#199)', async () => {
    // A relabel re-runs a label-triggered workflow on the same commit. gh
    // lists the newest run first.
    const { status } = await shipped({
      'GitHub runs': runs(
        { workflowName: 'Review', conclusion: 'success', databaseId: 9 },
        { workflowName: 'Review', conclusion: 'failure', databaseId: 7 },
      ),
    });
    expect(status).toMatchObject({ state: 'green', failing: [] });
  });

  it('counts a latest run that failed after an older one passed', async () => {
    const { status } = await shipped({
      'GitHub runs': runs(
        { workflowName: 'Review', conclusion: 'success', databaseId: 7 },
        { workflowName: 'Review', conclusion: 'failure', databaseId: 9 },
      ),
    });
    expect(status.failing).toEqual(['Review (failure)']);
  });

  it('judges the runs of each event apart', async () => {
    const { status } = await shipped({
      'GitHub runs': runs(
        { workflowName: 'CI', conclusion: 'failure', event: 'push' },
        { workflowName: 'CI', conclusion: 'success' },
      ),
    });
    expect(status.failing).toEqual(['CI (failure)']);
  });

  it('names the failed run, not the cancelled one it replaced', async () => {
    const { status } = await shipped({
      'GitHub runs': runs(
        { workflowName: 'CI', conclusion: 'cancelled' },
        { workflowName: 'CI', conclusion: 'failure' },
      ),
    });
    expect(status.failing).toEqual(['CI (failure)']);
  });

  it('names failing checks before failing runs', async () => {
    const { status } = await shipped({
      'GitHub checks': ok(JSON.stringify([{ name: 'build', bucket: 'fail' }])),
      'GitHub runs': runs({ workflowName: 'CI', conclusion: 'failure' }),
    });
    expect(status.failing).toEqual(['build', 'CI (failure)']);
  });

  it('is ci-red when a required check never reported', async () => {
    const { status, delays, calls } = await shipped({
      'GitHub rules': ok('build\nguardrails\n'),
    });
    expect(status).toMatchObject({
      state: 'ci-red',
      failing: ['guardrails (required, not reported)'],
      tail: 'build\tpass\nlint\tskipping',
    });
    expect(delays).toEqual(REGISTRATION);
    expect(calls).toContainEqual({
      line:
        'gh api --include repos/{owner}/{repo}/rules/branches/main' +
        '?per_page=100&page=1',
      cwd: root,
    });
  });

  it('is ci-red when a required check never reported, nor any other', async () => {
    const { status } = await shipped({
      'GitHub checks': checks(),
      'GitHub rules': ok('build\n'),
    });
    expect(status).toMatchObject({
      state: 'ci-red',
      failing: ['build (required, not reported)'],
    });
  });

  it('reads required checks from classic branch protection too', async () => {
    const { status, calls } = await shipped({ 'GitHub branch': ok('e2e\n') });
    expect(status).toMatchObject({
      state: 'ci-red',
      failing: ['e2e (required, not reported)'],
    });
    expect(calls).toContainEqual({
      line: 'gh api --include repos/{owner}/{repo}/branches/main',
      cwd: root,
    });
  });

  it('requires nothing of an unprotected branch, or of a rule that names nothing', async () => {
    const { status } = await shipped({
      'GitHub branch': ok('{"protected":false}'),
      'GitHub rules': ok(
        JSON.stringify([
          { parameters: { required_status_checks: [{ context: 5 }, null] } },
        ]),
      ),
    });
    expect(status).toMatchObject({ state: 'green', failing: [] });
  });

  it('asks for the required checks of the base branch, once', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec, { baseBranch: 'develop' }));
    const asked = calls
      .map((call) => call.line)
      .filter((line) => line.includes('/branches/'));
    expect(asked).toEqual([
      'gh api --include repos/{owner}/{repo}/rules/branches/develop' +
        '?per_page=100&page=1',
      'gh api --include repos/{owner}/{repo}/branches/develop',
    ]);
  });

  it('asks about a base branch whose name needs escaping, its slashes kept', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(options(exec, { baseBranch: 'release/1#a%' }));
    const asked = calls
      .map((call) => call.line)
      .filter((line) => line.includes('/branches/'));
    expect(asked).toEqual([
      'gh api --include repos/{owner}/{repo}/rules/branches/release/1%23a%25' +
        '?per_page=100&page=1',
      'gh api --include repos/{owner}/{repo}/branches/release/1%23a%25',
    ]);
  });

  it('is green when every required check reported, passed or skipped', async () => {
    const { status } = await shipped({
      'GitHub rules': ok('build\n'),
      'GitHub branch': ok('lint\n'),
    });
    expect(status).toMatchObject({ state: 'green', failing: [] });
  });

  it('requires nothing when it may not read the required checks', async () => {
    // A token without access to the rules, or a forge without them: ship
    // judges by the checks and runs it can see.
    const { status, delays } = await shipped({
      'GitHub rules': failed('HTTP 403'),
      'GitHub branch': failed('HTTP 404'),
    });
    expect(status).toMatchObject({ state: 'green', failing: [] });
    expect(delays).toEqual(REGISTRATION);
  });

  it.each(['GitHub rules', 'GitHub branch'])(
    'is an error, not a guess, when GitHub fails to say what is required (%s)',
    async (key) => {
      const { status, delays } = await shipped({
        [key]: failed('HTTP 502: Bad Gateway'),
      });
      expect(status).toMatchObject({ state: 'error', pr: 42 });
      expect(delays).toEqual(RETRIES);
    },
  );
});

describe('writeShipStatus and shipSummary', () => {
  it('names each warning on the same line', () => {
    const line = shipSummary(
      {
        state: 'green',
        branch: 'feat/x',
        pr: 42,
        url: 'u',
        failing: [],
        tail: '',
        finishedAt: '',
        warnings: ['attachments not posted: HTTP 413'],
        pointer: null,
        diagnosis: null,
      },
      's.json',
    );
    expect(line).toBe(
      'guardrails ship: green — feat/x, PR #42 u; warning: attachments not posted: HTTP 413 (status: s.json)',
    );
  });

  it('writes the status as JSON, creating the directory', () => {
    const file = path.join(root, 'deep', 'status.json');
    const status = {
      state: 'ci-red' as const,
      branch: 'feat/x',
      pr: 42,
      url: 'u',
      failing: ['build'],
      tail: 'X build',
      finishedAt: '2026-10-12T12:00:00.000Z',
      warnings: [],
      pointer: null,
      diagnosis: null,
    };
    writeShipStatus(file, status);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(status);
  });

  it('says the state, the PR and the failing checks on one line', () => {
    const line = shipSummary(
      {
        state: 'ci-red',
        branch: 'feat/x',
        pr: 42,
        url: 'https://github.com/o/r/pull/42',
        failing: ['build', 'e2e'],
        tail: '',
        finishedAt: '',
        warnings: [],
        pointer: null,
        diagnosis: null,
      },
      'status.json',
    );
    expect(line).toBe(
      'guardrails ship: ci-red — feat/x, PR #42 https://github.com/o/r/pull/42; failing: build, e2e (status: status.json)',
    );
    expect(line).not.toContain('\n');
  });

  it('says the next step after the failing checks, before the warnings', () => {
    const line = shipSummary(
      {
        state: 'ci-red',
        branch: 'feat/x',
        pr: 42,
        url: 'u',
        failing: ['build'],
        tail: '',
        finishedAt: '',
        warnings: ['w'],
        pointer: null,
        diagnosis: {
          base: 'moved',
          rerunnable: [7],
          advice: 'rebase',
          next: 'rebase onto origin/main, which moved after this commit was tested, and ship again',
        },
      },
      's.json',
    );
    expect(line).toBe(
      'guardrails ship: ci-red — feat/x, PR #42 u; failing: build; ' +
        'next: rebase onto origin/main, which moved after this commit was ' +
        'tested, and ship again; warning: w (status: s.json)',
    );
  });

  it('says plainly when there is no PR yet', () => {
    expect(
      shipSummary(
        {
          state: 'gate-blocked',
          branch: 'feat/x',
          pr: null,
          url: null,
          failing: [],
          tail: '',
          finishedAt: '',
          warnings: [],
          pointer: null,
          diagnosis: null,
        },
        's.json',
      ),
    ).toBe('guardrails ship: gate-blocked — feat/x, no PR (status: s.json)');
  });

  it('puts the gate’s pointer on a line of its own (#422)', () => {
    expect(
      shipSummary(
        {
          state: 'gate-blocked',
          branch: 'feat/x',
          pr: null,
          url: null,
          failing: ['src/a.ts:3 no-console'],
          tail: '',
          finishedAt: '',
          warnings: [],
          diagnosis: null,
          pointer: 'Spawn the fixer.',
        },
        's.json',
      ),
    ).toBe(
      'guardrails ship: gate-blocked — feat/x, no PR; failing: ' +
        'src/a.ts:3 no-console (status: s.json)\nSpawn the fixer.',
    );
  });
});

describe('ship: the details a reader acts on', () => {
  it('keeps stdout and stderr of a failed push, one per line', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': { stdout: 'hook says', stderr: 'git says', code: 1 },
    });
    const status = await ship(options(exec));
    expect(status.tail).toBe('hook says\ngit says');
  });

  it('says which branch it would not ship', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git rev-parse --abbrev-ref HEAD': ok('main\n'),
    });
    const status = await ship(options(exec));
    expect(status.tail).toContain('HEAD is main; base is main');
    expect(status.branch).toBe('main');
  });

  it('says unknown when git named no branch', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git rev-parse --abbrev-ref HEAD': failed('fatal: no repo', 128),
    });
    const status = await ship(options(exec));
    expect(status.tail).toContain('HEAD is unknown');
    expect(status.tail).toContain('fatal: no repo');
  });

  it('keeps the PR it found when the checks cannot be read', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': ok('not json'),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'error',
      pr: 42,
      url: 'https://github.com/o/r/pull/42',
      tail:
        'GitHub gave no usable answer\nguardrails ship: stopped at ' +
        '`gh api repos/{owner}/{repo}/commits/abc123/check-runs`.',
      failing: [],
    });
  });

  it('stamps the real time when none is injected', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      // A refusal reads the clock too.
      'GitHub checks': [failed('HTTP 502: Bad Gateway'), ok(HAPPY_CHECKS)],
    });
    const before = Date.now();
    const status = await ship({
      exec,
      repoRoot: root,
      baseBranch: 'main',
      pushGate: PUSH_GATE,
      delay: () => Promise.resolve(),
    });
    const stamped = Date.parse(status.finishedAt);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });

  it('really waits between looks when no delay is injected', async () => {
    vi.useFakeTimers();
    try {
      const { exec, calls } = fakeExec({
        ...HAPPY,
        'GitHub checks': [checks(), checks({ name: 'build', bucket: 'fail' })],
      });
      const running = ship({
        exec,
        repoRoot: root,
        baseBranch: 'main',
        pushGate: PUSH_GATE,
      });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(calls.filter((call) => call.line.startsWith(CHECKS))).toHaveLength(
        1,
      );
      await vi.advanceTimersByTimeAsync(1);
      const result = await running;
      expect(result.state).toBe('ci-red');
    } finally {
      vi.useRealTimers();
    }
  });
});

function hasPushed(calls: readonly Call[]): boolean {
  return calls.some((call) => call.line.startsWith('git push'));
}

describe('ship: a branch behind or conflicting with its base (#178)', () => {
  const NOT_CONTAINED = failed('', 1);
  const BEHIND: Record<string, ExecResult | ExecResult[]> = {
    ...HAPPY,
    'git merge-base --is-ancestor': NOT_CONTAINED,
    'git merge-tree': ok('4b825dc642cb6eb9a060e54bf8d69288fbee4904\n'),
  };

  it('refuses a branch that is behind, before pushing', async () => {
    const { exec, calls } = fakeExec(BEHIND);
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'behind',
      pr: null,
      url: null,
      failing: [],
      warnings: [],
    });
    expect(status.tail).toBe(
      'guardrails ship: feat/x does not contain origin/main. Rebase it onto ' +
        'origin/main (or merge origin/main into it), then ship again. ' +
        'Nothing was pushed.',
    );
    expect(hasPushed(calls)).toBe(false);
  });

  it('refuses a branch that conflicts, naming the conflicted files', async () => {
    // merge-tree prints on stdout even when it exits 1.
    const { exec, calls } = fakeExec({
      ...BEHIND,
      'git merge-tree': {
        stdout:
          '4b825dc642cb6eb9a060e54bf8d69288fbee4904\nsrc/a.ts\ndocs/b.md\n',
        stderr: '',
        code: 1,
      },
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'conflicting',
      failing: ['src/a.ts', 'docs/b.md'],
    });
    expect(status.tail).toBe(
      'guardrails ship: feat/x conflicts with origin/main in 2 file(s). ' +
        'Rebase it onto origin/main and resolve them, then ship again. ' +
        'Nothing was pushed.',
    );
    expect(hasPushed(calls)).toBe(false);
  });

  it.each<[string, ExecResult]>([
    ['cannot answer', failed('usage: git merge-tree', 129)],
    ['exits 1 naming no file', failed('', 1)],
    ['merges cleanly, whatever else it printed', ok('4b825dc\nsrc/a.ts\n')],
  ])(
    'is behind, not conflicting, when merge-tree %s',
    async (_label, answer) => {
      const { exec } = fakeExec({ ...BEHIND, 'git merge-tree': answer });
      expect(await ship(options(exec))).toMatchObject({
        state: 'behind',
        failing: [],
      });
    },
  );

  it('fetches the base, then asks, all before pushing and in the repository it ships', async () => {
    const { exec, calls } = fakeExec(BEHIND);
    await ship(options(exec, { baseBranch: 'develop' }));
    const lines = calls.map((call) => call.line);
    const fetch = lines.indexOf('git fetch --quiet origin develop');
    const asked = lines.indexOf(
      'git merge-base --is-ancestor origin/develop HEAD',
    );
    const merged = lines.indexOf(
      'git merge-tree --write-tree --name-only --no-messages HEAD origin/develop',
    );
    expect(fetch).toBeGreaterThan(-1);
    expect(asked).toBeGreaterThan(fetch);
    expect(merged).toBeGreaterThan(asked);
    for (const index of [fetch, asked, merged]) {
      expect(calls[index]?.cwd).toBe(root);
    }
  });

  it('asks after gh and the body file are checked', async () => {
    const { exec, calls } = fakeExec({
      ...BEHIND,
      'gh auth status': failed('You are not logged into any GitHub hosts.'),
      [REPOSITORY_READ]: failed('HTTP 401: Bad credentials'),
    });
    await ship(options(exec));
    expect(calls.some((call) => call.line.startsWith('git fetch'))).toBe(false);
  });

  it('ships as before when the branch contains the base, without merge-tree', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const status = await ship(options(exec));
    expect(status.state).toBe('green');
    expect(status.warnings).toEqual([]);
    expect(calls.some((call) => call.line.startsWith('git merge-tree'))).toBe(
      false,
    );
  });

  it('ships with a warning when the base cannot be fetched', async () => {
    const { exec, calls } = fakeExec({
      ...BEHIND,
      'git fetch': failed('fatal: unable to access', 128),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('green');
    expect(status.warnings).toEqual([
      'could not fetch origin/main, so whether feat/x is behind it was not checked',
    ]);
    expect(calls.some((call) => call.line.startsWith('git merge-base'))).toBe(
      false,
    );
    expect(hasPushed(calls)).toBe(true);
  });

  it.each<[string, ExecResult]>([
    ['exits with an error', failed('fatal: Not a valid object name', 128)],
    ['is killed', { stdout: '', stderr: '', code: 0, signal: 'SIGTERM' }],
  ])(
    'ships with a warning when the ancestry check %s',
    async (_label, answer) => {
      const { exec, calls } = fakeExec({
        ...BEHIND,
        'git merge-base --is-ancestor': answer,
      });
      const status = await ship(options(exec));
      expect(status.state).toBe('green');
      expect(status.warnings).toEqual([
        'could not tell whether feat/x contains origin/main, so it was not checked',
      ]);
      expect(hasPushed(calls)).toBe(true);
    },
  );

  it('ships with a warning when the fetch is killed', async () => {
    const { exec } = fakeExec({
      ...BEHIND,
      'git fetch': { stdout: '', stderr: '', code: 0, signal: 'SIGTERM' },
    });
    const status = await ship(options(exec));
    expect(status.warnings).toEqual([
      'could not fetch origin/main, so whether feat/x is behind it was not checked',
    ]);
  });

  it('keeps the fetch warning ahead of the push and attachment warnings', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git fetch': failed('offline', 128),
      'gh pr comment': failed('upload failed'),
    });
    const status = await ship(
      options(exec, { attach: [path.join(root, 'demo.png')] }),
    );
    expect(status.warnings[0]).toBe(
      'could not fetch origin/main, so whether feat/x is behind it was not checked',
    );
    expect(status.warnings).toHaveLength(2);
  });
});

describe('ship: the first failed check ends the wait (#178)', () => {
  it('is ci-red on a failed check while others are still running', async () => {
    const { status, delays } = await shipped({
      'GitHub checks': checks(
        { name: 'build', bucket: 'fail' },
        { name: 'mutation (shard 3)', bucket: 'pending' },
      ),
    });
    expect(status).toMatchObject({ state: 'ci-red', failing: ['build'] });
    expect(delays).toEqual([]);
  });
});

describe('classifyPushFailure: the hook’s own line decides (#178)', () => {
  it('is a gate block when the uninstalled text appears only in earlier output', () => {
    expect(
      classifyPushFailure(
        failed(
          // As a test of the hook itself prints it, ahead of the real verdict.
          `guardrails: push blocked — ${NOT_INSTALLED_MARKER}\n` +
            'src/a.ts:1 [stryker/survived]\n' +
            "guardrails: push blocked — resolve violations or run 'guardrails verify'.",
        ),
      ),
    ).toBe('gate-blocked');
  });

  it('is an error when the last push-blocked line says the checkout is not installed', () => {
    expect(
      classifyPushFailure(
        failed(
          `guardrails: push blocked — ${NOT_INSTALLED_MARKER}. Run 'npm ci' here, then push again.\n` +
            'error: failed to push some refs',
        ),
      ),
    ).toBe('error');
  });

  it('is an error, not a gate block, with no push-blocked line at all', () => {
    expect(classifyPushFailure(failed(NOT_INSTALLED_MARKER))).toBe('error');
  });
});

/**
A clock that moves one second on every look.
*/
function steppingClock() {
  let at = Date.parse('2026-11-19T10:00:00.000Z');
  return {
    now: () => {
      at += 1000;
      return new Date(at);
    },
    sample: () => ({ load1: 4, freeMb: 3000 }),
    cores: () => 8,
  };
}

function logFile(): string {
  return path.join(root, 'gate.lock.runs.jsonl');
}

/**
A push gate's row in the run log, `seconds` long, carrying ship id `ship-42`.
*/
function gateRowOf(seconds: number): string {
  return JSON.stringify({
    v: 1,
    kind: 'gate',
    rung: 'push',
    repo: 'r',
    ship: 'ship-42',
    startedAt: '2026-11-19T10:00:00.000Z',
    finishedAt: new Date(
      Date.parse('2026-11-19T10:00:00.000Z') + seconds * 1000,
    ).toISOString(),
    outcome: 'pass',
  });
}

/**
`base`, whose push gate appends `row` to the run log while the ship runs, as
a real gate does.
*/
function gateLogging(base: Exec, row: string): Exec {
  return (command, args, execOptions) => {
    if (command === PUSH_GATE.command) {
      appendFileSync(logFile(), `${row}\n`);
    }
    return base(command, args, execOptions);
  };
}

describe('ship: its row in the run log (#176)', () => {
  it('hands its id to the push, for the gate’s row to carry', async () => {
    const pushes: (string | undefined)[] = [];
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (command === 'git' && args[0] === 'push') {
        pushes.push(execOptions?.env?.GUARDRAILS_SHIP_ID);
      }
      return base(command, args, execOptions);
    };
    await ship(options(exec, { shipId: 'ship-42' }));
    expect(pushes).toEqual(['ship-42']);
  });

  it('makes up an id when given none', async () => {
    const pushes: (string | undefined)[] = [];
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (args[0] === 'push') {
        pushes.push(execOptions?.env?.GUARDRAILS_SHIP_ID);
      }
      return base(command, args, execOptions);
    };
    await ship(options(exec));
    expect(pushes[0]).toMatch(/^[\da-f-]{36}$/);
  });

  it('appends a row with its push, gate and CI times', async () => {
    const { exec: base } = fakeExec({
      ...HAPPY,
      'git rev-parse --git-common-dir': ok('/dev/app-clone/.git\n'),
    });
    const exec = gateLogging(base, gateRowOf(30));
    const status = await ship(
      options(exec, {
        shipId: 'ship-42',
        lockPath: path.join(root, 'gate.lock'),
        runClock: steppingClock(),
      }),
    );
    const rows = parseRuns(readFileSync(logFile(), 'utf8'));
    expect(rows.at(-1)).toEqual({
      v: 1,
      kind: 'ship',
      repo: path.basename(root),
      project: 'app-clone',
      branch: 'feat/x',
      ship: 'ship-42',
      startedAt: '2026-11-19T10:00:01.000Z',
      finishedAt: '2026-11-19T10:00:06.000Z',
      pr: 42,
      state: status.state,
      pushMs: 1000,
      gateMs: 30_000,
      ciMs: 1000,
      machine: {
        cores: 8,
        concurrency: 'default',
        start: { load1: 4, freeMb: 3000 },
        end: { load1: 4, freeMb: 3000 },
      },
    });
  });

  it('reads its gate time only from the log it appended to, not the history before it started', async () => {
    // The log is machine-wide and never trimmed: a ship must not pay for
    // reading every row it holds. Any row with its id written before it
    // started cannot be its gate's.
    writeFileSync(logFile(), `${gateRowOf(99)}\n`);
    const { exec: base } = fakeExec(HAPPY);
    const exec = gateLogging(base, gateRowOf(30));
    await ship(
      options(exec, {
        shipId: 'ship-42',
        lockPath: path.join(root, 'gate.lock'),
      }),
    );
    const rows = parseRuns(readFileSync(logFile(), 'utf8'));
    expect(rows.at(-1)).toMatchObject({ kind: 'ship', gateMs: 30_000 });
  });

  it('times the push from the start of its gate to the end of the push (#204)', async () => {
    const clock = steppingClock();
    const now = clock.now;
    let skipped = 0;
    const steppedClock = {
      ...clock,
      now: () => new Date(now().getTime() + skipped),
    };
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (command === PUSH_GATE.command) {
        // The gate's wait for the lock and its run: thirty seconds.
        skipped += 30_000;
      }
      return base(command, args, execOptions);
    };
    await ship(
      options(exec, {
        lockPath: path.join(root, 'gate.lock'),
        runClock: steppedClock,
      }),
    );
    const [row] = parseRuns(readFileSync(logFile(), 'utf8'));
    expect(row).toMatchObject({ kind: 'ship', pushMs: 31_000 });
  });

  it('hands its id to its own gate, for that gate’s row to carry (#204)', async () => {
    const gates: (string | undefined)[] = [];
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (command === PUSH_GATE.command) {
        gates.push(execOptions?.env?.GUARDRAILS_SHIP_ID);
      }
      return base(command, args, execOptions);
    };
    await ship(options(exec, { shipId: 'ship-42' }));
    expect(gates).toEqual(['ship-42']);
  });

  // #262: the push gate is its own process, spawned with no flags, and the
  // pre-push hook's gate is another. Neither saw `ship --base`, so a stacked
  // branch's first push, before its PR existed, gated against main and
  // re-mutated its parent's files. The base travels in the environment both
  // inherit.
  it('hands a --base to its own gate and to the push hook’s (#262)', async () => {
    const seen: { line: string; base: string | undefined }[] = [];
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (command === PUSH_GATE.command || args[0] === 'push') {
        seen.push({
          line: [command, ...args].join(' '),
          base: execOptions?.env?.GUARDRAILS_BASE,
        });
      }
      return base(command, args, execOptions);
    };
    await ship(
      options(exec, { baseBranch: 'feat/parent', baseFromFlag: true }),
    );
    expect(seen).toEqual([
      { line: GATE_LINE, base: 'feat/parent' },
      { line: 'git push -u origin HEAD', base: 'feat/parent' },
    ]);
  });

  // An inherited one is dropped too: ship's gate must gate against the base
  // ship itself resolved, not whatever an outer process exported.
  it('hands no base on when it resolved its own, inherited or not (#262)', async () => {
    const bases: (string | undefined)[] = [];
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (command === PUSH_GATE.command || args[0] === 'push') {
        bases.push(execOptions?.env?.GUARDRAILS_BASE);
      }
      return base(command, args, execOptions);
    };
    vi.stubEnv('GUARDRAILS_BASE', 'feat/elsewhere');
    try {
      await ship(options(exec));
    } finally {
      vi.unstubAllEnvs();
    }
    expect(bases).toEqual([undefined, undefined]);
  });

  it('hands its gate and push hook every other inherited variable (#262)', async () => {
    const seen: (string | undefined)[] = [];
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (command === PUSH_GATE.command || args[0] === 'push') {
        seen.push(execOptions?.env?.GUARDRAILS_TEST_INHERITED);
      }
      return base(command, args, execOptions);
    };
    vi.stubEnv('GUARDRAILS_TEST_INHERITED', 'kept');
    try {
      await ship(options(exec));
    } finally {
      vi.unstubAllEnvs();
    }
    expect(seen).toEqual(['kept', 'kept']);
  });

  it('records a blocked push with no CI time and no gate it can find', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': NO_PULLS,
      'git push': failed(
        "guardrails: push blocked — resolve violations or run 'guardrails verify'.",
      ),
    });
    await ship(
      options(exec, {
        lockPath: path.join(root, 'gate.lock'),
        runClock: steppingClock(),
      }),
    );
    const [row] = parseRuns(readFileSync(logFile(), 'utf8'));
    expect(row).toMatchObject({
      kind: 'ship',
      state: 'gate-blocked',
      pr: null,
    });
    expect(row).not.toHaveProperty('ciMs');
    expect(row).not.toHaveProperty('gateMs');
  });

  it('records a ship that never pushed, with no push time', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'gh auth status': failed('You are not logged into any GitHub hosts.'),
      [REPOSITORY_READ]: failed('HTTP 401: Bad credentials'),
    });
    await ship(options(exec, { lockPath: path.join(root, 'gate.lock') }));
    const [row] = parseRuns(readFileSync(logFile(), 'utf8'));
    expect(row).toMatchObject({ kind: 'ship', state: 'error', pushMs: 0 });
  });

  it('writes no row without a lock to sit beside', async () => {
    const { exec } = fakeExec(HAPPY);
    await ship(options(exec));
    expect(existsSync(logFile())).toBe(false);
  });

  it('asks git for the clone only when it has a row to write (#236)', async () => {
    const unlogged = fakeExec(HAPPY);
    await ship(options(unlogged.exec));
    expect(cloneQuestions(unlogged.calls)).toEqual([]);
    const logged = fakeExec(HAPPY);
    await ship(
      options(logged.exec, { lockPath: path.join(root, 'gate.lock') }),
    );
    expect(cloneQuestions(logged.calls)).toEqual([
      { line: 'git rev-parse --git-common-dir', cwd: root },
    ]);
  });

  it('says on stderr when its row cannot be written', async () => {
    // A directory where the run log should be: nobody can append to that,
    // root included, which a read-only directory does not stop.
    mkdirSync(path.join(root, 'gate.lock.runs.jsonl'));
    const written: string[] = [];
    const spy: MockInstance<typeof process.stderr.write> = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((text) => {
        written.push(String(text));
        return true;
      });
    try {
      const { exec } = fakeExec(HAPPY);
      await ship(options(exec, { lockPath: path.join(root, 'gate.lock') }));
    } finally {
      spy.mockRestore();
    }
    expect(written).toEqual([
      expect.stringMatching(
        /^guardrails: could not write the run log \(.+\)\.\n$/,
      ),
    ]);
  });
});

/**
The `git fetch` command lines among `calls`.
*/
function fetchesIn(calls: readonly Call[]): string[] {
  return calls
    .map((call) => call.line)
    .filter((line) => line.startsWith('git fetch'));
}

const FAILED_BUILD = ok(
  JSON.stringify([{ name: 'build', bucket: 'fail', workflow: 'CI' }]),
);

/**
`origin/<base>` is in HEAD before the push, and no longer in it after CI. A
fresh list each time: fakeExec uses the answers up.
*/
function baseMoved(): ExecResult[] {
  return [ok(''), failed('', 1)];
}

describe('ship: what to do about ci-red (#198)', () => {
  // ship refuses to push a branch behind its base, so the red run tested a
  // commit that held the base as it was then: the base's new commits did
  // not cause the failure, and a re-run is worth trying first (#300).
  it('offers to re-run when the base moved after the commit was tested, and stays ci-red (#300)', async () => {
    const { status } = await shipped({
      'GitHub checks': FAILED_BUILD,
      'GitHub runs': runs({ workflowName: 'CI', conclusion: 'failure' }),
      'git merge-base --is-ancestor': baseMoved(),
    });
    expect(status.state).toBe('ci-red');
    expect(status.diagnosis).toEqual({
      base: 'moved',
      rerunnable: [1],
      advice: 'rerun-failed',
      next:
        'origin/main moved after this commit was tested, so its new commits ' +
        'did not cause this. Re-run the failed jobs with npx --no-install guardrails-core ship ' +
        '--rerun-failed; if they fail again, rebase onto origin/main and ' +
        'ship again. A ruleset that requires an up-to-date branch still ' +
        'needs the rebase before merge.',
    });
    expect(status.warnings).toEqual([]);
  });

  it('names the base the config gives when it offers a re-run after the base moved (#300)', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': FAILED_BUILD,
      'GitHub runs': runs({ workflowName: 'CI', conclusion: 'failure' }),
      'git merge-base --is-ancestor': baseMoved(),
    });
    const status = await ship(options(exec, { baseBranch: 'trunk' }));
    expect(status.diagnosis?.next).toBe(
      'origin/trunk moved after this commit was tested, so its new commits ' +
        'did not cause this. Re-run the failed jobs with npx --no-install guardrails-core ship ' +
        '--rerun-failed; if they fail again, rebase onto origin/trunk and ' +
        'ship again. A ruleset that requires an up-to-date branch still ' +
        'needs the rebase before merge.',
    );
  });

  it('says rebase when the base moved and the only red run failed to start (#300)', async () => {
    const { status } = await shipped({
      'GitHub checks': ok('[]'),
      'GitHub runs': runs({
        workflowName: 'CI',
        conclusion: 'startup_failure',
      }),
      'git merge-base --is-ancestor': baseMoved(),
    });
    expect(status.state).toBe('ci-red');
    expect(status.diagnosis).toEqual({
      base: 'moved',
      rerunnable: [],
      advice: 'rebase',
      next:
        'rebase onto origin/main, which moved after this commit was ' +
        'tested, and ship again',
    });
  });

  it('names the base the config gives, not main', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'GitHub checks': FAILED_BUILD,
      'git merge-base --is-ancestor': baseMoved(),
    });
    const status = await ship(options(exec, { baseBranch: 'trunk' }));
    expect(status.diagnosis?.next).toBe(
      'rebase onto origin/trunk, which moved after this commit was ' +
        'tested, and ship again',
    );
    expect(fetchesIn(calls)).toEqual([
      'git fetch --quiet origin trunk',
      'git fetch --quiet origin trunk',
    ]);
  });

  it('asks about the commit it pushed, not whatever HEAD is now', async () => {
    const { calls } = await shipped({
      'GitHub checks': FAILED_BUILD,
    });
    const asked = calls
      .map((call) => call.line)
      .filter((line) => line.startsWith('git merge-base --is-ancestor'));
    expect(asked).toEqual([
      'git merge-base --is-ancestor origin/main HEAD',
      'git merge-base --is-ancestor origin/main abc123',
    ]);
  });

  it('offers to re-run the failed runs when the base has not moved', async () => {
    const { status } = await shipped({
      'GitHub checks': FAILED_BUILD,
      'GitHub runs': runs(
        { workflowName: 'CI', conclusion: 'failure', databaseId: 7 },
        { workflowName: 'Docs', conclusion: 'success', databaseId: 8 },
        { workflowName: 'E2E', conclusion: 'timed_out', databaseId: 9 },
      ),
    });
    expect(status.diagnosis).toEqual({
      base: 'contains',
      rerunnable: [7, 9],
      advice: 'rerun-failed',
      next:
        'origin/main has not moved since this commit was tested: re-run ' +
        'the failed jobs with npx --no-install guardrails-core ship --rerun-failed, or fix them ' +
        'and ship again',
    });
    expect(status.warnings).toEqual([]);
  });

  it.each<[string, ExecResult[]]>([
    ['cannot be fetched', [ok(''), failed('offline', 128)]],
    [
      'is killed',
      [ok(''), { stdout: '', stderr: '', code: 0, signal: 'SIGTERM' }],
    ],
  ])(
    'says the base is unknown, with a warning, when it %s after CI',
    async (_label, fetches) => {
      const { status } = await shipped({
        'GitHub checks': FAILED_BUILD,
        'GitHub runs': runs({ workflowName: 'CI', conclusion: 'failure' }),
        'git fetch': fetches,
      });
      expect(status.state).toBe('ci-red');
      expect(status.diagnosis).toEqual({
        base: 'unknown',
        rerunnable: [1],
        advice: 'rerun-failed',
        next:
          're-run the failed jobs with npx --no-install guardrails-core ship --rerun-failed, or ' +
          'fix them and ship again',
      });
      expect(status.warnings).toEqual([
        'could not fetch origin/main after CI, so whether it moved since ' +
          'this commit was tested was not checked',
      ]);
    },
  );

  it('says the base is unknown, with a warning, when git cannot tell', async () => {
    const { status } = await shipped({
      'GitHub checks': FAILED_BUILD,
      'git merge-base --is-ancestor': [
        ok(''),
        failed('fatal: bad object', 128),
      ],
    });
    expect(status.diagnosis?.base).toBe('unknown');
    expect(status.warnings).toEqual([
      'could not tell whether origin/main moved since this commit was ' +
        'tested',
    ]);
  });

  it.each<[string, Record<string, ExecResult | ExecResult[]>]>([
    [
      'a failed check in no workflow run',
      {
        'GitHub checks': ok(
          JSON.stringify([{ name: 'deploy', bucket: 'fail' }]),
        ),
      },
    ],
    [
      'a workflow that failed to start',
      {
        'GitHub runs': runs({
          workflowName: 'CI',
          conclusion: 'startup_failure',
        }),
      },
    ],
    [
      'a required check that never reported',
      {
        'GitHub rules': ok('build\n'),
        'GitHub checks': ok('[]'),
      },
    ],
    [
      'a cancelled run that another run of its workflow outlived',
      {
        'GitHub checks': ok(
          JSON.stringify([{ name: 'deploy', bucket: 'fail' }]),
        ),
        'GitHub runs': runs(
          { workflowName: 'CI', conclusion: 'cancelled', event: 'push' },
          { workflowName: 'CI', conclusion: 'success' },
        ),
      },
    ],
  ])('says fix when nothing can be re-run: %s', async (_label, answers) => {
    const { status } = await shipped(answers);
    expect(status.state).toBe('ci-red');
    expect(status.diagnosis).toEqual({
      base: 'contains',
      rerunnable: [],
      advice: 'fix',
      next:
        'fix the failing checks and ship again: no failed workflow run ' +
        'can be re-run',
    });
  });

  it('finds the run a fail-fast check is in, while that run is still going', async () => {
    const { status } = await shipped({
      'GitHub checks': ok(
        JSON.stringify([
          { name: 'test', bucket: 'fail', workflow: 'CI' },
          { name: 'mutation', bucket: 'pending', workflow: 'Mutation' },
        ]),
      ),
      'GitHub runs': runs(
        { workflowName: 'CI', conclusion: '', databaseId: 11 },
        { workflowName: 'Mutation', conclusion: '', databaseId: 12 },
      ),
    });
    expect(status.diagnosis).toMatchObject({
      rerunnable: [11],
      advice: 'rerun-failed',
    });
  });

  it('does not take a failed check in no run for one of a run still going', async () => {
    const { status } = await shipped({
      'GitHub checks': checks({ name: 'deploy', bucket: 'fail' }),
      'GitHub runs': runs({ workflowName: 'CI', conclusion: '' }),
    });
    expect(status.diagnosis?.rerunnable).toEqual([]);
  });

  it('has no diagnosis, and fetches once, on green', async () => {
    const { status, calls } = await shipped({});
    expect(status.state).toBe('green');
    expect(status.diagnosis).toBeNull();
    expect(fetchesIn(calls)).toHaveLength(1);
  });

  it.each<[string, Record<string, ExecResult | ExecResult[]>]>([
    [
      'gate-blocked',
      {
        'git push': failed(
          "guardrails: push blocked — resolve violations or run 'guardrails verify'.",
        ),
      },
    ],
    ['error', { 'GitHub checks': failed('HTTP 502') }],
  ])('has no diagnosis on %s', async (state, answers) => {
    const { status } = await shipped(answers);
    expect(status.state).toBe(state);
    expect(status.diagnosis).toBeNull();
  });
});

/**
The checks of a commit: `Protected paths` failed in its own workflow,
plus whatever other rows a test adds.
*/
function protectedPathsFailed(...rows: unknown[]): ExecResult {
  return ok(
    JSON.stringify([
      { name: 'Protected paths', bucket: 'fail', workflow: 'Protected paths' },
      ...rows,
    ]),
  );
}

const GATED = ['Protected paths'];

describe('ship: a red check that is a human gate (#264)', () => {
  it('says wait, not rebase, when the base moved and only a gated check failed', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed({
        name: 'build',
        bucket: 'pending',
        workflow: 'CI',
      }),
      'GitHub runs': runs(
        { workflowName: 'Protected paths', conclusion: 'failure' },
        { workflowName: 'CI', conclusion: '' },
      ),
      'git merge-base --is-ancestor': baseMoved(),
    });
    const status = await ship(options(exec, { labelGatedChecks: GATED }));
    expect(status.state).toBe('ci-red');
    expect(status.diagnosis).toEqual({
      base: 'moved',
      rerunnable: [1],
      advice: 'wait',
      next:
        'Protected paths is a human gate; clearing it re-runs it, so there ' +
        'is nothing to rebase, re-run or fix',
    });
  });

  /**
  A look that read the check before it failed, and its run after.
  */
  const EARLY = ok(
    JSON.stringify([
      {
        name: 'Protected paths',
        bucket: 'pending',
        workflow: 'Protected paths',
      },
    ]),
  );
  const GATE_RUN = runs({
    workflowName: 'Protected paths',
    conclusion: 'failure',
  });

  it('looks once more, after a wait, when a run is red before its check (#459)', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'GitHub checks': [EARLY, protectedPathsFailed(), EARLY],
      'GitHub runs': GATE_RUN,
    });
    const waits: number[] = [];
    const status = await ship(
      options(exec, {
        labelGatedChecks: GATED,
        delay: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
      }),
    );
    expect(status.state).toBe('ci-red');
    expect(status.diagnosis?.advice).toBe('wait');
    expect(waits).toEqual([15_000]);
    expect(
      calls.filter(({ line }) => line.includes('/check-runs')),
    ).toHaveLength(2);
  });

  it('does not look again when a red check explains the red run', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed(),
      'GitHub runs': GATE_RUN,
    });
    await ship(options(exec, { labelGatedChecks: GATED }));
    expect(
      calls.filter(({ line }) => line.includes('/check-runs')),
    ).toHaveLength(1);
  });

  it('keeps what it saw when the second look cannot be read', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': [
        EARLY,
        ...Array.from({ length: 50 }, () => failed('HTTP 502')),
      ],
      'GitHub runs': GATE_RUN,
    });
    const status = await ship(options(exec, { labelGatedChecks: GATED }));
    expect(status.state).toBe('ci-red');
    expect(status.failing).toEqual(['Protected paths (failure)']);
    expect(status.diagnosis).toMatchObject({
      rerunnable: [1],
      advice: 'rerun-failed',
    });
  });

  it('says wait when the base has not moved either', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed(),
      'GitHub runs': runs({
        workflowName: 'Protected paths',
        conclusion: 'failure',
      }),
    });
    const status = await ship(options(exec, { labelGatedChecks: GATED }));
    expect(status.diagnosis).toMatchObject({
      base: 'contains',
      advice: 'wait',
    });
  });

  it('names two gated checks that failed', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed({
        name: 'Owner sign-off',
        bucket: 'fail',
        workflow: 'Protected paths',
      }),
    });
    const status = await ship(
      options(exec, { labelGatedChecks: [...GATED, 'Owner sign-off'] }),
    );
    expect(status.diagnosis?.next).toBe(
      'Protected paths and Owner sign-off are human gates; clearing each ' +
        're-runs it, so there is nothing to rebase, re-run or fix',
    );
  });

  it('names every gated check that failed, each once', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed(
        { name: 'Owner sign-off', bucket: 'fail', workflow: 'Protected paths' },
        {
          name: 'Security review',
          bucket: 'fail',
          workflow: 'Protected paths',
        },
        { name: 'Owner sign-off', bucket: 'fail', workflow: 'Protected paths' },
      ),
      'GitHub runs': runs({
        workflowName: 'Protected paths',
        conclusion: 'failure',
      }),
      'git merge-base --is-ancestor': baseMoved(),
    });
    const status = await ship(
      options(exec, {
        labelGatedChecks: [...GATED, 'Owner sign-off', 'Security review'],
      }),
    );
    expect(status.diagnosis).toMatchObject({
      advice: 'wait',
      next:
        'Protected paths, Owner sign-off and Security review are human ' +
        'gates; clearing each re-runs it, so there is nothing to rebase, ' +
        're-run or fix',
    });
  });

  it('gives the usual advice, not wait, when the base moved and a check off the list failed too', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed({
        name: 'build',
        bucket: 'fail',
        workflow: 'CI',
      }),
      'GitHub runs': runs(
        { workflowName: 'Protected paths', conclusion: 'failure' },
        { workflowName: 'CI', conclusion: 'failure' },
      ),
      'git merge-base --is-ancestor': baseMoved(),
    });
    const status = await ship(options(exec, { labelGatedChecks: GATED }));
    expect(status.diagnosis).toMatchObject({
      base: 'moved',
      advice: 'rerun-failed',
    });
  });

  it('still says rerun-failed for a check off the list when the base has not moved', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed({
        name: 'build',
        bucket: 'fail',
        workflow: 'CI',
      }),
      'GitHub runs': runs({ workflowName: 'CI', conclusion: 'failure' }),
    });
    const status = await ship(options(exec, { labelGatedChecks: GATED }));
    expect(status.diagnosis?.advice).toBe('rerun-failed');
  });

  it('does not say wait for a red run no gated check explains', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub checks': protectedPathsFailed(),
      'GitHub runs': runs(
        { workflowName: 'Protected paths', conclusion: 'failure' },
        { workflowName: 'Deploy', conclusion: 'startup_failure' },
      ),
      'git merge-base --is-ancestor': baseMoved(),
    });
    const status = await ship(options(exec, { labelGatedChecks: GATED }));
    expect(status.diagnosis?.advice).toBe('rerun-failed');
  });

  it('does not say wait for a required check that never reported', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'GitHub rules': ok('Protected paths\n'),
      'GitHub checks': ok('[]'),
    });
    const status = await ship(options(exec, { labelGatedChecks: GATED }));
    expect(status.state).toBe('ci-red');
    expect(status.diagnosis?.advice).toBe('fix');
  });

  it('gives the usual advice, not wait, when no check is listed as a gate', async () => {
    const { status } = await shipped({
      'GitHub checks': protectedPathsFailed(),
      'GitHub runs': runs({
        workflowName: 'Protected paths',
        conclusion: 'failure',
      }),
      'git merge-base --is-ancestor': baseMoved(),
    });
    expect(status.diagnosis?.advice).toBe('rerun-failed');
  });
});

/**
A branch pushed as `abc123`, PR 42, whose CI run 7 failed and passes on its
second attempt: the listing before the re-run, the one that sees the new
attempt, and the one the watch reads.
*/
function rerunAnswers(
  over: Record<string, ExecResult | ExecResult[]> = {},
): Record<string, ExecResult | ExecResult[]> {
  return {
    ...HAPPY,
    'GitHub checks': [FAILED_BUILD, ok(HAPPY_CHECKS)],
    'GitHub runs': [
      runs({ workflowName: 'CI', conclusion: 'failure', databaseId: 7 }),
      runs({ workflowName: 'CI', conclusion: '', databaseId: 7, attempt: 2 }),
      runs({
        workflowName: 'CI',
        conclusion: 'success',
        databaseId: 7,
        attempt: 2,
      }),
    ],
    ...over,
  };
}

async function rerun(
  answers: Record<string, ExecResult | ExecResult[]>,
  over: Partial<ShipOptions> = {},
): Promise<{ status: ShipStatus; delays: number[]; lines: string[] }> {
  const delays: number[] = [];
  const { exec, calls } = fakeExec(answers);
  const status = await ship(
    options(exec, {
      rerunFailed: true,
      delay: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
      ...over,
    }),
  );
  return { status, delays, lines: calls.map((call) => call.line) };
}

function wasRerun(lines: readonly string[]): boolean {
  return lines.some((line) => line.startsWith('gh run rerun'));
}

describe('ship --rerun-failed (#198)', () => {
  it('re-runs the failed jobs of the failed run, waits for the new attempt, and watches it', async () => {
    const { status, lines } = await rerun(rerunAnswers());
    expect(status).toMatchObject({
      state: 'green',
      pr: 42,
      failing: [],
      diagnosis: null,
      warnings: [],
    });
    const index = (prefix: string) =>
      lines.findIndex((line) => line.startsWith(prefix));
    expect(lines).toContain('gh run rerun 7 --failed');
    expect(index('gh run rerun 7 --failed')).toBeLessThan(
      lines.findLastIndex((line) => line.startsWith(CHECKS)),
    );
    expect(lines.filter((line) => line.startsWith(RUNS))).toHaveLength(11);
    expect(lines.some((line) => line.startsWith('git push'))).toBe(false);
    expect(lines.some((line) => line.startsWith('gh run watch'))).toBe(false);
  });

  it('waits for a run still going to finish, polling once a minute, before re-running it (#293)', async () => {
    const { lines } = await rerun(
      rerunAnswers({
        'GitHub checks': [
          ok(
            JSON.stringify([{ name: 'test', bucket: 'fail', workflow: 'CI' }]),
          ),
          ok(HAPPY_CHECKS),
        ],
        'GitHub runs': [
          runs({ workflowName: 'CI', conclusion: '', databaseId: 11 }),
          runs({
            workflowName: 'CI',
            conclusion: '',
            databaseId: 11,
            attempt: 2,
          }),
          runs({ workflowName: 'CI', conclusion: 'success', databaseId: 11 }),
        ],
      }),
    );
    const watched = lines.indexOf('gh run watch 11 --interval 60');
    expect(watched).toBeGreaterThan(-1);
    expect(watched).toBeLessThan(lines.indexOf('gh run rerun 11 --failed'));
  });

  it('waits until every re-run has a new attempt', async () => {
    const both = (second: number) =>
      runs(
        { workflowName: 'CI', conclusion: '', databaseId: 7, attempt: 2 },
        { workflowName: 'E2E', conclusion: '', databaseId: 8, attempt: second },
      );
    const { status, delays, lines } = await rerun(
      rerunAnswers({
        'GitHub runs': [
          runs(
            { workflowName: 'CI', conclusion: 'failure', databaseId: 7 },
            { workflowName: 'E2E', conclusion: 'failure', databaseId: 8 },
          ),
          both(1),
          both(2),
          ok('[]'),
        ],
      }),
    );
    expect(lines).toContain('gh run rerun 7 --failed');
    expect(lines).toContain('gh run rerun 8 --failed');
    expect(delays).toEqual([15_000, ...REGISTRATION]);
    expect(status.state).toBe('green');
  });

  it('looks again when the runs cannot be read while it waits', async () => {
    const { status, delays } = await rerun(
      rerunAnswers({
        'GitHub runs': [
          runs({ workflowName: 'CI', conclusion: 'failure', databaseId: 7 }),
          failed('HTTP 502: Bad Gateway'),
          runs({
            workflowName: 'CI',
            conclusion: '',
            databaseId: 7,
            attempt: 2,
          }),
          runs({ workflowName: 'CI', conclusion: 'success', databaseId: 7 }),
        ],
      }),
    );
    expect(status.state).toBe('green');
    expect(delays).toEqual([15_000, ...REGISTRATION]);
  });

  it('is an error, and watches nothing, when the new attempt never starts', async () => {
    const stuck = runs({
      workflowName: 'CI',
      conclusion: 'failure',
      databaseId: 7,
    });
    const { status, delays, lines } = await rerun(
      rerunAnswers({ 'GitHub runs': stuck }),
    );
    expect(status).toMatchObject({ state: 'error', pr: 42, diagnosis: null });
    expect(status.tail).toBe(
      'guardrails ship --rerun-failed: gh accepted the re-run, but run(s) 7 ' +
        'did not start a new attempt in time, so the checks were not watched.',
    );
    expect(delays).toHaveLength(8);
    expect(lines.filter((line) => line.startsWith(CHECKS))).toHaveLength(1);
  });

  it('diagnoses again when the re-run is red too', async () => {
    const { status } = await rerun(
      rerunAnswers({
        'GitHub checks': [FAILED_BUILD, FAILED_BUILD],
        'GitHub runs': [
          runs({ workflowName: 'CI', conclusion: 'failure', databaseId: 7 }),
          runs({
            workflowName: 'CI',
            conclusion: '',
            databaseId: 7,
            attempt: 2,
          }),
          runs({
            workflowName: 'CI',
            conclusion: 'failure',
            databaseId: 7,
            attempt: 2,
          }),
        ],
      }),
    );
    expect(status).toMatchObject({
      state: 'ci-red',
      failing: ['build', 'CI (failure)'],
      diagnosis: { base: 'contains', rerunnable: [7], advice: 'rerun-failed' },
    });
  });

  it('refuses when HEAD is not the commit origin has', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({ 'git ls-remote': ok('def456\trefs/heads/feat/x\n') }),
    );
    expect(status).toMatchObject({ state: 'error', diagnosis: null });
    expect(status.tail).toBe(
      'guardrails ship --rerun-failed: HEAD (abc123) is not the commit ' +
        'origin/feat/x has (def456), so the runs there did not test it. ' +
        'Ship it instead. Nothing was re-run.',
    );
    expect(wasRerun(lines)).toBe(false);
  });

  it('refuses without a pull request', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({ 'GitHub open pulls': NO_PULLS }),
    );
    expect(status).toMatchObject({ state: 'error', pr: null });
    expect(status.tail).toBe(
      'guardrails ship --rerun-failed: feat/x has no open pull request. Ship ' +
        'it instead. Nothing was re-run.',
    );
    expect(wasRerun(lines)).toBe(false);
  });

  it('re-runs and watches when the base moved since the commit was tested, warning that the rebase is still owed (#300)', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({ 'git merge-base --is-ancestor': failed('', 1) }),
    );
    expect(status).toMatchObject({
      state: 'green',
      pr: 42,
      url: 'https://github.com/o/r/pull/42',
      diagnosis: null,
    });
    expect(status.warnings).toEqual([
      'origin/main moved after abc123 was tested: the re-run tests the same ' +
        'merge as before, and a ruleset that requires an up-to-date branch ' +
        'still needs a rebase onto origin/main before merge',
    ]);
    expect(lines).toContain('git merge-base --is-ancestor origin/main abc123');
    expect(lines).toContain('gh run rerun 7 --failed');
    expect(lines.indexOf('gh run rerun 7 --failed')).toBeLessThan(
      lines.findLastIndex((line) => line.startsWith(CHECKS)),
    );
  });

  it('reports a red re-run after the base moved with its diagnosis and the warning (#300)', async () => {
    const { status } = await rerun(
      rerunAnswers({
        'git merge-base --is-ancestor': failed('', 1),
        'GitHub checks': [FAILED_BUILD, FAILED_BUILD],
        'GitHub runs': [
          runs({ workflowName: 'CI', conclusion: 'failure', databaseId: 7 }),
          runs({
            workflowName: 'CI',
            conclusion: '',
            databaseId: 7,
            attempt: 2,
          }),
          runs({
            workflowName: 'CI',
            conclusion: 'failure',
            databaseId: 7,
            attempt: 2,
          }),
        ],
      }),
    );
    expect(status).toMatchObject({
      state: 'ci-red',
      diagnosis: { base: 'moved', rerunnable: [7], advice: 'rerun-failed' },
    });
    expect(status.warnings).toEqual([
      'origin/main moved after abc123 was tested: the re-run tests the same ' +
        'merge as before, and a ruleset that requires an up-to-date branch ' +
        'still needs a rebase onto origin/main before merge',
    ]);
  });

  it('re-runs with a warning when the base cannot be fetched', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({ 'git fetch': failed('offline', 128) }),
    );
    expect(status.state).toBe('green');
    expect(status.warnings).toEqual([
      'could not fetch origin/main after CI, so whether it moved since this ' +
        'commit was tested was not checked',
    ]);
    expect(wasRerun(lines)).toBe(true);
  });

  it('says which call gh refused when the pull request cannot be read', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({
        'GitHub open pulls': failed('HTTP 403: Resource not accessible'),
      }),
    );
    expect(status).toMatchObject({ state: 'error', pr: null });
    expect(status.tail).toBe(
      'HTTP 403: Resource not accessible\nguardrails ship: stopped at ' +
        '`gh api repos/{owner}/{repo}/pulls`. Nothing was re-run.',
    );
    expect(wasRerun(lines)).toBe(false);
  });

  it('refuses when no failed run can be re-run', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({
        'GitHub runs': runs({
          workflowName: 'CI',
          conclusion: 'startup_failure',
        }),
        'GitHub checks': ok('[]'),
      }),
    );
    expect(status).toMatchObject({ state: 'error', pr: 42 });
    expect(status.tail).toBe(
      'guardrails ship --rerun-failed: no failed workflow run on abc123 has ' +
        'jobs to re-run. Fix the failing checks and ship again. Nothing was ' +
        're-run.',
    );
    expect(wasRerun(lines)).toBe(false);
  });

  it('is an error when the runs cannot be read', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({ 'GitHub runs': failed('HTTP 502: Bad Gateway') }),
    );
    expect(status).toMatchObject({
      state: 'error',
      pr: 42,
      tail:
        'HTTP 502: Bad Gateway\nguardrails ship: stopped at ' +
        '`gh api repos/{owner}/{repo}/actions/runs`.',
    });
    expect(wasRerun(lines)).toBe(false);
  });

  it('is an error, with what gh said, when gh refuses the re-run', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({
        'gh run rerun': failed(
          'run 7 cannot be rerun; its workflow file may be broken',
        ),
      }),
    );
    expect(status).toMatchObject({ state: 'error', pr: 42 });
    expect(status.tail).toBe(
      'run 7 cannot be rerun; its workflow file may be broken\n' +
        'guardrails ship: stopped at `gh run rerun`.',
    );
    expect(lines.filter((line) => line.startsWith(CHECKS))).toHaveLength(1);
  });

  it('stops before anything when gh cannot be used', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({
        'gh auth status': failed('You are not logged into any GitHub hosts.'),
        [REPOSITORY_READ]: failed('HTTP 401: Bad credentials'),
      }),
    );
    expect(status.state).toBe('error');
    expect(lines).toEqual([
      'git rev-parse --abbrev-ref HEAD',
      'gh auth status',
      REPOSITORY_READ,
    ]);
  });

  it('is an error when HEAD names no commit', async () => {
    const { status, lines } = await rerun(
      rerunAnswers({ 'git rev-parse HEAD': ok('') }),
    );
    expect(status.state).toBe('error');
    expect(status.tail).toMatch(
      /^guardrails ship: git rev-parse HEAD named no commit/,
    );
    expect(wasRerun(lines)).toBe(false);
  });

  it('appends its row to the run log, with its CI time and no push', async () => {
    await rerun(rerunAnswers(), {
      shipId: 'rerun-1',
      lockPath: path.join(root, 'gate.lock'),
      runClock: steppingClock(),
    });
    const [row] = parseRuns(readFileSync(logFile(), 'utf8'));
    expect(row).toMatchObject({
      kind: 'ship',
      ship: 'rerun-1',
      state: 'green',
      pr: 42,
      pushMs: 0,
      ciMs: 1000,
    });
  });
});

const PREFLIGHT_COMMANDS = ['npm run build', 'npm test'];

function withPreflight(
  exec: Exec,
  {
    commands = PREFLIGHT_COMMANDS,
    ...over
  }: Partial<ShipOptions> & { commands?: readonly string[] } = {},
): ShipOptions {
  return options(exec, {
    preflight: { commands, warnings: [] },
    ...over,
  });
}

function preflightCalls(calls: readonly Call[]): string[] {
  return calls
    .filter((call) => call.line.startsWith('sh -c'))
    .map((call) => call.line);
}

/**
The git answers that give the tree a fingerprint, so a pass is recorded.
*/
const FINGERPRINTED: Record<string, ExecResult | ExecResult[]> = {
  'git rev-parse --git-path index': ok('.git/index\n'),
  'git write-tree': ok('tree1\n'),
  'git merge-base main HEAD': ok('base1\n'),
};

function preflightRecord(): string {
  return path.join(root, '.guardrails', 'state', 'preflight-pass.json');
}

describe('ship: preflight commands (#243)', () => {
  it('runs each command in order, after the prechecks and before the gate', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    const status = await ship(withPreflight(exec));
    expect(status.state).toBe('green');
    expect(preflightCalls(calls)).toEqual([
      'sh -c npm run build',
      'sh -c npm test',
    ]);
    const first = indexOf(calls, 'sh -c npm run build');
    expect(first).toBeGreaterThan(
      indexOf(calls, 'git merge-base --is-ancestor'),
    );
    expect(first).toBeGreaterThan(indexOf(calls, 'git status --porcelain'));
    expect(indexOf(calls, 'sh -c npm test')).toBeLessThan(
      indexOf(calls, GATE_LINE),
    );
    expect(
      calls
        .filter((call) => call.line.startsWith('sh -c'))
        .map((call) => call.cwd),
    ).toEqual([root, root]);
  });

  it('runs the commands in the gate’s environment, with stdin closed', async () => {
    const seen: {
      env: NodeJS.ProcessEnv | undefined;
      input: string | undefined;
    }[] = [];
    const { exec: base } = fakeExec(HAPPY);
    const exec: Exec = (command, args, execOptions) => {
      if (command === 'sh') {
        seen.push({ env: execOptions?.env, input: execOptions?.input });
      }
      return base(command, args, execOptions);
    };
    await ship(
      withPreflight(exec, { commands: ['npm test'], shipId: 'ship-9' }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.env?.GUARDRAILS_SHIP_ID).toBe('ship-9');
    expect(seen[0]?.input).toBe('');
  });

  it('stops on a command that fails: names it, keeps its tail, and gates nothing', async () => {
    const printed = Array.from(
      { length: 60 },
      (_, index) => `line ${String(index)}`,
    );
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'GitHub open pulls': NO_PULLS,
      'sh -c npm run build': {
        stdout: printed.join('\n'),
        stderr: '',
        code: 2,
      },
    });
    const status = await ship(withPreflight(exec));
    expect(status).toMatchObject({
      state: 'preflight-failed',
      failing: ['npm run build'],
      pr: null,
      url: null,
    });
    const tail = status.tail.split('\n');
    expect(tail).toHaveLength(40);
    expect(tail.at(-1)).toBe(
      'guardrails ship: preflight "npm run build" exited 2. Nothing was ' +
        'pushed; the gate did not run.',
    );
    expect(tail.at(-2)).toBe('line 59');
    expect(indexOf(calls, GATE_LINE)).toBe(-1);
    expect(indexOf(calls, 'git push')).toBe(-1);
    expect(indexOf(calls, 'sh -c npm test')).toBe(-1);
  });

  it('still names the PR the branch already has when preflight fails', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'sh -c npm test': failed('1 failed'),
    });
    const status = await ship(withPreflight(exec));
    expect(status).toMatchObject({
      state: 'preflight-failed',
      failing: ['npm test'],
      pr: 42,
      url: 'https://github.com/o/r/pull/42',
    });
  });

  it.each([
    [
      'ended by a signal',
      {
        stdout: '',
        stderr: '',
        code: 0,
        signal: 'SIGKILL',
      } satisfies ExecResult,
      'was ended by SIGKILL before it finished',
    ],
    [
      'that could not start',
      {
        stdout: '',
        stderr: 'spawn sh ENOENT',
        code: 1,
        spawnFailed: true,
      } satisfies ExecResult,
      'could not be started',
    ],
  ])(
    'reads a command %s as an error, and gates nothing',
    async (_label, result, why) => {
      const { exec, calls } = fakeExec({
        ...HAPPY,
        'sh -c npm run build': result,
      });
      const status = await ship(withPreflight(exec));
      expect(status).toMatchObject({ state: 'error', failing: [], pr: 42 });
      expect(status.tail.split('\n').at(-1)).toBe(
        `guardrails ship: preflight "npm run build" ${why}. Nothing was pushed; ` +
          'the gate did not run.',
      );
      expect(indexOf(calls, GATE_LINE)).toBe(-1);
      expect(indexOf(calls, 'git push')).toBe(-1);
    },
  );

  it('runs nothing, and asks nothing more, for an empty or absent list', async () => {
    const baseline = fakeExec(HAPPY);
    await ship(options(baseline.exec));
    const empty = fakeExec(HAPPY);
    await ship(withPreflight(empty.exec, { commands: [] }));
    expect(preflightCalls(empty.calls)).toEqual([]);
    expect(empty.calls).toEqual(baseline.calls);
  });

  it('gates nothing when HEAD moved while the commands ran', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'git rev-parse HEAD': [ok('abc123\n'), ok('def456\n')],
    });
    const status = await ship(withPreflight(exec));
    expect(status).toMatchObject({ state: 'error', pr: 42 });
    expect(status.tail).toContain('HEAD moved from abc123 to def456');
    expect(status.tail).toContain('while preflight or the push gate ran');
    expect(indexOf(calls, GATE_LINE)).toBe(-1);
    expect(indexOf(calls, 'git push')).toBe(-1);
  });

  it('reports the entries the config dropped as warnings, first', async () => {
    const dropped = ['ship.preflight entry 2 is not a command; ignored'];
    const { exec } = fakeExec(HAPPY);
    const status = await ship(
      options(exec, {
        preflight: {
          commands: ['npm test'],
          warnings: dropped,
        },
      }),
    );
    expect(status.state).toBe('green');
    expect(status.warnings[0]).toBe(dropped[0]);
  });

  it('keeps the dropped-entry warnings when preflight fails', async () => {
    const dropped = ['ship.preflight entry 1 is not a command; ignored'];
    const { exec } = fakeExec({ ...HAPPY, 'sh -c npm test': failed('red') });
    const status = await ship(
      options(exec, {
        preflight: {
          commands: ['npm test'],
          warnings: dropped,
        },
      }),
    );
    expect(status.state).toBe('preflight-failed');
    expect(status.warnings).toEqual(dropped);
  });

  it('never runs preflight for --rerun-failed', async () => {
    const { exec, calls } = fakeExec(HAPPY);
    await ship(withPreflight(exec, { rerunFailed: true }));
    expect(preflightCalls(calls)).toEqual([]);
  });
});

/**
What `guardrails lock` prints last for a run it stopped at its cap.
*/
const CAPPED_LINE = holdCapLine('sh', 1_203_000, {
  ms: 1_200_000,
  basis: 'history',
  samples: 7,
  medianMs: 300_000,
});

describe('ship: a preflight stopped at its hold cap (#421)', () => {
  it('reads exit 124 with the hold-cap line as preflight-hung, with how long it held', async () => {
    const { exec, calls } = fakeExec({
      ...HAPPY,
      'sh -c npm run build': {
        stdout: 'building',
        stderr: `${CAPPED_LINE}\n`,
        code: 124,
      },
    });
    const status = await ship(withPreflight(exec));
    expect(status).toMatchObject({
      state: 'preflight-hung',
      failing: ['npm run build'],
      pr: 42,
    });
    const tail = status.tail.split('\n');
    expect(tail).toContain(CAPPED_LINE);
    expect(tail.at(-1)).toBe(
      'guardrails ship: preflight "npm run build" held the gate lock ' +
        '20m03s, past its 20m00s cap, and was stopped. Nothing was pushed; ' +
        'the gate did not run.',
    );
    expect(indexOf(calls, GATE_LINE)).toBe(-1);
    expect(indexOf(calls, 'git push')).toBe(-1);
  });

  it('says only that it held past its cap when the line names no times', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'sh -c npm run build': failed(HOLD_CAP_MARKER, 124),
    });
    const status = await ship(withPreflight(exec));
    expect(status.state).toBe('preflight-hung');
    expect(status.tail.split('\n').at(-1)).toBe(
      'guardrails ship: preflight "npm run build" held the gate lock past ' +
        'its cap, and was stopped. Nothing was pushed; the gate did not run.',
    );
  });

  it('keeps an exit 124 without the hold-cap line as preflight-failed', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'sh -c npm run build': failed('timeout: sending signal', 124),
    });
    const status = await ship(withPreflight(exec));
    expect(status.state).toBe('preflight-failed');
  });

  it('keeps the hold-cap line with another exit code as preflight-failed', async () => {
    // A test that prints the line is not a run stopped at its cap.
    const { exec } = fakeExec({
      ...HAPPY,
      'sh -c npm run build': failed(CAPPED_LINE, 1),
    });
    const status = await ship(withPreflight(exec));
    expect(status.state).toBe('preflight-failed');
  });

  it('names the state and the command on the summary line', () => {
    const line = shipSummary(
      {
        state: 'preflight-hung',
        branch: 'feat/x',
        pr: null,
        url: null,
        failing: ['npm test'],
        tail: '',
        finishedAt: '',
        warnings: [],
        pointer: null,
        diagnosis: null,
      },
      's.json',
    );
    expect(line).toBe(
      'guardrails ship: preflight-hung — feat/x, no PR; failing: npm test (status: s.json)',
    );
  });
});

describe('ship: the preflight pass record (#243)', () => {
  it('records a pass, and a second ship of the same tree runs no command', async () => {
    const first = fakeExec({ ...HAPPY, ...FINGERPRINTED });
    await ship(withPreflight(first.exec));
    expect(preflightCalls(first.calls)).toHaveLength(2);
    expect(existsSync(preflightRecord())).toBe(true);

    const second = fakeExec({ ...HAPPY, ...FINGERPRINTED });
    const status = await ship(withPreflight(second.exec));
    expect(status.state).toBe('green');
    expect(preflightCalls(second.calls)).toEqual([]);
    expect(indexOf(second.calls, GATE_LINE)).toBeGreaterThan(-1);
  });

  it('leaves the record as it was when a command fails', async () => {
    const first = fakeExec({ ...HAPPY, ...FINGERPRINTED });
    await ship(withPreflight(first.exec, { commands: ['npm test'] }));
    const before = readFileSync(preflightRecord(), 'utf8');

    const second = fakeExec({
      ...HAPPY,
      ...FINGERPRINTED,
      'sh -c npm run build': failed('red'),
    });
    const status = await ship(withPreflight(second.exec));
    expect(status.state).toBe('preflight-failed');
    expect(readFileSync(preflightRecord(), 'utf8')).toBe(before);
  });
});

describe('classifyPushFailure: a hook stopped by preflight (#243)', () => {
  const STOPPED = 'guardrails: push stopped — preflight "npm test" failed';

  it('reads the preflight line as preflight-failed', () => {
    expect(classifyPushFailure(failed(`1 failed\n${STOPPED}`))).toBe(
      'preflight-failed',
    );
  });

  it('is still a gate block when the gate’s own line comes last', () => {
    expect(
      classifyPushFailure(
        failed(
          `${STOPPED}\nsrc/a.ts:1 [stryker/survived]\n` +
            "guardrails: push blocked — resolve violations or run 'guardrails verify'.",
        ),
      ),
    ).toBe('gate-blocked');
  });

  it('reads a preflight that reached no verdict as an error', () => {
    expect(
      classifyPushFailure(
        failed(
          'guardrails: preflight "npm test" was ended by SIGTERM before it finished.\n' +
            `${preflightErrorLine('npm test')}\nerror: failed to push some refs`,
        ),
      ),
    ).toBe('error');
  });

  it('names a multi-line command the hook stopped on', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed(
        `1 failed\n${preflightFailedLine('npm run build\nnpm test')}\n` +
          'error: failed to push some refs',
      ),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'preflight-failed',
      failing: ['npm run build\nnpm test'],
    });
  });

  it('names the command the hook stopped on', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed(
        `1 failed\n${STOPPED}\nerror: failed to push some refs`,
      ),
    });
    const status = await ship(options(exec));
    expect(status).toMatchObject({
      state: 'preflight-failed',
      failing: ['npm test'],
      pr: 42,
    });
  });

  it('names nothing when the hook’s line carries no command', async () => {
    const { exec } = fakeExec({
      ...HAPPY,
      'git push': failed(
        'guardrails: push stopped — preflight\nerror: failed to push some refs',
      ),
    });
    const status = await ship(options(exec));
    expect(status.state).toBe('preflight-failed');
    expect(status.failing).toEqual([]);
  });
});
