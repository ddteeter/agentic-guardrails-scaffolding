/**
Gate composition (§2.1 + §2.3). Wires verify + the diff-auditor + the
decision engine + persistence into the Stop-boundary control loop, and is
the shared core both the Claude Code stop-gate and the Copilot commit-gate
call. Every shell-out goes through the injected `Exec`.

The auditor is snapshot-based, not SubagentStop-based, so the identical
mechanism works at the Copilot commit gate: at the first delegation of a fix
loop we snapshot the suppressions already present in the working diff; every
subsequent cycle flags only suppressions absent from that baseline — i.e. the
ones added during the loop — and surfaces them as violations so they flow
through the normal escalation ladder.

**Outside a fix loop the auditor reports nothing**, and that is the whole
point of the baseline rather than a hole in it. A suppression sitting in the
working diff before any fixer has run is the main agent's own, deliberate or
not; the gate has a diff, not an author, so the honest thing it can say is
"this appeared while the fixer had the manifest". Reporting it earlier is
how this went wrong: the findings used to be computed against a baseline
that did not exist yet, so the FIRST cycle flagged everything already in the
diff, blocked the turn, and told the main agent to spawn a fixer against a
change no fixer had made — after which the retry passed anyway, because the
delegate had by then written the snapshot that forgave it. One wasted
subagent round-trip, pointed at the wrong culprit, per deliberate
suppression. The commit, push and CI gates audit the whole branch diff with
no snapshot at all, so nothing escapes by not being reported here; they are
where a suppression is answered for, and where `sanctionedSuppressions` can
answer for it.
*/

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { auditDiff, findingKey, type AuditFinding } from './audit.js';
import {
  checkCloneRecord,
  loadCloneRecord,
  recordCloneGroups,
  saveCloneRecord,
} from './clone-check.js';
import type { CloneGroup, CloneSpan } from './clone-evidence.js';
import type { SanctionedFile, SanctionedSuppression } from './config.js';
import type { Exec, ExecResult } from './exec.js';
import { withRelatedTests } from './covering-tests.js';
import type { StackConfig } from './packs/pack.js';
import {
  debugTargetsOf,
  implicitStacks,
  importRulesFilesOf,
  jscpdConfigFilesOf,
  perPack,
} from './packs/stacks.js';
import { repoSourceReader } from './repo-source.js';
import { withGuidance } from './guidance.js';
import {
  decideGate,
  type GateConfig,
  type GateDecision,
  type GateLogEntry,
  noVerdictLogEntry,
  sequencedLogEntry,
  waitLogEntry,
} from './gate-decision.js';
import type { AnalyzerMode, Rung } from './verify/analyzer-policy.js';
import type { CacheInvalidation } from './verify/incremental-cache.js';
import type { MutationScopeSettings } from './verify/mutate-ranges.js';
import type { SeedSettings } from './verify/seed-cache.js';
import {
  appendDecision,
  loadCleanTree,
  loadCommitPass,
  loadLeases,
  loadPushPass,
  loadRecurrence,
  loadSession,
  loadStructuralLoop,
  manifestFile,
  printedManifestPath,
  type PushPass,
  saveCleanTree,
  saveCommitPass,
  saveLeases,
  savePushPass,
  saveRecurrence,
  saveSession,
  saveStructuralLoop,
  stateDirectory,
  writeViolations,
} from './state-store.js';
import {
  type ManifestPlan,
  planManifest,
  planStop,
  type StructuralLoop,
} from './structural-routing.js';
import {
  commitPassKey,
  isFreshPass,
  unknownCommitReason,
} from './commit-pass.js';
import { fingerprintAgainstBase, treeFingerprint } from './tree-fingerprint.js';
import {
  findFixerInFlight,
  findLeaseOverlap,
  type FixerLease,
  isWaitHonoured,
  type LeaseOverlap,
  leaseManifestId,
  pruneLeases,
  violationDigest,
  violationFiles,
  waitedLeases,
  withDeferral,
  withLease,
  withoutLease,
  withoutWait,
  withReport,
} from './state.js';
import {
  ADDED_SUPPRESSION_RULE,
  advisoryViolations,
  CLONE_RESHAPED_RULE,
  blockingViolations,
  MUTATION_DEFERRED_RULE,
  setupRemedy,
  STAGED_DIFFERS_RULE,
  type Violation,
} from './violation.js';
import { parseFileList } from './verify/git.js';
import type { TracingLimits } from './verify/importing-tests.js';
import {
  type VerifyOptions,
  type VerifyResult,
  runVerify,
  stackPacks,
} from './verify/index.js';
import type { MutationLock } from './mutation-lock.js';
import { withPackages } from './workspaces.js';
import {
  type LoopEvent,
  openLoopAdditions,
  settleLoopAdditions,
} from './loop-additions.js';
import { diffStat } from './diff-stat.js';
import {
  beginPendingGate,
  endPendingGate,
  type GateChecked,
  logGateRun,
  startRun,
} from './gate-run-log.js';
import { setGatePhase } from './gate-phase.js';
import { textIfPresent, writeIfAbsent } from './open-once.js';
import type { ClonesPart } from './run-log.js';
import type { MutationRunRecord } from './verify/mutation-run.js';
import { resolveBaseReference } from './verify/git.js';

/**
The settings both gates forward to `runVerify` unchanged. One declaration
rather than a copy per gate: a new analyzer setting has to reach both, and
two copies is how one of them gets forgotten.
*/
interface ForwardedVerifyOptions
  // Per-analyzer ceilings (#182), taken by name from `VerifyOptions` rather
  // than declared a second time.
  extends Pick<VerifyOptions, 'analyzerCeilings'> {
  /**
  Per-analyzer opt-in (`RepoConfig.analyzers`), forwarded to `runVerify`.
  */
  analyzers?: Readonly<Record<string, AnalyzerMode>>;
  /**
  Per-analyzer cadence overrides — see `VerifyOptions.analyzerRungs`.
  */
  // fallow-ignore-next-line code-duplication
  analyzerRungs?: Readonly<Record<string, Rung>> | undefined;
  /**
  The incremental-cache rule — see `VerifyOptions.mutationCacheInvalidation`.
  */
  mutationCacheInvalidation?: CacheInvalidation | undefined;
  /**
  Extra fingerprint packages — see `VerifyOptions.mutationVerdictDependencies`.
  */
  mutationVerdictDependencies?: readonly string[] | undefined;
  /**
  How a test-support change is traced — see
  `VerifyOptions.mutationCacheTracing`.
  */
  mutationCacheTracing?: TracingLimits | undefined;
  /**
  The cap on timed-out mutants re-tested alone — see
  `VerifyOptions.mutationTimeoutRetestLimit`.
  */
  mutationTimeoutRetestLimit?: number | undefined;
  /**
  Re-test every timeout this run — see
  `VerifyOptions.mutationTimeoutRetestAll`. A push run with it does not
  reuse a remembered pass.
  */
  mutationTimeoutRetestAll?: boolean | undefined;
  /**
  Line-range mutation — see `VerifyOptions.mutationScope`.
  */
  mutationScope?: MutationScopeSettings | undefined;
  /**
  The incremental-cache seed — see `VerifyOptions.mutationCacheSeed`.
  */
  mutationCacheSeed?: SeedSettings | undefined;
  /**
  The repository's stacks — see `VerifyOptions.stacks`. Also decides which
  pack attributes a violation's package and finds its related tests.
  */
  stacks?: readonly StackConfig[] | undefined;
  /**
  What `stacks` parsing dropped — see `VerifyOptions.stackProblems`.
  */
  stackProblems?: readonly string[] | undefined;
  /**
  `--stack=<id>` — see `VerifyOptions.stack`.
  */
  stack?: string | undefined;
}

/**
The mutation settings, passed straight through rather than conditionally
spread (each is typed `| undefined` to allow it). A conditional spread is a
provably equivalent mutant: forcing the guard true still evaluates the
literal, so an absent setting yields `{ key: undefined }` rather than no key,
and `runVerify` cannot tell the two apart. A mutant avoided costs nothing,
where a mutant suppressed costs a sanction that has to be justified forever.
*/
function forwardedMutationSettings(options: ForwardedVerifyOptions) {
  return {
    analyzerRungs: options.analyzerRungs,
    analyzerCeilings: options.analyzerCeilings,
    mutationCacheInvalidation: options.mutationCacheInvalidation,
    mutationVerdictDependencies: options.mutationVerdictDependencies,
    mutationCacheTracing: options.mutationCacheTracing,
    mutationTimeoutRetestLimit: options.mutationTimeoutRetestLimit,
    mutationTimeoutRetestAll: options.mutationTimeoutRetestAll,
    mutationScope: options.mutationScope,
    mutationCacheSeed: options.mutationCacheSeed,
    stacks: options.stacks,
    stackProblems: options.stackProblems,
    stack: options.stack,
  };
}

export interface StopGateOptions extends ForwardedVerifyOptions {
  /**
  The machine-wide mutation lock, forwarded to `runVerify`.
  */
  mutationLock?: MutationLock | undefined;
  repoRoot: string;
  sessionId: string;
  baseBranch: string;
  exec: Exec;
  config: GateConfig;
  resolveBin?: (tool: string) => string;

  /**
  Claude/Copilot says this Stop is a retry caused by an earlier block.
  */
  isRetry?: boolean | undefined;
  /**
  What the host says of the session's fixers in flight, on a host whose Stop
  may stand down for one (decisions 29 and 30): Claude Code. `undefined` on
  Codex and Copilot, where Stop never stands down.
  */
  fixersInFlight?: FixersInFlight | undefined;
  /**
  Name the manifest, and its fixer-check line, by absolute path (#334).
  Set when the session root's Stop gate checks a worktree its main thread
  edited: the pointer is read from the session root, where a path relative
  to the worktree names the wrong file. `false` by default.
  */
  isPointerAbsolute?: boolean | undefined;
}

export interface FixersInFlight {
  /**
  The fixer types the payload's `background_tasks` lists as subagents in
  flight, or `undefined` when it carried no array and the session's leases
  decide. Present means trusted: `[]` says every fixer has finished.
  */
  listed: readonly string[] | undefined;
}

export interface StopGateResult {
  decision: GateDecision;
  auditFindings: AuditFinding[];
  /**
  The warnings this turn's verify raised. They are in neither the manifest
  nor the pointer's count, so the caller says how many there were: a
  blocked turn must not be the one place an advisory is never seen.
  */
  advisories: Violation[];
  /**
  The claim another rung's fixer holds on files this block names (#76), as
  the pointer was told of it. The caller must not add "resolve them
  yourself" to a pointer that says to wait for that fixer.
  */
  waitFor: LeaseOverlap | undefined;
  /**
  Repo-relative manifest this rung wrote, for a note that has to name it.
  */
  manifestPath: string;
}

export interface CommitGateOptions extends ForwardedVerifyOptions {
  /**
  The machine-wide mutation lock, forwarded to `runVerify`.
  */
  mutationLock?: MutationLock | undefined;
  repoRoot: string;
  /**
  Session to key the manifest on, when the caller has one. The PreToolUse
  hook does; `.husky/pre-commit` does not, so this is optional and falls
  back to a fixed id. See `commitManifestId`.
  
  `| undefined` rather than a bare optional, so a caller can forward a
  possibly-absent id directly. The conditional spread it replaces
  (`...(id !== undefined && { sessionId: id })`) produced a provably
  equivalent mutant: forcing it true passes `undefined`, which is exactly
  what the fallback already means. Same idiom as `StopGateOptions.isRetry`.
  */
  sessionId?: string | undefined;
  /**
  Fixer names and the loose-class rule, for the delegation pointer. Required
  so a block always has somebody to name: an optional config would put the
  "manifest but no fixer" state back into the result type.
  */
  config: GateConfig;
  baseBranch: string;
  exec: Exec;
  resolveBin?: (tool: string) => string;
  /**
  Reviewed exemptions (RepoConfig.sanctionedSuppressions). Each grant spends
  a budget of `count` (default 1) occurrences of its `file|kind|text` key —
  NOT every occurrence of that key in the file — so a second identical
  directive beyond the granted count still blocks. See `sanctionBudget`.
  */
  sanctionedSuppressions?: readonly SanctionedSuppression[];
  /**
  Path-scoped exemptions (`RepoConfig.sanctionedFiles`), for generated code.
  Unlike the keyed grants above these spend no budget: every occurrence of
  the named kind in the named file is exempt, because a generated file's
  occurrence count changes on every regeneration. See `SanctionedFile`.
  */
  sanctionedFiles?: readonly SanctionedFile[];
  /**
  Which rung this gate is. `commit` by default; `gate --mode=push` and
  `--mode=ci` pass their own.
  
  Before #61 this was hardcoded to `commit` for all three, so `push` and
  `ci` differed from `commit` only in diff scope and an analyzer could not
  be placed above the commit rung at all. Behaviour is unchanged for every
  built-in analyzer, none of which declares a floor above `commit`.
  */
  profile?: Rung;
  /**
  When stryker must have stopped by, epoch milliseconds (#317): set only by
  the PreToolUse commit gate, the one commit-rung gate with a deadline.
  */
  mutationBudgetEnd?: number | undefined;
  /**
  Which change set the diff-scoped analyzers see. `'staged'` at the
  pre-commit rung, `'branch'` (the default) at pre-push and CI.
  
  The diff-auditor and sanction budget below are deliberately NOT affected:
  they always audit the branch's cumulative diff, because a suppression
  introduced in an earlier commit on this branch must keep flagging. Only the
  analyzers narrow.
  */
  changedScope?: 'branch' | 'staged';
  /**
  Name the manifest, and every fixer-check line, by absolute path (#349).
  Set by the PreToolUse rung when the commit's checkout is not the
  session's: the pointer is read from the session's checkout, where a path
  relative to the target names that checkout's own manifest of the same id
  -- which can be a stale one from an earlier loop. `false` by default,
  and always at the git hook, which runs in the target and knows no session.
  */
  isPointerAbsolute?: boolean | undefined;
  /**
  A Codex fixer cannot read an independent repository's manifest.
  */
  isIndependentCheckout?: boolean;
}

/**
A commit-rung verdict. A DISCRIMINATED UNION on `blocked`, so
"blocked, therefore delegated" is a fact the compiler carries rather than a
guard every caller repeats — and the impossible state (a manifest with
nobody named to fix it, or a block with nowhere to delegate) cannot be
expressed at all.
*/
export type CommitGateResult = CommitGateCommon &
  (
    | {
        blocked: false;
        delegation?: undefined;
        unreadable?: undefined;
        direct?: undefined;
      }
    | {
        blocked: true;
        delegation: CommitDelegation;
        unreadable?: undefined;
        direct?: undefined;
      }
    /**
    Blocked because the branch diff could not be READ, not because anything
    in it was wrong (#92). No fixer is named: no edit to this repository can
    resolve a killed git call, which is why this arm carries no delegation
    and why `enforcement: warn` must not soften it — `warn` softens findings,
    and this is the absence of a verdict rather than a finding.
    */
    | {
        blocked: true;
        delegation?: undefined;
        unreadable: UnreadableDiff;
        direct?: undefined;
      }
    /**
    Blocked on `clone-reshaped` findings, handed to the main agent (#287).
    No fixer is named: see `CommitDirect`. Unlike `unreadable` this is a
    finding, so `enforcement: warn` softens it like any other.
    */
    | {
        blocked: true;
        delegation?: undefined;
        unreadable?: undefined;
        direct: CommitDirect;
      }
  );

/**
The main agent owns structural hand-backs, changes outside the fixer's
checkout, and setup repairs. No scope marker or claim stays open.
*/
type HandBackReason =
  | { kind: 'reshaped' | 'structural' | 'independent' }
  | { kind: 'setup'; remedy: string };

export type CommitDirect = HandBackReason & {
  manifestPath: string;
  /**
  How many findings the manifest holds.
  */
  count: number;
  /**
  How many other blocking findings were held back for the next attempt.
  */
  waiting: number;
};

/**
Where a block's violations were written and who to spawn against them.

The terse-pointer → fixer loop used to exist only at the stop rung (#49), so
the commit rung blocked with no delegation path at all — and the asymmetry
ran backwards to effort: eslint and tsc are mechanical and often
auto-fixable, while surviving mutants are the most labour-intensive class in
the pack and were the one class with no fixer.
*/
export interface CommitDelegation {
  manifestPath: string;
  fixerAgent: string;
  /**
  A live claim another manifest holds on files this one also names (#76).
  
  Present means the pointer must ask the agent to WAIT rather than to spawn:
  a Stop-rung fixer is already editing some of these files, and the second
  fixer is how two agents come to disagree about whether an import is used.
  The message itself is the CLI's — this carries the fact, not the wording.
  */
  waitFor?: LeaseOverlap | undefined;
  /**
  Whether this block opened a scope-lock loop (an agent's commit, which
  carries a session). Only then does scope-check allow the manifest's
  fixer-check line, so only then may the pointer print it (#287).
  */
  isLoopOpen: boolean;
  /**
  The path the pointer's fixer-check line names: the manifest's absolute
  path when the block names the refactorer (decision 11), which may run
  from the parent checkout of a nested worktree; else `manifestPath`, which
  is itself absolute when the pointer is read from another checkout (#349).
  */
  checkPath: string;
  /**
  How many other blocking findings were held back behind a structural one
  for a later attempt (#287); zero when nothing was sequenced.
  */
  waiting: number;
}

interface CommitGateCommon {
  violations: Violation[];
  findings: AuditFinding[];
  /** Passed straight through from `runVerify` — see `VerifyResult`. The rung
  that enforces has the same duty as the one that reports: a gate that
  passes while three analyzers never ran is a pass the adopter reads as a
  guarantee. */
  skippedAnalyzers: readonly (readonly [string, string])[];
  /**
  Passed straight through from `runVerify` — see
  `VerifyResult.cappedAnalyzers` (#182).
  */
  cappedAnalyzers: readonly string[];
  /**
  The rung skipped every analyzer because what it was about to check had
  already passed it: the same tree against the same base at push (see
  `pushPassKey`), the same commit at commit (see `commit-pass.ts`). Absent
  on every run that actually checked something.
  */
  cached?: true | undefined;
  /**
  Why a commit-rung pass was not remembered (#452), when it was not.
  */
  unremembered?: string | undefined;
  /**
  The line saying which `clone-reshaped` findings this run released, when
  it released any (#298). It is also written to stderr, for a commit from a
  terminal; this copy is for a hook, whose stderr the agent may never see.
  */
  release?: string | undefined;
  /**
  What the session's fix loop added outside its manifest (#287), said by a
  blocked commit's pointer while the loop's record is open or this
  hand-back closed it (see `settleLoopAdditions`). Absent otherwise.
  */
  loopAdditions?: string | undefined;
}

/**
Sum each sanction's `count` (default 1) per key, so several entries granting
the same key (or one entry granting several occurrences) combine into one
spendable budget. This is what turns membership-testing (one grant exempts
every occurrence, forever) into budget-spending (one grant exempts exactly
that many occurrences).
*/
function sanctionBudget(
  sanctions: readonly SanctionedSuppression[],
): Map<string, number> {
  const budget = new Map<string, number>();
  for (const sanction of sanctions) {
    const amount = sanction.count ?? 1;
    budget.set(sanction.key, (budget.get(sanction.key) ?? 0) + amount);
  }
  return budget;
}

/**
Filter findings against a spendable budget and the path-scoped exemptions.

A path grant is checked FIRST and consumes nothing: it covers every
occurrence of one kind in one file, which is what lets a generated file be
exempted without anyone maintaining a count that changes on every
regeneration (#39). A finding it covers must also not decrement a keyed
budget — spending budget on an already-exempt finding would silently exhaust
a grant meant for elsewhere in the same file.

Otherwise the keyed budget applies as before: a finding whose key still has
budget remaining is exempted and decrements that budget by one; once
exhausted, every further occurrence of that key is reported. `budget` is
mutated in place — private to one `runCommitGate` call.
*/
function spendBudget(
  findings: readonly AuditFinding[],
  budget: Map<string, number>,
  exempt: readonly SanctionedFile[] | undefined,
): AuditFinding[] {
  return findings.filter((finding) => {
    // A linear scan rather than a prebuilt Set, deliberately. The list is a
    // handful of generated files, and taking the optional array directly means
    // no `?? []` default — whose ArrayDeclaration mutant would be provably
    // equivalent (a placeholder entry matches no real finding) and would have
    // needed a sanctioned suppression to silence. Removing the default is a
    // better answer than exempting the mutant it creates.
    if (
      exempt?.some(
        (file) => file.path === finding.file && file.kind === finding.kind,
      ) === true
    ) {
      return false;
    }
    const key = findingKey(finding);
    const remaining = budget.get(key) ?? 0;
    if (remaining <= 0) {
      return true;
    }
    budget.set(key, remaining - 1);
    return false;
  });
}

function snapshotFile(directory: string, sessionId: string): string {
  return path.join(directory, `${sessionId}.pre-fix.json`);
}

function snapshotKeys(text: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(text);
    // Filter to strings rather than casting — consistent with the strict
    // validation in state-store, and keeps the baseline a true Set<string>.
    //
    // Equivalent mutants on this expression: the baseline is only ever probed
    // with `.has(<string key>)`, so a non-string entry that survives the filter
    // can never match; and calling `.filter` on a non-array throws straight into
    // the catch below, which returns the same empty Set.
    //
    // The Stryker restore must always follow a statement (not a return), so the
    // directive attaches and does not run to end of file; we hoist to const for this.
    // Stryker disable ConditionalExpression,MethodExpression,ArrayDeclaration
    const strings = Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
    // Stryker restore ConditionalExpression,MethodExpression,ArrayDeclaration
    return new Set(strings);
  } catch {
    return new Set();
  }
}

/**
The git call that did not answer, and the signal that stopped it.

Named rather than reduced to a boolean because the two facts are the whole
message: which of the auditor's inputs is missing, and that the cause was a
kill (an environment problem) rather than anything in this repository.
*/
interface UnreadableDiff {
  /**
  The invocation, as a command line: `git diff HEAD`.
  */
  command: string;
  signal: NodeJS.Signals;
}

/**
The auditor's input, or the reason there isn't one.

Deliberately NOT a bare `string`: a killed git call reports exit 0 with empty
stdout (see `ExecResult.signal`), so "nothing changed" and "could not look"
arrived as the same empty string and `auditDiff('')` reported clean — a
suppression added that turn went unaudited (#87). A union the caller has to
discriminate is what makes that state impossible to read past.
*/
type WorkingDiff =
  | { diff: string; unreadable?: undefined }
  | { diff?: undefined; unreadable: UnreadableDiff };

/**
The stop rung's working diff, which also keeps what it read of the untracked
files for its row's change set (#284).
*/
type StopWorkingDiff =
  | {
      diff: string;
      /**
      The untracked files the audit read.
      */
      untracked: readonly string[];
      /**
      Their text as the audit read it, by path, so the row's change set
      reads none of them a second time.
      */
      untrackedText: ReadonlyMap<string, string>;
      unreadable?: undefined;
    }
  | { diff?: undefined; unreadable: UnreadableDiff };

/** The unreadable outcome for a git call that was killed, or `undefined` when
it answered. Every git call feeding the auditor is checked through this:
a kill anywhere in the three narrows the audit surface silently. */
function killedGitCall(
  args: readonly string[],
  result: ExecResult,
): UnreadableDiff | undefined {
  return result.signal === undefined
    ? undefined
    : { command: `git ${args.join(' ')}`, signal: result.signal };
}

const DIFF_HEAD = ['diff', 'HEAD'];
const DIFF_CACHED = ['diff', '--cached'];
const UNTRACKED = ['ls-files', '--others', '--exclude-standard'];

async function workingDiff(options: StopGateOptions): Promise<StopWorkingDiff> {
  // Deliberately `git diff HEAD` (uncommitted working-tree changes), NOT the
  // baseBranch range that `verify` uses. The fixer's edits are uncommitted, so
  // this is exactly the surface the auditor must inspect. A suppression that was
  // committed in an earlier turn is already past this point — it would have been
  // audited while it was uncommitted, and the Copilot commit-gate re-checks the
  // staged diff at commit time.
  let result = await options.exec('git', DIFF_HEAD, {
    cwd: options.repoRoot,
  });
  let unreadable = killedGitCall(DIFF_HEAD, result);
  if (unreadable !== undefined) {
    return { unreadable };
  }
  // A kill reports code 0, so this guard never saw one: it read a killed call
  // as a successful `git diff HEAD` and skipped the fallback too. The check
  // above now returns before that can happen.
  if (result.code !== 0 && result.spawnFailed !== true) {
    // Unborn branch: there is no HEAD to diff, but staged content already lives
    // in the index and must still be audited before the first commit.
    result = await options.exec('git', DIFF_CACHED, {
      cwd: options.repoRoot,
    });
    unreadable = killedGitCall(DIFF_CACHED, result);
    if (unreadable !== undefined) {
      return { unreadable };
    }
  }
  const untracked = await options.exec('git', UNTRACKED, {
    cwd: options.repoRoot,
  });
  unreadable = killedGitCall(UNTRACKED, untracked);
  if (unreadable !== undefined) {
    return { unreadable };
  }
  const untrackedFiles = parseFileList(untracked.stdout);
  const untrackedText = new Map<string, string>();
  const addedFiles = untrackedFiles
    .map((file) => untrackedFileDiff(options.repoRoot, file, untrackedText))
    .join('\n');
  return {
    diff: `${result.stdout}\n${addedFiles}`,
    untracked: untrackedFiles,
    untrackedText,
  };
}

/**
The block for a gate that could not read what it was meant to audit.

Addressed to the MAIN agent, not to a fixer: a killed git call is not a
violation in the repository and there is nothing in a manifest for a
scope-locked subagent to fix. The remedy is to run the gate again, which is
why nothing is written and no attempt is spent — this turn produced no
verdict at all, so the fix loop's state must end it exactly as it found it.
*/
export function unreadableDiffMessage(unreadable: UnreadableDiff): string {
  return (
    `Could not read the working diff: ${unreadable.command} was killed by ` +
    `${unreadable.signal}, so the diff-auditor inspected nothing and any ` +
    `suppression added this turn is unaudited. An empty diff is not a clean one, ` +
    `and this gate does not end a turn on a check that never looked. A kill ` +
    `comes from the invocation environment — a caller's timeout, a cancelled ` +
    `job, a Ctrl-C — not from this repository. Re-run the gate.`
  );
}

/** `git diff HEAD` omits untracked files entirely. Present each one as a
synthetic all-additions diff so the auditor applies its normal lexer and
signatures to new files too. A read failure narrows the audit input; verify's
independent untracked-file path still reports analyzer failures. */
function untrackedFileDiff(
  repoRoot: string,
  file: string,
  read: Map<string, string>,
): string {
  const fullPath = path.join(repoRoot, file);
  let content: string;
  try {
    content = readFileSync(fullPath, 'utf8');
  } catch {
    return '';
  }
  read.set(fullPath, content);
  const lines = content.split('\n');
  return [
    `diff --git a/${file} b/${file}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join('\n');
}

/**
The audit finding, as the violation the blocked agent reads.

The message carries the REMEDY, not just the catch. Every recorded instance
of this violation was a fixer reaching for a suppression because its prompt
left it no other modelled way to make a finding stop being a finding, and
"Forbidden X added during the fix loop" told it only that it had been seen.
So the text also names the honest move (fix it, or report that you could
not) and where a real exemption comes from — a file the fixer cannot reach,
which is the point: the report is what asks for the grant.

It then names the DERIVATION, for whoever can reach that file (#75). This is
the one blocking class whose legitimate resolution can be a CONFIG entry
rather than a code change, and it was the one class with no pointer at the
next action: whether a human got asked was left to the agent's judgment,
which held for a novel grant and slipped on the ninth identical one. A terse
pointer naming the next action is the mechanism the rest of the loop already
runs on.
*/
const SUPPRESSION_REMEDY =
  'Remove it and fix the underlying finding, or report that you could not — ' +
  'an exemption is a developer-approved grant in guardrails.config.json, and ' +
  'a suppression is not a shortcut to one. `guardrails sanction` derives that ' +
  'grant entry for whoever can reach that file; ASK the developer before ' +
  'adding it, and never grant it to yourself.';

function toViolation(finding: AuditFinding): Violation {
  return {
    ruleId: ADDED_SUPPRESSION_RULE,
    file: finding.file,
    line: finding.line,
    message:
      `Forbidden ${finding.kind} added during the fix loop: ` +
      `${finding.text}. ${SUPPRESSION_REMEDY}`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
Everything the manifest carries beyond the raw violations, in the order the
pieces depend on each other: workspace attribution, then guidance by rule
class, then the test files covering each violated file.

One function rather than the same three-call stack at both write sites: the
two manifests are read by the same fixer, so a difference between them would
be a difference in what it knows.
*/
/**
One rung's file-level claim, resolved before a gate decides and settled after
it (#76).

Split in two because the decision sits between the halves: the OVERLAP is an
input to the message (`GateInput.leaseOverlap`), and whether to claim, defer
or release follows from the outcome. Both rungs run the same cycle, which is
what makes the guard symmetric — whichever fires second is the observer.
*/
interface LeaseCycle {
  directory: string;
  owner: string;
  manifestPath: string;
  files: string[];
  now: number;
  /**
  The live claims, already pruned of expired entries.
  */
  leases: FixerLease[];
  overlap: LeaseOverlap | undefined;
}

/**
The cycle for one rung's claim on its manifest's files, and on the files
its open fix loop created outside it (#287): a claim rewritten from the
manifest alone would drop them, and let another fixer start on a module
the refactorer is still writing.
*/
function openLeaseCycle(
  directory: string,
  claim: { owner: string; manifestId: string },
  manifestPath: string,
  violations: readonly Violation[],
): LeaseCycle {
  const { owner } = claim;
  const now = Date.now();
  const leases = pruneLeases(loadLeases(directory), now);
  const files = [
    ...new Set([
      ...violationFiles(violations),
      ...openLoopAdditions(directory, claim.manifestId).created,
    ]),
  ].toSorted((left, right) => left.localeCompare(right));
  return {
    directory,
    owner,
    manifestPath,
    files,
    now,
    leases,
    overlap: findLeaseOverlap(leases, owner, files, now),
  };
}

function nextLeases(
  cycle: LeaseCycle,
  fixerAgent: string | undefined,
): FixerLease[] {
  // No fixer named — the fix loop this rung owned is over (clean, escalate or
  // release), so it stops holding its files.
  if (fixerAgent === undefined) {
    return withoutLease(cycle.leases, cycle.owner);
  }
  // A deferral names a fixer but asks for nobody to be spawned, so there is
  // nothing to claim the files FOR; what it does is spend one of the holding
  // lease's bounded waits, which is what stops a dead fixer deadlocking the
  // loop (see `FixerLease.deferrals`).
  return cycle.overlap === undefined
    ? withLease(cycle.leases, {
        owner: cycle.owner,
        manifestPath: cycle.manifestPath,
        fixerAgent,
        files: cycle.files,
        grantedAt: cycle.now,
        deferrals: 0,
      })
    : withDeferral(cycle.leases, cycle.overlap.owner);
}

/**
Has a fixer made a tool call since this rung's last block (#348)? Asked
only where Claude Code sent a `background_tasks` list; `undefined`
elsewhere, so Codex, Copilot and an older Claude Code gate as before.

Every block that names a fixer rewrites this rung's lease with no
`lastSeenAt`, and each fixer tool call stamps it (`withHeartbeat`), so a
stamp is a fixer's call since that block. Why the list makes a missing
stamp mean "never spawned": a background fixer is listed, so the gate has
already stood down for it (`waitForFixer`), and a foreground fixer holds
the turn until it finishes, its calls stamping the lease. A fixer whose
only call was its check line stamps nothing (`withReport`); the uncharged
cap bounds that case.
*/
function isFixerSeenSinceBlock(
  fixersInFlight: FixersInFlight | undefined,
  cycle: LeaseCycle,
): boolean | undefined {
  if (fixersInFlight?.listed === undefined) {
    return undefined;
  }
  const own = cycle.leases.find((lease) => lease.owner === cycle.owner);
  return own?.lastSeenAt !== undefined;
}

function settleLeaseCycle(
  cycle: LeaseCycle,
  fixerAgent: string | undefined,
): void {
  const next = nextLeases(cycle, fixerAgent);
  // A repo whose gates never block must not accumulate a state file for claims
  // that were never taken. Expired entries left on disk by this early return
  // are inert -- every read prunes before use, and the next block rewrites the
  // file wholesale.
  if (next.length === 0 && cycle.leases.length === 0) {
    return;
  }
  saveLeases(cycle.directory, next);
}

/**
The diff auditor, told what only the repository knows: each file as it
stands after the change (a hunk can begin inside a multi-line Swift
comment, or under a YAML key the diff does not show), the targets
where `#if DEBUG` is not an escape, the files a stack names as its
import rules, and the files a Swift stack's duplication scan reads its
config from.
*/
function audited(
  diff: string,
  options: { repoRoot: string; stacks?: readonly StackConfig[] | undefined },
): AuditFinding[] {
  return auditDiff(diff, {
    readSource: repoSourceReader(options.repoRoot),
    debugTargets: debugTargetsOf(options.stacks),
    importRules: importRulesFilesOf(options.stacks),
    jscpdConfigs: jscpdConfigFilesOf(options.stacks),
  });
}

/**
The manifest a fixer reads: each violation with its owning package, its
guidance and the tests that cover its file. Package and tests are asked of
the pack whose stack owns the file, so a Swift file is never answered by
the TypeScript import graph. `stacks` absent means the implicit one.
*/
function forTheFixer(
  violations: readonly Violation[],
  repoRoot: string,
  configured: readonly StackConfig[] | undefined,
): Violation[] {
  const stacks = configured ?? implicitStacks();
  const packs = stackPacks();
  const attributed = withPackages(
    violations,
    perPack(stacks, packs, (pack, stack) => pack.ownerOf({ repoRoot, stack })),
  );
  return withRelatedTests(
    withGuidance(attributed),
    perPack(stacks, packs, (pack, stack) =>
      pack.coveringTests({ repoRoot, stack }),
    ),
  );
}

/**
One firing's clone evidence check (#287): what the check needs, and where
its record and its log row go.
*/
interface CloneEvidenceInput {
  exec: Exec;
  repoRoot: string;
  /**
  The rung firing, for the decision-log row a release writes.
  */
  rung: string;
  /**
  The session that row is filed under.
  */
  session: string;
  /**
  The manifest id the record is kept beside.
  */
  id: string;
  /**
  Every clone group of this firing's whole-tree dupes report, or
  `undefined` when no report arrived. "No report" is not "every group is
  gone", so it leaves the record as it was.
  */
  groups: readonly CloneGroup[] | undefined;
  /**
  What blocks this firing; the duplication groups it names are recorded.
  */
  violations: readonly Violation[];
  /**
  Told the check's counts for the row, when the record had a group (#296).
  */
  onClones: (clones: ClonesPart) => void;
}

/**
What one firing's clone evidence check found.
*/
interface CloneEvidence {
  /**
  The `clone-reshaped` findings to add to verify's.
  */
  reshaped: Violation[];
  /**
  The release line, when the check released any finding.
  */
  release: string | undefined;
}

/**
Check the clone record against this firing's report, record the groups it
blocks on, and return the `clone-reshaped` findings to add to verify's,
with the release line when it released any.

One helper for both gates, so the record is kept the same way at each, and
so the gate functions only collect the report and pass it here.
*/
async function cloneEvidence(
  input: CloneEvidenceInput,
): Promise<CloneEvidence> {
  if (input.groups === undefined) return { reshaped: [], release: undefined };
  const directory = stateDirectory(input.repoRoot);
  const git = {
    exec: input.exec,
    repoRoot: input.repoRoot,
    current: input.groups,
  };
  const record = loadCloneRecord(directory, input.id);
  const check = await checkCloneRecord({ ...git, record });
  if (record.length > 0) {
    input.onClones({
      judged: check.judged,
      reshaped: check.violations.length,
      released: check.released.length,
    });
  }
  const next = await recordCloneGroups({
    ...git,
    record: check.remaining,
    matched: check.matched,
    violations: input.violations,
  });
  saveCloneRecord(directory, input.id, next);
  return {
    reshaped: check.violations,
    release: reportReleases(directory, input, check.released),
  };
}

/**
Block once, then release (#287): say which `clone-reshaped` findings were
not raised a second time, and log the release. A false finding has no
honest exit, so it costs one round; an agent that ignored a true one gets
through visibly, here and in `guardrails report`.
*/
function reportReleases(
  directory: string,
  firing: { rung: string; session: string },
  released: readonly CloneSpan[],
): string | undefined {
  if (released.length === 0) return undefined;
  const places = released.map((span) => `${span.file}:${String(span.start)}`);
  const line =
    `guardrails: released ${String(released.length)} clone-reshaped ` +
    `finding(s) reported on the previous attempt: ${places.join(', ')}`;
  writeWarning(line);
  appendDecision(directory, {
    at: new Date().toISOString(),
    rung: firing.rung,
    session: firing.session,
    outcome: 'release',
    attempt: 0,
    violations: released.length,
    rules: { [CLONE_RESHAPED_RULE]: released.length },
    introduced: 0,
    resolved: 0,
    stalled: false,
  });
  return line;
}

/**
What a clean Stop leaves behind: the tree it verified, when the fingerprint
could be taken, and no clone record, since the loop that record measured
is over. A cached clean tree ran no verify and no clone check, so it
leaves the record as it was.
*/
function settleCleanStop(
  directory: string,
  sessionId: string,
  outcome: GateDecision['outcome'],
  tree: { fingerprint: string | undefined; isUnchanged: boolean },
): void {
  if (outcome !== 'clean') return;
  if (tree.fingerprint !== undefined) {
    saveCleanTree(directory, tree.fingerprint);
  }
  if (!tree.isUnchanged) saveCloneRecord(directory, sessionId, []);
}

/**
The Stop outcomes the run log counts as blocked. `release` lets the turn
end too: the gate has given up on this loop. A `defer` blocks (#348).
*/
const BLOCKING_OUTCOMES: ReadonlySet<GateDecision['outcome']> = new Set([
  'defer',
  'delegate',
  'escalate',
]);

/**
The stop gate, with its row in the machine-wide run log (#176): every turn,
a cached one and one with nothing to mutate included (#284).
*/
export async function runStopGate(
  options: StopGateOptions,
): Promise<StopGateResult> {
  return (
    waitForFixer(options) ??
    loggedGateRun(
      options,
      'stop',
      (recorder) => stopGate(options, recorder),
      (result) => BLOCKING_OUTCOMES.has(result.decision.outcome),
    )
  );
}

/**
The Stop rung's stand-down (decisions 29 and 30), or `undefined` to gate as
today. Ahead of the run log as well as verify: nothing is checked, so there
is no gate run to record, as at the commit rung's stand-down.

While a fixer of the session is in flight -- listed by the host, or, with no
list, a lease seen working -- the turn ends and nothing moves: no manifest,
attempt, marker, lease or clean-tree fingerprint. A turn that ended mid-fix
used to re-ladder the loop, or close it and take the fixer's check line
with it. A list with no fixer in it says every fixer has finished: the
session's leases are marked reported, and a commit wait given on a loop
still open is answered once.
*/
function waitForFixer(options: StopGateOptions): StopGateResult | undefined {
  const { fixersInFlight, sessionId } = options;
  if (fixersInFlight === undefined) {
    return undefined;
  }
  const directory = stateDirectory(options.repoRoot);
  const leases = loadLeases(directory);
  const { listed } = fixersInFlight;
  const fixer =
    listed === undefined
      ? findFixerInFlight(leases, sessionId, Date.now())?.fixerAgent
      : listed[0];
  if (fixer !== undefined) {
    return waitResult(options, waitLogEntry(fixer), {
      block: false,
      message: '',
    });
  }
  if (listed === undefined) {
    return undefined;
  }
  const answered = waitedLeases(leases, sessionId).find((lease) =>
    existsSync(snapshotFile(directory, leaseManifestId(lease))),
  );
  const reported = withReport(leases, sessionId);
  const next =
    answered === undefined ? reported : withoutWait(reported, answered.owner);
  // Written whenever there are claims, changed or not: a gate that goes on
  // to run rewrites them anyway, so skipping an unchanged write saved
  // nothing. With none, nothing is written, so a clean repo grows no file.
  if (leases.length > 0) {
    saveLeases(directory, next);
  }
  return (
    answered &&
    waitResult(options, waitLogEntry(answered.fixerAgent), {
      block: true,
      message:
        `The ${answered.fixerAgent} given ${answered.manifestPath} has ` +
        `finished. Commit again.`,
    })
  );
}

/**
A Stop that waited on a fixer rather than gating: its one decision row, and
the session's state handed back as it was found.
*/
function waitResult(
  options: StopGateOptions,
  log: GateLogEntry,
  told: { block: boolean; message: string },
): StopGateResult {
  const { repoRoot, sessionId } = options;
  const directory = stateDirectory(repoRoot);
  appendDecision(directory, {
    at: new Date().toISOString(),
    rung: 'stop',
    session: sessionId,
    ...log,
  });
  return {
    decision: {
      outcome: 'wait',
      ...told,
      nextSession: loadSession(directory, sessionId),
      nextRecurrence: loadRecurrence(directory),
      nextStructuralLoop: loadStructuralLoop(directory, sessionId),
      log,
    },
    auditFindings: [],
    advisories: [],
    waitFor: undefined,
    manifestPath: stopManifestPath(options),
  };
}

/**
The manifest's path as this Stop's pointer prints it: relative to its
checkout, or absolute under `isPointerAbsolute`.
*/
function stopManifestPath(options: StopGateOptions): string {
  return printedManifestPath(options.repoRoot, options.sessionId, {
    isAbsolute: options.isPointerAbsolute === true,
  });
}

/**
What a gate tells its row while it runs: the stryker record, what it checked
(#284), and what its clone evidence check counted (#296).
*/
interface GateRecorder {
  onMutationRun: (record: MutationRunRecord) => void;
  onChecked: (checked: GateChecked) => void;
  onClones: (clones: ClonesPart) => void;
}

/**
Run a gate, capturing the stryker record and what it checked as it reports
them, then append its row to the machine-wide run log. A gate that reports
nothing it checked -- a stop turn that could not read its diff -- still has
its row.
*/
async function loggedGateRun<Result>(
  options: {
    mutationLock?: MutationLock | undefined;
    repoRoot: string;
    exec: Exec;
  },
  rung: string,
  run: (recorder: GateRecorder) => Promise<Result>,
  isBlocked: (result: Result) => boolean,
): Promise<Result> {
  const start = startRun();
  // Noted for a hook deadline that abandons this gate, which then writes its
  // row instead (#317).
  const pendingGate = {
    lockPath: options.mutationLock?.path,
    repoRoot: options.repoRoot,
    rung,
    start,
  };
  beginPendingGate(pendingGate);
  let mutationRun: MutationRunRecord | undefined;
  let checked: GateChecked = {};
  let clones: ClonesPart | undefined;
  let result: Result;
  try {
    result = await run({
      onMutationRun: (record) => {
        mutationRun = record;
      },
      onChecked: (reported) => {
        checked = reported;
      },
      onClones: (counted) => {
        clones = counted;
      },
    });
  } finally {
    endPendingGate(pendingGate);
  }
  await logGateRun({
    lockPath: options.mutationLock?.path,
    repoRoot: options.repoRoot,
    exec: options.exec,
    rung,
    start,
    mutationRun,
    isBlocked: isBlocked(result),
    checked: { ...checked, clones },
    environment: process.env,
    warn: writeWarning,
  });
  return result;
}

function writeWarning(line: string): void {
  process.stderr.write(`${line}\n`);
}

async function stopGate(
  options: StopGateOptions,
  recorder: GateRecorder,
): Promise<StopGateResult> {
  const { repoRoot, sessionId, baseBranch, exec, config } = options;
  const directory = stateDirectory(repoRoot);
  const session = loadSession(directory, sessionId);
  const recurrence = loadRecurrence(directory);
  const structuralLoop = loadStructuralLoop(directory, sessionId);

  const snapshotPath = snapshotFile(directory, sessionId);
  const snapshot = textIfPresent(snapshotPath);
  const isHadSnapshot = snapshot !== undefined;
  const baseline = snapshotKeys(snapshot ?? '[]');
  const manifestPath = stopManifestPath(options);

  const diff = await workingDiff(options);
  if (diff.unreadable !== undefined) {
    // Fail closed, before verify spawns anything: there is no audit to be had
    // this turn. `escalate` is the outcome that blocks and speaks to the main
    // agent with no fixer named, which is what this is — see
    // `unreadableDiffMessage`. The session, the recurrence tally and the fix
    // loop's baseline are all returned untouched.
    const log = noVerdictLogEntry();
    appendDecision(directory, {
      at: new Date().toISOString(),
      rung: 'stop',
      session: sessionId,
      ...log,
    });
    return {
      decision: {
        outcome: 'escalate',
        block: true,
        message: unreadableDiffMessage(diff.unreadable),
        nextSession: session,
        nextRecurrence: recurrence,
        nextStructuralLoop: structuralLoop,
        log,
      },
      auditFindings: [],
      advisories: [],
      waitFor: undefined,
      manifestPath,
    };
  }
  const present = audited(diff.diff, options);
  // No snapshot means no fix loop is open, so there is no fixer whose work
  // this could be. See the module docstring.
  const auditFindings = isHadSnapshot
    ? present.filter((finding) => !baseline.has(findingKey(finding)))
    : [];

  let cloneReport: CloneGroup[] | undefined;
  const verifyOptions = {
    repoRoot,
    baseBranch,
    exec,
    profile: 'stop' as const,
    ...(options.resolveBin && { resolveBin: options.resolveBin }),
    ...(options.analyzers && { analyzers: options.analyzers }),
    // Forwarded here too: an override can LOWER an analyzer onto this rung,
    // not only raise one off the commit rung.
    ...forwardedMutationSettings(options),
    mutationLock: options.mutationLock,
    onMutationRun: recorder.onMutationRun,
    onCloneReport: (groups: CloneGroup[]) => {
      cloneReport = groups;
    },
  };
  // The branch's change set, for the row (#284): the untracked files were
  // listed and read for the audit above, so they are not listed or read twice.
  const { untrackedText } = diff;
  const changeSet = await diffStat({
    exec,
    repoRoot,
    baseBranch,
    scope: 'branch',
    untracked: diff.untracked,
    readFile: (file) => untrackedText.get(file),
  });
  // No open loop is the precondition: a fixer mid-flight has to have its
  // progress measured, never assumed from an earlier clean turn.
  const fingerprint = isHadSnapshot
    ? undefined
    : await treeFingerprint(exec, repoRoot, baseBranch);
  const isUnchanged =
    fingerprint !== undefined && loadCleanTree(directory) === fingerprint;
  // Only what BLOCKS, as at the commit rung: a warning is not a violation to
  // fix. Left in, it was counted in the pointer, written to the manifest the
  // fixer reads, claimed as a file somebody is editing, allowed to pick the
  // fixer's tier, and tallied as a rule that keeps failing -- so a deferral
  // seen on three blocked turns was reported as a recurring mistake.
  const verified = isUnchanged ? undefined : await runVerify(verifyOptions);
  recorder.onChecked({
    cached: isUnchanged,
    analyzers: verified?.analyzers,
    diff: changeSet,
  });
  const found = verified?.violations ?? [];
  const violations = blockingViolations(found);
  const advisories = advisoryViolations(found);
  const { reshaped } = await cloneEvidence({
    exec,
    repoRoot,
    rung: 'stop',
    session: sessionId,
    id: sessionId,
    groups: cloneReport,
    violations,
    onClones: recorder.onClones,
  });
  // Guidance rides on the violation so it reaches the fixer through the
  // manifest — the one channel every runtime reads. `runVerify`'s violations
  // are already attributed; `withPackages` is idempotent, so re-applying is a
  // no-op — this call is what attributes the audit-derived findings, which
  // carry files too.
  const combined = forTheFixer(
    [
      ...violations,
      ...reshaped,
      ...auditFindings.map((finding) => toViolation(finding)),
    ],
    repoRoot,
    options.stacks,
  );

  // Which findings this block hands over (#287); the rest wait. `decideGate`
  // plans the same from the same input.
  const { entries } = planStop({
    violations: combined,
    structuralFixer: config.structuralFixer,
    loop: structuralLoop,
  });
  writeViolations(directory, sessionId, entries);

  // Resolved BEFORE the decision, because the overlap is one of its inputs: a
  // commit-rung fixer already editing these files is the one fact that turns
  // "spawn a fixer" into "wait for the one already in there" (#76).
  const cycle = openLeaseCycle(
    directory,
    { owner: `stop:${sessionId}`, manifestId: sessionId },
    manifestPath,
    entries,
  );

  const decision = withStopLoopAdditions(
    decideGate({
      violations: combined,
      session,
      recurrence,
      manifestPath,
      manifestFile: manifestFile(directory, sessionId),
      config,
      isRetry: options.isRetry,
      leaseOverlap: cycle.overlap,
      structuralLoop,
      isFixerSeen: isFixerSeenSinceBlock(options.fixersInFlight, cycle),
    }),
    options,
  );

  saveSession(directory, sessionId, decision.nextSession);
  saveStructuralLoop(directory, sessionId, decision.nextStructuralLoop);
  saveRecurrence(directory, decision.nextRecurrence);
  // The durable half of the memory (#83). `decideGate` computes the outcome,
  // the fixer it named and the delta and returns them; writing them is this
  // caller's job, because the engine is shared with the commit gate and has to
  // stay a pure function. Appended for EVERY outcome, clean included -- the
  // delegation share is a fraction, and a log of only the blocks has no
  // denominator.
  appendDecision(directory, {
    at: new Date().toISOString(),
    rung: 'stop',
    session: sessionId,
    ...decision.log,
    ...(isUnchanged && { cached: true }),
  });
  settleCleanStop(directory, sessionId, decision.outcome, {
    fingerprint,
    isUnchanged,
  });
  // `fixerAgent` is set on exactly the outcomes that ask for a spawn, so it is
  // the whole condition: a decision that names nobody releases this rung's
  // claim, and one that names somebody takes or defers it.
  settleLeaseCycle(cycle, decision.fixerAgent);

  if (decision.outcome === 'delegate' || decision.outcome === 'defer') {
    // Snapshot the pre-fix suppression baseline once per fix loop -- this
    // delegation is what opens it, so everything already present is what the
    // fixer inherited rather than wrote. A deferral keeps the loop open too:
    // its findings are still a fixer's, once the holder reports (#348). A
    // loop already open keeps the baseline it has.
    const keys = present.map((finding) => findingKey(finding));
    writeIfAbsent(snapshotPath, JSON.stringify(keys));
  } else {
    // Loop ended (clean or escalate) — drop the baseline.
    rmSync(snapshotPath, { force: true });
  }

  return {
    decision,
    auditFindings,
    advisories,
    waitFor: cycle.overlap,
    manifestPath,
  };
}

/**
Move the session's Stop fix-loop record for this decision (#287), and add
what it lists to the pointer. Only a blocking Stop prints its message, and
a clean one closes the record and says nothing.
*/
function withStopLoopAdditions(
  decision: GateDecision,
  options: StopGateOptions,
): GateDecision {
  const note = settleLoopAdditions(
    options.repoRoot,
    options.sessionId,
    stopLoopEvent(decision),
  );
  return { ...decision, message: `${decision.message}${note}` };
}

/**
What a Stop decision does to its fix loop's record, read off the
structural loop it leaves: a clean Stop closes it, a loop with the
refactorer opens one, a loop handed back closes it, and no loop keeps it.
*/
function stopLoopEvent(decision: GateDecision): LoopEvent {
  if (decision.outcome === 'clean') {
    return 'close';
  }
  const loop = decision.nextStructuralLoop;
  if (loop === undefined) {
    return 'keep';
  }
  return loop.isHandedBack ? 'hand-back' : 'open';
}

/** Diff of the branch vs its merge-base with the base branch, so suppressions
inherited from the base branch are excluded. Falls back to the staged diff
when the merge-base can't be resolved (shallow clone / missing base). */
async function branchDiff(options: CommitGateOptions): Promise<WorkingDiff> {
  // `origin/<branch>` is the only form that resolves in a CI checkout.
  const resolved = await resolveBaseReference(
    options.exec,
    options.repoRoot,
    options.baseBranch,
  );
  const mergeBaseArguments = [
    'merge-base',
    resolved.ref ?? options.baseBranch,
    'HEAD',
  ];
  const mergeBase = await options.exec('git', mergeBaseArguments, {
    cwd: options.repoRoot,
  });
  // Checked before the `code === 0` test below, which a kill passes: a killed
  // child reports exit 0 (see `ExecResult.signal`), so an empty `sha` was the
  // only thing standing between a killed merge-base and the staged fallback --
  // luck rather than a check.
  const killedBase = killedGitCall(mergeBaseArguments, mergeBase);
  if (killedBase !== undefined) {
    return { unreadable: killedBase };
  }
  const sha = mergeBase.stdout.trim();
  if (sha && mergeBase.code === 0) {
    const args = ['diff', sha];
    const diff = await options.exec('git', args, { cwd: options.repoRoot });
    const killed = killedGitCall(args, diff);
    return killed === undefined
      ? { diff: diff.stdout }
      : { unreadable: killed };
  }
  const staged = await options.exec('git', DIFF_CACHED, {
    cwd: options.repoRoot,
  });
  const killedStaged = killedGitCall(DIFF_CACHED, staged);
  return killedStaged === undefined
    ? { diff: staged.stdout }
    : { unreadable: killedStaged };
}

/** Shared core of `gate --mode=commit`: audits the branch's cumulative diff
against the merge-base with the base branch, so suppressions already on
the branch (inherited from the base) don't flag on every commit — only
ones introduced on the branch do. Also used by the `preToolUse` gate. */
/**
The manifest id for a commit-rung block.

Suffixed rather than reusing the caller's session id directly: both rungs
write `<id>.last.json`, so sharing an id would have the commit gate clobber
a manifest an in-flight stop loop is still working from. The suffix keeps
the `.last.json` shape, so `sweepStale` collects it with everything else and
needs no teaching.

`.husky/pre-commit` runs with no hook payload and therefore no session, so
the fallback is fixed. The suffix names the RUNG, so a push block's manifest
is not filed under `-commit` (the scope-lock knows all three suffixes).
*/
function commitManifestId(sessionId: string | undefined, rung: Rung): string {
  return `${sessionId ?? 'nosession'}-${rung}`;
}

/**
Record a push pass -- unless it silently skipped an analyzer. Such a pass
checked less than it claims, and replaying it would drop the skip warning.
Split out of `runCommitGate` to keep it under the complexity ceiling.
*/
function rememberPushPass(
  directory: string,
  pass: PushPass | undefined,
  skippedAnalyzers: readonly (readonly [string, string])[],
): void {
  if (pass !== undefined && skippedAnalyzers.length === 0) {
    savePushPass(directory, pass);
  }
}

/**
What a push-rung pass is remembered by: the tree fingerprint, taken against
the RESOLVED base ref (`origin/main` in a checkout with no local `main`), and
that ref. `undefined` on every other rung, and whenever the fingerprint could
not be taken -- which means "no memo", so the gate runs as it always did.

Push only. The commit rung is staged-scoped, so a tree is not what it
checked: it has a key of its own (`commit-pass.ts`). CI is the authoritative
twin that must never trust a local file.
*/
async function pushPassKey(
  options: Pick<
    CommitGateOptions,
    'profile' | 'exec' | 'repoRoot' | 'baseBranch'
  >,
): Promise<PushPass | undefined> {
  return options.profile === 'push'
    ? fingerprintAgainstBase(options.exec, options.repoRoot, options.baseBranch)
    : undefined;
}

/**
Does the memo on disk cover the tree about to be pushed?
*/
function isRememberedPass(
  pass: PushPass | undefined,
  remembered: PushPass | undefined,
): boolean {
  return (
    pass !== undefined &&
    remembered?.fingerprint === pass.fingerprint &&
    remembered.base === pass.base
  );
}

/**
The key a commit-rung pass is remembered by (#452), or `undefined` for no
memo. Only a gate of the staged commit, over every stack, has one: `--stack`
checks part of it. A session with a clone record has none either: its next
gate also judges how the recorded clones went away, and a pass made outside
the session, in the background, never saw them.
*/
async function commitKeyOf(
  options: CommitGateOptions,
  directory: string,
  manifestId: string,
): Promise<string | undefined> {
  return (options.profile ?? 'commit') === 'commit' &&
    options.changedScope === 'staged' &&
    options.stack === undefined &&
    loadCloneRecord(directory, manifestId).length === 0
    ? commitPassKey(options)
    : undefined;
}

/**
Does the pass on disk cover the commit about to be made?
*/
function isRememberedCommit(
  key: string | undefined,
  directory: string,
): boolean {
  const pass = loadCommitPass(directory);
  return (
    key !== undefined && pass?.key === key && isFreshPass(pass.at, Date.now())
  );
}

/**
Record a commit pass, when it was a complete one: every analyzer the rung
asks for ran, and mutation testing was not put off to a later one. The key
is taken again, so a commit that changed while the gate ran is not
remembered as checked. Returns why nothing was recorded, when nothing was.
*/
async function rememberCommitPass(
  options: CommitGateOptions,
  directory: string,
  key: string | undefined,
  passed: Pick<
    VerifyResult,
    'violations' | 'analyzers' | 'skippedAnalyzers' | 'cappedAnalyzers'
  >,
): Promise<string | undefined> {
  const isComplete =
    passed.skippedAnalyzers.length === 0 &&
    passed.cappedAnalyzers.length === 0 &&
    // npm is not among `skippedAnalyzers` when it could not be started.
    passed.analyzers.skipped.every((skip) => skip.why !== 'undeclared') &&
    passed.violations.every(
      (violation) => violation.ruleId !== MUTATION_DEFERRED_RULE,
    );
  if (!isComplete) {
    return 'an analyzer was skipped, capped or deferred';
  }
  if (key === undefined || (await commitPassKey(options)) !== key) {
    return unknownCommitReason(options.stacks);
  }
  try {
    saveCommitPass(directory, { key, at: Date.now() });
    return undefined;
  } catch {
    return 'the record could not be written';
  }
}

/**
Where a blocked commit's manifest and claim live.
*/
interface BlockManifest {
  directory: string;
  manifestId: string;
  manifestPath: string;
  owner: string;
}

/**
What every blocked commit result carries, whoever it is handed to.
*/
type BlockBase = Pick<
  CommitGateCommon,
  'violations' | 'findings' | 'skippedAnalyzers' | 'cappedAnalyzers' | 'release'
>;

/**
Who a delegated block names, for which entries, and what waits behind them.
*/
interface DelegationRoute {
  entries: readonly Violation[];
  fixerAgent: string;
  waiting: number;
  /**
  The claim to wait on when this block's own refactorer is still working
  (decision 5); absent or `undefined` means this block claims the files
  itself.
  */
  waitFor?: LeaseOverlap | undefined;
}

/**
Route a blocked commit (#287): a `clone-reshaped` or handed-back block to
the main agent, a structural block to the refactorer, anything else to a
fixer of the tier its findings need. The structural loop is kept only for
a session's commit: a git hook's block names the refactorer, but nothing
follows it, so there is no hand-back to make.
*/
function blockedCommit(
  manifest: BlockManifest,
  options: CommitGateOptions,
  combined: readonly Violation[],
  base: BlockBase,
): CommitGateResult {
  const remedy = setupRemedy(combined, options.sessionId !== undefined);
  if (remedy !== undefined || options.isIndependentCheckout) {
    return directBlock(
      manifest,
      base,
      { entries: combined, held: [] },
      remedy === undefined
        ? { kind: 'independent' }
        : { kind: 'setup', remedy },
    );
  }
  // Never written without a session, so a git hook's block reads none.
  const loop = loadStructuralLoop(manifest.directory, manifest.manifestId);
  const plan = planManifest({
    violations: combined,
    structuralFixer: options.config.structuralFixer,
    loop,
  });
  if (plan.kind === 'everything') {
    forgetStructuralLoop(manifest, combined);
    return delegatedBlock(manifest, options, base, {
      entries: combined,
      fixerAgent: tierFixer(combined, options.config),
      waiting: 0,
    });
  }
  if (plan.kind === 'structural') {
    return structuralBlock(manifest, options, base, { plan, loop });
  }
  if (plan.kind === 'handed-back') {
    logStructuralBlock(manifest, options, {
      outcome: 'escalate',
      fixer: undefined,
      plan,
      stalled: loop?.digest === violationDigest(plan.entries),
    });
  }
  return directBlock(manifest, base, plan, {
    kind: plan.kind === 'reshaped' ? 'reshaped' : 'structural',
  });
}

/**
A block whose analyzers ran and found nothing structural ends the
structural loop. A block that is only about the index ran none (see
`withStagedGuard`), so it says nothing about the loop and leaves it be.
*/
function forgetStructuralLoop(
  manifest: BlockManifest,
  combined: readonly Violation[],
): void {
  if (combined.some((violation) => violation.ruleId === STAGED_DIFFERS_RULE)) {
    return;
  }
  saveStructuralLoop(manifest.directory, manifest.manifestId, undefined);
}

/**
Routed by the SAME loose-class rule the stop gate uses, rather than a
second policy: the commit-rung analyzers (knip, dependency-cruiser,
stryker) are loose by construction, so this resolves to the thorough fixer
where it matters and stays honest if that classification ever changes.
*/
function tierFixer(combined: readonly Violation[], config: GateConfig): string {
  return combined.some((violation) => config.isLoose?.(violation) === true)
    ? config.thoroughFixer
    : config.fastFixer;
}

/**
The table for a structural block (#287): a new or changed set of
structural findings names the refactorer; the same set again means it
changed nothing, so it goes to the main agent and stays there while
unchanged (decision 4) -- unless the refactorer is still seen working,
when the block asks to wait for it and leaves the loop as it was
(decision 5). Only a session's block keeps the loop.
*/
function structuralBlock(
  manifest: BlockManifest,
  options: CommitGateOptions,
  base: BlockBase,
  structural: {
    plan: Extract<ManifestPlan, { kind: 'structural' }>;
    loop: StructuralLoop | undefined;
  },
): CommitGateResult {
  const { plan, loop } = structural;
  const digest = violationDigest(plan.entries);
  const isUnchanged = loop?.digest === digest;
  const working = isUnchanged ? workingClaim(manifest) : undefined;
  if (isUnchanged && working === undefined) {
    saveStructuralLoop(manifest.directory, manifest.manifestId, {
      digest,
      isHandedBack: true,
    });
    logStructuralBlock(manifest, options, {
      outcome: 'escalate',
      fixer: undefined,
      plan,
      stalled: true,
    });
    return directBlock(manifest, base, plan, { kind: 'structural' });
  }
  if (options.sessionId !== undefined) {
    saveStructuralLoop(manifest.directory, manifest.manifestId, {
      digest,
      isHandedBack: false,
    });
  }
  logStructuralBlock(manifest, options, {
    outcome: 'delegate',
    fixer: plan.fixer,
    plan,
    stalled: isUnchanged,
  });
  return delegatedBlock(manifest, options, base, {
    entries: plan.entries,
    fixerAgent: plan.fixer,
    waiting: plan.held.length,
    waitFor: working,
  });
}

/**
This rung's own claim, when its fixer was seen working within
`FIXER_IDLE_MS` (decision 5): an unchanged manifest then means "still
working", not "changed nothing". Only a host that reports agent identity
stamps the claim, so elsewhere this is never found. A claim already waited
on with no sighting since is not found either (decision 30): the retry the
commit hook let through after its wait gets the gate's answer.
*/
function workingClaim(manifest: BlockManifest): LeaseOverlap | undefined {
  const now = Date.now();
  const lease = loadLeases(manifest.directory).find(
    (claim) => claim.owner === manifest.owner && isWaitHonoured(claim, now),
  );
  return (
    lease && {
      owner: lease.owner,
      manifestPath: lease.manifestPath,
      fixerAgent: lease.fixerAgent,
      files: [...lease.files],
    }
  );
}

/**
The decision row for a structural block (decision 7): the commit rung
records no other block, so these rows count the extra rounds sequencing
costs.
*/
function logStructuralBlock(
  manifest: BlockManifest,
  options: CommitGateOptions,
  row: {
    outcome: 'delegate' | 'escalate';
    fixer: string | undefined;
    plan: ManifestPlan;
    stalled: boolean;
  },
): void {
  appendDecision(manifest.directory, {
    at: new Date().toISOString(),
    rung: options.profile ?? 'commit',
    session: options.sessionId ?? 'nosession',
    ...sequencedLogEntry({
      outcome: row.outcome,
      fixer: row.fixer,
      entries: row.plan.entries,
      waiting: row.plan.held.length,
      stalled: row.stalled,
      attempt: 0,
    }),
  });
}

/**
Hand a commit-rung block to the main agent (#287): write only its
`clone-reshaped` or structural findings to the manifest, close the
scope-lock loop so the agent can create the shared module, and release
this rung's file claim, since no fixer will be editing.
*/
function directBlock(
  manifest: BlockManifest,
  base: BlockBase,
  plan: Pick<ManifestPlan, 'entries' | 'held'>,
  reason: HandBackReason,
): CommitGateResult {
  const { directory, manifestId, manifestPath } = manifest;
  writeViolations(directory, manifestId, plan.entries);
  rmSync(snapshotFile(directory, manifestId), { force: true });
  settleLeaseCycle(
    openLeaseCycle(directory, manifest, manifestPath, plan.entries),
    undefined,
  );
  return {
    ...base,
    blocked: true,
    direct: {
      ...reason,
      manifestPath,
      count: plan.entries.length,
      waiting: plan.held.length,
    },
  };
}

/**
Write a block's manifest and name the fixer for it. Opens a scope-lock
loop for that fixer: without the marker the lock never engaged at this
rung, and a commit-rung fixer could edit anything --
guardrails.config.json included. Only for an agent's commit (a hook
payload carries the session): a developer's commit through
`.githooks/pre-commit` spawns no fixer, and a loop opened there would
confine whichever session next ran without one.
*/
function delegatedBlock(
  manifest: BlockManifest,
  options: CommitGateOptions,
  base: BlockBase,
  route: DelegationRoute,
): CommitGateResult {
  const { directory, manifestId, manifestPath } = manifest;
  writeViolations(directory, manifestId, route.entries);
  // A partly staged file needs a human staging decision. The pointer
  // names no fixer for an index-only block, so release any previous claim.
  const isLoopOpen =
    options.sessionId !== undefined &&
    route.entries.some((entry) => entry.ruleId !== STAGED_DIFFERS_RULE);
  if (isLoopOpen) {
    writeFileSync(snapshotFile(directory, manifestId), '[]');
  } else {
    rmSync(snapshotFile(directory, manifestId), { force: true });
  }
  return {
    ...base,
    blocked: true,
    delegation: {
      manifestPath,
      fixerAgent: route.fixerAgent,
      waitFor: route.waitFor ?? claimFiles(manifest, isLoopOpen, route),
      isLoopOpen,
      checkPath:
        route.fixerAgent === options.config.structuralFixer
          ? manifestFile(directory, manifestId)
          : manifestPath,
      waiting: route.waiting,
    },
  };
}

/**
The same cycle the stop gate runs, so the guard is symmetric: whichever
rung fires second is the observer and is the one told to wait. Returns the
claim another rung holds on these files, if any.

Only a session's block claims the files (#216). A git hook's block has no
session: it names a fixer for whoever reads the terminal, and nobody is
known to have spawned one. Its claim used to make the session's next
commit wait for a fixer that did not exist -- after the agent had fixed
the findings itself, the only way through was deleting the manifest. So
it settles as a rung that named nobody, which also releases any claim an
earlier version left under the hook's name.
*/
function claimFiles(
  manifest: BlockManifest,
  isLoopOpen: boolean,
  route: DelegationRoute,
): LeaseOverlap | undefined {
  const cycle = openLeaseCycle(
    manifest.directory,
    manifest,
    manifest.manifestPath,
    route.entries,
  );
  settleLeaseCycle(cycle, isLoopOpen ? route.fixerAgent : undefined);
  return cycle.overlap;
}

/**
The clone evidence check at the commit, push or ci rung. Its release rows
are filed under the caller's session, or the git hook's fixed id.
*/
async function commitCloneEvidence(
  options: CommitGateOptions,
  firing: Pick<CloneEvidenceInput, 'id' | 'groups' | 'onClones'>,
  violations: readonly Violation[],
): Promise<CloneEvidence> {
  return cloneEvidence({
    exec: options.exec,
    repoRoot: options.repoRoot,
    rung: options.profile ?? 'commit',
    session: options.sessionId ?? 'nosession',
    ...firing,
    violations,
  });
}

/**
The commit or push gate, with its row in the machine-wide run log (#176).
*/
export async function runCommitGate(
  options: CommitGateOptions,
): Promise<CommitGateResult> {
  return loggedGateRun(
    options,
    options.profile ?? 'commit',
    (recorder) => commitGate(options, recorder),
    (result) => result.blocked,
  );
}

/**
Close whatever a rung's last block opened, on a pass. Nothing is written, so
no stale manifest is left for the NEXT block to be read against. The
file-level claim is released (#76): a claim nobody is editing behind would
make the Stop gate wait for a fixer with nothing left to do. So are the
scope-lock loop and the clone record the blocks kept: a pass ends the loop
that record measures.
*/
function closeCommitLoop(
  repoRoot: string,
  manifest: BlockManifest,
  violations: Violation[],
): void {
  const { directory, manifestId, manifestPath } = manifest;
  settleLeaseCycle(
    openLeaseCycle(directory, manifest, manifestPath, violations),
    undefined,
  );
  rmSync(snapshotFile(directory, manifestId), { force: true });
  saveCloneRecord(directory, manifestId, []);
  saveStructuralLoop(directory, manifestId, undefined);
  settleLoopAdditions(repoRoot, manifestId, 'close');
}

async function commitGate(
  options: CommitGateOptions,
  recorder: GateRecorder,
): Promise<CommitGateResult> {
  const directory = stateDirectory(options.repoRoot);
  // Taken BEFORE the analyzers run: what is remembered must be the tree that
  // was checked, not whatever an agent left behind while the gate ran.
  const pass = await pushPassKey(options);
  const manifestId = commitManifestId(
    options.sessionId,
    options.profile ?? 'commit',
  );
  const manifest: BlockManifest = {
    directory,
    manifestId,
    manifestPath: printedManifestPath(options.repoRoot, manifestId, {
      isAbsolute: options.isPointerAbsolute === true,
    }),
    owner: `commit:${manifestId}`,
  };
  const commitKey = await commitKeyOf(options, directory, manifestId);
  // The rung's own change set, for the row (#284): the scope the analyzers
  // are handed.
  const changeSet = await diffStat({
    exec: options.exec,
    repoRoot: options.repoRoot,
    baseBranch: options.baseBranch,
    scope: options.changedScope ?? 'branch',
  });
  const isCommitRemembered = isRememberedCommit(commitKey, directory);
  // `--retest-all` asks for a measurement a remembered pass never took.
  if (
    options.mutationTimeoutRetestAll !== true &&
    (isCommitRemembered || isRememberedPass(pass, loadPushPass(directory)))
  ) {
    const accepted: CommitGateResult = {
      violations: [],
      findings: [],
      blocked: false,
      skippedAnalyzers: [],
      cappedAnalyzers: [],
      cached: true,
    };
    if (isCommitRemembered) {
      closeCommitLoop(options.repoRoot, manifest, accepted.violations);
    }
    recorder.onChecked({ cached: true, diff: changeSet });
    return accepted;
  }
  let cloneReport: CloneGroup[] | undefined;
  const { violations, skippedAnalyzers, cappedAnalyzers, analyzers } =
    await runVerify({
      repoRoot: options.repoRoot,
      baseBranch: options.baseBranch,
      exec: options.exec,
      profile: options.profile ?? 'commit',
      ...(options.resolveBin && { resolveBin: options.resolveBin }),
      ...(options.analyzers && { analyzers: options.analyzers }),
      ...forwardedMutationSettings(options),
      ...(options.changedScope && { changedScope: options.changedScope }),
      loopFiles: openLoopFiles(directory, manifestId),
      mutationLock: options.mutationLock,
      mutationBudgetEnd: options.mutationBudgetEnd,
      onMutationRun: recorder.onMutationRun,
      onCloneReport: (groups) => {
        cloneReport = groups;
      },
    });
  recorder.onChecked({ cached: false, analyzers, diff: changeSet });
  // The commit gate audits the branch's CUMULATIVE diff and has no per-loop
  // snapshot baseline (unlike runStopGate), so a deliberately-sanctioned
  // suppression introduced on this branch would re-flag on every subsequent
  // commit — permanently wedging the branch. The allowlist is that baseline:
  // explicit, checked-in, and reviewable, in the same spirit as the commented
  // knip/fallow ignore entries. It is NOT applied to the Stop gate, whose
  // snapshot already distinguishes fixer-added suppressions from pre-existing
  // ones — so this cannot become a fixer escape hatch.
  // Equivalent mutant on the `[]` default: the budget is only probed with real
  // `file|kind|text` finding keys, and a placeholder entry's `.key` reads as
  // `undefined` (not a string), so it can never match and grants no budget.
  // Stryker disable next-line ArrayDeclaration
  const budget = sanctionBudget(options.sanctionedSuppressions ?? []);
  setGatePhase('auditing the branch diff');
  const branch = await branchDiff(options);
  if (branch.unreadable !== undefined) {
    // Fail closed before any manifest is written: there is no audit to be had,
    // so there is nothing for a fixer to be pointed at.
    return {
      violations: withGuidance(violations),
      findings: [],
      blocked: true,
      unreadable: branch.unreadable,
      skippedAnalyzers,
      cappedAnalyzers,
    };
  }
  const findings = spendBudget(
    audited(branch.diff, options),
    budget,
    options.sanctionedFiles,
  );
  // Delegation for the commit rung (#49). The manifest carries the same shape
  // the stop rung writes -- violations plus the audit findings, guidance
  // attached -- so `guardrail-fixer` needs no second format to understand.
  const { reshaped, release } = await commitCloneEvidence(
    options,
    { id: manifestId, groups: cloneReport, onClones: recorder.onClones },
    blockingViolations(violations),
  );
  const guided = withGuidance([...violations, ...reshaped]);
  // What blocks is what a fixer is handed and what the pointer counts. With
  // the mutation lock busy, a commit with two errors went out as "9
  // violation(s)" and a nine-entry manifest, seven of them
  // `guardrails/mutation-deferred` warnings that say "Nothing to do".
  const blocking = blockingViolations(guided);
  const isBlocked = blocking.length > 0 || findings.length > 0;
  if (!isBlocked) {
    closeCommitLoop(options.repoRoot, manifest, guided);
    rememberPushPass(directory, pass, skippedAnalyzers);
    const unremembered = await rememberCommitPass(
      options,
      directory,
      commitKey,
      { violations, analyzers, skippedAnalyzers, cappedAnalyzers },
    );
    return {
      violations: guided,
      findings,
      blocked: false,
      unremembered,
      skippedAnalyzers,
      cappedAnalyzers,
      release,
    };
  }

  const combined = forTheFixer(
    [...blocking, ...findings.map((finding) => toViolation(finding))],
    options.repoRoot,
    options.stacks,
  );
  return withLoopAdditions(
    blockedCommit(manifest, options, combined, {
      violations: guided,
      findings,
      skippedAnalyzers,
      cappedAnalyzers,
      release,
    }),
    options,
    manifestId,
  );
}

/**
The files the open fix loop of manifest `id` created or added lines to
(#287), which the commit must hold as they are on disk.
*/
function openLoopFiles(directory: string, id: string): string[] {
  const { created, addedTo } = openLoopAdditions(directory, id);
  return [...created, ...addedTo];
}

/**
Move the session's fix-loop record for a blocked commit (#287), and carry
the note its pointer says. A git hook's block opens no loop, so it has no
record to move.
*/
function withLoopAdditions(
  result: CommitGateResult,
  options: CommitGateOptions,
  manifestId: string,
): CommitGateResult {
  if (options.sessionId === undefined) {
    return result;
  }
  const note = settleLoopAdditions(
    options.repoRoot,
    manifestId,
    commitLoopEvent(result, options.config),
  );
  return note === '' ? result : { ...result, loopAdditions: note };
}

/**
What a blocked commit does to its fix loop's record: a hand-back closes
it, a block naming the refactorer opens one, and the rest keep it.
*/
function commitLoopEvent(
  result: CommitGateResult,
  config: GateConfig,
): LoopEvent {
  if (result.direct?.kind === 'structural') {
    return 'hand-back';
  }
  return result.delegation?.fixerAgent === config.structuralFixer
    ? 'open'
    : 'keep';
}

/**
Combine the block message and any behavioral correction for a hook reason.
*/
export function stopHookReason(decision: GateDecision): string {
  return decision.additionalContext === undefined
    ? decision.message
    : `${decision.message}\n\n${decision.additionalContext}`;
}
