/**
 * The commit rung judges what is on disk, and commits what is in the index.
 *
 * The staged file list comes from the index; every analyzer then reads the
 * file from the working tree. A staged file that also has unstaged changes
 * (partial staging, or an edit made while the gate was running) is therefore
 * judged on content the commit does not hold. Found on the Swift-pack lane:
 * a staged clone pair passed the commit gate because the working copy had
 * been edited meanwhile. `runVerify` refuses such a file instead.
 */

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackPack } from '../../src/packs/pack.js';
import { type Analyzer, runVerify } from '../../src/verify/index.js';

const ok: ExecResult = { stdout: '', stderr: '', code: 0 };

function nothing(): undefined {
  return;
}

function isNever(): boolean {
  return false;
}

function done(): Promise<void> {
  return Promise.resolve();
}

function nobody(): () => undefined {
  return nothing;
}

function echo(provider: string): string {
  return provider;
}

/**
A pack with one changed-files analyzer that records each run and its files.
*/
function recordingPack(runs: string[][]): StackPack<Analyzer> {
  return {
    id: 'typescript',
    isSourceFile: (file) => file.endsWith('.ts'),
    isTestFile: isNever,
    isConfigFile: isNever,
    analyzers: [
      {
        tool: 'lint',
        provider: 'lint',
        minRung: 'stop',
        scope: 'changed-files',
        run: (_options, _resolveBin, files) => {
          runs.push(files);
          return Promise.resolve([]);
        },
      },
    ],
    isProviderDeclared: isNever,
    installHint: echo,
    autofix: done,
    ownerOf: nobody,
    coveringTests: nobody,
  };
}

interface Git {
  /**
  What `git diff --cached --name-only` lists.
  */
  staged: readonly string[];
  /**
   * What each successive `git ls-files --modified` answers: the first before
   * the analyzers run, the second after.
   */
  modified: readonly (readonly string[] | ExecResult)[];
}

function gitExec(git: Git): {
  exec: Exec;
  calls: string[];
  askedFrom: (string | undefined)[];
} {
  const calls: string[] = [];
  const askedFrom: (string | undefined)[] = [];
  let asked = 0;
  const exec: Exec = (command, args, options) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    if (line === 'git ls-files --modified') {
      askedFrom.push(options?.cwd);
      const answer = git.modified[asked] ?? [];
      asked += 1;
      return Promise.resolve(
        Array.isArray(answer)
          ? { ...ok, stdout: `${answer.join('\n')}\n` }
          : (answer as ExecResult),
      );
    }
    return Promise.resolve(
      args.includes('--cached')
        ? { ...ok, stdout: `${git.staged.join('\n')}\n` }
        : ok,
    );
  };
  return { exec, calls, askedFrom };
}

async function verify(
  git: Git,
  changedScope: 'staged' | 'branch' = 'staged',
  workingTreeFiles?: readonly string[],
): Promise<{
  rules: string[];
  messages: string[];
  files: string[];
  runs: string[][];
  calls: string[];
  askedFrom: (string | undefined)[];
}> {
  const runs: string[][] = [];
  const { exec, calls, askedFrom } = gitExec(git);
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    changedScope,
    profile: 'commit',
    readSource: nothing,
    declaredProviders: new Set<string>(),
    packs: [recordingPack(runs)],
    workingTreeFiles,
  });
  return {
    rules: violations.map((violation) => violation.ruleId),
    messages: violations.map((violation) => violation.message),
    files: violations.map((violation) => violation.file),
    runs,
    calls,
    askedFrom,
  };
}

const MESSAGE =
  'src/a.ts is staged, and the file on disk has changes that are not ' +
  'staged. The gate reads files from disk, so it would be judging content ' +
  'this commit does not hold. Stage the rest (`git add src/a.ts`) or set ' +
  'it aside (`git stash --keep-index`), then commit again.';

describe('a staged file that differs on disk', () => {
  it('is refused, by name, before any analyzer runs', async () => {
    const result = await verify({
      staged: ['src/a.ts', 'src/b.ts'],
      modified: [['src/a.ts']],
    });
    expect(result.rules).toEqual(['guardrails/staged-differs']);
    expect(result.files).toEqual(['src/a.ts']);
    expect(result.messages).toEqual([MESSAGE]);
    expect(result.runs).toEqual([]);
  });

  it('is an error, which nobody but the committer can resolve', async () => {
    const { exec } = gitExec({
      staged: ['src/a.ts'],
      modified: [['src/a.ts']],
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
      profile: 'commit',
      readSource: nothing,
      declaredProviders: new Set<string>(),
      packs: [recordingPack([])],
    });
    expect(violations).toEqual([
      {
        ruleId: 'guardrails/staged-differs',
        file: 'src/a.ts',
        message: MESSAGE,
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
  });

  it('names every such file, whatever its type', async () => {
    const result = await verify({
      staged: ['src/a.ts', 'README.md', 'src/b.ts'],
      modified: [['README.md', 'src/b.ts']],
    });
    expect(result.files).toEqual(['README.md', 'src/b.ts']);
  });

  it('leaves a file alone that is edited on disk but not staged', async () => {
    const result = await verify({
      staged: ['src/a.ts'],
      modified: [['src/other.ts'], ['src/other.ts']],
    });
    expect(result.rules).toEqual([]);
    expect(result.runs).toEqual([['src/a.ts']]);
  });

  it('is caught when the edit lands while the analyzers run', async () => {
    const result = await verify({
      staged: ['src/a.ts'],
      modified: [[], ['src/a.ts']],
    });
    // The analyzers ran, on content that then changed under them.
    expect(result.runs).toEqual([['src/a.ts']]);
    expect(result.rules).toEqual(['guardrails/staged-differs']);
    expect(result.messages).toEqual([MESSAGE]);
  });

  it('asks git twice at the commit rung: before the analyzers and after', async () => {
    const { calls } = await verify({
      staged: ['src/a.ts'],
      modified: [[], []],
    });
    expect(
      calls.filter((call) => call === 'git ls-files --modified'),
    ).toHaveLength(2);
    expect(calls.indexOf('git ls-files --modified')).toBeGreaterThan(
      calls.indexOf('git diff --cached --name-only --diff-filter=ACMR'),
    );
  });

  it('asks git from the repository root, both times', async () => {
    const { askedFrom } = await verify({
      staged: ['src/a.ts'],
      modified: [[], []],
    });
    expect(askedFrom).toEqual(['/repo', '/repo']);
  });

  it('asks once when the first answer already refuses the commit', async () => {
    const { calls } = await verify({
      staged: ['src/a.ts'],
      modified: [['src/a.ts'], ['src/a.ts']],
    });
    expect(
      calls.filter((call) => call === 'git ls-files --modified'),
    ).toHaveLength(1);
  });

  it('is not asked about when nothing is staged', async () => {
    const result = await verify({ staged: [], modified: [['src/a.ts']] });
    expect(result.calls).not.toContain('git ls-files --modified');
    expect(result.rules).toEqual([]);
  });

  it('is not asked about at the push and ci rungs, which judge the branch', async () => {
    const result = await verify(
      { staged: ['src/a.ts'], modified: [['src/a.ts']] },
      'branch',
    );
    expect(result.calls).not.toContain('git ls-files --modified');
    expect(result.rules).not.toContain('guardrails/staged-differs');
  });

  it('fails the gate when git cannot answer, rather than assuming no difference', async () => {
    const result = await verify({
      staged: ['src/a.ts'],
      modified: [{ ...ok, code: 128, stderr: 'fatal: index file corrupt' }],
    });
    expect(result.rules).toEqual(['guardrails/analyzer-failed']);
    expect(result.runs).toEqual([]);
  });

  it('fails the gate when git is killed while answering', async () => {
    const result = await verify({
      staged: ['src/a.ts'],
      modified: [{ ...ok, signal: 'SIGKILL' }],
    });
    expect(result.rules).toEqual(['guardrails/analyzer-failed']);
  });

  it('fails the gate when git cannot answer after the analyzers either', async () => {
    const result = await verify({
      staged: ['src/a.ts'],
      modified: [[], { ...ok, code: 128, stderr: 'fatal: index file corrupt' }],
    });
    expect(result.runs).toEqual([['src/a.ts']]);
    expect(result.rules).toEqual(['guardrails/analyzer-failed']);
  });
});

/**
 * `fixer-check` judges the working tree a fixer is editing (#287). Its edits
 * are unstaged, so at the commit rung every staged file it touched differs on
 * disk -- the normal state after a fix, not a reason to refuse. Naming the
 * files it wants judged turns the guard off and adds them to the change set.
 */
describe('a run that names the working-tree files it judges', () => {
  it('runs the analyzers on a staged file that differs on disk, and does not refuse it', async () => {
    const result = await verify(
      { staged: ['src/a.ts'], modified: [['src/a.ts'], ['src/a.ts']] },
      'staged',
      ['src/a.ts'],
    );
    expect(result.rules).toEqual([]);
    expect(result.runs).toEqual([['src/a.ts']]);
    expect(result.calls).not.toContain('git ls-files --modified');
  });

  it('still skips the guard when the list is empty', async () => {
    const result = await verify(
      { staged: ['src/a.ts'], modified: [['src/a.ts'], ['src/a.ts']] },
      'staged',
      [],
    );
    expect(result.rules).toEqual([]);
    expect(result.runs).toEqual([['src/a.ts']]);
    expect(result.calls).not.toContain('git ls-files --modified');
  });

  it('adds the named files to the staged ones, each once', async () => {
    const result = await verify(
      { staged: ['src/a.ts'], modified: [[], []] },
      'staged',
      ['src/b.ts', 'src/a.ts'],
    );
    expect(result.runs).toEqual([['src/a.ts', 'src/b.ts']]);
  });

  it('adds the named files to the branch diff too', async () => {
    const result = await verify({ staged: [], modified: [[], []] }, 'branch', [
      'src/b.ts',
    ]);
    expect(result.runs).toEqual([['src/b.ts']]);
  });
});

const LOOP_LINE =
  'git ls-files --modified --others --exclude-standard -- ' +
  'src/shared.ts src/util.ts';

/**
 * A commit-rung verify whose open fix loop added `src/shared.ts` and
 * `src/util.ts` (#287). Git lists `staged` as staged, `modified` as
 * differing from the index, and answers `loop` for the loop files.
 */
async function loopVerify(git: {
  staged: readonly string[];
  modified?: readonly string[];
  loop: ExecResult;
  changedScope?: 'staged' | 'branch';
  workingTreeFiles?: readonly string[];
}): Promise<{
  violations: Awaited<ReturnType<typeof runVerify>>['violations'];
  runs: string[][];
  calls: string[];
}> {
  const runs: string[][] = [];
  const calls: string[] = [];
  const exec: Exec = (command, args) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    if (line === LOOP_LINE) {
      return Promise.resolve(git.loop);
    }
    if (line === 'git ls-files --modified') {
      return Promise.resolve({
        ...ok,
        stdout: `${(git.modified ?? []).join('\n')}\n`,
      });
    }
    return Promise.resolve(
      args.includes('--cached')
        ? { ...ok, stdout: `${git.staged.join('\n')}\n` }
        : ok,
    );
  };
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    changedScope: git.changedScope ?? 'staged',
    profile: 'commit',
    readSource: nothing,
    declaredProviders: new Set<string>(),
    packs: [recordingPack(runs)],
    loopFiles: ['src/shared.ts', 'src/util.ts'],
    workingTreeFiles: git.workingTreeFiles,
  });
  return { violations, runs, calls };
}

function listed(...files: string[]): ExecResult {
  return { ...ok, stdout: `${files.join('\n')}\n` };
}

describe('a file the open fix loop added (#287)', () => {
  it('is refused, as an error, before any analyzer runs when git lists it', async () => {
    const result = await loopVerify({
      staged: ['src/a.ts'],
      loop: listed('src/shared.ts'),
    });

    expect(result.violations).toEqual([
      {
        ruleId: 'guardrails/staged-differs',
        file: 'src/shared.ts',
        message:
          'src/shared.ts was created or added to by this fix loop, and the ' +
          'commit does not hold it as it is on disk: it is untracked, or has ' +
          'changes that are not staged. Without it the commit could land ' +
          'code that needs a file it does not contain. Stage it (`git add ' +
          'src/shared.ts`), then commit again.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
    expect(result.runs).toEqual([]);
  });

  it('is refused with nothing staged at all', async () => {
    const result = await loopVerify({
      staged: [],
      loop: listed('src/util.ts'),
    });

    expect(result.violations.map((violation) => violation.file)).toEqual([
      'src/util.ts',
    ]);
  });

  it('is named once, when it is also a staged file that differs', async () => {
    const result = await loopVerify({
      staged: ['src/util.ts'],
      modified: ['src/util.ts'],
      loop: listed('src/util.ts', 'src/shared.ts', 'src/shared.ts'),
    });

    expect(result.violations.map((violation) => violation.file)).toEqual([
      'src/util.ts',
      'src/shared.ts',
    ]);
    expect(result.violations[0]?.message).toContain('is staged, and');
  });

  it('lets the analyzers run when git lists none of them', async () => {
    const result = await loopVerify({
      staged: ['src/a.ts'],
      loop: listed(),
    });

    expect(result.violations).toEqual([]);
    expect(result.runs).toEqual([['src/a.ts']]);
    expect(result.calls.filter((call) => call === LOOP_LINE)).toHaveLength(2);
  });

  it('reports git failing to list them as a failed analyzer, never as clean', async () => {
    const result = await loopVerify({
      staged: ['src/a.ts'],
      loop: { stdout: '', stderr: 'fatal: bad index', code: 128 },
    });

    expect(result.violations.map((violation) => violation.ruleId)).toEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(result.runs).toEqual([]);
  });

  it.each([
    ['at the branch rung', { changedScope: 'branch' as const }],
    ['for a fixer-check', { workingTreeFiles: [] }],
  ])('asks git nothing about them %s', async (_label, over) => {
    const result = await loopVerify({
      staged: ['src/a.ts'],
      loop: listed('src/shared.ts'),
      ...over,
    });

    expect(result.calls).not.toContain(LOOP_LINE);
    expect(result.violations).toEqual([]);
  });
});
