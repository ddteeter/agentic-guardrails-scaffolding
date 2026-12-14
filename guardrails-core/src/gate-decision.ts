/**
 * The gate decision engine (§2.1) — pure logic shared by the Claude Code
 * stop-gate and the Copilot commit-gate. Given the current violations, the
 * loaded session tally, and cross-session recurrence, it decides whether to
 * let the turn end (clean), divert the fix to a restricted fixer subagent
 * (delegate), or stop hiding and hand the main agent an aggregate plus the
 * manifest path to resolve itself (escalate) — and computes the next persisted
 * state.
 *
 * Keeping this a pure function means the whole control loop is unit-testable
 * without a filesystem, a git repo, or a running agent.
 */

import { fixerCheckNote } from './fixer-check-line.js';
import {
  bumpRecurrence,
  forgiveAttempt,
  graduationCandidates,
  incrementAttempt,
  type LeaseOverlap,
  markCorrected,
  newlyCrossed,
  recordViolations,
  resetAttempts,
  type RecurrenceCounts,
  type SessionState,
  violationDelta,
  type ViolationDelta,
  violationDigest,
  violationKey,
  violationKeys,
} from './state.js';
import {
  DUPLICATION_EXITS,
  planStop,
  type StopPlan,
  type StructuralLoop,
} from './structural-routing.js';
import { CLONE_RESHAPED_RULE, hasErrors, type Violation } from './violation.js';

export interface GateConfig {
  maxAttempts: number;
  recurThreshold: number;
  graduationThreshold: number;
  fastFixer: string;
  thoroughFixer: string;
  /**
   * The agent a structural finding is handed to, or `undefined` where this
   * host is not offered one (Copilot): see `toGateConfig`.
   */
  structuralFixer?: string;
  /**
   * Classifies a violation as "loose" — a class where a green fix can be far
   * from a good one (architecture, mutants, logic-revealing type errors,
   * maybe-live dead code). Loose classes route above the bottom tier from
   * attempt 1. Safety mechanism, not an optimization (§2.3).
   */
  isLoose?: (violation: Violation) => boolean;
}

export interface GateInput {
  violations: Violation[];
  session: SessionState;
  recurrence: RecurrenceCounts;
  manifestPath: string;
  /**
   * The manifest's absolute path, which the refactorer's check line names
   * (decision 11): it may run from the parent checkout while the manifest
   * lives in a nested worktree. Absent, every line names `manifestPath`.
   */
  manifestFile?: string | undefined;
  config: GateConfig;
  /** True when the host is retrying because this Stop hook already blocked the
   * turn. Retry cycles spend attempts but are not separate recurring mistakes. */
  isRetry?: boolean | undefined;
  /**
   * A live claim ANOTHER manifest holds on files this one also names (#76), or
   * absent when there is none.
   *
   * Resolved by the caller, which owns the state directory, and passed in so
   * this stays a pure function. The distinction it carries is one no digest
   * can: `lastViolationDigest` answers "is a fixer already running on THIS
   * manifest", and the two rungs write different manifests, so the cross-rung
   * collision — a commit-rung fixer and a Stop-rung fixer in one file — is
   * invisible to it. See `FixerLease`.
   */
  leaseOverlap?: LeaseOverlap | undefined;
  /**
   * The structural loop this manifest is in (#287), loaded by the caller:
   * whether its structural findings are with the refactorer or already
   * handed back. Absent when none is open.
   */
  structuralLoop?: StructuralLoop | undefined;
  /**
   * Whether a fixer has made a tool call since the last block (#348), or
   * `undefined` where the host cannot say. Set only when Claude Code sent a
   * `background_tasks` list: see `isFixerSeenSinceBlock` in `gate.ts`.
   *
   * `false` on a retry means the pointer was never acted on, so the block
   * re-issues it rather than charging an attempt no fixer spent.
   */
  isFixerSeen?: boolean | undefined;
}

/**
 * What a gate firing did. `wait` is the Stop rung standing down for a fixer
 * of the session still in flight, or saying once that the fixer a commit
 * waited on has finished (decision 29): nothing was verified either way.
 * `defer` blocks and tells the agent to wait for another rung's fixer in the
 * same files (#76), naming none to spawn, so it charges no attempt (#348).
 */
export type GateOutcome =
  'clean' | 'defer' | 'delegate' | 'escalate' | 'release' | 'wait';

/**
 * The facts one gate decision produces that are worth keeping, as one row of
 * the decision log (#83).
 *
 * Returned rather than written: `decideGate` is shared by the Claude Code
 * stop-gate and the Copilot commit-gate and must stay a pure function over its
 * input, so the CALLER — which already owns the state directory — appends the
 * row. `at`, `rung` and `session` are the caller's to add; see
 * `DecisionRecord`.
 */
export interface GateLogEntry {
  outcome: GateOutcome;
  /**
  The fixer named, when one was — absent on clean, escalate and release.
  */
  fixer?: string | undefined;
  /**
   * The attempt this firing charged. Zero on a clean turn and on a defer,
   * which charge none; the session's standing count on a release, which is
   * past the ladder, and on a re-issue (#348), which charges none.
   */
  attempt: number;
  violations: number;
  /**
  Rule-id → occurrences in this decision's violation set.
  */
  rules: Record<string, number>;
  /**
   * The previous attempt's delta (#81) — how many findings it added that its
   * own manifest did not contain, and how many it removed. Both zero where
   * there is nothing to compare against: a first block, a clean turn, a
   * release, or a session written before the identities were persisted.
   *
   * Logged for EVERY firing, not only the net-damage one the budget forgives:
   * an attempt that resolved two and introduced one never reaches the
   * regression path, and is exactly the tier-accuracy signal the report wants.
   */
  introduced: number;
  resolved: number;
  /**
  The manifest was identical to the previous block's.
  */
  stalled: boolean;
  /**
   * How many other findings this block held back for a later attempt, while
   * its manifest carried a structural finding (#287). Present only on a block
   * that held some back, so a row written before it existed reads the same.
   */
  waiting?: number;
  /**
   * The block re-issued the spawn pointer, uncharged, because no fixer ran
   * since the last one (#348). Present only on such a block, so a row
   * written before it existed reads the same.
   */
  reissued?: boolean;
}

export interface GateDecision {
  outcome: GateOutcome;
  /**
  Whether to block the Stop (Claude Code) / deny the commit (Copilot).
  */
  block: boolean;
  message: string;
  additionalContext?: string | undefined;
  fixerAgent?: string | undefined;
  nextSession: SessionState;
  nextRecurrence: RecurrenceCounts;
  /**
  The structural loop to save, or `undefined` to delete it (#287).
  */
  nextStructuralLoop?: StructuralLoop | undefined;
  /**
  One row for the decision log — see `GateLogEntry`.
  */
  log: GateLogEntry;
}

function tersePointer(
  count: number,
  manifestPath: string,
  fixerAgent: string,
): string {
  return (
    `${count} guardrail violation(s) written to ${manifestPath}. ` +
    `Do NOT read it. Spawn the ${fixerAgent} subagent and give it that path ` +
    `to fix. Then try to stop again.`
  );
}

/**
 * The message for a retry whose manifest is IDENTICAL to the one the previous
 * block reported — reported from a live adoption (#39).
 *
 * The fixer subagent runs in the background, so the move `tersePointer` asks
 * for next ("then try to stop again") naturally re-fires the gate while the
 * fixer is still working. Repeating the spawn instruction verbatim there is an
 * instruction to spawn a SECOND fixer against the same manifest, and an agent
 * following it literally does exactly that — two fixers racing edits on the
 * same files.
 *
 * So this says the one thing the identical manifest actually proves: nothing
 * has changed yet. It still names the manifest and the fixer, because the other
 * reading is live too — the fixer may have finished having achieved nothing, in
 * which case the agent needs to know what to spawn once it has confirmed that.
 * What it deliberately does NOT do is repeat an unconditional order to spawn.
 */
function unchangedPointer(
  count: number,
  manifestPath: string,
  fixerAgent: string,
): string {
  return (
    `${count} guardrail violation(s) in ${manifestPath} — UNCHANGED since the ` +
    `last block. Do NOT read it, and do NOT spawn another fixer yet: a ` +
    `${fixerAgent} you already spawned is most likely still running. Wait for ` +
    `it to report, then try to stop again. Only if it has already finished and ` +
    `changed nothing should you spawn a fresh ${fixerAgent} against that path.`
  );
}

/**
 * The spawn pointer again, for a block where no fixer has run since the last
 * one (#348). It says so rather than "still running": the host listed no
 * fixer in flight and none was seen making a call, so there is nothing to
 * wait for.
 */
function reissuedPointer(
  count: number,
  manifestPath: string,
  fixerAgent: string,
): string {
  return (
    `No ${fixerAgent} has run since the last block. ` +
    tersePointer(count, manifestPath, fixerAgent)
  );
}

/**
 * How many blocks one fix loop may leave uncharged (#348): a re-issue where
 * no fixer ran, or a deferral to another rung's fixer. Past it the block is
 * charged, so a session that never spawns, or a lease that never clears,
 * still walks the ladder to escalation.
 */
const MAX_UNCHARGED_BLOCKS = 2;

/**
 * How many attempts one fix loop may forgive before a regression starts costing
 * budget like any other failure.
 *
 * One, and bounded on purpose. Forgiveness exists so a fixer cannot walk the
 * ladder to escalation on damage it caused itself; an unbounded version instead
 * hands a fixer that breaks something DIFFERENT on every retry an endless loop,
 * because `isStalled` only recognises a regression that repeats itself
 * verbatim. With a ceiling of one, a loop fires at most `maxAttempts + 2` times
 * whatever the fixer does.
 */
const MAX_FORGIVEN_ATTEMPTS = 1;

/**
 * The delegate message for a retry whose previous attempt introduced findings
 * its own manifest did not contain (#81).
 *
 * The main agent currently has to work this out by reading the fixer's report
 * against its own memory of the file. Saying it here costs two clauses, and it
 * is the difference between "this violation class is hard" and "the last fixer
 * broke something" — which are different problems with different next moves.
 *
 * It stays a POINTER: the new findings are still a fixer's work, and the
 * manifest still holds them. What changes is that the fixer is told the new
 * findings are the previous one's damage, so it undoes them rather than builds
 * on them.
 */
function regressionPointer(
  violations: readonly Violation[],
  manifestPath: string,
  fixerAgent: string,
  regression: ViolationDelta,
): string {
  const introducedKeys = new Set(regression.introduced);
  const introduced = violations.filter((violation) =>
    introducedKeys.has(violationKey(violation)),
  );
  return (
    `The last fixer resolved ${regression.resolved.length} and introduced ` +
    `${regression.introduced.length} violation(s) that were not in the ` +
    `manifest it was given (${ruleBreakdown(introduced)}) — its own ` +
    `regression, not a harder problem. ${violations.length} guardrail ` +
    `violation(s) now in ${manifestPath}. Do NOT read it. Spawn the ` +
    `${fixerAgent} subagent, give it that path, and tell it the findings it ` +
    `did not inherit are the previous fixer's damage: undo those rather than ` +
    `build on them. Then try to stop again.`
  );
}

/**
 * How many contested files the wait note names before it stops enumerating.
 *
 * The same bound, for the same reason, as `MAX_NAMED_RULES`: this message
 * exists to tell an agent to wait, and a full file list on a wide manifest is
 * the enumeration the terse-pointer design spends a subagent to avoid.
 */
const MAX_NAMED_FILES = 4;

function namedFiles(files: readonly string[]): string {
  const named = files.slice(0, MAX_NAMED_FILES);
  const remaining = files.length - named.length;
  return remaining > 0
    ? [...named, `+${remaining} more file(s)`].join(', ')
    : named.join(', ');
}

/**
 * What a fix loop added outside its manifest under the add-only grant
 * (#287), for every blocking pointer of that manifest: the main agent owns
 * those files once the loop ends, and the refactorer's own report is not
 * checked. '' when it added nothing. The caller passes only the files that
 * still exist.
 */
export function loopAdditionsNote(added: {
  readonly created: readonly string[];
  readonly addedTo: readonly string[];
}): string {
  const groups = [
    ['created', added.created],
    ['added lines to', added.addedTo],
  ] as const;
  const named = groups
    .filter(([, files]) => files.length > 0)
    .map(([verb, files]) => `${verb}: ${namedFiles(files)}`);
  return named.length === 0 ? '' : ` This fix loop ${named.join('; ')}.`;
}

/**
 * The factual half of every "somebody else is in these files" message: who
 * holds them, which fixer is working them, and which files they are.
 *
 * Shared rather than written twice because both rungs say it — the Stop gate
 * through `leasedPointer` below, the commit gate through its own pointer in the
 * CLI — and the two must not drift into describing the same collision
 * differently. The INSTRUCTION differs by rung (try to stop again / commit
 * again / do not edit them yourself) and stays at each call site.
 */
export function leaseWaitNote(overlap: LeaseOverlap): string {
  return (
    `${overlap.files.length} of the file(s) named here are also in ` +
    `${overlap.manifestPath}, which a ${overlap.fixerAgent} is already ` +
    `working: ${namedFiles(overlap.files)}`
  );
}

/**
 * The delegate message for a block whose files a fixer from ANOTHER manifest
 * already holds (#76).
 *
 * The damage this replaces is recorded on the issue: two fixers, two manifests,
 * one file; one of them removed two imports as unused while the other's code
 * still used them. Neither was wrong about its own manifest — and that is the
 * point. The gate had told the agent to spawn the second one.
 *
 * So this says the one thing that is true across both manifests: somebody is
 * already in these files. It still blocks, still names the manifest, and still
 * forbids reading it; what it withholds is the unconditional order to spawn,
 * which is the sentence an agent follows literally.
 *
 * It also names WHY a concurrent edit is worse than a lost write for one class
 * in particular. Whether an import is used depends on code the other fixer is
 * writing, so a dead-code finding computed against a contested file is not a
 * finding — and that class is precisely what the observed collision destroyed.
 */
function leasedPointer(
  violations: readonly Violation[],
  manifestPath: string,
  overlap: LeaseOverlap,
): string {
  return (
    `${violations.length} guardrail violation(s) written to ${manifestPath}, ` +
    `but ${leaseWaitNote(overlap)}. Do NOT read either manifest, and do NOT ` +
    `spawn a fixer yet: two fixers editing one file lose each other's work, ` +
    `and a dead-code or unused-import finding computed against a file another ` +
    `fixer is changing is not a finding. Wait for that ${overlap.fixerAgent} ` +
    `to report, then try to stop again.`
  );
}

interface DelegatePointerInput {
  violations: readonly Violation[];
  manifestPath: string;
  /**
  The path the check line names: see `checkLinePath`.
  */
  checkPath: string;
  fixerAgent: string;
  /**
  The manifest is identical to the previous block's.
  */
  isStalled: boolean;
  /** Present only when the previous attempt was net damage — see
   *  `regressionPointer`. */
  regression: ViolationDelta | undefined;
  /**
  A fixer from another manifest already holds some of these files.
  */
  overlap: LeaseOverlap | undefined;
  /**
  No fixer has run since the last block (#348).
  */
  isNoFixerRun: boolean;
}

/**
 * Which of the four delegate messages this block gets. Ordered by how much the
 * signal constrains the next move: another rung's fixer in these files means do
 * nothing and wait for IT, an unchanged manifest means do nothing and wait for
 * the one already spawned here, a regression means spawn the thorough tier and
 * tell it what it is looking at, and otherwise the loop proceeds normally.
 *
 * The overlap outranks the stall deliberately. `unchangedPointer` ends by
 * telling the agent to spawn a fresh fixer once the one it already spawned has
 * finished having changed nothing — correct advice about THIS manifest, and
 * wrong while another rung's fixer is mid-edit in the same files, because the
 * fixer that has not moved this manifest is not the one to wait for.
 */
function delegatePointer(input: DelegatePointerInput): string {
  const { violations, manifestPath, fixerAgent, overlap, regression } = input;
  if (overlap !== undefined) {
    return leasedPointer(violations, manifestPath, overlap);
  }
  if (input.isNoFixerRun) {
    return (
      reissuedPointer(violations.length, manifestPath, fixerAgent) +
      fixerCheckNote(input.checkPath)
    );
  }
  if (input.isStalled) {
    return unchangedPointer(violations.length, manifestPath, fixerAgent);
  }
  const spawn =
    regression === undefined
      ? tersePointer(violations.length, manifestPath, fixerAgent)
      : regressionPointer(violations, manifestPath, fixerAgent, regression);
  return spawn + fixerCheckNote(input.checkPath);
}

/**
 * The path a spawn pointer's check line names: the manifest's absolute path
 * when it names the refactorer (decision 11), else the path the pointer
 * prints.
 */
function checkLinePath(input: GateInput, route: LadderRoute): string {
  return route.isStructural
    ? (input.manifestFile ?? input.manifestPath)
    : input.manifestPath;
}

/**
 * What every pointer says about a manifest of `clone-reshaped` findings
 * (#287), at either rung; the caller adds that rung's next move.
 *
 * Addressed to the MAIN agent and never to a fixer: the honest exits
 * (extracting a shared module, or making one site call the other) reach
 * outside the files a scope-locked fixer may edit, and a false finding has
 * no exit a fixer could take at all. So it names the manifest and says to
 * read it, which every other pointer forbids.
 */
export function cloneReshapedPointer(
  count: number,
  manifestPath: string,
): string {
  return (
    `${String(count)} ${CLONE_RESHAPED_RULE} finding(s) written to ` +
    `${manifestPath}: these blocks were edited until the duplication ` +
    `detector stopped matching, and the copies are still there. Read that ` +
    `manifest and resolve them yourself; do NOT spawn a fixer. ` +
    `${DUPLICATION_EXITS} If the similarity is accidental, restore the ` +
    `original and ask the developer for a sanction; \`guardrails sanction ` +
    `--from=<manifest>\` derives it from the next block’s manifest, not ` +
    `this one.`
  );
}

/**
 * What every pointer says about a manifest of structural findings handed to
 * the main agent (#287), at either rung; the caller adds what waits and that
 * rung's next move.
 *
 * Handed over because the refactorer left them unchanged, or because this
 * host is offered none. Either way no fixer is named: a scope-locked fixer
 * cannot create the module the honest exit usually needs.
 */
export function structuralHandBackPointer(
  count: number,
  manifestPath: string,
): string {
  return (
    `${String(count)} duplication finding(s) written to ${manifestPath}: ` +
    `the refactorer changed nothing, or this host offers none. Read that ` +
    `manifest and resolve them yourself; do NOT spawn a fixer. ` +
    `${DUPLICATION_EXITS} If the similarity is accidental, ask the developer ` +
    `for a sanction: \`guardrails sanction --from=${manifestPath}\` derives ` +
    `the directive, the line it goes on and the entry.`
  );
}

/**
 * How many distinct rule-ids the escalation names before it stops enumerating.
 *
 * A bound rather than the full set, because the set is what this message must
 * not be: an escalation on a wide manifest can span a dozen rules, and a dozen
 * `rule ×n` pairs is the enumeration again in a thinner disguise. Four names
 * the shape of the work ("mostly surviving mutants, plus some tsc") and the
 * tail is a count.
 */
const MAX_NAMED_RULES = 4;

/**
 * `ruleId ×count` for the most frequent rules, most frequent first, with the
 * tail collapsed into a count. Ties break on the rule-id so the string is
 * deterministic — this text is asserted on, and an order that depended on
 * analyzer emission order would make those assertions flaky.
 */
function countByRule(violations: readonly Violation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const violation of violations) {
    counts[violation.ruleId] = (counts[violation.ruleId] ?? 0) + 1;
  }
  return counts;
}

export function ruleBreakdown(violations: readonly Violation[]): string {
  const ordered = Object.entries(countByRule(violations)).toSorted(
    (left, right) => {
      const byCount = right[1] - left[1];
      return byCount === 0 ? left[0].localeCompare(right[0]) : byCount;
    },
  );
  const named = ordered
    .slice(0, MAX_NAMED_RULES)
    .map(([ruleId, count]) => `${ruleId} ×${count}`);
  const remaining = ordered.length - named.length;
  return remaining > 0
    ? [...named, `+${remaining} more rule(s)`].join(', ')
    : named.join(', ');
}

/**
 * The terminal hand-back: the fixer ladder is spent, so the MAIN agent gets the
 * violations to resolve itself.
 *
 * It gets an AGGREGATE and the manifest path, not the violations themselves
 * (#80). This message fires only after both fixer tiers are spent — i.e. on the
 * hardest manifests, which are also the longest — so enumerating here made the
 * design's context discipline strongest when the work was easy and absent when
 * it was hard; 17 violations landing inline in the main thread was observed in
 * a live adoption. The manifest holds every detail this summary elides, and
 * this is the one moment at which the main agent reading it is correct: there
 * is no fixer left to read it instead.
 *
 * `inFlightFixer` names a fixer that has not reported yet, and is present only
 * when this escalation fires on a retry whose manifest is unchanged. That is
 * the same signal `unchangedPointer` reads on the delegate path, and it matters
 * here for the same reason: resolving them directly sends the main agent into
 * files a subagent may still be editing, and two writers on one file lose each
 * other's work. Observed live — the main agent's edit raced a running fixer's
 * and survived only because the stale text no longer matched.
 *
 * The escalation is NOT withheld while a fixer is in flight. An unchanged
 * digest cannot distinguish "still running" from "finished and achieved
 * nothing", so waiting for a change that may never arrive would trade a race
 * for a hang, and the attempt budget is spent either way. What changes is that
 * the agent is told to let the in-flight fixer land before it starts editing.
 */
interface EscalationPointerInput {
  violations: readonly Violation[];
  manifestPath: string;
  inFlightFixer?: string | undefined;
  /**
   * A fixer from another manifest holding some of these files (#76) — the
   * cross-rung case the `isStalled` signal above cannot see, and the more
   * dangerous one here: the main agent is being told to start editing.
   */
  overlap?: LeaseOverlap | undefined;
}

function escalationCaveats(input: EscalationPointerInput): string[] {
  const caveats: string[] = [];
  if (input.inFlightFixer !== undefined) {
    caveats.push(
      `NOTE: the ${input.inFlightFixer} from the last attempt may still be ` +
        `running — the manifest has not changed since the previous block. ` +
        `Wait for it to report before editing those files yourself; its ` +
        `edits and yours would race.`,
    );
  }
  if (input.overlap !== undefined) {
    caveats.push(
      `NOTE: ${leaseWaitNote(input.overlap)}. Wait for it to report before ` +
        `editing them yourself; its edits and yours would race.`,
    );
  }
  return caveats;
}

function escalationPointer(input: EscalationPointerInput): string {
  const { violations, manifestPath } = input;
  const files = new Set(violations.map((violation) => violation.file));
  return [
    `${violations.length} violation(s) survived the fix loop across ` +
      `${files.size} file(s): ${ruleBreakdown(violations)}. ` +
      `Read the manifest at ${manifestPath} and resolve them directly — ` +
      `a spent fix loop is the one point at which reading it is correct. ` +
      `Prefer the smallest targeted edit that resolves each one.`,
    ...escalationCaveats(input),
  ].join('\n');
}

function buildContext(
  crossed: readonly string[],
  session: SessionState,
  graduation: readonly string[],
): string | undefined {
  const parts: string[] = [];
  for (const key of crossed) {
    const count = session.ruleCounts[key];
    parts.push(
      `Rule "${key}" has failed verification in ${count} separate turns this ` +
        `session. Address the underlying pattern rather than patching each ` +
        `instance.`,
    );
  }
  if (graduation.length > 0) {
    parts.push(
      `These rules keep recurring across sessions: ${graduation.join(', ')}. ` +
        `Consider graduating them into CLAUDE.md or a hard gate.`,
    );
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function withOptional(
  base: Omit<GateDecision, 'additionalContext' | 'fixerAgent'>,
  extras: {
    additionalContext?: string | undefined;
    fixerAgent?: string | undefined;
  },
): GateDecision {
  return {
    ...base,
    additionalContext: extras.additionalContext,
    fixerAgent: extras.fixerAgent,
  };
}

interface LogEntryInput {
  outcome: GateOutcome;
  violations: readonly Violation[];
  attempt: number;
  fixer?: string | undefined;
  delta?: ViolationDelta | undefined;
  stalled?: boolean;
  /**
  How many findings were held back behind a structural one (#287).
  */
  waiting?: number;
  /**
  The block re-issued the pointer uncharged (#348).
  */
  reissued?: boolean;
}

/**
 * One decision log row, built from what this firing already knows. `waiting`
 * is written only when something was held back, so a row from before #287
 * reads the same.
 */
function logEntry(input: LogEntryInput): GateLogEntry {
  const entry = {
    outcome: input.outcome,
    fixer: input.fixer,
    attempt: input.attempt,
    violations: input.violations.length,
    rules: countByRule(input.violations),
    introduced: input.delta?.introduced.length ?? 0,
    resolved: input.delta?.resolved.length ?? 0,
    stalled: input.stalled ?? false,
  };
  const waiting = input.waiting ?? 0;
  return {
    ...entry,
    ...(waiting > 0 && { waiting }),
    ...(input.reissued === true && { reissued: true }),
  };
}

/**
 * The row for a block whose manifest carries a structural finding (#287):
 * delegated to the refactorer or handed to the main agent, with how many
 * other findings it held back when it held any. The commit rung charges no
 * attempt; Stop passes the one its ladder reached.
 */
export function sequencedLogEntry(input: {
  outcome: 'delegate' | 'escalate';
  fixer: string | undefined;
  entries: readonly Violation[];
  waiting: number;
  stalled: boolean;
  attempt: number;
  delta?: ViolationDelta | undefined;
}): GateLogEntry {
  return logEntry({ ...input, violations: input.entries });
}

/**
 * The row for a firing that produced NO VERDICT: the working diff could not be
 * read, so nothing was audited and verify never ran.
 *
 * Exported because the Stop gate decides this case before `decideGate` is
 * reached -- there is no violation set to decide over -- and #83 logs every
 * firing, so the one outcome with nothing behind it still needs a row. Built
 * through `logEntry` rather than spelled out, so the row's shape keeps one
 * definition; the zero counts are honest rather than defaulted, because
 * nothing was counted.
 */
export function noVerdictLogEntry(): GateLogEntry {
  return logEntry({ outcome: 'escalate', violations: [], attempt: 0 });
}

/**
 * The row for a Stop that waited on `fixer` rather than gating (decision 29).
 * Nothing was verified and no attempt charged, so every count is zero.
 */
export function waitLogEntry(fixer: string): GateLogEntry {
  return logEntry({ outcome: 'wait', fixer, violations: [], attempt: 0 });
}

/**
 * What the previous attempt did to the violation set, or `undefined` where
 * there is nothing to compare against — a first block, or a session written
 * before the identities were persisted.
 *
 * Every firing computes it, because the log wants the counts even when the
 * budget does not care about them (`GateLogEntry.introduced`).
 */
function attemptDelta(
  session: SessionState,
  violations: readonly Violation[],
  isRetry: boolean,
): ViolationDelta | undefined {
  const previous = session.lastViolationKeys;
  if (!isRetry || previous === undefined) {
    return undefined;
  }
  return violationDelta(previous, violationKeys(violations));
}

/**
 * Whether that delta was NET DAMAGE: something introduced and nothing resolved.
 *
 * Partial progress is progress — a fixer that resolved three and introduced one
 * moved the loop forward and spends its attempt like any other. The case this
 * names is the one the budget could not see: an attempt whose entire effect was
 * to add findings its own manifest never contained.
 */
function isNetDamage(delta: ViolationDelta | undefined): boolean {
  return (
    delta !== undefined &&
    delta.introduced.length > 0 &&
    delta.resolved.length === 0
  );
}

/**
 * The release: the main agent received the escalation pointer on the
 * preceding blocked Stop. If it still cannot resolve the violation, release
 * this retry and leave the commit/CI gate as the hard backstop. Without this
 * terminal state, resetting attempts after escalation restarts the fixer
 * ladder forever.
 */
function releaseDecision(input: GateInput): GateDecision {
  const { violations, session } = input;
  return {
    outcome: 'release',
    block: false,
    message: escalationPointer({
      violations,
      manifestPath: input.manifestPath,
    }),
    nextSession: session,
    nextRecurrence: input.recurrence,
    nextStructuralLoop: input.structuralLoop,
    log: logEntry({
      outcome: 'release',
      violations,
      attempt: session.attempts,
    }),
  };
}

/**
 * A manifest holding `clone-reshaped` findings escalates at once (#287):
 * they are the main agent's to resolve, never a fixer's (see
 * `cloneReshapedPointer`), so no fixer is named and no attempt is charged.
 * `undefined` when there are none.
 *
 * The caller writes only those findings to the manifest; the rest are
 * counted here, so the pointer can say they exist.
 *
 * Unlike a spent ladder, the session is NOT marked escalated, because that
 * would release the next retry whole, and with it the findings this block
 * held back unseen. The next Stop decides on what is there: the clone record
 * releases a clone still reshaped (block once, then release), and anything
 * else goes to the ladder. That cannot loop, since each recorded group is
 * reported once. An escalation left over from an earlier turn is cleared, as
 * the ladder clears it, for the same reason.
 */
function cloneReshapedDecision(input: GateInput): GateDecision | undefined {
  const { violations, session } = input;
  const reshaped = violations.filter(
    (violation) => violation.ruleId === CLONE_RESHAPED_RULE,
  ).length;
  if (reshaped === 0) {
    return undefined;
  }
  const waiting = violations.length - reshaped;
  const held =
    waiting === 0
      ? ''
      : ` ${String(waiting)} other finding(s) are not in that manifest.`;
  return {
    outcome: 'escalate',
    block: true,
    message:
      `${cloneReshapedPointer(reshaped, input.manifestPath)}${held} ` +
      `Then try to stop again.`,
    nextSession: { ...session, escalated: false },
    nextRecurrence: input.recurrence,
    nextStructuralLoop: input.structuralLoop,
    log: logEntry({
      outcome: 'escalate',
      violations,
      attempt: session.attempts,
    }),
  };
}

/**
 * The decisions taken before the fixer ladder is consulted: the release of a
 * retry after an escalation, then a manifest that goes straight to the main
 * agent. `undefined` when neither applies.
 */
function beforeTheLadder(input: GateInput): GateDecision | undefined {
  if (input.isRetry === true && input.session.escalated === true) {
    return releaseDecision(input);
  }
  return cloneReshapedDecision(input);
}

/**
 * A fresh ladder for a new phase of the fix loop (#287, decision 6): no
 * attempts spent, and no previous manifest to measure a delta or a stall
 * against, since the last one held different findings.
 */
function freshLadder(session: SessionState): SessionState {
  const {
    lastViolationDigest: _digest,
    lastViolationKeys: _keys,
    ...fresh
  } = resetAttempts(session);
  return fresh;
}

/**
 * What a Stop pointer adds for the findings a structural block held back, or
 * '' when it held none.
 */
function heldNote(waiting: number): string {
  return waiting === 0
    ? ''
    : ` ${String(waiting)} other finding(s) are held back and will be ` +
        `reported on a later attempt.`;
}

/**
What the ladder runs over this firing, and what it adds for #287.
*/
interface LadderRoute {
  /**
  What the manifest holds.
  */
  violations: readonly Violation[];
  /**
  The session the ladder starts from: a new phase starts it afresh.
  */
  session: SessionState;
  /**
  The fixer named at every attempt, instead of the tier's.
  */
  fixerAgent: string | undefined;
  /**
  Appended to the delegate pointer.
  */
  note: string;
  waiting: number;
  nextStructuralLoop: StructuralLoop | undefined;
  /**
  A spent ladder hands these back to the main agent, the refactorer's.
  */
  isStructural: boolean;
}

/**
 * The ladder for a plan that runs one (#287): the structural findings, for
 * the refactorer; the findings held behind a handed-back loop; or everything.
 * A phase that opens or closes here restarts the ladder (decision 6a).
 */
function ladderRoute(
  input: GateInput,
  plan: Exclude<StopPlan, { kind: 'handed-back' }>,
): LadderRoute {
  const { session, structuralLoop } = input;
  if (plan.kind === 'structural') {
    const isOpening =
      structuralLoop === undefined || structuralLoop.isHandedBack;
    return {
      violations: plan.entries,
      session: isOpening ? freshLadder(session) : session,
      fixerAgent: plan.fixer,
      note: heldNote(plan.held.length),
      waiting: plan.held.length,
      nextStructuralLoop: {
        digest: violationDigest(plan.entries),
        isHandedBack: false,
      },
      isStructural: true,
    };
  }
  if (plan.kind === 'held-over') {
    return {
      violations: plan.entries,
      session,
      fixerAgent: undefined,
      note:
        ` ${String(plan.held.length)} duplication finding(s) handed over ` +
        `earlier are still open.`,
      waiting: 0,
      nextStructuralLoop: structuralLoop,
      isStructural: false,
    };
  }
  return {
    violations: plan.entries,
    session: structuralLoop === undefined ? session : freshLadder(session),
    fixerAgent: undefined,
    note: '',
    waiting: 0,
    nextStructuralLoop: undefined,
    isStructural: false,
  };
}

/**
What a hand-back of structural findings to the main agent is decided from.
*/
interface HandBack {
  entries: readonly Violation[];
  held: number;
  session: SessionState;
  nextRecurrence: RecurrenceCounts;
  attempt: number;
  stalled: boolean;
  delta?: ViolationDelta | undefined;
}

/**
 * Structural findings go to the main agent (#287): the refactorer's ladder
 * is spent on them, or this host offers none, or they were handed back
 * before. No fixer is named. The held findings get a fresh ladder next
 * (decision 6a); only when nothing is held is the session escalated, so the
 * retry releases as a spent ladder's does (decision 6b).
 */
function handBackDecision(input: GateInput, hand: HandBack): GateDecision {
  return {
    outcome: 'escalate',
    block: true,
    message:
      structuralHandBackPointer(hand.entries.length, input.manifestPath) +
      `${heldNote(hand.held)} Then try to stop again.`,
    nextSession: { ...freshLadder(hand.session), escalated: hand.held === 0 },
    nextRecurrence: hand.nextRecurrence,
    nextStructuralLoop: {
      digest: violationDigest(hand.entries),
      isHandedBack: true,
    },
    log: sequencedLogEntry({
      outcome: 'escalate',
      fixer: undefined,
      entries: hand.entries,
      waiting: hand.held,
      stalled: hand.stalled,
      attempt: hand.attempt,
      delta: hand.delta,
    }),
  };
}

export function decideGate(input: GateInput): GateDecision {
  const { violations, session, recurrence } = input;

  if (!hasErrors(violations)) {
    return {
      outcome: 'clean',
      block: false,
      message: '',
      nextSession: { ...resetAttempts(session), escalated: false },
      nextRecurrence: recurrence,
      nextStructuralLoop: undefined,
      log: logEntry({ outcome: 'clean', violations, attempt: 0 }),
    };
  }

  const early = beforeTheLadder(input);
  if (early !== undefined) {
    return early;
  }

  const plan = planStop({
    violations,
    structuralFixer: input.config.structuralFixer,
    loop: input.structuralLoop,
  });
  if (plan.kind === 'handed-back') {
    return handBackDecision(input, {
      entries: plan.entries,
      held: plan.held.length,
      session,
      nextRecurrence: recurrence,
      attempt: 0,
      stalled: input.structuralLoop?.digest === violationDigest(plan.entries),
    });
  }
  return ladderDecision(input, ladderRoute(input, plan));
}

/**
 * The attempt a charged block spends: forgiven, rather than charged, when the
 * last fixer only broke things (#81), up to `MAX_FORGIVEN_ATTEMPTS`.
 */
function chargeAttempt(
  session: SessionState,
  regression: ViolationDelta | undefined,
): SessionState {
  const isForgiven =
    regression !== undefined &&
    (session.forgivenAttempts ?? 0) < MAX_FORGIVEN_ATTEMPTS;
  return isForgiven ? forgiveAttempt(session) : incrementAttempt(session);
}

/**
 * How a block on the ladder is charged (#348). A `defer` and a `reissue`
 * spend one of the loop's `MAX_UNCHARGED_BLOCKS` instead of an attempt.
 */
type LadderCharge =
  | { ledger: SessionState; kind: 'charged' | 'reissue' }
  | { ledger: SessionState; kind: 'defer'; overlap: LeaseOverlap };

/**
 * Charge one block (#348). Under the cap: a block where no fixer has run is
 * not due an attempt, and is a deferral when another rung's fixer holds the
 * files and a re-issue otherwise; a due attempt that would spend the ladder
 * is charged, so it escalates, and is otherwise a deferral when the files
 * are held. Past the cap every block is charged.
 */
function chargeBlock(
  input: GateInput,
  tallied: SessionState,
  regression: ViolationDelta | undefined,
  isNoFixerRun: boolean,
): LadderCharge {
  const unchargedBlocks = tallied.unchargedBlocks ?? 0;
  const charged = chargeAttempt(tallied, regression);
  if (unchargedBlocks >= MAX_UNCHARGED_BLOCKS) {
    return { ledger: charged, kind: 'charged' };
  }
  const uncharged = { ...tallied, unchargedBlocks: unchargedBlocks + 1 };
  const overlap = input.leaseOverlap;
  if (
    overlap !== undefined &&
    (isNoFixerRun || charged.attempts <= input.config.maxAttempts)
  ) {
    return { ledger: uncharged, kind: 'defer', overlap };
  }
  return isNoFixerRun
    ? { ledger: uncharged, kind: 'reissue' }
    : { ledger: charged, kind: 'charged' };
}

/**
What every exit of the ladder is built from, once the block is charged.
*/
interface LadderStep {
  input: GateInput;
  route: LadderRoute;
  /**
  The block re-issues the pointer uncharged (#348).
  */
  isReissue: boolean;
  attempt: number;
  /**
  The charged session, with any correction marked.
  */
  corrected: SessionState;
  nextRecurrence: RecurrenceCounts;
  additionalContext: string | undefined;
  delta: ViolationDelta | undefined;
  regression: ViolationDelta | undefined;
  /**
  The manifest is identical to the previous block's, on a retry.
  */
  isStalled: boolean;
  isNoFixerRun: boolean;
  fixerAgent: string;
}

function ladderDecision(input: GateInput, route: LadderRoute): GateDecision {
  const { recurrence, config, isRetry = false } = input;
  const { violations, session } = route;

  // A later user turn gets a fresh bounded attempt rather than permanently
  // disabling the Stop gate after one hard case.
  const activeSession = session.escalated
    ? { ...session, escalated: false }
    : session;
  // One mistake may cause several fixer retries. Recurrence is intended to
  // measure separate turns, so only the host's first Stop tallies the rule.
  const tallied = isRetry
    ? activeSession
    : recordViolations(activeSession, input.violations);

  // The pointer the last block gave was never acted on (#348): the host
  // listed no fixer in flight, and none has made a call since that block.
  const isNoFixerRun = input.isFixerSeen === false && session.attempts > 0;
  // What the PREVIOUS attempt did, not merely that it changed something (#81).
  // Absent on a first block, and on a session written before the identities
  // were persisted — in both cases there is nothing to have regressed from.
  // Nor is there where no fixer ran: what changed was not a fixer's doing.
  const delta = attemptDelta(session, violations, isRetry);
  const regression = !isNoFixerRun && isNetDamage(delta) ? delta : undefined;
  const charge = chargeBlock(input, tallied, regression, isNoFixerRun);
  const { ledger } = charge;
  const attempt = ledger.attempts;

  const crossed = newlyCrossed(ledger, config.recurThreshold);
  const corrected = markCorrected(ledger, crossed);
  const nextRecurrence = bumpRecurrence(recurrence, crossed);
  const graduation = graduationCandidates(
    nextRecurrence,
    config.graduationThreshold,
  );

  const isLoose = violations.some((violation) => config.isLoose?.(violation));
  // A regression routes to the thorough tier immediately, whatever the attempt
  // or the rule class: the fast tier has already damaged this tree once. A
  // re-issue charges nothing, so it names the tier its standing attempt
  // reached.
  const fixerAgent =
    route.fixerAgent ??
    (isLoose || regression !== undefined || attempt >= config.maxAttempts
      ? config.thoroughFixer
      : config.fastFixer);

  const step: LadderStep = {
    input,
    route,
    isReissue: charge.kind === 'reissue',
    attempt,
    corrected,
    nextRecurrence,
    additionalContext: buildContext(crossed, corrected, graduation),
    delta,
    regression,
    // Identical manifest on a retry means no fixer edit has landed yet. Read
    // by the delegate path (`unchangedPointer`) and the escalate path (the
    // in-flight caveat). See `unchangedPointer` and `escalationPointer`.
    isStalled:
      isRetry && session.lastViolationDigest === violationDigest(violations),
    isNoFixerRun,
    fixerAgent,
  };
  if (attempt > config.maxAttempts) {
    return spentLadderDecision(step);
  }
  return charge.kind === 'defer'
    ? deferDecision(step, charge.overlap)
    : delegateDecision(step);
}

/**
 * The ladder is spent: structural findings go back to the main agent, and
 * anything else escalates to it.
 */
function spentLadderDecision(step: LadderStep): GateDecision {
  const { input, route, attempt, corrected, delta, isStalled } = step;
  const { violations } = route;
  if (route.isStructural) {
    return withOptional(
      handBackDecision(input, {
        entries: violations,
        held: route.waiting,
        session: corrected,
        nextRecurrence: step.nextRecurrence,
        attempt,
        stalled: isStalled,
        delta,
      }),
      { additionalContext: step.additionalContext },
    );
  }
  // Only a fixer that may have run can still be running (#348).
  const isInFlight = isStalled && input.isFixerSeen !== false;
  return withOptional(
    {
      outcome: 'escalate',
      block: true,
      message: escalationPointer({
        violations,
        manifestPath: input.manifestPath,
        inFlightFixer: isInFlight ? step.fixerAgent : undefined,
        overlap: input.leaseOverlap,
      }),
      nextSession: { ...resetAttempts(corrected), escalated: true },
      nextRecurrence: step.nextRecurrence,
      nextStructuralLoop: route.nextStructuralLoop,
      log: logEntry({
        outcome: 'escalate',
        violations,
        attempt,
        delta,
        stalled: isStalled,
      }),
    },
    { additionalContext: step.additionalContext },
  );
}

/**
 * Another rung's fixer holds these files, so the agent is told to wait for it
 * and to spawn nothing (#76). Nothing was handed to a fixer, so no attempt is
 * charged and the previous manifest stays the one a retry compares against
 * (#348). The fixer named is the one holding the files.
 */
function deferDecision(step: LadderStep, overlap: LeaseOverlap): GateDecision {
  const { input, route } = step;
  const { violations } = route;
  const holder = overlap.fixerAgent;
  return withOptional(
    {
      outcome: 'defer',
      block: true,
      message:
        leasedPointer(violations, input.manifestPath, overlap) + route.note,
      nextSession: step.corrected,
      nextRecurrence: step.nextRecurrence,
      nextStructuralLoop: route.nextStructuralLoop,
      log: logEntry({
        outcome: 'defer',
        violations,
        attempt: 0,
        fixer: holder,
        delta: step.delta,
        stalled: step.isStalled,
        waiting: route.waiting,
      }),
    },
    { additionalContext: step.additionalContext, fixerAgent: holder },
  );
}

/**
 * A fixer is named: charged as an attempt, or re-issued uncharged where no
 * fixer ran since the last block (#348).
 */
function delegateDecision(step: LadderStep): GateDecision {
  const { input, route, fixerAgent } = step;
  const { violations } = route;
  return withOptional(
    {
      outcome: 'delegate',
      block: true,
      message:
        delegatePointer({
          violations,
          manifestPath: input.manifestPath,
          checkPath: checkLinePath(input, route),
          fixerAgent,
          isStalled: step.isStalled,
          regression: step.regression,
          overlap: input.leaseOverlap,
          isNoFixerRun: step.isNoFixerRun,
        }) + route.note,
      nextSession: {
        ...step.corrected,
        lastViolationDigest: violationDigest(violations),
        lastViolationKeys: violationKeys(violations),
      },
      nextRecurrence: step.nextRecurrence,
      nextStructuralLoop: route.nextStructuralLoop,
      log: logEntry({
        outcome: 'delegate',
        violations,
        attempt: step.attempt,
        fixer: fixerAgent,
        delta: step.delta,
        stalled: step.isStalled,
        waiting: route.waiting,
        reissued: step.isReissue,
      }),
    },
    { additionalContext: step.additionalContext, fixerAgent },
  );
}
