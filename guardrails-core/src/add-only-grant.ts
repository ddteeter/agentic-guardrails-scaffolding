/**
 * The add-only grant (#287): what the refactorer may do outside its manifest.
 *
 * A clone is removed by extracting the shared code, and the shared code needs
 * a home: a new module, and an import or export line in a file the manifest
 * does not name. So while a session's only open loop is structural, the
 * refactorer may create up to `MAX_CREATED_FILES` source or test files and
 * insert lines into existing ones -- and nothing else. Changing a line that is
 * already there is the main agent's call, because it affects callers the
 * manifest does not know.
 *
 * The grant is a capability, so every question it asks fails closed: a probe
 * that cannot answer (git, the filesystem, the record) denies, and anything
 * thrown on the way is a denial rather than a hook crash, which a host would
 * read as "allow". `scope-check` asks it in two steps: `judgeAddOnlyGrant`
 * decides without writing anything, so the suppression lock can still refuse
 * the call, and `recordAdditions` then writes the record and the leases.
 */

import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { isEveryLineKept, textAfterEdit } from './add-only.js';
import type { Exec } from './exec.js';
import { grantTargetProblem } from './grant-target.js';
import {
  type HookInput,
  parseApplyPatchEntrylessPaths,
  parseApplyPatchRemovingPaths,
} from './hook-io.js';
import { findGitRoot } from './repo-root.js';
import { repoRelative } from './repo-relative.js';
import { currentLoopRecord, isWithinRepo, type SessionScope } from './scope.js';
import { withAddedFiles } from './state.js';
import {
  loadLeases,
  type LoopAdditions,
  type LoopAdditionsRead,
  saveLeases,
  saveLoopAdditions,
  stateDirectory,
} from './state-store.js';

/**
How many files one loop may create outside its manifest.
*/
const MAX_CREATED_FILES = 3;

/**
 * The agent types the grant is for, matched EXACTLY (decision 24). The lock
 * reads any `<namespace>:guardrail-refactorer` as a fixer, which is right for
 * a lock; a grant gives a capability, so only the bare name and the plugin
 * namespace this repo ships are let in.
 */
const GRANTED_AGENT_TYPES: ReadonlySet<string> = new Set([
  'guardrail-refactorer',
  'guardrails-plugin:guardrail-refactorer',
]);

/**
The last sentence of every denial the grant gives.
*/
const HAND_BACK_SENTENCE =
  "Changing existing code outside the manifest is the main agent's call, " +
  'because it affects callers the manifest does not know: leave it, and ' +
  'report it as a hand-back.';

type RootGrant = SessionScope['grants'][number];

/**
A checkout whose loop the grant serves, with its record read.
*/
type CoveredGrant = RootGrant & { readonly record: LoopAdditionsRead };

/**
A path the hook call names, as named and resolved.
*/
interface EditTarget {
  readonly file: string;
  readonly absolute: string;
}

/**
What the grant reads from the hook call.
*/
export interface GrantRequest {
  readonly input: HookInput;
  /**
  The cwd's checkout, which the call's relative paths are resolved against.
  */
  readonly repoRoot: string;
  readonly exec: Exec;
  readonly sessionId: string;
}

/**
One allowed target, and what it adds to its loop's record.
*/
interface Addition {
  readonly root: string;
  /**
  The one open manifest the loop's record is kept beside.
  */
  readonly manifestId: string;
  readonly loop: LoopAdditions;
  readonly relative: string;
  /**
  The path as the call named it, for the refusal row.
  */
  readonly file: string;
  readonly change: 'none' | 'created' | 'added-to';
}

export type GrantVerdict =
  /**
  The grant does not cover this call: the scope-lock's own denial stands.
  */
  | { kind: 'not-applicable'; path: string }
  | { kind: 'denied'; path: string; reason: string }
  | { kind: 'allowed'; additions: readonly Addition[] };

type Judgement =
  | { problem: string; addition?: undefined }
  | { problem?: undefined; addition: Addition };

const NO_ADDITIONS: LoopAdditions = {
  created: [],
  addedTo: [],
  isClosed: false,
};

/**
 * Is the caller one the grant may serve? A reported identity must be the
 * refactorer's, exactly. Where the host reported none -- Codex and Copilot
 * before the session has shown one -- the caller is confined as a fixer, and
 * the manifest alone decides.
 */
function isGrantCaller(input: HookInput): boolean {
  return input.agentId === undefined || isGrantedType(input);
}

function isGrantedType(input: HookInput): boolean {
  return GRANTED_AGENT_TYPES.has(input.agentType ?? '');
}

/**
The grant of the innermost open checkout holding `target`.
*/
function holdingGrant(
  target: EditTarget,
  grants: readonly RootGrant[],
): RootGrant | undefined {
  return grants
    .filter((grant) => isWithinRepo(grant.root, target.absolute))
    .toSorted((left, right) => right.root.length - left.root.length)[0];
}

/**
 * The grant of the innermost open checkout holding `target`, when that
 * checkout's loop is the kind the grant serves: structural-only, with its one
 * record read.
 */
function grantFor(
  target: EditTarget,
  grants: readonly RootGrant[],
): CoveredGrant | undefined {
  const holding = holdingGrant(target, grants);
  if (holding?.record === undefined || !holding.isStructuralOnly) {
    return undefined;
  }
  return { ...holding, record: holding.record };
}

/**
 * May the grant cover every one of `targets`, the paths of the call the
 * manifest does not name? Decides without writing anything.
 */
export async function judgeAddOnlyGrant(
  request: GrantRequest,
  targets: readonly EditTarget[],
  grants: readonly RootGrant[],
): Promise<GrantVerdict> {
  const [first] = targets;
  if (first === undefined) {
    return { kind: 'allowed', additions: [] };
  }
  if (!isGrantCaller(request.input)) {
    return { kind: 'not-applicable', path: first.file };
  }
  const covered: { target: EditTarget; grant: CoveredGrant }[] = [];
  for (const target of targets) {
    const grant = grantFor(target, grants);
    if (grant === undefined) {
      return notCovered(request.input, target, grants);
    }
    covered.push({ target, grant });
  }
  const additions: Addition[] = [];
  for (const { target, grant } of covered) {
    const judged = await judgeSafely(request, target, grant, additions);
    if (judged.problem !== undefined) {
      return {
        kind: 'denied',
        path: target.file,
        reason: denial(target, judged.problem),
      };
    }
    additions.push(judged.addition);
  }
  return { kind: 'allowed', additions };
}

/**
 * Why the grant does not cover `target`. A refactorer the grant names whose
 * checkout holds a second open loop is told that loop withdrew it (decision
 * 34): otherwise it reads the plain scope-lock text and cannot tell a grant
 * it lost from one it never had.
 */
function notCovered(
  input: HookInput,
  target: EditTarget,
  grants: readonly RootGrant[],
): GrantVerdict {
  const holding = holdingGrant(target, grants);
  const isNamedRefactorer = input.agentId !== undefined && isGrantedType(input);
  if (!isNamedRefactorer || holding === undefined) {
    return { kind: 'not-applicable', path: target.file };
  }
  const { manifestIds } = holding;
  if (manifestIds.length < 2) {
    return { kind: 'not-applicable', path: target.file };
  }
  return {
    kind: 'denied',
    path: target.file,
    reason: denial(
      target,
      'another fix loop is open in this checkout, on manifests ' +
        manifestIds.join(', '),
    ),
  };
}

function denial(target: EditTarget, problem: string): string {
  return (
    `Fixer scope-lock: ${target.file} is outside the violations manifest, ` +
    `and the add-only grant does not cover this change: ${problem}. ` +
    HAND_BACK_SENTENCE
  );
}

async function judgeSafely(
  request: GrantRequest,
  target: EditTarget,
  grant: CoveredGrant,
  earlier: readonly Addition[],
): Promise<Judgement> {
  try {
    return await judgeTarget(request, target, grant, earlier);
  } catch {
    return { problem: 'it could not be checked' };
  }
}

async function judgeTarget(
  request: GrantRequest,
  target: EditTarget,
  grant: CoveredGrant,
  earlier: readonly Addition[],
): Promise<Judgement> {
  if (grant.record.kind === 'unreadable') {
    return { problem: "the loop's record of what it added cannot be read" };
  }
  const loop =
    grant.record.kind === 'record' ? grant.record.record : NO_ADDITIONS;
  // A record is read only beside exactly one open manifest (`scope.ts`).
  const [manifestId = ''] = grant.manifestIds;
  const { root } = grant;
  const relative = repoRelative(root, target.absolute);
  const isExisting =
    lstatSync(target.absolute, { throwIfNoEntry: false }) !== undefined;
  const directory = path.dirname(target.absolute);
  const problem =
    locationProblem(root, target.absolute) ??
    grantTargetProblem(
      {
        relativePath: relative,
        isExisting,
        siblingNames: namesIn(directory),
        parentNames: namesIn(path.dirname(directory)),
      },
      grant.extensions,
    ) ??
    (await ignoredProblem(request.exec, root, relative));
  if (problem !== undefined) {
    return { problem };
  }
  const base = { root, manifestId, loop, relative, file: target.file };
  if (loop.created.includes(relative)) {
    return { addition: { ...base, change: 'none' } };
  }
  return changeJudgement(request, target, base, isExisting, earlier);
}

function changeJudgement(
  request: GrantRequest,
  target: EditTarget,
  base: Omit<Addition, 'change'>,
  isExisting: boolean,
  earlier: readonly Addition[],
): Judgement {
  if (entrylessPaths(request).has(target.absolute)) {
    return { problem: 'this call deletes it, or moves a file onto it' };
  }
  if (!isExisting) {
    const pending = earlier.filter(
      (addition) =>
        addition.root === base.root && addition.change === 'created',
    ).length;
    return base.loop.created.length + pending >= MAX_CREATED_FILES
      ? {
          problem: `this loop has already created ${MAX_CREATED_FILES} files`,
        }
      : { addition: { ...base, change: 'created' } };
  }
  return isOnlyInsertion(request, target.absolute)
    ? { addition: { ...base, change: 'added-to' } }
    : {
        problem:
          'it changes or removes a line already there, and only inserted ' +
          'lines are allowed',
      };
}

/**
 * Is `absolute` inside `root` as git and the filesystem see it? Its own
 * checkout must be `root`; the nearest part of it that exists must not reach
 * there through a link; and an existing target must be a regular file.
 */
function locationProblem(root: string, absolute: string): string | undefined {
  if (findGitRoot(absolute) !== root) {
    return 'it is not in the checkout of the loop';
  }
  let existing = absolute;
  let stats = lstatSync(existing, { throwIfNoEntry: false });
  while (stats === undefined) {
    existing = path.dirname(existing);
    stats = lstatSync(existing, { throwIfNoEntry: false });
  }
  if (existing === absolute && !stats.isFile()) {
    return 'it is a link, or not a regular file';
  }
  const real = path.relative(realpathSync(root), realpathSync(existing));
  return real === path.relative(root, existing)
    ? undefined
    : 'its path goes through a link';
}

/**
The names in `directory`; none when it does not exist yet.
*/
function namesIn(directory: string): string[] {
  return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true
    ? readdirSync(directory)
    : [];
}

/**
 * Is the path git-ignored? Only an exit of exactly 1, from a process that
 * started and was not killed, means "not ignored"; a killed process reports
 * code 0, and git's own failure is 128.
 */
async function ignoredProblem(
  exec: Exec,
  root: string,
  relative: string,
): Promise<string | undefined> {
  const result = await exec('git', ['check-ignore', '-q', '--', relative], {
    cwd: root,
  });
  const isNotIgnored =
    result.code === 1 &&
    result.signal === undefined &&
    result.spawnFailed === undefined;
  return isNotIgnored ? undefined : 'it is git-ignored, or git could not say';
}

/**
The paths a Codex patch deletes or moves a file onto, resolved.
*/
function entrylessPaths(request: GrantRequest): ReadonlySet<string> {
  const { input, repoRoot } = request;
  if (input.toolName !== 'apply_patch') {
    return new Set<string>();
  }
  return new Set(
    parseApplyPatchEntrylessPaths(input.command ?? '').map((file) =>
      path.resolve(repoRoot, file),
    ),
  );
}

/**
 * Does the call's change to the existing file `absolute` keep every line it
 * has? Judged on the whole file after the edit: a Write's content, a
 * replacement rebuilt over the disk text, and for a Codex patch, whose
 * context lines are dropped, no removed line and no move away at all. A path
 * with no edit entry is not a change this can see.
 */
function isOnlyInsertion(request: GrantRequest, absolute: string): boolean {
  const { input, repoRoot } = request;
  const edits = (input.edits ?? []).filter(
    (edit) => path.resolve(repoRoot, edit.file) === absolute,
  );
  if (edits.length === 0 || isPatchRemoving(request, absolute)) {
    return false;
  }
  const original = readFileSync(absolute, 'utf8');
  const isPatch = input.toolName === 'apply_patch';
  let text: string | undefined = original;
  for (const edit of edits) {
    if (edit.isWholeFile) {
      text = edit.after;
    } else if (!isPatch && text !== undefined) {
      text = textAfterEdit(text, edit);
    }
  }
  return text !== undefined && isEveryLineKept(original, text);
}

/**
 * Does a Codex patch take a line off `absolute`: a `-` line, or a `Move to`
 * that moves the whole file elsewhere?
 */
function isPatchRemoving(request: GrantRequest, absolute: string): boolean {
  const { input, repoRoot } = request;
  return (
    input.toolName === 'apply_patch' &&
    parseApplyPatchRemovingPaths(input.command ?? '').some(
      (file) => path.resolve(repoRoot, file) === absolute,
    )
  );
}

/**
 * Write what an allowed call adds: each loop's record, and the created files
 * into every lease the session owns there. Returns the denial when it cannot
 * -- a write that fails, or a record that reads back over the limit because
 * another hook run raced this one -- with a file of that loop to name.
 */
export function recordAdditions(
  request: GrantRequest,
  additions: readonly Addition[],
): { path: string; reason: string } | undefined {
  const loops = new Map(additions.map((addition) => [addition.root, addition]));
  for (const [root, named] of loops) {
    const reason = recordLoopOrSay(
      request.sessionId,
      named,
      additions.filter((addition) => addition.root === root),
    );
    if (reason !== undefined) {
      return { path: named.file, reason };
    }
  }
  return undefined;
}

function recordLoopOrSay(
  sessionId: string,
  loop: { root: string; manifestId: string },
  additions: readonly Addition[],
): string | undefined {
  try {
    return recordLoop(sessionId, loop, additions);
  } catch {
    return COULD_NOT_RECORD;
  }
}

const COULD_NOT_RECORD =
  'Fixer scope-lock: the add-only grant could not record this change. ' +
  HAND_BACK_SENTENCE;

/**
 * Merge one loop's additions into its record, read again rather than taken
 * from what the judge saw: another hook run may have added files since, and
 * two runs that each saw room for one more would otherwise both get it. Best
 * effort, as `leases.json` is (see the plan's "Risks").
 */
function recordLoop(
  sessionId: string,
  loop: { root: string; manifestId: string },
  additions: readonly Addition[],
): string | undefined {
  const directory = stateDirectory(loop.root);
  const current = currentLoopRecord(directory, loop.manifestId);
  if (current.kind === 'unreadable') {
    return COULD_NOT_RECORD;
  }
  const record = current.kind === 'record' ? current.record : NO_ADDITIONS;
  const created = newPaths(additions, 'created', record.created);
  const addedTo = newPaths(additions, 'added-to', record.addedTo);
  if (created.length + addedTo.length === 0) {
    return undefined;
  }
  if (record.created.length + created.length > MAX_CREATED_FILES) {
    return (
      `Fixer scope-lock: this loop has already created ` +
      `${MAX_CREATED_FILES} files. ${HAND_BACK_SENTENCE}`
    );
  }
  saveLoopAdditions(directory, loop.manifestId, {
    created: [...record.created, ...created],
    addedTo: [...record.addedTo, ...addedTo],
    isClosed: false,
  });
  const leases = loadLeases(directory);
  const next = withAddedFiles(leases, sessionId, created);
  if (next.some((lease, index) => lease !== leases[index])) {
    saveLeases(directory, next);
  }
  return undefined;
}

/**
The paths of `change` additions that `recorded` does not hold yet.
*/
function newPaths(
  additions: readonly Addition[],
  change: Addition['change'],
  recorded: readonly string[],
): string[] {
  return additions
    .filter(
      (addition) =>
        addition.change === change && !recorded.includes(addition.relative),
    )
    .map((addition) => addition.relative);
}
