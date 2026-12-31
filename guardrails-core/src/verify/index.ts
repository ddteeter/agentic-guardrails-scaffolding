/**
The verify orchestrator (§2.2). Determines the TypeScript files a turn
touched, dispatches the adapters, and aggregates their output into one
normalized `Violation[]`. Pure Node; every shell-out goes through the
injected `Exec`, and tool binaries are resolved through `resolveBin` so the
CLI can point at the repo-local `node_modules/.bin`.

Every analyzer declares a `scope` (see `ANALYZERS`); run-trigger and
check-extent are independent axes:

- **`changed-files`** — runs only when the turn touched >=1 TS file. **ESLint**
  is genuinely diff-scoped: it receives the file list and lints only those.
  **`tsc` is changed-files-_triggered_ but whole-project-_checked_**
  (`-p tsconfig`), because TypeScript checking is inherently cross-file — a
  change in one file can surface an error in another.
- **`whole-project`** — runs whenever the rung is active, regardless of which
  files changed. knip and dependency-cruiser are whole-graph, and a
  dependency-only change (e.g. a `package.json` bump) still needs their
  hygiene checks.

A consequence of the whole-project checks: `verify` assumes a clean baseline.
If the branch already has pre-existing `tsc` / knip / dependency-cruiser
errors, every turn will escalate on them until they're fixed (see README —
run `guardrails verify` clean before relying on the gate).

A guard that RAN and then FAILED must never look like a guard that passed
either: eslint/tsc/knip/dependency-cruiser use a non-zero exit to report
*findings* (which parse into violations), so the one signal that separates a
crash/misconfiguration from a clean run is "non-zero exit, yet nothing
parsed" — `withExitCodeCheck` applies that rule uniformly. `stryker` is
different: it reports through a JSON file rather than its exit code, and its
exit code answers a question guardrails did not ask (the consumer's own
`break` threshold). So the file, not the exit code, is what separates a
completed run from a crash. That report is read from stryker's own default,
gitignored, cross-run-persistent location (`reports/mutation/mutation.json`)
— there is no CLI flag to relocate it (`--jsonReporter.fileName` does not
exist; only `--dashboard.*` is a registered dotted option) and a
`--configFile` would break consumer-genericity. So `runStryker` deletes that
path before every run, which makes anything parseable there afterwards
necessarily this run's output, and treats an unparseable-or-absent report as
`analyzer-failed` rather than clean — see `runStryker` for the full
three-outcome table.
*/

import { LAUNCHER } from '../launcher.js';
import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rm as fsRm,
  stat as fsStat,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import type { CloneGroup } from '../clone-evidence.js';
import { CONFIG_FILE_NAME } from '../config.js';
import {
  type MutationLock,
  runUnderLock,
  type LockedRun,
} from '../mutation-lock.js';
import type { Exec, ExecResult } from '../exec.js';
import { gateHoldCapReader } from '../gate-run-log.js';
import { capClause } from '../hold-cap.js';
import { parseJsonText, readJsonFile } from '../json-file.js';
import {
  holdCappedViolations,
  mutationDeferredViolation,
  mutationLockTimeoutViolation,
  mutationOverBudgetViolation,
} from './lock-violations.js';
import {
  holderEnvironment,
  runSummaryPath,
  PROGRESS_REPORTER,
  progressPluginBeside,
} from '../lock-holder.js';
import type { PackAnalyzer, StackConfig, StackPack } from '../packs/pack.js';
import {
  implicitStack,
  implicitStacks,
  packOf,
  perPack,
  stackOf,
} from '../packs/stacks.js';
import { swiftPack } from '../packs/swift.js';
import { npmInstallHint, typescriptPack } from '../packs/typescript.js';
import { nodeSwiftSeams, swiftAnalyzers } from '../swift-pack/analyzers.js';
import { repoSourceReader } from '../repo-source.js';
import { sanctionIntegrity, toIntegrityViolations } from '../sanctions.js';
import {
  importCountDrift,
  toImportCountViolations,
} from '../swift-pack/import-counts.js';
import {
  STAGED_DIFFERS_RULE,
  UNCHECKED_TYPESCRIPT_RULE,
  type Severity,
  type Violation,
} from '../violation.js';
import { withPackages } from '../workspaces.js';
import {
  type AnalyzerDecision,
  type AnalyzerMode,
  RUNG_ORDER,
  type Rung,
  type SkipReason,
  analyzerMode,
  decideAnalyzer,
  declaredProviders,
  isBelowFloor,
} from './analyzer-policy.js';
import {
  type FailedRun,
  analyzerFailedViolation,
  withExitCodeCheck,
  withReportCheck,
} from './analyzer-failure.js';
import { parseDepcruiseJson } from './depcruise-adapter.js';
import { parseEslintJson } from './eslint-adapter.js';
import {
  FALLOW_DUPES_ARGS,
  parseFallowCloneGroups,
  parseFallowDupesJson,
  parseFallowHealthJson,
} from './fallow-adapter.js';
import {
  isConfigFile,
  isTestFile,
  isTypeScriptFile,
} from '../packs/typescript-files.js';
import {
  isInsideNestedWorktree,
  mergeChangedFiles,
  nestedWorktreePaths,
  parseFileList,
  resolveDiffBase,
} from './git.js';
import { parseKnipJson } from './knip-adapter.js';
import { parseNpmLsJson } from './npm-peers-adapter.js';
import { isRecord } from './report-shape.js';
import type { CacheInvalidation } from './incremental-cache.js';
import {
  DEFAULT_MUTATION_SCOPE,
  type LineRange,
  type MutationScopeSettings,
  mutateEntries,
  planRunRanges,
} from './mutate-ranges.js';
import {
  STRYKER_INCREMENTAL_PATH,
  prepareIncrementalCache,
  staleCacheNotice,
  readOrEmpty,
  writeFingerprintSidecar,
  type CacheOutcome,
} from './prepare-cache.js';
import {
  type CacheReuse,
  type RetestCap,
  type RetestPlan,
  type Rescored,
  cacheReuse,
  dropMutants,
  markUnexamined,
  mutantKeys,
  planRetest,
  rescore,
  retestCap,
  settledTimeouts,
  timeoutKeys,
  withoutUnsettledTimeouts,
} from './timeout-retest.js';
import { createImportersOf, type TracingLimits } from './importing-tests.js';
import { setGatePhase } from '../gate-phase.js';

/**
The tracing a run with no `mutationCacheTracing` gets: the config's own
defaults (`mutationCache.maxTracedModules` and `runtimeModules`).
*/
export const DEFAULT_TRACING: TracingLimits = {
  maxModules: 5000,
  runtimeModules: [],
};
import {
  fetchSeedOutcome,
  nodeSeedSeams,
  type SeedSettings,
} from './seed-cache.js';
import {
  type AnalyzerRun,
  type AnalyzerSkip,
  type AnalyzersPart,
  concurrencyOf,
} from '../run-log.js';
import {
  type BudgetRecord,
  type MutationRunRecord,
  type RetestCounts,
  type RetestMeasurement,
  mutationRunRecord,
  retestMeasurement,
} from './mutation-run.js';
import {
  gitManifestLister,
  nodeDependencySeams,
  verdictDependencyPins,
} from './verdict-dependencies.js';
import {
  isStrykerReportJson,
  parseStrykerJson,
  reportedFiles,
  unrunSurvivedMutants,
} from './stryker-adapter.js';
import { parseTscOutput } from './tsc-adapter.js';

export interface VerifyOptions {
  repoRoot: string;
  baseBranch: string;
  exec: Exec;
  tsconfig?: string;
  resolveBin?: (tool: string) => string;
  /** Cadence rung. Heavy whole-graph analyzers (knip, dependency-cruiser) run
  only at commit/ci; the per-turn stop gate stays fast. Defaults to 'stop'. */
  profile?: Rung;
  /**
  Which change set the diff-scoped analyzers see.
  
  `'branch'` (the default) is everything since the merge-base — the right
  question for a push or a CI run, which judge the branch as a whole.
  
  `'staged'` is only what is about to be committed. A pre-commit hook wants
  this: under branch scope, stryker re-mutates every production file the
  branch has touched on EVERY commit, so the cost of committing grows the
  longer a branch runs. Each file is still mutation-gated in the commit that
  changes it, and the push and CI rungs re-check the whole branch, so
  nothing escapes — see the design doc's "Cadence rungs" section.
  */
  changedScope?: 'branch' | 'staged';
  /**
  Repo-relative files to judge as they stand on disk, whatever the index
  holds (`fixer-check`, #287). Present, even empty, they join the rung's
  change set and the commit rung's staged guard does not run: a fixer's
  edits are unstaged, so a staged file it fixed always differs on disk, and
  the question it asks is about the working tree, not the next commit.
  Absent, the change set and the guard are as before.
  */
  workingTreeFiles?: readonly string[] | undefined;
  /**
  Repo-relative files the session's open fix loop created or added lines
  to under the add-only grant (#287). At the commit rung each must be in
  the index as it is on disk, or the commit refuses as
  `guardrails/staged-differs`: a commit that holds the call into a new
  module and not the module would otherwise pass and land.
  */
  loopFiles?: readonly string[] | undefined;
  /**
  Repo-relative text reader for the sanction-integrity check (#103): the
  policy file and the sources its keys name. Defaults to `repoSourceReader`;
  injected in tests.
  */
  readSource?: (file: string) => string | undefined;
  /** File reader seam (stryker writes its JSON report to disk, not stdout).
  Defaults to node:fs/promises readFile; injected in tests. */
  readFile?: (filePath: string) => Promise<string>;
  /**
  The machine-wide mutation lock stryker runs under (see `mutation-lock.ts`).
  Absent means no lock: stryker runs bare, which is what every caller got
  before the lock moved out of the shell hook and what tests that are not
  about the lock still get.
  */
  mutationLock?: MutationLock | undefined;
  /**
  When stryker must have stopped by, epoch milliseconds (#317): the hook
  gate's mutation budget. Each stryker launch gets what is left of it, a
  run it stops or never starts defers its files with `OVER_BUDGET_MARKER`.
  Absent on every rung with no deadline.
  */
  mutationBudgetEnd?: number | undefined;
  /**
  Where the lock's own lines go (waiting, unserialized). Defaults to stderr.
  */
  progress?: (line: string) => void;
  /**
  The built stryker progress plugin to load while holding the mutation lock.
  Defaults to the one beside this module, when there is one.
  */
  strykerProgressPlugin?: string | undefined;
  /** File removal seam: `runStryker` deletes stryker's report path before
  every run, so a stale report from a prior run can never be mistaken for
  this one's, and its incremental cache whenever that cache may not be
  reused. Defaults to node:fs/promises `rm` with `{ force: true }`
  (a missing file is not an error); injected in tests. */
  removeFile?: (filePath: string) => Promise<void>;
  /** File mtime seam, in epoch milliseconds. `runStryker` compares the test
  files stryker's incremental cache names against the cache itself, so a
  kill measured against an older version of its test is re-tested (#67,
  #156). Defaults to node:fs/promises `stat`; injected in tests. */
  fileModifiedTime?: (filePath: string) => Promise<number>;
  /** File write seam: `runStryker` writes back the incremental cache it
  rewrote, and the fingerprint sidecar beside it (#156). Defaults to
  node:fs/promises `writeFile`, creating the directory; injected in tests. */
  writeFile?: (filePath: string, contents: string) => Promise<void>;
  /**
  How a changed test invalidates cached mutation verdicts
  (`RepoConfig.mutationCache.invalidation`). Defaults to `targeted`.
  */
  mutationCacheInvalidation?: CacheInvalidation | undefined;
  /**
  Extra packages the mutation-cache fingerprint counts
  (`RepoConfig.mutationCache.verdictDependencies`, #177).
  */
  mutationVerdictDependencies?: readonly string[] | undefined;
  /**
  How the mutation cache traces the tests a changed test-support file
  reaches: the module cap (`RepoConfig.mutationCache.maxTracedModules`,
  #197) and the modules the runtime provides
  (`RepoConfig.mutationCache.runtimeModules`, #265). Defaults to 5000
  modules and none.
  */
  mutationCacheTracing?: TracingLimits | undefined;
  /**
  How many timed-out mutants a stryker run re-tests alone before counting
  them killed (`RepoConfig.mutationTimeouts.retestLimit`, #202); `0`
  re-tests none. Defaults to 10. A cold push or ci run is not limited
  (#379): see `retestCap` in `timeout-retest.ts`.
  */
  mutationTimeoutRetestLimit?: number | undefined;
  /**
  `--retest-all` (#254): re-test every timed-out mutant this run, past
  `mutationTimeoutRetestLimit` and including the ones the cache held.
  */
  mutationTimeoutRetestAll?: boolean | undefined;
  /**
  How far `--mutate` narrows to the changed lines
  (`RepoConfig.mutationScope`, #155). Defaults to `DEFAULT_MUTATION_SCOPE`.
  */
  mutationScope?: MutationScopeSettings | undefined;
  /**
  The command that seeds a missing mutation cache, and its timeout
  (`RepoConfig.mutationCache.seedFrom`, #157). Absent seeds nothing.
  */
  mutationCacheSeed?: SeedSettings | undefined;
  /**
  Per-analyzer opt-in (`RepoConfig.analyzers`). Absent → every analyzer is
  `auto`. See `analyzer-policy.ts` for the truth table.
  */
  analyzers?: Readonly<Record<string, AnalyzerMode>>;
  /**
  Per-analyzer cadence overrides (`RepoConfig.analyzerRungs`), replacing the
  table's `minRung` for the analyzers named.
  
  Reported from an adoption (#61): stryker's cost is dominated by a fixed
  per-invocation overhead — a full dry run before any mutant is tested — so a
  repo that commits often pays it at every checkpoint, and a one-file change
  still cost ~5 minutes. Moving it to `push` charges once per push over the
  union of the changed files instead.
  
  A config choice rather than a moved default, because the trade is genuinely
  per-repo: at `commit` you learn sooner on a smaller diff, at `push` you
  learn later but pay once. Nothing changes for a repo that sets nothing.
  
  The override REPLACES the table's floor rather than only raising it — a
  repo with a fast suite may want mutation feedback per turn, and refusing
  that would be this table imposing its own economics on everyone.
  */
  analyzerRungs?: Readonly<Record<string, Rung>> | undefined;
  /**
  Per-analyzer ceilings (`RepoConfig.analyzerCeilings`, #182): the highest
  rung each analyzer named runs at.
  
  Reported from an adoption whose CI has a whole-scope mutation job of its
  own (dialed.run#878, #2043): the ci rung's stryker re-tested a subset of
  that job's mutants on one runner, cold, and on a large pull request ran
  into GitHub's 6-hour job limit. Capping it at `push` keeps the local push
  gate and drops only the copy.
  
  A capped analyzer skipped on a pass is skipped with `ceiling` and listed
  in `VerifyResult.cappedAnalyzers`, so the CLI can name it. A ceiling below
  the analyzer's floor caps nothing and is reported as
  `guardrails/analyzer-ceiling-below-floor`.
  */
  analyzerCeilings?: Readonly<Record<string, Rung>> | undefined;
  /**
  Package names the repo's own `package.json` declares. A provider named
  there whose binary does not resolve is a broken install, not an opt-out.
  Injected in tests; defaults to reading `<repoRoot>/package.json`.
  */
  declaredProviders?: ReadonlySet<string>;
  /**
  Told what the stryker run amounted to, once it has run or been put off.
  */
  onMutationRun?: ((record: MutationRunRecord) => void) | undefined;
  /**
  Handed every clone group of the whole-tree dupes report, before diff
  scoping, once per run that produced a report. Not called when `dupes`
  did not run or printed no report: "no report" is not "every group gone".
  */
  onCloneReport?: ((groups: CloneGroup[]) => void) | undefined;
  /**
  The repository's stacks (`RepoConfig.stacks`). Absent means the
  repository configured none: one TypeScript stack at the root, which is
  the behaviour from before stacks existed. Present, even holding that same
  single stack, also stamps each violation with the stack it came from.
  */
  stacks?: readonly StackConfig[] | undefined;
  /**
  What config parsing could not read in `stacks`, one line each
  (`RepoConfig.stacks.warnings`). Each is reported as an error: see
  `malformedStackViolation`.
  */
  stackProblems?: readonly string[] | undefined;
  /**
  The packs this run knows. Defaults to `stackPacks()`; injected in tests
  so a second stack can be exercised without its tools.
  */
  packs?: readonly StackPack<Analyzer>[] | undefined;
  /**
  `--stack=<id>`: run only the stacks of this pack, so a Linux job and a
  macOS job each run their own tools and neither reports the other's
  missing. The sanction-integrity check runs either way.
  */
  stack?: string | undefined;
  /**
  The clock each analyzer's run is timed on, in milliseconds (#284).
  Defaults to `performance.now`; injected in tests.
  */
  now?: (() => number) | undefined;
}

export interface VerifyResult {
  violations: Violation[];
  /**
  Analyzers that were enabled but could not report — `auto` with no declared
  provider, so they ran nothing and said nothing. Returned rather than
  recomputed by callers because `runVerify` already resolved the declared set
  to decide what to run, and two readings of the same manifest is exactly how
  a warning drifts out of step with the run it describes.
  
  A caller that ignores this is claiming its own result is complete. That was
  the defect: `verify` printed `clean (0 violations)` after running two of
  five analyzers, and only `init` ever said so.
  */
  skippedAnalyzers: readonly (readonly [string, string])[];
  /**
  The analyzers this pass skipped because the repository capped them below
  its rung (`until`, #182), by tool name. Said apart from the skips that
  are a problem: a cap is a decision, and a capped analyzer must still
  never read as one that ran.
  */
  cappedAnalyzers: readonly string[];
  /**
  What the stryker run amounted to, for the run log (#176): absent when
  nothing was in mutation scope.
  */
  mutationRun?: MutationRunRecord;
  /**
  The analyzers that ran, in run order, each with how long it took, and the
  ones skipped, each with why, across every stack (#284).
  */
  analyzers: AnalyzersPart;
}

/** `true` when a git invocation did not answer: it exited non-zero, or it was
killed before it could.

The kill half is load-bearing rather than tidy. A killed `git diff
--name-only` reports exit 0 with empty stdout, which reads as "no files
changed" — so every diff-scoped analyzer is skipped for want of a file list
and the whole run comes back clean without having checked anything.

No spawn-failure guard is needed here any more: `resolveDiffBase` runs
two git calls before either of these and returns early on `spawnFailed`, so
by the time this is reached git has already been proven to start. Keeping a
`spawnFailed !== true` half would be unreachable code that no test can
exercise — and mutation testing says so. A tool that could not be STARTED is
still reported only as `analyzer-missing`, never also as `analyzer-failed`. */
function didGitCallFail(result: ExecResult): boolean {
  return result.signal !== undefined || result.code !== 0;
}

/**
The change set of a run git could not answer for: no files, and what is
said about why. Nothing is said when git could not be started at all,
because `runVerify` reports that itself.
*/
function noFiles(violations: Violation[] = []): {
  files: string[];
  violations: Violation[];
} {
  return { files: [], violations };
}

/**
The statuses of a file a change leaves in the tree: added, copied, modified
and renamed. Without the last, git's rename detection (on by default) gives
a file moved and edited in one change the status `R`, and a list that asks
only for `ACM` leaves it out: no analyzer was ever handed the file.
*/
const CHANGED_STATUSES = '--diff-filter=ACMR';

/**
Every file the rung's change set holds, whatever its language. Each stack
takes its own share in `runVerify`: the files it owns that its pack calls
source or config.
*/
async function changedFiles(
  options: VerifyOptions,
): Promise<{ files: string[]; violations: Violation[] }> {
  const { exec, repoRoot, baseBranch } = options;
  // Staged scope answers a different question -- "what is in this commit?" --
  // and answers it without a base ref at all. That is not just a shortcut: it
  // is why the pre-commit rung works unchanged on an unborn repository, where
  // there is no merge-base to resolve.
  if (options.changedScope === 'staged') {
    const staged = await exec(
      'git',
      ['diff', '--cached', '--name-only', CHANGED_STATUSES],
      { cwd: repoRoot },
    );
    if (staged.spawnFailed === true) {
      return noFiles();
    }
    if (didGitCallFail(staged)) {
      return noFiles([analyzerFailedViolation('git', staged)]);
    }
    return { files: parseFileList(staged.stdout), violations: [] };
  }
  const base = await resolveDiffBase(exec, repoRoot, baseBranch);
  if (base.spawnFailed === true) {
    // A spawn failure is git being absent entirely; runVerify reports that
    // separately via its own tracker, so stay silent here rather than blaming
    // the base branch for it.
    return noFiles();
  }

  let tracked: ExecResult;
  if (base.ref === undefined) {
    const head = await exec(
      'git',
      ['rev-parse', '--verify', '--quiet', 'HEAD'],
      { cwd: repoRoot },
    );
    if (head.spawnFailed === true) {
      return noFiles();
    }
    // A killed `rev-parse` reports exit 0 (see `ExecResult.signal`), which
    // would otherwise be read as "HEAD exists" and blamed on the consumer's
    // `baseBranch` — the wrong-blame failure again. git did not answer.
    if (head.signal !== undefined) {
      return noFiles([analyzerFailedViolation('git', head)]);
    }
    if (head.code === 0) {
      return noFiles([unresolvableBaseViolation(baseBranch)]);
    }
    // An unborn repository has no base or HEAD yet. Its truthful changed set
    // is the whole index plus every untracked file; treating the absent base as
    // a configuration error would make the first guarded commit impossible.
    tracked = await exec('git', ['ls-files'], { cwd: repoRoot });
  } else {
    tracked = await exec(
      'git',
      ['diff', '--name-only', CHANGED_STATUSES, base.ref],
      { cwd: repoRoot },
    );
  }
  const untracked = await exec(
    'git',
    ['ls-files', '--others', '--exclude-standard'],
    { cwd: repoRoot },
  );
  // Neither invocation's exit code carries a "findings" case (unlike the
  // analyzers above) — a non-zero git exit is always a failure.
  const failedGitCall = [tracked, untracked].find((result) =>
    didGitCallFail(result),
  );
  if (failedGitCall !== undefined) {
    return noFiles([analyzerFailedViolation('git', failedGitCall)]);
  }
  return {
    files: mergeChangedFiles(tracked.stdout, untracked.stdout),
    violations: [],
  };
}

/**
The shape three analyzers share exactly: spawn a tool that prints a JSON
report to stdout, and hand that report to an adapter under the
`withExitCodeCheck` rule.

Extracted after the `dupes` analyzer reported `runKnip`/`runEslint` and
`runDepcruise`/`runDupes` as clone pairs on its first run against this
repository — the duplication was real, and had been invisible to review
because each copy sits under its own long docstring. Only the three that
match WITHOUT a flag use it: `runTsc`, `runStryker`, `runNpmPeers` and `runDupes`
each differ in a way (no exit-code check, a report read off disk, a parse
signature that takes the changed files) that a parameter would paper over
rather than express, and an abstraction stretched to cover them would be
worse than the repetition it removed.

`tool` and `bin` are separate because they genuinely differ:
dependency-cruiser's binary is `depcruise`, and the violation must be
attributed to the analyzer name a consumer configures.
*/
async function runJsonAnalyzer(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
  spec: {
    tool: string;
    bin: string;
    args: string[];
    parse: (stdout: string, repoRoot: string) => Violation[];
  },
): Promise<Violation[]> {
  const { exec, repoRoot } = options;
  const result = await exec(resolveBin(spec.bin), spec.args, { cwd: repoRoot });
  return withExitCodeCheck(
    spec.tool,
    result,
    spec.parse(result.stdout, repoRoot),
  );
}

/** knip is whole-graph (not diff-scoped) and seconds-scale, so it runs only at
the commit/ci rungs — never on the per-turn stop gate — but independent of
whether any `.ts` file changed (a dependency-only change, e.g. a
`package.json` bump, still needs the dependency-hygiene checks). It
assumes a knip-clean baseline, like tsc (see this file's header). */
async function runKnip(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
): Promise<Violation[]> {
  return runJsonAnalyzer(options, resolveBin, {
    tool: 'knip',
    bin: 'knip',
    args: ['--reporter', 'json'],
    parse: parseKnipJson,
  });
}

/**
npm's own peer-range verdict on the installed graph. Whole-graph and cheap,
so it sits at the commit rung beside knip.

Deliberately NOT wrapped in `withExitCodeCheck`: `npm ls` exits 0 on a graph
it has just reported problems for (measured), so the parsed output is the
only signal -- an exit-code check would read a broken graph as clean.

A spawn failure yields no violations rather than an error. This is a
diagnostic for an incoherent install, and an environment without npm on PATH
(or a repo on pnpm/yarn) is not a broken repo. A consumer who wants it
enforced sets `"npm-peers": "required"`.
*/
async function runNpmPeers(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
): Promise<Violation[]> {
  const result = await options.exec(
    resolveBin('npm'),
    // `--long` for the per-node `path`, which is what lets the adapter drop a
    // linked dependency's foreign tree -- see its `isInsideRepo`.
    ['ls', '--json', '--all', '--long'],
    { cwd: options.repoRoot },
  );
  if (result.spawnFailed === true) {
    return [];
  }
  // A killed npm reported nothing, which is not a clean graph.
  return result.signal === undefined
    ? parseNpmLsJson(result.stdout, options.repoRoot)
    : [analyzerFailedViolation('npm-peers', result)];
}

/** dependency-cruiser is whole-graph (not diff-scoped); like knip it runs at
the commit/ci rungs only, independent of whether any `.ts` file changed. It
assumes a dependency-cruiser-clean baseline, like tsc/knip. */
async function runDepcruise(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
): Promise<Violation[]> {
  // Config-agnostic and layout-generic, exactly as runKnip: no `--config` (DC
  // auto-detects the consumer repo's own `.dependency-cruiser.{cjs,js,json}` /
  // `package.json#dependency-cruiser`) and no hardcoded target (cruise `.` from
  // repoRoot; the consumer's config `forbidden[].from/to` matchers + `exclude`/
  // `doNotFollow` do the scoping). A repo-specific target here would silently
  // break — a consumer repo has no `guardrails-core/src` directory.
  //
  // `depcruise` is the binary; `dependency-cruiser` is the analyzer name a
  // consumer configures and the one violations are attributed to.
  return runJsonAnalyzer(options, resolveBin, {
    tool: 'dependency-cruiser',
    bin: 'depcruise',
    args: ['--output-type', 'json', '.'],
    parse: parseDepcruiseJson,
  });
}

/** The one spawn shape both fallow analyzers share: the `fallow` binary, run
from the repository root with no `--config` or path, so the adopter's own
fallow config decides everything else. Extracted when `dupes` reported
`runDupes`/`runComplexity` as a clone pair on the first run. */
async function execFallow(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
  args: string[],
): Promise<ExecResult> {
  return options.exec(resolveBin('fallow'), args, { cwd: options.repoRoot });
}

/**
Cross-file clone detection (issue #40). `eslint-plugin-sonarjs` ships
`sonarjs/no-identical-functions`, which reads as copy-paste coverage and is
not — ESLint is per-file, so two identical functions in two files are
invisible to it. This is the analyzer that sees them.

Changed-files-TRIGGERED but whole-tree-DISCOVERED, like `tsc`: a clone
detector needs the whole tree to find a pair. The diff scoping happens in
the adapter, which keeps only groups touching `files` — see
`fallow-adapter.ts` for why that is not fallow's own `--changed-since`.

Config-agnostic and layout-generic, exactly as `runKnip` and `runDepcruise`:
no `--config` (fallow auto-detects the consumer's own `.fallowrc.*` /
`fallow.toml`), no `--mode`/`--min-tokens` (those live in that file, which is
the file the adopter is told to tune), and no path argument (fallow cruises
from `cwd`).

Deliberately NOT wrapped in `withExitCodeCheck`: `fallow dupes` exits 0 on a
tree it has just reported clones for — it only fails the run under
`--fail-on-issues`, which we do not pass — so its exit code carries no
findings signal and an exit-code check would read every clean run as a crash.
Same reasoning as `runNpmPeers`. `withReportCheck` is what catches a kill, or
a crash that left no report: read as clean, one such run was remembered as a
pass (#452). A spawn failure is still caught, by the orchestrator's
`trackSpawnFailures` / `analyzer-missing` machinery.
*/
async function runDupes(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
  files: string[],
): Promise<Violation[]> {
  const result = await execFallow(options, resolveBin, [...FALLOW_DUPES_ARGS]);
  const groups = parseFallowCloneGroups(result.stdout);
  if (groups !== undefined) options.onCloneReport?.(groups);
  return withReportCheck('dupes', result, {
    violations: parseFallowDupesJson(result.stdout, files),
    isReport: groups !== undefined,
  });
}

/**
Function-level complexity against the adopter's own fallow thresholds, at
the commit rung (#122: a commit took `runCommitGate` over cognitive 15, every
commit gate passed because `sonarjs/cognitive-complexity` counts
differently, and only the pre-push `fallow health` caught it).

Changed-files-TRIGGERED, whole-tree-run, adapter-SCOPED — the same shape as
`runDupes`, for the same reasons (see `fallow-adapter.ts`). It runs in well
under a second over this repository.

Config-agnostic and layout-generic: no thresholds, no `--config`, no paths.
fallow reads `health.maxCyclomatic`/`maxCognitive` and `health.ignore` from
the adopter's own config, so this rung and their pre-push gate agree by
construction.

`fallow health` exits 1 whenever it has ANY finding, including the CRAP-only
and out-of-diff ones the adapter drops, so this goes through
`withReportCheck` rather than `withExitCodeCheck`: the failure signal is a
kill, or a non-zero exit with no parseable report.
*/
async function runComplexity(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
  files: string[],
): Promise<Violation[]> {
  const result = await execFallow(options, resolveBin, [
    'health',
    '--complexity',
    '--format',
    'json',
    '--quiet',
  ]);
  return withReportCheck(
    'complexity',
    result,
    parseFallowHealthJson(result.stdout, files),
  );
}

async function runEslint(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
  files: string[],
): Promise<Violation[]> {
  return runJsonAnalyzer(options, resolveBin, {
    tool: 'eslint',
    bin: 'eslint',
    args: ['--format', 'json', '--no-warn-ignored', ...files],
    parse: parseEslintJson,
  });
}

/** `tsc` is changed-files-TRIGGERED but whole-project-CHECKED: it takes no file
list (`-p tsconfig`), so a change in one file can surface an error in
another. It assumes a clean type-check baseline (see this file's header). */
async function runTsc(
  options: VerifyOptions,
  resolveBin: (tool: string) => string,
  files: string[],
): Promise<Violation[]> {
  const { exec, repoRoot } = options;
  const tsconfig = options.tsconfig ?? 'tsconfig.json';
  const tscBin = resolveBin('tsc');
  const tsc = await exec(
    tscBin,
    ['--noEmit', '--pretty', 'false', '-p', tsconfig],
    { cwd: repoRoot },
  );
  const violations = withExitCodeCheck(
    'tsc',
    tsc,
    parseTscOutput(tsc.stdout, repoRoot),
  );
  if (
    tsc.spawnFailed === true ||
    // A nonzero, non-spawn exit has already produced either a parsed
    // diagnostic or guardrails/analyzer-failed, so the violations-length
    // operand below returns the same array if this one is forced false.
    // Stryker disable next-line ConditionalExpression,BlockStatement
    tsc.code !== 0 ||
    violations.length > 0
  ) {
    return violations;
  }

  // `tsc -p` exits 0 while checking zero files for a solution-style root
  // config (`files: []`, `references: [...]`) such as Vite's react-ts starter.
  // Ask TypeScript for the resolved shape only after an apparently-clean run;
  // referenced projects require build mode so "clean" means they were checked.
  const shown = await exec(tscBin, ['--showConfig', '-p', tsconfig], {
    cwd: repoRoot,
  });
  // A kill is included here: it reports exit 0 with no stdout, which would
  // otherwise fall through to the shape guard below and be reported as
  // "TypeScript produced an unreadable resolved configuration" — true, but
  // about the wrong thing.
  if (
    shown.spawnFailed === true ||
    shown.signal !== undefined ||
    shown.code !== 0
  ) {
    return [analyzerFailedViolation('tsc --showConfig', shown)];
  }
  const project = resolvedProject(shown.stdout);
  if (project === undefined) {
    return [
      analyzerFailedViolation('tsc --showConfig', {
        code: 0,
        stderr: 'TypeScript produced an unreadable resolved configuration.',
        stdout: '',
      }),
    ];
  }
  if (!project.references) {
    const directory = path.dirname(path.resolve(repoRoot, tsconfig));
    const roots = new Set(
      project.files?.map((file) => path.resolve(directory, file)),
    );
    if (
      project.files === undefined ||
      files.every((file) => roots.has(path.resolve(repoRoot, file)))
    )
      return violations;
    // An omitted root can still be checked via an import. Ask the compiler
    // for its full program before flagging a file (#312).
    const listed = await exec(tscBin, ['--listFilesOnly', '-p', tsconfig], {
      cwd: repoRoot,
    });
    if (listed.code !== 0 || listed.signal !== undefined || listed.spawnFailed)
      return [analyzerFailedViolation('tsc --listFilesOnly', listed)];
    const program = new Set(
      listed.stdout.split(/\r?\n/).map((file) => path.resolve(repoRoot, file)),
    );
    return files
      .filter((file) => !program.has(path.resolve(repoRoot, file)))
      .map((file) => ({
        file,
        severity: 'error',
        tool: 'tsc',
        fixable: false,
        ruleId: UNCHECKED_TYPESCRIPT_RULE,
        message: `${tsconfig} does not type-check ${file}. Include it in that project or reference the project that owns it.`,
      }));
  }

  const built = await exec(
    tscBin,
    ['--build', '--noEmit', '--pretty', 'false', tsconfig],
    { cwd: repoRoot },
  );
  return withExitCodeCheck(
    'tsc --build',
    built,
    parseTscOutput(built.stdout, repoRoot),
  );
}

/** Whether TypeScript's resolved project has references. `undefined` means the
supposedly machine-readable `--showConfig` output could not be validated. */
function resolvedProject(
  stdout: string,
): { references: boolean; files: string[] | undefined } | undefined {
  let parsed: unknown;
  // prettier-ignore
  try {
    parsed = JSON.parse(stdout);
  }
  // Emptying this catch leaves parsed undefined, which the shape guard below
  // rejects with the same undefined result.
  // Stryker disable next-line BlockStatement
  catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const references = Reflect.get(parsed, 'references');
  const files: unknown = Reflect.get(parsed, 'files');
  if (
    files !== undefined &&
    (!Array.isArray(files) || files.some((file) => typeof file !== 'string'))
  )
    return undefined;
  return {
    references: Array.isArray(references) && references.length > 0,
    files,
  };
}

/** Stryker's own default JSON-reporter path. There is no supported way to
relocate it per run: `--jsonReporter.fileName` is a config-file-only key,
never registered as a CLI flag (only `--dashboard.*` is), and a
`--configFile` would hardcode a guardrails-owned config into the
consumer's stryker invocation, breaking consumer-genericity. So this path
is fixed, gitignored, and persists across runs — which is exactly why
`runStryker` deletes it before every run rather than trying to avoid it. */
const STRYKER_REPORT_PATH = path.join('reports', 'mutation', 'mutation.json');

/**
Stryker's instrumenter banner, e.g.
`Instrumented 1 source file(s) with 0 mutant(s)`.

This is a hardcoded upstream string, so it is covered by the drift guard
(`test/drift/registry.test.ts`) against a live stryker run — the same
treatment the hardcoded knip issue types and eslint rule ids get. If a future
stryker reworks the banner the guard fails loudly, rather than this quietly
reverting to "every zero-mutant change set is a blocked commit".
*/
const STRYKER_INSTRUMENTED_BANNER =
  /Instrumented \d+ source file\(s\) with (\d+) mutant\(s\)/;

/**
How many mutants stryker's instrumenter reported, or `undefined` when its
output carries no banner this can read.

The count is returned rather than folded straight into a boolean so the
pattern's two `\d+` groups are separately observable. Collapsed to
"is it zero", every multi-digit reading maps to the same `false` a failed
match does, which makes a single-digit-only pattern an equivalent mutant —
the regex could quietly stop reading two-digit counts and no test could tell.
*/
export function instrumentedMutantCount(output: string): number | undefined {
  const captured = STRYKER_INSTRUMENTED_BANNER.exec(output)?.[1];
  return captured === undefined ? undefined : Number(captured);
}

/** Did stryker explicitly report instrumenting zero mutants? Absence of the
banner is NOT a zero reading — an unrecognised output must fail closed. */
export function isZeroMutantRun(output: string): boolean {
  return instrumentedMutantCount(output) === 0;
}

/**
Stryker completed and wrote a report, but the verdicts in it are not
evidence: every one of these mutants was covered by tests that never
executed.

Reported once for the RUN rather than once per mutant, because the finding is
about the runner and not about any mutant — N copies of "your runner is
broken" is the context flood the terse-pointer design exists to prevent. And
reported at all, rather than dropped, because a silent empty result would be
a fail-open on the analyzer this pack most depends on.
*/
function strykerUnrunMutantsViolation(count: number): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: 'package.json',
    message:
      `stryker reported ${count} mutant(s) as "survived" whose covering tests ` +
      `never ran (testsCompleted: 0), so those verdicts are not evidence of ` +
      `anything — treating the mutation check as failed, not clean. This is ` +
      `the signature of a broken test-runner integration, not of weak tests: ` +
      `@stryker-mutator/vitest-runner before 10.1.1 does it on vitest 5 ` +
      `(stryker-js#6210). ` +
      `Check that your testRunner and its plugin support the installed major ` +
      `of your test framework.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
Stryker's own words for "your suite is red", and the line that introduces
the test names.

Both are stable strings rather than copy this repo invents, and the fallback
if either changes is the generic `analyzer-failed` message -- i.e. today's
behaviour -- so an upgrade that reworded them degrades rather than breaks.
That is the same trade `isZeroMutantRun`'s banner pattern makes.
*/
const STRYKER_DRY_RUN_FAILED =
  'There were failed tests in the initial test run';
const STRYKER_DRY_RUN_TESTS =
  'One or more tests failed in the initial test run';

/** How many failing test names a dry-run report quotes before it stops. A red
suite can be red in hundreds of places, and the manifest is not the place
to list them -- the first few name the module to start in, which is the
thing the generic message failed to provide. */
const DRY_RUN_TEST_NAMES = 5;

export function isStrykerDryRunFailure(output: string): boolean {
  return output.includes(STRYKER_DRY_RUN_FAILED);
}

/**
The failing test NAMES from a dry-run failure, in the order stryker listed
them.

Stryker prints the names one tab in and each failure message two tabs in,
under the `DryRunExecutor` line, until the next top-level log line. Reading
by indentation rather than by matching the message text is what keeps this
from having to know anything about the test framework underneath.
*/
function indentWidth(line: string): number {
  return line.length - line.trimStart().length;
}

export function strykerFailingTests(output: string): string[] {
  const lines = output.split('\n');
  const start = lines.findIndex((line) => line.includes(STRYKER_DRY_RUN_TESTS));
  if (start === -1) {
    return [];
  }
  // Every indented line after the marker, up to stryker's next top-level log
  // entry. Read by INDENTATION rather than by matching the failure text, which
  // is what keeps this from having to know anything about the test framework
  // underneath: stryker prints each test name one level in and each failure
  // message one level further.
  const following = lines.slice(start + 1);
  const block: string[] = [];
  for (const line of following) {
    // A BLANK line is not the end of the block. `indentWidth('')` is 0, so a
    // plain "indentation 0 ends it" rule stops at an empty line as readily as
    // at stryker's next log entry — and assertion diffs (chai deep-equal,
    // vitest `toEqual`) routinely embed blank lines inside one failure's
    // message. Every test after such a message would silently drop out, and
    // the "(N more.)" tally with it, since that count comes from this list.
    if (line.trim() === '') {
      continue;
    }
    if (indentWidth(line) === 0) {
      break;
    }
    block.push(line);
  }
  // No empty-block guard, deliberately. `Math.min()` of nothing is `Infinity`,
  // which no line's indentation can equal, so the filter below already yields
  // `[]` for an empty block -- a guard here would change no output for any
  // input, which is an unkillable mutant rather than a safeguard.
  const outermost = Math.min(...block.map((line) => indentWidth(line)));
  return block
    .filter((line) => indentWidth(line) === outermost)
    .map((line) => line.trim());
}

/**
The suite was red before a single mutant was tested (#105).

Categorically different from every other `analyzer-failed` cause, which is
why it does not share their rule id. A crash, a bad flag or a version
mismatch are the operator's to fix before the gate can run at all; a red dry
run means the gate ran CORRECTLY and the suite is the problem -- frequently
a flake rather than a defect. Conflated, an agent cannot tell "your code got
worse" from "a test is unreliable", which is the distinction the whole
mutation gate exists to make.

The failing test names are the entire point. Before this, the generic
message's `output:` detail took the HEAD of stryker's output, which for any
consumer using `//`-prefixed JSON keys as comments is a wall of
`WARN OptionsValidator` lines -- so the operator was told "a bad config, a
crash, an unexpected flag" and shown config warnings, when what had happened
was a failing test twenty lines further down.
*/
/** What the violation says about WHICH tests failed. Built in statements
rather than nested ternaries so each branch is one thing a test can pin. */
function failingTestsSentence(failingTests: readonly string[]): string {
  if (failingTests.length === 0) {
    return (
      ' Stryker did not name them in a shape this adapter could read; run ' +
      'the suite directly to see the failures.'
    );
  }
  const quoted = failingTests.slice(0, DRY_RUN_TEST_NAMES);
  const names = quoted.map((name) => `"${name}"`).join('; ');
  const remaining = failingTests.length - quoted.length;
  return remaining === 0
    ? ` The suite reported: ${names}.`
    : ` The suite reported: ${names}. (${remaining} more.)`;
}

function strykerDryRunFailedViolation(
  failingTests: readonly string[],
): Violation {
  return {
    ruleId: 'guardrails/stryker-dry-run-failed',
    file: 'package.json',
    message:
      `stryker could not start: one or more tests failed in its INITIAL test ` +
      `run, so no mutant was ever tested and the mutation gate has no ` +
      `verdict. This is not a guardrails or stryker misconfiguration — the ` +
      `test suite is red on its own terms, and running it directly will ` +
      `reproduce it faster than stryker will.` +
      failingTestsSentence(failingTests) +
      ` Re-running is a legitimate first response here: a dry run is the one ` +
      `analyzer failure where a flaky test, not a defect, is a common cause.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
What a non-zero stryker exit means, once a report and a kill have both been
ruled out. Extracted from `runStryker` because it is the part that grows:
each new recognisable failure is one more branch, and the orchestrator is
already the longest function in the package (`fallow health` said so when
the dry-run case pushed it past the cyclomatic threshold).

`[]` means "vacuously clean": nothing to mutate is not a failure, even
though the runner threw on its way to discovering it.
*/
function strykerExitFailure(run: FailedRun): Violation[] {
  const output = `${run.stdout}\n${run.stderr}`;
  if (isZeroMutantRun(output)) {
    return [];
  }
  // Ahead of the generic failure because it is a different KIND of failure,
  // not a better message for the same one (#105).
  if (isStrykerDryRunFailure(output)) {
    return [strykerDryRunFailedViolation(strykerFailingTests(output))];
  }
  return [analyzerFailedViolation('stryker', run)];
}

function strykerReportMissingViolation(reportPath: string): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: 'package.json',
    message:
      `stryker exited 0 but its mutation report was not found at ` +
      `"${reportPath}" — treating the mutation check as failed, not clean. ` +
      `(A consumer that customises jsonReporter.fileName writes its report ` +
      `elsewhere; this failure is what catches that, instead of silently ` +
      `reporting a clean mutation gate.)`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
A changed file that falls outside every positive `mutate` glob the project
declared.

The replacement for what #69 used to do to such a file: mutate it and raise
one unfixable `stryker/no-coverage` per mutant. This says the true thing
instead, and says it without blocking — `warn`, so `hasErrors` leaves the
gate open. The property worth keeping from the old behaviour is noticing a
file that has joined no scope YET; the property worth losing is demanding
100% of a file the project never claimed.

Named `guardrails/` rather than `stryker/` deliberately. Both `guidance.ts`
and `loose-rules.ts` match on the bare `stryker/` prefix, so a `stryker/`
name would route this to the thorough fixer and hand it the
crushing-mutants guidance — a fix method for a file nobody is being asked to
mutate. `guardrails/analyzer-unknown` is the precedent for this shape.
*/
function strykerOutOfScopeViolation(file: string): Violation {
  return {
    ruleId: 'guardrails/stryker-out-of-scope',
    file,
    message:
      `changed, but outside every positive glob in the project's ` +
      `"mutate" array, so mutation testing does not cover it. Add it to ` +
      `"mutate" in stryker.conf.json if it should be covered, or leave it ` +
      `— this does not block.`,
    severity: 'warn',
    fixable: false,
    tool: 'guardrails',
  };
}

/** stryker is diff-scoped (changed production files) and CI/commit-only
(mutation testing reruns the suite per mutant). Consumer-generic: no
`--configFile` (stryker auto-detects the consumer's stryker.conf.json), and
the `--mutate` list is the consumer's own changed files, plus whatever `!`
negations that same config declares (see `strykerMutateNegations` — the
override would otherwise discard them). The report is read
from stryker's own default, gitignored, cross-run-persistent location
(`STRYKER_REPORT_PATH`) — there is no flag to relocate it per run (see that
constant's comment) — so stale output from a PRIOR run could otherwise be
misread as this run's. `removeFile` deletes the JSON report BEFORE stryker
runs. Stryker's incremental cache is REWRITTEN before the run — see
`prepareIncrementalCache`. Keeping the verdicts it can vouch for is what
makes `--incremental` mean anything (#59, #156); dropping every survivor and
every kill whose test changed is what stops stryker reusing a verdict the
fixer's new test was meant to overturn.

A report still missing after a zero exit is a failure (`analyzer-failed`,
not clean): whether because stryker crashed internally without a non-zero
exit, or because the consumer's own `stryker.conf.json` customises
`jsonReporter.fileName` to write somewhere else — either way, the report is
the only channel mutation results reach this process through, and finding
none there must never read as clean.

**A non-zero exit is not by itself a crash.** This used to assume it was,
on the grounds that "this pack sets no `break` threshold" — but the pack
does not own the consumer's `stryker.conf.json`, and `adopting-guardrails`
tells the adopter to set thresholds that mean something. The moment they
did, every surviving mutant was replaced by one opaque `analyzer-failed`,
silently disabling the most valuable check here. What actually separates
the two cases is the REPORT: `removeFile` above guarantees the default path
is empty before stryker starts, so anything parseable there afterwards was
written by a run that reached its reporter. Three outcomes, fail-closed in
every direction the evidence does not cover:

1. Report present and parseable → findings, whatever the exit code. A
   `break` threshold is stryker reporting a failure, not losing one, and
   guardrails is the gate that decides what to do about it.
2. No parseable report, but stryker's instrumenter reported ZERO mutants →
   clean. A change touching only interfaces or a barrel of re-exports gives
   the framework runners nothing to execute, so they throw
   `No tests were executed` and exit non-zero with no report. There is
   nothing to check, and blocking the commit there points the agent at a
   stryker config that is not what is wrong. Narrow on purpose: only an
   explicit zero reading buys this, because a suite that genuinely cannot
   run reports the identical error.
3. Anything else → `analyzer-failed`. */
/**
Drops executable entry points from the mutation set.

A file whose first line is a `#!` shebang is run as a PROGRAM, never
imported, so no unit test can exercise it in-process and every mutant in it
comes back `no-coverage` by construction -- work handed to a fixer that it
cannot honestly do, and whose only honest resolutions are a sanctioned
suppression or a stryker exclusion the adopter has to know to write.

Mutation only: eslint and tsc still check these files, which is where a CLI
shim's real defects surface. Exactly the treatment, and the reasoning, that
`isConfigFile` already applies to `*.config.ts`.

A file that cannot be read is KEPT in the set: failing toward more checking
is the rule everywhere else in this module, and a stryker run over a file
that has since vanished is a harmless no-op.
*/
async function excludeExecutableEntries(
  files: readonly string[],
  repoRoot: string,
  readFile: (filePath: string) => Promise<string>,
): Promise<string[]> {
  const verdicts = await Promise.all(
    files.map(async (file) => {
      try {
        const content = await readFile(path.join(repoRoot, file));
        return !content.startsWith('#!');
      } catch {
        return true;
      }
    }),
  );
  return files.filter((_, index) => verdicts[index] === true);
}

/**
Stryker's JSON config filenames, in the order stryker itself resolves them.

Only the JSON forms. Stryker also accepts `stryker.conf.mjs`/`.js`/`.cjs`
and a `stryker` key in `package.json`, and reading those would mean either
importing a consumer's module at gate time or guessing at its exports —
neither of which this process should do. A repo whose config is in one of
those forms simply gets today's behaviour, which is the degradation this
whole path is built to fall back to.
*/
const STRYKER_CONFIG_FILES = ['stryker.conf.json', '.stryker.conf.json'];

/**
Splits a `mutate` entry on the commas stryker's array shape allows, without
breaking a brace expansion apart.

An unbalanced `}` holds the depth at zero rather than driving it negative,
so the commas after it still split. A pattern with a stray brace matches
nothing in any matcher; letting it swallow every following comma would turn
one unreadable pattern into an unreadable WHOLE ENTRY.
*/
function splitOutsideBraces(entry: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of entry) {
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth = depth > 0 ? depth - 1 : 0;
    }
    if (character === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts;
}

/**
Stryker's own mutation-range grammar, copied from
`@stryker-mutator/core`'s `MUTATION_RANGE_REGEX` (`fs/project-reader.js`):
`src/a.ts:1-11`, `src/a.ts:5:4-6:4`, `src/a.ts:5-6:4`. Only the path half is
wanted here — the line range is stryker's to apply, and a file carrying one
is in scope by definition.

Matched as a TAIL and sliced off, where stryker captures the path half with
a leading `(.*?)`. Same answers, without the lazy-wildcard backtracking
`sonarjs/super-linear-regex` objects to.

A hardcoded third-party grammar, so it drifts the way the rule ids in
`loose-rules.ts` drift. `test/drift/stryker-scope.test.ts` is what notices:
it resolves a fixture's patterns through real stryker and compares.
*/
const MUTATION_RANGE = /:\d+(?::\d+)?-\d+(?::\d+)?$/;

function stripMutationRange(entry: string): string {
  const range = MUTATION_RANGE.exec(entry);
  return range === null ? entry : entry.slice(0, range.index);
}

/**
The string entries of a stryker config's `mutate` array, or `[]` for
anything this cannot read.

Shared by both readers of that array, which differ only in how they split an
entry and which half they keep. Extracted when the duplication detector
measured 52 lines across the two — and the right call rather than a
threshold fix, because the two must stay agreed about what counts as an
entry at all: a config shape one accepted and the other rejected would mean
a file excluded from the ratchet but still mutated by the gate, which is the
#56/#69 failure in miniature.
*/
function strykerMutateEntries(configJson: string): string[] {
  const { parsed } = parseJsonText(configJson);
  if (!isRecord(parsed)) {
    return [];
  }
  const mutate = parsed.mutate;
  return Array.isArray(mutate)
    ? mutate.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
The `!` exclusions a project declared in its own stryker config.

`--mutate` REPLACES the config's `mutate` array rather than intersecting
with it — stryker's documented behaviour, and the right one for a scope
override, but it means the analyzer's changed-file list silently discards
every exclusion the project made. Reported from a real adoption (#56): a
TanStack Start route file cannot be imported by ANY test (its server entry
resolves only inside the framework's own runtime), so it is negated in
`stryker.conf.json` — and the commit gate mutated it anyway and raised 40
`stryker/no-coverage` violations that no test could fix and no grant in
`guardrails.config.json` could name. The only escape was turning the
analyzer off everywhere.

Stryker honours `!` entries mixed in with explicit paths, so carrying these
through onto the CLI restores the project's single source of truth without
adding a configuration surface of our own: the file the project excluded
from the ratchet is the file the gate excludes, for the same reason.

Reading only THIS half was #69. A negation says "excluded from mutation
testing", and while the positive globs went unread it was also the only way
to say "outside the gate's scope" — two different claims wearing one
syntax, so a reviewer could no longer tell which one an entry made.
`strykerMutatePositives` reads the other half, and the pair of them is what
keeps a negation meaning one thing.

Entries may be a bare glob (`"src/lib/**"`) or a comma-joined
glob-plus-negations string (`"src/a/**,!src/a/functions.ts"`) — stryker
accepts both, so each entry is split on `,` before the negations are picked
out. Anything unparseable, or of the wrong shape, answers `[]`: a config
this cannot read must degrade to the previous behaviour, never fail the gate.

A glob with a comma INSIDE a brace expansion (`"!src/**\/{foo,bar}.ts"`) is
the one shape this cannot carry through, and deliberately so. Stryker's own
CLI splits `--mutate` with `createSplitter(',')` — no brace awareness — so
such a pattern is fragmented by stryker whether or not it is split here, and
no encoding on this side survives. What matters is which fragment escapes:
the `!` filter below keeps only the negated half (`!src/**\/{foo`, matching
nothing), and DROPS the trailing `bar}.ts` half, which carries no `!` and
would otherwise reach the CLI as a POSITIVE pattern — widening the mutation
set on the strength of a glob nobody wrote. The failure mode is therefore a
negation that silently does not apply (today's behaviour for that file), and
never a scope this process invented. Pinned by a test.
*/
export function strykerMutateNegations(configJson: string): string[] {
  return strykerMutateEntries(configJson)
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith('!'));
}

/**
The `mutate` entries that are NOT negations: the project's own statement of
what mutation testing is for.

`strykerMutateNegations` reads the other half of the same array, and reading
only that half is #69: the analyzer honours what a project EXCLUDED while
ignoring what it DECLARED, so its effective scope is "every changed
TypeScript file that is not explicitly negated" — the whole repo minus
exclusions. A file no positive glob has ever covered was then required to
reach 100% purely because a diff touched it, and the only way to silence it
was a negation in this same array — which also removes the file from the
ratchet, so `stryker.conf.json` stopped being able to distinguish "cannot be
tested" from "was blocking a push".

Two differences from the negation reader, both because these patterns are
resolved in THIS process and never reach stryker's CLI:

1. **Commas are split outside brace expansions only.** Stryker's CLI splits
   `--mutate` with `createSplitter(',')` and has no brace awareness, so the
   negation reader splitting on every comma matches what stryker will do to
   the value it is handed. Nothing hands these to a CLI, so fragmenting
   `src/**\/*.{ts,tsx}` would invent two patterns matching nothing and
   silently narrow the scope of every repo whose config uses a brace.
2. **A mutation range is stripped.** `src/a.ts:1-11` scopes LINES within a
   file that is itself in scope; reading the range as part of the path would
   drop the file from its own declared scope.

Anything unparseable answers `[]`, which the caller reads as "no declared
scope" and degrades to the previous whole-repo behaviour — never a narrowing
on the strength of a config this could not read.
*/
export function strykerMutatePositives(configJson: string): string[] {
  return strykerMutateEntries(configJson)
    .flatMap((entry) => splitOutsideBraces(entry))
    .map((entry) => stripMutationRange(entry.trim()))
    .filter((entry) => entry.length > 0 && !entry.startsWith('!'));
}

/**
The glob a negation entry excludes: its `!` and any mutation range removed.

The range goes because stryker drops it too. For a NEGATED pattern
`ProjectReader.resolveMutateFiles` strips the range and sets every file the
rest matches to `mutate: false`, so `!src/a.ts:1-10` excludes all of
`src/a.ts`, not ten lines of it.
*/
function negatedGlob(negation: string): string {
  return stripMutationRange(negation.slice(1));
}

/**
The changed files an incremental cache is allowed to hold: those this run
will actually mutate, with the project's own `!` exclusions applied.

`--mutate` still receives the full changed set plus the negations — stryker
resolves them itself, and it is the authority. This is a second reading of
the same patterns, used for one decision only: whether a cached file from a
previous run may be kept (`filterToScope`, via `prepareIncrementalCache`).

Both ways of getting it wrong cost something. Under-matching lets a cached
negated file survive, and stryker folds its verdicts into the report it
writes — #56, where a file the project excluded raised violations no test
could fix and no grant in `guardrails.config.json` could name. Over-matching
drops a cached file the run could have reused, and when the pattern
over-matches EVERYTHING the cache is deleted before every run and the gate
goes cold without a word (#168: a hand-rolled matcher answered "excludes
every file" for any brace, extglob, character class or `?`).

So this neither under- nor over-reads on purpose: it matches with
`path.matchesGlob`, resolved against `repoRoot` exactly as `applyMutateScope`
resolves the positive half and as stryker's `FileMatcher` resolves both.
`test/drift/stryker-scope.test.ts` runs real stryker over negations in each
grammar and is what notices the two drifting apart. A glob neither can parse
(`!src/{a`, the fragment stryker's comma splitter leaves of a brace list —
see `strykerMutateNegations`) and a bare `!` exclude nothing, in both. And
if the readings disagree anyway, `runStryker` warns after the run, naming
each file stryker mutated that this had excluded.

Deliberately NOT used to filter the report (`parseStrykerJson` still scopes
by the full changed set). There an over-matching pattern would silently drop
real violations, and a mutation gate that under-reports is the one failure
this pack exists to prevent.
*/
export function applyMutateNegations(
  files: readonly string[],
  negations: readonly string[],
  repoRoot: string,
): string[] {
  const globs = negations.map((negation) => negatedGlob(negation));
  return files.filter((file) =>
    globs.every((glob) => !isFileInGlob(file, glob, repoRoot)),
  );
}

/**
The changed files that fall inside the project's DECLARED mutation scope.

The mirror of `applyMutateNegations`, reading the other half of the same
`mutate` array (#69). Without it the analyzer's scope was "every changed
TypeScript file that is not explicitly negated" — so a file no positive glob
had ever covered was required to reach 100% purely because a diff touched
it, and the only way to silence it was a negation, which ALSO removed the
file from the project's ratchet. The two claims a `stryker.conf.json`
negation can make ("cannot be tested" and "was blocking a push") became
indistinguishable to a reviewer. Intersecting here restores the negations to
meaning one thing.

Where the negation filter aims to match exactly, this one is biased, because
its costs are lopsided. Under-matching a POSITIVE glob drops a file the
project declared in scope from the mutation gate silently, which is the
under-reporting this pack exists to prevent. So every unreadable case
widens: an empty `positives` —
no config, an unparseable one, or no `mutate` key — keeps every file, which
is the behaviour that shipped before this existed.

`path.matchesGlob` rather than a glob dependency, with both sides resolved
against `repoRoot` exactly as stryker's own `FileMatcher` resolves them
(`path.resolve`, and `dot: false` for mutate patterns, which is
`matchesGlob`'s default too). Measured to agree with the installed minimatch
across braces, extglobs, character classes, `?`, `**` spanning and stryker's
own default pattern; `test/drift/stryker-scope.test.ts` is what notices them
drifting apart, and is the reason this needs no dependency.

A pattern neither matcher can parse answers `false` rather than throwing —
measured against `path.matchesGlob`, which returns false for `[`, `{a`,
`!(` and every other malformed shape tried. So there is no throw to guard
and no widening fallback to write: an unreadable glob simply covers
nothing, in both implementations. What would NOT be safe is the two
disagreeing about a glob they can both parse, and that is what the drift
guard measures.
*/
export function applyMutateScope(
  files: readonly string[],
  positives: readonly string[],
  repoRoot: string,
): string[] {
  return positives.length === 0
    ? [...files]
    : files.filter((file) =>
        positives.some((pattern) => isFileInGlob(file, pattern, repoRoot)),
      );
}

function isFileInGlob(
  file: string,
  pattern: string,
  repoRoot: string,
): boolean {
  return path.matchesGlob(
    path.resolve(repoRoot, file),
    path.resolve(repoRoot, pattern),
  );
}

/**
Stryker's DEFAULT `testRunner`, and the only one measured not to report
per-test data. It is also the runner `STRYKER_SEED` ships, so this is the
seeded config's shape rather than a corner case.
*/
const COVERAGE_BLIND_TEST_RUNNER = 'command';

/**
Will the run about to start be able to tell a stale cached verdict from a
live one?

`hasPerTestCoverage` inspects the cache and answers whether that FILE could
be reused soundly. On its own that is the wrong side of the question:
`IncrementalDiffer.mutantCanBeReused` reads `testCoverage.hasCoverage`, and
`testCoverage` is built from THIS run's dry run, not from the cache. A repo
that switches from the vitest runner to `command` therefore keeps a
coverage-rich cache and then reuses every stored verdict unconditionally,
survivors included. It self-heals on the following run — a coverage-less run
writes a coverage-less cache the other predicate rejects — so it is one bad
gate run rather than a permanent stall, but it lands exactly when someone is
changing test infrastructure and least expects the gate to lie.

**The runner alone decides this, and that is a measurement rather than a
reading of stryker's source.** Run against stryker 10 over a fixture with one
known survivor whose covering test is then strengthened
(`test/drift/stryker-incremental.test.ts` pins the two ends of it):

| config | `coveredBy` written | survivor on the re-run |
| --- | --- | --- |
| vitest + `coverageAnalysis: perTest` | populated | killed |
| vitest + `coverageAnalysis: all` | populated | killed |
| vitest + `coverageAnalysis: off` | populated | killed |
| `command` | absent | **survives — 14 of 14 reused** |

So `coverageAnalysis` is deliberately NOT consulted: the vitest runner
reports per-test data whatever it is set to, and refusing `off`/`all` would
cost a consumer their reuse for a hazard that does not occur. Reading
stryker's source suggested otherwise on both counts, which is why the rule is
pinned to a live run instead.

`testRunner` is refused when ABSENT as well as when it names `command`,
because absent IS `command` — stryker's schema default, pinned by the same
drift guard.

A config this cannot parse — including a repo whose config is
`stryker.conf.mjs`, which `STRYKER_CONFIG_FILES` deliberately does not read —
answers `false`. Such a repo takes a cold mutation run every time, which is
the behaviour before #59 and the only honest answer to a config we cannot see.
*/
export function canReportPerTestCoverage(configJson: string): boolean {
  const { parsed } = parseJsonText(configJson);
  if (!isRecord(parsed)) {
    return false;
  }
  const testRunner = parsed.testRunner;
  return (
    typeof testRunner === 'string' && testRunner !== COVERAGE_BLIND_TEST_RUNNER
  );
}

/**
Whichever JSON config stryker itself will read, or `undefined` when there is
none this can parse.

The candidates are tried in stryker's own resolution order and the FIRST that
exists wins — the same file stryker will read, so the two never disagree
about which config is in force.
*/
async function readStrykerConfig(
  repoRoot: string,
  readFile: (filePath: string) => Promise<string>,
): Promise<string | undefined> {
  for (const fileName of STRYKER_CONFIG_FILES) {
    let contents: string;
    try {
      // Sequential on purpose: the FIRST config that exists is the one stryker
      // itself will read, and reading both concurrently would mean deciding
      // between two present files after the fact. Two candidates, one of which
      // normally hits on the first try.
      contents = await readFile(path.join(repoRoot, fileName));
    } catch {
      continue;
    }
    // Returned out here rather than from inside the `try`, which is not a
    // stylistic choice: with the return inside, `continue` becomes the last
    // statement of the loop body and an empty catch behaves identically to it,
    // making the catch a provably equivalent mutant that could only be
    // sanctioned, never killed. Out here, an empty catch falls through to this
    // return with `contents` unassigned and answers `undefined` for a repo
    // whose config is the SECOND candidate — which a test pins.
    return contents;
  }
  return undefined;
}

/**
What `strykerScope` decided about one change set.
*/
export interface StrykerScope {
  /**
  The changed files stryker will mutate. Empty means it will not run.
  */
  inScope: string[];
  /**
  Changed production files outside every positive `mutate` glob.
  */
  outOfScope: Violation[];
  /**
  The raw stryker config, `''` when none could be read.
  */
  config: string;
  /**
  The config's `!` exclusions, passed through to `--mutate`.
  */
  negations: string[];
}

/**
Write `reports/stryker-incremental.fingerprint.json` for this checkout and
return its repo-relative path, or `undefined` when no installed stryker can
be found (#157). The fingerprint reads the stryker config the gate would.
*/
export async function writeMutationFingerprint(
  repoRoot: string,
  exec: Exec,
  verdictDependencies: readonly string[],
): Promise<string | undefined> {
  return writeFingerprintSidecar(
    {
      repoRoot,
      readFile: readUtf8,
      dependencyPins: pinsReader(exec, repoRoot, verdictDependencies),
      writeFile: async (filePath, contents) => {
        await fsMkdir(path.dirname(filePath), { recursive: true });
        await fsWriteFile(filePath, contents);
      },
    },
    (await readStrykerConfig(repoRoot, readUtf8)) ?? '',
  );
}

/**
The fingerprint's dependency pins for this checkout (#177), read the same
way by the gate and by `guardrails mutation-fingerprint`, so a seed CI
fingerprinted matches a checkout of the same commit.
*/
function pinsReader(
  exec: Exec,
  repoRoot: string,
  verdictDependencies: readonly string[],
): () => Promise<string[] | undefined> {
  return () =>
    verdictDependencyPins(
      nodeDependencySeams(gitManifestLister(exec, repoRoot)),
      repoRoot,
      verdictDependencies,
    );
}

/**
The run-log record of one stryker run (#176): what `mutationRunRecord`
makes of the lock's timing, the cache outcome, and -- when stryker ran --
the plugin's summary and stryker's report.
*/
function recordOf(
  locked: LockedRun,
  context: {
    files: number;
    cache: CacheOutcome;
    concurrency: string;
    texts: RunTexts;
    retest: RetestCounts | undefined;
    budget: BudgetRecord | undefined;
    /**
    How much the cache supplied, and so whether the limit applied (#379).
    */
    planned: Pick<RetestContext, 'cap' | 'reuse'>;
  },
): MutationRunRecord {
  const { planned } = context;
  return {
    ...mutationRunRecord({
      files: context.files,
      cache: context.cache,
      timing: locked.timing,
      // A run stopped at its hold cap ran, and held the lock (#421).
      didRun: 'result' in locked,
      ...context.texts,
      retest: context.retest && { ...context.retest, retestCap: planned.cap },
      fromCache: planned.reuse.fromCache,
      budget: context.budget,
    }),
    concurrency: context.concurrency,
    ...(locked.kind === 'hold-capped' && { capMs: locked.cap.ms }),
  };
}

/**
The plugin's summary and stryker's report, as the first run left them.
*/
interface RunTexts {
  summaryText: string;
  reportText: string;
}

/**
Read whether or not stryker ran: `mutationRunRecord` ignores both texts of
a run that did not. Read before any timeout re-test, which overwrites both.
`prepare-cache.ts`'s reader, whose `''` for a missing file is pinned by the
cache outcome there; here no caller could tell `''` from nothing. A run
stopped at its hold cap (#421) is judged on no report at all: whatever its
stop left behind is partial, so it is never read.
*/
async function readRunTexts(
  seams: {
    readFile: (filePath: string) => Promise<string>;
    repoRoot: string;
  },
  locked: LockedRun,
): Promise<RunTexts> {
  const [summaryText, reportText] = await Promise.all([
    readOrEmpty(seams, runSummaryPath(seams.repoRoot)),
    locked.kind === 'hold-capped'
      ? ''
      : readOrEmpty(seams, path.join(seams.repoRoot, STRYKER_REPORT_PATH)),
  ]);
  return { summaryText, reportText };
}

function readUtf8(filePath: string): Promise<string> {
  return fsReadFile(filePath, 'utf8');
}

/**
Which of `files` stryker would mutate, before anything is spawned.

Split out of `runStryker` so the pre-push lock probe asks the SAME question
the run does: a probe with its own copy of this filter could decide "no
mutation testing" for a change set the gate then mutates, unlocked.

One config read, two decisions: the `!` exclusions the project declared, and
(for the caller) whether the run can spot a stale cached verdict. A read that
fails is not distinguished from a config without negations — both mean
"nothing to exclude".
*/
export async function strykerScope(
  files: readonly string[],
  repoRoot: string,
  readFile: (filePath: string) => Promise<string>,
): Promise<StrykerScope> {
  const candidates = files.filter(
    (file) =>
      isTypeScriptFile(file) && !isTestFile(file) && !isConfigFile(file),
  );
  const production = await excludeExecutableEntries(
    candidates,
    repoRoot,
    readFile,
  );
  const config = (await readStrykerConfig(repoRoot, readFile)) ?? '';
  const negations = strykerMutateNegations(config);
  // The project's DECLARED scope, and the changed files that fall inside it
  // (#69). A file outside every positive glob is not untested, it is not in
  // scope — reported rather than mutated and blocked.
  const inScope = applyMutateScope(
    production,
    strykerMutatePositives(config),
    repoRoot,
  );
  const outOfScope = applyMutateNegations(
    production.filter((file) => !inScope.includes(file)),
    negations,
    repoRoot,
  ).map((file) => strykerOutOfScopeViolation(file));
  return { inScope, outOfScope, config, negations };
}

/**
`VerifyOptions.progress`'s default.
*/
function writeStderrLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
The file-system seams of a stryker run: the caller's, or the real ones.
Split out of `runStryker` to keep its complexity down.
*/
function fileSeamsOf(options: AnalyzerOptions): {
  removeFile: (filePath: string) => Promise<void>;
  fileModifiedTime: (filePath: string) => Promise<number>;
  writeFile: (filePath: string, contents: string) => Promise<void>;
} {
  const removeFile =
    options.removeFile ?? ((filePath) => fsRm(filePath, { force: true }));
  const fileModifiedTime =
    options.fileModifiedTime ??
    (async (filePath: string): Promise<number> => {
      // A block body rather than the one-expression shape the other default
      // seams use: `(await fsStat(f)).mtimeMs` is banned
      // (`unicorn/no-await-expression-member`) and so is the `.then()` chain
      // (`unicorn/prefer-await`). Covered by a real-filesystem test, since an
      // uncovered block is a mutant nothing can kill.
      const stats = await fsStat(filePath);
      return stats.mtimeMs;
    });
  const writeFile =
    options.writeFile ??
    (async (filePath: string, contents: string): Promise<void> => {
      // A block body for the same reason as `fileModifiedTime`: the cache
      // sidecar may be the first thing ever written under `reports/`.
      await fsMkdir(path.dirname(filePath), { recursive: true });
      await fsWriteFile(filePath, contents);
    });
  return { removeFile, fileModifiedTime, writeFile };
}

/**
One stryker run under the mutation lock, over the `--mutate` entries given
with any `extra` arguments, as `runStryker` starts it: the first run, and
the timeout re-test after it (#202).
*/
type StrykerLaunch = (
  mutate: string,
  extra: readonly string[],
) => Promise<LockedRun>;

function strykerLauncher(
  options: AnalyzerOptions,
  resolveBin: (tool: string) => string,
  { rung, warn }: { rung: Rung; warn: (line: string) => void },
): StrykerLaunch {
  const { exec, repoRoot } = options;
  const lock = options.mutationLock;
  const plugin =
    options.strykerProgressPlugin ?? progressPluginBeside(import.meta.url);
  return (mutate, extra) => {
    const strykerArguments = (reporters: string): string[] => [
      'run',
      '--incremental',
      '--reporters',
      reporters,
      '--mutate',
      mutate,
      ...extra,
    ];
    return runUnderLock({
      exec,
      rung,
      lock,
      command: resolveBin('stryker'),
      args: strykerArguments('json'),
      ...(plugin !== undefined &&
        lock !== undefined && {
          locked: {
            args: [
              ...strykerArguments(`json,${PROGRESS_REPORTER}`),
              '--appendPlugins',
              plugin,
            ],
            env: {
              ...process.env,
              ...holderEnvironment(lock.path, rung, repoRoot),
            },
          },
        }),
      cwd: repoRoot,
      progress: warn,
      timeoutMs: budgetLeft(options.mutationBudgetEnd),
      holdCap: gateHoldCapReader(exec, repoRoot),
    });
  };
}

/**
What is left of a mutation budget ending at `end`, in milliseconds, or
`undefined` for no budget. Read at each launch, so the re-test gets only
what the first run left (#317).
*/
function budgetLeft(end: number | undefined): number | undefined {
  return end === undefined ? undefined : end - Date.now();
}

/**
Has the mutation budget ending at `end` run out? Never, with no budget.
*/
function isBudgetSpent(end: number | undefined): boolean {
  return (budgetLeft(end) ?? 1) <= 0;
}

/**
A stryker run its budget stopped (#317).
*/
function isStoppedByBudget(run: LockedRun): boolean {
  return run.kind === 'ran' && run.result.timedOut === true;
}

/**
Where a stryker run lists the timeouts its cache held as it started
(#317). Written before every launch and removed after one that ended on
its own, so a marker found at the start of a run says the last one was
stopped part-way, and which of its cache's timeouts were settled before it.
*/
const UNSETTLED_TIMEOUTS_PATH = path.join(
  'reports',
  'mutation',
  'guardrails-unsettled.json',
);

/**
The files a stryker launch reads and writes around itself.
*/
interface LaunchFileSeams {
  readFile: (filePath: string) => Promise<string>;
  writeFile: (filePath: string, contents: string) => Promise<void>;
  removeFile: (filePath: string) => Promise<void>;
  repoRoot: string;
}

/**
Drop from the incremental cache every timeout a stopped run left in it
unsettled (#317): one the marker does not list. Nothing to do without a
marker: the last run ended on its own.
*/
async function scrubUnsettledTimeouts(seams: LaunchFileSeams): Promise<void> {
  const marker = await readOrEmpty(
    seams,
    path.join(seams.repoRoot, UNSETTLED_TIMEOUTS_PATH),
  );
  if (marker === '') {
    return;
  }
  const cachePath = path.join(seams.repoRoot, STRYKER_INCREMENTAL_PATH);
  const scrubbed = withoutUnsettledTimeouts(
    await readOrEmpty(seams, cachePath),
    settledTimeouts(marker),
  );
  await bestEffort(() => seams.writeFile(cachePath, scrubbed));
}

/**
Run a write the gate keeps for its own bookkeeping, and carry on if it
fails: a marker or a scrub that cannot be written costs the next run a
re-measurement at worst, and must never fail the gate on its own.
*/
async function bestEffort(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch {
    // Deliberately empty: see above.
  }
}

/**
`launch`, with the unsettled-timeouts marker around it (#317): written
with the cache's timeouts before stryker starts, removed once it has
ended on its own. A run stopped by a signal or its budget keeps it, for
the next run to scrub.
*/
function settlingLaunch(
  launch: StrykerLaunch,
  seams: LaunchFileSeams,
): StrykerLaunch {
  const markerPath = path.join(seams.repoRoot, UNSETTLED_TIMEOUTS_PATH);
  return async (mutate, extra) => {
    const held = timeoutKeys(
      await readOrEmpty(
        seams,
        path.join(seams.repoRoot, STRYKER_INCREMENTAL_PATH),
      ),
    );
    await bestEffort(() =>
      seams.writeFile(markerPath, JSON.stringify({ timeouts: [...held] })),
    );
    const run = await launch(mutate, extra);
    if (isSettled(run)) {
      await seams.removeFile(markerPath);
    }
    return run;
  };
}

/**
Did a launch leave its cache settled: it ran to its own end, or never ran?
A run stopped at its hold cap (#421) did neither.
*/
function isSettled(run: LockedRun): boolean {
  return (
    !('result' in run) ||
    (run.result.signal === undefined && run.result.timedOut !== true)
  );
}

/**
What `retestTimeouts` works with.
*/
interface RetestContext {
  plan: RetestPlan;
  rung: Rung;
  /**
  `mutationTimeouts.retestLimit`, named when it leaves some out.
  */
  limit: number;
  /**
  Whether that limit applied, and why not when it did not (#379).
  */
  cap: RetestCap;
  /**
  How much of the first run the cache supplied, which decides `cap`.
  */
  reuse: CacheReuse;
  /**
  The first run's report text.
  */
  firstReport: string;
  readFile: (filePath: string) => Promise<string>;
  writeFile: (filePath: string, contents: string) => Promise<void>;
  removeFile: (filePath: string) => Promise<void>;
  repoRoot: string;
  warn: (line: string) => void;
  launch: StrykerLaunch;
  /**
  `VerifyOptions.mutationBudgetEnd` (#317).
  */
  budgetEnd: number | undefined;
}

/**
What a re-test came to: its counts, and the files whose re-test the hook
budget cut (#317), which the gate defers. `cut` is empty when it was not.
*/
interface RetestResult {
  counts: RetestCounts;
  cut: readonly string[];
}

/**
`1 timed-out mutant` / `3 timed-out mutants`.
*/
function timedOutMutants(count: number): string {
  return `${String(count)} timed-out mutant${count === 1 ? '' : 's'}`;
}

/**
What a progress line says of the timeouts the cap left unexamined (#254).
*/
function notCountedKilled(unexamined: number): string {
  return (
    `${String(unexamined)} ${unexamined === 1 ? 'is' : 'are'} not counted ` +
    `as killed: reported as stryker/timeout-unexamined.`
  );
}

/**
What the first progress line of a re-test says it is about to do. A cold
run that re-tests more than the limit says why the limit does not apply.
*/
function retestAnnouncement(context: RetestContext): string {
  const { plan, limit } = context;
  const count = plan.keys.size;
  if (context.cap === 'cold' && plan.candidates > limit) {
    return coldAnnouncement(count, context);
  }
  if (plan.unexamined.size === 0) {
    return (
      `guardrails: re-testing ${timedOutMutants(count)} alone, in one more ` +
      `stryker run, before counting ${count === 1 ? 'it' : 'them'} killed.`
    );
  }
  return (
    `guardrails: re-testing ${String(count)} of ${timedOutMutants(plan.candidates)} ` +
    `alone, in one more stryker run (at most ${String(limit)}: ` +
    `mutationTimeouts.retestLimit); ${notCountedKilled(plan.unexamined.size)}`
  );
}

/**
What a cold run's re-test past the limit says it is about to do (#379).
*/
function coldAnnouncement(count: number, context: RetestContext): string {
  const { fromCache, tested } = context.reuse;
  return (
    `guardrails: re-testing ${count === 1 ? '' : 'all '}` +
    `${timedOutMutants(count)} alone, in one more stryker run, before ` +
    `counting ${count === 1 ? 'it' : 'them'} killed: this run reused ` +
    `${String(fromCache)} of ${String(tested)} verdicts from the cache, so ` +
    `mutationTimeouts.retestLimit (${String(context.limit)}) does not apply.`
  );
}

/**
The cache with `keys` dropped, so the next stryker run measures them. A
cache that cannot be read holds no verdict to reuse, and is removed.
*/
async function dropFromCache(
  context: Pick<
    RetestContext,
    'readFile' | 'writeFile' | 'removeFile' | 'repoRoot'
  >,
  keys: ReadonlySet<string>,
): Promise<void> {
  const cachePath = path.join(context.repoRoot, STRYKER_INCREMENTAL_PATH);
  const dropped = dropMutants(await readOrEmpty(context, cachePath), keys);
  await (dropped === undefined
    ? context.removeFile(cachePath)
    : context.writeFile(cachePath, dropped));
}

/**
Settle the first run's timeouts (#202, #254): re-test the planned ones, and
mark the ones the cap left out unexamined, in the report the gate judges,
so each is a `stryker/timeout-unexamined` finding rather than a kill.

An unexamined Timeout is also dropped from the incremental cache, so the
next run measures it rather than reusing it: if it times out again there,
it is a candidate, and repeated runs re-test `limit` more each time.
*/
async function settleTimeouts(
  context: RetestContext,
): Promise<RetestResult | undefined> {
  const { plan, limit } = context;
  if (plan.unexamined.size === 0) {
    return retestTimeouts(context);
  }
  const firstReport = markUnexamined(
    context.firstReport,
    plan.unexamined,
    limit,
  );
  if (plan.keys.size > 0) {
    return retestTimeouts({ ...context, firstReport });
  }
  context.warn(
    `guardrails: mutationTimeouts.retestLimit is ${String(limit)}, so ` +
      `${timedOutMutants(plan.unexamined.size)} ` +
      `${plan.unexamined.size === 1 ? 'is' : 'are'} not re-tested alone. ` +
      notCountedKilled(plan.unexamined.size),
  );
  await dropFromCache(context, plan.unexamined);
  await context.writeFile(
    path.join(context.repoRoot, STRYKER_REPORT_PATH),
    firstReport,
  );
  return {
    counts: { retested: 0, rescored: 0, unexamined: plan.unexamined.size },
    cut: [],
  };
}

/**
Why a re-test left no report, for the line that says so.
*/
function unfinishedWhy(second: LockedRun): string {
  if (second.kind === 'hold-capped') {
    return `stryker held the gate lock past its cap: ${capClause(second.cap)}`;
  }
  if (second.kind !== 'ran') {
    return `the mutation lock was busy: ${second.holding}`;
  }
  const { result } = second;
  if (result.spawnFailed === true) {
    return 'stryker could not be started';
  }
  if (result.signal !== undefined) {
    return `stryker was stopped by ${result.signal}`;
  }
  return `stryker exited ${String(result.code)} with no report`;
}

/**
Re-test the planned timeouts once, alone, and leave at the report path the
report the gate should judge: the first run's, with each re-tested mutant
scored as the re-run scored it (#202). `undefined` when nothing was planned.

One extra stryker run for all of them rather than one each: every run pays
stryker's startup and a full dry run, which is minutes on a large suite
(#61). The planned mutants are dropped from the incremental cache, so the
re-run tests exactly them and reuses every other verdict in their lines;
`--concurrency 1` keeps sibling workers off the machine, and the lock keeps
other gates off it. The re-run's own dry run sets its timeout from the
project's settings, unchanged.

At push and ci a failed measurement cannot establish a kill (#391).
A busy lock and the time-limited rungs keep the first verdict.
*/
async function retestTimeouts(
  context: RetestContext,
): Promise<RetestResult | undefined> {
  const { plan, firstReport, repoRoot, warn } = context;
  const count = plan.keys.size;
  if (count === 0) {
    return undefined;
  }
  const unexamined = plan.unexamined.size;
  const reportPath = path.join(repoRoot, STRYKER_REPORT_PATH);
  // Without a readable cache the re-run tests every mutant on the planned
  // lines, which costs more and judges the same. The unexamined go too
  // (#254): the cache never holds a Timeout nobody measured. Dropped whether
  // or not the re-test runs: a Timeout left in the cache is reused as a kill,
  // never re-tested (#317).
  await dropFromCache(context, new Set([...plan.keys, ...plan.unexamined]));
  if (isBudgetSpent(context.budgetEnd)) {
    return cutRetest(context, {});
  }
  warn(retestAnnouncement(context));
  setGatePhase(`re-testing ${timedOutMutants(count)}`);
  await context.removeFile(reportPath);
  // The re-test's summary is its own or nothing: the first run's would time
  // the wrong run (#236).
  const summaryPath = runSummaryPath(repoRoot);
  await context.removeFile(summaryPath);
  const second = await context.launch(plan.mutate.join(','), [
    '--concurrency',
    '1',
  ]);
  const measured = retestMeasurement(await readOrEmpty(context, summaryPath));
  const secondReport = await readOrEmpty(context, reportPath);
  if (!isStrykerReportJson(secondReport) && isStoppedByBudget(second)) {
    return cutRetest(context, measured);
  }
  if (!isStrykerReportJson(secondReport)) {
    // A re-test that ran and failed measured nothing, whatever stopped it.
    const isFailed =
      'result' in second && unexaminedSeverity(context.rung) === 'error';
    const stays = count === 1 ? 'it stays' : 'they stay';
    const outcome = isFailed
      ? `. ${notCountedKilled(count)}`
      : `, so ${stays} counted as killed.`;
    warn(
      `guardrails: the re-test of ${timedOutMutants(count)} did not finish ` +
        `(${unfinishedWhy(second)})${outcome}`,
    );
    await context.writeFile(
      reportPath,
      isFailed ? markUnexamined(firstReport, plan.keys, 'failed') : firstReport,
    );
    return {
      counts: {
        retested: count,
        rescored: 0,
        unexamined: isFailed ? unexamined + count : unexamined,
        ...measured,
      },
      cut: [],
    };
  }
  const merged = rescore(firstReport, secondReport, plan.keys);
  await context.writeFile(reportPath, merged.report);
  warn(retestOutcome(merged));
  return {
    counts: {
      retested: count,
      rescored: merged.rescored,
      unexamined,
      ...measured,
    },
    cut: [],
  };
}

/**
A re-test the hook budget cut, before it started or part-way (#317): the
first run's report stands, so a survivor it found still counts, and the
re-tested files are deferred to a rung with no deadline. Their timeouts are
already out of the cache, so that rung measures them.
*/
async function cutRetest(
  context: RetestContext,
  measured: RetestMeasurement,
): Promise<RetestResult> {
  const { plan } = context;
  const count = plan.keys.size;
  const { files } = plan;
  context.warn(
    `guardrails: the hook ran out of time for the re-test of ` +
      `${timedOutMutants(count)}; deferred to a rung with no deadline: ` +
      `${files.join(', ')}.`,
  );
  await context.writeFile(
    path.join(context.repoRoot, STRYKER_REPORT_PATH),
    context.firstReport,
  );
  return {
    counts: {
      retested: count,
      rescored: 0,
      unexamined: plan.unexamined.size,
      ...measured,
    },
    cut: files,
  };
}

/**
What the last progress line of a finished re-test says.
*/
function retestOutcome(merged: Rescored): string {
  const outcome =
    `guardrails: re-test: ${String(merged.timedOutAgain)} timed out again ` +
    `(killed), ${String(merged.rescored)} re-scored.`;
  if (merged.missing === 0) {
    return outcome;
  }
  const verb = merged.missing === 1 ? 'stays' : 'stay';
  return (
    `${outcome} ${String(merged.missing)} missing from its report ${verb} ` +
    `counted as killed.`
  );
}

async function runStryker(
  options: AnalyzerOptions,
  resolveBin: (tool: string) => string,
  files: string[],
): Promise<Violation[]> {
  const { exec, repoRoot } = options;
  const readFile =
    options.readFile ?? ((filePath) => fsReadFile(filePath, 'utf8'));
  const {
    inScope,
    outOfScope,
    config: strykerConfig,
    negations,
  } = await strykerScope(files, repoRoot, readFile);
  // Nothing in scope, nothing to run — which subsumes the "no changed
  // production files at all" case too: an empty changed set intersects to an
  // empty scope and warns about nothing. A separate guard in front of the
  // config read would be one no test could distinguish.
  const [firstInScope] = inScope;
  if (firstInScope === undefined) {
    return outOfScope;
  }
  const { removeFile, fileModifiedTime, writeFile } = fileSeamsOf(options);
  const reportPath = STRYKER_REPORT_PATH;

  await removeFile(path.join(repoRoot, reportPath));
  const seed = options.mutationCacheSeed;
  const warn = options.progress ?? writeStderrLine;
  setGatePhase('preparing stryker’s incremental cache');
  const fileSeams = { readFile, writeFile, removeFile, repoRoot };
  await scrubUnsettledTimeouts(fileSeams);
  // The project's own `!` exclusions applied, so a cached file this run will
  // not mutate cannot survive — see `applyMutateNegations`.
  const cacheFiles = applyMutateNegations(inScope, negations, repoRoot);
  const cache = await prepareIncrementalCache(
    {
      readFile,
      writeFile,
      removeFile,
      fileModifiedTime,
      repoRoot,
      dependencyPins: pinsReader(
        exec,
        repoRoot,
        options.mutationVerdictDependencies ?? [],
      ),
      importersOf: createImportersOf(
        repoRoot,
        options.mutationCacheTracing ?? DEFAULT_TRACING,
      ),
      seed:
        seed &&
        ((fingerprint) =>
          fetchSeedOutcome(
            nodeSeedSeams({
              exec,
              repoRoot,
              warn,
            }),
            seed,
            fingerprint,
          )),
    },
    {
      mutateFiles: cacheFiles,
      // The whole change set: the rewriter reads the tests and test-support
      // files in it, which `candidates` above filtered OUT of the mutate set.
      changedFiles: files,
      strykerConfig,
      canThisRunReportCoverage: canReportPerTestCoverage(strykerConfig),
      invalidation: options.mutationCacheInvalidation ?? 'targeted',
    },
  );
  const notice = staleCacheNotice(cache);
  if (notice !== undefined) {
    warn(notice);
  }

  const rung = options.profile ?? 'stop';
  // Line ranges narrow the files `strykerScope` chose and never drop one, so
  // the pre-push lock probe, which asks only `strykerScope`, still agrees with
  // the run about whether anything is mutated (#155).
  const lineRanges = await planRunRanges(
    { exec, repoRoot, readFile, warn },
    options,
    inScope,
    options.mutationScope ?? DEFAULT_MUTATION_SCOPE,
  );
  const mutate = [...mutateEntries(inScope, lineRanges), ...negations].join(
    ',',
  );
  // What the cache holds as stryker starts: a Timeout in it is reused, not
  // measured, and is not re-tested (#202); how much of the run it supplies
  // decides whether the run is cold (#379).
  const cacheBefore = await readOrEmpty(
    { readFile, repoRoot },
    path.join(repoRoot, STRYKER_INCREMENTAL_PATH),
  );
  // The plugin's summary is this run's or nothing: a stale one would time the
  // run before it.
  await removeFile(runSummaryPath(repoRoot));
  const budgetEnd = options.mutationBudgetEnd;
  // Read once, before the launch: the budget the run had, for its row.
  const startingBudget = budgetLeft(budgetEnd);
  if (isBudgetSpent(budgetEnd)) {
    return spentBudgetVerdict(options, {
      inScope,
      outOfScope,
      cache,
      strykerConfig,
    });
  }
  const launch = settlingLaunch(
    strykerLauncher(options, resolveBin, { rung, warn }),
    fileSeams,
  );
  setGatePhase(`mutating ${String(inScope.length)} file(s)`);
  const locked = await launch(mutate, []);
  const texts = await readRunTexts({ readFile, repoRoot }, locked);
  // Stopped before it wrote a report: no verdict to read (#317). A run that
  // wrote one as time ran out is judged on it.
  const isRunCut =
    isStoppedByBudget(locked) && !isStrykerReportJson(texts.reportText);
  const planned = retestPlanOf(texts.reportText, {
    inScope,
    lineRanges,
    cacheBefore,
    options,
    rung,
  });
  const retest = await retestIfRan(locked, {
    ...planned,
    rung,
    firstReport: texts.reportText,
    readFile,
    writeFile,
    removeFile,
    repoRoot,
    warn,
    launch,
    budgetEnd,
  });
  const cut = retest?.cut ?? [];
  options.onMutationRun(
    recordOf(locked, {
      files: inScope.length,
      cache,
      concurrency: concurrencyOf(strykerConfig),
      texts,
      retest: retest?.counts,
      budget: budgetRecord(startingBudget, isRunCut, cut),
      planned,
    }),
  );
  if (isRunCut) {
    return [...outOfScope, ...overBudgetViolations(inScope)];
  }
  if (locked.kind !== 'ran') {
    return [
      ...outOfScope,
      ...noVerdictViolations(locked, { inScope, firstInScope, rung }),
    ];
  }
  const verdict = await strykerRunVerdict(locked.result, {
    readFile,
    repoRoot,
    inScope,
    outOfScope,
    lineRanges,
    cacheExcluded: inScope.filter((file) => !cacheFiles.includes(file)),
    warn,
    rung,
  });
  return [...verdict, ...overBudgetViolations(cut)];
}

/**
Which of a finished run's timeouts to re-test, and whether
`mutationTimeouts.retestLimit` capped them: not on a cold push, ci or verify
run (#379), nor under `--retest-all` (#254).
*/
function retestPlanOf(
  reportText: string,
  run: {
    inScope: string[];
    lineRanges: ReadonlyMap<string, readonly LineRange[]>;
    cacheBefore: string;
    options: AnalyzerOptions;
    rung: Rung;
  },
): Pick<RetestContext, 'plan' | 'limit' | 'cap' | 'reuse'> {
  const limit = run.options.mutationTimeoutRetestLimit ?? 10;
  const isRetestAll = run.options.mutationTimeoutRetestAll === true;
  const reuse = cacheReuse(reportText, run, mutantKeys(run.cacheBefore));
  const cap = retestCap({ retestAll: isRetestAll, rung: run.rung, reuse });
  const plan = planRetest(reportText, {
    inScope: run.inScope,
    lineRanges: run.lineRanges,
    cachedTimeouts: timeoutKeys(run.cacheBefore),
    limit: cap === 'cold' ? Infinity : limit,
    retestAll: isRetestAll,
  });
  return { plan, limit, cap, reuse };
}

/**
What a run the lock left without a verdict reports. One whose lock never let
stryker start: a deferral on a rung that defers, a lock timeout on one that
blocks. One the lock's hold cap stopped (#421): a deferral at stop and
commit, a block at push and ci, filed where an analyzer failure is.
*/
function noVerdictViolations(
  locked: Exclude<LockedRun, { kind: 'ran' }>,
  scope: { inScope: string[]; firstInScope: string; rung: Rung },
): Violation[] {
  if (locked.kind === 'deferred') {
    return scope.inScope.map((file) =>
      mutationDeferredViolation(file, scope.rung, locked.holding),
    );
  }
  if (locked.kind === 'hold-capped') {
    return holdCappedViolations(locked, {
      files: scope.inScope,
      blockOn: 'package.json',
      rung: scope.rung,
    });
  }
  return [
    mutationLockTimeoutViolation(
      scope.firstInScope,
      locked.lock,
      locked.holding,
    ),
  ];
}

/**
Re-test the first run's timeouts (#202), unless stryker did not run: the
lock kept it from running, or it could not be started.
*/
function retestIfRan(
  locked: LockedRun,
  context: RetestContext,
): Promise<RetestResult | undefined> {
  return locked.kind === 'ran' && locked.result.spawnFailed !== true
    ? settleTimeouts(context)
    : Promise.resolve(undefined);
}

/**
A budget spent before stryker could start (#317): nothing is launched, the
row says so, and every file in scope is deferred.
*/
function spentBudgetVerdict(
  options: AnalyzerOptions,
  run: {
    inScope: readonly string[];
    outOfScope: readonly Violation[];
    cache: CacheOutcome;
    strykerConfig: string;
  },
): Violation[] {
  options.onMutationRun({
    ...mutationRunRecord({
      files: run.inScope.length,
      cache: run.cache,
      didRun: false,
      summaryText: '',
      reportText: '',
      budget: { budgetMs: 0, overBudget: 'run' },
    }),
    concurrency: concurrencyOf(run.strykerConfig),
  });
  return [...run.outOfScope, ...overBudgetViolations(run.inScope)];
}

/**
The over-budget deferral of each of `files` (#317).
*/
function overBudgetViolations(files: readonly string[]): Violation[] {
  return files.map((file) => mutationOverBudgetViolation(file));
}

/**
What the row says of a run's budget (#317): the budget it started with,
and what of the run the budget cut, or `undefined` for a run with none.
*/
function budgetRecord(
  startingBudget: number | undefined,
  isRunCut: boolean,
  cut: readonly string[],
): BudgetRecord | undefined {
  if (startingBudget === undefined) {
    return undefined;
  }
  if (isRunCut) {
    return { budgetMs: startingBudget, overBudget: 'run' };
  }
  return cut.length === 0
    ? { budgetMs: startingBudget }
    : { budgetMs: startingBudget, overBudget: 'retest' };
}

/**
What `strykerRunVerdict` reads a finished run against.
*/
interface StrykerRunContext {
  readFile: (filePath: string) => Promise<string>;
  repoRoot: string;
  inScope: string[];
  outOfScope: Violation[];
  /**
  The planned ranges of the files mutated by line range.
  */
  lineRanges: ReadonlyMap<string, readonly LineRange[]>;
  /**
  The in-scope files `applyMutateNegations` kept out of the incremental cache.
  */
  cacheExcluded: string[];
  warn: (line: string) => void;
  /**
  The rung, which decides what an unexamined timeout blocks as.
  */
  rung: Rung;
}

/**
What a `stryker/timeout-unexamined` finding blocks as at `rung` (#254): an
error where the rung measures it again (push, ci), and a warning at commit
and stop, which ask for a measurement they do not take.
*/
function unexaminedSeverity(rung: Rung): Severity {
  return rung === 'push' || rung === 'ci' ? 'error' : 'warn';
}

/**
Says so when stryker mutated a file guardrails had read as negated (#168).

Two readers resolve one `mutate` array: stryker decides what is mutated,
`applyMutateNegations` decides what the incremental cache may hold. When the
second excludes a file the first mutates, that file's verdicts are dropped
before every run and it is re-tested from cold, while the gate still passes.
The drift guard holds the two together for the grammar it knows; this is
what speaks up for a pattern it does not.
*/
function warnOfMutatedExclusions(
  report: string,
  { cacheExcluded, warn }: StrykerRunContext,
): void {
  const mutated = new Set(reportedFiles(report));
  for (const file of cacheExcluded) {
    if (!mutated.has(file)) {
      continue;
    }
    warn(
      `guardrails: stryker mutated ${file}, which guardrails read as ` +
        `excluded by a "!" pattern in the "mutate" array of ` +
        `stryker.conf.json. Its verdicts are not cached, so every run ` +
        `re-tests it from cold. Report the pattern at ` +
        `https://github.com/ddteeter/agentic-guardrails-scaffolding/issues.`,
    );
  }
}

/**
What a stryker run that actually ran amounts to: its report's findings, or
the reason there is no report to read. Split out of `runStryker` so the
lock-and-defer half and the verdict half each stay readable.
*/
async function strykerRunVerdict(
  result: ExecResult,
  context: StrykerRunContext,
): Promise<Violation[]> {
  const { readFile, repoRoot, inScope, outOfScope, lineRanges } = context;
  if (result.spawnFailed === true) {
    // Reported separately as guardrails/analyzer-missing by the caller.
    return [];
  }
  const reportPath = STRYKER_REPORT_PATH;
  // `''` rather than `string | undefined`, so "no file there" and "the file is
  // not a report" reach the one decision below as the same thing. A separate
  // `report !== undefined` guard in front of that decision would be an
  // equivalent mutant — the empty string is not a report either, so both
  // operands answer identically and no test could ever tell them apart.
  let report = '';
  try {
    report = await readFile(path.join(repoRoot, reportPath));
  } catch {
    // Deliberately empty; a missing report is one of the outcomes decided below.
  }
  // Outcome 1: a parseable report means the run reached its reporter, so its
  // findings are the answer no matter what the exit code was -- unless the
  // verdicts in it were never produced by a test run at all.
  if (isStrykerReportJson(report)) {
    warnOfMutatedExclusions(report, context);
    const unrun = unrunSurvivedMutants(report, inScope, lineRanges);
    if (unrun > 0) {
      return [...outOfScope, strykerUnrunMutantsViolation(unrun)];
    }
    return [
      ...outOfScope,
      ...parseStrykerJson(
        report,
        inScope,
        lineRanges,
        unexaminedSeverity(context.rung),
      ),
    ];
  }
  // A kill, checked between outcomes 1 and 2. It sits behind the report because
  // the report is still the better evidence — it is deleted before the run and
  // written from stryker's reporter at the end, so anything parseable there is
  // a completed run's verdict. It sits ahead of everything else because a kill
  // is not an outcome the exit code can describe: a directly-spawned kill
  // reports 0 and would fall all the way through to "stryker exited 0 but its
  // mutation report was not found", which sends a reader hunting for a
  // jsonReporter.fileName that is not what is wrong. It also outranks the
  // zero-mutant reading below: the instrumenter's banner says what stryker
  // found to mutate, never that the run finished.
  if (result.signal !== undefined) {
    return [...outOfScope, analyzerFailedViolation('stryker', result)];
  }
  if (result.code !== 0) {
    return [...outOfScope, ...strykerExitFailure(result)];
  }
  return [...outOfScope, strykerReportMissingViolation(reportPath)];
}

// `Rung` and `RUNG_ORDER` moved to `analyzer-policy.ts`, so `config.ts` can
// parse a rung override without importing this module.

type Scope = 'whole-project' | 'changed-files';

/**
`VerifyOptions` as an analyzer receives them: `runVerify` always listens for
the mutation run, so a runner reports it unconditionally.
*/
type AnalyzerOptions = VerifyOptions & {
  onMutationRun: (record: MutationRunRecord) => void;
  /**
  The analyzers this pass runs for the stack.
  */
  selected?: ReadonlySet<string>;
};

/**
An analyzer as the orchestrator runs it: what selection reads
(`PackAnalyzer`), plus the runner. Exported so a test can build a pack.
*/
export interface Analyzer extends PackAnalyzer {
  tool: string;
  /** npm package providing the binary — named in the missing-analyzer message
  and kept in sync with peerDependencies by a test. */
  /**
  The npm package a consumer installs to provide this tool.
  
  `npm-peers` names `npm`: not an installable dependency, but genuinely the
  binary it shells out to. Keeping this field non-optional is a deliberate
  mutation-testing choice -- an `undefined` guard here produces a provably
  equivalent mutant that cannot be suppressed without also silencing a real
  one on the same line (measured: killed 321 -> 320). The "not a peer
  dependency" fact is recorded in `NON_PACKAGE_PROVIDERS` in
  `test/peer-dependencies.test.ts` instead, where it costs no coverage.
  */
  provider: string;
  minRung: Rung;
  /** Run-trigger: 'changed-files' runs only when the turn changed >=1 TS file
  (and receives the list); 'whole-project' runs whenever the rung is active. */
  scope: Scope;
  /**
  `stack` is the stack this pass is for: a Swift tool needs its root,
  developer directory and pins. The TypeScript runners ignore it.
  */
  run: (
    options: AnalyzerOptions,
    resolveBin: (tool: string) => string,
    files: string[],
    stack: StackConfig,
  ) => Promise<Violation[]>;
}

/** The full analyzer registry, each entry gated by a minimum cadence rung and a
run-trigger scope. Entries run serially in listed order, and that order is
the order violations appear in the aggregated result. Adding an analyzer is
a table entry plus its runner — no branching in `runVerify`.

Still open (deferred once more, now with a measurement in hand): running the
commit-rung entries in parallel under a measured commit-gate budget. */
const ANALYZERS: Analyzer[] = [
  {
    tool: 'eslint',
    provider: 'eslint',
    minRung: 'stop',
    scope: 'changed-files',
    run: runEslint,
  },
  {
    tool: 'tsc',
    provider: 'typescript',
    minRung: 'stop',
    scope: 'changed-files',
    run: runTsc,
  },
  {
    tool: 'knip',
    provider: 'knip',
    minRung: 'commit',
    scope: 'whole-project',
    run: runKnip,
  },
  {
    // `npm` is the binary this analyzer runs, and no repo declares it as a
    // dependency -- so `decideAnalyzer('auto', false)` resolves to
    // run-but-never-report-missing: it runs by default and goes quiet where
    // npm is unavailable, which is what a diagnostic wants.
    tool: 'npm-peers',
    provider: 'npm',
    minRung: 'commit',
    scope: 'whole-project',
    run: runNpmPeers,
  },
  {
    tool: 'dependency-cruiser',
    provider: 'dependency-cruiser',
    minRung: 'commit',
    scope: 'whole-project',
    run: runDepcruise,
  },
  {
    tool: 'stryker',
    provider: '@stryker-mutator/core',
    minRung: 'commit',
    scope: 'changed-files',
    run: runStryker,
  },
  {
    // Default `off` -- see DEFAULT_MODES in analyzer-policy.ts. A clone
    // detector's noise sources are repo-specific, so it is opt-in rather than
    // installed-means-enabled like the five above.
    tool: 'dupes',
    provider: 'fallow',
    minRung: 'commit',
    scope: 'changed-files',
    run: runDupes,
  },
  {
    // Default `off` too -- see DEFAULT_MODES. Separate from `dupes`, though
    // both are fallow, so an adopter can enable either one alone.
    tool: 'complexity',
    provider: 'fallow',
    minRung: 'commit',
    scope: 'changed-files',
    run: runComplexity,
  },
];

/**
The TypeScript pack, built from the table above. The table and its runners
stay in this file (see `packs/typescript.ts` for why); everything else
TypeScript-specific is behind the pack.
*/
const TYPESCRIPT_PACK: StackPack<Analyzer> = typescriptPack(ANALYZERS);

/**
The Swift pack (GR-07). Its table and runners are in
`swift-pack/analyzers.ts`; nothing of it runs unless a `swift` stack is
configured.
*/
const SWIFT_PACK: StackPack<Analyzer> = swiftPack(
  swiftAnalyzers(),
  nodeSwiftSeams,
);

/**
Every pack this version of guardrails-core has. A configured stack whose
pack is not here runs nothing and says so
(`guardrails/stack-unsupported`); every id this version knows has a pack,
so that is reached only by a registry a caller injects.
*/
export function stackPacks(): readonly StackPack<Analyzer>[] {
  return [TYPESCRIPT_PACK, SWIFT_PACK];
}

/** The npm packages a consumer repo must provide. Exported so a test can hold it
against guardrails-core's peerDependencies — an analyzer added without its
declaration would surface as a runtime error instead of an install warning. */
export const ANALYZER_PROVIDERS: readonly string[] = ANALYZERS.map(
  (analyzer) => analyzer.provider,
);

/**
Providers that are NOT installable packages, so no peer dependency can or
should be declared for them — and no caller may tell a consumer to install
them.

`npm-peers` shells out to `npm` itself. Declaring npm as a peer would invite
an installer to materialise the package manager into a consumer's
`node_modules`; leaving the analyzer's `provider` optional instead would put
an `undefined` guard in `selectAnalyzers` whose mutants are provably
equivalent and cannot be silenced without also losing a real one (measured:
killed 321 -> 320). Recording the exception costs no coverage, and
`peer-dependencies.test.ts` failing loudly is what keeps it from growing
silently.

It lives here rather than in that test because `init` needs it too: the
scaffolder warns about analyzers whose provider the repo has not declared,
and `npm-peers` must never appear in that list.
*/
export const NON_PACKAGE_PROVIDERS: ReadonlySet<string> = new Set(['npm']);

/**
A pack's analyzers that are enabled but whose provider the repository did
not declare — so `decideAnalyzer('auto', false)` runs-and-never-reports
them and the run prints `clean (0 violations)` having checked nothing.

`required` is excluded because it is precisely the fix: a missing binary is
then a blocking `guardrails/analyzer-missing`, which can never read as clean.
`off` is excluded because the consumer said so. Only analyzers with an
installable provider are considered — `npm-peers` shells out to `npm`, which
no repo declares and nobody should be told to install.

Computed per call rather than held in a module-level table, deliberately.
Top-level code runs once when the module is imported, which is before any
mutant is switched on -- so a mutation in the expression below would be
unkillable by construction, and would have read as a survivor no test could
ever address. A pack's table is a handful of entries; there is nothing here
worth memoising.
*/
function silentlySkippedIn(
  pack: StackPack<Analyzer>,
  stack: StackConfig,
  analyzers: Readonly<Record<string, AnalyzerMode>>,
  declared: ReadonlySet<string>,
): (readonly [string, string])[] {
  return pack.analyzers
    .filter((analyzer) => !NON_PACKAGE_PROVIDERS.has(analyzer.provider))
    .map((analyzer) => [analyzer.tool, analyzer.provider] as const)
    .filter(([tool, provider]) => {
      const isDeclared = pack.isProviderDeclared(stack, provider, declared);
      return (
        !isDeclared && analyzerMode(analyzers, tool, isDeclared) === 'auto'
      );
    });
}

/**
The TypeScript pack's silently skipped analyzers, for a repository's one
implicit stack: the question `init` asks before any stack is configured.

Lives here rather than in the scaffolder because the warning belongs at every
rung that makes a claim about the repo, not only at the one that wrote the
files. It used to be scaffold-only, which put it everywhere except the
command the adoption guidance names as its exit criterion.
*/
export function silentlySkippedAnalyzers(
  analyzers: Readonly<Record<string, AnalyzerMode>>,
  declared: ReadonlySet<string>,
): readonly (readonly [string, string])[] {
  return silentlySkippedIn(
    TYPESCRIPT_PACK,
    implicitStack(),
    analyzers,
    declared,
  );
}

/**
Says the thing a silent skip cannot say for itself. The failure this exists
for looks like success: a repo that never installed eslint gets a green
`verify` and a gate that checks almost nothing, which is worse than no gate
because it teaches everyone to trust it.

Names both halves — the tool a consumer configures and the package they
install — and both fixes, since either is legitimate: install it, or say
`required` and let the absence block.

It also names `init --apply`, because installing the provider is only half of
what an analyzer needs. `init` seeds a starter config ONLY for an analyzer
the repo already declares (`seedOnceEntries` gates on `analyzerAsked`), which
is deliberate — a seed-once file written for a tool nobody asked for is one
`init` can never clean up. The consequence is that a bare greenfield
`init --apply` writes no `knip.json`, `stryker.conf.json` or
`.dependency-cruiser.cjs`, and the adopter who installs those tools next
meets `analyzer-failed` from dependency-cruiser with upstream's own
`npx dependency-cruiser --init` attached — advice that writes a DIFFERENT
config than the seed. Measured on a real greenfield adoption. The gating
stays; this is the pointer it was missing, and it prints from `verify` and
every enforcing rung, not only from `init`.
*/
export function silentSkipWarning(
  silent: readonly (readonly [string, string])[],
): string {
  const named = silent
    .map(([tool, provider]) => `${tool} (needs ${provider})`)
    .join(', ');
  return (
    `these analyzers are enabled but their provider package is not in ` +
    `package.json, so each is skipped and verify reports clean without ` +
    `running it: ${named}. Install the ones you want, then re-run ` +
    `\`${LAUNCHER} init --apply\` to seed the starter config each one needs. ` +
    `Or set them "required" in guardrails.config.json so a missing one blocks ` +
    `instead.`
  );
}

/** The valid keys of `guardrails.config.json`'s `analyzers` block. Exported so
`runVerify` can flag an unrecognised key rather than let a typo silently
leave an analyzer running that the author believes disabled. */
export const ANALYZER_TOOLS: readonly string[] = ANALYZERS.map(
  (analyzer) => analyzer.tool,
);

function unknownAnalyzerViolations(
  analyzers: Readonly<Record<string, AnalyzerMode>>,
  packs: readonly StackPack<Analyzer>[],
): Violation[] {
  // Every pack's names, whether or not a stack of that pack is configured:
  // analyzer names are unique across packs, so one block serves them all.
  const known = packs.flatMap((pack) =>
    pack.analyzers.map((analyzer) => analyzer.tool),
  );
  return Object.keys(analyzers)
    .filter((key) => !known.includes(key))
    .map((key) => ({
      ruleId: 'guardrails/analyzer-unknown',
      file: 'guardrails.config.json',
      message:
        `"${key}" in the "analyzers" block is not a known analyzer, so the ` +
        `entry has no effect. Known analyzers: ${known.join(', ')}. ` +
        `Check for a typo: whatever you meant this entry to do — turn an ` +
        `analyzer off, or require it — did not happen.`,
      severity: 'warn' as const,
      fixable: false,
      tool: 'guardrails',
    }));
}

/**
Each `until` below the floor of the analyzer it caps (#182): the floor the
repository set with `rung`, or else the table's. An error rather than a
warning, because the author asked for a cap and got none: the analyzer
runs uncapped, at every rung from its floor. A ceiling on an analyzer no
pack has caps nothing, and is not reported here.
*/
function ceilingBelowFloorViolations(
  options: Pick<VerifyOptions, 'analyzerRungs' | 'analyzerCeilings'>,
  packs: readonly StackPack<Analyzer>[],
): Violation[] {
  const floors = new Map(
    packs.flatMap((pack) =>
      pack.analyzers.map((analyzer) => [analyzer.tool, analyzer.minRung]),
    ),
  );
  return Object.entries(options.analyzerCeilings ?? {})
    .map(([tool, ceiling]) => ({
      tool,
      ceiling,
      floor: options.analyzerRungs?.[tool] ?? floors.get(tool) ?? 'stop',
    }))
    .filter(({ ceiling, floor }) => isBelowFloor(ceiling, floor))
    .map(({ tool, ceiling, floor }) => ({
      ruleId: 'guardrails/analyzer-ceiling-below-floor',
      file: CONFIG_FILE_NAME,
      message:
        `"${tool}" in the "analyzers" block has "until": "${ceiling}", ` +
        `below "${floor}", the rung it starts at, so it would run at no ` +
        `rung. The ceiling is ignored and ${tool} runs at "${floor}" and ` +
        `every rung above it. Set "until" to "${floor}" or above, or ` +
        `remove it; to stop running ${tool}, set it "off".`,
      severity: 'error' as const,
      fixable: false,
      tool: 'guardrails',
    }));
}

/**
A guard that could not RUN must never look like a guard that passed. Exit code
cannot carry that distinction — eslint exits 1 on findings, tsc on type errors
— so `spawnExec` flags the could-not-start case and this wrapper records which
commands hit it. Whether a failure becomes a violation is the opt-in policy's
call — see `analyzer-policy.ts`.
*/
export function trackSpawnFailures(exec: Exec): {
  exec: Exec;
  failures: string[];
} {
  const failures: string[] = [];
  const tracked: Exec = async (command, args, execOptions) => {
    const result = await exec(command, args, execOptions);
    if (result.spawnFailed === true) {
      failures.push(command);
    }
    return result;
  };
  return { exec: tracked, failures };
}

/**
`installHint` is the command that installs the tool, as its pack words it.
*/
export function missingToolViolation(
  tool: string,
  installHint: string,
): Violation {
  return {
    ruleId: 'guardrails/analyzer-missing',
    file: 'package.json',
    message:
      `${tool} could not be started — it is not installed in this repo, so its ` +
      `checks did NOT run. Install it: ${installHint}. ` +
      `A missing analyzer is a failed gate, not a clean one.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
The configured base branch resolves to nothing — neither locally nor as
`origin/<branch>`. Every diff-scoped analyzer would otherwise be skipped for
want of a changed-file list, and the run would read clean.
*/
function unresolvableBaseViolation(baseBranch: string): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: 'package.json',
    message:
      `base branch "${baseBranch}" could not be resolved, as itself or as ` +
      `"origin/${baseBranch}", so the changed-file set is unknown and every ` +
      `diff-scoped check was SKIPPED. Check \`baseBranch\` in ` +
      `guardrails.config.json, and in CI make sure the base branch is fetched ` +
      `(actions/checkout with fetch-depth: 0). An unknown diff is a failed ` +
      `gate, not a clean one.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

interface SelectedAnalyzer {
  analyzer: Analyzer;
  /**
  The provider package to name if this analyzer fails to spawn, or
  `undefined` when its absence is a deliberate opt-out rather than an error.
  
  Carrying the package here rather than a boolean keeps the two facts that
  must agree -- "report this as missing" and "there IS a package to name" --
  in a single value. A separate boolean would need a redundant re-check of
  `analyzer.provider` at the call site, on a branch no input could reach.
  */
  missingProvider: string | undefined;
}

/**
The inputs `selectAnalyzers` decides from, named for callers outside it.
*/
export interface AnalyzerSelection {
  analyzers: Readonly<Record<string, AnalyzerMode>>;
  analyzerRungs: Readonly<Record<string, Rung>>;
  /**
  Per-analyzer ceilings — see `VerifyOptions.analyzerCeilings`.
  */
  analyzerCeilings: Readonly<Record<string, Rung>>;
  declared: ReadonlySet<string>;
  profile: Rung;
  hasChangedFiles: boolean;
}

/**
One stack's selection: whose table, and whether its whole-project half runs.
*/
interface StackSelection extends AnalyzerSelection {
  pack: StackPack<Analyzer>;
  stack: StackConfig;
  /**
  Whether the stack's whole-project analyzers run on this pass: at ci
  always; below it, when the stack's `wholeProjectTrigger` is `always` or
  the stack owns a changed file.
  */
  runsWholeProject: boolean;
}

/**
Why `analyzer` does not run this pass, or `undefined` when it does: the
first of the opt-in policy, the cadence rung, its ceiling and the trigger
that says no.
*/
function skipReason(
  analyzer: Analyzer,
  selection: StackSelection,
  decision: AnalyzerDecision,
): SkipReason | undefined {
  if (!decision.run) {
    return 'off';
  }
  // The consumer's override REPLACES the table's floor when present — see
  // `VerifyOptions.analyzerRungs`.
  const rung = selection.analyzerRungs[analyzer.tool] ?? analyzer.minRung;
  if (RUNG_ORDER[selection.profile] < RUNG_ORDER[rung]) {
    return 'rung';
  }
  // An uncapped analyzer's ceiling is the top rung, which nothing is above.
  const ceiling = selection.analyzerCeilings[analyzer.tool] ?? 'ci';
  if (
    RUNG_ORDER[selection.profile] > RUNG_ORDER[ceiling] &&
    !isBelowFloor(ceiling, rung)
  ) {
    return 'ceiling';
  }
  if (analyzer.scope === 'changed-files') {
    return selection.hasChangedFiles ? undefined : 'no-files';
  }
  return selection.runsWholeProject ? undefined : 'no-trigger';
}

/**
Which of a stack's analyzers run this pass, and whether each one's absence
is an error; and the ones that do not, each with why (#284). Pure: the
opt-in policy, the cadence rung, and the two triggers are all decisions, so
they are made here and `runVerify` is left with the I/O.
*/
export function selectAnalyzers(selection: StackSelection): {
  selected: SelectedAnalyzer[];
  skipped: AnalyzerSkip[];
} {
  const selected: SelectedAnalyzer[] = [];
  const skipped: AnalyzerSkip[] = [];
  for (const analyzer of selection.pack.analyzers) {
    const isDeclared = selection.pack.isProviderDeclared(
      selection.stack,
      analyzer.provider,
      selection.declared,
    );
    const decision = decideAnalyzer(
      analyzerMode(selection.analyzers, analyzer.tool, isDeclared),
      isDeclared,
    );
    const why = skipReason(analyzer, selection, decision);
    if (why === undefined) {
      // `analyzer.provider` is already `string | undefined`, so a
      // provider-less analyzer lands on `undefined` here without a second
      // guard -- and the call site's `!== undefined` check then skips it for
      // free.
      selected.push({
        analyzer,
        missingProvider: decision.reportMissing ? analyzer.provider : undefined,
      });
    } else {
      skipped.push({ tool: analyzer.tool, provider: analyzer.provider, why });
    }
  }
  return { selected, skipped };
}

/**
Would `runVerify` run `tool` on this pass, in a repository with no stacks
configured? A view over `selectAnalyzers` rather than a second copy of its
rules, so a caller deciding something ahead of the run (the pre-push lock
probe) cannot disagree with the run itself.
*/
export function isAnalyzerSelected(
  tool: string,
  selection: AnalyzerSelection,
): boolean {
  return selectAnalyzers({
    ...selection,
    pack: TYPESCRIPT_PACK,
    stack: implicitStack(),
    runsWholeProject: true,
  }).selected.some(({ analyzer }) => analyzer.tool === tool);
}

/**
A configured stack whose pack this version does not have. An error: a
stack that was asked for and ran nothing must not read as a pass, the same
rule a missing analyzer is held to. (The diff auditor is keyed by file
extension, not by stack, so the stack's files are still audited.)
*/
function unsupportedStackViolation(stack: StackConfig): Violation {
  return {
    ruleId: 'guardrails/stack-unsupported',
    file: CONFIG_FILE_NAME,
    message:
      `the "${stack.pack}" stack at "${stack.root}" is configured, but this ` +
      `version of guardrails-core has no ${stack.pack} pack, so none of its ` +
      `analyzers ran. The diff auditor still reads its files. Upgrade ` +
      `guardrails-core to a version that ships the pack, or remove the entry ` +
      `until then. A stack that ran nothing is a failed gate, not a clean one.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
Something in `stacks` the config parser could not read: an entry it
dropped, or a key of a kept entry it dropped. An error, because what was
dropped is checked by nothing: an entry whose `pack` is misspelt gates none
of its files (the TypeScript stack beside it excludes them), and a tool
whose pin is not a version does not run. Said on stderr alone it read as a
pass at every rung.
*/
export function malformedStackViolation(problem: string): Violation {
  return {
    ruleId: 'guardrails/stack-malformed',
    file: CONFIG_FILE_NAME,
    message:
      `${problem}. What "stacks" says and the gate cannot read is checked ` +
      `by nothing, so this is a failed gate, not a warning. Correct the ` +
      `entry in guardrails.config.json.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
`--stack=<id>` named a pack no configured stack uses. An error, because the
alternative is a job that selects nothing and reads clean for ever: the
macOS job of a repository whose Swift stack was deleted from the config.
*/
function unmatchedStackViolation(selected: string): Violation {
  return {
    ruleId: 'guardrails/stack-unmatched',
    file: CONFIG_FILE_NAME,
    message:
      `--stack=${selected} selects no stack: no entry of "stacks" in ` +
      `guardrails.config.json has "pack": "${selected}", so no analyzer ran. ` +
      `Add the stack, or drop the flag. A run that checked nothing is a ` +
      `failed gate, not a clean one.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
A stack this run selected, with the pack that gates it.
*/
interface RunnableStack {
  stack: StackConfig;
  pack: StackPack<Analyzer>;
}

/**
A staged file whose content on disk is not what is staged.

The commit rung takes its file list from the index and then every analyzer
reads the file from disk, so such a file is judged on content the commit
does not hold: staged half-way with `git add -p`, or edited while the gate
was running. An error, and nothing softer: the alternative is a pass about
some other content than the one being committed. Found by dogfooding (a
staged clone pair passed the commit gate because the working copy had been
edited meanwhile; plan.md, "Roadmap: fixer-loop hardening").
*/
function stagedDiffersViolation(file: string): Violation {
  return {
    ruleId: STAGED_DIFFERS_RULE,
    file,
    message:
      `${file} is staged, and the file on disk has changes that are not ` +
      `staged. The gate reads files from disk, so it would be judging ` +
      `content this commit does not hold. Stage the rest (\`git add ` +
      `${file}\`) or set it aside (\`git stash --keep-index\`), then ` +
      `commit again.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
The staged files that differ on disk, each as a violation; or git's own
failure, when it cannot say. `git ls-files --modified` lists the tracked
files whose working copy differs from the index, a deleted one included.
*/
async function stagedFilesEditedOnDisk(
  options: VerifyOptions,
  staged: readonly string[],
): Promise<Violation[]> {
  const modified = await options.exec('git', ['ls-files', '--modified'], {
    cwd: options.repoRoot,
  });
  return didGitCallFail(modified)
    ? [analyzerFailedViolation('git', modified)]
    : parseFileList(modified.stdout)
        .filter((file) => staged.includes(file))
        .map((file) => stagedDiffersViolation(file));
}

/**
A file the open fix loop added (#287) that the commit does not hold as it
is on disk. Filed under the staged-differs rule so the commit pointer's
`git add` line names it.
*/
function loopFileOffIndexViolation(file: string): Violation {
  return {
    ruleId: STAGED_DIFFERS_RULE,
    file,
    message:
      `${file} was created or added to by this fix loop, and the commit ` +
      `does not hold it as it is on disk: it is untracked, or has changes ` +
      `that are not staged. Without it the commit could land code that ` +
      `needs a file it does not contain. Stage it (\`git add ${file}\`), ` +
      `then commit again.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
The open fix loop's files (#287) that are untracked or differ from the
index, each as a violation; or git's own failure, when it cannot say. A
file deleted since is not listed by git, unless the index still holds it.
*/
async function loopFilesOffIndex(options: VerifyOptions): Promise<Violation[]> {
  const files = options.loopFiles ?? [];
  if (files.length === 0) {
    return [];
  }
  const listed = await options.exec(
    'git',
    [
      'ls-files',
      '--modified',
      '--others',
      '--exclude-standard',
      '--',
      ...files,
    ],
    { cwd: options.repoRoot },
  );
  return didGitCallFail(listed)
    ? [analyzerFailedViolation('git', listed)]
    : [...new Set(parseFileList(listed.stdout))].map((file) =>
        loopFileOffIndexViolation(file),
      );
}

/**
What the commit's index does not hold as it is on disk: staged files that
differ, then the loop's files that are not staged, each file once.
*/
async function offIndexViolations(
  options: VerifyOptions,
  staged: readonly string[],
): Promise<Violation[]> {
  const differs = await stagedFilesEditedOnDisk(options, staged);
  const named = new Set(differs.map((violation) => violation.file));
  const loop = await loopFilesOffIndex(options);
  return [
    ...differs,
    ...loop.filter((violation) => !named.has(violation.file)),
  ];
}

/**
`run`'s findings, with the commit rung's guard around it: at that rung a
staged file that differs on disk refuses the commit before any analyzer is
spawned, and one that comes to differ while they run refuses it after. The
push and ci rungs judge the branch as it stands on disk, so there is
nothing to guard.
*/
async function withStagedGuard(
  options: VerifyOptions,
  staged: readonly string[],
  run: () => Promise<Violation[]>,
): Promise<Violation[]> {
  // Nothing staged (or git could not list it, which is already reported)
  // and no file the fix loop added: there is no content to compare the disk
  // with. A run that names
  // working-tree files asked to judge the disk, so there is nothing to guard.
  if (
    options.changedScope !== 'staged' ||
    options.workingTreeFiles !== undefined ||
    staged.length + (options.loopFiles?.length ?? 0) === 0
  ) {
    return run();
  }
  const before = await offIndexViolations(options, staged);
  if (before.length > 0) {
    return before;
  }
  const found = await run();
  return [...found, ...(await offIndexViolations(options, staged))];
}

/**
Which stacks this run gates: those whose pack `only` names (all of them
when it names none), each with its pack. A stack whose pack this version
does not have is reported, and so is an `only` that matches no stack.
*/
function selectStacks(
  stacks: readonly StackConfig[],
  packs: readonly StackPack<Analyzer>[],
  only: string | undefined,
): { runnable: RunnableStack[]; violations: Violation[] } {
  const selected =
    only === undefined ? stacks : stacks.filter((stack) => stack.pack === only);
  const runnable: RunnableStack[] = [];
  const violations: Violation[] = [];
  for (const stack of selected) {
    const pack = packOf(packs, stack);
    if (pack === undefined) {
      violations.push(unsupportedStackViolation(stack));
    } else {
      runnable.push({ stack, pack });
    }
  }
  if (only !== undefined && selected.length === 0) {
    violations.push(unmatchedStackViolation(only));
  }
  return { runnable, violations };
}

/**
What one stack's analyzers are run with: the same for every stack of a run.
*/
interface StackPass {
  options: AnalyzerOptions;
  resolveBin: (tool: string) => string;
  /**
  Commands that could not be started so far, appended to as analyzers run.
  */
  failures: readonly string[];
  /**
  Every changed file of the rung, whatever its stack.
  */
  changed: readonly string[];
  stacks: readonly StackConfig[];
  analyzers: Readonly<Record<string, AnalyzerMode>>;
  declared: ReadonlySet<string>;
  profile: Rung;
  now: () => number;
}

/**
Run one stack's selected analyzers, in table order, over the stack's own
share of the change set: the files it owns that its pack calls source or
config. An analyzer that could not be started is reported in its pack's
words when the repository asked for it.
*/
async function runStack(
  { stack, pack }: RunnableStack,
  pass: StackPass,
): Promise<{ violations: Violation[] } & AnalyzersPart> {
  const owned = pass.changed.filter(
    (file) => stackOf(file, pass.stacks) === stack,
  );
  const files = owned.filter(
    (file) =>
      pack.isSourceFile(file) ||
      pack.isConfigFile(file) ||
      pack.isBuildInput?.(file) === true,
  );
  const { selected, skipped } = selectAnalyzers({
    pack,
    stack,
    analyzers: pass.analyzers,
    analyzerRungs: pass.options.analyzerRungs ?? {},
    analyzerCeilings: pass.options.analyzerCeilings ?? {},
    declared: pass.declared,
    profile: pass.profile,
    hasChangedFiles: files.length > 0,
    runsWholeProject:
      pass.profile === 'ci' ||
      stack.wholeProjectTrigger === 'always' ||
      owned.length > 0,
  });
  const violations: Violation[] = [];
  const ran: AnalyzerRun[] = [];
  const options = {
    ...pass.options,
    selected: new Set(selected.map(({ analyzer }) => analyzer.tool)),
  };
  for (const { analyzer, missingProvider } of selected) {
    setGatePhase(`running ${analyzer.tool}`);
    const before = pass.failures.length;
    const started = pass.now();
    violations.push(
      ...(await analyzer.run(options, pass.resolveBin, files, stack)),
    );
    const name = { tool: analyzer.tool, provider: analyzer.provider };
    const isUnstarted = pass.failures.length > before;
    if (isUnstarted) {
      if (missingProvider === undefined) {
        // Not asked for, and not there: it ran nothing and said nothing, so
        // the row says it was skipped (#284).
        skipped.push({ ...name, why: 'undeclared' });
        continue;
      }
      // Asked for: reported missing, and counted as run.
      violations.push(
        missingToolViolation(analyzer.tool, pack.installHint(missingProvider)),
      );
    }
    ran.push({ ...name, ms: Math.round(pass.now() - started) });
  }
  return { violations, ran, skipped };
}

/**
`violations`, each marked with the pack it came from. Applied only for a
repository that configured `stacks`: one that did not gets each violation
exactly as the analyzer returned it, as it always has.
*/
function stampedWith(
  violations: readonly Violation[],
  stack: StackConfig,
): Violation[] {
  return violations.map((violation) => ({ ...violation, stack: stack.pack }));
}

export async function runVerify(options: VerifyOptions): Promise<VerifyResult> {
  const { exec, failures } = trackSpawnFailures(options.exec);
  let mutationRun: MutationRunRecord | undefined;
  const tracked: AnalyzerOptions = {
    ...options,
    exec,
    onMutationRun: (record) => {
      mutationRun = record;
      options.onMutationRun?.(record);
    },
  };
  const { files: discovered, violations: gitViolations } =
    await changedFiles(tracked);
  const changed = [
    ...new Set([...discovered, ...(options.workingTreeFiles ?? [])]),
  ];
  const resolveBin = options.resolveBin ?? ((tool) => tool);
  const profile = options.profile ?? 'stop';

  const violations: Violation[] = [...gitViolations];
  // git failing to start is catastrophic and was equally silent: no changed
  // files means every diff-scoped analyzer is skipped, and the gate passes.
  if (failures.length > 0) {
    violations.push(missingToolViolation('git', npmInstallHint('git')));
  }
  const analyzers = options.analyzers ?? {};
  // KNOWN LIMIT: only the repo ROOT's package.json is read. A monorepo that
  // declares its analyzer dependencies in member packages rather than at the
  // root has an empty declared set, so every analyzer is `auto`+undeclared and
  // a broken install degrades silently — the very failure the declared-provider
  // rule exists to prevent, in a layout this project supports. Workaround: name
  // the analyzer `"required"` in guardrails.config.json, which states the
  // dependency explicitly and restores the hard `analyzer-missing` error.
  // Enumerating workspace members instead is a design decision, not a cleanup;
  // it is recorded in plan.md's "Roadmap: analyzer opt-in" section.
  const declared =
    options.declaredProviders ??
    declaredProviders(
      readJsonFile(path.join(options.repoRoot, 'package.json')).parsed,
    );
  const packs = options.packs ?? stackPacks();
  const stacks = options.stacks ?? implicitStacks();
  violations.push(
    ...unknownAnalyzerViolations(analyzers, packs),
    ...ceilingBelowFloorViolations(options, packs),
  );
  // The sanction-integrity check (#103). File reads only -- no git, no base
  // revision, no analyzer spawn -- so it runs on EVERY rung that reaches this
  // function (Stop, commit, push, ci and `npm run verify` alike) rather than
  // only in CI, where a stale count used to surface an hour downstream. It is
  // deliberately not gated on `files.length`: the drift is a property of the
  // checked-in policy file, not of this run's change set.
  const readSource = options.readSource ?? repoSourceReader(options.repoRoot);
  const integrity = sanctionIntegrity(readSource(CONFIG_FILE_NAME), readSource);
  // With them, the import counts of a Swift stack, for the same reason: two
  // file reads say whether a rule was deleted from the stack's import
  // rules, which no diff shows as an added line.
  violations.push(
    ...toIntegrityViolations(integrity, CONFIG_FILE_NAME),
    ...toImportCountViolations(
      importCountDrift(stacks, readSource),
      CONFIG_FILE_NAME,
    ),
  );

  const selection = selectStacks(stacks, packs, options.stack);
  violations.push(
    ...(options.stackProblems ?? []).map((problem) =>
      malformedStackViolation(problem),
    ),
    ...selection.violations,
  );
  const pass: StackPass = {
    options: tracked,
    resolveBin,
    failures,
    changed,
    stacks,
    analyzers,
    declared,
    profile,
    now: options.now ?? (() => performance.now()),
  };
  const checked: AnalyzersPart = { ran: [], skipped: [] };
  violations.push(
    ...(await withStagedGuard(options, changed, async () => {
      const found: Violation[] = [];
      for (const entry of selection.runnable) {
        const fromStack = await runStack(entry, pass);
        checked.ran.push(...fromStack.ran);
        checked.skipped.push(...fromStack.skipped);
        found.push(
          ...(options.stacks === undefined
            ? fromStack.violations
            : stampedWith(fromStack.violations, entry.stack)),
        );
      }
      return found;
    })),
  );
  // A nested worktree is a whole second checkout of this repository, and every
  // analyzer that walks the tree reports it. Filtering HERE rather than inside
  // each adapter means one rule covers all of them -- including any analyzer
  // added later, which would otherwise have to remember to opt in.
  //
  // `options.exec`, not the `tracked` wrapper: a spawn failure recorded there
  // becomes a `guardrails/analyzer-missing` violation for git, which
  // `changedTypeScriptFiles` already reports. Routing this call through it
  // would report a missing git twice.
  // Filtering unconditionally rather than short-circuiting on an empty list:
  // with no nested worktrees the predicate is false for every violation, so a
  // fast path would only save one array copy while adding a branch no test can
  // distinguish.
  const nested = await nestedWorktreePaths(options.exec, options.repoRoot);
  const scoped = violations.filter(
    (violation) => !isInsideNestedWorktree(violation.file, nested),
  );

  // Attribution is per-file, so it happens here rather than inside any adapter.
  // Each file is asked of the pack whose stack owns it. A pack's resolver is
  // built once per run, the first time one of its files is asked about: it
  // reads the filesystem at construction and is pure thereafter.
  const ownerOf = perPack(stacks, packs, (pack, stack) =>
    pack.ownerOf({ repoRoot: options.repoRoot, stack }),
  );
  return {
    violations: withPackages(scoped, ownerOf),
    skippedAnalyzers: selection.runnable.flatMap(({ stack, pack }) =>
      silentlySkippedIn(pack, stack, analyzers, declared),
    ),
    cappedAnalyzers: checked.skipped
      .filter((skip) => skip.why === 'ceiling')
      .map((skip) => skip.tool),
    ...(mutationRun !== undefined && { mutationRun }),
    analyzers: checked,
  };
}
