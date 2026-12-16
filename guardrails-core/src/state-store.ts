/**
 * Persistence layer for session tally, recurrence counter, and the violations
 * manifest. All state lives under the repo's `.guardrails/state/` so
 * recurrence data is per-repo and (for teams) committable.
 *
 * Every read is defensive: missing or corrupt files degrade to an empty
 * default rather than throwing, so a mangled state file never bricks a turn.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import type {
  BaseReferenceCache,
  BaseReferenceEntry,
} from './base-reference.js';
import { type DecisionRecord, isDecisionRecord } from './decision-log.js';
import { type RefusalRecord, isRefusalRecord } from './refusal-log.js';
import type { StructuralLoop } from './structural-routing.js';
import {
  createSession,
  type FixerLease,
  isFixerLease,
  type RecurrenceCounts,
  type SessionState,
} from './state.js';
import { isViolation, type Violation } from './violation.js';

export function stateDirectory(repoRoot: string): string {
  return path.join(repoRoot, '.guardrails', 'state');
}

export function sessionFile(directory: string, sessionId: string): string {
  return path.join(directory, `${sessionId}.json`);
}

export function manifestFile(directory: string, sessionId: string): string {
  return path.join(directory, `${sessionId}.last.json`);
}

/**
 * The checkout whose state directory holds the manifest at the ABSOLUTE path
 * `manifestPath`, or `undefined` when the path is relative or is not a
 * manifest in a state directory (#364). The inverse of
 * `manifestFile(stateDirectory(root), id)`, so it names exactly one checkout.
 */
export function checkoutOfManifest(manifestPath: string): string | undefined {
  const directory = path.dirname(manifestPath);
  const checkout = path.dirname(path.dirname(directory));
  const isManifest =
    path.isAbsolute(manifestPath) &&
    manifestPath.endsWith('.last.json') &&
    stateDirectory(checkout) === directory;
  return isManifest ? checkout : undefined;
}

/**
 * The manifest's path as a pointer prints it: relative to the checkout whose
 * state directory holds it. The scope-check hook builds the one shell line a
 * fixer may run from this same function (#287), so the line a pointer hands
 * out and the line the hook allows cannot drift apart.
 */
export function manifestPointerPath(repoRoot: string, id: string): string {
  return path.relative(repoRoot, manifestFile(stateDirectory(repoRoot), id));
}

/**
 * The manifest's path as a pointer prints it, wherever that pointer is read
 * (#349). Relative to its checkout when read from that checkout; absolute when
 * read from another one -- a session root committing in a nested worktree --
 * where the relative form names the session root's own manifest of the same
 * id, which can be a stale one from an earlier loop.
 */
export function printedManifestPath(
  repoRoot: string,
  id: string,
  { isAbsolute }: { isAbsolute: boolean },
): string {
  return isAbsolute
    ? manifestFile(stateDirectory(repoRoot), id)
    : manifestPointerPath(repoRoot, id);
}

const AGENT_IDENTITY_SUFFIX = '.identity.json';

/**
 * The clone record a gate keeps beside a manifest (`<manifestId>.clones.json`,
 * see `clone-check.ts`). Not a session, so a sweep removes a stale one
 * without reporting it as a swept session.
 */
export const CLONE_RECORD_SUFFIX = '.clones.json';

/**
 * Whether this session's host has been seen reporting agent identity on a tool
 * call -- see `isFixerCaller` in `cli-core.ts`, which is the only reader.
 *
 * Codex's main thread sends no agent fields, and neither did any Codex call
 * before it learned to report subagent identity. The payloads are otherwise
 * identical, so the only proof that a session's Codex is new enough to read a
 * missing `agent_id` as "main thread" is having seen one present.
 */
function agentIdentityFile(directory: string, sessionId: string): string {
  return path.join(directory, `${sessionId}${AGENT_IDENTITY_SUFFIX}`);
}

export function markAgentIdentityReported(
  directory: string,
  sessionId: string,
): void {
  writeJson(agentIdentityFile(directory, sessionId), { reported: true });
}

export function isAgentIdentityReported(
  directory: string,
  sessionId: string,
): boolean {
  return existsSync(agentIdentityFile(directory, sessionId));
}

/**
 * The structural loop a gate keeps beside a manifest
 * (`<manifestId>.structural.json`, see `structural-routing.ts`). Not a
 * session, so a sweep removes a stale one without reporting it.
 */
const STRUCTURAL_LOOP_SUFFIX = '.structural.json';

function structuralLoopFile(directory: string, id: string): string {
  return path.join(directory, `${id}${STRUCTURAL_LOOP_SUFFIX}`);
}

/**
The loop kept beside manifest `id`; missing or malformed reads as absent.
*/
export function loadStructuralLoop(
  directory: string,
  id: string,
): StructuralLoop | undefined {
  const raw = readJson(structuralLoopFile(directory, id));
  return isRecord(raw) &&
    typeof raw.digest === 'string' &&
    typeof raw.isHandedBack === 'boolean'
    ? { digest: raw.digest, isHandedBack: raw.isHandedBack }
    : undefined;
}

/**
Write the loop; `undefined` deletes the file, since the loop is over.
*/
export function saveStructuralLoop(
  directory: string,
  id: string,
  loop: StructuralLoop | undefined,
): void {
  const file = structuralLoopFile(directory, id);
  if (loop === undefined) {
    rmSync(file, { force: true });
    return;
  }
  writeJson(file, loop);
}

/**
 * What the refactorer added outside its manifest in one loop, under the
 * add-only grant (#287): the files it created and the existing files it
 * inserted lines into, repo-relative with `/`. A closed record is kept for
 * the report after its loop ends, and grants nothing.
 */
export interface LoopAdditions {
  created: string[];
  addedTo: string[];
  isClosed: boolean;
}

/**
 * The record kept beside a manifest (`<manifestId>.added.json`). Not a
 * session, so a sweep removes a stale one without reporting it.
 */
const LOOP_ADDITIONS_SUFFIX = '.added.json';

function loopAdditionsFile(directory: string, id: string): string {
  return path.join(directory, `${id}${LOOP_ADDITIONS_SUFFIX}`);
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

/**
 * What reading a loop's record found: the record, none at all, or a file
 * that may exist and cannot be trusted.
 */
export type LoopAdditionsRead =
  | { kind: 'record'; record: LoopAdditions }
  | { kind: 'absent' }
  | { kind: 'unreadable' };

function isNoEntry(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

/**
 * The record kept beside manifest `id`.
 *
 * Unlike every other reader here, a malformed file is NOT read as empty: the
 * record counts what the grant has already spent, so an empty read would
 * refund it. Only a missing file (or state directory) is `absent`; a file
 * that cannot be read, parsed or validated, or a state path that is not a
 * directory, is `unreadable`, and the grant denies.
 */
export function loadLoopAdditions(
  directory: string,
  id: string,
): LoopAdditionsRead {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(loopAdditionsFile(directory, id), 'utf8'));
  } catch (error) {
    return { kind: isNoEntry(error) ? 'absent' : 'unreadable' };
  }
  return isRecord(raw) &&
    isStringList(raw.created) &&
    isStringList(raw.addedTo) &&
    typeof raw.isClosed === 'boolean'
    ? {
        kind: 'record',
        record: {
          created: raw.created,
          addedTo: raw.addedTo,
          isClosed: raw.isClosed,
        },
      }
    : { kind: 'unreadable' };
}

export function saveLoopAdditions(
  directory: string,
  id: string,
  record: LoopAdditions,
): void {
  writeJson(loopAdditionsFile(directory, id), record);
}

/**
 * Every loop record in `directory`, by manifest id, for `guardrails report`;
 * none when the directory cannot be listed.
 */
export function listLoopAdditions(
  directory: string,
): { id: string; read: LoopAdditionsRead }[] {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(LOOP_ADDITIONS_SUFFIX))
    .map((name) => name.slice(0, -LOOP_ADDITIONS_SUFFIX.length))
    .toSorted((left, right) => left.localeCompare(right))
    .map((id) => ({ id, read: loadLoopAdditions(directory, id) }));
}

/**
 * The linked worktrees a Claude Code main thread edited this session (#334),
 * kept at the session root as `<sessionId>.worktrees.json`: a sorted array of
 * absolute worktree roots. The Stop gate checks each of them beside the
 * session root. Not a session, so a sweep removes a stale one without
 * reporting it.
 */
const EDITED_WORKTREES_SUFFIX = '.worktrees.json';

function editedWorktreesFile(directory: string, sessionId: string): string {
  return path.join(directory, `${sessionId}${EDITED_WORKTREES_SUFFIX}`);
}

/**
The worktrees session `sessionId` edited; missing or malformed reads as none.
*/
export function loadEditedWorktrees(
  directory: string,
  sessionId: string,
): string[] {
  const raw = readJson(editedWorktreesFile(directory, sessionId));
  return Array.isArray(raw)
    ? raw.filter((entry) => typeof entry === 'string')
    : [];
}

/**
Write the record, sorted; an empty list removes the file.
*/
export function saveEditedWorktrees(
  directory: string,
  sessionId: string,
  worktrees: readonly string[],
): void {
  const file = editedWorktreesFile(directory, sessionId);
  if (worktrees.length === 0) {
    rmSync(file, { force: true });
    return;
  }
  writeJson(
    file,
    worktrees.toSorted((left, right) => left.localeCompare(right)),
  );
}

const CLEAN_TREE_FILE = 'clean-tree.json';

/**
 * The fingerprint of the last tree a Stop gate verified clean (see
 * `tree-fingerprint.ts`). Repo-level rather than per-session: verify is a
 * function of the tree, not of who is asking.
 */
function cleanTreeFile(directory: string): string {
  return path.join(directory, CLEAN_TREE_FILE);
}

export function loadCleanTree(directory: string): string | undefined {
  const raw = readJson(cleanTreeFile(directory));
  return isRecord(raw) && typeof raw.fingerprint === 'string'
    ? raw.fingerprint
    : undefined;
}

export function saveCleanTree(directory: string, fingerprint: string): void {
  writeJson(cleanTreeFile(directory), { fingerprint });
}

/**
 * The last tree the PUSH rung passed, and the base ref it was checked against.
 *
 * The push gate is the slowest thing an agent runs -- it carries the branch-wide
 * analyzers, mutation testing included -- and a push retried after a rejected
 * ref, a dropped connection or a lock timeout re-checked a tree that had
 * already passed. The base is stored beside the fingerprint, not only inside
 * it: the fingerprint carries the merge-base SHA, which two base refs can share.
 */
export interface PushPass {
  fingerprint: string;
  base: string;
}

const PUSH_PASS_FILE = 'push-pass.json';

function pushPassFile(directory: string): string {
  return path.join(directory, PUSH_PASS_FILE);
}

export function loadPushPass(directory: string): PushPass | undefined {
  const raw = readJson(pushPassFile(directory));
  return isRecord(raw) &&
    typeof raw.fingerprint === 'string' &&
    typeof raw.base === 'string'
    ? { fingerprint: raw.fingerprint, base: raw.base }
    : undefined;
}

export function savePushPass(directory: string, pass: PushPass): void {
  writeJson(pushPassFile(directory), pass);
}

/**
 * The last tree `ship.preflight` passed on (#243), so the pre-push hook and a
 * retried ship skip commands that already passed on it. Keyed by the working
 * tree and the package version, with no base unlike `PushPass` (#263), plus a
 * hash of the command list and the Node version that ran it: a changed list,
 * or a new Node, has not been checked.
 */
export interface PreflightPass {
  fingerprint: string;
  commands: string;
  node: string;
}

const PREFLIGHT_PASS_FILE = 'preflight-pass.json';

function preflightPassFile(directory: string): string {
  return path.join(directory, PREFLIGHT_PASS_FILE);
}

export function loadPreflightPass(
  directory: string,
): PreflightPass | undefined {
  const raw = readJson(preflightPassFile(directory));
  return isRecord(raw) &&
    typeof raw.fingerprint === 'string' &&
    typeof raw.commands === 'string' &&
    typeof raw.node === 'string'
    ? {
        fingerprint: raw.fingerprint,
        commands: raw.commands,
        node: raw.node,
      }
    : undefined;
}

export function savePreflightPass(
  directory: string,
  pass: PreflightPass,
): void {
  writeJson(preflightPassFile(directory), pass);
}

const SHIP_STATUS_FILE = 'ship-status.json';

/**
 * Where `guardrails ship` writes its outcome by default. Shared rather than
 * per-session: a ship is of the branch, and the agent that reads it is often
 * not the one that started it.
 */
export function shipStatusFile(directory: string): string {
  return path.join(directory, SHIP_STATUS_FILE);
}

export function recurrenceFile(directory: string): string {
  return path.join(directory, 'recurrence.json');
}

/** Is this path a directory that exists?
 *
 *  `throwIfNoEntry: false` rather than a try/catch: a missing path answers
 *  `undefined` instead of throwing, so the "not there" and "not a directory"
 *  cases fall out of one expression. A catch here would carry an unkillable
 *  mutant — emptying it reaches the implicit `undefined` return, which is
 *  falsy exactly like the `false` it would have returned — and this is a
 *  guard, so it should not need a suppression to prove it works. */
function isDirectory(candidate: string): boolean {
  return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
}

function baseReferenceFile(directory: string): string {
  return path.join(directory, 'base-refs.json');
}

/**
One remembered base entry, validated on the way out of the file.
*/
function isBaseReferenceEntry(value: unknown): value is BaseReferenceEntry {
  return (
    isRecord(value) &&
    (value.base === null || typeof value.base === 'string') &&
    typeof value.at === 'number'
  );
}

/**
 * The per-branch base-ref memo (#104), for `repoRoot`.
 *
 * Entries are validated one at a time, for the same reason the lease store
 * does it: one tampered entry must not discard every remembered base and send
 * every branch back to the host on its next turn. A missing or corrupt file
 * reads as no memory at all, which costs one host call and nothing else.
 *
 * **The write is skipped when `repoRoot` is not a directory.** Not merely when
 * it does not exist: a `repoRoot` that resolves to a regular FILE passes an
 * existence check, and `writeJson`'s `mkdirSync(..., { recursive: true })`
 * then throws `ENOTDIR` on an ancestor segment. Nothing between here and
 * `resolveEffectiveBase`'s caller catches that, so the stop and pretooluse
 * rungs — whose whole contract is to answer a hook quietly — would abort with
 * a generic error on every turn. A memo must not be able to do that. Unlike the
 * violations manifest or the lease file — where the state IS the product and
 * creating its directory is the job — this is an optimisation, and "could not
 * write" is a complete answer. The guard is not hypothetical: `repoRoot`
 * comes from `git rev-parse --show-toplevel`, and a caller whose git does not
 * answer with a real path (a test fake, a wrapper, a corrupted checkout) would
 * otherwise have `mkdirSync(..., { recursive: true })` fabricate the whole
 * tree from whatever string it got. That happened here, in this repo's own
 * suite, and left directories named after an eslint JSON report in the working
 * tree.
 */
export function baseReferenceCache(repoRoot: string): BaseReferenceCache {
  const directory = stateDirectory(repoRoot);
  return {
    read: () => {
      const raw = readJson(baseReferenceFile(directory));
      if (!isRecord(raw)) {
        return {};
      }
      const entries: Record<string, BaseReferenceEntry> = {};
      for (const [branch, entry] of Object.entries(raw)) {
        if (isBaseReferenceEntry(entry)) {
          entries[branch] = entry;
        }
      }
      return entries;
    },
    write: (branch, entry) => {
      if (!isDirectory(repoRoot)) {
        return;
      }
      const raw = readJson(baseReferenceFile(directory));
      const existing = isRecord(raw) ? raw : {};
      writeJson(baseReferenceFile(directory), { ...existing, [branch]: entry });
    },
  };
}

/**
 * The live file-level claims, shared by every rung and every session (#76).
 *
 * One file rather than one per manifest, because the question it answers is
 * cross-cutting: "is any fixer anywhere already holding these files?". A
 * per-manifest file would have to be enumerated and parsed on every gate
 * firing to answer it, and would leave one claim readable while another is
 * half-written.
 *
 * Best-effort under concurrency, deliberately. Two gates blocking in the same
 * millisecond can lose one claim to the other's read-modify-write; the cost of
 * that is one missed wait, which is the behaviour before this existed. Taking a
 * real lock here would mean a lock that can wedge the loop, which is strictly
 * worse than the race it would prevent.
 */
export function leasesFile(directory: string): string {
  return path.join(directory, 'leases.json');
}

/**
 * Every well-formed live claim.
 *
 * Entries are validated one by one rather than the file as a whole: this file
 * is written by several short-lived processes, and losing every live claim to
 * one half-written entry would silently turn the guard off at exactly the
 * moment several gates are firing.
 */
export function loadLeases(directory: string): FixerLease[] {
  const raw = readJson(leasesFile(directory));
  return Array.isArray(raw) ? raw.filter((entry) => isFixerLease(entry)) : [];
}

export function saveLeases(
  directory: string,
  leases: readonly FixerLease[],
): void {
  writeJson(leasesFile(directory), leases);
}

function readJson(file: string): unknown {
  // prettier-ignore
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  // Emptying this catch reaches the function's implicit undefined return, the
  // same value returned explicitly here.
  // Stryker disable next-line BlockStatement
  catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
Keep only the entries whose value is a number — drops tampered/corrupt ones.
*/
function numberRecord(raw: Record<string, unknown>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number') {
      result[key] = value;
    }
  }
  return result;
}

export function loadSession(
  directory: string,
  sessionId: string,
): SessionState {
  const raw = readJson(sessionFile(directory, sessionId));
  if (!isRecord(raw)) {
    return createSession();
  }
  const {
    attempts,
    escalated,
    forgivenAttempts,
    unchargedBlocks,
    ruleCounts,
    corrected,
    lastViolationDigest,
    lastViolationKeys,
  } = raw;
  if (
    typeof attempts !== 'number' ||
    !isRecord(ruleCounts) ||
    !Array.isArray(corrected)
  ) {
    return createSession();
  }
  // Validate values, not just shape: a tampered/corrupt file with a string
  // count would make `"oops" + 1 = "oops1"` and silently break tallying.
  return {
    attempts,
    // Backward-compatible with state written before terminal escalation was
    // tracked: an absent flag means no escalation is armed.
    escalated: typeof escalated === 'boolean' ? escalated : false,
    ruleCounts: numberRecord(ruleCounts),
    corrected: corrected.filter((entry) => typeof entry === 'string'),
    // Spread rather than an unconditional key so an absent digest stays ABSENT
    // rather than becoming an explicit `undefined` — `loadSession`'s result is
    // compared with `toEqual` against a session that never had the field, and
    // more importantly the gate's `=== digest` check must not treat "no
    // previous block" as a value.
    //
    // Validated as a string for the same reason `ruleCounts` validates its
    // numbers: this file is on disk and a wrong type here would reach the
    // gate's comparison. This field is why the unchanged-retry check works at
    // all — every Stop-hook fire is a fresh CLI process, so this file is the
    // only channel between one block and the next retry. It was omitted from
    // this whitelist when the field was added, which made the check dead code
    // in production while every in-memory unit test passed (found in review of
    // #47).
    ...(typeof lastViolationDigest === 'string' && { lastViolationDigest }),
    // Conditionally spread for the same reason as the digest: an absent list
    // means "no previous block to compare against", which `violationDelta`
    // must be able to tell apart from an empty one. Entries are filtered to
    // strings the way `corrected` is -- a tampered non-string reaching the
    // delta would read as an identity that never existed, i.e. a resolution
    // the fixer never made.
    ...(Array.isArray(lastViolationKeys) && {
      lastViolationKeys: lastViolationKeys.filter(
        (entry) => typeof entry === 'string',
      ),
    }),
    // Defaulted, not conditionally spread: unlike the two fields above, zero
    // and absent mean the same thing here -- no attempt in this loop has been
    // forgiven yet -- so state written before the ceiling existed reads
    // correctly as a full allowance.
    forgivenAttempts:
      typeof forgivenAttempts === 'number' ? forgivenAttempts : 0,
    // Defaulted for the same reason (#348): no block in this loop has gone
    // uncharged yet.
    unchargedBlocks: typeof unchargedBlocks === 'number' ? unchargedBlocks : 0,
  };
}

export function saveSession(
  directory: string,
  sessionId: string,
  state: SessionState,
): void {
  writeJson(sessionFile(directory, sessionId), state);
}

export function deleteSession(directory: string, sessionId: string): void {
  rmSync(sessionFile(directory, sessionId), { force: true });
  rmSync(manifestFile(directory, sessionId), { force: true });
  rmSync(agentIdentityFile(directory, sessionId), { force: true });
  rmSync(editedWorktreesFile(directory, sessionId), { force: true });
}

export function loadRecurrence(directory: string): RecurrenceCounts {
  const raw = readJson(recurrenceFile(directory));
  return isRecord(raw) ? numberRecord(raw) : {};
}

export function saveRecurrence(
  directory: string,
  counts: RecurrenceCounts,
): void {
  writeJson(recurrenceFile(directory), counts);
}

export function writeViolations(
  directory: string,
  sessionId: string,
  violations: readonly Violation[],
): void {
  writeJson(manifestFile(directory, sessionId), violations);
}

export function readViolations(
  directory: string,
  sessionId: string,
): Violation[] {
  const raw = readJson(manifestFile(directory, sessionId));
  return Array.isArray(raw) ? raw.filter((entry) => isViolation(entry)) : [];
}

/**
 * The durable decision log (#83).
 *
 * `.jsonl`, not `.json`, for two reasons that both matter here: appending one
 * line is atomic enough for a file several processes write to and nobody reads
 * concurrently, and the extension keeps it out of `sweepStale`, which collects
 * every `*.json` in this directory that is not the recurrence counter. The log
 * exists precisely to outlive the sessions it describes, so being swept would
 * defeat it.
 *
 * Gitignored with the rest of `state/*`: it is one repo's own measurements, not
 * a shared artifact, and it grows by roughly one short line per gate firing.
 */
export function decisionsFile(directory: string): string {
  return path.join(directory, 'decisions.jsonl');
}

/**
Append one row to a `.jsonl` log in `directory`, creating the directory.
*/
function appendJsonLine(directory: string, file: string, row: unknown): void {
  mkdirSync(directory, { recursive: true });
  appendFileSync(file, `${JSON.stringify(row)}\n`);
}

export function appendDecision(directory: string, entry: DecisionRecord): void {
  appendJsonLine(directory, decisionsFile(directory), entry);
}

/**
 * Every well-formed row of a `.jsonl` log, oldest first.
 *
 * Defensive line by line rather than for the file as a whole: one row is
 * written by a process that may be killed mid-write, and losing the entire
 * history to a single truncated line would make the log less trustworthy than
 * no log at all.
 *
 * There is deliberately no separate "skip blank lines" guard: `JSON.parse` on
 * an empty or whitespace-only line always throws, which the catch below
 * already handles by leaving `parsed` undefined -- the guard below rejects
 * that the same way it rejects any other malformed line, so a dedicated
 * early-continue would be a second path to the one answer, untestable by
 * construction (the pattern `verify/npm-peers-adapter.ts` also uses).
 */
function readJsonLines<Row>(
  file: string,
  isRow: (value: unknown) => value is Row,
): Row[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows: Row[] = [];
  for (const line of text.split('\n')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Deliberately empty: leaving `parsed` undefined lets the guard below
      // reject it, so a blank line and malformed JSON share ONE exit.
    }
    if (isRow(parsed)) {
      rows.push(parsed);
    }
  }
  return rows;
}

export function readDecisions(directory: string): DecisionRecord[] {
  return readJsonLines(decisionsFile(directory), isDecisionRecord);
}

/**
 * The scope-check hook's refusal log (#287): one row per denied fixer call.
 * `.jsonl` for the decision log's reasons -- appends are atomic enough, and
 * the extension keeps it out of `sweepStale`, since the log exists to outlive
 * the sessions it describes.
 */
export function refusalsFile(directory: string): string {
  return path.join(directory, 'refusals.jsonl');
}

export function appendRefusal(directory: string, row: RefusalRecord): void {
  appendJsonLine(directory, refusalsFile(directory), row);
}

export function readRefusals(directory: string): RefusalRecord[] {
  return readJsonLines(refusalsFile(directory), isRefusalRecord);
}

/**
 * The `.json` files in the state directory that belong to NO session, and so
 * must survive a sweep that collects stale sessions.
 *
 * `recurrence.json` is the cross-session memory; `leases.json` is the live
 * cross-rung file claims, which expire on their own TTL (`LEASE_TTL_MS`) and
 * are rewritten on every gate firing. Sweeping either would also push its
 * filename into the swept-SESSION list this function returns, which the caller
 * reports as sessions it cleaned up.
 */
const SHARED_STATE_FILES: ReadonlySet<string> = new Set([
  'recurrence.json',
  'leases.json',
  CLEAN_TREE_FILE,
  PUSH_PASS_FILE,
  PREFLIGHT_PASS_FILE,
  SHIP_STATUS_FILE,
]);

/**
 * The per-manifest files a sweep removes without reporting them as swept
 * sessions: the manifest itself and what is kept beside it.
 */
const NOT_A_SESSION: readonly string[] = [
  '.last.json',
  AGENT_IDENTITY_SUFFIX,
  CLONE_RECORD_SUFFIX,
  STRUCTURAL_LOOP_SUFFIX,
  LOOP_ADDITIONS_SUFFIX,
  EDITED_WORKTREES_SUFFIX,
];

/**
 * Delete session tallies + manifests whose backing file is older than
 * `maxAgeMs` relative to `now`. Returns the deleted tally filenames.
 * Called at SessionStart to keep the state dir from accumulating stale runs.
 */
export function sweepStale(
  directory: string,
  maxAgeMs: number,
  now: number,
  removeFile: (file: string, options: { force: true }) => void = (
    file,
    options,
  ) => {
    rmSync(file, options);
  },
): string[] {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return [];
  }
  const deleted: string[] = [];
  for (const name of entries) {
    if (SHARED_STATE_FILES.has(name) || !name.endsWith('.json')) {
      continue;
    }
    const file = path.join(directory, name);
    let mtimeMs: number;
    // prettier-ignore
    try {
      mtimeMs = statSync(file).mtimeMs;
    }
    // Emptying this catch leaves mtimeMs undefined; the age comparison is then
    // false and skips the entry, exactly as this explicit continue does.
    // Stryker disable next-line BlockStatement
    catch {
      continue;
    }
    if (now - mtimeMs > maxAgeMs) {
      // Another session can sweep the same entry after our stat. `force`
      // makes that ordinary race an idempotent delete rather than an ENOENT
      // that bricks SessionStart.
      removeFile(file, { force: true });
      if (NOT_A_SESSION.every((suffix) => !name.endsWith(suffix))) {
        deleted.push(name);
      }
    }
  }
  return deleted;
}
