/**
The one look at a file, and every place that used to take two: each reads a
file that is deleted the moment it has been looked at.
*/

import { once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { judgeAddOnlyGrant } from '../src/add-only-grant.js';
import { checkCloneRecord } from '../src/clone-check.js';
import { readConfigText } from '../src/config.js';
import { type Exec, spawnExec } from '../src/exec.js';
import { runRead } from '../src/fixer-read.js';
import { createImportResolver } from '../src/import-graph.js';
import {
  contentsIfPresent,
  entriesUnder,
  entryNames,
  realPathIfPresent,
  textIfPresent,
  withRegularFile,
  writeIfAbsent,
} from '../src/open-once.js';
import { isPushGatedByHook } from '../src/push-hook.js';
import { initCommand } from '../src/scaffold/init.js';
import { isLinkedWorktreeOf } from '../src/session-worktrees.js';
import { recordWholeRun } from '../src/swift-mutate-record.js';
import { nodeFiles } from '../src/swift-mutate/cli.js';
import { nodeSwiftSeams } from '../src/swift-pack/analyzers.js';
import { filesUnder } from '../src/swift-pack/archived-files.js';
import { withSharedPackages } from '../src/swift-pack/shared-packages.js';
import {
  treeFingerprint,
  withoutGitVariables,
} from '../src/tree-fingerprint.js';
import { linkWorktree } from './worktree-fixture.js';

/**
What to delete once a path has been looked at `left` times.
*/
const doomed = vi.hoisted(
  () => new Map<string, { left: number; victim: string }>(),
);

vi.mock('node:fs', async (load) => {
  const real = await load<typeof import('node:fs')>();
  const thenDelete =
    <Given extends unknown[], Answer>(look: (...given: Given) => Answer) =>
    (...given: Given): Answer => {
      const answer = look(...given);
      const doom = doomed.get(String(given[0]));
      if (doom !== undefined) {
        doom.left -= 1;
        if (doom.left === 0) {
          real.rmSync(doom.victim, { recursive: true, force: true });
        }
      }
      return answer;
    };
  return {
    ...real,
    existsSync: thenDelete(real.existsSync),
    lstatSync: thenDelete(real.lstatSync),
    openSync: thenDelete(real.openSync),
    readdirSync: thenDelete(real.readdirSync),
    realpathSync: thenDelete(real.realpathSync),
    statSync: thenDelete(real.statSync),
  };
});

/**
A git call that inherits this worker's environment fails: see
`tree-fingerprint.test.ts`.
*/
process.env.GIT_DIR = path.join(tmpdir(), 'guardrails-no-such-git-dir');

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'open-once-')));
});

afterEach(() => {
  doomed.clear();
  rmSync(root, { recursive: true, force: true });
});

function at(...parts: string[]): string {
  return path.join(root, ...parts);
}

function put(file: string, text: string): string {
  mkdirSync(path.dirname(at(file)), { recursive: true });
  writeFileSync(at(file), text);
  return at(file);
}

/**
Delete `victim` as soon as `file` has been looked at `looks` times.
*/
function deleteAfter(file: string, looks = 1, victim = file): void {
  doomed.set(file, { left: looks, victim });
}

const gitExec: Exec = (command, given, options) =>
  spawnExec(command, given, {
    cwd: root,
    ...options,
    env: options?.env ?? withoutGitVariables(process.env),
  });

/**
A command that always answers `text`.
*/
function answering(text: string): Exec {
  return () => Promise.resolve({ stdout: `${text}\n`, stderr: '', code: 0 });
}

/**
A repository on `main` with everything in `root` committed.
*/
async function repository(): Promise<void> {
  put('kept.txt', 'kept');
  for (const given of [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'Test'],
    ['config', 'commit.gpgsign', 'false'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'init'],
  ]) {
    await gitExec('git', given);
  }
}

describe('withRegularFile', () => {
  it('gives the open file and what it was when it was opened', () => {
    const file = put('a.txt', 'hello');
    chmodSync(file, 0o750);
    expect(
      withRegularFile(file, (descriptor, { mode, size }) => [
        readFileSync(descriptor, 'utf8'),
        mode & 0o777,
        size,
      ]),
    ).toEqual(['hello', 0o750, 5]);
  });

  it('closes the file when `use` returns, and when it throws', () => {
    const file = put('a.txt', 'hello');
    const used: number[] = [];
    withRegularFile(file, (descriptor) => {
      used.push(descriptor);
    });
    expect(() => {
      withRegularFile(file, (descriptor) => {
        used.push(descriptor);
        throw new Error('stopped');
      });
    }).toThrow('stopped');
    expect(used).toHaveLength(2);
    for (const descriptor of used) {
      expect(() => readFileSync(descriptor)).toThrow('EBADF');
    }
  });

  it('is undefined for a directory', () => {
    expect(withRegularFile(root, () => 'used')).toBeUndefined();
  });

  it('is undefined for a socket', async () => {
    const server = createServer();
    server.listen(at('s'));
    await once(server, 'listening');
    try {
      expect(withRegularFile(at('s'), () => 'used')).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it('does not wait on a named pipe', async () => {
    await spawnExec('mkfifo', [at('pipe')]);
    expect(withRegularFile(at('pipe'), () => 'used')).toBeUndefined();
  });
});

describe('what is not there', () => {
  beforeEach(() => {
    put('file', 'x');
    symlinkSync(at('loop'), at('loop'));
    symlinkSync(at('nowhere'), at('dangling'));
  });

  it.each(['missing', 'file/below', 'loop', 'dangling'])(
    'is nothing: %s',
    (name) => {
      expect(textIfPresent(at(name))).toBeUndefined();
      expect(contentsIfPresent(at(name))).toBeUndefined();
      expect(realPathIfPresent(at(name))).toBeUndefined();
      expect(entryNames(at(name))).toEqual([]);
      expect(entriesUnder(at(name))).toEqual([]);
      expect(nodeFiles().read(at(name))).toBeUndefined();
    },
  );

  it('is not a file that may not be read', () => {
    chmodSync(at('file'), 0);
    expect(() => textIfPresent(at('file'))).toThrow('EACCES');
    expect(() => nodeFiles().read(at('file'))).toThrow('EACCES');
  });

  it('is not a folder in a file’s place, for contentsIfPresent', () => {
    expect(() => contentsIfPresent(root)).toThrow('EISDIR');
    expect(contentsIfPresent(at('file'))?.toString()).toBe('x');
  });

  it('is not a folder that may not be read', () => {
    mkdirSync(at('closed', 'in'), { recursive: true });
    chmodSync(at('closed'), 0);
    try {
      expect(() => entryNames(at('closed'))).toThrow('EACCES');
      expect(() => entriesUnder(at('closed'))).toThrow('EACCES');
      expect(() => realPathIfPresent(at('closed/in'))).toThrow('EACCES');
    } finally {
      chmodSync(at('closed'), 0o700);
    }
  });
});

describe('writeIfAbsent', () => {
  it('writes a new file', () => {
    writeIfAbsent(at('new'), 'mine');
    expect(readFileSync(at('new'), 'utf8')).toBe('mine');
  });

  it('leaves one that is there', () => {
    put('old', 'theirs');
    writeIfAbsent(at('old'), 'mine');
    expect(readFileSync(at('old'), 'utf8')).toBe('theirs');
  });

  it('throws when it cannot write', () => {
    expect(() => {
      writeIfAbsent(at('no/such/folder'), 'mine');
    }).toThrow('ENOENT');
  });
});

describe('isPushGatedByHook', () => {
  it('is no push gate when the hook may be run and not read', async () => {
    const hook = put('pre-push', 'npx guardrails-core gate --mode=push\n');
    chmodSync(hook, 0o111);
    expect(await isPushGatedByHook(answering('pre-push'), root)).toBe(false);
  });
});

describe('a file deleted just after it was looked at', () => {
  it.each([
    ['its path was checked', 1],
    ['it was opened', 2],
    ['its path was checked again', 3],
  ])('is refused by the fixer’s read, after %s', (_label, looks) => {
    deleteAfter(put('a.ts', 'text'), looks);
    const result = runRead({ exec: gitExec, root, arguments: ['a.ts'] });
    expect(result).toEqual({
      code: 2,
      stdout: '',
      stderr: 'guardrails: a.ts is not a file.\n',
    });
  });

  it('is read by readConfigText', () => {
    deleteAfter(put('guardrails.config.json', '{}'));
    expect(readConfigText(root)).toBe('{}');
  });

  it.each([
    ['swift-mutate', nodeFiles().read],
    ['the swift pack', nodeSwiftSeams.readFile],
  ])('is read by %s', (_who, read) => {
    const file = put('a.swift', 'let a = 1');
    deleteAfter(file);
    expect(read(file)).toBe('let a = 1');
  });

  it('is read by the record of a whole Swift run', () => {
    const ledger = at('.guardrails/mutation/ledger.jsonl');
    const finish = recordWholeRun(root, undefined);
    put(path.relative(root, ledger), 'a row\n');
    deleteAfter(ledger);
    finish();
    expect(
      readFileSync(at('.guardrails/mutation/.run/rows.jsonl'), 'utf8'),
    ).toBe('a row\n');
  });

  it('is counted by filesUnder when it was open, and left out when it was not', () => {
    deleteAfter(put('app/open', 'four'));
    put('app/stays', 'x');
    deleteAfter(at('app'), 1, put('app/listed', 'gone'));
    expect(filesUnder(at('app'))).toEqual([
      { file: 'open', bytes: 4, isBinary: false },
      { file: 'stays', bytes: 1, isBinary: false },
    ]);
  });

  it('is a worktree’s link to its repository', () => {
    mkdirSync(at('main/.git'), { recursive: true });
    const checkout = linkWorktree(at('main/.git'), at('lane'), 'lane');
    deleteAfter(path.join(checkout, '.git'));
    deleteAfter(at('main/.git/worktrees/lane/commondir'));
    expect(isLinkedWorktreeOf(checkout, at('main'))).toBe(true);
  });

  it('is the push hook', async () => {
    const hook = put('pre-push', 'npx guardrails-core gate --mode=push\n');
    chmodSync(hook, 0o755);
    deleteAfter(hook);
    expect(await isPushGatedByHook(answering('pre-push'), root)).toBe(true);
  });

  it('is git’s index', async () => {
    await repository();
    const before = await treeFingerprint(gitExec, root, 'main');
    utimesSync(at('.git/index'), 1, 1);
    deleteAfter(at('.git/index'));
    expect(before).toBeDefined();
    expect(await treeFingerprint(gitExec, root, 'main')).toBe(before);
  });

  it('is the repository an import resolver is made for', () => {
    deleteAfter(root);
    expect(() =>
      createImportResolver(root, () => ({
        preProcessFile: vi.fn(),
        resolveModuleName: vi.fn(),
      })),
    ).not.toThrow();
  });

  it('is a file init would write', async () => {
    await repository();
    deleteAfter(put('.githooks/pre-push', 'mine\n'));
    const code = await initCommand(
      {
        exec: gitExec,
        cwd: root,
        stdout: vi.fn(),
        stderr: vi.fn(),
      },
      ['--plan'],
    );
    expect(code).toBe(0);
  });

  it('is a copy of recorded duplicated code', async () => {
    const instances = ['a.ts', 'b.ts'].map((file) => {
      deleteAfter(put(file, 'one\ntwo\n'));
      return { file, start: 1, end: 2, blob: 'same' };
    });
    const check = await checkCloneRecord({
      exec: answering('same'),
      repoRoot: root,
      record: [{ lineCount: 2, isReported: false, instances }],
      current: [],
    });
    expect(check.judged).toBe(1);
  });

  it('is the target of an add-only edit: refused, not a crash', async () => {
    mkdirSync(at('.git'));
    const absolute = put('src/a.ts', 'export {};\n');
    // One look to see whether it is new, one to see that it is a file.
    deleteAfter(absolute, 2);
    const verdict = await judgeAddOnlyGrant(
      {
        input: {},
        repoRoot: root,
        exec: () => Promise.resolve({ stdout: '', stderr: '', code: 1 }),
        sessionId: 's1',
      },
      [{ file: 'src/a.ts', absolute }],
      [
        {
          root,
          isStructuralOnly: true,
          manifestIds: ['s1-commit'],
          extensions: new Set(['.ts']),
          record: { kind: 'absent' },
        },
      ],
    );
    expect(JSON.stringify(verdict)).toContain(
      'it was removed while it was being checked',
    );
  });

  it('is a file the build’s packages are pinned by', async () => {
    const pin = put('Package.resolved', '{}');
    deleteAfter(pin);
    const built = await withSharedPackages(
      {
        exec: gitExec,
        store: at('store'),
        derivedData: at('derived'),
        pins: [pin],
        progress: vi.fn(),
        now: () => 0,
      },
      () => Promise.resolve('built'),
    );
    expect(built).toBe('built');
  });
});
