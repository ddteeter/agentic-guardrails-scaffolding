/**
`guardrails swift-mutate --request <file>` (GR-15): the CLI's side of the
Swift mutation runner. `--all` (#395) is at the end. The runner declares the spawn it needs and the CLI
supplies it; what is held here is that every command it starts is in a
process group of its own (so a run that is out of time is interrupted,
which is what stops `swift test`'s helper), and where its lines go.
*/

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type CliDependencies, runCommand } from '../src/cli-core.js';
import type { Exec } from '../src/exec.js';

// See cli-core.test.ts: a hook's environment must not re-root these runs.
delete process.env.CLAUDE_PROJECT_DIR;

type ExecOptions = Parameters<Exec>[2];

let root: string;
let errors: string[];
let calls: { command: string; args: string[]; options: ExecOptions }[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-cli-swift-mutate-'));
  errors = [];
  calls = [];
  mkdirSync(path.join(root, 'Sources/Core'), { recursive: true });
  writeFileSync(
    path.join(root, 'Sources/Core/Tier.swift'),
    'let big = a >= b\n',
  );
  writeFileSync(
    path.join(root, 'request.json'),
    JSON.stringify({
      packageRoot: '.',
      files: [{ path: 'Sources/Core/Tier.swift' }],
      sandboxRoot: 'box',
      reportPath: 'report.json',
      workers: 1,
    }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env.GUARDRAILS_SWIFT_MUTATE_TEST;
});

function dependencies(env?: NodeJS.ProcessEnv): CliDependencies {
  return {
    cwd: root,
    exec: (command, args, options) => {
      calls.push({ command, args, options });
      return Promise.resolve({ stdout: '', stderr: '', code: 0 });
    },
    readStdin: () => Promise.resolve(''),
    selfPath: path.join(root, 'node_modules', 'guardrails-core', 'cli.mjs'),
    stdout: () => {
      // The runner prints nothing to stdout.
    },
    stderr: (text) => {
      errors.push(text);
    },
    ...(env !== undefined && { env }),
  };
}

describe('guardrails swift-mutate', () => {
  it('runs the request through the CLI’s exec, every command in its own process group', async () => {
    const code = await runCommand(
      'swift-mutate',
      ['--request', 'request.json'],
      dependencies({ PATH: '/bin', MARK: 'yes' }),
    );

    expect(code).toBe(0);
    expect(calls.map((call) => call.command)).toStrictEqual([
      'rsync',
      'swift',
      'swift',
      'swift',
      'swift',
      'swift',
      'swift',
    ]);
    const sandbox = path.join(root, 'box', path.basename(root), '0');
    expect(calls.map((call) => call.options)).toStrictEqual([
      { cwd: root, env: { PATH: '/bin', MARK: 'yes' }, processGroup: true },
      ...Array.from({ length: 2 }, () => ({
        cwd: sandbox,
        env: { PATH: '/bin', MARK: 'yes' },
        timeoutMs: 120_000,
        processGroup: true,
      })),
      ...Array.from({ length: 2 }, () => [
        {
          cwd: sandbox,
          env: { PATH: '/bin', MARK: 'yes' },
          timeoutMs: 120_000,
          processGroup: true,
        },
        {
          cwd: sandbox,
          env: { PATH: '/bin', MARK: 'yes' },
          timeoutMs: expect.any(Number) as number,
          processGroup: true,
        },
      ]).flat(),
    ]);
    const report = JSON.parse(
      readFileSync(path.join(root, 'report.json'), 'utf8'),
    ) as { files: Record<string, { mutants: { status: string }[] }> };
    expect(
      report.files['Sources/Core/Tier.swift']?.mutants.map(
        (mutant) => mutant.status,
      ),
    ).toStrictEqual(['Survived', 'Survived']);
  });

  it('runs a request named in one argument, not the whole scope', async () => {
    const code = await runCommand(
      'swift-mutate',
      ['--request=request.json'],
      dependencies({}),
    );

    expect(code).toBe(0);
    expect(calls[0]?.command).toBe('rsync');
  });

  it('says what it did on stderr, a line at a time', async () => {
    await runCommand(
      'swift-mutate',
      ['--request', 'request.json'],
      dependencies({}),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(
      /^swift-mutate: \.: 2 mutant\(s\): 0 killed, 2 survived, .* s\)\n$/,
    );
  });

  it('uses the process environment when it is handed none', async () => {
    process.env.GUARDRAILS_SWIFT_MUTATE_TEST = 'inherited';

    await runCommand(
      'swift-mutate',
      ['--request', 'request.json'],
      dependencies(),
    );

    // The environment is handed on as it is, so it is read before the
    // variable is taken back out (in `afterEach`).
    expect(calls[0]?.options?.env).toHaveProperty(
      'GUARDRAILS_SWIFT_MUTATE_TEST',
      'inherited',
    );
  });

  it('exits 3 with the usage when no request is named', async () => {
    const code = await runCommand('swift-mutate', [], dependencies({}));

    expect(code).toBe(3);
    expect(errors).toStrictEqual([
      'usage: npx --no-install guardrails-core swift-mutate --request <file> | --all\n',
    ]);
  });

  it('is listed in the usage of an unknown command', async () => {
    await runCommand('nope', [], dependencies({}));

    expect(errors.join('')).toContain(
      '  swift-mutate --request <file> | --all\n',
    );
  });
});

/**
A repository with one Swift stack whose git tracks `tracked`, and every
other command answering nothing.
*/
function wholeRun(
  given: { tracked?: string[]; config?: unknown } = {},
): CliDependencies {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify(
      given.config ?? {
        stacks: [{ pack: 'swift', root: '.', mutate: ['Sources/**'] }],
      },
    ),
  );
  return {
    ...dependencies({}),
    exec: (command, args, options) => {
      calls.push({ command, args, options });
      const stdout =
        command === 'git' && args[0] === 'ls-files'
          ? (given.tracked ?? []).join('\0')
          : '';
      return Promise.resolve({ stdout, stderr: '', code: 0 });
    },
  };
}

describe('guardrails swift-mutate --all', () => {
  it.each([
    ['--all', '--request', 'request.json'],
    ['--all', '--request=request.json'],
    ['--all', '--workers=2'],
  ])('refuses anything beside it: %s %s', async (...args) => {
    expect(await runCommand('swift-mutate', args, wholeRun())).toBe(3);
    expect(errors).toStrictEqual([
      'usage: npx --no-install guardrails-core swift-mutate --request <file> | --all\n',
    ]);
    expect(calls).toStrictEqual([]);
  });

  it('exits 1, naming the stack, when git tracks no file in scope', async () => {
    const code = await runCommand(
      'swift-mutate',
      ['--all'],
      wholeRun({ tracked: ['README.md'] }),
    );

    expect(code).toBe(1);
    expect(errors[0]).toMatch(
      /^guardrails\.config\.json:\? \[guardrails\/analyzer-failed\] swift-mutate --all tested NO mutant: .* the Swift stack at \.\. \(guardrails\)\n$/,
    );
    expect(errors[1]).toBe('guardrails: 1 error(s), 0 warning(s).\n');
  });

  it('exits 1 in a repository that configures no stacks', async () => {
    const code = await runCommand(
      'swift-mutate',
      ['--all'],
      wholeRun({ config: {} }),
    );

    expect(code).toBe(1);
    expect(errors[0]).toContain('configures no Swift stack.');
  });

  it('reports a stack it could not read', async () => {
    await runCommand(
      'swift-mutate',
      ['--all'],
      wholeRun({ config: { stacks: [{ pack: 'cobol', root: '.' }] } }),
    );

    expect(errors[0]).toContain('[guardrails/stack-malformed]');
  });
});
