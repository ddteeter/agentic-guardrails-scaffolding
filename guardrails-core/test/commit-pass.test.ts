import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  type CommitPassInput,
  commitPassKey,
  unknownCommitReason,
  isFreshPass,
} from '../src/commit-pass.js';
import { saveCloneRecord } from '../src/clone-check.js';
import { loadConfig } from '../src/config.js';
import { type Exec, type ExecResult, spawnExec } from '../src/exec.js';
import {
  type CommitGateOptions,
  type CommitGateResult,
  runCommitGate,
} from '../src/gate.js';
import { packageVersion } from '../src/package-root.js';
import type { StackConfig } from '../src/packs/pack.js';
import { implicitStacks } from '../src/packs/stacks.js';
import {
  loadCommitPass,
  loadLeases,
  saveCommitPass,
  saveLeases,
  stateDirectory,
} from '../src/state-store.js';
import { withoutGitVariables } from '../src/tree-fingerprint.js';

const HOUR = 60 * 60 * 1000;

/**
The finished repository, copied for each test: building it takes a dozen git
calls.
*/
let template: string;
let root: string;

/**
Real commands, but git runs only where it is told to and never inherits a
`GIT_*` variable: this suite runs under a git hook and inside stryker's
sandbox, where either would reach the real repository.
*/
const realExec: Exec = async (command, arguments_, options) =>
  command === 'git' && options?.cwd === undefined
    ? { stdout: '', stderr: 'git was given no directory', code: 128 }
    : spawnExec(command, arguments_, {
        ...options,
        env: options?.env ?? withoutGitVariables(process.env),
      });

async function git(...arguments_: string[]): Promise<string> {
  const result = await spawnExec('git', arguments_, {
    cwd: root,
    env: withoutGitVariables(process.env),
  });
  if (result.code !== 0) {
    throw new Error(`git ${arguments_.join(' ')}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
}

/**
A change that only writes a file.
*/
function writing(file: string, content: string): () => Promise<void> {
  return () => {
    write(file, content);
    return Promise.resolve();
  };
}

async function commitAll(message: string): Promise<void> {
  await git('add', '-A');
  await git('commit', '-q', '-m', message);
}

/**
A branch one commit past `main`, with a change to `src/a.ts` staged.
*/
beforeAll(async () => {
  template = mkdtempSync(path.join(tmpdir(), 'guardrails-commit-pass-'));
  root = template;
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test');
  write('.gitignore', 'node_modules/\n.guardrails/\nignored/\n');
  write('node_modules/.package-lock.json', '{}');
  write('src/a.ts', 'export const a = 1;\n');
  write('package.json', '{"devDependencies":{"eslint":"*"}}\n');
  await commitAll('first');
  await git('checkout', '-q', '-b', 'topic');
  write('src/b.ts', 'export const b = 1;\n');
  await commitAll('second');
  write('src/a.ts', 'export const a = 2;\n');
  await git('add', '-A');
});

afterAll(() => {
  rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-commit-pass-'));
  cpSync(template, root, { recursive: true, preserveTimestamps: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function input(over: Partial<CommitPassInput> = {}): CommitPassInput {
  return {
    exec: realExec,
    repoRoot: root,
    baseBranch: 'main',
    environment: withoutGitVariables(process.env),
    ...over,
  };
}

function ok(stdout: string): ExecResult {
  return { stdout, stderr: '', code: 0 };
}

/**
Real commands, except the ones `answer` answers.
*/
function answering(answer: (line: string) => ExecResult | undefined): Exec {
  return async (command, arguments_, options) =>
    answer([command, ...arguments_].join(' ')) ??
    realExec(command, arguments_, options);
}

/**
A developer directory that holds an xcodebuild.
*/
function xcode(name: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), `${name}-`));
  mkdirSync(path.join(directory, 'usr', 'bin'), { recursive: true });
  writeFileSync(path.join(directory, 'usr', 'bin', 'xcodebuild'), '');
  return directory;
}

/**
An `xcrun` that names the Xcode it was run under.
*/
const namingXcode: Exec = async (command, arguments_, options) =>
  command === 'xcrun'
    ? ok(`${arguments_.join(' ')} ${options?.env?.DEVELOPER_DIR ?? ''}\n`)
    : realExec(command, arguments_, options);

describe('commitPassKey', () => {
  it('is the same for the same commit', async () => {
    const key = await commitPassKey(input());
    expect(key).toBeDefined();
    expect(await commitPassKey(input())).toBe(key);
  });

  it('holds each part it promises, in order', async () => {
    const installed = createHash('sha256').update('{}').digest('hex');
    const parts: unknown = JSON.parse((await commitPassKey(input())) ?? '');
    expect(parts).toEqual([
      await git('write-tree'),
      await git('rev-parse', 'HEAD'),
      'none',
      'main',
      await git('rev-parse', 'main'),
      packageVersion(),
      process.version,
      installed,
      'none',
      'none',
      'none',
    ]);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'one staged byte',
      async () => {
        write('src/a.ts', 'export const a = 3;\n');
        await git('add', '-A');
      },
    ],
    ['HEAD', () => git('commit', '-q', '--amend', '--only', '-m', 'renamed')],
    [
      'what is being merged',
      async () => {
        const main = await git('rev-parse', 'main');
        write('.git/MERGE_HEAD', `${main}\n`);
      },
    ],
    [
      'the merge-base',
      async () => {
        await git('branch', '-f', 'main', 'HEAD');
      },
    ],
    [
      'the packages npm installed',
      writing('node_modules/.package-lock.json', '{"a":1}'),
    ],
    [
      'the packages pnpm installed',
      writing('node_modules/.pnpm/lock.yaml', 'a: 1'),
    ],
    [
      'the packages yarn installed',
      writing('node_modules/.yarn-state.yml', 'a: 1'),
    ],
  ])('changes with %s', async (_part, change) => {
    const before = await commitPassKey(input());
    await change();
    const after = await commitPassKey(input());
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
  });

  it('changes with the second of two commits being merged', async () => {
    const main = await git('rev-parse', 'main');
    write('.git/MERGE_HEAD', `${main}\n${main}\n`);
    const two = await commitPassKey(input());
    write('.git/MERGE_HEAD', `${main}\n${await git('rev-parse', 'HEAD')}\n`);
    expect(await commitPassKey(input())).not.toBe(two);
  });

  it('changes with what Yarn 1 installed', async () => {
    const before = await commitPassKey(input());
    write('node_modules/.yarn-integrity', 'a');
    expect(await commitPassKey(input())).not.toBe(before);
  });

  it('is no memo when nothing says what is installed at the root', async () => {
    rmSync(path.join(root, 'node_modules/.package-lock.json'));
    expect(await commitPassKey(input())).toBeUndefined();
  });

  it('reads a stack’s own packages, and is no memo when they are unknown', async () => {
    const stacks = implicitStacks().map((stack) => ({ ...stack, root: 'web' }));
    const none = await commitPassKey(input({ stacks }));
    expect(none).toBe(await commitPassKey(input()));
    write('web/node_modules/tool/index.js', '');
    expect(await commitPassKey(input({ stacks }))).toBeUndefined();
    write('web/node_modules/.package-lock.json', '{"a":1}');
    const one = await commitPassKey(input({ stacks }));
    write('web/node_modules/.package-lock.json', '{"a":2}');
    expect(one).toBeDefined();
    expect(await commitPassKey(input({ stacks }))).not.toBe(one);
  });

  it('is no memo, not an error, when a file it reads cannot be read', async () => {
    rmSync(path.join(root, 'node_modules/.package-lock.json'));
    mkdirSync(path.join(root, 'node_modules/.package-lock.json'));
    expect(await commitPassKey(input())).toBeUndefined();
  });

  it('changes with the installed packages, not only with their presence', async () => {
    write('node_modules/.package-lock.json', '{"a":1}');
    const before = await commitPassKey(input());
    write('node_modules/.package-lock.json', '{"a":2}');
    expect(await commitPassKey(input())).not.toBe(before);
  });

  it('changes with the base, where two bases share a merge-base', async () => {
    await git('branch', 'release', 'main');
    expect(await commitPassKey(input({ baseBranch: 'release' }))).not.toBe(
      await commitPassKey(input()),
    );
  });

  it('names origin’s base where only that resolves', async () => {
    await git('update-ref', 'refs/remotes/origin/trunk', 'main');
    expect(await commitPassKey(input({ baseBranch: 'trunk' }))).toContain(
      '"origin/trunk"',
    );
  });

  it.each<[string, () => Promise<unknown>]>([
    ['an unstaged edit', writing('src/a.ts', 'export const a = 9;\n')],
    ['an untracked file', writing('src/new.ts', 'export {};\n')],
    ['a base that does not resolve', () => git('branch', '-D', 'main')],
  ])('is no memo with %s', async (_what, change) => {
    await change();
    expect(await commitPassKey(input())).toBeUndefined();
  });

  it('does not mind a file git ignores', async () => {
    const before = await commitPassKey(input());
    write('ignored/notes.txt', 'x\n');
    expect(await commitPassKey(input())).toBe(before);
  });

  it('is no memo when git commits from another index', async () => {
    const environment = withoutGitVariables(process.env);
    const other = path.join(root, '.git', 'next-index-1.lock');
    const own = path.join(root, '.git', 'index');
    expect(
      await commitPassKey(
        input({ environment: { ...environment, GIT_INDEX_FILE: other } }),
      ),
    ).toBeUndefined();
    // Git names its own index to a hook, absolutely or from the root.
    for (const GIT_INDEX_FILE of [own, '.git/index']) {
      expect(
        await commitPassKey(
          input({ environment: { ...environment, GIT_INDEX_FILE } }),
        ),
      ).toBe(await commitPassKey(input()));
    }
  });

  it('reads the process’s own environment by default', async () => {
    vi.stubEnv('GIT_INDEX_FILE', path.join(root, 'elsewhere'));
    try {
      expect(
        await commitPassKey(input({ environment: undefined })),
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    'git rev-parse --git-path index',
    'git write-tree',
    'git rev-parse HEAD',
    'git merge-base main HEAD',
    'git rev-parse --git-path MERGE_HEAD',
  ])('is no memo when `%s` fails, is killed or says nothing', async (asked) => {
    const failures: ExecResult[] = [
      { stdout: 'x', stderr: 'boom', code: 1 },
      { stdout: 'x', stderr: '', code: 0, signal: 'SIGTERM' },
      { stdout: ' \n', stderr: '', code: 0 },
    ];
    for (const failure of failures) {
      const exec = answering((line) => (line === asked ? failure : undefined));
      expect(await commitPassKey(input({ exec }))).toBeUndefined();
    }
  });

  describe('with a Swift stack', () => {
    const [implicit] = implicitStacks();

    function swift(developerDirectory: string): StackConfig {
      if (implicit === undefined) {
        throw new Error('there is always an implicit stack');
      }
      return {
        ...implicit,
        pack: 'swift',
        root: 'ios',
        developerDir: developerDirectory,
      };
    }

    it('holds the version of every Swift stack’s own Xcode, and only theirs', async () => {
      const [one, two] = [xcode('one'), xcode('two')];
      const plain = await commitPassKey(input());
      const key = await commitPassKey(
        input({
          exec: namingXcode,
          stacks: [...implicitStacks(), swift(one), swift(two)],
        }),
      );
      expect(JSON.parse(key ?? '')).toEqual([
        ...(JSON.parse(plain ?? '') as unknown[]),
        `swift --version ${one}`,
        `swift --version ${two}`,
      ]);
    });

    it('says a pass with no key may lack an Xcode, only where one is needed', () => {
      const mixed = [...implicitStacks(), swift(xcode('one'))];
      expect(unknownCommitReason(mixed)).toBe(
        'something unstaged or untracked is beside the commit, it changed ' +
          'while it was checked, or what it was checked with could not be ' +
          'read. A Swift stack needs an Xcode: where xcode-select -p names ' +
          'the Command Line Tools, set DEVELOPER_DIR for the whole session',
      );
      const plain =
        'something unstaged or untracked is beside the commit, it changed ' +
        'while it was checked, or what it was checked with could not be read';
      expect(unknownCommitReason(implicitStacks())).toBe(plain);
      expect(unknownCommitReason(undefined)).toBe(plain);
    });

    it('asks no version of a repository with no Swift stack', async () => {
      const key = await commitPassKey(input({ stacks: implicitStacks() }));
      expect(key).toBe(await commitPassKey(input()));
    });

    it('is no memo with no Xcode, or one that names no version', async () => {
      const empty = mkdtempSync(path.join(tmpdir(), 'no-xcode-'));
      expect(
        await commitPassKey(
          input({ exec: namingXcode, stacks: [swift(empty)] }),
        ),
      ).toBeUndefined();
      const mute = answering((line) =>
        line.startsWith('xcrun')
          ? { stdout: 'x', stderr: '', code: 1 }
          : undefined,
      );
      const stacks = [swift(xcode('mute'))];
      expect(
        await commitPassKey(input({ exec: mute, stacks })),
      ).toBeUndefined();
    });
  });
});

describe('isFreshPass', () => {
  it.each([
    [0, true],
    [4 * HOUR, true],
    [4 * HOUR + 1, false],
    [-1, false],
  ])('a pass %d ms old: %s', (age, expected) => {
    expect(isFreshPass(10 * HOUR, 10 * HOUR + age)).toBe(expected);
  });
});

function remembered() {
  return loadCommitPass(stateDirectory(root));
}

async function isCached(run: Promise<CommitGateResult>): Promise<boolean> {
  const { cached } = await run;
  return cached === true;
}

async function isBlocked(run: Promise<CommitGateResult>): Promise<boolean> {
  const { blocked } = await run;
  return blocked;
}

const INCOMPLETE = 'an analyzer was skipped, capped or deferred';

/**
A clean eslint, on a machine with no npm.
*/
const npmMissing: Exec = (command, arguments_, options) => {
  if (command === 'git') {
    return realExec(command, arguments_, options);
  }
  return Promise.resolve(
    command.endsWith('npm')
      ? { stdout: '', stderr: '', code: 1, spawnFailed: true }
      : ok('[]'),
  );
};

const ONLY_ESLINT = {
  stryker: 'off',
  tsc: 'off',
  knip: 'off',
  'npm-peers': 'off',
  'dependency-cruiser': 'off',
  dupes: 'off',
  complexity: 'off',
} as const;

describe('runCommitGate: the commit rung remembers a commit it passed', () => {
  // Git sets it for a commit's hook, and mutation testing runs this suite
  // under one: a pass is not remembered for another index.
  beforeEach(() => {
    vi.stubEnv('GIT_INDEX_FILE', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
  A gate over the real repository whose eslint is counted, and answered.
  */
  function gated(
    eslint: (run: number) => Promise<string> | string = () => '[]',
  ) {
    let runs = 0;
    const exec: Exec = async (command, arguments_, options) => {
      if (command === 'git') {
        return realExec(command, arguments_, options);
      }
      // `lockf` is there, and its lock is always held.
      if (command === 'lockf') {
        return { stdout: '', stderr: '', code: 75 };
      }
      const line = [command, ...arguments_].join(' ');
      if (!line.includes('eslint')) {
        return ok('');
      }
      runs += 1;
      return ok(await eslint(runs));
    };
    const gate = (over: Partial<CommitGateOptions> = {}) =>
      runCommitGate({
        repoRoot: root,
        baseBranch: 'main',
        config: {
          maxAttempts: 3,
          recurThreshold: 3,
          graduationThreshold: 3,
          fastFixer: 'guardrail-fixer',
          thoroughFixer: 'guardrail-fixer-thorough',
        },
        exec,
        changedScope: 'staged',
        analyzers: ONLY_ESLINT,
        ...over,
      });
    return { gate, runs: () => runs };
  }

  it('accepts the same commit without running an analyzer', async () => {
    const { gate, runs } = gated();
    const first = await gate();
    const second = await gate({ sessionId: 'sid' });
    const third = await gate();

    expect(first.cached).toBeUndefined();
    expect(second).toEqual({
      violations: [],
      findings: [],
      blocked: false,
      skippedAnalyzers: [],
      cappedAnalyzers: [],
      cached: true,
    });
    expect(third.cached).toBe(true);
    expect(runs()).toBe(1);
  });

  it('takes the commit rung as the default, as the PreToolUse gate does', async () => {
    const { gate } = gated();
    await gate();
    expect(await isCached(gate())).toBe(true);
  });

  it('checks again once a staged byte changes', async () => {
    const { gate, runs } = gated();
    await gate();
    write('src/a.ts', 'export const a = 3;\n');
    await git('add', '-A');
    expect(await isCached(gate())).toBe(false);
    expect(runs()).toBe(2);
  });

  it('forgets a pass after four hours', async () => {
    const { gate } = gated();
    await gate();
    const pass = remembered();
    if (pass === undefined) {
      throw new Error('the pass was not remembered');
    }
    expect(Math.abs(Date.now() - pass.at)).toBeLessThan(HOUR);
    saveCommitPass(stateDirectory(root), {
      key: pass.key,
      at: Date.now() - 4 * HOUR - 1000,
    });
    expect(await isCached(gate())).toBe(false);
  });

  it.each<[string, Partial<CommitGateOptions>]>([
    ['ci', { profile: 'ci' }],
    ['the whole branch', { changedScope: 'branch' }],
    ['one stack', { stack: 'typescript' }],
  ])('neither reads nor writes one for %s', async (_what, over) => {
    const { gate, runs } = gated();
    await gate(over);
    expect(remembered()).toBeUndefined();
    await gate();
    const before = runs();
    expect(await isCached(gate(over))).toBe(false);
    expect(runs()).toBe(before + 1);
  });

  it('is not the push rung’s, nor the push rung’s its', async () => {
    const { gate, runs } = gated();
    await gate({ profile: 'push' });
    expect(remembered()).toBeUndefined();
    expect(await isCached(gate())).toBe(false);
    rmSync(path.join(stateDirectory(root), 'push-pass.json'));
    expect(await isCached(gate({ profile: 'push' }))).toBe(false);
    expect(runs()).toBe(3);
  });

  it('does not reuse one for a run asked to re-test everything', async () => {
    const { gate } = gated();
    await gate();
    expect(await isCached(gate({ mutationTimeoutRetestAll: true }))).toBe(
      false,
    );
  });

  it('checks again while the session has a clone record', async () => {
    // Its next gate judges how the clone went away; a pass made outside the
    // session never saw it.
    const { gate, runs } = gated();
    await gate();
    saveCloneRecord(stateDirectory(root), 'sid-commit', [
      {
        lineCount: 9,
        isReported: false,
        instances: ['src/a.ts', 'src/b.ts'].map((file) => ({
          file,
          start: 1,
          end: 9,
          blob: 'x',
        })),
      },
    ]);
    expect(await isCached(gate({ sessionId: 'sid' }))).toBe(false);
    expect(runs()).toBe(2);
    expect(await isCached(gate({ sessionId: 'other' }))).toBe(true);
  });

  it('closes the session’s fix loop when it accepts a pass, as a pass does', async () => {
    const { gate } = gated();
    await gate();
    const directory = stateDirectory(root);
    const snapshot = path.join(directory, 'sid-commit.pre-fix.json');
    writeFileSync(snapshot, '[]');
    saveLeases(directory, [
      {
        owner: 'commit:sid-commit',
        manifestPath: '.guardrails/state/sid-commit.last.json',
        fixerAgent: 'guardrail-fixer',
        files: ['src/a.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    expect(await isCached(gate({ sessionId: 'sid' }))).toBe(true);
    expect(existsSync(snapshot)).toBe(false);
    expect(loadLeases(directory)).toEqual([]);
  });

  it('leaves the push rung’s fix loop alone when it accepts a push pass', async () => {
    const { gate } = gated();
    const push = { profile: 'push' as const, sessionId: 'sid' };
    await gate(push);
    const snapshot = path.join(stateDirectory(root), 'sid-push.pre-fix.json');
    writeFileSync(snapshot, '[]');
    expect(await isCached(gate(push))).toBe(true);
    expect(existsSync(snapshot)).toBe(true);
  });

  it('remembers a pass that has a warning', async () => {
    const warning = [
      {
        filePath: path.join(root, 'src/a.ts'),
        messages: [{ ruleId: 'no-x', severity: 1, message: 'm', line: 1 }],
      },
    ];
    const { gate } = gated(() => JSON.stringify(warning));
    const passed = await gate();
    expect(passed.violations.map(({ severity }) => severity)).toEqual(['warn']);
    expect(passed.unremembered).toBeUndefined();
    expect(await isCached(gate())).toBe(true);
  });

  it('remembers no pass whose npm could not be started', async () => {
    const { gate } = gated();
    const passed = await gate({
      analyzers: { ...ONLY_ESLINT, 'npm-peers': 'auto' },
      exec: npmMissing,
    });
    expect(passed.blocked).toBe(false);
    expect(passed.skippedAnalyzers).toEqual([]);
    expect(passed.unremembered).toBe(INCOMPLETE);
    expect(remembered()).toBeUndefined();
  });

  it('says why a pass was not remembered, and nothing when it was', async () => {
    const { gate } = gated();
    const kept = await gate();
    expect(kept.unremembered).toBeUndefined();
    write('src/new.ts', 'export {};\n');
    const forgotten = await gate();
    expect(forgotten.unremembered).toContain('unstaged or untracked');
  });

  it('still passes when the record cannot be written', async () => {
    mkdirSync(path.join(stateDirectory(root), 'commit-pass.json'), {
      recursive: true,
    });
    const { gate } = gated();
    const passed = await gate();
    expect(passed.blocked).toBe(false);
    expect(passed.unremembered).toBe('the record could not be written');
  });

  it('remembers no blocked commit', async () => {
    const { gate } = gated(() =>
      JSON.stringify([
        {
          filePath: path.join(root, 'src/a.ts'),
          messages: [
            { ruleId: 'no-var', severity: 2, message: 'x', line: 1, column: 1 },
          ],
        },
      ]),
    );
    expect(await isBlocked(gate())).toBe(true);
    expect(remembered()).toBeUndefined();
  });

  it('remembers no pass that skipped an analyzer', async () => {
    write('package.json', '{}\n');
    await git('add', '-A');
    const { gate } = gated();
    const first = await gate();
    expect(first.blocked).toBe(false);
    expect(first.skippedAnalyzers).toEqual([['eslint', 'eslint']]);
    expect(remembered()).toBeUndefined();
  });

  it('remembers no pass with an analyzer capped below the rung', async () => {
    const { gate } = gated();
    const first = await gate({
      analyzers: { ...ONLY_ESLINT, tsc: 'required' },
      analyzerCeilings: { tsc: 'stop' },
    });
    expect(first.blocked).toBe(false);
    expect(first.cappedAnalyzers).toEqual(['tsc']);
    expect(remembered()).toBeUndefined();
  });

  it('remembers no pass that put mutation testing off', async () => {
    write(
      'package.json',
      '{"devDependencies":{"eslint":"*","@stryker-mutator/core":"*"}}\n',
    );
    await git('add', '-A');
    const { gate } = gated();
    const first = await gate({
      analyzers: { ...ONLY_ESLINT, stryker: 'required' },
      mutationLock: {
        path: path.join(root, '.git', 'busy.lock'),
        config: loadConfig(root).mutationLock,
      },
    });
    expect(first.blocked).toBe(false);
    expect(first.violations.map((found) => found.ruleId)).toContain(
      'guardrails/mutation-deferred',
    );
    expect(remembered()).toBeUndefined();
  });

  it('remembers no commit that changed while the gate ran', async () => {
    const { gate } = gated(async () => {
      write('src/a.ts', 'export const a = 7;\n');
      await git('add', '-A');
      return '[]';
    });
    expect(await isBlocked(gate())).toBe(false);
    expect(remembered()).toBeUndefined();
  });

  it('writes nothing when there is no key', async () => {
    write('src/new.ts', 'export {};\n');
    const { gate, runs } = gated();
    await gate();
    await gate();
    expect(remembered()).toBeUndefined();
    expect(runs()).toBe(2);
  });
});
