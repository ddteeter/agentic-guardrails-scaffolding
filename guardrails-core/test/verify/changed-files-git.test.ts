/**
 * The changed-file list, read from a real `git` over a throwaway repository.
 *
 * Every other suite hands `runVerify` a canned file list, so none of them can
 * see a change git reports in a shape the list's reader does not expect. Here
 * git answers for real and only the analyzers are stubbed: what reaches the
 * linter is what the gate would have checked.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Exec, spawnExec } from '../../src/exec.js';
import { runVerify } from '../../src/verify/index.js';
import { changedLineRanges } from '../../src/verify/mutate-ranges.js';

let root: string;

// git exports GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE into hook processes,
// and they override `cwd`. This suite runs under the pre-push hook, so they
// are scrubbed before anything spawns (see `end-to-end.test.ts`).
process.env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

/**
Every git call is pinned to the temp repo in argv, whatever `exec.ts` does
with `cwd` under a mutant.
*/
function pinned(args: readonly string[]): string[] {
  return ['--git-dir', path.join(root, '.git'), '--work-tree', root, ...args];
}

async function git(...args: string[]): Promise<void> {
  const result = await spawnExec('git', pinned(args), { cwd: root });
  expect(result.code, result.stderr).toBe(0);
}

/**
Real git; every other command is recorded and answers nothing.
*/
function recordingExec(): { exec: Exec; analyzerArguments: () => string[] } {
  const seen: string[] = [];
  const exec: Exec = (command, args) => {
    if (command === 'git') {
      return spawnExec('git', pinned(args), { cwd: root });
    }
    seen.push(...args);
    return Promise.resolve({ stdout: '', stderr: '', code: 0 });
  };
  return { exec, analyzerArguments: () => seen };
}

const SOURCE = [
  'export function total(prices: number[]): number {',
  '  let sum = 0;',
  '  for (const price of prices) {',
  '    sum += price;',
  '  }',
  '  return sum;',
  '}',
  '',
].join('\n');

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-changed-'));
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'total.ts'), SOURCE);
  await git('add', '.');
  await git('commit', '-m', 'seed');
  await git('checkout', '-b', 'work');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('a file renamed and edited in one change', () => {
  beforeEach(async () => {
    await git('mv', 'src/total.ts', 'src/sum.ts');
    writeFileSync(
      path.join(root, 'src', 'sum.ts'),
      SOURCE.replace('return sum;', 'return sum + 1;'),
    );
    await git('add', '.');
  });

  it('is in the staged change set under its new name', async () => {
    const { exec, analyzerArguments } = recordingExec();
    await runVerify({
      repoRoot: root,
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(analyzerArguments()).toContain('src/sum.ts');
  });

  it('is in the branch change set under its new name', async () => {
    await git('commit', '-m', 'rename and edit');
    const { exec, analyzerArguments } = recordingExec();
    await runVerify({ repoRoot: root, baseBranch: 'main', exec });
    expect(analyzerArguments()).toContain('src/sum.ts');
  });

  it('has the edited line as its changed range, not the whole file', async () => {
    const { exec } = recordingExec();
    const ranges = await changedLineRanges(exec, root, {
      baseBranch: 'main',
      changedScope: 'staged',
    });
    expect(ranges.get('src/sum.ts')).toEqual([{ start: 6, end: 6 }]);
  });
});

describe('a file whose name git prints quoted', () => {
  // Under the default `core.quotePath` a name with a byte above 0x7f is
  // printed inside double quotes with that byte in octal.
  const NAME = 'src/café.ts';

  beforeEach(() => {
    writeFileSync(path.join(root, NAME), SOURCE);
  });

  it('is in the change set under its real name while untracked', async () => {
    const { exec, analyzerArguments } = recordingExec();
    await runVerify({ repoRoot: root, baseBranch: 'main', exec });
    expect(analyzerArguments()).toContain(NAME);
  });

  it('is in the staged change set under its real name', async () => {
    await git('add', '.');
    const { exec, analyzerArguments } = recordingExec();
    await runVerify({
      repoRoot: root,
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(analyzerArguments()).toContain(NAME);
  });

  it('has its changed lines as ranges under its real name', async () => {
    await git('add', '.');
    await git('commit', '-m', 'add');
    writeFileSync(
      path.join(root, NAME),
      SOURCE.replace('return sum;', 'return sum + 1;'),
    );
    const { exec } = recordingExec();
    const ranges = await changedLineRanges(exec, root, { baseBranch: 'work' });
    expect(ranges.get(NAME)).toEqual([{ start: 6, end: 6 }]);
  });
});
