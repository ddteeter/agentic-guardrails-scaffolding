/**
 * The Swift mutation runner's sandbox (GR-15): where a worker's mirror of
 * the package is, how it is synced, and how a mutant is written and taken
 * back out. The commands are the ones measured by hand and then by the live
 * suite; here they are held as text against a fake spawn.
 */

import { describe, expect, it } from 'vitest';

import type { MutationRequest } from '../src/swift-mutate/request.js';
import {
  type Files,
  type SpawnResult,
  killLeftovers,
  didRestoreSource,
  sandboxFor,
  syncSandbox,
  writeSource,
} from '../src/swift-mutate/sandbox.js';

const REQUEST: MutationRequest = {
  packageRoot: 'ios/Packages/Core',
  localDependencies: ['ios/Packages/Base'],
  files: [{ path: 'Sources/Core/Tier.swift' }],
  testFilter: [],
  operators: 'default',
  workers: 2,
  sandboxRoot: '.guardrails/mutation',
  timeoutFactor: 1.5,
  timeoutMs: 5000,
  buildTimeoutMs: 120_000,
  reportPath: 'report.json',
};

const OK: SpawnResult = { code: 0, stdout: '', stderr: '' };

interface Call {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function recorder(results: readonly SpawnResult[] = []) {
  const calls: Call[] = [];
  const made: string[] = [];
  let next = 0;
  return {
    calls,
    made,
    context: {
      cwd: '/repo',
      env: { DEVELOPER_DIR: '/xcode' },
      makeDirectory: (directory: string) => {
        made.push(directory);
      },
      spawn: (
        command: string,
        args: string[],
        options: { cwd: string; env: NodeJS.ProcessEnv },
      ) => {
        calls.push({ command, args, cwd: options.cwd, env: options.env });
        const result = results[next] ?? OK;
        next += 1;
        return Promise.resolve(result);
      },
    },
  };
}

function memoryFiles(initial: Record<string, string> = {}) {
  const held = new Map(Object.entries(initial));
  const files: Pick<Files, 'read' | 'write'> = {
    read: (file) => held.get(file),
    write: (file, text) => {
      held.set(file, text);
    },
  };
  return { held, files };
}

describe('sandboxFor', () => {
  it('is the worker’s directory under the package’s name, with the package at its own path inside', () => {
    expect(sandboxFor(REQUEST, '/repo', 1)).toStrictEqual({
      root: '/repo/.guardrails/mutation/Core/1',
      packageDirectory: '/repo/.guardrails/mutation/Core/1/ios/Packages/Core',
    });
  });

  it('keeps an absolute sandbox root as it is', () => {
    const request = { ...REQUEST, sandboxRoot: '/var/sandboxes' };

    expect(sandboxFor(request, '/repo', 0)).toStrictEqual({
      root: '/var/sandboxes/Core/0',
      packageDirectory: '/var/sandboxes/Core/0/ios/Packages/Core',
    });
  });

  it('names a package at the working directory after that directory', () => {
    const request = { ...REQUEST, packageRoot: '.' };

    expect(sandboxFor(request, '/work/Demo', 0)).toStrictEqual({
      root: '/work/Demo/.guardrails/mutation/Demo/0',
      packageDirectory: '/work/Demo/.guardrails/mutation/Demo/0',
    });
  });
});

describe('syncSandbox', () => {
  it('mirrors the package and each local dependency at its own path, keeping each .build', async () => {
    const { calls, made, context } = recorder();
    const sandbox = sandboxFor(REQUEST, '/repo', 0);

    const problem = await syncSandbox(context, REQUEST, sandbox);

    expect(problem).toBeUndefined();
    expect(made).toStrictEqual([
      '/repo/.guardrails/mutation/Core/0/ios/Packages/Core',
      '/repo/.guardrails/mutation/Core/0/ios/Packages/Base',
    ]);
    expect(calls).toStrictEqual([
      {
        command: 'rsync',
        args: [
          '-a',
          '--delete',
          '--exclude',
          '.build',
          '/repo/ios/Packages/Core/',
          '/repo/.guardrails/mutation/Core/0/ios/Packages/Core/',
        ],
        cwd: '/repo',
        env: { DEVELOPER_DIR: '/xcode' },
      },
      {
        command: 'rsync',
        args: [
          '-a',
          '--delete',
          '--exclude',
          '.build',
          '/repo/ios/Packages/Base/',
          '/repo/.guardrails/mutation/Core/0/ios/Packages/Base/',
        ],
        cwd: '/repo',
        env: { DEVELOPER_DIR: '/xcode' },
      },
    ]);
  });

  it('keeps the sandboxes out of a mirror of the directory that holds them', async () => {
    const { calls, context } = recorder();
    const request = { ...REQUEST, packageRoot: '.', localDependencies: [] };

    await syncSandbox(context, request, sandboxFor(request, '/repo', 0));

    expect(calls.map((call) => call.args)).toStrictEqual([
      [
        '-a',
        '--delete',
        '--exclude',
        '.build',
        '--exclude',
        '/.guardrails/mutation',
        '/repo/',
        '/repo/.guardrails/mutation/repo/0/',
      ],
    ]);
  });

  it('adds no exclusion for sandboxes kept somewhere else', async () => {
    const { calls, context } = recorder();
    const request = {
      ...REQUEST,
      packageRoot: '.',
      localDependencies: [],
      sandboxRoot: '/var/sandboxes',
    };

    await syncSandbox(context, request, sandboxFor(request, '/repo', 0));

    expect(calls[0]?.args).toStrictEqual([
      '-a',
      '--delete',
      '--exclude',
      '.build',
      '/repo/',
      '/var/sandboxes/repo/0/',
    ]);
  });

  it('adds no exclusion for a sandbox root that is the mirrored directory itself', async () => {
    const { calls, context } = recorder();
    const request = {
      ...REQUEST,
      packageRoot: 'ios',
      localDependencies: [],
      sandboxRoot: 'ios',
    };

    await syncSandbox(context, request, sandboxFor(request, '/repo', 0));

    expect(calls[0]?.args).toStrictEqual([
      '-a',
      '--delete',
      '--exclude',
      '.build',
      '/repo/ios/',
      '/repo/ios/ios/0/ios/',
    ]);
  });

  it.each([
    [
      'exits non-zero',
      { code: 23, stdout: 'partial\n', stderr: 'rsync: boom\n' },
    ],
    [
      'is killed',
      { code: 0, signal: 'SIGKILL', stdout: '', stderr: 'rsync: boom\n' },
    ],
  ])(
    'stops at the first sync that %s and says which',
    async (_name, failure) => {
      const { calls, context } = recorder([failure]);

      const problem = await syncSandbox(
        context,
        REQUEST,
        sandboxFor(REQUEST, '/repo', 0),
      );

      expect(problem).toBe(
        'could not mirror ios/Packages/Core into the sandbox: rsync: boom',
      );
      expect(calls).toHaveLength(1);
    },
  );

  it('names the dependency whose sync failed', async () => {
    const { context } = recorder([
      OK,
      { code: 1, stdout: '', stderr: ' no \n' },
    ]);

    const problem = await syncSandbox(
      context,
      REQUEST,
      sandboxFor(REQUEST, '/repo', 0),
    );

    expect(problem).toBe(
      'could not mirror ios/Packages/Base into the sandbox: no',
    );
  });
});

describe('writeSource and didRestoreSource', () => {
  const sandbox = sandboxFor(REQUEST, '/repo', 0);
  const target = `${sandbox.packageDirectory}/Sources/Core/Tier.swift`;

  it('writes the text at the file’s place in the mirrored package', () => {
    const { held, files } = memoryFiles();

    writeSource(files, sandbox, 'Sources/Core/Tier.swift', 'mutated');

    expect([...held]).toStrictEqual([[target, 'mutated']]);
  });

  it('puts the original back and says it is back', () => {
    const { held, files } = memoryFiles({ [target]: 'mutated' });

    const isRestored = didRestoreSource(
      files,
      sandbox,
      'Sources/Core/Tier.swift',
      'original',
    );

    expect(isRestored).toBe(true);
    expect(held.get(target)).toBe('original');
  });

  it('says so when what is on disk afterwards is not the original', () => {
    // A disk that keeps what it had: the write goes nowhere.
    const { files } = memoryFiles({ [target]: 'something else' });
    const dropped: string[] = [];
    const deaf = {
      read: files.read,
      write: (file: string) => {
        dropped.push(file);
      },
    };

    expect(
      didRestoreSource(deaf, sandbox, 'Sources/Core/Tier.swift', 'original'),
    ).toBe(false);
    expect(dropped).toStrictEqual([target]);
  });

  it('says so when the file cannot be read back', () => {
    const { files } = memoryFiles();
    const dropped: string[] = [];
    const deaf = {
      read: files.read,
      write: (file: string) => {
        dropped.push(file);
      },
    };

    expect(
      didRestoreSource(deaf, sandbox, 'Sources/Core/Tier.swift', 'original'),
    ).toBe(false);
    expect(dropped).toStrictEqual([target]);
  });
});

describe('killLeftovers', () => {
  it('kills whatever still runs from the worker’s sandbox, by its path as a literal', async () => {
    const { calls, context } = recorder([{ code: 1, stdout: '', stderr: '' }]);
    const sandbox = {
      root: '/re.po/a+b/0',
      packageDirectory: '/re.po/a+b/0/p',
    };

    await killLeftovers(context, sandbox);

    expect(calls).toStrictEqual([
      {
        command: 'pkill',
        args: ['-KILL', '-f', String.raw`/re\.po/a\+b/0/`],
        cwd: '/repo',
        env: { DEVELOPER_DIR: '/xcode' },
      },
    ]);
  });
});
