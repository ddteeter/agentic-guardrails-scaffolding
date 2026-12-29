/**
Command logic for the `guardrails` CLI, with all process I/O injected as
`CliDependencies` so every subcommand is unit-testable without spawning a process.
`cli.ts` is a thin bootstrap that supplies the real dependencies.
*/

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { auditDiff, type AuditFinding } from './audit.js';
import {
  BASE_ENVIRONMENT_VARIABLE,
  type BaseReferenceCache,
  type EffectiveBase,
  resolveEffectiveBase,
} from './base-reference.js';
import { runAutofix } from './autofix.js';
import { formatDecisionReport, summarizeDecisions } from './decision-log.js';
import {
  formatRefusalReport,
  type RefusalKind,
  refusalRecord,
  summarizeRefusals,
} from './refusal-log.js';
import { addedSuppressions } from './edit-suppressions.js';
import { isHelpRequest, flagProblem } from './command-flags.js';
import {
  CONFIG_FILE_NAME,
  type FixerTool,
  loadConfig,
  type RepoConfig,
  type SanctionedFile,
  parseSanctionsJson,
  parseStacksJson,
  readConfigText,
  seedSettingsOf,
  toGateConfig,
} from './config.js';
import { type Exec, terminateChildren } from './exec.js';
import {
  runCommitGate,
  runStopGate,
  unreadableDiffMessage,
  type CommitDelegation,
  type CommitDirect,
  type CommitGateOptions,
  type FixersInFlight,
} from './gate.js';
import {
  cloneReshapedPointer,
  type GateDecision,
  leaseWaitNote,
  ruleBreakdown,
  structuralHandBackPointer,
} from './gate-decision.js';
import { findGitRoot, resolveRepoRoot } from './repo-root.js';
import { isFixerAgentMissing, unbuiltFixerAgents } from './fixer-agents.js';
import { repoSourceReader } from './repo-source.js';
import {
  formatGrantReport,
  newlyGrantedFixerTools,
  newlySanctioned,
  newlySanctionedFiles,
  type SanctionCountDrift,
  type SanctionGrant,
  sanctionIntegrity,
  type SanctionPlacementIssue,
  toMalformedViolations,
} from './sanctions.js';
import {
  findingsFromManifest,
  proposeSanctions,
  type SanctionDerivation,
  type SanctionProposalContext,
} from './sanction-proposal.js';
import {
  type CloneDerivation,
  formatSanctionReport,
  namedGroups,
  proposeCloneSanctions,
  withoutCloneReport,
} from './clone-sanction.js';
import {
  FALLOW_DUPES_ARGS,
  parseFallowCloneGroups,
} from './verify/fallow-adapter.js';
import { readJsonFile } from './json-file.js';
import { isRecord } from './is-record.js';
import { FIXER_CHECK_COMMAND, fixerCheckNote } from './fixer-check-line.js';
import {
  type FixerCommand,
  isFixerReadLine,
  parseFixerCommand,
} from './fixer-command.js';
import { runFixerCheck } from './fixer-check.js';
import {
  type FixerReadRequest,
  type FixerReadResult,
  runList,
  runRead,
  runSearch,
} from './fixer-read.js';
import {
  type Dialect,
  formatCopilotStopOutput,
  formatPreToolUseContext,
  formatPreToolUseDeny,
  formatStopHookOutput,
  hookFilePaths,
  type HookInput,
  parseHookInput,
  resolveLocalBin,
} from './hook-io.js';
import { detect } from './scaffold/detect.js';
import {
  claudeSkillEntries,
  guidanceEntries,
  legacyFingerprints,
  guidanceRoot,
} from './scaffold/templates.js';
import { parseManifest, MANIFEST_PATH } from './scaffold/manifest.js';
import { staleArtifacts } from './scaffold/staleness.js';
import {
  foreignHooksPath,
  foreignHooksPathWarning,
  HOOKS_DIRECTORY,
} from './scaffold/hooks-path.js';
import { initCommand } from './scaffold/init.js';
import {
  LOCK_TIMEOUT_EXIT,
  lockStatus,
  lockWaitInProgress,
  MUTATION_LOCK_TIMEOUT_RULE,
  machineLock,
} from './mutation-lock.js';
import { foregroundWait, foregroundWaitDenial } from './foreground-wait.js';
import { LAUNCHER } from './launcher.js';
import {
  isStrangerPackageRun,
  STRANGER_PACKAGE_DENIAL,
} from './stranger-package.js';
import {
  GIT_GLOBAL_OPTIONS,
  hasHookBypass,
  isAssembledBypass,
  isBypassingGit,
  isBypassOutOfReach,
} from './hook-bypass.js';
import {
  HOOK_DEADLINE_VARIABLE,
  hookDeadline,
  mutationBudgetEnd,
} from './hook-deadline.js';
import { codexRun } from './codex-run.js';
import { lockCommand } from './command-lock.js';
import { commandTarget } from './command-target.js';
import {
  isPushGatedByHook,
  pushTreeProblem,
  PUSH_GATE_ARGS,
} from './push-hook.js';
import {
  COMMAND_START,
  withoutQuotedHeredocBodies,
  withoutInertStrings,
} from './shell-command.js';
import { judgeAddOnlyGrant, recordAdditions } from './add-only-grant.js';
import { formatLoopAdditionsReport } from './loop-additions.js';
import {
  collectSessionScope,
  isWithinRepo,
  manifestRung,
  type SessionScope,
} from './scope.js';
import {
  appendRefusal,
  baseReferenceCache,
  checkoutOfManifest,
  deleteSession,
  isAgentIdentityReported,
  loadLeases,
  loadRecurrence,
  loadSession,
  manifestFile,
  markAgentIdentityReported,
  readDecisions,
  readRefusals,
  saveLeases,
  shipStatusFile,
  stateDirectory,
  sweepStale,
} from './state-store.js';
import {
  isLinkedWorktreeOf,
  liveEditedWorktrees,
  recordEditedWorktrees,
} from './session-worktrees.js';
import {
  type PreflightRun,
  preflightErrorLine,
  preflightFailedLine,
  runPreflight,
} from './preflight.js';
import {
  type PushGate,
  ship,
  SHIP_POINTER_MARKER,
  shipSummary,
  writeShipStatus,
} from './ship.js';
import {
  type FixerLease,
  findHonouredWait,
  type LeaseOverlap,
  fixerEvent,
  withHeartbeat,
  withReport,
  withWait,
} from './state.js';
import {
  advisoryViolations,
  blockingViolations,
  DUPLICATION_RULE,
  hasErrors,
  isViolation,
  MUTATION_DEFERRED_RULE,
  STAGED_DIFFERS_RULE,
  type Violation,
} from './violation.js';
import type { Rung } from './verify/analyzer-policy.js';
import {
  holdCapDeferralClause,
  OVER_BUDGET_MARKER,
} from './verify/lock-violations.js';
import { clearGatePhase, currentGatePhase } from './gate-phase.js';
import { logAbandonedGate } from './gate-run-log.js';
import { realPathIfPresent, textIfPresent } from './open-once.js';
import {
  runVerify,
  silentSkipWarning,
  writeMutationFingerprint,
} from './verify/index.js';
import { STACK_PACK_IDS, isStackPackId } from './packs/stacks.js';
import { parseRuns, runLogPath } from './run-log.js';
import { formatStats, parseSince, summarizeRuns } from './run-stats.js';
import { nestedWorktreePaths, resolveBaseReference } from './verify/git.js';
import { swiftMutateAll } from './swift-mutate-all.js';
import { recordWholeRun } from './swift-mutate-record.js';
import { swiftMutate } from './swift-mutate/run.js';
import {
  type ImportCountDrift,
  importCountDrift,
} from './swift-pack/import-counts.js';
import { stackChangeReport } from './swift-pack/stack-changes.js';

export interface CliDependencies {
  exec: Exec;
  readStdin: () => Promise<string>;
  cwd: string;
  /**
  Where this CLI was resolved from, as a filesystem path. Injected rather
  than read from `import.meta.url` here so the check has a test seam.
  Optional because `cli.ts` — the only real caller — must stay a
  logic-free wire kept out of the mutation gate's diff scope: any change to
  it charges that file's entire (currently zero) mutation coverage to
  whatever diff touches it. `outsideRepoMessage` falls back to reading
  `import.meta.url` itself, from inside `cli-core.ts`, which is already
  fully covered.
  */
  selfPath?: string;
  /**
  The process environment, injected for the same reason as `selfPath`: so
  the session-root lookup (`sessionCwd`) has a seam. Falls back to
  `process.env`, read here rather than in the logic-free `cli.ts`.
  */
  env?: NodeJS.ProcessEnv;
  /**
  Stop every analyzer still running; defaults to `terminateChildren`. A seam
  for the hook deadline, whose real effect is on processes a test cannot
  afford to start.
  */
  terminate?: () => number;
  /**
  End the process; defaults to `process.exit`. The hook deadline's way out of
  a gate that is still pending.
  */
  exit?: (code: number) => void;
  /**
  Who a mutation-lock wait in progress is waiting on; defaults to
  `lockWaitInProgress`. Read when the hook deadline gives up on a gate.
  */
  lockWait?: () => string | undefined;
  /**
  What the gate said it was doing; defaults to `currentGatePhase`. Read when
  the hook deadline gives up on a gate (#317).
  */
  gatePhase?: () => string | undefined;
  /**
  When this process started, epoch milliseconds: what a hook gate's deadline
  counts from (#317). Defaults to `performance.timeOrigin`, read here rather
  than in the logic-free `cli.ts`. A seam because a test runner's worker
  process outlives any hook deadline.
  */
  startedAt?: number;
  /**
  How `ship` waits between looks at CI; defaults to a real wait.
  */
  delay?: (ms: number) => Promise<void>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
What every rung forwards to `runVerify` straight from the config file:
which analyzers, at which rung, with which mutation settings, over which
stacks. `verify`, the stop gate and the commit-rung gates each listed
these field by field until the `dupes` analyzer reported the copies; a
setting forwarded on one rung and not another is a rung that silently
checks something else.
*/
function verifySettingsOf(config: RepoConfig) {
  return {
    analyzers: config.analyzers,
    analyzerRungs: config.analyzerRungs,
    analyzerCeilings: config.analyzerCeilings,
    mutationCacheInvalidation: config.mutationCache.invalidation,
    mutationVerdictDependencies: config.mutationCache.verdictDependencies,
    mutationCacheTracing: {
      maxModules: config.mutationCache.maxTracedModules,
      runtimeModules: config.mutationCache.runtimeModules,
    },
    mutationTimeoutRetestLimit: config.mutationTimeouts.retestLimit,
    mutationScope: config.mutationScope,
    mutationCacheSeed: seedSettingsOf(config),
    stacks: config.stacks.configured,
    stackProblems: config.stacks.warnings,
  };
}

function binResolver(repoRoot: string): (tool: string) => string {
  return (tool) => resolveLocalBin(repoRoot, tool);
}

/**
The `CommitGateOptions` fields both commit-rung callers derive the same way
from `config` and `repoRoot` — `gateCommitCommand` (`.husky/pre-commit`) and
`gatePreToolUseCommand` (the Copilot commit/push gate). Extracted once the
`dupes` analyzer flagged the two call sites as a 12-line clone: this mapping
is the one thing they must evolve together — a config field forwarded to
`runCommitGate` at one call site and not the other is a real regression, not
an accident of two similar-looking sites. Each caller still spreads its own
extra fields (`sessionId`, `profile`, `changedScope`) on top.

`dialect` is the host the block will be handed to; the git hook knows none
and passes `claude`, as its pointer does.
*/
function commitGateOptionsFromConfig(
  repoRoot: string,
  config: RepoConfig,
  exec: Exec,
  baseBranch: string,
  dialect: Dialect,
): Pick<
  CommitGateOptions,
  | 'repoRoot'
  | 'baseBranch'
  | 'exec'
  | 'resolveBin'
  | 'sanctionedSuppressions'
  | 'sanctionedFiles'
  | 'analyzers'
  | 'analyzerRungs'
  | 'analyzerCeilings'
  | 'mutationCacheInvalidation'
  | 'mutationVerdictDependencies'
  | 'mutationCacheTracing'
  | 'mutationTimeoutRetestLimit'
  | 'mutationScope'
  | 'mutationCacheSeed'
  | 'stacks'
  | 'stackProblems'
  | 'config'
  | 'mutationLock'
> {
  return {
    repoRoot,
    baseBranch,
    exec,
    resolveBin: binResolver(repoRoot),
    sanctionedSuppressions: config.sanctionedSuppressions,
    sanctionedFiles: config.sanctionedFiles,
    ...verifySettingsOf(config),
    config: toGateConfig(config, dialect),
    mutationLock: machineLock(config.mutationLock),
  };
}

/**
`--retest-all` (#254): re-test every timed-out mutant this run, whatever
`mutationTimeouts.retestLimit` says. A release run's flag.
*/
const RETEST_ALL_FLAG = '--retest-all';

const RETEST_ALL_SCOPE =
  'guardrails: --retest-all applies to `verify` and `gate --mode=push|ci` ' +
  'only: the commit and stop rungs do not re-test timeouts the branch ' +
  'already measured.\n';

const STACK_FLAG_USAGE = `guardrails: --stack must be one of: ${STACK_PACK_IDS.join(', ')}.\n`;

const STACK_FLAG_SCOPE =
  'guardrails: --stack applies to `verify` and `gate --mode=ci` only; ' +
  'the commit and push rungs gate every stack.\n';

/**
Why a command's `--stack` cannot be honoured, or `undefined` when it can
(or was not given). The flag splits one repository's gates across two CI
machines, so only the commands a CI job runs take it; anywhere else it is
refused rather than ignored, because a rung that silently gated less than
it was asked to is the failure this tool exists to prevent.
*/
function refusedStackFlag(
  rest: string[],
  canTakeFlag: boolean,
): string | undefined {
  const stack = flag(rest, 'stack');
  if (stack === undefined) {
    return undefined;
  }
  if (!canTakeFlag) {
    return STACK_FLAG_SCOPE;
  }
  return isStackPackId(stack) ? undefined : STACK_FLAG_USAGE;
}

function printViolations(
  dependencies: CliDependencies,
  violations: readonly Violation[],
): void {
  for (const violation of violations) {
    dependencies.stderr(
      `${violation.file}:${violation.line ?? '?'} ` +
        `[${violation.ruleId}] ${violation.message} (${violation.tool})\n`,
    );
  }
}

/** The stderr detail the two `enforcement`-governed gates share: every
violation, then every added suppression the diff-auditor found. */
function printGateDetail(
  dependencies: CliDependencies,
  violations: readonly Violation[],
  findings: readonly AuditFinding[],
): void {
  printViolations(dependencies, violations);
  for (const finding of findings) {
    dependencies.stderr(
      `${finding.file}:${finding.line} added ${finding.kind}: ${finding.text}\n`,
    );
  }
}

/** Said outright on both `warn` paths: a zero exit (or a silent allow) must
never be mistakable for a clean gate, and the reader is told exactly which
setting makes it enforce. */
const NOT_BLOCKING_NOTE =
  'guardrails: not blocking (enforcement: warn). Set "enforcement": ' +
  '"block" in guardrails.config.json to make this gate enforce.\n';

/**
The repository root every command works from — the git toplevel, never the
directory the command happened to be invoked in.

A hook payload's `cwd` and `deps.cwd` are both "where this ran", which is not
the same question. Trusting them made a subdirectory invocation silently
fail-open: `guardrails.config.json`, `tsconfig.json` and `package.json` all
resolve at the ROOT, so from `src/` the config vanished, every analyzer
became `auto` + undeclared (skip-in-silence), and `gate --mode=stop` reported
a clean turn over a live type error. `stateDirectory` moved with it, so the
recurrence ledger fragmented and nested `.guardrails/` directories escaped
the root-anchored `.gitignore` pattern.

`resolveRepoRoot` degrades to `cwd` rather than throwing, so a non-git
directory keeps behaving exactly as it did. `install-hooks` already resolved
this way through `detect`, for the same reason spelled out on its own
docstring — this makes the rest of the CLI agree with it.
*/
function commandRepoRoot(
  dependencies: CliDependencies,
  hookCwd?: string,
): Promise<string> {
  return resolveRepoRoot(dependencies.exec, hookCwd ?? dependencies.cwd);
}

/**
Which ref this run verifies against, and a line saying so when it is not the
configured default (#104).

Silent fallback, visible resolution. Every failure path inside
`resolveEffectiveBase` lands on `config.baseBranch`, which is WIDER than a
pull request's base -- so a wrong answer costs time, never coverage, and is
not worth a message on a rung that runs every turn. A base that is NOT the
configured one is worth a message, because it is the difference between a
30-second run and a 30-minute one, and nobody should have to guess which
they are getting.
*/
async function resolveBase(
  dependencies: CliDependencies,
  repoRoot: string,
  config: RepoConfig,
  {
    explicit,
    cache = baseReferenceCache(repoRoot),
  }: { explicit?: string | undefined; cache?: BaseReferenceCache } = {},
): Promise<EffectiveBase> {
  return resolveEffectiveBase({
    exec: dependencies.exec,
    repoRoot,
    configBase: config.baseBranch,
    // Straight through, not conditionally spread -- see `EffectiveBaseOptions`.
    explicit,
    cache,
  });
}

/**
The resolved base, plus a line saying so when it is not the configured one
(#104).

Every failure path inside `resolveEffectiveBase` lands on
`config.baseBranch`, which is WIDER than a pull request's base, so a wrong
answer costs time, never coverage. Two things are worth a line all the
same, because each is the difference between a 30-second run and one you
kill at 30 minutes: a base that is not the configured one, and a pull
request that could not be read. A branch with no pull request is neither.

The hook rungs (stop, pretooluse) call `resolveBase` directly instead: they
answer a hook with a JSON decision, and an advisory line on stderr is noise
in a channel nobody asked to read.
*/
async function reportedBase(
  dependencies: CliDependencies,
  repoRoot: string,
  config: RepoConfig,
  rest: string[],
): Promise<EffectiveBase> {
  // `ship --base` reaches its push gates through the environment (#262).
  const environment = dependencies.env ?? process.env;
  const resolved = await resolveBase(dependencies, repoRoot, config, {
    explicit: flag(rest, 'base') ?? environment[BASE_ENVIRONMENT_VARIABLE],
  });
  if (resolved.base !== config.baseBranch) {
    const why =
      resolved.source === 'flag' ? '--base' : "this branch's pull request";
    dependencies.stderr(
      `guardrails: verifying against ${resolved.base} (${why}), not the ` +
        `configured ${config.baseBranch}.\n`,
    );
  }
  if (resolved.unread !== undefined) {
    dependencies.stderr(
      "guardrails: could not read this branch's pull request, so it is " +
        `verified against the configured ${resolved.base}. If the branch is ` +
        'stacked on another, that takes in the other one too; --base=<ref> ' +
        `names its base. (${resolved.unread})\n`,
    );
  }
  return resolved;
}

/**
The preamble of every command a person or a git hook runs directly (verify,
the commit/push/ci gates, ship): the repository root, its config, and the
base -- reported when it is not the configured one.
*/
async function directContext(
  dependencies: CliDependencies,
  rest: string[],
): Promise<{ repoRoot: string; config: RepoConfig; base: EffectiveBase }> {
  const repoRoot = await commandRepoRoot(dependencies);
  const config = loadConfig(repoRoot);
  const base = await reportedBase(dependencies, repoRoot, config, rest);
  return { repoRoot, config, base };
}

/**
`directContext` for the commands a `--stack` flag can reach: `undefined`
(having said why) when the flag cannot be honoured here, and otherwise the
context.
*/
async function stackAwareContext(
  dependencies: CliDependencies,
  rest: string[],
  canTakeFlag: boolean,
): Promise<Awaited<ReturnType<typeof directContext>> | undefined> {
  const refusal = refusedStackFlag(rest, canTakeFlag);
  if (refusal !== undefined) {
    dependencies.stderr(refusal);
    return undefined;
  }
  return directContext(dependencies, rest);
}

/**
The one-line verdict, with warnings counted apart from errors: a
non-blocking advisory printed as "1 violation(s)." beside a zero exit sent
agents looking for a failure that was not there.
*/
function verdictLine(violations: readonly Violation[]): string {
  if (violations.length === 0) {
    return 'clean (0 violations).';
  }
  const errorCount = violations.filter(
    (violation) => violation.severity === 'error',
  ).length;
  const warningCount = violations.length - errorCount;
  return `${errorCount} error(s), ${warningCount} warning(s).`;
}

async function verifyCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  const context = await stackAwareContext(dependencies, rest, true);
  if (context === undefined) {
    return 2;
  }
  const { repoRoot, config, base } = context;
  const { violations, skippedAnalyzers, cappedAnalyzers } = await runVerify({
    repoRoot,
    baseBranch: base.base,
    exec: dependencies.exec,
    profile: 'ci',
    // Local verify runs every CI analyzer but shares the developer's machine.
    mutationLock: { ...machineLock(config.mutationLock), waitAs: 'push' },
    stack: flag(rest, 'stack'),
    resolveBin: binResolver(repoRoot),
    ...verifySettingsOf(config),
    mutationTimeoutRetestAll: rest.includes(RETEST_ALL_FLAG),
  });
  printViolations(dependencies, violations);
  dependencies.stderr(`guardrails: ${verdictLine(violations)}\n`);
  warnAboutSilentSkips(dependencies, skippedAnalyzers);
  reportCappedAnalyzers(dependencies, 'ci', cappedAnalyzers);
  return hasErrors(violations) ? 1 : 0;
}

/**
The preamble every stdin-driven hook command shares: read the host's payload,
then resolve the repository root FROM the cwd that payload reports.

The two lines always travel together — the root is derived from the parsed
input, so neither is useful without the other — and three commands carried a
copy each until the `dupes` analyzer reported it.
*/
async function hookContext(
  dependencies: CliDependencies,
): Promise<{ input: HookInput; repoRoot: string }> {
  const input = parseHookInput(await dependencies.readStdin());
  return { input, repoRoot: await commandRepoRoot(dependencies, input.cwd) };
}

/**
Print `init`'s silent-skip warning at a rung that actually checks something.

`adopting-guardrails` names a green `verify` as the exit criterion of an
adoption ("not 'files written' — green"), and the branch gates are what
enforce it afterwards. Until now the only command that mentioned an analyzer
being skipped was `init`, so every later run — including the one the adopter
was told to trust — printed `clean (0 violations)` with no hint that most of
the pack had not run. A warning delivered once, at scaffold time, is not
where a reader is standing when they draw the conclusion.

Written after the count so it reads as a qualification of the result just
stated, and to stderr like every other advisory line, so a `--json` consumer
on stdout is unaffected.
*/
function warnAboutSilentSkips(
  dependencies: CliDependencies,
  silent: readonly (readonly [string, string])[],
): void {
  if (silent.length > 0) {
    dependencies.stderr(`guardrails: ${silentSkipWarning(silent)}\n`);
  }
}

/**
Name each analyzer this pass skipped because the repository capped it below
the rung (`until`, #182). A cap is a decision, not a problem, so it is said
apart from the silent-skip warning; but it is said on every rung that
prints a result, by name, so a capped analyzer is never mistaken for one
that ran. On the ci rung this is the line that tells a reader the job did
not run, say, stryker, and that the repository's own job is what checks it.
*/
function reportCappedAnalyzers(
  dependencies: CliDependencies,
  profile: Rung,
  capped: readonly string[],
): void {
  if (capped.length > 0) {
    dependencies.stderr(
      `guardrails: skipped by config at ${profile}: ${capped.join(', ')}. ` +
        `Each is capped below this rung by its "until" in ` +
        `guardrails.config.json, so it did not run on this pass and this ` +
        `result says nothing about it.\n`,
    );
  }
}

async function autofixCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  const { input, repoRoot } = await hookContext(dependencies);
  recordSessionEdits(dependencies, input, resolveDialect(rest));
  // No empty-list guard here: runAutofix filters to TypeScript files and returns
  // before spawning eslint when nothing is left, so a guard would only add a
  // branch whose two sides are indistinguishable through this function's one
  // seam. `hookFilePaths` carries the file-shape logic and is tested directly.
  await runAutofix({
    repoRoot,
    files: hookFilePaths(input),
    exec: dependencies.exec,
    resolveBin: binResolver(repoRoot),
    stacks: loadConfig(repoRoot).stacks.configured,
  });
  return 0;
}

/**
Record landed edits for the main thread, relative to the tool cwd. A
shell-only edit fires no PostToolUse edit hook and is not seen here.
*/
function recordSessionEdits(
  dependencies: CliDependencies,
  input: HookInput,
  dialect: Dialect,
): void {
  const sessionRoot = mainSessionRoot(dependencies, input, dialect);
  if (sessionRoot === undefined) {
    return;
  }
  const from = input.cwd ?? dependencies.cwd;
  recordEditedWorktrees(
    sessionRoot,
    input.sessionId ?? 'default',
    hookFilePaths(input).map((file) => path.resolve(from, file)),
  );
}

/**
Where a SESSION-scoped rung (stop, session-start, session-end) should look
for its repository: the session's root, not wherever the shell last went.

A hook payload's `cwd` follows the agent's shell. Probed live on Claude
Code: after a `cd` into a nested worktree the Stop payload named the
worktree, while CLAUDE_PROJECT_DIR still named the launch root -- and under
`claude --worktree` CLAUDE_PROJECT_DIR is the worktree itself, so it is the
session's own root in both cases. In the dialed.run adoption an
orchestrating session's Stop gate verified -- and sent fixers into -- lane
worktrees other agents were mid-way through, about 150 times.

Codex supplies the turn cwd. Copilot and subagents keep the payload cwd
without picking up the main thread's list of edited checkouts.
Tool-scoped rungs never use this: a lane agent's commit gate must check the
lane's worktree.

Anchoring here stopped the Stop gate checking a worktree the main thread
edited ITSELF, too, so the root is where a Stop starts, not all it covers:
the worktrees the `autofix` hook recorded follow it (#334, `stopCheckouts`).
*/
function sessionCwd(
  dependencies: CliDependencies,
  input: HookInput,
  dialect: Dialect,
): string | undefined {
  return mainSessionRoot(dependencies, input, dialect) ?? input.cwd;
}

/**
Only main threads that have an anchor may record or follow worktrees.
Never let a Claude environment inherited by Codex redirect its hooks.
*/
function mainSessionRoot(
  dependencies: CliDependencies,
  input: HookInput,
  dialect: Dialect,
): string | undefined {
  if (dialect === 'copilot' || input.agentId !== undefined) return undefined;
  const directory =
    dialect === 'codex' || dialect === 'antigravity'
      ? (input.cwd ?? dependencies.cwd)
      : (dependencies.env ?? process.env).CLAUDE_PROJECT_DIR;
  return directory === undefined ? undefined : findGitRoot(directory);
}

/**
What one Stop hook call gates: whose session, and where its root is.
*/
interface StopCall {
  dependencies: CliDependencies;
  input: HookInput;
  dialect: Dialect;
  sessionRoot: string;
  sessionId: string;
}

/**
The Stop gate, over every checkout this session answers for: the session
root, then each worktree its main thread edited (#334). One block at a
time: the first checkout that blocks, or waits on a fixer, decides the
turn, and the rest are checked at a later Stop.
*/
async function gateStopCommand(
  dependencies: CliDependencies,
  dialect: Dialect,
): Promise<number> {
  const input = parseHookInput(await dependencies.readStdin());
  const call: StopCall = {
    dependencies,
    input,
    dialect,
    sessionRoot: await commandRepoRoot(
      dependencies,
      sessionCwd(dependencies, input, dialect),
    ),
    sessionId: input.sessionId ?? 'default',
  };
  for (const checkout of stopCheckouts(call)) {
    if (await isCheckoutDecided(call, checkout)) {
      break;
    }
  }
  return 0;
}

/**
Gate one checkout, and say whether that decided the Stop.

A worktree that adopted guardrails but has no install of its own cannot be
gated in-process with its own config and bins, so the Stop blocks once
with the install remedy, and on the retry moves on, as an untrusted install
does for the session root.
*/
async function isCheckoutDecided(
  call: StopCall,
  checkout: string,
): Promise<boolean> {
  const isUninstalled =
    checkout !== call.sessionRoot && ownCli(checkout) === undefined;
  if (isUninstalled) {
    blockStopOnce(
      call.dependencies,
      call.input,
      worktreeInstallRemedy(checkout),
    );
    return call.input.stopHookActive !== true;
  }
  return isStopDecided(await gateCheckout(call, checkout));
}

/**
The Stop's remedy for an edited worktree with a config and no install.
*/
function worktreeInstallRemedy(checkout: string): string {
  return (
    `guardrails: this session edited ${checkout}, which has a ` +
    `${CONFIG_FILE_NAME} but no guardrails-core installed inside it, so its ` +
    `Stop gate cannot run. Run \`npm ci\` in ${checkout}, then stop again.`
  );
}

/**
The checkouts a Stop gates, in order: the session root, then -- for a
Claude Code or Codex main thread -- each live adopted worktree it edited.
*/
function stopCheckouts(call: StopCall): string[] {
  const isMainThread =
    mainSessionRoot(call.dependencies, call.input, call.dialect) !== undefined;
  // A worktree with no config never adopted guardrails: there is nothing of
  // its own to check it against.
  const worktrees = isMainThread
    ? liveEditedWorktrees(call.sessionRoot, call.sessionId).filter((worktree) =>
        existsSync(path.join(worktree, CONFIG_FILE_NAME)),
      )
    : [];
  return [call.sessionRoot, ...worktrees];
}

/**
Does this checkout's decision end the Stop's walk over its checkouts?
*/
function isStopDecided(decision: GateDecision): boolean {
  return decision.block || decision.outcome === 'wait';
}

/**
Run the Stop gate over one checkout, with that checkout's own config and
bins, and say what it decided. A worktree's manifest is named by its
absolute path, since the pointer is read in the session root; agent
definitions are read from the session root, where the fixer is spawned.
*/
async function gateCheckout(
  call: StopCall,
  checkout: string,
): Promise<GateDecision> {
  const { dependencies, input, dialect } = call;
  const config = loadConfig(checkout);
  // Quiet, and cached: this runs on every turn, so it must cost at most one
  // host call per branch per TTL and must not add a line to the hook channel.
  const base = await resolveBase(dependencies, checkout, config);
  const { decision, advisories, waitFor, manifestPath } = await runStopGate({
    repoRoot: checkout,
    sessionId: call.sessionId,
    baseBranch: base.base,
    exec: dependencies.exec,
    config: {
      ...toGateConfig(config, dialect),
      isIdleStop: dialect === 'antigravity',
    },
    resolveBin: binResolver(checkout),
    ...verifySettingsOf(config),
    isRetry: input.stopHookActive,
    mutationLock: machineLock(config.mutationLock),
    fixersInFlight: fixersInFlight(input, dialect),
    isPointerAbsolute: checkout !== call.sessionRoot,
  });
  const told = {
    ...decision,
    message:
      decision.message +
      // Read only when the turn is blocked: a turn that ends prints nothing.
      advisoryNote(advisories) +
      missingFixerNote({
        repoRoot: call.sessionRoot,
        // A decision that names no fixer has no agent to be missing: the
        // empty name has no source, so it adds nothing.
        fixerAgent: decision.fixerAgent ?? '',
        dialect,
        manifestPath,
        waitFor,
      }),
  };
  const output =
    dialect === 'claude'
      ? formatStopHookOutput(told)
      : formatCopilotStopOutput(told);
  if (decision.outcome === 'release') {
    dependencies.stderr(
      'guardrails: releasing Stop retry with unresolved violations; ' +
        'the commit and CI gates remain active.\n',
    );
  }
  if (output) {
    dependencies.stdout(JSON.stringify(output));
  }
  return decision;
}

/**
The commit/push/ci gate. All three run the same checks; they differ only in
which change set the diff-scoped analyzers see.

`commit` narrows to the staged files, because under branch scope stryker
re-mutates everything the branch has touched on every commit and the cost of
committing grows the longer a branch runs. `push` and `ci` keep the branch
scope, which is what catches the one thing staged scope cannot see: a commit
that removes the test killing a mutant in a file it does not itself touch.
*/
/**
The commit rung's delegation pointer, mirroring the stop gate's.

#49: the terse-pointer → fixer loop existed only at `stop`, so commit-rung
violations arrived with no delegation path — and the surface that actually
consumes agent context, the PreToolUse deny, said "run `guardrails verify`",
which dumps every violation into the transcript. On the reported adoption
that was 214 mutants worked through inline.

Falls back to the old counts-and-verify wording when no fixer is known, so
a caller without a config still gets something actionable.

`waitFor` is the commit rung's half of the cross-rung collision guard (#76):
when a Stop-rung fixer already holds some of these files, this surface is
where the instruction to put a SECOND one in them would otherwise be given.
The wording mirrors the stop gate's — same facts, this rung's next move.

The count is of what BLOCKS, which is also all the manifest holds: a
warning is not a violation to fix, and counting seven "Nothing to do"
deferrals beside two errors sent a fixer after nine.
*/
function commitPointer(
  violations: readonly Violation[],
  findingCount: number,
  delegation: CommitDelegation,
  hasLoopAdditions: boolean,
): string {
  const counts =
    `guardrails: ${blockingViolations(violations).length} violation(s), ` +
    `${findingCount} added suppression(s). `;
  const index = indexRemedy(violations, hasLoopAdditions);
  // Ahead of the wait, too: a fixer holding the file changes nothing about
  // what is staged.
  if (isIndexOnly(violations, findingCount)) {
    return `${counts}${index}${HOOK_ORDER_NOTE}`;
  }
  const staged = index === '' ? '' : ` ${index}${HOOK_ORDER_NOTE}`;
  const deferred = deferredMutationNote(violations);
  // A block with no session opened no loop, so its line would be denied.
  const checkNote = delegation.isLoopOpen
    ? fixerCheckNote(delegation.checkPath)
    : '';
  const after = deferred === undefined ? '' : ` Also, ${deferred}`;
  return delegation.waitFor === undefined
    ? `${counts}Written to ${delegation.manifestPath}. Do NOT read it. Spawn ` +
        `the ${delegation.fixerAgent} subagent and give it that path to fix, then ` +
        `commit again.${checkNote}` +
        `${heldNote(delegation.waiting)}${staged}${after}`
    : `${counts}${waitPointer(delegation.manifestPath, delegation.waitFor)}${after}`;
}

/**
What a commit pointer says while a fixer is already in these files.

Its own manifest's fixer (decision 5) is still working on what this block
found again: an unchanged manifest means "not done yet", not "changed
nothing". Another manifest's fixer is the cross-rung collision (#76).
*/
function waitPointer(manifestPath: string, waitFor: LeaseOverlap): string {
  return waitFor.manifestPath === manifestPath
    ? stillWorkingPointer(waitFor)
    : `Written to ${manifestPath}, but ${leaseWaitNote(waitFor)}. Do NOT read ` +
        `either manifest, and do NOT spawn a fixer yet: two fixers editing one ` +
        `file lose each other's work, and a dead-code or unused-import finding ` +
        `computed against a file another fixer is changing is not a finding. ` +
        `Wait for that ${waitFor.fixerAgent} to report, then commit again.`;
}

/**
What a commit pointer says while the fixer given `manifestPath` still works.
*/
function stillWorkingPointer({
  fixerAgent,
  manifestPath,
}: Pick<FixerLease, 'fixerAgent' | 'manifestPath'>): string {
  return (
    `The ${fixerAgent} given ${manifestPath} is still working on it. Do NOT ` +
    `read it, do NOT spawn another fixer, and do NOT edit the files it names ` +
    `yourself: wait for it to report, then commit again.`
  );
}

/**
How many other findings a commit block held back for the next attempt
(#287), or '' when it held none, so the next block is not a surprise.
*/
function heldNote(waiting: number): string {
  return waiting === 0
    ? ''
    : ` ${String(waiting)} other finding(s) are held back and will be ` +
        `reported on the next commit attempt.`;
}

/**
The commit rung's pointer for a block handed to the main agent (#287): its
manifest holds only `clone-reshaped` findings, or only structural ones the
refactorer left unchanged or this host offers none for. No fixer is named.
`loopAdditions` names what the refactorer added outside the manifest, which
is the main agent's from here on.
*/
function directPointer(
  direct: CommitDirect,
  loopAdditions: string | undefined = '',
): string {
  if (direct.kind === 'setup')
    return `guardrails: ${direct.remedy} Then retry the commit.`;
  if (direct.kind === 'independent') {
    return `guardrails: This commit targets an independent repository. Read ${direct.manifestPath} yourself, resolve the findings there, then retry the commit. Do not delegate across repositories.`;
  }
  const pointer =
    direct.kind === 'reshaped'
      ? cloneReshapedPointer(direct.count, direct.manifestPath)
      : structuralHandBackPointer(direct.count, direct.manifestPath);
  return (
    `guardrails: ${pointer}${heldNote(direct.waiting)} Then commit ` +
    `again.${loopAdditions}`
  );
}

/**
What to do about the staged files that differ on disk, or '' when there are
none.

Said by the commit pointers rather than left to the manifest, because it is
the one blocking class that is about the index: a fixer edits files and
cannot stage them, so "spawn the fixer" was a dead end for it. The way out
is the agent's own `git add`, as a command of its own (see
`HOOK_ORDER_NOTE`).
*/
function indexRemedy(
  violations: readonly Violation[],
  hasLoopAdditions = false,
): string {
  const files = violations
    .filter((violation) => violation.ruleId === STAGED_DIFFERS_RULE)
    .map((violation) => violation.file);
  if (hasLoopAdditions && files.length > 0) {
    return (
      `Review the fix loop edits and any unstaged work (${STAGED_DIFFERS_RULE}): ` +
      `${files.join(', ')}. Recheck the clone finding before staging. ` +
      'This index check ran before the analyzers could confirm a hand-back. ' +
      'If all changes belong in this commit, run ' +
      `\`git add ${files.join(' ')}\` separately, then retry the commit.`
    );
  }
  return files.length === 0
    ? ''
    : `Staged with unstaged changes on disk (${STAGED_DIFFERS_RULE}): ` +
        `${files.join(', ')}. No fixer can resolve that: it is about the ` +
        `index, which a fixer cannot touch. Stage the unstaged part with ` +
        `\`git add ${files.join(' ')}\` as its own command, then commit; or ` +
        `set it aside with \`git stash --keep-index\`, commit, then ` +
        `\`git stash pop\`.`;
}

/**
Why the PreToolUse rung refuses a commit the git hook would pass: it runs
before the command, so the index it reads is the one from before the
command's own `git add` or `-a`. Not said at the git hook, which runs after
them.
*/
const HOOK_ORDER_NOTE =
  ' This check runs before the command does, so a ' +
  '`git add <file> && git commit` or a `git commit -a` of a partly staged ' +
  'file is refused here, before its add runs.';

/**
Is everything that blocks a partly staged file? Then no fixer is named: the
manifest holds nothing one could resolve.
*/
function isIndexOnly(
  violations: readonly Violation[],
  findingCount: number,
): boolean {
  return (
    findingCount === 0 &&
    blockingViolations(violations).every(
      (violation) => violation.ruleId === STAGED_DIFFERS_RULE,
    )
  );
}

/**
What a commit rung that deferred its mutation run leaves undone (#229), or
`undefined` when nothing was deferred.

A busy lock defers by design and the push rung re-mutates the whole branch,
so nothing escapes. But a lane that commits and stops leaves its first
sight of the survivors to its pre-push: on one lane, 46 of them. The
per-file advisory says "Nothing to do", which is true of the commit; this
says the work is not done until the push has measured them.

It names no command to run now (#295). It once said to run the push rung in
the background, and every lane that read it started one of its own, outside
the schedule a coordinator keeps for the machine-wide lock.
*/
function deferredMutationNote(
  violations: readonly Violation[],
): string | undefined {
  const deferrals = violations.filter(
    (violation) => violation.ruleId === MUTATION_DEFERRED_RULE,
  );
  const deferred = deferrals.length;
  // Over its hook budget (#317), git's own hook may measure it before the
  // push does: the two causes share a rule id, so the marker tells them apart.
  if (
    deferrals.some((violation) =>
      violation.message.startsWith(OVER_BUDGET_MARKER),
    )
  ) {
    return (
      `mutation testing was deferred for ${deferred} file(s) because this ` +
      `hook ran out of time for it, so this rung did not measure them. A ` +
      `rung with no deadline runs it: git's own pre-commit hook if it runs ` +
      `the gate, and the push rung in any case. Do not report the work done ` +
      `before that push has passed, and do not start a push-rung run only ` +
      `for this.`
    );
  }
  const [capped] = deferrals.flatMap(
    (violation) => holdCapDeferralClause(violation) ?? [],
  );
  if (capped !== undefined) {
    return holdCapNote(deferred, capped);
  }
  return deferred === 0
    ? undefined
    : `mutation testing was deferred for ${deferred} file(s) because the ` +
        `mutation lock is busy, so this rung did not measure them. The push ` +
        `rung measures them when you ship (\`${LAUNCHER} ship\`): do not ` +
        `report the work done before that push has passed, and do not start ` +
        `a push-rung run only for this.`;
}

/**
What a commit rung whose stryker run held the gate lock past its cap leaves
undone (#421): `clause` names how long it held it and the cap. The push rung
measures it under the same cap, and blocks if it is stopped there too.
*/
function holdCapNote(deferred: number, clause: string): string {
  return (
    `mutation testing was deferred for ${deferred} file(s) because stryker ` +
    `held the gate lock past its cap ${clause} and was stopped, so this ` +
    `rung did not measure them. The push rung measures them when you ship ` +
    `(\`${LAUNCHER} ship\`), under the same cap: if stryker is stopped there ` +
    `too, the push is blocked. Do not report the work done before that push ` +
    `has passed, and do not start a push-rung run only for this.`
  );
}

/**
The git hook's pointer under the findings it printed: the fixer, unless all
that blocks is a partly staged file, which no fixer can resolve; and what to
do about such a file, when there is one.
*/
function printCommitHookPointer(
  dependencies: CliDependencies,
  repoRoot: string,
  block: {
    violations: readonly Violation[];
    findingCount: number;
    delegation: CommitDelegation;
  },
): void {
  const { violations, delegation } = block;
  if (!isIndexOnly(violations, block.findingCount)) {
    // Sequenced (#287): the manifest holds the duplication findings only.
    const written =
      delegation.waiting === 0
        ? 'blocking findings above are also'
        : 'duplication findings above are';
    dependencies.stderr(
      `guardrails: the ${written} written to ${delegation.manifestPath} — ` +
        `an agent can spawn the ${delegation.fixerAgent} subagent against ` +
        `that path instead of working through it ` +
        `inline.${heldNote(delegation.waiting)}\n`,
    );
    // A git hook cannot tell which host ran the commit, so it speaks to the
    // one whose agents can be missing.
    const unbuilt = missingFixerNote({
      repoRoot,
      dialect: 'claude',
      ...delegation,
    });
    if (unbuilt !== '') {
      dependencies.stderr(`guardrails:${unbuilt}\n`);
    }
  }
  const index = indexRemedy(violations);
  if (index !== '') {
    dependencies.stderr(`guardrails: ${index}\n`);
  }
}

/**
A session id that is safe in a file name.
*/
const SESSION_ID = /^[\w-]+$/;

/**
The Claude Code session whose ship runs this push gate (#422), or
`undefined`. Claude Code puts the session's id, the one its hooks carry, in
the environment of the commands it runs, and ship marks its gate's with its
own id. Both are needed: a push from a terminal, or a hook's own gate, has
nobody to hand a fixer to.
*/
function shippingSession(
  dependencies: CliDependencies,
  profile: Rung,
): string | undefined {
  const env = dependencies.env ?? process.env;
  const session = env.CLAUDE_CODE_SESSION_ID ?? '';
  return profile === 'push' &&
    env.GUARDRAILS_SHIP_ID !== undefined &&
    SESSION_ID.test(session)
    ? session
    : undefined;
}

/**
The line a shipped gate's block ends on (#422): the pointer a commit block
gives the agent, which ship reads back into its status. One line, whatever
the pointer holds, because ship reads one.
*/
function printShipPointer(
  dependencies: CliDependencies,
  pointer: string,
): void {
  dependencies.stderr(
    `${SHIP_POINTER_MARKER} ${pointer.replaceAll('\n', ' ')} Then ship again.\n`,
  );
}

/**
Said, so a two-second gate is never mistaken for one that ran. A cached
result is an empty, unblocked one, so the caller passes it as it stands.
*/
function reportRememberedPass(
  dependencies: CliDependencies,
  profile: Rung,
  cached: true | undefined,
): void {
  if (cached === true) {
    dependencies.stderr(
      profile === 'push'
        ? 'guardrails: push gate skipped — this exact tree already passed it ' +
            'against the same base (cached: true).\n'
        : 'guardrails: commit gate skipped — this exact commit already ' +
            'passed it in full (cached: true).\n',
    );
  }
}

/**
Said when `gate --mode=commit` was run by hand, to be remembered, and was
not: the commit it was run for would meet the hook's deadline again. Git
names its index to a hook, and a commit it is already making needs no note.
*/
function reportForgottenPass(
  dependencies: CliDependencies,
  profile: Rung,
  why: string | undefined,
): void {
  const environment = dependencies.env ?? process.env;
  if (
    why !== undefined &&
    profile === 'commit' &&
    environment.GIT_INDEX_FILE === undefined
  ) {
    dependencies.stderr(
      `guardrails: passed, but the pass is not remembered (${why}), so the ` +
        `next commit is checked again.\n`,
    );
  }
}

async function gateCommitCommand(
  dependencies: CliDependencies,
  changedScope: 'branch' | 'staged',
  profile: Rung,
  rest: string[],
): Promise<number> {
  const context = await stackAwareContext(dependencies, rest, profile === 'ci');
  if (context === undefined) {
    return 2;
  }
  const { repoRoot, config, base } = context;
  if (
    profile === 'ci' &&
    !isRecord(readJsonFile(path.join(repoRoot, CONFIG_FILE_NAME)).parsed)
  ) {
    dependencies.stderr(
      'guardrails: CI requires a readable guardrails.config.json containing a JSON object.\n',
    );
    return 1;
  }
  const sessionId = shippingSession(dependencies, profile);
  const {
    violations,
    findings,
    blocked,
    skippedAnalyzers,
    cappedAnalyzers,
    delegation,
    unreadable,
    direct,
    cached,
    unremembered,
    loopAdditions,
  } = await runCommitGate({
    ...commitGateOptionsFromConfig(
      repoRoot,
      config,
      dependencies.exec,
      base.base,
      // A git hook cannot tell which host ran the commit.
      'claude',
    ),
    changedScope,
    profile,
    sessionId,
    // The session's checkout is often not the one being shipped.
    isPointerAbsolute: sessionId !== undefined,
    stack: flag(rest, 'stack'),
    mutationTimeoutRetestAll: rest.includes(RETEST_ALL_FLAG),
  });
  reportRememberedPass(dependencies, profile, cached);
  reportForgottenPass(dependencies, profile, unremembered);
  printGateDetail(dependencies, violations, findings);
  // Before the pass/block decision, because it qualifies either one: a gate
  // that blocked still checked less than the adopter thinks it did.
  warnAboutSilentSkips(dependencies, skippedAnalyzers);
  reportCappedAnalyzers(dependencies, profile, cappedAnalyzers);
  const deferred = deferredMutationNote(violations);
  if (deferred !== undefined) {
    dependencies.stderr(`guardrails: ${deferred}\n`);
  }
  if (unreadable !== undefined) {
    // Deliberately ABOVE the `enforcement === 'warn'` softening below, and
    // returning 1 unconditionally: `warn` trades a block for a report on
    // findings the gate actually made, and this is the ABSENCE of a verdict
    // rather than a finding. A killed diff reported as a zero exit is the
    // fail-open this closes (#92).
    dependencies.stderr(`guardrails: ${unreadableDiffMessage(unreadable)}\n`);
    return 1;
  }
  if (
    violations.some(
      (violation) => violation.ruleId === MUTATION_LOCK_TIMEOUT_RULE,
    )
  ) {
    // The push never got the mutation lock, so mutation testing did not run.
    // Same footing as an unreadable diff: no verdict, so no `warn` softening,
    // and no fixer pointer -- no edit resolves a held lock, and the message
    // printed above already says what to do. Only the push rung can time out
    // (commit and stop defer), so this is the one surface that needs it.
    // 75 (EX_TEMPFAIL), not 1: the pre-push hook words it apart from a block.
    return LOCK_TIMEOUT_EXIT;
  }
  if (!blocked) {
    return 0;
  }
  // The dump above STAYS on this surface, unlike the PreToolUse deny. Two
  // different readers: `.husky/pre-commit` prints into a developer's terminal,
  // where hiding the violations behind a file path would be a regression, and
  // an agent committing through Bash has already been stopped at the
  // PreToolUse gate before reaching here. So this surface gains the pointer
  // rather than trading the detail for it (#49).
  if (sessionId !== undefined) {
    printShipPointer(
      dependencies,
      direct === undefined
        ? delegatedCommitReason({
            violations,
            findingCount: findings.length,
            delegation,
            repoRoot,
            dialect: 'claude',
            loopAdditions,
          })
        : directPointer(direct, loopAdditions),
    );
  } else if (direct === undefined) {
    printCommitHookPointer(dependencies, repoRoot, {
      violations,
      findingCount: findings.length,
      delegation,
    });
  } else {
    dependencies.stderr(`${directPointer(direct)}\n`);
  }
  // `enforcement` governs the commit and preToolUse gates only; the Claude Code
  // Stop loop is deliberately never softened (see RepoConfig.enforcement). Under
  // `warn` the findings are still printed in full above — a zero exit must never
  // be mistakable for a clean gate, so it is stated outright.
  if (profile !== 'ci' && config.enforcement === 'warn') {
    dependencies.stderr(NOT_BLOCKING_NOTE);
    return 0;
  }
  return 1;
}

/**
The PreToolUse deny reason for a block delegated to a fixer: the pointer,
any warnings, and the note for a fixer this checkout has no definition for.
A pointer that names no fixer has no agent to be missing.
*/
function delegatedCommitReason(block: {
  violations: readonly Violation[];
  findingCount: number;
  delegation: CommitDelegation;
  repoRoot: string;
  dialect: Dialect;
  /**
  What the session's fix loop added outside its manifest (#287).
  */
  loopAdditions: string | undefined;
}): string {
  const { violations, findingCount, delegation } = block;
  return (
    commitPointer(
      violations,
      findingCount,
      delegation,
      block.loopAdditions !== undefined,
    ) +
    (block.loopAdditions ?? '') +
    advisoryNote(advisoryViolations(violations)) +
    (isIndexOnly(violations, findingCount)
      ? ''
      : missingFixerNote({
          repoRoot: block.repoRoot,
          dialect: block.dialect,
          ...delegation,
        }))
  );
}

const SHELL_TOOLS = /^(?:bash|shell|powershell)$/i;
// Requires `commit`/`push` immediately after `git`, so it won't match
// `git -C <path> commit` — acceptable, since the git-native pre-commit hook
// (Husky) is the hard floor that catches those commits regardless.
//
// `git` must also sit where a shell would START a command: the beginning of the
// string, or just past a separator. Without that, prose naming a git write
// counted as one — and this matcher now governs Claude Code's Bash tool, not
// only Copilot's much rarer shell calls, so a spurious match is paid
// interactively on an ordinary command. Measured on this repository before the
// anchor: `echo remember to git commit later` ran the whole branch-scoped
// commit gate, stryker included, for 1m43s.
//
// This is a command-POSITION test, not a shell parser — `FOO=1 git commit` and
// `xargs git commit` are misses. That is the same direction the `git -C` note
// above already accepts, and for the same reason: neither skips the git hooks,
// so the git-native floor still catches them. What must never be missed is a
// command that BYPASSES that floor, and `--no-verify` is written on a command,
// which is exactly what this matches.
//
// The padding after the separator is `[ \t]*`, not `\s*`, and that is not
// cosmetic: a newline is itself a separator, so `\s*` could match the same
// character the class just did, and the two readings of one input are what make
// the pattern backtrack super-linearly. Keeping the two disjoint — newline only
// in the class, spaces and tabs only in the padding — leaves exactly one way to
// match and no ambiguity to explore.
//
// Command substitution needs no alternative of its own: `$(git commit)` is
// matched by the `(` already in the class. An explicit `\$\(` branch was
// unreachable — no input distinguished the two patterns — which is the kind of
// dead alternation a regex mutator does not decompose finely enough to report.
/**
A git write in COMMAND POSITION, with git's global options allowed between
`git` and the subcommand.

The separator and padding classes are deliberately DISJOINT -- `\n` in the
separator, `[ \t]` in the padding -- so no input has two readings. An earlier
version put `\n` in both, and this repo's own lint caught the super-linear
backtracking before it landed. The option run is bounded the same way: each
option is one non-space token, so it cannot overlap the padding around it.

`-c` and `-C` are spelled out because they take a SEPARATE value token
(`-c core.hooksPath=/dev/null`); every other global option is either a flag
or carries its value with an `=`, so one token covers it.

The option run exists for `git -c core.hooksPath=/dev/null commit`, which
DEFEATS the git-hook floor and is the exact bypass the scaffolded AGENTS.md
forbids by name -- an instruction naming a bypass the hook cannot see is
worse than no instruction. `git -C <path> commit` and `git --no-pager commit`
come along for free; the former was previously an accepted miss on the
grounds that the hooks still run, which stays true and now costs nothing.

Still a command-POSITION test, not a shell parser: `FOO=1 git commit` and
`xargs git commit` remain misses, for the reason already recorded -- neither
skips the git hooks, so the git-native floor still catches them.
*/
const GIT_WRITE = new RegExp(
  `${COMMAND_START}git${GIT_GLOBAL_OPTIONS}[ \t]+(?:commit|push)\\b`,
);
const GIT_COMMIT = new RegExp(
  `${COMMAND_START}git${GIT_GLOBAL_OPTIONS}[ \t]+commit\\b`,
);
const GIT_PUSH = new RegExp(
  `${COMMAND_START}git${GIT_GLOBAL_OPTIONS}[ \t]+push\\b`,
);

const PUSH_ANYWHERE = /\bpush\b/;

const ASSEMBLED_BYPASS =
  'guardrails: this command spells a way past the git hooks through quotes ' +
  'or backslashes: it names one only once they are taken out. It was ' +
  'refused, not checked. Write the git command plainly, and without the ' +
  'bypass.';

const OUT_OF_REACH =
  'guardrails: this command names a way past the git hooks, runs git where ' +
  'this gate cannot read it (after a wrapper or a path, or inside a string, ' +
  'a heredoc or a substitution), and changes directory, so the repository ' +
  'it writes to could not be checked. Run the git write as its own command ' +
  '(`git -C <dir> ...`), without the bypass.';

/**
The part of a command the git-write patterns are matched against: what the
shell RUNS, with what it merely holds as text taken out -- the bodies of
quoted heredocs, and, for bash, the strings that can only be data.

What is taken out is exactly where a hook bypass can hide: a quoted heredoc
is a note when it is written to a file and a script when it is fed to a
shell. That is not this function's to guard. `isBypassingGit` asks the RAW
command, before anything here is dropped, and a command that names a
bypass is gated by it whatever this returns.
*/
function commandText(input: ShellCall): string {
  const text = withoutQuotedHeredocBodies(input.command);
  return input.toolName.toLowerCase() === BASH_TOOL
    ? withoutInertStrings(text)
    : text;
}

/**
Does `pattern` find its git write in what this call runs -- read as it is
written, or read again with the quote marks gone?

The second reading is for a script put together from adjacent quoted
pieces (`bash -c 'true'';'" git commit"`): the shell joins them into one
word, so the `;` and the `git` are side by side to it and have quote marks
between them to the pattern. Either reading is enough. It over-matches -- a
search that names a separator and a commit as two patterns reads as a
write -- which is the direction to be wrong in.
*/
function hasWrite(pattern: RegExp, call: ShellCall): boolean {
  const text = commandText(call);
  return pattern.test(text) || pattern.test(text.replaceAll(/['"]/g, ''));
}

/**
The one tool whose strings are read with bash quoting.

`SHELL_TOOLS` admits `powershell` and a bare `shell` to this gate as well,
and PowerShell quotes differently: a backtick escapes there and a
backslash is a character, so a string bash would close is still open, and
a commit bash sees inside a string is outside one. A tool this cannot name
as bash keeps its strings, which is how every tool was read before strings
were set aside at all.
*/
const BASH_TOOL = 'bash';

/**
A shell tool's call: the command, and which tool is running it.
*/
interface ShellCall {
  command: string;
  toolName: string;
}

function shellCall(input: HookInput): ShellCall {
  return { command: input.command ?? '', toolName: input.toolName ?? '' };
}

/**
Which change set this git write is judged over. A commit alone is the commit
rung, which is staged-scoped like `.husky/pre-commit`; anything with a push
in it is judged over the whole branch, as the push rung is.
*/
function writeScope(call: ShellCall): 'staged' | 'branch' {
  // A bypassing write git is not in command position for has no `git push`
  // for the pattern to find; the word is taken for it.
  const isPush =
    hasWrite(GIT_PUSH, call) ||
    (isBypassingGit(call.command) && PUSH_ANYWHERE.test(call.command));
  return isPush ? 'branch' : 'staged';
}

/**
Is this a push and nothing else -- no commit riding along, no hook bypass --
so that the pre-push hook is the gate it will meet?
*/
function isPlainPush(call: ShellCall): boolean {
  return !hasWrite(GIT_COMMIT, call) && !hasHookBypass(call.command);
}

/**
Is this hook call a shell tool running a git write (commit or push)? The
only calls the pretooluse gate has an opinion about.
*/
function isShellGitWrite(input: HookInput): boolean {
  return (
    // Equivalent mutants on the two `!== undefined` clauses: forcing either
    // true still answers false, because the regex test on the very next line
    // stringifies `undefined` to "undefined", which matches neither pattern.
    // Stryker disable next-line ConditionalExpression
    input.toolName !== undefined &&
    SHELL_TOOLS.test(input.toolName) &&
    // Stryker disable next-line ConditionalExpression
    input.command !== undefined &&
    (hasWrite(GIT_WRITE, shellCall(input)) || isBypassingGit(input.command))
  );
}

/**
Deny a foreground wait (see `foreground-wait.ts`), and say whether it did.

On Claude Code, only its `Bash` tool, and `run_in_background` allows: that
wakes the agent once, when the command exits. Codex and Copilot have no such
wake, so a check is another model call; their shell tools are denied too,
unless the command hands the job off (`nohup`/`setsid` with a trailing `&`,
which `foregroundWait` reads as not a wait), and the message says to detach
and finish instead.

The config is read from the checkout the command runs in, the way
`decidingHook` reads its deadline -- by walking the filesystem, because this
runs on every Bash call and a git spawn per call is a cost every command
would pay.
*/
function didDenyForegroundWait(
  dependencies: CliDependencies,
  input: HookInput,
  dialect: Dialect,
): boolean {
  const hasBackgroundLaunch = dialect === 'claude' || dialect === 'antigravity';
  if (
    hasBackgroundLaunch
      ? input.toolName !== 'Bash' || input.runInBackground === true
      : !SHELL_TOOLS.test(input.toolName ?? '')
  ) {
    return false;
  }
  const where = input.cwd ?? dependencies.cwd;
  const config = loadConfig(findGitRoot(where) ?? where);
  const wait = config.denyForegroundWaits
    ? foregroundWait(input.command ?? '', config.foregroundSleepLimitSeconds)
    : undefined;
  if (wait === undefined) {
    return false;
  }
  denyPreToolUse(dependencies, foregroundWaitDenial(wait, dialect), dialect);
  return true;
}

/**
Deny a shell command that runs the npm package `guardrails`, which is
someone else's (#468), and say whether it did. On every host and in the
background too: no way of running it is the check the agent meant.
*/
function didDenyStrangerPackage(
  dependencies: CliDependencies,
  input: HookInput,
  dialect: Dialect,
): boolean {
  const { command, toolName } = shellCall(input);
  if (!SHELL_TOOLS.test(toolName) || !isStrangerPackageRun(command)) {
    return false;
  }
  denyPreToolUse(dependencies, STRANGER_PACKAGE_DENIAL, dialect);
  return true;
}

/**
Deny a call the capability lock denies (#287), before anything else in the
commit gate's hook looks at it.

On Claude both `Bash` hooks run for one call, so a fixer's `git commit`
denied by scope-check would still reach the commit gate, which would rewrite
the session's commit manifest, open a marker, take a lease, update the clone
record -- spending a block-once release -- and perhaps run stryker. It asks
scope-check's question through the same read-only helper, and writes no
refusal row: scope-check's row is the record. An
allowed line falls through; the gate has nothing to say about it.
*/
async function didDenyLockedCapability(
  dependencies: CliDependencies,
  input: HookInput,
  dialect: Dialect,
): Promise<boolean> {
  // A filesystem walk, as `didDenyForegroundWait` does, rather than
  // `commandRepoRoot`: this runs on every shell call, and the git fallback
  // would spawn in whatever directory the payload names before the gate has
  // chosen the repository the write lands in.
  const where = input.cwd ?? dependencies.cwd;
  const repoRoot = findGitRoot(where) ?? where;
  const { scope } = await callScope(
    dependencies.exec,
    input,
    [repoRoot],
    Date.now(),
  );
  const reason = capabilityDenial(input, dialect, repoRoot, scope);
  if (reason === undefined) {
    return false;
  }
  denyPreToolUse(dependencies, reason, dialect);
  return true;
}

/**
The remedy when the write's repository cannot be told: the two literal
shapes `commandTarget` always resolves.
*/
function unknownTargetMessage(reason: string): string {
  return (
    `guardrails: cannot tell which repository this git write lands in ` +
    `(${reason}), so it was not checked. Use a literal path: ` +
    '`cd <dir> && git ...` or `git -C <dir> ...`.'
  );
}

/**
The repository the command's git write lands in (#123) -- not the one the
payload's `cwd` names, which is where the shell stood BEFORE a `cd` or a
`git -C` moved it. Denies the write, and answers `undefined`, when that
cannot be told: guessing would gate the wrong repository, which is the bug.
*/
async function writeRepoRoot(
  dependencies: CliDependencies,
  input: HookInput,
  dialect: Dialect,
): Promise<string | undefined> {
  const command = input.command ?? '';
  if (isBypassOutOfReach(command)) {
    denyPreToolUse(dependencies, OUT_OF_REACH, dialect);
    return undefined;
  }
  const target = commandTarget(
    command,
    input.cwd ?? dependencies.cwd,
    homedir(),
  );
  if (target.kind === 'unknown') {
    denyPreToolUse(dependencies, unknownTargetMessage(target.reason), dialect);
    return undefined;
  }
  return commandRepoRoot(dependencies, target.directory);
}

/**
The environment variable a delegated pretooluse run reads its repository
root from. Set only by `delegateToTarget`, on the run it spawns, so that run
gates exactly that root: re-reading `cd ../x` from the rewritten cwd would
land somewhere else.
*/
const PRETOOLUSE_TARGET = 'GUARDRAILS_PRETOOLUSE_TARGET';
const INDEPENDENT_CHECKOUT = 'GUARDRAILS_INDEPENDENT_CHECKOUT';

/**
Where this CLI was resolved from, as a filesystem path.
*/
function selfLocation(dependencies: CliDependencies): string {
  return dependencies.selfPath ?? fileURLToPath(import.meta.url);
}

/**
Node resolves the loaded CLI physically. A hook or manifest can still
name the checkout through a symlink, such as /var on macOS. Comparing
those spellings literally made fixer-check delegate to itself forever.
Keep the supplied spellings for diagnostics and command arguments.
*/
function isCheckoutCli(repoRoot: string, cli: string): boolean {
  const real = realPathIfPresent(cli);
  return real === undefined
    ? isWithinRepo(repoRoot, cli)
    : isWithinRepo(realDirectory(repoRoot), real);
}

/**
Where `repoRoot`'s own guardrails-core CLI resolves from, the way the hook
command resolves it when run there. Empty when nothing resolves.
*/
function resolveCliFrom(repoRoot: string): { cli?: string } {
  try {
    const requireFrom = createRequire(path.join(repoRoot, 'package.json'));
    return { cli: requireFrom.resolve('guardrails-core/cli') };
  } catch {
    return {};
  }
}

/**
`repoRoot`'s OWN guardrails-core CLI: the one that resolves from it and
lives inside it. `undefined` when nothing resolves, and when what resolves
belongs to an enclosing directory or a link pointing outside.
*/
function ownCli(repoRoot: string): string | undefined {
  const { cli } = resolveCliFrom(repoRoot);
  return cli !== undefined && isWithinRepo(realpathSync(repoRoot), cli)
    ? cli
    : undefined;
}

/**
The deny for a write into a repository that adopted guardrails but has no
guardrails-core of its own (#115's remedy, naming the target).
*/
function targetInstallRemedy(repoRoot: string): string {
  return (
    `guardrails: this git write lands in ${repoRoot}, which has a ` +
    `${CONFIG_FILE_NAME} but no guardrails-core installed inside it, so its ` +
    `gate cannot run. Run \`npm ci\` in ${repoRoot}, then retry.`
  );
}

/**
Run `repoRoot`'s own guardrails-core CLI on `args`, from `repoRoot`, the
way the hook command runs it there.
*/
function runOwnCli(
  dependencies: CliDependencies,
  repoRoot: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; input?: string } = {},
): ReturnType<Exec> {
  return dependencies.exec(
    process.execPath,
    ['-e', "import('guardrails-core/cli')", 'guardrails', ...args],
    { cwd: repoRoot, ...options },
  );
}

/**
Hand a write that lands in ANOTHER repository to that repository's own
install (#123): its config, its pinned version, its tree. The payload's cwd
is rewritten to the target root too, so a target whose guardrails-core
predates the marker still gates the right tree through its own `cwd` path.

A target with no install of its own is denied when it adopted guardrails
(there is a gate that should have run) and allowed when it did not (there
is nothing to enforce, and its git hooks still run). A delegate that fails
throws, so `decidingHook` denies the write rather than letting it through.
*/
async function delegateToTarget(
  dependencies: CliDependencies,
  stdin: string,
  repoRoot: string,
  { dialect, deadline }: HookRun,
): Promise<void> {
  if (ownCli(repoRoot) === undefined) {
    if (existsSync(path.join(repoRoot, CONFIG_FILE_NAME))) {
      denyPreToolUse(dependencies, targetInstallRemedy(repoRoot), dialect);
    }
    return;
  }
  const result = await runOwnCli(
    dependencies,
    repoRoot,
    ['gate', '--mode=pretooluse', `--dialect=${dialect}`],
    {
      env: {
        ...(dependencies.env ?? process.env),
        [PRETOOLUSE_TARGET]: repoRoot,
        ...(dialect === 'codex' &&
          !isLinkedWorktreeOf(
            repoRoot,
            findGitRoot(dependencies.cwd) ?? dependencies.cwd,
          ) && { [INDEPENDENT_CHECKOUT]: repoRoot }),
        // The delegate decides inside this run's deadline, not a fresh one
        // of its own, which this run's would cut short (#317).
        [HOOK_DEADLINE_VARIABLE]: String(deadline),
      },
      // Valid JSON by now: only a payload `parseHookInput` already parsed
      // reaches here, through `isShellGitWrite`.
      input: JSON.stringify({ ...JSON.parse(stdin), cwd: repoRoot }),
    },
  );
  // A spawn failure needs no clause of its own: `spawnExec` reports it with
  // exit code 1. A kill does: Node reports it as a null code, coalesced to 0.
  if (result.signal !== undefined || result.code !== 0) {
    const killed = result.signal === undefined ? '' : ` on ${result.signal}`;
    throw new Error(
      `the guardrails-core in ${repoRoot} exited ${result.code}${killed}: ` +
        result.stderr.trim(),
    );
  }
  dependencies.stdout(result.stdout);
  dependencies.stderr(result.stderr);
}

/**
The root this run gates in-process, or `undefined` once the write is
decided another way: denied because its target is unknowable, or handed to
the target repository's own install. A delegated run takes its root from
the marker and never delegates again.
*/
async function gateRoot(
  dependencies: CliDependencies,
  input: HookInput,
  stdin: string,
  run: HookRun,
): Promise<string | undefined> {
  const { dialect } = run;
  const marked = (dependencies.env ?? process.env)[PRETOOLUSE_TARGET];
  if (marked !== undefined) {
    return marked;
  }
  const repoRoot = await writeRepoRoot(dependencies, input, dialect);
  if (
    repoRoot === undefined ||
    isCheckoutCli(repoRoot, selfLocation(dependencies))
  ) {
    return repoRoot;
  }
  await delegateToTarget(dependencies, stdin, repoRoot, run);
  return undefined;
}

/**
A hook gate's run: the host it answers, and the instant it must decide by.
*/
interface HookRun {
  dialect: Dialect;
  /**
  Epoch milliseconds (`hookDeadline`).
  */
  deadline: number;
}

/** `gate --mode=pretooluse`: the Copilot commit/push gate. Self-filters on the
shell-tool + git-commit/push command shape rather than relying on hook
matcher config, because VS Code's Copilot hook host ignores matchers — the
command must gate itself regardless of how `.github/hooks` is configured. */
async function gatePreToolUseCommand(
  dependencies: CliDependencies,
  run: HookRun,
): Promise<void> {
  const { dialect } = run;
  const stdin = await dependencies.readStdin();
  const input = parseHookInput(stdin);
  if (
    (await didDenyLockedCapability(dependencies, input, dialect)) ||
    // A read-only guardrails command (#319) writes nothing, and its pattern
    // is quoted text the bypass and git-write readers would take for a
    // command: allowed, silently.
    isReadCommandCall(input) ||
    didDenyStrangerPackage(dependencies, input, dialect) ||
    didDenyForegroundWait(dependencies, input, dialect)
  ) {
    return;
  }
  const call = shellCall(input);
  if (SHELL_TOOLS.test(call.toolName) && isAssembledBypass(call.command)) {
    denyPreToolUse(dependencies, ASSEMBLED_BYPASS, dialect);
    return;
  }
  if (!isShellGitWrite(input)) {
    return; // allow (silent)
  }
  const repoRoot = await gateRoot(dependencies, input, stdin, run);
  if (repoRoot === undefined) {
    return; // decided already: denied, or handed to the target's install
  }
  // A push whose pre-push hook runs the push gate meets a superset of these
  // checks there, under the machine-wide lock. Pre-running them here bought an
  // unlocked, deadline-bounded duplicate. A commit is unchanged.
  if (
    isPlainPush(shellCall(input)) &&
    (await isPushGatedByHook(dependencies.exec, repoRoot))
  ) {
    return; // allow (silent): the pre-push hook is the gate
  }
  const config = loadConfig(repoRoot);
  if (didStandDownForFixer(dependencies, input, repoRoot, config, dialect)) {
    return;
  }
  // Quiet: this rung answers a hook with a JSON decision.
  const base = await resolveBase(dependencies, repoRoot, config);
  const {
    violations,
    findings,
    blocked,
    delegation,
    unreadable,
    direct,
    release,
    loopAdditions,
  } = await runCommitGate({
    ...commitGateOptionsFromConfig(
      repoRoot,
      config,
      dependencies.exec,
      base.base,
      dialect,
    ),
    sessionId: input.sessionId,
    // Staged for a commit, as `.husky/pre-commit` asks for: under branch
    // scope every agent commit re-mutated the whole branch -- untracked
    // files included -- until it outgrew the hook deadline.
    changedScope: writeScope(shellCall(input)),
    isIndependentCheckout:
      (dependencies.env ?? process.env)[INDEPENDENT_CHECKOUT] === repoRoot,
    isPointerAbsolute: isTargetElsewhere(
      dependencies,
      input,
      repoRoot,
      dialect,
    ),
    // Stryker stops in time for this gate to decide on everything else
    // (#317); a rung with no deadline measures what it left.
    mutationBudgetEnd: mutationBudgetEnd(
      run.deadline,
      config.mutationLock.stopGraceSeconds,
    ),
  });
  if (!blocked) {
    allowCommit(dependencies, { release, violations }, dialect);
    return;
  }
  if (unreadable !== undefined) {
    // Denied, never allowed-with-a-warning, and not softened by `warn`: this
    // rung stands in front of the agent's own `git commit`, so allowing here
    // would let a suppression reach a commit that nothing audited (#92).
    denyPreToolUse(dependencies, unreadableDiffMessage(unreadable), dialect);
    return;
  }
  // No `delegation === undefined` branch: `blocked` narrows the result union,
  // so the compiler already knows a block with no `direct` carries one. That
  // is the point of the union -- the guard it replaces was unreachable code
  // the tests could never reach and a mutant could therefore never be killed
  // on.
  const reason =
    direct === undefined
      ? delegatedCommitReason({
          violations,
          findingCount: findings.length,
          delegation,
          repoRoot,
          dialect,
          loopAdditions,
        })
      : directPointer(direct, loopAdditions) +
        advisoryNote(advisoryViolations(violations));
  // Under `warn` the gate reports and allows. stderr rather than a deny payload,
  // because both hook dialects treat a deny payload as the block itself — there
  // is no "allow, but say this" channel — and stderr still surfaces in the
  // transcript. It prints the same detail its commit-gate sibling does: counts
  // alone on a hook that then allows the commit through are exactly what makes
  // a warn read as a pass.
  if (config.enforcement === 'warn') {
    printGateDetail(dependencies, violations, findings);
    dependencies.stderr(`${reason}\n`);
    dependencies.stderr(NOT_BLOCKING_NOTE);
    return;
  }
  const deny = formatPreToolUseDeny(withReleaseLine(reason, release), dialect);
  dependencies.stdout(JSON.stringify(deny));
}

/**
Is the checkout this commit lands in another one than the session's (#349)?
Then its pointer names the manifest absolutely: read from the session's
checkout, a path relative to the target names that checkout's own manifest
of the same id, which can be a stale one from an earlier loop.

A delegated run is always elsewhere: its payload cwd was rewritten to the
target, so the marker is the only trace of where the commit came from. The
session's checkout is the one its Stop gate reads (`sessionCwd`), and only
the pointer's form depends on it, never which repository is gated. Compared
by real path, since one directory can have two names (macOS's `/var` is
`/private/var`).
*/
function isTargetElsewhere(
  dependencies: CliDependencies,
  input: HookInput,
  repoRoot: string,
  dialect: Dialect,
): boolean {
  if ((dependencies.env ?? process.env)[PRETOOLUSE_TARGET] !== undefined) {
    return true;
  }
  const session = sessionCwd(dependencies, input, dialect) ?? dependencies.cwd;
  const sessionRoot = findGitRoot(session) ?? session;
  return realDirectory(sessionRoot) !== realDirectory(repoRoot);
}

/**
`directory` by its real path, or as given when it does not exist: a
session's cwd can have been removed while the session runs.
*/
function realDirectory(directory: string): string {
  return realPathIfPresent(directory) ?? directory;
}

/**
Stand the commit rung down while a fixer of this session is in flight
(decision 29), and say whether it did. Before `runCommitGate`, so no
analyzer runs and no manifest, marker, clone record, loop state or lease
claim moves: a gate run mid-fix would re-ladder the loop under its own fixer.
Only `waitedAt` is stamped, which bounds the wait to one per fresh sighting
(decision 30). A call with no session -- the git hook -- never waits.
*/
function didStandDownForFixer(
  dependencies: CliDependencies,
  input: HookInput,
  repoRoot: string,
  config: RepoConfig,
  dialect: Dialect,
): boolean {
  const { sessionId } = input;
  if (sessionId === undefined) {
    return false;
  }
  const directory = stateDirectory(repoRoot);
  const leases = loadLeases(directory);
  const now = Date.now();
  const lease = findHonouredWait(leases, sessionId, now);
  if (lease === undefined) {
    return false;
  }
  saveLeases(directory, withWait(leases, lease.owner, now));
  const reason =
    `guardrails: ${stillWorkingPointer(lease)} End your turn; you are woken ` +
    `when it reports.`;
  if (config.enforcement === 'warn') {
    dependencies.stderr(`${reason}\n`);
    dependencies.stderr(NOT_BLOCKING_NOTE);
  } else {
    denyPreToolUse(dependencies, reason, dialect);
  }
  return true;
}

/**
Allow an agent's commit the gate passed. In Claude Code a deferred mutation
run (#317) and a release line (#298) ride along as context, the one thing a
passing PreToolUse hook can say to the agent: its stderr is not shown.
Copilot and Codex have no such channel, so there the allow stays silent, as
it is with nothing to say.
*/
function allowCommit(
  dependencies: CliDependencies,
  passed: { release: string | undefined; violations: readonly Violation[] },
  dialect: Dialect,
): void {
  const deferred = deferredMutationNote(passed.violations);
  const lines = [
    deferred === undefined ? undefined : `guardrails: ${deferred}`,
    passed.release,
  ].filter((line) => line !== undefined);
  if (dialect !== 'claude' || lines.length === 0) {
    return;
  }
  const context = formatPreToolUseContext(lines.join('\n\n'));
  dependencies.stdout(JSON.stringify(context));
}

/**
A deny reason, with the release line of the same run after it (#298).
*/
function withReleaseLine(reason: string, release: string | undefined): string {
  return release === undefined ? reason : `${reason}\n\n${release}`;
}

const CONFIG_FILE = CONFIG_FILE_NAME;

/** `sanctions-check`: CI approval-visibility gate for the diff-auditor's escape
hatch. It can only FAIL on a malformed `sanctionedSuppressions` entry in the
head config (exit 1, listing each). A newly-granted exemption — a key absent
from the merge-base config, or a key whose total count increased — is never a
failure: it is printed prominently for the reviewer and the check exits 0, so
it can be a required status check without deadlocking the very merge that
constitutes its approval. The gate itself (`runCommitGate`) is what enforces
reality: an occurrence beyond the declared count still blocks the commit
regardless of what this check reports. See src/sanctions.ts. */
/**
The grants a branch introduces, one list per form, for `reportNewGrants`.
*/
interface NewGrants {
  keyed: readonly SanctionGrant[];
  files: readonly SanctionedFile[];
  tools: readonly FixerTool[];
}

/**
Print the exemptions this branch introduces, for the reviewer whose merge IS
the approval.

Each form gets its OWN heading on purpose. A path grant covers every
occurrence of one kind in one file, with no count bounding it and nothing
re-deriving it afterwards; a keyed grant is exact and verified every run; a
tool grant lets a confined fixer call an MCP tool with any input (#319).
Someone skimming this output should never have to work out which kind they
are being asked to approve.

Extracted from `sanctionsCheckCommand` because adding the second form pushed
that function to cyclomatic 15, which `fallow health` caught at the pre-push
gate; each form's section is its own function for the same reason.
*/
function reportNewGrants(
  dependencies: CliDependencies,
  grants: NewGrants,
): void {
  const total = grants.keyed.length + grants.files.length + grants.tools.length;
  if (total === 0) {
    dependencies.stderr(
      'guardrails: no new diff-auditor exemptions granted.\n',
    );
    return;
  }
  reportKeyedGrants(dependencies, grants.keyed);
  reportFileGrants(dependencies, grants.files);
  reportToolGrants(dependencies, grants.tools);
}

function reportKeyedGrants(
  dependencies: CliDependencies,
  grants: readonly SanctionGrant[],
): void {
  if (grants.length === 0) {
    return;
  }
  dependencies.stderr(
    `guardrails: ${grants.length} new diff-auditor exemption(s) granted on ` +
      `this branch (reviewed by merging this pull request):\n`,
  );
  for (const line of formatGrantReport(grants)) {
    dependencies.stderr(`${line}\n`);
  }
}

/**
Labelled apart from the keyed grants, because a path grant is the broader of
the two: it covers every occurrence of one kind in one file, with no count
bounding it, and review is its only safeguard.
*/
function reportFileGrants(
  dependencies: CliDependencies,
  fileGrants: readonly SanctionedFile[],
): void {
  if (fileGrants.length === 0) {
    return;
  }
  dependencies.stderr(
    `guardrails: ${fileGrants.length} new WHOLE-FILE exemption(s) granted ` +
      `on this branch. These cover every occurrence of a kind in a file, ` +
      `with no count to bound them:\n`,
  );
  for (const file of fileGrants) {
    dependencies.stderr(`  - ${file.path} [${file.kind}]: ${file.reason}\n`);
  }
}

/**
`fixerTools` grants are not diff-auditor exemptions, but they are the same
kind of decision: the developer gives one, and review is what approves it.
*/
function reportToolGrants(
  dependencies: CliDependencies,
  tools: readonly FixerTool[],
): void {
  if (tools.length === 0) {
    return;
  }
  dependencies.stderr(
    `guardrails: ${tools.length} new fixerTools grant(s) on this branch. A ` +
      `confined fixer may call each tool with any input:\n`,
  );
  for (const tool of tools) {
    dependencies.stderr(`  - ${tool.name}: ${tool.reason}\n`);
  }
}

/**
A declared budget that no longer matches the source. Factual, not a judgment
about whether the exemption is deserved, so it blocks: an over-provisioned
budget silently shrinks how much the auditor is watching.
*/
function reportCountDrift(
  dependencies: CliDependencies,
  drift: readonly SanctionCountDrift[],
): void {
  for (const entry of drift) {
    dependencies.stderr(
      `  - ${entry.key}: declared ${entry.declared}, found ${entry.actual}\n`,
    );
  }
  dependencies.stderr(
    `guardrails: ${drift.length} sanctionedSuppressions entry(ies) in ` +
      `${CONFIG_FILE} no longer match the source. Update \`count\` to the ` +
      `number of occurrences that remain, or drop the entry if the ` +
      `suppression is gone.\n`,
  );
}

/**
A granted Stryker directive whose SCOPE has moved (#79).

Blocks for the same reason the count guard does, and with more urgency: the
over-extension case is a fail-open. An unbound `restore` lets its `disable`
run to end of file, so the mutants after it are never generated and the
mutation score reads clean — nothing else in the loop can notice.
*/
function reportPlacementIssues(
  dependencies: CliDependencies,
  issues: readonly SanctionPlacementIssue[],
): void {
  for (const issue of issues) {
    dependencies.stderr(
      `  - ${issue.file}:${issue.line} ${issue.text} — ${issue.detail}\n`,
    );
  }
  dependencies.stderr(
    `guardrails: ${issues.length} granted Stryker directive(s) no longer ` +
      `cover what they were granted for. A \`restore\` only binds when a ` +
      `statement follows it, and a \`disable\` with no binding \`restore\` ` +
      `runs to end of file — silencing every mutant after it at a green ` +
      `score. Move the directive, or close the region.\n`,
  );
}

/**
A Swift stack's import count that its rules file no longer matches
(`swift-pack/import-counts.ts`). Factual, like a sanction count that
drifted, so it blocks: a deleted rule is a boundary nobody approved
loosening.
*/
function reportImportCountDrift(
  dependencies: CliDependencies,
  drifts: readonly ImportCountDrift[],
): void {
  for (const drift of drifts) {
    const declared =
      drift.declared === undefined ? 'nothing' : String(drift.declared);
    dependencies.stderr(
      `  - ${drift.root}: importCounts.${drift.what} declares ${declared}, ` +
        `${drift.file} has ${drift.found}\n`,
    );
  }
  dependencies.stderr(
    `guardrails: ${drifts.length} import count(s) in ${CONFIG_FILE} no ` +
      `longer match a Swift stack’s import rules. A rule or a name was ` +
      `removed or added without its count: change the count only with the ` +
      `developer’s approval, as for a sanction.\n`,
  );
}

async function sanctionsCheckCommand(
  dependencies: CliDependencies,
): Promise<number> {
  const headText = readConfigText(dependencies.cwd);
  const {
    valid: headSanctions,
    files: headFiles,
    tools: headTools,
  } = parseSanctionsJson(headText ?? '');
  const readSource = repoSourceReader(dependencies.cwd);
  // The three FACTUAL failures, in one precedence, shared with the local rungs
  // (#103). Each is rendered here with its own remediation paragraph; the rungs
  // render the same result as manifest violations. What must never differ
  // between them is the ORDER -- a stale count means the source moved under the
  // policy file, and every placement report that follows would be noise about
  // the same one defect -- so the order lives in `sanctionIntegrity`, once.
  const integrity = sanctionIntegrity(headText, readSource);
  if (integrity.kind === 'malformed') {
    printViolations(
      dependencies,
      toMalformedViolations(integrity.entries, CONFIG_FILE),
    );
    dependencies.stderr(
      `guardrails: ${integrity.entries.length} malformed sanction entry(ies) in ` +
        `${CONFIG_FILE} — fix before merging.\n`,
    );
    return 1;
  }
  if (integrity.kind === 'drift') {
    reportCountDrift(dependencies, integrity.entries);
    return 1;
  }
  if (integrity.kind === 'placement') {
    reportPlacementIssues(dependencies, integrity.entries);
    return 1;
  }

  const config = loadConfig(dependencies.cwd);
  const stacks = Object.values(config.stacks.configured ?? {});
  const importDrift = importCountDrift(stacks, readSource);
  if (importDrift.length > 0) {
    reportImportCountDrift(dependencies, importDrift);
    return 1;
  }
  // Resolve the base branch first: in a CI checkout it exists only as
  // `origin/<branch>`, and an unresolved merge-base would silently make every
  // entry read as newly granted -- turning the one report a reviewer relies on
  // into 40 lines of noise.
  const resolved = await resolveBaseReference(
    dependencies.exec,
    dependencies.cwd,
    config.baseBranch,
  );
  const baseReference = resolved.ref ?? config.baseBranch;
  const mergeBase = await dependencies.exec(
    'git',
    ['merge-base', baseReference, 'HEAD'],
    {
      cwd: dependencies.cwd,
    },
  );
  const sha = mergeBase.stdout.trim();
  const ref = sha && mergeBase.code === 0 ? sha : baseReference;
  const base = await dependencies.exec(
    'git',
    ['show', `${ref}:${CONFIG_FILE}`],
    {
      cwd: dependencies.cwd,
    },
  );
  // A missing base file (first adoption of guardrails) means nothing is known
  // yet, so every entry on the branch reads as newly granted. Expressed as
  // parsing an EMPTY config rather than defaulting two arrays: `{}` is exactly
  // what "no base policy" means, and it leaves no `?? []` whose
  // ArrayDeclaration mutant would be provably equivalent and need a sanctioned
  // suppression. (StringLiteral is globally excluded in stryker.conf.json, so
  // the literal introduces no mutant of its own.)
  const baseText = base.code === 0 ? base.stdout : '{}';
  const baseParsed = parseSanctionsJson(baseText);
  reportNewGrants(dependencies, {
    keyed: newlySanctioned(baseParsed.valid, headSanctions),
    files: newlySanctionedFiles(baseParsed.files, headFiles),
    tools: newlyGrantedFixerTools(baseParsed.tools, headTools),
  });
  // What the branch did to a Swift stack that the diff auditor cannot see
  // as an added line. Printed like a grant, and for the same reader.
  const changes = stackChangeReport(parseStacksJson(baseText), stacks);
  for (const line of changes) {
    dependencies.stderr(`${line}\n`);
  }
  return 0;
}

/**
Read a violations manifest the caller named. The path is agent-supplied
input, so it is confined to the repo the same way every other path in this
CLI is: reading outside it on the strength of an argument is the over-read
the scope-lock exists to prevent. Returns `undefined` when the path is
unusable, so the caller can fail rather than silently derive nothing.
*/
function readManifest(
  dependencies: CliDependencies,
  manifest: string,
): Violation[] | undefined {
  if (!isWithinRepo(dependencies.cwd, manifest)) {
    dependencies.stderr(
      `guardrails: ${manifest} is outside the repository; refusing to read it.\n`,
    );
    return undefined;
  }
  const { parsed } = readJsonFile(path.resolve(dependencies.cwd, manifest));
  if (!Array.isArray(parsed)) {
    dependencies.stderr(
      `guardrails: no readable violations manifest at ${manifest}.\n`,
    );
    return undefined;
  }
  return parsed.filter((entry) => isViolation(entry));
}

/**
`sanction`: DERIVE the grant entry each added suppression would need, and
install nothing.

The key is `file|kind|text` where `text` must match the auditor's lexer
exactly, so a hand-written key is a guess until `sanctions-check` says
otherwise — and the recorded cost of having no derivation path was an agent
reverse-engineering `audit.d.ts` out of `dist/`, then editing the policy file
57 times from the main thread. There is deliberately no `--apply`: see
src/sanction-proposal.ts.
*/
async function sanctionCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  // `flag` reads `--from=<path>` only, so a space-separated `--from x.json`
  // parses as NO flag and would fall through to the working diff -- deriving
  // proposals from a different scope than the caller asked for, silently. A
  // quiet wrong-mode answer is the exact failure this command exists to remove.
  // Checked on the BARE token alone rather than as "no value AND a bare
  // --from": the compound form's first clause can never be false when the
  // second is true, which is an equivalent mutant, and a caller who wrote both
  // spellings is ambiguous enough to reject anyway.
  if (rest.includes('--from')) {
    dependencies.stderr(
      'guardrails: --from takes its value with an equals sign: ' +
        `\`${LAUNCHER} sanction --from=<manifest>\`.\n`,
    );
    return 1;
  }
  const manifest = flag(rest, 'from');
  const { valid, files } = parseSanctionsJson(
    readConfigText(dependencies.cwd) ?? '',
  );
  const context: SanctionProposalContext = {
    readSource: repoSourceReader(dependencies.cwd),
    sanctions: valid,
    files,
  };
  const derived =
    manifest === undefined
      ? await derivedFromDiff(dependencies, context)
      : await derivedFromManifest(dependencies, manifest, context);
  if (derived === undefined) {
    return 1;
  }
  for (const line of formatSanctionReport(
    derived.suppressions,
    derived.clones,
  )) {
    dependencies.stderr(`${line}\n`);
  }
  return 0;
}

/**
What `sanction` derives: the suppressions in scope and the clone groups.
*/
interface SanctionScope {
  suppressions: SanctionDerivation;
  clones: CloneDerivation;
}

async function derivedFromDiff(
  dependencies: CliDependencies,
  context: SanctionProposalContext,
): Promise<SanctionScope> {
  const diff = await dependencies.exec('git', ['diff', 'HEAD'], {
    cwd: dependencies.cwd,
  });
  return {
    suppressions: proposeSanctions(
      auditDiff(diff.stdout, { readSource: context.readSource }),
      context,
    ),
    clones: { proposals: [], missing: [], reshaped: 0 },
  };
}

async function derivedFromManifest(
  dependencies: CliDependencies,
  manifest: string,
  context: SanctionProposalContext,
): Promise<SanctionScope | undefined> {
  const violations = readManifest(dependencies, manifest);
  if (violations === undefined) {
    return undefined;
  }
  const clones = await cloneProposalsFor(dependencies, violations, context);
  if (clones === undefined) {
    return undefined;
  }
  return {
    suppressions: proposeSanctions(
      findingsFromManifest(violations, context.readSource),
      context,
    ),
    clones,
  };
}

/**
The clone groups a manifest names, from fallow's CURRENT report (#365):
the directive must sit directly above an instance's start line as fallow
reports it now, so a line remembered from the block could put it one line
off. fallow runs only when the manifest holds a duplication finding, and
`undefined` means its output was no clone report.
*/
async function cloneProposalsFor(
  dependencies: CliDependencies,
  violations: readonly Violation[],
  context: SanctionProposalContext,
): Promise<CloneDerivation | undefined> {
  if (violations.every((violation) => violation.ruleId !== DUPLICATION_RULE)) {
    return withoutCloneReport(violations);
  }
  const result = await dependencies.exec(
    binResolver(dependencies.cwd)('fallow'),
    [...FALLOW_DUPES_ARGS],
    { cwd: dependencies.cwd },
  );
  const current = parseFallowCloneGroups(result.stdout);
  if (current === undefined) {
    dependencies.stderr(
      "guardrails: could not read fallow's clone report; nothing derived.\n",
    );
    return undefined;
  }
  return proposeCloneSanctions(
    namedGroups(violations, current),
    current,
    context,
  );
}

/**
The manifest `fixer-check` was named, or the one line saying why it cannot be.
*/
type NamedManifest =
  | { id: string; manifest: Violation[]; refusal?: undefined }
  | { refusal: string };

/**
The manifest `fixer-check` was named, or the one line saying why it cannot
be used. The path is resolved against the git root, as the pointer that
printed it was, and must name a manifest in this checkout's own state
directory: the command reads nothing else on an argument's strength.
*/
function namedManifest(
  repoRoot: string,
  rest: readonly string[],
): NamedManifest {
  const [argument, ...extra] = rest;
  if (argument === undefined || extra.length > 0) {
    return {
      refusal:
        `${FIXER_CHECK_COMMAND} takes one argument, the manifest path its ` +
        `pointer printed.`,
    };
  }
  const resolved = path.resolve(repoRoot, argument);
  const id = path.basename(resolved, '.last.json');
  if (resolved !== manifestFile(stateDirectory(repoRoot), id)) {
    return {
      refusal:
        `${argument} is not a manifest in this checkout's state directory; ` +
        `refusing to read it.`,
    };
  }
  const { parsed } = readJsonFile(resolved);
  return Array.isArray(parsed)
    ? { id, manifest: parsed.filter((entry) => isViolation(entry)) }
    : { refusal: `no readable violations manifest at ${argument}.` };
}

/**
The checkout whose manifest `fixer-check` was named: the one an absolute
path sits in (decision 11), else the cwd's, which a relative path is
resolved against. `namedManifest` still checks the path names a manifest
of that checkout's own state directory.
*/
function manifestCheckout(cwdRoot: string, rest: readonly string[]): string {
  const [argument] = rest;
  return argument !== undefined && path.isAbsolute(argument)
    ? (findGitRoot(path.dirname(argument)) ?? cwdRoot)
    : cwdRoot;
}

/**
Run `fixer-check` through the install of the checkout its manifest lives in
(decision 11), as `delegateToTarget` runs a gate: that checkout's config,
pinned version and tree. A refactorer whose cwd is the parent checkout
reaches a nested worktree's manifest this way. The delegate's exit code is
passed through; a checkout with no install of its own, or a delegate that
was killed, exits 2.
*/
async function delegateFixerCheck(
  dependencies: CliDependencies,
  repoRoot: string,
  rest: readonly string[],
): Promise<number> {
  if (ownCli(repoRoot) === undefined) {
    dependencies.stderr(
      `guardrails: ${repoRoot} has no guardrails-core installed inside it, ` +
        `so its fixer-check cannot run. Run \`npm ci\` in ${repoRoot}, then ` +
        `run the line again.\n`,
    );
    return 2;
  }
  const result = await runOwnCli(dependencies, repoRoot, [
    FIXER_CHECK_COMMAND,
    ...rest,
  ]);
  dependencies.stdout(result.stdout);
  dependencies.stderr(result.stderr);
  if (result.signal !== undefined) {
    dependencies.stderr(
      `guardrails: the fixer-check in ${repoRoot} was killed on ` +
        `${result.signal}.\n`,
    );
    return 2;
  }
  return result.code;
}

function recordNothing(): void {
  // fixer-check writes no guardrails state, a remembered base included.
}

/**
The base-reference cache with its writes dropped: fixer-check reads a
remembered base and records none. A stale entry costs it one `gh` call.
*/
function readOnlyBaseCache(repoRoot: string): BaseReferenceCache {
  return { read: baseReferenceCache(repoRoot).read, write: recordNothing };
}

/**
`fixer-check <manifest>` (#287): re-run the checks behind one manifest and
print what is still there and what is new. Read-only: it goes through
`runFixerCheck` alone, never a gate, so it writes no manifest, marker,
lease, decision, run-log row or clone record. Exit 0 when both lists are
empty and every analyzer gave a verdict, 1 when not, 2 when the manifest
cannot be used.
*/
async function fixerCheckCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  const repoRoot = manifestCheckout(await commandRepoRoot(dependencies), rest);
  const named = namedManifest(repoRoot, rest);
  if (named.refusal !== undefined) {
    dependencies.stderr(`guardrails: ${named.refusal}\n`);
    return 2;
  }
  if (!isCheckoutCli(repoRoot, selfLocation(dependencies))) {
    return delegateFixerCheck(dependencies, repoRoot, rest);
  }
  const config = loadConfig(repoRoot);
  // Quiet, as the hook rungs resolve it: a fixer reads the report on stdout.
  const base = await resolveBase(dependencies, repoRoot, config, {
    cache: readOnlyBaseCache(repoRoot),
  });
  const report = await runFixerCheck({
    exec: dependencies.exec,
    repoRoot,
    baseBranch: base.base,
    rung: manifestRung(named.id),
    manifestId: named.id,
    manifest: named.manifest,
    settings: verifySettingsOf(config),
    resolveBin: binResolver(repoRoot),
    alwaysRun: config.fixerCheck.alwaysRun,
  });
  dependencies.stdout(report.text);
  return report.isPassed ? 0 : 1;
}

/**
Exit code for an audit that could not read its input.

Distinct from 1, which means "findings were found": a caller reading this
command's exit code has to be able to tell "nothing to report" from "nothing
was examined". Returning 0 for a killed `git diff` reported a clean audit of
a diff nobody had seen (#92).
*/
const AUDIT_UNREADABLE_EXIT = 2;

async function auditCommand(dependencies: CliDependencies): Promise<number> {
  const args = ['diff', 'HEAD'];
  const diff = await dependencies.exec('git', args, { cwd: dependencies.cwd });
  if (diff.signal !== undefined) {
    dependencies.stderr(
      `guardrails: ${unreadableDiffMessage({
        command: `git ${args.join(' ')}`,
        signal: diff.signal,
      })}\n`,
    );
    return AUDIT_UNREADABLE_EXIT;
  }
  const findings = auditDiff(diff.stdout, {
    readSource: repoSourceReader(dependencies.cwd),
  });
  for (const finding of findings) {
    dependencies.stderr(
      `${finding.file}:${finding.line} ${finding.kind}: ${finding.text}\n`,
    );
  }
  return findings.length > 0 ? 1 : 0;
}

function stateCommand(
  dependencies: CliDependencies,
  sessionId: string,
): number {
  const directory = stateDirectory(dependencies.cwd);
  dependencies.stdout(
    `${JSON.stringify(
      {
        session: loadSession(directory, sessionId),
        recurrence: loadRecurrence(directory),
      },
      null,
      2,
    )}\n`,
  );
  return 0;
}

/**
`guardrails report` — where the work landed (#83). Reads the durable decision
log and prints the delegation share, the escalation causes, and the rules
behind them.
*/
function reportCommand(dependencies: CliDependencies): number {
  const directory = stateDirectory(dependencies.cwd);
  const decisions = summarizeDecisions(readDecisions(directory));
  const refusals = summarizeRefusals(readRefusals(directory));
  dependencies.stdout(
    formatDecisionReport(decisions) +
      formatRefusalReport(refusals) +
      formatLoopAdditionsReport(directory),
  );
  return 0;
}

function denyPreToolUse(
  dependencies: CliDependencies,
  reason: string,
  dialect: Dialect,
): void {
  dependencies.stdout(JSON.stringify(formatPreToolUseDeny(reason, dialect)));
}

/**
Read-family tool names across dialects: Claude's `Read`, `Grep` and `Glob`,
Copilot's `view` and `search` (whose documented aliases are `Grep`/`Glob`,
already covered).

Search belongs here, not in the edit branch below. `hookFilePaths` reads
`tool_input.path`, which on `Grep`/`Glob` is the directory to search rather
than a file to change — so before search joined this list, a fixer grepping
its own repository was denied as an unlisted WRITE target, and the tool was
useless the moment it was granted.

They are reads, and they take the read rule: anywhere inside the repo, never
outside it. A search rooted outside would reach exactly what the read-lock
exists to keep out (the user's `~/.claude` memory, say) one `pattern` at a
time, which is why granting the tools did not mean exempting them.
*/
const READ_TOOLS = /^(?:read|view|grep|glob|search)$/i;

function isReadTool(toolName: string | undefined): boolean {
  // Equivalent mutant on the `!== undefined` half: READ_TOOLS.test(undefined)
  // tests the string "undefined", which the anchored pattern rejects anyway.
  // Stryker disable next-line ConditionalExpression
  return toolName !== undefined && READ_TOOLS.test(toolName);
}

/**
The agent types the scope-lock is FOR, as the hosts report them.

Not agent-settable: the host writes these fields, so a fixer cannot rename
itself out of the lock.
*/
const FIXER_AGENT_TYPES: ReadonlySet<string> = new Set([
  'guardrail-fixer',
  'guardrail-fixer-thorough',
  // The structural fixer (#287). It joins the set in the commit that adds it,
  // before any routing names it: a reported type outside this set is not
  // confined at all.
  'guardrail-refactorer',
]);

/**
Does the host's reported `agentType` name a fixer (#313)?

A host namespaces an agent it loaded from a plugin as `<namespace>:<agent>`
-- Claude Code reported `guardrails-plugin:guardrail-fixer` for a
`--plugin-dir` install -- and the namespace depends on how the plugin was
installed. Only the name after the last `:` says which agent it is, so that
is what is matched. Matching the raw string failed OPEN: an unrecognised
type with an `agentId` is an ordinary subagent, and is not confined at all.
*/
function isFixerType(agentType: string): boolean {
  return FIXER_AGENT_TYPES.has(agentType.slice(agentType.lastIndexOf(':') + 1));
}

/**
What a Stop payload says of the session's fixers in flight (decision 30):
the `subagent` entries of `background_tasks` whose type is a fixer's. Only
on Claude Code: Codex and Copilot report no such list, and their Stop never
stands down, so a lease seen working must not stand it down either.
*/
function fixersInFlight(
  input: HookInput,
  dialect: Dialect,
): FixersInFlight | undefined {
  if (dialect !== 'claude') {
    return undefined;
  }
  return {
    listed: input.backgroundTasks
      ?.filter((task) => task.type === 'subagent')
      .map((task) => task.agentType ?? '')
      .filter((agentType) => isFixerType(agentType)),
  };
}

/**
Should this caller be confined to the violations manifest?

The manifest is keyed by SESSION, and a subagent shares its parent's session
id -- so without agent identity the lock cannot tell the fixer from the main
agent or from a sibling subagent fanned out in parallel, and confines all of
them.

A PRESENT `agentId` is read the same way on every host: the fixer types are
confined, any other reported type is not, and a subagent whose type we
somehow did not get is confined -- unknown is not "not the fixer". The host
writes these fields, so a fixer cannot rename itself out of the lock.

An ABSENT one is where the hosts differ, and `isAbsenceMainThread` carries
that:

- **claude** reports identity on every hook event, and its SDK documents
  `agent_id` as present only inside a subagent -- "Absent for the main
  thread, even in --agent sessions". Absence positively identifies the MAIN
  THREAD, which is never the fixer.
- **codex** has reported subagent identity on `PreToolUse` since
  openai/codex#22882, but its main-thread payload is identical to every
  payload an older Codex sent, fixer included. So absence means "main
  thread" only once this session has shown a present `agent_id` (see
  `isAgentIdentityReported`); until then the session-scoped lock stands,
  because Codex has no per-agent tool allowlist and this hook is its only
  enforcement.
- **copilot** is read the way Codex is (#287). GitHub's hooks reference
  says a hook fired inside a subagent carries `agentId` and, when known,
  `agentType`, but this repo has only ever seen a `preToolUse` with
  neither. So absence means "main thread" only once this session
  has shown a present `agentId`; until then everyone in the session is
  confined. If Copilot never sends one, nothing changes.
*/
function isFixerCaller(
  input: HookInput,
  isAbsenceMainThread: boolean,
): boolean {
  return input.agentId === undefined
    ? !isAbsenceMainThread
    : input.agentType === undefined || isFixerType(input.agentType);
}

/**
Is this a call the host positively attributes to a fixer -- a fixer TYPE,
not merely a caller the lock confines? Only that is evidence the fixer is
alive; a heartbeat from anything else would keep a dead fixer's lease
looking held.
*/
function isReportedFixer(input: HookInput): boolean {
  // No type is no fixer type: `?? ''` rather than a separate guard, which
  // would be redundant at runtime and exist only to narrow for the compiler.
  return input.agentId !== undefined && isFixerType(input.agentType ?? '');
}

/**
Whether a missing `agentId` identifies the main thread on this dialect, for
this session -- see `isFixerCaller`. Read-only: `isAbsenceMainThread` is the
variant that also records what the call proves.
*/
function isMainThreadWhenAbsent(
  dialect: Dialect,
  directory: string,
  sessionId: string,
): boolean {
  return (
    dialect === 'claude' ||
    dialect === 'antigravity' ||
    isAgentIdentityReported(directory, sessionId)
  );
}

/**
`isMainThreadWhenAbsent`, recording the proof as it goes: a Codex or
Copilot call that carries an `agentId` settles the question for the calls
after it.
*/
function isAbsenceMainThread(
  input: HookInput,
  dialect: Dialect,
  directory: string,
  sessionId: string,
): boolean {
  const isMainThread = isMainThreadWhenAbsent(dialect, directory, sessionId);
  // Claude's absence is always the main thread, so only the dialects that
  // must learn it reach the record.
  if (!isMainThread && input.agentId !== undefined) {
    markAgentIdentityReported(directory, sessionId);
  }
  return isMainThread;
}

/**
Stamp the session's fixer leases as seen working (see
`FixerLease.lastSeenAt`), or as reported when the call is the fixer's
`fixer-check` line (see `FixerLease.isReported`), in every checkout the call
touches. The fixer's own tool calls pass through this hook, which makes it
the one place its liveness is visible to the gates waiting on it.
*/
function recordFixerHeartbeat(
  roots: readonly string[],
  sessionId: string,
  now: number,
  isReport: boolean,
): void {
  const unique = new Set(roots.map((entry) => path.resolve(entry)));
  for (const root of unique) {
    const directory = stateDirectory(root);
    const leases = loadLeases(directory);
    const next = isReport
      ? withReport(leases, sessionId)
      : withHeartbeat(leases, sessionId, now);
    if (next.some((lease, index) => lease !== leases[index])) {
      saveLeases(directory, next);
    }
  }
}

/**
Whether the scope-lock applies to this caller, given an open fix loop --
and, as a side effect, the bookkeeping that caller's identity proves: a
Codex `agent_id` settles how to read its absence for the rest of the
session, and a fixer's call is its heartbeat, or its report when the call
is its `fixer-check` line (decision 22).
*/
function isConfinedCaller(
  input: HookInput,
  dialect: Dialect,
  repoRoot: string,
  roots: readonly string[],
  now: number,
  scope: SessionScope,
): boolean {
  const sessionId = input.sessionId ?? 'default';
  if (isReportedFixer(input)) {
    recordFixerHeartbeat(roots, sessionId, now, isCheckLineCall(input, scope));
  }
  return isFixerCaller(
    input,
    isAbsenceMainThread(input, dialect, stateDirectory(repoRoot), sessionId),
  );
}

/**
Is this caller held to the capability lock (#287)?

A caller the host names as a fixer always is, whether or not a loop is open:
with none open its allowed set is simply empty. While a loop is open, so is
any caller the scope-lock confines -- on Codex before the session has shown
identity, that is everyone.

Read-only: it records neither identity nor a heartbeat, so the commit gate
can ask the same question without leaving a trace.
*/
function isCapabilityLocked(
  input: HookInput,
  dialect: Dialect,
  repoRoot: string,
  isLoopOpen: boolean,
): boolean {
  return (
    isReportedFixer(input) ||
    (isLoopOpen &&
      isFixerCaller(
        input,
        isMainThreadWhenAbsent(
          dialect,
          stateDirectory(repoRoot),
          input.sessionId ?? 'default',
        ),
      ))
  );
}

/**
The capability lock's reason for denying this call, or `undefined` when it
allows it (#287).

A locked caller gets no shell and no MCP, with three exemptions: a shell call
whose command is STRICTLY equal to one of `scope.checkLines` (no trimming and
no normalising -- anything that is not the line is not the line); a shell
call running a read-only command (#319); and an MCP tool the developer named
in `fixerTools`. The reason names the allowed lines, so the fixer learns the
exact spelling from the hook even if the main agent never passed it on.

Shared by `scope-check` and the commit gate's PreToolUse hook, which both see
a Claude `Bash` call and must give it the same answer.
*/
function capabilityDenial(
  input: HookInput,
  dialect: Dialect,
  repoRoot: string,
  scope: SessionScope,
): string | undefined {
  const toolName = input.toolName ?? '';
  const isShell = SHELL_TOOLS.test(toolName);
  if (!isShell && !toolName.startsWith('mcp__')) {
    return undefined;
  }
  if (
    !isCapabilityLocked(input, dialect, repoRoot, scope.active) ||
    isCheckLineCall(input, scope) ||
    isReadCommandCall(input) ||
    isGrantedMcpCall(toolName, repoRoot)
  ) {
    return undefined;
  }
  return capabilityReason(scope.checkLines);
}

/**
Is this an MCP call the developer granted fixers in `fixerTools` (#319)?

The config is read only here, last, so only a locked caller's otherwise
denied call pays for the file read. No `mcp__` test first: the parser drops
every name that is not an MCP tool, so a shell tool can never match, and the
test would be a mutant no case can kill. A malformed entry was dropped too,
failing closed.
*/
function isGrantedMcpCall(toolName: string, repoRoot: string): boolean {
  return loadConfig(repoRoot).fixerTools.some((tool) => tool.name === toolName);
}

/**
Is this a shell call running one of the read-only commands (#319)? Allowed
on its shape, whatever loop is open: the command confines its own paths.
Not a report (decision 5), so it stays out of `isCheckLineCall`.
*/
function isReadCommandCall(input: HookInput): boolean {
  return (
    SHELL_TOOLS.test(input.toolName ?? '') &&
    isFixerReadLine(input.command ?? '')
  );
}

/**
Is this call a shell call whose command is STRICTLY one of
`scope.checkLines`? The capability lock's one exemption, and the call that
marks a fixer reported (decision 22).
*/
function isCheckLineCall(input: HookInput, scope: SessionScope): boolean {
  const command = input.command ?? '';
  return (
    SHELL_TOOLS.test(input.toolName ?? '') &&
    (scope.checkLines.includes(command) ||
      scope.absoluteCheckLines.includes(command))
  );
}

/**
The session's scope for one hook call across `roots`, widened by the
worktree whose manifest a fixer-check line names absolutely (decision 11,
#364).

A fixer whose cwd is the session's checkout runs the absolute line for a
manifest in a worktree nested inside it or beside it, and that checkout
holds no loop of its own, so the worktree has to join for the line to be
allowed and for the call to mark its leases reported. Only a fixer-check
line the scope does not already allow asks git which worktrees nest here,
so no other call pays for the spawn, and only the worktree the line names
joins, so no other lane's loop is touched. Shared by both hooks that see a
Claude `Bash` call.
*/
async function callScope(
  exec: Exec,
  input: HookInput,
  roots: readonly [string, ...string[]],
  now: number,
): Promise<{ roots: string[]; scope: SessionScope }> {
  const scope = collectSessionScope(roots, input.sessionId, now);
  const line = unallowedCheckLine(input, scope);
  if (line === undefined) {
    return { roots: [...roots], scope };
  }
  const widened = [
    ...roots,
    ...(await namedWorktrees(exec, input, roots[0], now, line.arguments)),
  ];
  return {
    roots: widened,
    scope: collectSessionScope(widened, input.sessionId, now),
  };
}

/**
The fixer-check line this shell call runs, when `scope` does not allow it.
*/
function unallowedCheckLine(
  input: HookInput,
  scope: SessionScope,
): FixerCommand | undefined {
  const line = parseFixerCommand(input.command ?? '');
  return SHELL_TOOLS.test(input.toolName ?? '') &&
    line?.command === FIXER_CHECK_COMMAND &&
    !isCheckLineCall(input, scope)
    ? line
    : undefined;
}

/**
The worktrees nested in `repoRoot`, or named by the line itself (#364),
that hold an open loop of this session whose absolute line is the call's
command. The line admits a sibling worktree, which git's nested list leaves
out; each only nominates, and grants nothing, since the open loop must
still match. git failing lists none, which leaves the line.

The worktrees this session's main thread edited (#334) are not asked: each
is a linked worktree of this repository, so whenever one's open loop
matches the command, the line names that same worktree.
*/
async function namedWorktrees(
  exec: Exec,
  input: HookInput,
  repoRoot: string,
  now: number,
  lineArguments: readonly string[],
): Promise<string[]> {
  const nested = await nestedWorktreePaths(exec, repoRoot);
  return [
    ...nested.map((relative) => path.resolve(repoRoot, relative)),
    ...lineWorktree(lineArguments, repoRoot),
  ].filter((worktree) =>
    collectSessionScope(
      [worktree],
      input.sessionId,
      now,
    ).absoluteCheckLines.includes(input.command ?? ''),
  );
}

/**
The checkout holding the manifest a fixer-check line names as its first
argument (#364), when it is a linked worktree of `repoRoot`'s repository: a
lane is a subagent, so its fixer runs from the session's checkout while the
lane works in a sibling worktree that git's nested list does not name.
Spelled as the line spells it, not resolved to its real path: the
open-loop filter compares lines built from this root, so a symlinked
spelling must survive to match.
*/
function lineWorktree(
  [manifest]: readonly string[],
  repoRoot: string,
): string[] {
  const checkout =
    manifest === undefined ? undefined : checkoutOfManifest(manifest);
  return [checkout].filter(
    (candidate): candidate is string =>
      candidate !== undefined && isLinkedWorktreeOf(candidate, repoRoot),
  );
}

/**
The read-only commands, as the denial names them (#319).
*/
const READ_COMMANDS_NOTE =
  ` Read-only, also allowed: \`${LAUNCHER} search '<regex>' [path]\`, ` +
  `\`${LAUNCHER} list ['<glob>']\`, ` +
  `\`${LAUNCHER} read <file> [from] [to]\``;

/**
The capability lock's denial, naming the lines a fixer may still run.
*/
function capabilityReason(lines: readonly string[]): string {
  const reason =
    'Fixer capability-lock: shell and MCP tools are unavailable while a ' +
    'guardrail fixer is active.';
  if (lines.length === 0) {
    return `${reason}${READ_COMMANDS_NOTE}`;
  }
  const quoted = lines.map((line) => `\`${line}\``);
  const available =
    lines.length === 1
      ? ` The one command available is: ${quoted.join('')}`
      : ` The one command available is one of: ${quoted.join(', ')}`;
  return `${reason}${available}.${READ_COMMANDS_NOTE}`;
}

async function scopeCheckCommand(
  dependencies: CliDependencies,
  dialect: Dialect,
): Promise<void> {
  const { input, repoRoot } = await hookContext(dependencies);
  // Each path as the payload named it (for the message) and resolved (for
  // the checks).
  const targets = hookFilePaths(input).map((file) => ({
    file,
    absolute: path.resolve(repoRoot, file),
  }));
  // The cwd's checkout, plus the checkout each target sits in: a fixer can run
  // from the parent while its manifest and files live in a nested worktree.
  const targetRoots = targets
    .map((target) => findGitRoot(target.absolute))
    .filter((found) => found !== undefined);
  const now = Date.now();
  const { roots, scope } = await callScope(
    dependencies.exec,
    input,
    [repoRoot, ...targetRoots],
    now,
  );
  // Every branch below is a FIXER lock, so a caller the host tells us is not
  // the fixer is left alone entirely.
  const isConfined =
    scope.active &&
    isConfinedCaller(input, dialect, repoRoot, roots, now, scope);
  const refusals: RefusalContext = {
    dependencies,
    dialect,
    input,
    repoRoot,
    rules: scope.ruleIds,
    now,
  };
  // Codex custom agents do not expose a per-agent tool allowlist, and a fixer
  // that holds a shell may run only its one check line (#287), so this hook
  // enforces the no-shell/no-MCP boundary itself.
  const capability = capabilityDenial(input, dialect, repoRoot, scope);
  if (capability !== undefined) {
    refuse(refusals, { kind: 'capability', path: undefined }, capability);
    return;
  }
  // No empty-list guard: both branches below reduce to "no path violates the
  // scope" over an empty list, so an early return would only add a branch that
  // no test can distinguish.
  //
  // Read: the fixer may read anything WITHIN the repo (manifest, edited files,
  // even node_modules rule sources — that in-repo exploration is how the
  // thorough tier diagnoses subtle rules), but nothing OUTSIDE it (e.g. the
  // user's ~/.claude project memory). Covers both dialects' read tool: Claude's
  // `Read` and Copilot's `view`.
  //
  // Gated on `scope.active` for the same reason the two branches around it are:
  // with no manifest, no fixer is running and this is the MAIN agent, which
  // reads outside the repo as a matter of course. Ungated, this branch made the
  // read-lock permanent for every session in every repo that scaffolds
  // guardrails -- a false positive that reached the main agent, not the fixer.
  if (isConfined && isReadTool(input.toolName)) {
    const outside = targets.find(
      (target) => !scope.allowsRead(target.absolute),
    )?.file;
    if (outside !== undefined) {
      refuse(
        refusals,
        { kind: 'read', path: outside },
        `Fixer read-scope: ${outside} is outside the repository. ` +
          `The fixer may only read files within the repo.`,
      );
    }
    return;
  }
  // Edit/Write: only the files named in the violations manifest. No active
  // manifest → the fixer isn't running; don't interfere. Keyed on `active`
  // rather than on the file set being non-empty, because those two differ in
  // exactly the case that matters: a manifest whose every violation named a
  // denied policy file (see DENIED_FILE_NAMES) yields NO editable files while a
  // fixer IS running, and reading that as "no fixer" would hand it the whole
  // repo. Such a fixer has nothing it may legitimately edit, so every write is
  // denied and the attempt escalates to the main agent.
  if (isConfined) {
    await enforceEditScope(refusals, targets, scope);
  }
}

/**
The edit-family tool names across dialects: Claude's `Edit`, `Write` and
`MultiEdit`, Copilot's `edit`, `create` and `str_replace_editor`, and the
`apply_patch` Codex and Copilot share.
*/
const EDIT_TOOLS =
  /^(?:edit|write|multiedit|apply_patch|create|str_replace_editor)$/i;

/**
The denial for a confined edit whose target the hook could not read
(#353): fail closed, since an empty target list breaks no scope.
*/
const PATHLESS_EDIT_REASON =
  'Fixer scope-lock: this hook could not tell which file the edit writes, ' +
  'so it is refused. Name the file plainly: give the edit tool its file ' +
  'path, or send an apply_patch patch whose headers name each file.';

/**
The confined caller's edit: the manifest's files, plus what the add-only
grant covers outside them (#287), and never an added suppression. The
grant's record is written last, once nothing else refuses the call.
*/
async function enforceEditScope(
  refusals: RefusalContext,
  targets: readonly { file: string; absolute: string }[],
  scope: SessionScope,
): Promise<void> {
  if (targets.length === 0 && EDIT_TOOLS.test(refusals.input.toolName ?? '')) {
    refuse(refusals, { kind: 'scope', path: undefined }, PATHLESS_EDIT_REASON);
    return;
  }
  const request = {
    input: refusals.input,
    repoRoot: refusals.repoRoot,
    exec: refusals.dependencies.exec,
    sessionId: refusals.input.sessionId ?? 'default',
  };
  const outside = targets.filter(
    (target) => !scope.allowsEdit(target.absolute),
  );
  const verdict = await judgeAddOnlyGrant(request, outside, scope.grants);
  if (verdict.kind === 'not-applicable') {
    refuse(
      refusals,
      { kind: 'scope', path: verdict.path },
      `Fixer scope-lock: ${verdict.path} is not editable. The fixer may ` +
        `only edit files named in the violations manifest, and never ` +
        `package.json or guardrails.config.json.`,
    );
    return;
  }
  if (verdict.kind === 'denied') {
    refuse(refusals, { kind: 'scope', path: verdict.path }, verdict.reason);
    return;
  }
  if (didRefuseAddedSuppressions(refusals)) {
    return;
  }
  const failure = recordAdditions(request, verdict.additions);
  if (failure !== undefined) {
    refuse(refusals, { kind: 'scope', path: failure.path }, failure.reason);
  }
}

/**
What a refusal row needs from the hook call, gathered once per call.
*/
interface RefusalContext {
  readonly dependencies: CliDependencies;
  readonly dialect: Dialect;
  readonly input: HookInput;
  readonly repoRoot: string;
  /**
  The rule ids in the session's open manifests.
  */
  readonly rules: readonly string[];
  readonly now: number;
}

/**
Append one row to the refusal log (#287). The log is a measurement, so a
write that fails (a read-only checkout, a full disk) is dropped: it must
never stop the denial that follows, since a throwing hook lets the call
through.
*/
function recordRefusal(
  context: RefusalContext,
  refusal: { kind: RefusalKind; path: string | undefined },
): void {
  const row = refusalRecord({
    at: new Date(context.now).toISOString(),
    session: context.input.sessionId ?? 'default',
    kind: refusal.kind,
    path: refusal.path,
    agentType: context.input.agentType,
    rules: context.rules,
  });
  try {
    appendRefusal(stateDirectory(context.repoRoot), row);
  } catch {
    // Deliberately empty: see the comment above.
  }
}

/**
Record the refusal, then deny the call with `reason`.
*/
function refuse(
  context: RefusalContext,
  refusal: { kind: RefusalKind; path: string | undefined },
  reason: string,
): void {
  recordRefusal(context, refusal);
  denyPreToolUse(context.dependencies, reason, context.dialect);
}

/**
The text a file holds now, or nothing if it does not exist yet -- the
"before" of a whole-file write.
*/
function currentText(file: string): string {
  return textIfPresent(file) ?? '';
}

/**
Deny a fixer edit that ADDS a suppression (#77), before it lands rather than
one rework cycle later at the next gate. The message carries the route the
contract asks for instead, because "you were caught" is not an instruction.
*/
function didRefuseAddedSuppressions(context: RefusalContext): boolean {
  const { input, repoRoot } = context;
  const proposed = (input.edits ?? []).map((edit) => ({
    file: edit.file,
    before: edit.before ?? currentText(path.resolve(repoRoot, edit.file)),
    after: edit.after,
  }));
  const [first, ...rest] = addedSuppressions(proposed);
  if (first === undefined) {
    return false;
  }
  const more = rest.length > 0 ? ` and ${rest.length} more` : '';
  refuse(
    context,
    { kind: 'suppression', path: first.file },
    `Fixer suppression-lock: this edit adds ${first.kind} ` +
      `(\`${first.text}\` in ${first.file})${more}. A fixer never ` +
      `suppresses. If the violation cannot be fixed honestly, leave the code ` +
      `as it is and report it as unfixable with your reason; the main agent ` +
      `decides whether it earns a grant.`,
  );
  return true;
}

function fixerLifecycle(isStart: boolean): PlainCommand {
  return async (dependencies, rest) => {
    const input = parseHookInput(await dependencies.readStdin());
    const { sessionId, agentId, agentType } = input;
    if (sessionId && agentId && agentType && isFixerType(agentType)) {
      const dialect = resolveDialect(rest);
      const root = await commandRepoRoot(
        dependencies,
        sessionCwd(dependencies, input, dialect),
      );
      isAbsenceMainThread(input, dialect, stateDirectory(root), sessionId);
      const role = agentType.slice(agentType.lastIndexOf(':') + 1);
      for (const checkout of [root, ...liveEditedWorktrees(root, sessionId)]) {
        const directory = stateDirectory(checkout);
        const leases = loadLeases(directory);
        const next = leases.map((lease) =>
          fixerEvent(lease, sessionId, role, agentId, isStart),
        );
        if (next.some((lease, index) => lease !== leases[index]))
          saveLeases(directory, next);
      }
    }
    return 0;
  };
}

/**
End the session's state: in each live worktree its main thread edited
(#334), then at the session root, whose own deletion takes the record of
those worktrees with it.
*/
async function sessionEndCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  const input = parseHookInput(await dependencies.readStdin());
  const sessionId = input.sessionId ?? 'default';
  const repoRoot = await commandRepoRoot(
    dependencies,
    sessionCwd(dependencies, input, resolveDialect(rest)),
  );
  for (const worktree of liveEditedWorktrees(repoRoot, sessionId)) {
    deleteSession(stateDirectory(worktree), sessionId);
  }
  deleteSession(stateDirectory(repoRoot), sessionId);
  return 0;
}

/**
`install-hooks`: activates the git-native pre-commit gate that
`.githooks/pre-commit` does nothing without. `scripts.prepare` (wired by
`init --apply`'s `package.json` merger) invokes this on every
`npm install`, which is what gets a fresh clone or a teammate's checkout
onto the gate without them running anything by hand.

Reads the repo through `detect` rather than trusting `deps.cwd`, for two
reasons that are really one: `core.hooksPath` is per-clone LOCAL git
config, so it has to be read AND written at the repo root git resolved
(setting it from a subdirectory — `npm install` inside a monorepo package —
configures the wrong repository, or none), and `detect` is the one place
that reads it. Running on every `npm install` is exactly why the
foreign-hooksPath check belongs here too: without it this command does not
merely break a husky consumer's hooks once, it re-breaks them immediately
after `husky` restores them, forever. That refusal exits 0 — a warning, not
a failed `npm install`.
*/
async function installHooksCommand(
  dependencies: CliDependencies,
): Promise<number> {
  const facts = await detect({
    exec: dependencies.exec,
    cwd: dependencies.cwd,
  });
  const existingHooksPath = foreignHooksPath(facts.hooksPath);
  if (existingHooksPath !== undefined) {
    dependencies.stderr(
      `guardrails: ${foreignHooksPathWarning(existingHooksPath)}\n`,
    );
    return 0;
  }
  const result = await dependencies.exec(
    'git',
    ['config', 'core.hooksPath', HOOKS_DIRECTORY],
    { cwd: facts.repoRoot },
  );
  if (result.code !== 0) {
    dependencies.stderr(
      `guardrails: git config core.hooksPath failed (exit ${result.code}): ` +
        `${result.stderr}\n`,
    );
    return 1;
  }
  return 0;
}

const SHIP_USAGE =
  'ship [--body-file=<f>] [--title=<t>] [--status-file=<f>] [--base=<ref>]\n' +
  '       [--force-with-lease] [--rerun-failed] [--attach=<file>[#alt]]...';

/**
What `ship --help` prints: every flag, every outcome, and where the
outcome is written -- enough for an agent to run it without reading source.
*/
const SHIP_HELP =
  `usage: ${LAUNCHER} ${SHIP_USAGE}\n\n` +
  'Push the branch, find or open its pull request, wait for its checks, and\n' +
  'write the outcome as JSON. Run it in the background; exit 0 only on green.\n' +
  'Runs the push gate first, with no connection to the remote open\n' +
  '(gate --mode=push, as the pre-push hook does); the hook then finds the\n' +
  'pass and returns at once. Nothing is pushed unless the gate passed.\n' +
  'Before the gate it runs ship.preflight from guardrails.config.json, if\n' +
  'set: cheap commands, in order, the first failure stopping the ship as\n' +
  'preflight-failed, with the command in failing and no wait for the lock.\n\n' +
  '  --body-file=<f>    open a missing PR with this body (default: its commits)\n' +
  '  --title=<t>        open a missing PR with this title; otherwise the body\n' +
  '                     file\'s first line when it is "# <title>" (stripped\n' +
  "                     from the body), else the last commit's subject\n" +
  '  --status-file=<f>  where the outcome goes\n' +
  '                     (default: .guardrails/state/ship-status.json)\n' +
  '  --base=<ref>       the branch a new PR targets (default: baseBranch)\n' +
  '  --force-with-lease push a branch rebased since its last push\n' +
  '  --rerun-failed     push nothing: re-run the failed jobs of the\n' +
  "                     pushed commit's red runs, then wait for its\n" +
  '                     checks as a ship does. A base that moved\n' +
  '                     after the commit was tested does not stop\n' +
  '                     it: the base was in the commit when it was\n' +
  '                     pushed, so its new commits did not cause the\n' +
  '                     failure. A ruleset that requires an\n' +
  '                     up-to-date branch still needs the rebase\n' +
  '                     before merge, and a warning says so.\n' +
  '  --attach=<f>[#alt] attach an image or video (repeatable): on a new PR\n' +
  '                     with it, on an open one as a comment -- each run\n' +
  '                     posts again. A failed upload is a warning only.\n\n' +
  'states: green | preflight-failed | preflight-hung | gate-blocked |\n' +
  '        lock-timeout | ci-red | behind | conflicting | error\n' +
  'preflight-hung: a preflight command run under guardrails lock held the\n' +
  'gate lock past its hold cap and was stopped; failing names it.\n' +
  'gate-blocked lists each finding in failing as <file>:<line> <rule>\n' +
  '(or <file>:<line> added <kind> for a suppression). Run from a Claude\n' +
  'Code session, it also gives "pointer": the fixer to spawn, its manifest\n' +
  'and the check line it may run, printed under the summary line.\n' +
  'A connection that\n' +
  'drops after the gate passed is an error that says so: ship again.\n' +
  'ci-red also covers a workflow run that failed to start, and a required\n' +
  'check that never reported, and is reported at the first failed check.\n' +
  'On ci-red, "diagnosis" says whether to rebase, re-run the failed jobs\n' +
  '(--rerun-failed), or fix them, and the summary line prints it as next:.\n' +
  'It says wait instead when every failed check is a human gate listed in\n' +
  'ship.labelGatedChecks, which clearing re-runs.\n' +
  'behind: the branch does not contain its base, found before a push.\n' +
  'conflicting is decided before the push too. Either way: rebase,\n' +
  'then ship.\n';

/**
The push gate as the pre-push hook runs it: the repository's own
guardrails-core under this Node, from the repository root, with no
`--base` -- so the pass it records is the one the hook's gate looks up
(#204). A `ship --base` reaches both in `GUARDRAILS_BASE` instead (#262). A repository with no install of its own falls back to this CLI;
a mismatch costs only a miss, and the hook then gates in full.
*/
function pushGateOf(dependencies: CliDependencies, repoRoot: string): PushGate {
  const cli = resolveCliFrom(repoRoot).cli ?? selfLocation(dependencies);
  return { command: process.execPath, args: [cli, ...PUSH_GATE_ARGS] };
}

/**
`ship`: push, find or open the pull request, wait for its checks, and write
the outcome to a status file -- one command for an agent to background and
be woken by once (see `ship.ts`). Exit 0 only on green.

Paths given as flags are read from where the command was run, as a shell
user means them; the default status file lives in the repository's state.
*/
async function shipCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  // Before anything that could push: `ship --help` must never ship.
  if (rest.includes('--help') || rest.includes('-h')) {
    dependencies.stdout(SHIP_HELP);
    return 0;
  }
  const { repoRoot, config, base } = await directContext(dependencies, rest);
  const named = flag(rest, 'status-file');
  const statusPath =
    named === undefined
      ? shipStatusFile(stateDirectory(repoRoot))
      : path.resolve(dependencies.cwd, named);
  const bodyFile = flag(rest, 'body-file');
  const status = await ship({
    exec: dependencies.exec,
    repoRoot,
    pushGate: pushGateOf(dependencies, repoRoot),
    baseBranch: base.base,
    baseFromFlag: base.source === 'flag',
    rememberBase: (branch, pullRequestBase) => {
      baseReferenceCache(repoRoot).write(branch, {
        base: pullRequestBase,
        at: Date.now(),
      });
    },
    bodyFile:
      bodyFile === undefined
        ? undefined
        : path.resolve(dependencies.cwd, bodyFile),
    title: flag(rest, 'title'),
    forceWithLease: rest.includes('--force-with-lease'),
    rerunFailed: rest.includes('--rerun-failed'),
    attach: flags(rest, 'attach').map((file) =>
      resolveAttachment(dependencies.cwd, file),
    ),
    preflight: {
      commands: config.ship.preflight,
      warnings: config.ship.warnings,
    },
    labelGatedChecks: config.ship.labelGatedChecks,
    lockPath: machineLock(config.mutationLock).path,
    delay: dependencies.delay,
  });
  writeShipStatus(statusPath, status);
  dependencies.stdout(
    `${shipSummary(status, path.relative(repoRoot, statusPath))}\n`,
  );
  return status.state === 'green' ? 0 : 1;
}

/**
What `guardrails preflight` prints for a run, and its exit code. A failed
command ends on `preflightFailedLine`, which ship reads back out of a push
the hook stopped as `preflight-failed`; one that reached no verdict ends on
`preflightErrorLine`, which ship reads as `error`.
*/
function reportPreflight(
  dependencies: CliDependencies,
  run: PreflightRun,
  count: number,
): number {
  if (!('command' in run)) {
    const said = PASSED_LINES[run.verdict];
    if (said !== undefined) {
      dependencies.stderr(said(count));
    }
    return 0;
  }
  const { result, command } = run;
  const [why, last] =
    run.verdict === 'failed'
      ? [`exited ${String(result.code)}`, preflightFailedLine(command)]
      : [run.why, preflightErrorLine(command)];
  dependencies.stderr(
    `${result.stdout}${result.stderr}` +
      `guardrails: preflight "${command}" ${why}.\n` +
      `${last}\n`,
  );
  return 1;
}

/**
What `guardrails preflight` says on a pass; nothing when nothing is set.
*/
const PASSED_LINES: Readonly<
  Record<string, ((count: number) => string) | undefined>
> = {
  passed: (count) =>
    `guardrails: preflight passed (${String(count)} command(s)).\n`,
  remembered: () =>
    'guardrails: preflight already passed on this tree; skipped.\n',
};

/**
`preflight [--mode=hook]` (#243): run `ship.preflight`, the cheap checks
before the push gate. The pre-push hook passes `--mode=hook`, which skips
the commands when the pass record covers this tree -- as it does when ship
ran them before its push. Run by hand it always runs them, and refreshes
the record. Exit 1 when a command failed or reached no verdict.
*/
async function preflightCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  const repoRoot = await commandRepoRoot(dependencies);
  const config = loadConfig(repoRoot);
  for (const warning of config.ship.warnings) {
    dependencies.stderr(`guardrails: ${warning}\n`);
  }
  const run = await runPreflight({
    exec: dependencies.exec,
    repoRoot,
    commands: config.ship.preflight,
    env: dependencies.env ?? process.env,
    remember: rest.includes('--mode=hook'),
  });
  return reportPreflight(dependencies, run, config.ship.preflight.length);
}

/**
Every value of a repeatable `--<name>=<value>` flag, in the order given.
*/
function flags(rest: string[], name: string): string[] {
  const prefix = `--${name}=`;
  return rest
    .filter((argument) => argument.startsWith(prefix))
    .map((argument) => argument.slice(prefix.length));
}

/**
An `--attach` path made absolute from where the command was run, keeping
gh's `#<alt text>` suffix as written.
*/
function resolveAttachment(cwd: string, file: string): string {
  const hash = file.indexOf('#');
  return hash === -1
    ? path.resolve(cwd, file)
    : `${path.resolve(cwd, file.slice(0, hash))}${file.slice(hash)}`;
}

function flag(rest: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return rest
    .find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length);
}

function resolveDialect(rest: string[]): Dialect {
  const dialect = flag(rest, 'dialect');
  return dialect === 'copilot' ||
    dialect === 'codex' ||
    dialect === 'antigravity'
    ? dialect
    : 'claude';
}

/**
The message for a CLI that resolved from outside the repository it is about
to guard, or `undefined` when it did not — or when there is no repository to
bound it against.

Node resolves `guardrails-core` by walking up from the hook's cwd, and that
walk does not stop at the repository (spec §3, layout F). So a stray install
in an ancestor — `~/node_modules`, typically — satisfies every hook in a repo
that never installed guardrails, at whatever version that ancestor holds,
with no signal at all.

`findGitRoot` rather than `resolveRepoRoot`: the latter falls back to `cwd`,
which would make "no repository here" indistinguishable from "the root is
cwd" and reject the hoisted-subpackage layout the walk exists to support.
*/
function outsideRepoMessage(dependencies: CliDependencies): string | undefined {
  const selfPath = selfLocation(dependencies);
  const repoRoot = findGitRoot(dependencies.cwd);
  return repoRoot === undefined || isCheckoutCli(repoRoot, selfPath)
    ? undefined
    : `guardrails: resolved from ${selfPath}, which is outside ` +
        `${repoRoot}. This happens when guardrails-core comes from an ` +
        `ancestor directory's node_modules, or from a linked install ` +
        `(npm link, or a file: dependency) pointing outside the repo. ` +
        `${outsideRemedy(repoRoot)}\n`;
}

/**
What to do about a CLI that resolved from outside `repoRoot`.

Two different situations used to get one answer, "npm install". A checkout
with no guardrails-core needs exactly that. But a fresh clone of a repo
whose bin target is BUILT (this one) has its own copy and no
`node_modules/.bin` link to it -- npm links bins before `prepare` builds the
target, and skips a bin whose target is missing -- so `npx guardrails-core`
walks up to an enclosing checkout. Installing again is not what that needs;
the link is, and the copy can be run by path meanwhile.
*/
function outsideRemedy(repoRoot: string): string {
  const own = ownCli(repoRoot);
  return own === undefined
    ? `Run \`npm ci\` in ${repoRoot} to install it there, then retry.`
    : `${repoRoot} has its own copy, at ${own}, which this command did not ` +
        `reach: \`npx guardrails-core\` walks up to an enclosing directory when ` +
        `node_modules/.bin/guardrails-core is missing. Run ` +
        `\`npm rebuild guardrails-core\` in ${repoRoot} to create that link, or ` +
        `run \`node ${own}\` directly.`;
}

/**
Warn when the vendored guidance has rotted (#106).

`src/guidance.ts` points violations at the consumer's COPY of a guidance doc
rather than at `node_modules`, so a copy left behind by an upgrade is a doc
the tool actively sends agents to read while it is out of date. `init --plan`
has always detected this; nothing ran it, which is why an adopting repo sat
49 lines behind for six weeks.

On `session-start` because that is the cheapest rung that fires often enough
to matter: the check is a checksum over files already on disk, with no
`detect()` and no spawn, and once a session is the right cadence for
something that changes only when the package is upgraded.

Both classes are reported, and the drifted one is not a lesser case: an
edited file is excluded from every future upgrade, permanently and silently,
and this is the only place that is ever said out loud.
*/
function warnAboutStaleGuidance(
  dependencies: CliDependencies,
  repoRoot: string,
): void {
  const readSource = repoSourceReader(repoRoot);
  const manifest = parseManifest(
    readJsonFile(path.join(repoRoot, MANIFEST_PATH)).parsed,
  );
  const shipped = [
    ...guidanceEntries(guidanceRoot()),
    ...claudeSkillEntries(guidanceRoot()),
  ];
  const { updatable, drifted } = staleArtifacts(
    shipped,
    manifest,
    readSource,
    legacyFingerprints(),
  );
  if (updatable.length > 0) {
    dependencies.stderr(
      `guardrails: ${updatable.length} scaffolded file(s) are behind the ` +
        `installed version and unmodified locally — ` +
        `${updatable.join(', ')}. Run \`npx guardrails-core init --apply\` ` +
        `to upgrade them. Violations point agents at these copies, so a stale ` +
        `one is guidance the tool is actively recommending.\n`,
    );
  }
  if (drifted.length > 0) {
    dependencies.stderr(
      `guardrails: ${drifted.length} scaffolded file(s) were edited after ` +
        `scaffolding — ${drifted.join(', ')}. \`init\` will leave them alone ` +
        `from now on, so they will not receive upstream improvements. If the ` +
        `edit is worth keeping, keep it; if it was accidental, restore it with ` +
        `\`npx guardrails-core init --apply --force\`.\n`,
    );
  }
}

/**
The configured fixers this checkout generates and has not built.
*/
function unbuiltFixersOf(repoRoot: string): string[] {
  const config = loadConfig(repoRoot);
  return unbuiltFixerAgents(
    [config.fastFixer, config.thoroughFixer, config.structuralFixer],
    repoSourceReader(repoRoot),
  );
}

/**
Say, as a session starts, that it starts without its fixer agents.

Only a checkout that GENERATES them can be in this state (see
`fixer-agents.ts`), and the moment to say it is now: Claude Code loads
agents when a session starts, so a build run later in this session changes
the files and not what the session can spawn. Silent everywhere else, and
once the build has run -- this fires on every session.
*/
function warnAboutUnbuiltFixers(
  dependencies: CliDependencies,
  repoRoot: string,
): void {
  const unbuilt = unbuiltFixersOf(repoRoot);
  if (unbuilt.length > 0) {
    dependencies.stderr(
      `guardrails: the fixer agents in .claude/agents/ are missing or behind ` +
        `guardrails-plugin/agents/ (${unbuilt.join(', ')}). \`npm run build\` ` +
        `generates them, and a session loads its agents when it starts: ` +
        `build, then start a new session. In this one a gate may name a ` +
        `fixer you cannot spawn; resolve its violations yourself from the ` +
        `manifest it names.\n`,
    );
  }
}

/**
What a pointer adds when the fixer it names has no definition in this
checkout, or nothing.

A pointer that says only "spawn the guardrail-fixer" leaves a session with
no such agent type nowhere to go: the gate blocks until the fixer has run.
So where the definition is missing the fallback is named -- and only there,
because "resolve them yourself" is the instruction the pointer otherwise
exists to withhold. Claude Code only: `.claude/agents/` is its directory,
and the other hosts' agents are committed files.

Never on a pointer that says to WAIT for another rung's fixer (`waitFor`).
That fixer exists and holds some of these files; "resolve them yourself"
beside "do not spawn a fixer yet" is an instruction to edit under it, the
two-writers-in-one-file collision the wait is there to prevent (#76).

The manifest is named, not pointed at: after "do NOT read it", "that
manifest" is the one sentence in the message that must not be ambiguous.
*/
function missingFixerNote(asked: {
  repoRoot: string;
  fixerAgent: string;
  dialect: Dialect;
  manifestPath: string;
  waitFor?: CommitDelegation['waitFor'];
}): string {
  const { fixerAgent } = asked;
  return asked.dialect === 'claude' &&
    asked.waitFor === undefined &&
    isFixerAgentMissing(fixerAgent, repoSourceReader(asked.repoRoot))
    ? ` NOTE: this checkout has no definition for ${fixerAgent} ` +
        `(.claude/agents/${fixerAgent}.md is missing: \`npm run build\` ` +
        `generates it, and a session loads its agents when it starts). If you ` +
        `cannot spawn it, read ${asked.manifestPath} and resolve the violations ` +
        `yourself; then build and start a new session.`
    : '';
}

/**
What a pointer adds when the gate also raised warnings, or nothing.

A warning is not in the manifest and not in the pointer's count: it is not
a violation to fix. On the hook surface it is printed in full. A blocked
PreToolUse or Stop has no such surface -- the pointer is all the agent is
given -- so without this an advisory raised on a blocked iteration
(`guardrails/analyzer-unknown`, an out-of-scope file, a warn-level
architecture rule) was seen by nobody. An aggregate, like the escalation's:
what there is to know is that they exist and which rules they are.
*/
function advisoryNote(advisories: readonly Violation[]): string {
  return advisories.length === 0
    ? ''
    : ` ${advisories.length} warning(s) did not block and are not in the ` +
        `manifest: ${ruleBreakdown(advisories)}.`;
}

/**
Deny this call if it is a git write; let anything else through. The one
shape of refusal every host honours on a pre-tool hook.
*/
function denyGitWrite(
  dependencies: CliDependencies,
  input: HookInput,
  reason: string,
  dialect: Dialect,
): void {
  if (isShellGitWrite(input)) {
    denyPreToolUse(dependencies, reason, dialect);
  }
}

/**
Block the stop once with `reason`; on the host's retry, release with the
reason on stderr instead. Blocking again would only spend the host's
continuation cap (eight on Claude Code and Copilot) on a condition the agent
may be unable to change.
*/
function blockStopOnce(
  dependencies: CliDependencies,
  input: HookInput,
  reason: string,
): void {
  if (input.stopHookActive === true) {
    dependencies.stderr(`${reason}\n`);
    return;
  }
  dependencies.stdout(JSON.stringify({ decision: 'block', reason }));
}

/**
What a gate run came to: nothing to report, or the error it threw.
*/
async function settled(run: Promise<unknown>): Promise<{ failure?: string }> {
  try {
    await run;
    return {};
  } catch (error: unknown) {
    return { failure: String(error) };
  }
}

/**
Give up on a gate that ran out of time: stop its analyzers, decide on what
is known, and end the process before the abandoned gate can write anything.

Exits synchronously, straight after the decision is written: the gate is
still pending, and the analyzers dying under SIGTERM would hand it a round of
"analyzer failed" results to record as this turn's violations if the event
loop got another turn. The decision is a few hundred bytes, which a pipe
takes in one write.
*/
function abandonGate(
  dependencies: CliDependencies,
  input: HookInput,
  mode: 'pretooluse' | 'stop',
  dialect: Dialect,
  seconds: number,
): void {
  const phase = (dependencies.gatePhase ?? currentGatePhase)();
  // Before the decision is written: the process ends straight after it.
  logAbandonedGate({
    phase,
    environment: dependencies.env ?? process.env,
    warn: (line) => {
      dependencies.stderr(`${line}\n`);
    },
  });
  if (mode === 'pretooluse') {
    const why = deadlineReason(
      (dependencies.lockWait ?? lockWaitInProgress)(),
      phase,
    );
    denyGitWrite(
      dependencies,
      input,
      `guardrails: the commit gate did not finish within ${seconds}s, so ` +
        `this git command was not checked. ${why}`,
      dialect,
    );
  } else {
    const reason = `guardrails: the stop gate did not finish within ${seconds}s, so this turn was not checked. The commit and push gates still apply.`;
    if (dialect === 'codex' || dialect === 'antigravity')
      blockStopOnce(dependencies, input, reason);
    else dependencies.stderr(reason + '\n');
  }
  stopAnalyzers(dependencies, 0);
}

/**
Why a commit gate ran out of time, as its deny says it: the lock it was
waiting on, which outranks all else; the phase it named (#317); or, with
neither, the machine. A named phase is advised on, not configured around:
the deadline is the developer's to raise.
*/
function deadlineReason(
  holding: string | undefined,
  phase: string | undefined,
): string {
  if (holding !== undefined) {
    return (
      `It was waiting for the mutation lock: ${holding}. Retry once that ` +
      `run finishes; for commits to defer mutation testing rather than ` +
      `wait this long, ask the developer to set ` +
      `mutationLock.commitWaitSeconds below hookDeadlineSeconds in ` +
      `guardrails.config.json.`
    );
  }
  if (phase !== undefined) {
    return (
      `It was ${phase} when time ran out. Run ` +
      `\`npx --no-install guardrails-core gate --mode=commit\` in the ` +
      `background, where it has no deadline. Once it passes, make the same ` +
      `commit again: the pass counts for exactly what is staged now, if ` +
      `nothing unstaged or untracked is left beside it.`
    );
  }
  return (
    `Something else is likely loading the machine (another gate, a test ` +
    `run); retry when it is quieter.`
  );
}

/**
Stop every analyzer still running, then end the process with `code`.
*/
function stopAnalyzers(dependencies: CliDependencies, code: number): void {
  (dependencies.terminate ?? terminateChildren)();
  (dependencies.exit ?? ((exitCode: number) => process.exit(exitCode)))(code);
}

/**
The exit status of a process ended by SIGTERM: 128 plus the signal's number.
*/
const TERMINATED_EXIT_CODE = 143;

/**
Run a hook gate so that a SIGTERM to this CLI stops its analyzers before it
ends. Node's default disposition dies on the spot, and `child.kill` reaches
one process, not its group: so when a delegating run's deadline SIGTERMs
the delegate (`delegateToTarget`), or a host kills a hook it gave up on,
the analyzers this process spawned would be orphaned, holding the
machine-wide lock for as long as they run. The listener is removed once
the gate has decided.
*/
async function terminable(
  dependencies: CliDependencies,
  gate: () => Promise<number>,
): Promise<number> {
  const onTerminate = (): void => {
    stopAnalyzers(dependencies, TERMINATED_EXIT_CODE);
  };
  process.once('SIGTERM', onTerminate);
  try {
    return await gate();
  } finally {
    process.off('SIGTERM', onTerminate);
  }
}

/**
Run a hook-mode gate so that it always DECIDES -- when it crashes, and when
it runs out of time.

On hosts without a blocking failure policy a crash or timeout is a
silent pass. Even on Codex with onFailure set to block, send a useful
reason before the host gives up. In the field such gates ran on
for up to twenty minutes, analyzers and all. The gate therefore gets its own
deadline (`hookDeadlineSeconds`, below the host timeout), and output from a
gate abandoned at that deadline is dropped so it cannot contradict the
decision already given.

A Stop's deadline is the session root's, and it bounds every checkout the
Stop gates (#334): an edited worktree's own `hookDeadlineSeconds` is not
read, since the host's timeout is the session's and does not grow with
the number of worktrees.

Stdin is read once here so the payload is still in hand on either path.
*/
async function decidingHook(
  dependencies: CliDependencies,
  mode: 'pretooluse' | 'stop',
  dialect: Dialect,
): Promise<number> {
  // A phase is this gate's own: nothing an earlier gate said carries over.
  clearGatePhase();
  const stdin = await dependencies.readStdin();
  const input = parseHookInput(stdin);
  const where =
    (mode === 'stop' ? sessionCwd(dependencies, input, dialect) : input.cwd) ??
    dependencies.cwd;
  const seconds = loadConfig(findGitRoot(where) ?? where).hookDeadlineSeconds;
  // From the process start, and inside a delegating parent's (#317): the
  // payload read, the config load and everything before the gate's own run
  // spend the host's time too.
  const deadline = hookDeadline({
    startedAt: dependencies.startedAt ?? performance.timeOrigin,
    seconds,
    parent: (dependencies.env ?? process.env)[HOOK_DEADLINE_VARIABLE],
  });
  let isAbandoned = false;
  const unlessAbandoned =
    (write: (text: string) => void) =>
    (text: string): void => {
      if (!isAbandoned) {
        write(text);
      }
    };
  const replayed: CliDependencies = {
    ...dependencies,
    readStdin: () => Promise.resolve(stdin),
    stdout: unlessAbandoned(dependencies.stdout),
    stderr: unlessAbandoned(dependencies.stderr),
  };
  // Settles, never rejects: a gate that throws AFTER the deadline must not
  // surface as an unhandled rejection.
  const gate = settled(
    mode === 'pretooluse'
      ? gatePreToolUseCommand(replayed, { dialect, deadline })
      : gateStopCommand(replayed, dialect),
  );
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<'expired'>((resolve) => {
    // A deadline already past fires on the next turn of the event loop.
    timer = setTimeout(() => {
      resolve('expired');
    }, deadline - Date.now());
  });
  const outcome = await Promise.race([gate, expiry]);
  clearTimeout(timer);
  if (outcome === 'expired') {
    isAbandoned = true;
    abandonGate(dependencies, input, mode, dialect, seconds);
    return 0;
  }
  if (outcome.failure !== undefined) {
    const reason =
      `guardrails: the ${mode} gate failed before it could decide ` +
      `(${outcome.failure}), so this was not checked.`;
    if (mode === 'pretooluse') {
      denyGitWrite(dependencies, input, reason, dialect);
    } else {
      blockStopOnce(dependencies, input, reason);
    }
  }
  return 0;
}

/**
Hook commands that only maintain state or tidy formatting: with no trusted
install there is nothing useful for them to do, and nothing to enforce.
*/
const SILENT_HOOK_COMMANDS: ReadonlySet<string | undefined> = new Set([
  'autofix',
  'session-start',
  'session-end',
  'fixer-start',
  'fixer-end',
]);

/**
The remedy every hook-mode refusal carries.
*/
function installRemedy(dependencies: CliDependencies): string {
  const checkout = findGitRoot(dependencies.cwd) ?? dependencies.cwd;
  return (
    `guardrails: guardrails-core is not installed in this checkout ` +
    `(${checkout}) -- the copy that ran belongs to an enclosing directory, ` +
    `which is what a fresh worktree nested inside another checkout resolves ` +
    `to. Run \`npm ci\` in ${checkout}, then retry.${newSessionNote(checkout)}`
  );
}

/**
What the install remedy adds in a checkout whose install also BUILDS its
fixer agents, or nothing.

The remedy is shown to exactly the session that began before its checkout
was installed. Where the agents are generated by that install, such a
session cannot have loaded them -- Claude Code loads agents when a session
starts -- and the install will not change that: the files appear, and the
session still has no such agent type. So this is the one moment the fact
is known, and it is said here. Said only where it is true: a checkout that
commits its agents has a session that loaded them, and telling it to
restart would cost it its context for nothing.

It reads the checkout and writes nothing. This runs in a copy of the CLI
the code does not trust, which is why there is no marker for a later gate
to read.
*/
function newSessionNote(checkout: string): string {
  const unbuilt = unbuiltFixersOf(checkout);
  return unbuilt.length === 0
    ? ''
    : ` Afterwards, start a new session: that install also builds this ` +
        `checkout's fixer agents (${unbuilt.join(', ')}), and a session loads ` +
        `its agents when it starts, so this one cannot spawn the fixer a gate ` +
        `names.`;
}

/**
A CLI resolved from outside the repository it is guarding: from an
ancestor's node_modules (a nested worktree with no install of its own), or a
linked install.

Exit 1 used to answer every command, and the hosts read that two ways:
Claude Code and Codex treat it as a NON-blocking error, so every gate was
silently skipped -- a commit with the hook-skipping flag went through
ungated -- while Copilot treats a non-zero pre-tool exit as a DENY, so it
blocked every tool call, including the install that would have fixed it.
The one block every host honours is an explicit decision on stdout, so the
hook modes answer with one, on exactly the actions they guard, and stay out
of the way otherwise. Direct commands (verify, the git-hook rungs, CI) keep
exit 1, which already blocks there.
*/
async function untrustedInstallCommand(
  command: string | undefined,
  rest: string[],
  dependencies: CliDependencies,
  outside: string,
): Promise<number> {
  const mode = flag(rest, 'mode');
  if (command === 'gate' && mode === 'pretooluse') {
    const input = parseHookInput(await dependencies.readStdin());
    denyGitWrite(
      dependencies,
      input,
      installRemedy(dependencies),
      resolveDialect(rest),
    );
    return 0;
  }
  if (command === 'gate' && mode === 'stop') {
    const input = parseHookInput(await dependencies.readStdin());
    blockStopOnce(dependencies, input, installRemedy(dependencies));
    return 0;
  }
  if (command === 'autofix') {
    // Nothing to lint with an ancestor's copy, but the edit is still the
    // main thread's: a nested worktree with no install is exactly the one
    // the Stop gate would otherwise miss.
    recordSessionEdits(
      dependencies,
      parseHookInput(await dependencies.readStdin()),
      resolveDialect(rest),
    );
    return 0;
  }
  if (SILENT_HOOK_COMMANDS.has(command)) {
    return 0;
  }
  dependencies.stderr(outside);
  return 1;
}

/**
`gate --mode=...`: one rung per mode. Split out of `runCommand`, whose
switch had crossed the complexity threshold once the hook modes gained
their own deciding wrapper.
*/
async function gateCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  const mode = flag(rest, 'mode');
  if (mode !== 'push' && mode !== 'ci' && rest.includes(RETEST_ALL_FLAG)) {
    dependencies.stderr(RETEST_ALL_SCOPE);
    return 2;
  }
  if (mode === 'commit') {
    return gateCommitCommand(dependencies, 'staged', 'commit', rest);
  }
  // Same checks, branch-wide scope: `push` is the local rung that catches
  // what a staged-scope commit cannot, and `ci` is its authoritative twin.
  // `push` and `ci` share the branch-wide scope but are DISTINCT rungs:
  // an analyzer a consumer moved to `push` must run there, and `ci` sits
  // above it so `verify`'s twin never checks less (#61).
  if (mode === 'push') {
    const problem = await pushTreeProblem(dependencies.exec, dependencies.cwd);
    if (problem !== undefined) {
      dependencies.stderr('guardrails: ' + problem + '\n');
      return 1;
    }
    return gateCommitCommand(dependencies, 'branch', 'push', rest);
  }
  if (mode === 'ci') {
    return gateCommitCommand(dependencies, 'branch', 'ci', rest);
  }
  const hookMode = mode === 'pretooluse' ? 'pretooluse' : 'stop';
  return terminable(dependencies, () =>
    decidingHook(dependencies, hookMode, resolveDialect(rest)),
  );
}

/**
`mutation-fingerprint`: write the fingerprint sidecar CI uploads beside its
stryker report, so a `mutationCache.seedFrom` seed can be checked (#157).
*/
async function mutationFingerprintCommand(
  dependencies: CliDependencies,
): Promise<number> {
  const written = await writeMutationFingerprint(
    dependencies.cwd,
    dependencies.exec,
    loadConfig(dependencies.cwd).mutationCache.verdictDependencies,
  );
  if (written === undefined) {
    dependencies.stderr(
      'guardrails: mutation-fingerprint found no installed @stryker-mutator/core; nothing written.\n',
    );
    return 1;
  }
  dependencies.stdout(`${written}\n`);
  return 0;
}

/**
`lock-status`: who holds the machine-wide mutation lock and how many wait,
looked at once. Always exits 0 -- it reports, it never gates. `lock
--status` says the same by key, and exits by state (#421).
*/
async function lockStatusCommand(
  dependencies: CliDependencies,
): Promise<number> {
  const lines = await lockStatus(
    dependencies.exec,
    dependencies.env ?? process.env,
  );
  for (const line of lines) {
    dependencies.stdout(`${line}\n`);
  }
  return 0;
}

/**
`stats` (#176): what the machine-wide run log says about the last
`--since` (7 days by default), for one `--project` (a clone, every lane
of it) or one `--repo` (a checkout's folder) or all, as text or
`--json`. The log sits beside the gate lock; a missing one reads as empty.
*/
function statsCommand(dependencies: CliDependencies, rest: string[]): number {
  const since = flag(rest, 'since') ?? '7d';
  const sinceMs = parseSince(since);
  if (sinceMs === undefined) {
    dependencies.stderr(
      `guardrails stats: --since=${since} is not a span like 7d, 24h or 90m.\n`,
    );
    return 1;
  }
  const lock = machineLock(
    loadConfig(dependencies.cwd).mutationLock,
    dependencies.env ?? process.env,
  );
  let text = '';
  try {
    text = readFileSync(runLogPath(lock.path), 'utf8');
  } catch {
    // No log yet: nothing has run since this version was installed.
  }
  const stats = summarizeRuns(parseRuns(text), {
    now: new Date(),
    sinceMs,
    project: flag(rest, 'project'),
    repo: flag(rest, 'repo'),
  });
  dependencies.stdout(
    rest.includes('--json')
      ? `${JSON.stringify(stats, undefined, 2)}\n`
      : formatStats(stats),
  );
  return 0;
}

/**
`swift-mutate --all` (#395). On a CI runner it takes no lock, as the ci
gate does not: nothing else contends for the machine, and a whole run can
outlast the longest hold the lock allows. Anywhere else it waits its turn
as a push does.
*/
async function swiftMutateAllCommand(
  dependencies: CliDependencies,
): Promise<number> {
  const repoRoot = await commandRepoRoot(dependencies);
  const config = loadConfig(repoRoot);
  const environment = dependencies.env ?? process.env;
  const finishRecord = recordWholeRun(
    repoRoot,
    environment.GITHUB_STEP_SUMMARY,
  );
  const violations = await swiftMutateAll({
    exec: dependencies.exec,
    repoRoot,
    resolveBin: binResolver(repoRoot),
    stacks: config.stacks.configured ?? [],
    stackProblems: config.stacks.warnings,
    mutationLock: environment.CI
      ? undefined
      : { ...machineLock(config.mutationLock), waitAs: 'push' },
  });
  finishRecord();
  printViolations(dependencies, violations);
  dependencies.stderr(`guardrails: ${verdictLine(violations)}\n`);
  if (violations.some(({ ruleId }) => ruleId === MUTATION_LOCK_TIMEOUT_RULE)) {
    return LOCK_TIMEOUT_EXIT;
  }
  return hasErrors(violations) ? 1 : 0;
}

/**
`swift-mutate --request <file>`: the Swift mutation runner (GR-15), which
the `swift-mutate` analyzer starts as a process of its own so that it can
hold the machine's lock around it. The runner imports no `child_process`;
this hands it the CLI's `exec`, with every command in a process group of
its own: one that runs out of time is then stopped with an interrupt
first, and only an interrupted `swift test` stops its test helper.
*/
async function swiftMutateCommand(
  dependencies: CliDependencies,
  rest: string[],
): Promise<number> {
  // With anything beside it, `--all` is the runner's to refuse.
  if (rest.length === 1 && rest[0] === '--all') {
    return swiftMutateAllCommand(dependencies);
  }
  return swiftMutate(rest, {
    cwd: dependencies.cwd,
    env: dependencies.env ?? process.env,
    log: (line) => {
      dependencies.stderr(`${line}\n`);
    },
    spawn: (command, args, options) =>
      dependencies.exec(command, args, { ...options, processGroup: true }),
  });
}

/**
The commands that take nothing but the dependencies and their own arguments.
*/
type PlainCommand = (
  dependencies: CliDependencies,
  rest: string[],
) => number | Promise<number>;

/**
`search`, `list` or `read` (#319) as a CLI command: run in the checkout the
cwd sits in, its answer printed as it is.
*/
function fixerReadCommand(
  run: (
    request: FixerReadRequest,
  ) => FixerReadResult | Promise<FixerReadResult>,
): PlainCommand {
  return async (dependencies, rest) => {
    const root = await commandRepoRoot(dependencies);
    const result = await run({
      exec: dependencies.exec,
      root,
      arguments: rest,
    });
    dependencies.stdout(result.stdout);
    dependencies.stderr(result.stderr);
    return result.code;
  };
}

const PLAIN_COMMANDS: ReadonlyMap<string, PlainCommand> = new Map<
  string,
  PlainCommand
>([
  ['autofix', autofixCommand],
  ['audit', auditCommand],
  ['sanctions-check', sanctionsCheckCommand],
  ['report', reportCommand],
  ['session-end', sessionEndCommand],
  ['fixer-start', fixerLifecycle(true)],
  ['fixer-end', fixerLifecycle(false)],
  ['install-hooks', installHooksCommand],
  ['lock-status', lockStatusCommand],
  ['mutation-fingerprint', mutationFingerprintCommand],
  ['codex-run', codexRun],
  ['lock', lockCommand],
  ['preflight', preflightCommand],
  ['swift-mutate', swiftMutateCommand],
  [FIXER_CHECK_COMMAND, fixerCheckCommand],
  ['search', fixerReadCommand(runSearch)],
  ['list', fixerReadCommand(runList)],
  ['read', fixerReadCommand(runRead)],
]);

/**
What an unknown command prints, and `--help`.
*/
const USAGE =
  'usage: guardrails-core <command>\n' +
  '  init [--plan|--apply] [--json] [--force] [--enforcement=warn|block]\n' +
  '       [--analyzers=<tool>=<off|auto|required>[,...]] [--distribution=solo|team]\n' +
  '  gate --mode=stop|commit|push|ci|pretooluse [--dialect=codex|copilot|antigravity]\n' +
  '       [--base=<ref>] [--retest-all]\n' +
  '  verify [--base=<ref>] [--retest-all]\n' +
  '  sanction [--from=<violations manifest>]\n' +
  '  fixer-check <manifest>\n' +
  '  search <regex> [path] | list [glob] | read <file> [from] [to]\n' +
  `  ${SHIP_USAGE}\n` +
  '  preflight [--mode=hook]\n' +
  '  codex-run --check | [--background] -- <cmd> [args…]\n' +
  '  lock [--timeout=<seconds>] [--max-hold=<seconds>] -- <cmd> [args…]\n' +
  '  lock --status [--json] | lock-status | mutation-fingerprint\n' +
  '  stats [--since=7d|24h|90m] [--project=<name>] [--repo=<folder>] [--json]\n' +
  '  swift-mutate --request <file> | --all\n' +
  '  autofix | audit | sanctions-check | install-hooks\n' +
  '  state | report | scope-check | session-start | session-end\n';

export async function runCommand(
  command: string | undefined,
  rest: string[],
  dependencies: CliDependencies,
): Promise<number> {
  if (isHelpRequest(command, rest)) {
    dependencies.stdout(USAGE);
    return 0;
  }
  const problem = flagProblem(command, rest);
  if (problem !== undefined) {
    // 1 and not 2: a hook that exits 2 blocks its session.
    dependencies.stderr(`guardrails: ${problem}\n`);
    return 1;
  }
  const outside = outsideRepoMessage(dependencies);
  // scope-check runs whatever copy resolved: it reads only state files, and
  // enforcing the lock with an ancestor's copy beats not enforcing it.
  if (outside !== undefined && command !== 'scope-check') {
    return untrustedInstallCommand(command, rest, dependencies, outside);
  }
  // A Map, not an object: `toString` and its kin must not resolve to a command.
  const plain = PLAIN_COMMANDS.get(command ?? '');
  if (plain !== undefined) {
    return plain(dependencies, rest);
  }
  switch (command) {
    case 'verify': {
      return verifyCommand(dependencies, rest);
    }
    case 'gate': {
      return gateCommand(dependencies, rest);
    }
    case 'sanction': {
      return sanctionCommand(dependencies, rest);
    }
    case 'state': {
      return stateCommand(dependencies, flag(rest, 'session') ?? 'default');
    }
    case 'scope-check': {
      const dialect = resolveDialect(rest);
      await scopeCheckCommand(dependencies, dialect);
      return 0;
    }
    case 'session-start': {
      sweepStale(stateDirectory(dependencies.cwd), SESSION_TTL_MS, Date.now());
      // Both warnings are about files named from the repository's root, so
      // they are asked from there and not from wherever the session started:
      // one opened in a subdirectory would be told nothing.
      const root = findGitRoot(dependencies.cwd) ?? dependencies.cwd;
      warnAboutStaleGuidance(dependencies, root);
      warnAboutUnbuiltFixers(dependencies, root);
      return 0;
    }
    case 'init': {
      return initCommand(dependencies, rest);
    }
    case 'ship': {
      return shipCommand(dependencies, rest);
    }
    case 'stats': {
      return statsCommand(dependencies, rest);
    }
    default: {
      dependencies.stderr(USAGE);
      return 1;
    }
  }
}
