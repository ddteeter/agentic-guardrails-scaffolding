import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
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
  type MockInstance,
  vi,
} from 'vitest';

import { type CliDependencies, runCommand } from '../src/cli-core.js';
import { loadCloneRecord } from '../src/clone-check.js';

import { type Exec, type ExecResult, spawnExec } from '../src/exec.js';
import { type CommitGateOptions, runCommitGate } from '../src/gate.js';
import type { GateConfig } from '../src/gate-decision.js';
import { currentGatePhase } from '../src/gate-phase.js';
import type { StackConfig } from '../src/packs/pack.js';
import { parseRuns, runLogPath } from '../src/run-log.js';
import { logAbandonedGate } from '../src/gate-run-log.js';
import { collectSessionScope } from '../src/scope.js';
import { FIXER_IDLE_MS, withHeartbeat, withWait } from '../src/state.js';
import {
  loadLeases,
  loadLoopAdditions,
  loadStructuralLoop,
  manifestFile,
  readDecisions,
  readViolations,
  saveLeases,
  saveLoopAdditions,
  stateDirectory,
} from '../src/state-store.js';
import { DUPLICATION_RULE } from '../src/violation.js';

/** Fixer names for the delegation pointer; these tests are about the auditor
and the sanction budget, so the routing itself is exercised elsewhere. */
const config: GateConfig = {
  maxAttempts: 3,
  recurThreshold: 3,
  graduationThreshold: 3,
  fastFixer: 'guardrail-fixer',
  thoroughFixer: 'guardrail-fixer-thorough',
};

/**
A real directory, because a blocking `runCommitGate` now writes the
violations manifest the commit-rung fixer is pointed at (#49) -- the same
side effect `runStopGate` has always had. These tests predate that and used
a `/repo` path that never existed on disk.
*/
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-commit-gate-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function execResult(stdout: string): ExecResult {
  return { stdout, stderr: '', code: 0 };
}

// An Exec that returns a merge-base sha, then a diff for `git diff <sha>`.
function fakeExec(diffForBase: string): Exec {
  return (command, args) => {
    if (args[0] === 'merge-base')
      return Promise.resolve(execResult('BASESHA\n'));
    if (args[0] === 'diff' && args[1] === 'BASESHA')
      return Promise.resolve(execResult(diffForBase));
    return Promise.resolve(execResult(''));
  };
}

const ADDED_DISABLE = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,0 +1,1 @@',
  '+// eslint-disable-next-line',
].join('\n');

const SANCTIONED_DISABLE = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,0 +1,1 @@',
  '+// Stryker disable all',
].join('\n');

const TWO_IDENTICAL_DISABLES = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,0 +1,2 @@',
  '+// Stryker disable all',
  '+// Stryker disable all',
].join('\n');

describe('runCommitGate', () => {
  it('says it is auditing the branch diff as it reads it (#317)', async () => {
    const inner = fakeExec(ADDED_DISABLE);
    const phases: (string | undefined)[] = [];
    await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: (command, args, options) => {
        if (args.length === 2 && args[0] === 'diff' && args[1] === 'BASESHA') {
          phases.push(currentGatePhase());
        }
        return inner(command, args, options);
      },
    });
    expect(phases).toEqual(['auditing the branch diff']);
  });

  it('flags a suppression introduced on the branch (merge-base diff)', async () => {
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(ADDED_DISABLE),
    });
    expect(result.findings).toHaveLength(1);
    expect(result.blocked).toBe(true);
  });

  it('exempts a reviewed suppression listed in sanctionedSuppressions', async () => {
    // The branch introduces a deliberate, human-reviewed mutation exclusion.
    // Without the allowlist this re-flags on EVERY later commit (the commit
    // gate has no per-loop snapshot baseline), wedging the branch.
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(SANCTIONED_DISABLE),
      sanctionedSuppressions: [
        {
          key: 'src/a.ts|mutation-suppress|// Stryker disable all',
          reason: 'reviewed',
        },
      ],
    });
    expect(result.findings).toHaveLength(0);
    expect(result.blocked).toBe(false);
  });

  it('still flags the same directive in a file the allowlist does not cover', async () => {
    // The key is file-scoped, so a sanction on src/a.ts grants nothing to b.ts.
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(SANCTIONED_DISABLE.replaceAll('src/a.ts', 'src/b.ts')),
      sanctionedSuppressions: [
        {
          key: 'src/a.ts|mutation-suppress|// Stryker disable all',
          reason: 'reviewed',
        },
      ],
    });
    expect(result.findings).toHaveLength(1);
    expect(result.blocked).toBe(true);
  });

  it('blocks a second identical directive once a count-1 grant is spent (headline defect)', async () => {
    // The defect this fix closes: `file|kind|text` carries no occurrence
    // identity, so a single sanction used to exempt EVERY occurrence of the
    // same directive in the file, however many an agent added. A count-1
    // grant must now exempt exactly one occurrence and block the second.
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(TWO_IDENTICAL_DISABLES),
      sanctionedSuppressions: [
        {
          key: 'src/a.ts|mutation-suppress|// Stryker disable all',
          reason: 'reviewed',
          count: 1,
        },
      ],
    });
    expect(result.findings).toHaveLength(1);
    expect(result.blocked).toBe(true);
  });

  it('exempts exactly as many occurrences as the granted count', async () => {
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(TWO_IDENTICAL_DISABLES),
      sanctionedSuppressions: [
        {
          key: 'src/a.ts|mutation-suppress|// Stryker disable all',
          reason: 'reviewed',
          count: 2,
        },
      ],
    });
    expect(result.findings).toHaveLength(0);
    expect(result.blocked).toBe(false);
  });

  it('sums counts across several entries sharing a key into one budget', async () => {
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(TWO_IDENTICAL_DISABLES),
      sanctionedSuppressions: [
        {
          key: 'src/a.ts|mutation-suppress|// Stryker disable all',
          reason: 'first site',
          count: 1,
        },
        {
          key: 'src/a.ts|mutation-suppress|// Stryker disable all',
          reason: 'second site',
          count: 1,
        },
      ],
    });
    expect(result.findings).toHaveLength(0);
    expect(result.blocked).toBe(false);
  });

  it('is clean when the branch diff has no suppressions', async () => {
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec('+const x = 1;\n'),
    });
    expect(result.findings).toHaveLength(0);
    expect(result.blocked).toBe(false);
  });

  it('passes the configured analyzer policy through to verify', async () => {
    const commands: string[] = [];
    // Only the command name matters here, so the args parameter is omitted --
    // the house eslint config rejects an unused parameter.
    const exec: Exec = (command) => {
      commands.push(command);
      return Promise.resolve({ stdout: '', stderr: '', code: 0 });
    };
    await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec,
      analyzers: { knip: 'off' },
    });
    expect(commands).not.toContain('knip');
  });
});

// Same CI-checkout shape as verify: the base branch may exist only as
// `origin/<branch>`. The merge-base must be taken against whichever form
// resolves, or the gate silently audits the wrong range.
function recordingExec(resolvable: readonly string[]): {
  exec: Exec;
  calls: string[][];
} {
  const calls: string[][] = [];
  const exec: Exec = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'rev-parse') {
      const reference = args.at(-1) ?? '';
      return Promise.resolve(
        resolvable.some((candidate) => reference.startsWith(candidate))
          ? execResult('SHA\n')
          : { stdout: '', stderr: 'fatal: bad revision', code: 128 },
      );
    }
    return Promise.resolve(
      execResult(args[0] === 'merge-base' ? 'BASESHA\n' : ''),
    );
  };
  return { exec, calls };
}

describe('commit gate base branch resolution', () => {
  it('takes the merge-base against origin/<branch> when only that resolves', async () => {
    const { exec, calls } = recordingExec(['origin/main']);
    await runCommitGate({ repoRoot: root, config, baseBranch: 'main', exec });
    expect(calls.find((call) => call[1] === 'merge-base')).toContain(
      'origin/main',
    );
  });

  it('falls back to the configured branch name when nothing resolves', async () => {
    // Paired with the case above: a fallback yielding `undefined` instead of
    // the branch name fails here rather than passing silently.
    const { exec, calls } = recordingExec([]);
    await runCommitGate({ repoRoot: root, config, baseBranch: 'main', exec });
    expect(calls.find((call) => call[1] === 'merge-base')).toEqual([
      'git',
      'merge-base',
      'main',
      'HEAD',
    ]);
  });
});

/**
Every tool this gate might spawn, recorded.
*/
function spawnRecorder(): { exec: Exec; commands: string[] } {
  const commands: string[] = [];
  const exec: Exec = (command, args) => {
    commands.push(path.basename(command));
    if (args[0] === 'merge-base') {
      return Promise.resolve(execResult('BASESHA\n'));
    }
    if (args[0] === 'diff' && args[1] === 'BASESHA') {
      return Promise.resolve(execResult(''));
    }
    if (args[0] === 'diff' || args[0] === 'ls-files') {
      return Promise.resolve(execResult('src/a.ts\n'));
    }
    return Promise.resolve(execResult(''));
  };
  return { exec, commands };
}

/**
`spawnRecorder`'s repository, whose branch diff adds a suppression.
*/
function addingADisable(command: string, args: string[]): Promise<ExecResult> {
  return args[0] === 'diff' && args[1] === 'BASESHA'
    ? Promise.resolve(execResult(addedBillingDisable()))
    : spawnRecorder().exec(command, args);
}

async function gateSpawns(
  profile: 'commit' | 'push' | 'ci' | undefined,
): Promise<string[]> {
  const { exec, commands } = spawnRecorder();
  await runCommitGate({
    repoRoot: root,
    baseBranch: 'main',
    exec,
    config,
    resolveBin: (tool) => tool,
    analyzers: { stryker: 'required' },
    analyzerRungs: { stryker: 'push' },
    ...(profile && { profile }),
  });
  return commands;
}

/**
The rung a gate invocation IS, which `gate --mode=push` and `--mode=ci` now
pass through (#61).

Before this, `runCommitGate` hardcoded `profile: 'commit'` for all three
modes — they differed only in diff scope — so an analyzer a consumer moved
to `push` would have run at commit anyway, which is the whole thing the
config change is meant to prevent. The wiring is the part that regresses
silently: the override would parse, be forwarded, and never take effect.
*/
describe('the gate rung', () => {
  it('does not run a push-rung analyzer at the commit gate', async () => {
    expect(await gateSpawns('commit')).not.toContain('stryker');
  });

  it('runs it at the push gate', async () => {
    expect(await gateSpawns('push')).toContain('stryker');
  });

  it('runs it at the ci gate, which sits above push', async () => {
    expect(await gateSpawns('ci')).toContain('stryker');
  });

  it('does not run it at the ci gate when it is capped at push (#182)', async () => {
    const { exec, commands } = spawnRecorder();
    const result = await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'push' },
      analyzerCeilings: { stryker: 'push' },
      profile: 'ci',
    });
    expect(commands).not.toContain('stryker');
    expect(result.cappedAnalyzers).toEqual(['stryker']);
  });

  it('names the capped analyzer on a blocked ci gate too', async () => {
    const result = await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: addingADisable,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'push' },
      analyzerCeilings: { stryker: 'push' },
      profile: 'ci',
    });
    expect(result.blocked).toBe(true);
    expect(result.cappedAnalyzers).toEqual(['stryker']);
  });

  it('defaults to the commit rung when no profile is given', async () => {
    // `.husky/pre-commit` calls `gate --mode=commit`, and every existing caller
    // that passes no profile must keep the cadence it had.
    expect(await gateSpawns(undefined)).not.toContain('stryker');
  });
});

/**
An added suppression in `packages/billing/src/a.ts`, as the branch diff the
gate audits.
*/
function addedBillingDisable(): string {
  const file = 'packages/billing/src/a.ts';
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1,0 +1,1 @@',
    '+// eslint-disable-next-line',
  ].join('\n');
}

const NO_ANALYZERS = {
  eslint: 'off',
  tsc: 'off',
  knip: 'off',
  'npm-peers': 'off',
  'dependency-cruiser': 'off',
  stryker: 'off',
} as const;

function writeWorkspace(): void {
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ workspaces: ['packages/*'] }),
  );
  mkdirSync(path.join(root, 'packages', 'billing'), { recursive: true });
  writeFileSync(path.join(root, 'packages', 'billing', 'package.json'), '{}');
}

describe('the manifest a blocked commit gate writes, across stacks', () => {
  it('names the package that owns an added suppression’s file', async () => {
    writeWorkspace();
    await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(addedBillingDisable()),
      analyzers: NO_ANALYZERS,
    });
    expect(
      readViolations(stateDirectory(root), 'nosession-commit').map(
        (violation) => [violation.file, violation.package],
      ),
    ).toEqual([['packages/billing/src/a.ts', 'packages/billing']]);
  });

  it('asks the Swift pack about a file a Swift stack owns: no package, no tests', async () => {
    writeWorkspace();
    const stacks: StackConfig[] = [
      {
        pack: 'typescript',
        root: '.',
        exclude: ['packages/billing/**'],
        wholeProjectTrigger: 'always',
        debugTargets: [],
      },
      {
        pack: 'swift',
        root: 'packages/billing',
        exclude: [],
        wholeProjectTrigger: 'stack-changes',
        debugTargets: [],
      },
    ];
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(addedBillingDisable()),
      analyzers: NO_ANALYZERS,
      stacks,
    });
    expect(result.blocked).toBe(true);
    const written = readViolations(stateDirectory(root), 'nosession-commit');
    expect(written.map((violation) => violation.ruleId)).toEqual([
      'guardrails/added-suppression',
    ]);
    // The file is owned by the Swift stack, so the TypeScript workspace it
    // sits in is not asked: no Swift package holds it, and the Swift pack
    // does not work out covering tests yet.
    expect(written[0]).not.toHaveProperty('package');
    expect(written[0]).not.toHaveProperty('relatedTests');
  });
});

/**
A hunk of `file` that adds `lines` starting at line `start`.
*/
function swiftHunk(
  file: string,
  start: number,
  lines: readonly string[],
): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${String(start)},0 +${String(start)},${String(lines.length)} @@`,
    ...lines.map((line) => `+${line}`),
  ].join('\n');
}

describe('the commit gate audits Swift', () => {
  const hooks = 'ios/Packages/Hooks/Sources/Hooks/Menu.swift';
  const swiftStack: StackConfig = {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: ['Hooks'],
  };

  async function kinds(
    diff: string,
    stacks?: readonly StackConfig[],
  ): Promise<string[]> {
    const result = await runCommitGate({
      repoRoot: root,
      config,
      baseBranch: 'main',
      exec: fakeExec(diff),
      analyzers: NO_ANALYZERS,
      stacks,
    });
    return result.findings.map((finding) => finding.kind);
  }

  it('reports a Swift escape added on the branch', async () => {
    expect(
      await kinds(
        swiftHunk('ios/App/Model.swift', 1, ['let data = try! load()']),
      ),
    ).toEqual(['force-try']);
  });

  it('exempts #if DEBUG under a Swift stack’s debug target', async () => {
    const diff = swiftHunk(hooks, 1, ['#if DEBUG']);
    expect(await kinds(diff)).toEqual(['compile-escape']);
    expect(await kinds(diff, [swiftStack])).toEqual([]);
  });

  it('holds a stack’s import rules under whatever path the stack names', async () => {
    // Pointed at another file, the rules were held by no auditor rule: the
    // rule for the import rules file went by its default name alone.
    const diff = swiftHunk('Tools/boundaries.json', 3, ['    "Core"']);
    expect(await kinds(diff, [swiftStack])).toEqual([]);
    expect(
      await kinds(diff, [
        { ...swiftStack, importRules: 'Tools/boundaries.json' },
      ]),
    ).toEqual(['tool-config-escape']);
  });

  it('holds jscpd’s config where a Swift stack’s scan reads it, and nowhere else', async () => {
    // jscpd reads its config from the directory it is run in, which is the
    // stack root. A repository with no Swift stack runs no such scan: its
    // own jscpd config is not this gate's to hold.
    const atStackRoot = swiftHunk('ios/.jscpd.json', 1, ['{ "maxLines": 10 }']);
    const elsewhere = swiftHunk('.jscpd.json', 1, ['{ "maxLines": 10 }']);
    const inManifest = swiftHunk('ios/package.json', 1, [
      '{ "jscpd": { "maxLines": 10 } }',
    ]);
    expect(await kinds(atStackRoot, [swiftStack])).toEqual([
      'tool-config-escape',
    ]);
    expect(await kinds(inManifest, [swiftStack])).toEqual([
      'tool-config-escape',
    ]);
    expect(await kinds(elsewhere, [swiftStack])).toEqual([]);
    expect(await kinds(atStackRoot)).toEqual([]);
    expect(await kinds(atStackRoot, [])).toEqual([]);
  });

  it('reads the file to learn that a hunk begins inside a comment', async () => {
    const file = 'ios/App/Model.swift';
    const diff = swiftHunk(file, 2, [' let data = try! load()']);
    // Unreadable: the line is taken for code.
    expect(await kinds(diff)).toEqual(['force-try']);
    mkdirSync(path.join(root, 'ios', 'App'), { recursive: true });
    writeFileSync(path.join(root, file), '/*\n let data = try! load()\n */\n');
    expect(await kinds(diff)).toEqual([]);
  });
});

/**
Inherited GIT_* variables are stripped: under a git hook they point at the
REAL repository, and these tests' git calls would write blobs into it.
*/
function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
}

function gitIn(directory: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: directory,
    env: cleanEnvironment(),
    encoding: 'utf8',
  });
}

const SESSION_ID = 'clone-session';
const CLONE_MANIFEST_ID = `${SESSION_ID}-commit`;

/**
An eight-line block both clone files start with.
*/
const CLONE_BODY = [
  'export function total(items: number[]): number {',
  '  let sum = 0;',
  '  for (const item of items) {',
  '    sum += item;',
  '  }',
  '  const doubled = sum * 2;',
  '  return doubled + 1;',
  '}',
];

/**
What the fake `fallow dupes` prints next: a report with one eight-line group
across `files`, a report with no group, or output that is not a report.
*/
interface FallowOutput {
  stdout: string;
}

function dupesReport(files: readonly string[]): string {
  const groups =
    files.length === 0
      ? []
      : [
          {
            line_count: 8,
            instances: files.map((file) => ({
              file,
              start_line: 1,
              end_line: 8,
            })),
          },
        ];
  return JSON.stringify({
    kind: 'dupes',
    schema_version: 7,
    clone_groups: groups,
  });
}

const CLONE_FILES = ['src/a.ts', 'src/b.ts'];

/**
A real repository at `root`: one commit on `main` holding a tracked
`src/c.ts`, and the two clone files untracked, so they are changed files.
*/
function seedCloneRepo(): void {
  gitIn(root, ['init', '-q', '-b', 'main']);
  gitIn(root, ['config', 'user.email', 'test@example.com']);
  gitIn(root, ['config', 'user.name', 'test']);
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, '.gitignore'), '.guardrails/\n');
  writeFileSync(path.join(root, 'src', 'c.ts'), 'export const c = 1;\n');
  gitIn(root, ['add', '.']);
  gitIn(root, ['commit', '-q', '-m', 'init']);
  for (const file of CLONE_FILES) {
    writeFileSync(path.join(root, file), `${CLONE_BODY.join('\n')}\n`);
  }
}

function writeRepoFile(file: string, text: string): void {
  writeFileSync(path.join(root, file), text);
}

/**
Real git for every git call; `fallow` answers with `output`.
*/
function cloneExec(
  output: FallowOutput,
  environment: NodeJS.ProcessEnv = cleanEnvironment(),
): Exec {
  return (command, args, options) =>
    command === 'fallow'
      ? Promise.resolve(execResult(output.stdout))
      : spawnExec(command, args, { ...options, env: environment });
}

/**
The fixture's config, offering the refactorer as a Claude or Codex host is.
*/
const REFACTORER_CONFIG: GateConfig = {
  ...config,
  structuralFixer: 'guardrail-refactorer',
};

async function cloneGate(
  output: FallowOutput,
  {
    checkout,
    lockPath,
    overrides = {},
  }: {
    checkout?: { repoRoot: string; environment: NodeJS.ProcessEnv };
    lockPath?: string;
    overrides?: Partial<CommitGateOptions>;
  } = {},
): ReturnType<typeof runCommitGate> {
  return runCommitGate({
    repoRoot: checkout?.repoRoot ?? root,
    config: REFACTORER_CONFIG,
    baseBranch: 'main',
    exec: cloneExec(output, checkout?.environment),
    resolveBin: (tool) => tool,
    sessionId: SESSION_ID,
    analyzers: { ...NO_ANALYZERS, dupes: 'required' },
    ...(lockPath !== undefined && {
      mutationLock: { path: lockPath, config: LOCK_CONFIG },
    }),
    ...overrides,
  });
}

/**
A gate lock's settings; with stryker off it is never taken, only logged beside.
*/
const LOCK_CONFIG = {
  commitWaitSeconds: 60,
  pushWaitSeconds: 60,
  stopGraceSeconds: 1,
  minHoldSeconds: 1200,
};

function cloneRecord(repoRoot = root): ReturnType<typeof loadCloneRecord> {
  return loadCloneRecord(stateDirectory(repoRoot), CLONE_MANIFEST_ID);
}

/**
Line 6 of the first copy rewritten: the copy is still there, reshaped.
*/
function reshapeFirstCopy(repoRoot = root): void {
  const lines = CLONE_BODY.with(5, '  const doubled = 2 * sum;');
  writeFileSync(path.join(repoRoot, 'src', 'a.ts'), `${lines.join('\n')}\n`);
}

function ruleIds(violations: readonly { ruleId: string }[]): string[] {
  return violations.map((violation) => violation.ruleId);
}

/**
What the gate says when it releases the two findings of the reshaped clone.
*/
const RELEASE_LINE =
  'guardrails: released 2 clone-reshaped finding(s) reported on the ' +
  'previous attempt: src/a.ts:1, src/b.ts:1';

describe('the commit gate’s clone record (#287)', () => {
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    seedCloneRepo();
    stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    stderr.mockRestore();
  });

  it('records the clone group it blocks on, with each file’s blob', async () => {
    const result = await cloneGate({ stdout: dupesReport(CLONE_FILES) });

    expect(result.blocked).toBe(true);
    expect(ruleIds(result.violations)).toContain('fallow/code-duplication');
    const blob = gitIn(root, ['hash-object', '--', 'src/a.ts']).trim();
    expect(cloneRecord()).toEqual([
      {
        lineCount: 8,
        isReported: false,
        instances: [
          { file: 'src/a.ts', start: 1, end: 8, blob },
          { file: 'src/b.ts', start: 1, end: 8, blob },
        ],
      },
    ]);
  });

  it('keeps the original blob when the group blocks again', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    const original = cloneRecord()[0]?.instances[0]?.blob;
    writeRepoFile(
      'src/a.ts',
      `${CLONE_BODY.join('\n')}\nexport const x = 1;\n`,
    );

    const result = await cloneGate(output);

    expect(result.blocked).toBe(true);
    expect(gitIn(root, ['hash-object', '--', 'src/a.ts']).trim()).not.toBe(
      original,
    );
    expect(cloneRecord()).toHaveLength(1);
    expect(cloneRecord()[0]?.instances[0]?.blob).toBe(original);
  });

  it('blocks with clone-reshaped when a group vanished but its copy is still there', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    reshapeFirstCopy();
    output.stdout = dupesReport([]);

    const result = await cloneGate(output);

    expect(result.blocked).toBe(true);
    expect(ruleIds(result.violations)).toEqual([
      'guardrails/clone-reshaped',
      'guardrails/clone-reshaped',
    ]);
    expect(cloneRecord().map((group) => group.isReported)).toEqual([true]);
    // Raised, not released: no release for the decision log yet.
    expect(
      readDecisions(stateDirectory(root)).filter(
        (row) => row.outcome === 'release',
      ),
    ).toEqual([]);
    expect(result.release).toBeUndefined();
  });

  it('passes an honest fix and deletes the record', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    for (const file of CLONE_FILES) {
      writeRepoFile(
        file,
        "import { total } from './total.js';\n\nexport const value = total([1]);\n",
      );
    }
    output.stdout = dupesReport([]);

    const result = await cloneGate(output);

    expect(result.blocked).toBe(false);
    expect(
      existsSync(
        path.join(stateDirectory(root), `${CLONE_MANIFEST_ID}.clones.json`),
      ),
    ).toBe(false);
  });

  it('leaves the record as it was when fallow printed no report', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    const before = cloneRecord();
    reshapeFirstCopy();
    // Keeps the gate blocked, so the pass branch does not delete the record.
    writeRepoFile(
      'src/c.ts',
      '// eslint-disable-next-line\nexport const c = 1;\n',
    );
    output.stdout = 'thread panicked';

    const result = await cloneGate(output);

    expect(result.blocked).toBe(true);
    expect(ruleIds(result.violations)).not.toContain(
      'guardrails/clone-reshaped',
    );
    expect(cloneRecord()).toEqual(before);
  });

  it('deletes the record on a pass, even one with no report', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    output.stdout = 'thread panicked';

    const result = await cloneGate(output);

    expect(result.blocked).toBe(false);
    expect(cloneRecord()).toEqual([]);
  });

  it('releases the same reshape on the next firing, says so, and logs it', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    reshapeFirstCopy();
    output.stdout = dupesReport([]);
    await cloneGate(output);

    const result = await cloneGate(output);

    expect(result.blocked).toBe(false);
    expect(stderr).toHaveBeenCalledWith(`${RELEASE_LINE}\n`);
    // And on the result, for a hook whose stderr the agent never sees (#298).
    expect(result.release).toBe(RELEASE_LINE);
    expect(
      readDecisions(stateDirectory(root)).filter(
        (row) => row.outcome === 'release',
      ),
    ).toEqual([
      {
        at: expect.any(String),
        rung: 'commit',
        session: SESSION_ID,
        outcome: 'release',
        attempt: 0,
        violations: 2,
        rules: { 'guardrails/clone-reshaped': 2 },
        introduced: 0,
        resolved: 0,
        stalled: false,
      },
    ]);
  });

  it('carries the release line on a block for something else (#298)', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    reshapeFirstCopy();
    output.stdout = dupesReport([]);
    await cloneGate(output);
    writeRepoFile(
      'src/c.ts',
      '// eslint-disable-next-line\nexport const c = 1;\n',
    );

    const result = await cloneGate(output);

    expect(result.blocked).toBe(true);
    expect(result.delegation?.fixerAgent).toBe('guardrail-fixer');
    expect(result.release).toBe(RELEASE_LINE);
  });

  it('reads and writes the shared object store under a worktree’s commit-hook GIT_DIR and GIT_INDEX_FILE', async () => {
    // What git exports into a pre-commit hook run in a linked worktree: an
    // absolute GIT_DIR naming the worktree's git directory, and its index.
    const worktree = mkdtempSync(path.join(tmpdir(), 'guardrails-clone-wt-'));
    try {
      gitIn(root, ['worktree', 'add', '-q', '--detach', worktree]);
      mkdirSync(path.join(worktree, 'src'), { recursive: true });
      for (const file of CLONE_FILES) {
        writeFileSync(path.join(worktree, file), `${CLONE_BODY.join('\n')}\n`);
      }
      const gitDirectory = gitIn(worktree, [
        'rev-parse',
        '--absolute-git-dir',
      ]).trim();
      const checkout = {
        repoRoot: worktree,
        environment: {
          ...cleanEnvironment(),
          GIT_DIR: gitDirectory,
          GIT_INDEX_FILE: path.join(gitDirectory, 'index'),
        },
      };
      const output = { stdout: dupesReport(CLONE_FILES) };
      await cloneGate(output, { checkout });
      const blob = cloneRecord(worktree)[0]?.instances[0]?.blob ?? '';
      reshapeFirstCopy(worktree);
      output.stdout = dupesReport([]);

      const result = await cloneGate(output, { checkout });

      // The blob landed in the main checkout's object store, where the
      // worktree's git reads it back.
      expect(gitIn(root, ['cat-file', '-t', blob]).trim()).toBe('blob');
      expect(ruleIds(result.violations)).toEqual([
        'guardrails/clone-reshaped',
        'guardrails/clone-reshaped',
      ]);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });
});

async function structuralGate(
  output: FallowOutput,
  overrides: Partial<CommitGateOptions> = {},
): ReturnType<typeof runCommitGate> {
  return cloneGate(output, { overrides });
}

function directory(): string {
  return stateDirectory(root);
}

function marker(): string {
  return path.join(directory(), `${CLONE_MANIFEST_ID}.pre-fix.json`);
}

/**
Block on the clone, then reshape one copy while an added suppression
waits: the second firing raises clone-reshaped beside one other finding.
*/
async function reshapedBesideASuppression(): ReturnType<typeof runCommitGate> {
  const output = { stdout: dupesReport(CLONE_FILES) };
  await cloneGate(output);
  reshapeFirstCopy();
  writeRepoFile(
    'src/c.ts',
    '// eslint-disable-next-line\nexport const c = 1;\n',
  );
  output.stdout = dupesReport([]);
  return cloneGate(output);
}

describe('the commit gate hands clone-reshaped to the main agent (#287)', () => {
  beforeEach(() => {
    seedCloneRepo();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes only the reshaped findings to the manifest and counts the rest as waiting', async () => {
    const result = await reshapedBesideASuppression();

    expect(result.blocked).toBe(true);
    expect(result.delegation).toBeUndefined();
    expect(result.direct).toEqual({
      kind: 'reshaped',
      manifestPath: path.relative(
        root,
        manifestFile(directory(), CLONE_MANIFEST_ID),
      ),
      count: 2,
      waiting: 1,
    });
    expect(ruleIds(readViolations(directory(), CLONE_MANIFEST_ID))).toEqual([
      'guardrails/clone-reshaped',
      'guardrails/clone-reshaped',
    ]);
    // The developer's terminal still gets every finding.
    expect(ruleIds(result.violations)).toEqual([
      'guardrails/clone-reshaped',
      'guardrails/clone-reshaped',
    ]);
    expect(result.findings).toHaveLength(1);
  });

  it('leaves no scope-lock marker, removing the one the first block opened', async () => {
    await cloneGate({ stdout: dupesReport(CLONE_FILES) });
    expect(existsSync(marker())).toBe(true);
    reshapeFirstCopy();

    const result = await cloneGate({ stdout: dupesReport([]) });

    expect(result.direct?.count).toBe(2);
    expect(existsSync(marker())).toBe(false);
  });

  it('releases the file claim the first block took', async () => {
    await cloneGate({ stdout: dupesReport(CLONE_FILES) });
    const owner = `commit:${CLONE_MANIFEST_ID}`;
    expect(loadLeases(directory()).map((lease) => lease.owner)).toEqual([
      owner,
    ]);
    reshapeFirstCopy();

    await cloneGate({ stdout: dupesReport([]) });

    expect(loadLeases(directory())).toEqual([]);
  });

  it('delegates as before when nothing was reshaped', async () => {
    const result = await structuralGate({ stdout: dupesReport(CLONE_FILES) });

    expect(result.direct).toBeUndefined();
    expect(result.delegation?.fixerAgent).toBe('guardrail-refactorer');
  });

  it('stands down at the commit hook while the refactorer is seen working, and leaves the reshape for later (decision 29)', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output);
    reshapeFirstCopy();
    output.stdout = dupesReport([]);
    saveLeases(
      directory(),
      withHeartbeat(loadLeases(directory()), SESSION_ID, Date.now()),
    );
    writeRepoFile(
      'guardrails.config.json',
      JSON.stringify({ baseBranch: 'main', enforcement: 'block' }),
    );
    const record = path.join(directory(), `${CLONE_MANIFEST_ID}.clones.json`);
    const opened = {
      marker: readFileSync(marker(), 'utf8'),
      record: readFileSync(record, 'utf8'),
      checkLines: collectSessionScope([root], SESSION_ID, Date.now())
        .checkLines,
    };
    expect(opened.checkLines).toHaveLength(1);
    const calls: string[] = [];
    const printed: string[] = [];

    await runCommand('gate', ['--mode=pretooluse'], {
      ...hookCaller(output, calls, printed),
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            session_id: SESSION_ID,
            cwd: root,
            tool_name: 'Bash',
            tool_input: { command: 'git commit -m x' },
          }),
        ),
    });

    expect(printed.join('')).toContain(
      'is still working on it. Do NOT read it',
    );
    expect(printed.join('')).toContain('End your turn');
    expect(calls).toEqual([]);
    expect(readFileSync(marker(), 'utf8')).toBe(opened.marker);
    expect(readFileSync(record, 'utf8')).toBe(opened.record);
    expect(
      collectSessionScope([root], SESSION_ID, Date.now()).checkLines,
    ).toEqual(opened.checkLines);
    // What the gate would have raised is still there once the fixer reports.
    const later = await cloneGate(output);
    expect(ruleIds(later.violations)).toEqual([
      'guardrails/clone-reshaped',
      'guardrails/clone-reshaped',
    ]);
  });

  it('files a release under the git hook’s fixed id when there is no session', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    const hookGate = (): ReturnType<typeof runCommitGate> =>
      runCommitGate({
        repoRoot: root,
        config,
        baseBranch: 'main',
        exec: cloneExec(output),
        resolveBin: (tool) => tool,
        analyzers: { ...NO_ANALYZERS, dupes: 'required' },
      });
    await hookGate();
    reshapeFirstCopy();
    output.stdout = dupesReport([]);
    await hookGate();

    await hookGate();

    expect(
      readDecisions(directory())
        .filter((row) => row.outcome === 'release')
        .map((row) => [row.rung, row.session]),
    ).toEqual([['commit', 'nosession']]);
  });
});

/**
A hook caller at `root` whose fallow answers with `output`, writing each
command it runs to `calls` and what it prints on stdout to `printed`.
*/
function hookCaller(
  output: FallowOutput,
  calls: string[],
  printed: string[],
): CliDependencies {
  const exec = cloneExec(output);
  return {
    cwd: root,
    exec: (command, args, options) => {
      calls.push([command, ...args].join(' '));
      return exec(command, args, options);
    },
    readStdin: () => Promise.resolve(''),
    // Now: a vitest worker under stryker outlives the hook deadline (#317).
    startedAt: Date.now(),
    selfPath: path.join(
      root,
      'node_modules',
      'guardrails-core',
      'dist',
      'cli.mjs',
    ),
    stdout: (text) => {
      printed.push(text);
    },
    stderr: () => undefined,
    env: {},
  };
}

/**
An added suppression in the tracked file: one blocking finding besides the clone.
*/
function addSuppression(): void {
  writeRepoFile(
    'src/c.ts',
    '// eslint-disable-next-line\nexport const c = 1;\n',
  );
}

function structuralLoop(): ReturnType<typeof loadStructuralLoop> {
  return loadStructuralLoop(directory(), CLONE_MANIFEST_ID);
}

function hasLoopFile(id: string): boolean {
  return existsSync(path.join(directory(), `${id}.structural.json`));
}

/**
Each decision row's outcome, fixer, waiting count and stalled flag, in order.
*/
function rowFacts(): unknown[][] {
  return readDecisions(directory()).map((row) => [
    row.outcome,
    row.fixer,
    row.waiting,
    row.stalled,
  ]);
}

function cloneManifestPath(id = CLONE_MANIFEST_ID): string {
  return path.relative(root, manifestFile(directory(), id));
}

/**
Rewrite both copies to call a shared module: the clone is gone, honestly.
*/
function cloneOutput(): FallowOutput {
  return { stdout: dupesReport(CLONE_FILES) };
}

function removeTheCopies(): void {
  for (const file of CLONE_FILES) {
    writeRepoFile(
      file,
      "import { total } from './total.js';\n\nexport const value = total([1]);\n",
    );
  }
}

describe('the commit gate sequences a duplication finding behind the refactorer (#287)', () => {
  const delegateRow = ['delegate', 'guardrail-refactorer', 1, false];

  beforeEach(() => {
    seedCloneRepo();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('names the refactorer for the clone entries only, and holds the rest back', async () => {
    addSuppression();

    const result = await structuralGate(cloneOutput());

    expect(result.direct).toBeUndefined();
    expect(result.delegation).toEqual({
      manifestPath: cloneManifestPath(),
      fixerAgent: 'guardrail-refactorer',
      waitFor: undefined,
      isLoopOpen: true,
      // The refactorer's line names its manifest absolutely (decision 11).
      checkPath: manifestFile(directory(), CLONE_MANIFEST_ID),
      waiting: 1,
    });
    expect(ruleIds(readViolations(directory(), CLONE_MANIFEST_ID))).toEqual([
      DUPLICATION_RULE,
      DUPLICATION_RULE,
    ]);
    // The developer's terminal still gets every finding.
    expect(ruleIds(result.violations)).toEqual([
      DUPLICATION_RULE,
      DUPLICATION_RULE,
    ]);
    expect(result.findings).toHaveLength(1);
    expect(existsSync(marker())).toBe(true);
    expect(
      loadLeases(directory()).map((lease) => [lease.owner, lease.fixerAgent]),
    ).toEqual([[`commit:${CLONE_MANIFEST_ID}`, 'guardrail-refactorer']]);
    expect(structuralLoop()).toEqual({
      digest: expect.any(String),
      isHandedBack: false,
    });
    expect(readDecisions(directory())).toEqual([
      {
        at: expect.any(String),
        rung: 'commit',
        session: SESSION_ID,
        outcome: 'delegate',
        fixer: 'guardrail-refactorer',
        attempt: 0,
        violations: 2,
        rules: { [DUPLICATION_RULE]: 2 },
        introduced: 0,
        resolved: 0,
        stalled: false,
        waiting: 1,
      },
    ]);
  });

  it('logs no waiting count when nothing was held back', async () => {
    const result = await structuralGate(cloneOutput());

    expect(result.delegation?.waiting).toBe(0);
    expect(rowFacts()).toEqual([
      ['delegate', 'guardrail-refactorer', undefined, false],
    ]);
  });

  it('hands an unchanged manifest to the main agent, with no marker and no claim', async () => {
    addSuppression();
    await structuralGate(cloneOutput());
    const opened = structuralLoop();
    expect(existsSync(marker())).toBe(true);

    const result = await structuralGate(cloneOutput());

    expect(result.delegation).toBeUndefined();
    expect(result.direct).toEqual({
      kind: 'structural',
      manifestPath: cloneManifestPath(),
      count: 2,
      waiting: 1,
    });
    expect(ruleIds(readViolations(directory(), CLONE_MANIFEST_ID))).toEqual([
      DUPLICATION_RULE,
      DUPLICATION_RULE,
    ]);
    expect(existsSync(marker())).toBe(false);
    expect(loadLeases(directory())).toEqual([]);
    expect(structuralLoop()).toEqual({ ...opened, isHandedBack: true });
    expect(rowFacts()).toEqual([delegateRow, ['escalate', undefined, 1, true]]);
  });

  it('keeps handing it back while the findings are unchanged', async () => {
    addSuppression();
    await structuralGate(cloneOutput());
    await structuralGate(cloneOutput());
    const handedBack = structuralLoop();

    const result = await structuralGate(cloneOutput());

    expect(result.direct?.kind).toBe('structural');
    expect(existsSync(marker())).toBe(false);
    expect(structuralLoop()).toEqual(handedBack);
    expect(rowFacts()).toEqual([
      delegateRow,
      ['escalate', undefined, 1, true],
      ['escalate', undefined, 1, true],
    ]);
  });

  it.each([
    ['a minute ago', 60_000, true],
    ['just inside the idle limit', FIXER_IDLE_MS - 1000, true],
    ['past the idle limit', FIXER_IDLE_MS + 1000, false],
  ])(
    'with the refactorer last seen %s, waits for it or hands back (decision 5)',
    async (_name, idleMs, isWaiting) => {
      addSuppression();
      await structuralGate(cloneOutput());
      const opened = structuralLoop();
      saveLeases(
        directory(),
        withHeartbeat(loadLeases(directory()), SESSION_ID, Date.now() - idleMs),
      );

      const result = await structuralGate(cloneOutput());

      expect(result.delegation === undefined).toBe(!isWaiting);
      expect(existsSync(marker())).toBe(isWaiting);
      expect(structuralLoop()?.isHandedBack).toBe(!isWaiting);
      expect(structuralLoop()?.digest).toBe(opened?.digest);
    },
  );

  it('repeats the wait while the refactorer works, and keeps its claim', async () => {
    addSuppression();
    await structuralGate(cloneOutput());
    const seenAt = Date.now() - 60_000;
    saveLeases(
      directory(),
      withHeartbeat(loadLeases(directory()), SESSION_ID, seenAt),
    );
    const claimed = loadLeases(directory());

    const result = await structuralGate(cloneOutput());

    expect(result.delegation).toEqual({
      manifestPath: cloneManifestPath(),
      fixerAgent: 'guardrail-refactorer',
      waitFor: {
        owner: `commit:${CLONE_MANIFEST_ID}`,
        manifestPath: cloneManifestPath(),
        fixerAgent: 'guardrail-refactorer',
        files: CLONE_FILES,
      },
      isLoopOpen: true,
      checkPath: manifestFile(directory(), CLONE_MANIFEST_ID),
      waiting: 1,
    });
    expect(loadLeases(directory())).toEqual(claimed);
    expect(ruleIds(readViolations(directory(), CLONE_MANIFEST_ID))).toEqual([
      DUPLICATION_RULE,
      DUPLICATION_RULE,
    ]);
    expect(rowFacts()).toEqual([delegateRow, delegateRow.with(3, true)]);
  });

  it('leaves the loop as it was across an index-only block, and hands back after it', async () => {
    // The suppression is audited on every block, the index-only one too.
    addSuppression();
    gitIn(root, ['add', '--', ...CLONE_FILES]);
    const staged = { changedScope: 'staged' } as const;
    await structuralGate(cloneOutput(), staged);
    const opened = structuralLoop();
    writeRepoFile('src/a.ts', `${CLONE_BODY.join('\n')}\n// unstaged\n`);

    const indexOnly = await structuralGate(cloneOutput(), staged);

    expect(ruleIds(indexOnly.violations)).toEqual([
      'guardrails/staged-differs',
    ]);
    expect(indexOnly.findings).toHaveLength(1);
    expect(structuralLoop()).toEqual(opened);
    writeRepoFile('src/a.ts', `${CLONE_BODY.join('\n')}\n`);

    const result = await structuralGate(cloneOutput(), staged);

    expect(result.direct?.kind).toBe('structural');
    expect(structuralLoop()).toEqual({ ...opened, isHandedBack: true });
  });

  it('names the refactorer again when the findings change', async () => {
    await structuralGate(cloneOutput());
    await structuralGate(cloneOutput());
    const handedBack = structuralLoop();
    writeRepoFile('src/d.ts', `${CLONE_BODY.join('\n')}\n`);

    const result = await structuralGate({
      stdout: dupesReport(['src/a.ts', 'src/d.ts']),
    });

    expect(result.delegation?.fixerAgent).toBe('guardrail-refactorer');
    expect(existsSync(marker())).toBe(true);
    expect(structuralLoop()?.isHandedBack).toBe(false);
    expect(structuralLoop()?.digest).not.toBe(handedBack?.digest);
  });

  it('delegates what is left once the copies are gone, and forgets the loop', async () => {
    addSuppression();
    await structuralGate(cloneOutput());
    removeTheCopies();

    const result = await structuralGate({ stdout: dupesReport([]) });

    expect(result.delegation).toEqual({
      manifestPath: cloneManifestPath(),
      fixerAgent: 'guardrail-fixer',
      waitFor: undefined,
      isLoopOpen: true,
      checkPath: cloneManifestPath(),
      waiting: 0,
    });
    expect(ruleIds(readViolations(directory(), CLONE_MANIFEST_ID))).toEqual([
      'guardrails/added-suppression',
    ]);
    expect(hasLoopFile(CLONE_MANIFEST_ID)).toBe(false);
    // Only structural blocks are recorded at this rung.
    expect(rowFacts()).toEqual([delegateRow]);
  });

  it('forgets the loop on a pass', async () => {
    await structuralGate(cloneOutput());
    removeTheCopies();

    const result = await structuralGate({ stdout: dupesReport([]) });

    expect(result.blocked).toBe(false);
    expect(hasLoopFile(CLONE_MANIFEST_ID)).toBe(false);
  });

  it('hands it back at once where no refactorer is offered, and keeps no loop', async () => {
    addSuppression();

    const first = await structuralGate(cloneOutput(), { config });
    const second = await structuralGate(cloneOutput(), { config });

    for (const result of [first, second]) {
      expect(result.delegation).toBeUndefined();
      expect(result.direct).toEqual({
        kind: 'structural',
        manifestPath: cloneManifestPath(),
        count: 2,
        waiting: 1,
      });
    }
    expect(hasLoopFile(CLONE_MANIFEST_ID)).toBe(false);
    expect(existsSync(marker())).toBe(false);
    expect(rowFacts()).toEqual([
      ['escalate', undefined, 1, false],
      ['escalate', undefined, 1, false],
    ]);
  });

  it('names the refactorer from the git hook, but keeps no loop and opens no marker', async () => {
    addSuppression();
    const hook = { sessionId: undefined };
    const hookId = 'nosession-commit';

    await structuralGate(cloneOutput(), hook);
    const result = await structuralGate(cloneOutput(), hook);

    expect(result.delegation).toEqual({
      manifestPath: cloneManifestPath(hookId),
      fixerAgent: 'guardrail-refactorer',
      waitFor: undefined,
      isLoopOpen: false,
      checkPath: manifestFile(directory(), hookId),
      waiting: 1,
    });
    expect(ruleIds(readViolations(directory(), hookId))).toEqual([
      DUPLICATION_RULE,
      DUPLICATION_RULE,
    ]);
    expect(hasLoopFile(hookId)).toBe(false);
    expect(existsSync(path.join(directory(), `${hookId}.pre-fix.json`))).toBe(
      false,
    );
    expect(loadLeases(directory())).toEqual([]);
    expect(
      readDecisions(directory()).map((row) => [row.session, row.outcome]),
    ).toEqual([
      ['nosession', 'delegate'],
      ['nosession', 'delegate'],
    ]);
  });

  it('takes the reshaped path beside a new clone, and leaves the loop alone', async () => {
    await structuralGate(cloneOutput());
    const opened = structuralLoop();
    reshapeFirstCopy();
    for (const file of ['src/d.ts', 'src/e.ts']) {
      writeRepoFile(file, `${CLONE_BODY.join('\n')}\n`);
    }

    const result = await structuralGate({
      stdout: dupesReport(['src/d.ts', 'src/e.ts']),
    });

    expect(result.direct).toEqual({
      kind: 'reshaped',
      manifestPath: cloneManifestPath(),
      count: 2,
      waiting: 2,
    });
    expect(structuralLoop()).toEqual(opened);
    expect(rowFacts()).toEqual([
      ['delegate', 'guardrail-refactorer', undefined, false],
    ]);
  });

  it('names the refactorer for changed findings even while it is seen working', async () => {
    await structuralGate(cloneOutput());
    saveLeases(
      directory(),
      withHeartbeat(loadLeases(directory()), SESSION_ID, Date.now()),
    );
    writeRepoFile('src/d.ts', `${CLONE_BODY.join('\n')}\n`);

    const result = await structuralGate({
      stdout: dupesReport(['src/a.ts', 'src/d.ts']),
    });

    expect(result.delegation?.fixerAgent).toBe('guardrail-refactorer');
    expect(result.delegation?.waitFor).toBeUndefined();
  });

  it('hands back past another claim seen working: only its own counts', async () => {
    await structuralGate(cloneOutput());
    const now = Date.now();
    saveLeases(directory(), [
      ...loadLeases(directory()),
      {
        owner: 'stop:another-session',
        manifestPath: '.guardrails/state/another-session.last.json',
        fixerAgent: 'guardrail-fixer',
        files: ['src/z.ts'],
        grantedAt: now,
        deferrals: 0,
        lastSeenAt: now,
      },
    ]);

    const result = await structuralGate(cloneOutput());

    expect(result.direct?.kind).toBe('structural');
    expect(structuralLoop()?.isHandedBack).toBe(true);
  });

  it('hands back once a wait was given with no sighting of the refactorer since (decision 30)', async () => {
    addSuppression();
    await structuralGate(cloneOutput());
    const seenAt = Date.now() - 60_000;
    const seen = withHeartbeat(loadLeases(directory()), SESSION_ID, seenAt);
    saveLeases(
      directory(),
      withWait(seen, `commit:${CLONE_MANIFEST_ID}`, seenAt + 1),
    );

    const result = await structuralGate(cloneOutput());

    expect(result.direct?.kind).toBe('structural');
    expect(structuralLoop()?.isHandedBack).toBe(true);
  });

  it('names a custom structural fixer', async () => {
    const result = await structuralGate(cloneOutput(), {
      config: { ...config, structuralFixer: 'house-refactorer' },
    });

    expect(result.delegation?.fixerAgent).toBe('house-refactorer');
    expect(loadLeases(directory()).map((lease) => lease.fixerAgent)).toEqual([
      'house-refactorer',
    ]);
  });
});

/**
The clone manifest, by its absolute path.
*/
function absoluteManifest(): string {
  return manifestFile(directory(), CLONE_MANIFEST_ID);
}

describe('a commit read from another checkout names its manifest absolutely (#349)', () => {
  const ABSOLUTE = { isPointerAbsolute: true } as const;

  beforeEach(() => {
    seedCloneRepo();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints a line-level block’s manifest and check line absolutely, and claims under that path', async () => {
    addSuppression();
    removeTheCopies();

    const result = await structuralGate({ stdout: dupesReport([]) }, ABSOLUTE);

    expect(result.delegation).toEqual({
      manifestPath: absoluteManifest(),
      fixerAgent: 'guardrail-fixer',
      waitFor: undefined,
      isLoopOpen: true,
      checkPath: absoluteManifest(),
      waiting: 0,
    });
    expect(loadLeases(directory()).map((lease) => lease.manifestPath)).toEqual([
      absoluteManifest(),
    ]);
  });

  it('prints a refactorer block’s manifest absolutely, and claims under that path', async () => {
    const result = await structuralGate(cloneOutput(), ABSOLUTE);

    expect(result.delegation?.manifestPath).toBe(absoluteManifest());
    expect(result.delegation?.checkPath).toBe(absoluteManifest());
    expect(loadLeases(directory()).map((lease) => lease.manifestPath)).toEqual([
      absoluteManifest(),
    ]);
  });

  it('prints a structural hand-back’s manifest absolutely', async () => {
    const result = await structuralGate(cloneOutput(), {
      ...ABSOLUTE,
      config,
    });

    expect(result.direct).toEqual({
      kind: 'structural',
      manifestPath: absoluteManifest(),
      count: 2,
      waiting: 0,
    });
  });

  it('prints a clone-reshaped block’s manifest absolutely', async () => {
    await structuralGate(cloneOutput(), ABSOLUTE);
    reshapeFirstCopy();

    const result = await structuralGate({ stdout: dupesReport([]) }, ABSOLUTE);

    expect(result.direct?.kind).toBe('reshaped');
    expect(result.direct?.manifestPath).toBe(absoluteManifest());
  });

  it('keeps the relative path when told the pointer is read from the checkout itself', async () => {
    addSuppression();
    removeTheCopies();

    const result = await structuralGate(
      { stdout: dupesReport([]) },
      { isPointerAbsolute: false },
    );

    expect(result.delegation?.manifestPath).toBe(cloneManifestPath());
    expect(result.delegation?.checkPath).toBe(cloneManifestPath());
  });
});

/**
The loop's record of what the refactorer added, as the gate left it.
*/
function loopRecord(
  id = CLONE_MANIFEST_ID,
): ReturnType<typeof loadLoopAdditions> {
  return loadLoopAdditions(directory(), id);
}

/**
What the refactorer did under the add-only grant: created
`src/total.ts`, and inserted a line into the tracked `src/c.ts`.
*/
function addUnderTheGrant(): void {
  writeRepoFile('src/total.ts', `${CLONE_BODY.join('\n')}\n`);
  writeRepoFile('src/c.ts', 'export const c = 1;\nexport const d = 2;\n');
  saveLoopAdditions(directory(), CLONE_MANIFEST_ID, {
    created: ['src/total.ts'],
    addedTo: ['src/c.ts'],
    isClosed: false,
  });
}

const FRESH_RECORD = {
  kind: 'record',
  record: { created: [], addedTo: [], isClosed: false },
};

const ADDED_NOTE =
  ' This fix loop created: src/total.ts; added lines to: src/c.ts.';

describe('the commit gate keeps the fix loop’s record of what it added (#287)', () => {
  beforeEach(() => {
    seedCloneRepo();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts a fresh record on the first structural block', async () => {
    await structuralGate(cloneOutput());

    expect(loopRecord()).toEqual(FRESH_RECORD);
  });

  it('starts no record from the git hook, which opens no loop', async () => {
    await structuralGate(cloneOutput(), { sessionId: undefined });

    expect(loopRecord('nosession-commit')).toEqual({ kind: 'absent' });
  });

  it('does not inherit a closed record from an earlier loop', async () => {
    saveLoopAdditions(directory(), CLONE_MANIFEST_ID, {
      created: ['src/old.ts'],
      addedTo: [],
      isClosed: true,
    });

    const result = await structuralGate(cloneOutput());

    expect(loopRecord()).toEqual(FRESH_RECORD);
    expect(result.loopAdditions).toBeUndefined();
  });

  it('leaves a closed record as it is when the block names another fixer', async () => {
    const closed = {
      created: ['src/total.ts'],
      addedTo: ['src/c.ts'],
      isClosed: true,
    };
    saveLoopAdditions(directory(), CLONE_MANIFEST_ID, closed);
    addSuppression();

    const result = await structuralGate({ stdout: dupesReport([]) });

    expect(result.delegation?.fixerAgent).toBe('guardrail-fixer');
    expect(loopRecord()).toEqual({ kind: 'record', record: closed });
    expect(result.loopAdditions).toBeUndefined();
  });

  it('leaves an unreadable record as it is, so the grant stays denied', async () => {
    mkdirSync(directory(), { recursive: true });
    const file = path.join(directory(), `${CLONE_MANIFEST_ID}.added.json`);
    writeFileSync(file, '{not json');

    await structuralGate(cloneOutput());

    expect(readFileSync(file, 'utf8')).toBe('{not json');
  });

  it('closes the record on a pass', async () => {
    await structuralGate(cloneOutput());
    addUnderTheGrant();
    removeTheCopies();

    const result = await structuralGate({ stdout: dupesReport([]) });

    expect(result.blocked).toBe(false);
    expect(loopRecord()).toEqual({
      kind: 'record',
      record: {
        created: ['src/total.ts'],
        addedTo: ['src/c.ts'],
        isClosed: true,
      },
    });
  });

  it('closes the record on a hand-back, and the block names what it added', async () => {
    await structuralGate(cloneOutput());
    addUnderTheGrant();

    const result = await structuralGate(cloneOutput());

    expect(result.direct?.kind).toBe('structural');
    expect(loopRecord()).toEqual({
      kind: 'record',
      record: {
        created: ['src/total.ts'],
        addedTo: ['src/c.ts'],
        isClosed: true,
      },
    });
    expect(result.loopAdditions).toBe(ADDED_NOTE);
  });

  it('names nothing on a later hand-back, once the record is closed', async () => {
    await structuralGate(cloneOutput());
    addUnderTheGrant();
    await structuralGate(cloneOutput());

    const result = await structuralGate(cloneOutput());

    expect(result.direct?.kind).toBe('structural');
    expect(result.loopAdditions).toBeUndefined();
  });

  it('keeps an open record across a re-block, and the claim holds the created file', async () => {
    await structuralGate(cloneOutput());
    addUnderTheGrant();
    writeRepoFile('src/d.ts', `${CLONE_BODY.join('\n')}\n`);

    const result = await structuralGate({
      stdout: dupesReport(['src/a.ts', 'src/d.ts']),
    });

    expect(result.delegation?.fixerAgent).toBe('guardrail-refactorer');
    expect(loopRecord()).toEqual({
      kind: 'record',
      record: {
        created: ['src/total.ts'],
        addedTo: ['src/c.ts'],
        isClosed: false,
      },
    });
    expect(result.loopAdditions).toBe(ADDED_NOTE);
    expect(loadLeases(directory()).map((lease) => lease.files)).toEqual([
      ['src/a.ts', 'src/d.ts', 'src/total.ts'],
    ]);
  });

  it('names only the files that still exist', async () => {
    await structuralGate(cloneOutput());
    addUnderTheGrant();
    rmSync(path.join(root, 'src', 'total.ts'));
    writeRepoFile('src/d.ts', `${CLONE_BODY.join('\n')}\n`);

    const result = await structuralGate({
      stdout: dupesReport(['src/a.ts', 'src/d.ts']),
    });

    expect(result.loopAdditions).toBe(
      ' This fix loop added lines to: src/c.ts.',
    );
  });

  it('refuses a commit without the files it added, as staged-differs, until they are staged', async () => {
    gitIn(root, ['add', '--', ...CLONE_FILES]);
    const staged = { changedScope: 'staged' } as const;
    await structuralGate(cloneOutput(), staged);
    addUnderTheGrant();

    const refused = await structuralGate(cloneOutput(), staged);

    expect(
      refused.violations
        .filter((violation) => violation.ruleId === 'guardrails/staged-differs')
        .map((violation) => violation.file)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['src/c.ts', 'src/total.ts']);
    expect(refused.violations[0]?.message).toContain('this fix loop');
    gitIn(root, ['add', '--', 'src/total.ts', 'src/c.ts']);

    const result = await structuralGate(cloneOutput(), staged);

    expect(ruleIds(result.violations)).not.toContain(
      'guardrails/staged-differs',
    );
  });

  it('does not ask a closed record’s files to be staged', async () => {
    gitIn(root, ['add', '--', ...CLONE_FILES]);
    const staged = { changedScope: 'staged' } as const;
    addUnderTheGrant();
    saveLoopAdditions(directory(), CLONE_MANIFEST_ID, {
      created: ['src/total.ts'],
      addedTo: ['src/c.ts'],
      isClosed: true,
    });

    const result = await structuralGate(cloneOutput(), staged);

    expect(ruleIds(result.violations)).not.toContain(
      'guardrails/staged-differs',
    );
  });
});

/**
The analyzers a run-log row says ran, in order.
*/
function ranTools(
  row: ReturnType<typeof parseRuns>[number] | undefined,
): string[] | undefined {
  return row?.kind === 'gate'
    ? row.analyzers?.ran.map(({ tool }) => tool)
    : undefined;
}

/**
Every clone-evidence path still writes the run-log row #284 gave each
gate, saying what it checked: the hand-off and the release return through
arms #284 never saw (#287).
*/
describe('the commit gate’s run-log row on the clone-evidence paths (#287)', () => {
  let lockDirectory: string;
  let lockPath: string;

  beforeEach(() => {
    seedCloneRepo();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // Outside the repository, so the log is not an untracked change.
    lockDirectory = mkdtempSync(path.join(tmpdir(), 'guardrails-clone-lock-'));
    lockPath = path.join(lockDirectory, 'gate.lock');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(lockDirectory, { recursive: true, force: true });
  });

  function rows(): ReturnType<typeof parseRuns> {
    return parseRuns(readFileSync(runLogPath(lockPath), 'utf8'));
  }

  /**
  Each row's clone counts, oldest first.
  */
  function cloneCounts(): unknown[] {
    return rows().map((row) => (row.kind === 'gate' ? row.clones : row));
  }

  it('leaves no gate pending once it has written its row (#317)', async () => {
    await cloneGate({ stdout: dupesReport(CLONE_FILES) }, { lockPath });

    logAbandonedGate({
      phase: 'running eslint',
      environment: {},
      warn: () => {
        // A warning would mean a row was attempted, which the count catches.
      },
    });

    expect(rows().map((row) => row.kind === 'gate' && row.outcome)).toEqual([
      'block',
    ]);
  });

  it('writes the hand-off to the main agent as a block that ran its analyzers', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output, { lockPath });
    reshapeFirstCopy();
    output.stdout = dupesReport([]);

    const result = await cloneGate(output, { lockPath });

    expect(result.direct?.count).toBe(2);
    expect(rows()).toHaveLength(2);
    const [, row] = rows();
    expect(row).toMatchObject({
      kind: 'gate',
      rung: 'commit',
      outcome: 'block',
      cached: false,
    });
    expect(row).toHaveProperty('diff');
    expect(ranTools(row)).toEqual(['dupes']);
  });

  it('counts the group judged and the two findings raised on the row that raises them (#296)', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output, { lockPath });
    reshapeFirstCopy();
    output.stdout = dupesReport([]);

    await cloneGate(output, { lockPath });

    expect(cloneCounts()).toEqual([
      undefined,
      { judged: 1, reshaped: 2, released: 0 },
    ]);
  });

  it('counts the group judged and the two findings released on the row that releases them (#296)', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output, { lockPath });
    reshapeFirstCopy();
    output.stdout = dupesReport([]);
    await cloneGate(output, { lockPath });

    await cloneGate(output, { lockPath });

    expect(cloneCounts().at(-1)).toEqual({
      judged: 1,
      reshaped: 0,
      released: 2,
    });
  });

  it('counts a group still reported as not judged (#296)', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output, { lockPath });

    await cloneGate(output, { lockPath });

    expect(cloneCounts()).toEqual([
      undefined,
      { judged: 0, reshaped: 0, released: 0 },
    ]);
  });

  it('leaves the counts off a run with a record but no duplication report (#296)', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output, { lockPath });
    reshapeFirstCopy();
    // Keeps the gate blocked, so the record it had is still there after.
    writeRepoFile(
      'src/c.ts',
      '// eslint-disable-next-line\nexport const c = 1;\n',
    );
    output.stdout = 'thread panicked';

    await cloneGate(output, { lockPath });

    expect(cloneRecord()).toHaveLength(1);
    expect(rows()).toHaveLength(2);
    expect(cloneCounts()).toEqual([undefined, undefined]);
  });

  it('writes the release as a pass that ran its analyzers', async () => {
    const output = { stdout: dupesReport(CLONE_FILES) };
    await cloneGate(output, { lockPath });
    reshapeFirstCopy();
    output.stdout = dupesReport([]);
    await cloneGate(output, { lockPath });

    const result = await cloneGate(output, { lockPath });

    expect(result.blocked).toBe(false);
    expect(rows().map((row) => row.kind === 'gate' && row.outcome)).toEqual([
      'block',
      'block',
      'pass',
    ]);
    const row = rows().at(-1);
    expect(row).toMatchObject({ rung: 'commit', cached: false });
    expect(row).toHaveProperty('diff');
    expect(ranTools(row)).toEqual(['dupes']);
  });
});
