import { describe, expect, it } from 'vitest';

import { diffStat, headOf } from '../src/diff-stat.js';
import type { Exec, ExecResult } from '../src/exec.js';

const ok: ExecResult = { stdout: '', stderr: '', code: 0 };
const BASE_SHA = '1111111111111111111111111111111111111111';

/**
 * A git that answers `answers` by the argument list, joined by spaces, and
 * records what it was asked. Anything unlisted answers empty, exit 0.
 */
function fakeGit(answers: Record<string, Partial<ExecResult>>): {
  exec: Exec;
  asked: string[];
} {
  const asked: string[] = [];
  const exec: Exec = (command, args, options) => {
    const line = args.join(' ');
    asked.push(`${command} ${line} @${options?.cwd ?? ''}`);
    return Promise.resolve({ ...ok, ...answers[line] });
  };
  return { exec, asked };
}

/**
`main` resolves, and HEAD's merge base with it is `BASE_SHA`.
*/
const ON_BRANCH: Record<string, Partial<ExecResult>> = {
  'rev-parse --verify --quiet main^{commit}': { stdout: `${BASE_SHA}\n` },
  'rev-parse --verify --quiet origin/main^{commit}': { code: 1 },
  'merge-base HEAD main': { stdout: `${BASE_SHA}\n` },
};

const BRANCH_DIFF = `diff --numstat -z ${BASE_SHA}`;
const UNTRACKED = 'ls-files --others --exclude-standard';

function noFile(): undefined {
  return;
}

describe('diffStat (#284)', () => {
  it('counts the staged change set at the commit rung', async () => {
    const { exec, asked } = fakeGit({
      'diff --cached --numstat -z': {
        stdout: '10\t2\tsrc/a.ts\u{0}3\t0\tREADME.md\u{0}',
      },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'staged',
        readFile: noFile,
      }),
    ).toEqual({ files: 2, tsFiles: 1, added: 13, removed: 2 });
    expect(asked).toEqual(['git diff --cached --numstat -z @/repo']);
  });

  it('counts the branch against its merge base, untracked files included', async () => {
    const { exec, asked } = fakeGit({
      ...ON_BRANCH,
      [BRANCH_DIFF]: { stdout: '4\t1\tsrc/a.ts\u{0}' },
      [UNTRACKED]: { stdout: 'src/new.ts\nnotes.txt\nempty.ts\n' },
    });
    const files: Record<string, string> = {
      '/repo/src/new.ts': 'one\ntwo\nthree\n',
      '/repo/notes.txt': 'no newline at the end',
      '/repo/empty.ts': '',
    };
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        readFile: (file) => files[file],
      }),
    ).toEqual({ files: 4, tsFiles: 3, added: 8, removed: 1 });
    expect(asked).toContain(`git ${BRANCH_DIFF} @/repo`);
  });

  it.each<[string, string, number]>([
    ['an empty file', '', 0],
    ['a last line with no newline', 'one\ntwo', 2],
    ['a last line with a newline', 'one\ntwo\n', 2],
    ['one line with no newline', 'one', 1],
  ])('counts %s as numstat would', async (_label, text, added) => {
    const { exec, asked } = fakeGit({
      ...ON_BRANCH,
      [UNTRACKED]: { stdout: 'new.ts\n' },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        readFile: () => text,
      }),
    ).toEqual({ files: 1, tsFiles: 1, added, removed: 0 });
    expect(asked).toContain(`git ${UNTRACKED} @/repo`);
  });

  it('takes the untracked list it is given, and does not ask git for it', async () => {
    const { exec, asked } = fakeGit({
      ...ON_BRANCH,
      [UNTRACKED]: { stdout: 'ignored.ts\n' },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        untracked: ['given.ts'],
        readFile: (file) => (file === '/repo/given.ts' ? 'a\nb\n' : undefined),
      }),
    ).toEqual({ files: 1, tsFiles: 1, added: 2, removed: 0 });
    expect(asked.some((line) => line.includes('ls-files'))).toBe(false);
  });

  it('leaves out an untracked file under node_modules, as the analyzers do', async () => {
    const { exec } = fakeGit({
      ...ON_BRANCH,
      [UNTRACKED]: { stdout: 'node_modules/x/index.ts\n' },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        readFile: () => 'a\n',
      }),
    ).toEqual({ files: 0, tsFiles: 0, added: 0, removed: 0 });
  });

  it('counts a binary file as a file with no lines, tracked or untracked', async () => {
    const { exec } = fakeGit({
      ...ON_BRANCH,
      [BRANCH_DIFF]: { stdout: '-\t-\tlogo.png\u{0}' },
      [UNTRACKED]: { stdout: 'icon.png\nunreadable.ts\n' },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        readFile: (file) =>
          file === '/repo/icon.png' ? 'PNG\u{0}\n\n\n' : undefined,
      }),
    ).toEqual({ files: 3, tsFiles: 1, added: 0, removed: 0 });
  });

  it('counts a rename once, by the name it was given', async () => {
    const { exec } = fakeGit({
      ...ON_BRANCH,
      [BRANCH_DIFF]: {
        stdout: '2\t2\t\u{0}src/old.js\u{0}src/new.ts\u{0}1\t0\tb.ts\u{0}',
      },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        readFile: noFile,
      }),
    ).toEqual({ files: 2, tsFiles: 2, added: 3, removed: 2 });
  });

  it('counts an empty change set as zero', async () => {
    const { exec } = fakeGit(ON_BRANCH);
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        readFile: noFile,
      }),
    ).toEqual({ files: 0, tsFiles: 0, added: 0, removed: 0 });
  });

  it.each<[string, Record<string, Partial<ExecResult>>]>([
    [
      'the base cannot be resolved',
      {
        'rev-parse --verify --quiet main^{commit}': { code: 1 },
        'rev-parse --verify --quiet origin/main^{commit}': { code: 1 },
      },
    ],
    ['the diff fails', { ...ON_BRANCH, [BRANCH_DIFF]: { code: 128 } }],
    [
      'the diff is killed',
      { ...ON_BRANCH, [BRANCH_DIFF]: { signal: 'SIGTERM' } },
    ],
    ['the untracked list fails', { ...ON_BRANCH, [UNTRACKED]: { code: 128 } }],
    [
      'the untracked list is killed',
      { ...ON_BRANCH, [UNTRACKED]: { signal: 'SIGKILL' } },
    ],
  ])('answers nothing when %s', async (_label, answers) => {
    const { exec } = fakeGit(answers);
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'branch',
        readFile: noFile,
      }),
    ).toBeUndefined();
  });

  it('answers nothing when the staged diff fails', async () => {
    const { exec } = fakeGit({
      'diff --cached --numstat -z': { code: 1, spawnFailed: true },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: '/repo',
        baseBranch: 'main',
        scope: 'staged',
        readFile: noFile,
      }),
    ).toBeUndefined();
  });

  it('reads untracked files from disk when given no reader', async () => {
    const { exec } = fakeGit({
      ...ON_BRANCH,
      [UNTRACKED]: { stdout: 'package.json\n' },
    });
    const stat = await diffStat({
      exec,
      repoRoot: process.cwd(),
      baseBranch: 'main',
      scope: 'branch',
    });
    expect(stat?.files).toBe(1);
    expect(stat?.added).toBeGreaterThan(5);
  });

  it('counts an untracked file it cannot read from disk as no lines', async () => {
    const { exec } = fakeGit({
      ...ON_BRANCH,
      [UNTRACKED]: { stdout: 'gone.ts\n' },
    });
    expect(
      await diffStat({
        exec,
        repoRoot: process.cwd(),
        baseBranch: 'main',
        scope: 'branch',
      }),
    ).toEqual({ files: 1, tsFiles: 1, added: 0, removed: 0 });
  });
});

describe('headOf (#284)', () => {
  it('answers the commit HEAD names', async () => {
    const { exec, asked } = fakeGit({
      'rev-parse --verify --quiet HEAD': { stdout: `${BASE_SHA}\n` },
    });
    expect(await headOf(exec, '/repo')).toBe(BASE_SHA);
    expect(asked).toEqual(['git rev-parse --verify --quiet HEAD @/repo']);
  });

  it('answers null on an unborn branch', async () => {
    const { exec } = fakeGit({
      'rev-parse --verify --quiet HEAD': { code: 1 },
    });
    expect(await headOf(exec, '/repo')).toBeNull();
  });

  it.each<[string, Partial<ExecResult>]>([
    ['git cannot be started', { code: 1, spawnFailed: true }],
    [
      'git is killed, whatever it printed',
      { signal: 'SIGTERM', stdout: `${BASE_SHA}\n` },
    ],
    ['this is not a repository', { code: 128 }],
    ['git answers nothing', { stdout: '\n' }],
  ])('answers nothing when %s', async (_label, answer) => {
    const { exec } = fakeGit({ 'rev-parse --verify --quiet HEAD': answer });
    expect(await headOf(exec, '/repo')).toBeUndefined();
  });
});
