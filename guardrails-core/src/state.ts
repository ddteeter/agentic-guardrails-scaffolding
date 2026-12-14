/**
 * Deterministic session tally + cross-session recurrence memory (§2.4).
 *
 * This module is split into pure state transforms (this file's exported
 * functions, fully testable without a filesystem) and a thin persistence
 * layer (see `./state-store.js`). The gate composes them.
 */

import { isRecord } from './is-record.js';
import { recurrenceKey, type Violation } from './violation.js';

/**
Per-run tally. In workspace layouts, keys are `package:ruleId`.
*/
export interface SessionState {
  /**
  Bounded fix-attempt counter for the current Stop loop.
  */
  attempts: number;
  /** The escalation pointer has already been handed to the main agent. The
   * next Stop retry releases the turn instead of starting the fixer ladder
   * again. */
  escalated?: boolean;
  /**
  Distinct rule-key → number of separate turns it has appeared in.
  */
  ruleCounts: Record<string, number>;
  /**
  Rule-keys already given a behavioral correction this session.
  */
  corrected: string[];
  /**
   * `violationDigest` of the violations the previous Stop block reported, or
   * absent before the first block. Read on a retry to tell "the fixer worked
   * and something changed" from "nothing changed at all" — see
   * `violationDigest` for why that distinction is worth persisting.
   */
  lastViolationDigest?: string;
  /**
   * `violationKeys` of the same violations — the IDENTITIES behind the digest
   * above, not merely its fingerprint (#81).
   *
   * The digest answers "did anything change?" and nothing finer, so a fixer
   * that resolves three violations and introduces four reads as progress. Both
   * observed escalations in a live adoption were exactly that: an attempt spent
   * cleaning up after the previous attempt, charged to the budget as if the
   * violation were hard. Keeping the identities lets the gate compute which
   * findings are NEW since the manifest the fixer was given — see
   * `violationDelta`.
   *
   * Stored alongside the digest rather than replacing it. The digest is one
   * string and is what state written before this field carries, so the
   * unchanged-retry check keeps working across an upgrade; and it cannot be
   * split back into keys, because the JSON quoting that makes each key
   * unambiguous does not make the `|` join unambiguous.
   *
   * NOT cleared when a fix loop ends. `resetAttempts` clears the counters but
   * leaves these identities standing, so a session that went clean still
   * carries the last block's set. That is safe because of an invariant held
   * one level up rather than here: the delta is only computed on a RETRY
   * (`attemptDelta` gates on `isRetry`), and the first Stop of any later turn
   * is never a retry, so it overwrites this field on its own delegate before
   * any retry can read it. If that gate ever moves, this field has to be
   * cleared alongside the counters.
   */
  lastViolationKeys?: readonly string[];
  /**
   * How many attempts in the current fix loop were forgiven rather than
   * charged — a fixer's own regression is not evidence that the violation is
   * hard (#81).
   *
   * Persisted, and therefore bounded, deliberately: forgiveness with no ceiling
   * is a fixer that can regress differently forever without ever reaching
   * escalation. `isStalled` only catches a regression that repeats ITSELF
   * (identical manifest); this counter is what terminates the changing-but-
   * always-worse ladder. Cleared by `resetAttempts`, so each loop gets its own
   * allowance.
   */
  forgivenAttempts?: number;
  /**
   * How many blocks in the current fix loop were not charged an attempt
   * (#348): a re-issued pointer where no fixer ran since the last block, or a
   * deferral to another rung's fixer.
   *
   * Bounded for the reason `forgivenAttempts` is: an uncharged block with no
   * ceiling is a session that never spawns, or a lease that never clears,
   * blocking forever without reaching escalation. Cleared by `resetAttempts`.
   */
  unchargedBlocks?: number;
}

/**
Cross-session recurrence: rule-key → number of sessions it crossed in.
*/
export type RecurrenceCounts = Record<string, number>;

export function createSession(): SessionState {
  return {
    attempts: 0,
    escalated: false,
    forgivenAttempts: 0,
    unchargedBlocks: 0,
    ruleCounts: {},
    corrected: [],
  };
}

/**
 * A stable fingerprint of one turn's violations, used only to answer "is this
 * the same set of problems the last block reported?".
 *
 * Reported from a live adoption (#39): the fixer subagent runs in the
 * background, so the move the block message asks for next — try to stop again —
 * re-fires the gate while the fixer is still working. With no way to tell that
 * apart, the gate repeated its spawn instruction verbatim and an agent
 * following it literally spawned a SECOND fixer against the same manifest,
 * racing edits on the same files.
 *
 * guardrails cannot observe a subagent's lifecycle; the host owns that. But
 * "nothing changed since the last block" is observable here, and it is the
 * signal that actually matters — it covers both a fixer still running and one
 * that finished having achieved nothing.
 *
 * Sorted, so analyzer ordering is not mistaken for progress. NOT de-duplicated,
 * so resolving one of three identical findings still reads as a change. Line
 * numbers are included: a fixer editing above a violation shifts it, and that
 * is real movement rather than a stall.
 *
 * A plain joined string rather than a hash: it is compared, never transmitted,
 * and a hash would add a dependency on `node:crypto` for no benefit while making
 * a failing test unreadable.
 *
 * Each entry is `JSON.stringify`d rather than interpolated with separators.
 * Raised in review: a hand-rolled `file:line:ruleId` joined on `|` is ambiguous
 * the moment any field contains one of those characters, and while no adapter
 * emits such a path or rule-id today, "not currently exploitable" is a weaker
 * property than "unambiguous by construction" — and JSON quoting costs nothing
 * here, since the value is only ever compared to itself.
 */
export function violationDigest(violations: readonly Violation[]): string {
  return violationKeys(violations).join('|');
}

/**
 * The identity of one violation — file, line, rule — as a single string.
 *
 * `JSON.stringify` of a tuple rather than an interpolated `file:line:ruleId`
 * for the reason `violationDigest` records: a hand-rolled join is ambiguous the
 * moment a field contains the separator, and quoting costs nothing for a value
 * that is only ever compared with another of its own kind.
 */
export function violationKey(violation: Violation): string {
  return JSON.stringify([
    violation.file,
    violation.line ?? null,
    violation.ruleId,
  ]);
}

/**
 * Every violation's identity, sorted — the list the digest is the join of.
 *
 * One definition of identity serving both: the digest answers "did anything
 * change?", the key list answers "what exactly changed?", and deriving the
 * first from the second is what stops the two from drifting apart.
 *
 * NOT de-duplicated, for the same reason the digest is not: three identical
 * findings are three pieces of work, and resolving one of them is progress.
 */
export function violationKeys(violations: readonly Violation[]): string[] {
  return violations
    .map((violation) => violationKey(violation))
    .toSorted((left, right) => left.localeCompare(right));
}

/**
What one fix attempt actually did to the violation set (#81).
*/
export interface ViolationDelta {
  /** Identities present now that were not in the manifest the fixer was given
   * — i.e. findings that attempt created. */
  introduced: string[];
  /**
  Identities that were in that manifest and are now gone.
  */
  resolved: string[];
}

function tally(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function surplus(
  left: ReadonlyMap<string, number>,
  right: ReadonlyMap<string, number>,
): string[] {
  const extra: string[] = [];
  for (const [key, count] of left) {
    const difference = count - (right.get(key) ?? 0);
    extra.push(...Array.from({ length: Math.max(difference, 0) }, () => key));
  }
  return extra;
}

/**
 * Compare the violation identities from the previous block with the current
 * ones, as MULTISETS.
 *
 * Multisets, not sets: "three identical findings became one" is two
 * resolutions, and a membership test would call it no change at all — the same
 * distinction `violationKeys` preserves by not de-duplicating.
 */
export function violationDelta(
  previous: readonly string[],
  current: readonly string[],
): ViolationDelta {
  const before = tally(previous);
  const after = tally(current);
  return {
    introduced: surplus(after, before),
    resolved: surplus(before, after),
  };
}

/**
 * Tally the distinct rule-keys in one turn, incrementing each by one. The gate
 * calls this only when `stop_hook_active` is false, never on fixer retries.
 * Counting distinct-per-turn (not per occurrence) makes the recurrence
 * threshold measure "how many turns this rule kept coming back", not how many
 * files it touched in a single messy turn.
 */
export function recordViolations(
  state: SessionState,
  violations: readonly Violation[],
): SessionState {
  const keys = new Set(violations.map((v) => recurrenceKey(v)));
  const ruleCounts = { ...state.ruleCounts };
  for (const key of keys) {
    ruleCounts[key] = (ruleCounts[key] ?? 0) + 1;
  }
  return { ...state, ruleCounts };
}

export function incrementAttempt(state: SessionState): SessionState {
  return { ...state, attempts: state.attempts + 1 };
}

export function resetAttempts(state: SessionState): SessionState {
  return { ...state, attempts: 0, forgivenAttempts: 0, unchargedBlocks: 0 };
}

/**
 * Record an attempt that was NOT charged to the budget — a fixer whose edits
 * introduced findings its own manifest did not contain has not proved the
 * violation hard, only that it failed to start (#81).
 *
 * The count is what keeps the forgiveness bounded; the gate refuses to forgive
 * past a ceiling, so a fixer that regresses differently every time still walks
 * the ladder to escalation.
 */
export function forgiveAttempt(state: SessionState): SessionState {
  return { ...state, forgivenAttempts: (state.forgivenAttempts ?? 0) + 1 };
}

/**
 * Rule-keys that have reached `threshold` this session and have not already
 * been corrected — the classes the gate should stop hiding and inject a
 * behavioral correction for.
 */
export function newlyCrossed(state: SessionState, threshold: number): string[] {
  const corrected = new Set(state.corrected);
  return Object.entries(state.ruleCounts)
    .filter(([key, count]) => count >= threshold && !corrected.has(key))
    .map(([key]) => key);
}

export function markCorrected(
  state: SessionState,
  keys: readonly string[],
): SessionState {
  const corrected = new Set(state.corrected);
  for (const key of keys) {
    corrected.add(key);
  }
  return { ...state, corrected: [...corrected] };
}

export function bumpRecurrence(
  counts: RecurrenceCounts,
  keys: readonly string[],
): RecurrenceCounts {
  const next = { ...counts };
  for (const key of keys) {
    next[key] = (next[key] ?? 0) + 1;
  }
  return next;
}

/**
 * Rule-keys whose cross-session recurrence has reached the threshold — the
 * candidates to graduate into `CLAUDE.md` or a hard gate.
 */
export function graduationCandidates(
  counts: RecurrenceCounts,
  threshold: number,
): string[] {
  return Object.entries(counts)
    .filter(([, count]) => count >= threshold)
    .map(([key]) => key);
}

/**
 * The files one manifest's violations name — the set a fixer pointed at that
 * manifest is about to edit (#76).
 *
 * Sorted and de-duplicated, because it is persisted, compared and printed:
 * analyzer emission order must not make two identical claims look different.
 * Violations naming no file are dropped — they claim nothing, and an empty
 * path would intersect another empty path and invent a collision.
 */
export function violationFiles(violations: readonly Violation[]): string[] {
  return [...new Set(violations.map((violation) => violation.file))]
    .filter((file) => file !== '')
    .toSorted((left, right) => left.localeCompare(right));
}

/**
 * A claim on the files ONE manifest covers, held while the fixer named against
 * it is presumed to still be editing them (#76).
 *
 * The problem it exists for: the commit gate and the Stop gate write DIFFERENT
 * manifests (`<session>-commit.last.json` vs `<session>.last.json`) and name
 * fixers independently, so the existing unchanged-digest guard — which asks "is
 * a fixer already running on THIS manifest" — is silent when the two rungs put
 * two fixers in the same files. Observed as real damage: one fixer removed two
 * imports as unused while the other's code still used them. Each fixer was
 * individually correct about its own manifest; the file that resulted did not
 * compile.
 *
 * A lease is ADVISORY, not a lock. Nothing here can stop a subagent from
 * writing to a file — guardrails sees gate firings, not edits. What it can do
 * is stop the gate from telling an agent to start a second fixer in files a
 * first one already holds, which is where the instruction to collide actually
 * comes from.
 */
export interface FixerLease {
  /**
   * Who granted it — `<rung>:<manifest id>`. Exactly one gate refreshes or
   * releases a given lease; every other firing is a foreign observer, and the
   * owner is what tells the two apart. Keying on the RUNG and manifest rather
   * than the session is deliberate: the collision this exists for is between
   * two rungs of one session.
   */
  owner: string;
  /**
  Repo-relative manifest the fixer was pointed at.
  */
  manifestPath: string;
  fixerAgent: string;
  /**
  `violationFiles` of that manifest — sorted, unique, repo-relative.
  */
  files: readonly string[];
  /**
  Epoch ms the lease was granted or last refreshed.
  */
  grantedAt: number;
  /**
   * How many foreign gate firings have already been told to wait for it.
   *
   * This is what bounds the wait. The owning rung only releases its lease when
   * it fires again, and a rung can go a long time without firing — the commit
   * gate fires on the next commit ATTEMPT, which the agent may never make while
   * the Stop gate keeps blocking. Honouring a lease forever would trade a race
   * for a hang; honouring it `MAX_LEASE_DEFERRALS` times spends exactly the one
   * round trip the message asks for ("wait for it to report, then try again")
   * and then gets out of the way.
   */
  deferrals: number;
  /**
   * Epoch ms the lease's fixer was last seen making a tool call, when the host
   * can tell us (see `withHeartbeat`). Absent until it is.
   *
   * `deferrals` alone cannot tell a dead fixer from a slow one, so it bounds
   * both at one wait -- and a thorough fixer that outlives one Stop cycle was
   * then given up on while it still held the files, inviting a second fixer
   * into them. A recent heartbeat is positive evidence the holder is alive,
   * which is the one thing that justifies another wait.
   */
  lastSeenAt?: number;
  /**
   * Whether the lease's fixer has run its `fixer-check` line since its last
   * other tool call (decision 22), which a fixer does just before it reports.
   * A reported fixer is not working, however recent `lastSeenAt` is: without
   * this, a fixer that reported read as working for `FIXER_IDLE_MS` and the
   * agent retrying after it got the wait pointer. Absent on leases written
   * before it existed, which read as not reported.
   */
  isReported?: boolean;
  /**
   * Epoch ms the commit rung last refused a commit to wait for this lease's
   * fixer (decision 29). A wait is honoured once per fresh sighting: a retry
   * with no tool call from the fixer since this stamp gets the gate instead
   * (`isWaitHonoured`). Absent until the first wait.
   */
  waitedAt?: number;
}

/**
 * What a foreign lease and the manifest being written have in common — the
 * facts a pointer needs to say why it is asking the agent to wait.
 */
export interface LeaseOverlap {
  /**
  The holding lease's `owner`, so the caller can charge the deferral to it.
  */
  owner: string;
  manifestPath: string;
  fixerAgent: string;
  /**
  The files both manifests name, sorted.
  */
  files: string[];
}

/**
 * How long a lease is honoured before it is treated as abandoned.
 *
 * A backstop, not the primary bound — `deferrals` is that. This is what clears
 * a lease whose owning rung never fires again at all (the branch was
 * abandoned, the session was killed mid-fix), so `leases.json` cannot
 * accumulate claims nobody will ever release. Thirty minutes comfortably
 * outlasts the longest fixer run measured in this repo (8m23s).
 */
export const LEASE_TTL_MS = 30 * 60 * 1000;

/**
 * How many foreign gate firings one lease may send away waiting.
 *
 * One. The message a deferral produces asks for a single round trip — wait for
 * the running fixer to report, then try again — so honouring the lease a second
 * time would be asking for a wait the agent has already done, with no new
 * information to justify it and no way for the loop to make progress if the
 * fixer died.
 */
export const MAX_LEASE_DEFERRALS = 1;

/**
 * How long a fixer may go without a tool call and still count as working.
 *
 * Generous on purpose: the cost of over-waiting is one more "wait for it"
 * round trip, and the cost of under-waiting is two fixers in one file. A
 * thorough fixer reasoning between edits is the slow case this has to cover.
 */
export const FIXER_IDLE_MS = 5 * 60 * 1000;

/**
 * How stale a heartbeat must be before a fixer's tool call restamps it. A
 * fixer makes dozens of calls, and each restamp is a read-modify-write of
 * `leases.json` racing the gates that own it; far inside `FIXER_IDLE_MS` is
 * fresh enough.
 */
export const FIXER_HEARTBEAT_REFRESH_MS = 30 * 1000;

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

/**
 * Runtime validator for one stored lease.
 *
 * `leases.json` is written by several short-lived processes and read by all of
 * them, so a partially-written or hand-edited entry must be dropped rather than
 * trusted: a malformed lease that still had a `files` array would make the gate
 * defer to a fixer that does not exist.
 */
export function isFixerLease(value: unknown): value is FixerLease {
  return (
    isRecord(value) &&
    typeof value.owner === 'string' &&
    typeof value.manifestPath === 'string' &&
    typeof value.fixerAgent === 'string' &&
    isStringArray(value.files) &&
    typeof value.grantedAt === 'number' &&
    typeof value.deferrals === 'number' &&
    (value.lastSeenAt === undefined || typeof value.lastSeenAt === 'number') &&
    (value.isReported === undefined || typeof value.isReported === 'boolean') &&
    (value.waitedAt === undefined || typeof value.waitedAt === 'number')
  );
}

function isExpired(lease: FixerLease, now: number): boolean {
  return now - lease.grantedAt >= LEASE_TTL_MS;
}

/**
 * Has this lease's fixer been seen making a tool call within `FIXER_IDLE_MS`,
 * and not reported since (decision 22)?
 */
export function isFixerSeenWorking(lease: FixerLease, now: number): boolean {
  // Never seen reads as seen infinitely long ago. Written without an
  // `!== undefined` guard because `now - undefined` is NaN, which already
  // compares false: the guard would be a branch no input can distinguish.
  return (
    lease.isReported !== true &&
    now - (lease.lastSeenAt ?? -Infinity) < FIXER_IDLE_MS
  );
}

/**
 * May a gate stand down for this lease's fixer (decisions 29 and 30)? Its fixer
 * is seen working, the lease is inside its TTL, and the fixer has been seen
 * since the last wait given on it, so each wait rests on a fresh sighting.
 */
export function isWaitHonoured(lease: FixerLease, now: number): boolean {
  return (
    !isExpired(lease, now) &&
    isFixerSeenWorking(lease, now) &&
    (lease.waitedAt === undefined || (lease.lastSeenAt ?? 0) > lease.waitedAt)
  );
}

/**
 * A lease `sessionId` owns, on either rung, whose fixer earns a wait now
 * (`isWaitHonoured`), or `undefined` when there is none. The commit rung
 * stands down for it (decision 29).
 */
export function findHonouredWait(
  leases: readonly FixerLease[],
  sessionId: string,
  now: number,
): FixerLease | undefined {
  return leases.find(
    (lease) => isOwnedBy(lease, sessionId) && isWaitHonoured(lease, now),
  );
}

/**
 * A lease `sessionId` owns, on either rung, whose fixer is seen working inside
 * the lease's TTL, or `undefined` when there is none: the Stop rung's evidence
 * of a fixer in flight where the host lists no background tasks (decision
 * 30). Unlike `findHonouredWait`, a wait already given does not spend it: the
 * commit's wait told the agent to end its turn, and this is that turn ending.
 */
export function findFixerInFlight(
  leases: readonly FixerLease[],
  sessionId: string,
  now: number,
): FixerLease | undefined {
  return leases.find(
    (lease) =>
      isOwnedBy(lease, sessionId) &&
      !isExpired(lease, now) &&
      isFixerSeenWorking(lease, now),
  );
}

/**
The leases `sessionId` owns that a commit wait was given on (`waitedAt`).
*/
export function waitedLeases(
  leases: readonly FixerLease[],
  sessionId: string,
): FixerLease[] {
  return leases.filter(
    (lease) => isOwnedBy(lease, sessionId) && lease.waitedAt !== undefined,
  );
}

function intersect(
  files: readonly string[],
  leased: readonly string[],
): string[] {
  const held = new Set(leased);
  return files
    .filter((file) => held.has(file))
    .toSorted((left, right) => left.localeCompare(right));
}

/**
 * The live lease held by ANOTHER gate whose file set this manifest walks into,
 * or `undefined` when there is none.
 *
 * The observer's own lease is skipped: a gate waiting for its own fixer is the
 * unchanged-digest guard's job, and it already says something more specific.
 *
 * One overlap rather than all of them, and the widest one: the message exists
 * to name a fixer to wait for, and naming several would be the enumeration the
 * terse-pointer design exists to avoid. Ties break on the manifest path so the
 * text is deterministic — it is asserted on, and an order that depended on the
 * file's write order would make those assertions flaky.
 */
export function findLeaseOverlap(
  leases: readonly FixerLease[],
  owner: string,
  files: readonly string[],
  now: number,
): LeaseOverlap | undefined {
  return leases
    .filter(
      (lease) =>
        lease.owner !== owner &&
        !isExpired(lease, now) &&
        (lease.deferrals < MAX_LEASE_DEFERRALS ||
          isFixerSeenWorking(lease, now)),
    )
    .map((lease) => ({
      owner: lease.owner,
      manifestPath: lease.manifestPath,
      fixerAgent: lease.fixerAgent,
      files: intersect(files, lease.files),
    }))
    .filter((overlap) => overlap.files.length > 0)
    .toSorted((left, right) => {
      const byCount = right.files.length - left.files.length;
      return byCount === 0
        ? left.manifestPath.localeCompare(right.manifestPath)
        : byCount;
    })[0];
}

/**
Drop leases past the TTL — see `LEASE_TTL_MS`.
*/
export function pruneLeases(
  leases: readonly FixerLease[],
  now: number,
): FixerLease[] {
  return leases.filter((lease) => !isExpired(lease, now));
}

/**
 * Record `lease` as its owner's ONE claim, replacing whatever that owner held
 * before. A rung that blocks twice in a row refreshes rather than accumulates,
 * so the file holds at most one entry per rung per manifest.
 */
export function withLease(
  leases: readonly FixerLease[],
  lease: FixerLease,
): FixerLease[] {
  return [...withoutLease(leases, lease.owner), lease];
}

/**
Release the named owner's claim — its fix loop ended.
*/
export function withoutLease(
  leases: readonly FixerLease[],
  owner: string,
): FixerLease[] {
  return leases.filter((lease) => lease.owner !== owner);
}

/**
 * Mark every lease `sessionId` owns as having a fixer seen working at `now`.
 *
 * Called from the scope-check hook, on a tool call the host attributes to a
 * fixer. That call cannot say which of the session's manifests the fixer was
 * given, so both rungs' leases are stamped: either way some fixer of this
 * session is alive, and that is what a waiting gate needs to know.
 */
export function withHeartbeat(
  leases: readonly FixerLease[],
  sessionId: string,
  now: number,
): FixerLease[] {
  return leases.map((lease) => {
    // A reported lease is restamped whatever the throttle says: the fixer is
    // working again, and waiting out the refresh would hide that (decision 22).
    // So is a lease waited on since its last sighting: the throttle would
    // hide the fresh sighting the next wait needs (decision 30).
    const isStale =
      lease.isReported === true ||
      lease.lastSeenAt === undefined ||
      now - lease.lastSeenAt >= FIXER_HEARTBEAT_REFRESH_MS ||
      (lease.waitedAt ?? -Infinity) >= lease.lastSeenAt;
    // The SAME object when nothing changes, so a caller can tell whether
    // there is anything to write.
    return isStale && isOwnedBy(lease, sessionId)
      ? { ...lease, lastSeenAt: now, isReported: false }
      : lease;
  });
}

/**
 * Mark every lease `sessionId` owns as reported (decision 22): one of the
 * session's fixers ran its `fixer-check` line, the call it makes just before
 * it reports. Which manifest's line it ran does not narrow it, for the reason
 * `withHeartbeat` gives.
 */
export function withReport(
  leases: readonly FixerLease[],
  sessionId: string,
): FixerLease[] {
  return leases.map((lease) =>
    isOwnedBy(lease, sessionId) ? { ...lease, isReported: true } : lease,
  );
}

/**
 * Add `files` to every lease `sessionId` owns (#287): a file the refactorer
 * created under the add-only grant is the loop's work as much as the
 * manifest's files are, and a lease that did not cover it would let another
 * fixer start on it. A lease that already covers them is returned as the same
 * object, so a caller can tell whether to write.
 */
export function withAddedFiles(
  leases: readonly FixerLease[],
  sessionId: string,
  files: readonly string[],
): FixerLease[] {
  return leases.map((lease) => {
    const missing = files.filter((file) => !lease.files.includes(file));
    return isOwnedBy(lease, sessionId) && missing.length > 0
      ? {
          ...lease,
          files: [...lease.files, ...new Set(missing)].toSorted((left, right) =>
            left.localeCompare(right),
          ),
        }
      : lease;
  });
}

/**
 * Is `lease` one of `sessionId`'s? Owners are `<rung>:<manifest id>`, and a
 * manifest id is the session id or `<session>-<rung>`.
 */
function isOwnedBy(lease: FixerLease, sessionId: string): boolean {
  const manifestId = leaseManifestId(lease);
  return manifestId === sessionId || manifestId.startsWith(`${sessionId}-`);
}

/**
The id of the manifest `lease` was granted for: its owner after the rung.
*/
export function leaseManifestId(lease: FixerLease): string {
  return lease.owner.slice(lease.owner.indexOf(':') + 1);
}

/**
 * Stamp the named owner's lease as waited on at `now` (decision 30). Only
 * `waitedAt` moves: the heartbeat and `deferrals` are left alone, so the wait
 * neither refreshes the lease nor charges the deferral cap.
 */
export function withWait(
  leases: readonly FixerLease[],
  owner: string,
  now: number,
): FixerLease[] {
  return leases.map((lease) =>
    lease.owner === owner ? { ...lease, waitedAt: now } : lease,
  );
}

/**
 * Clear the named owner's wait (decision 30): the Stop rung has told the agent
 * that fixer finished, which it says once.
 */
export function withoutWait(
  leases: readonly FixerLease[],
  owner: string,
): FixerLease[] {
  return leases.map((lease) => {
    if (lease.owner !== owner) {
      return lease;
    }
    const { waitedAt: _answered, ...rest } = lease;
    return rest;
  });
}

/**
 * Charge one round trip to the lease that was waited on, so the wait is bounded
 * by `MAX_LEASE_DEFERRALS` rather than by the holder ever firing again.
 */
export function withDeferral(
  leases: readonly FixerLease[],
  owner: string,
): FixerLease[] {
  return leases.map((lease) =>
    lease.owner === owner
      ? { ...lease, deferrals: lease.deferrals + 1 }
      : lease,
  );
}
