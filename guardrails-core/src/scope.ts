/**
 * Fixer scope-lock (§2.3). The fixer must touch only the files named in the
 * violations manifest. This turns "touch only listed files" into a hard
 * PreToolUse gate rather than a prompt request: the fixer's Edit/Write hook
 * calls `guardrails scope-check`, which denies any write to a path absent from
 * the manifest.
 *
 * Scope resolves to the hook payload's exact session manifest while its
 * `.pre-fix.json` loop marker exists. If a runtime omits the session id, one
 * active manifest is unambiguous; several active manifests fail closed with an
 * empty scope instead of unioning concurrent permissions. Stale manifests do
 * not confine later main-agent turns. `DENIED_FILE_NAMES` are removed in every
 * case.
 *
 * The result reports `active` separately from `files` because the two empty
 * cases mean opposite things: NO manifest means no fixer is running and the
 * lock must stand aside, while an active manifest that yields no editable files
 * means the fixer has nothing it may legitimately touch — which must deny every
 * write, not disengage the lock.
 */

import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { fixerCheckLine } from './fixer-check-line.js';
import { readJsonFile } from './json-file.js';
import { isStructural } from './loose-rules.js';
import { LEASE_TTL_MS } from './state.js';
import {
  loadLoopAdditions,
  type LoopAdditionsRead,
  manifestFile,
  manifestPointerPath,
  stateDirectory,
} from './state-store.js';
import type { Rung } from './verify/analyzer-policy.js';
import { isViolation, type Violation } from './violation.js';

/**
 * Files the fixer may never edit, whatever a manifest names — matched on the
 * basename, so a workspace member's `packages/a/package.json` is denied exactly
 * like the root one.
 *
 * Three rule-ids point at a policy/manifest file rather than at code:
 * `guardrails/analyzer-missing` and `guardrails/analyzer-failed` (both
 * `package.json`), and `guardrails/analyzer-unknown`
 * (`guardrails.config.json`). Without this denylist, handing a fixer any of
 * them would make that file editable, and the diff-auditor would not catch the
 * abuse — it scans code for suppression syntax, and these are data edits.
 * Deleting a provider from `devDependencies`
 * flips its analyzer from `auto`+declared to `auto`+undeclared, so the missing
 * error vanishes and `verify` reads green with the guard silently not running;
 * `guardrails.config.json` holds `sanctionedSuppressions`, `sanctionedFiles`,
 * `maxAttempts`, `analyzers` and `enforcement`, so a fixer could grant itself
 * an exemption of either kind, or switch a gate off.
 *
 * The Swift tools' own configs are here for the same reason (GR-04):
 * `.swiftlint.yml`, `.swiftformat` and `.periphery.yml` each hold the list of
 * rules a tool does NOT apply, `sgconfig.yml` says where ast-grep's rules are
 * loaded from, `guardrails-imports.json` is the import policy, and
 * `.jscpd.json` and `.config/jscpd.json` say what the Swift duplication scan
 * leaves out. A finding filed against one of them must not make it editable; the
 * auditor's `tool-config-escape` row is what holds the main agent.
 *
 * Nothing legitimate is lost: the fixer's job is to fix code, and no honest fix
 * to either violation is an edit to these files — installing a dependency is
 * not something the fixer can do at all (its shell runs only read-only
 * guardrails commands: `fixer-check`, #287, and `search`, `list` and `read`,
 * #319). The correct outcome is that it edits nothing and the attempt
 * escalates to the main agent.
 */
const DENIED_FILE_NAMES: ReadonlySet<string> = new Set([
  'package.json',
  'guardrails.config.json',
  '.swiftlint.yml',
  '.swiftformat',
  '.periphery.yml',
  'sgconfig.yml',
  'guardrails-imports.json',
  '.jscpd.json',
  'jscpd.json',
]);

export function isDeniedFile(normalizedPath: string): boolean {
  // Lowercased: macOS and Windows resolve `Package.json` to the real file on
  // write, so a case-sensitive lookup would be a way straight through this.
  return DENIED_FILE_NAMES.has(path.basename(normalizedPath).toLowerCase());
}

/**
What the scope-lock knows about the fixer's editable surface.
*/
export interface ManifestScope {
  /**
  Files the fixer may edit. Empty when every violation named a denied file.
  */
  readonly files: ReadonlySet<string>;
  /**
   * The rule ids of every violation in the selected manifests, denied files
   * included: what the fixer was handed, for the refusal log.
   */
  readonly ruleIds: ReadonlySet<string>;
  /**
  Whether any manifest exists at all — distinct from an empty `files`.
  */
  readonly active: boolean;
  /**
   * The ids of the selected open manifests, sorted: what the one shell line a
   * fixer may run is built from (#287).
   */
  readonly manifestIds: readonly string[];
  /**
   * Whether every selected manifest holds at least one finding and only
   * structural ones (#287): the condition for the add-only grant.
   */
  readonly isStructuralOnly: boolean;
}

const MANIFEST_SUFFIX = '.last.json';
const ACTIVE_SUFFIX = '.pre-fix.json';

/**
 * The rung suffixes a gate appends to the session id when it writes its own
 * manifest (`<session>-commit.last.json`). The stop rung writes the bare
 * `<session>.last.json`.
 *
 * Spelled out rather than matched as "anything after a hyphen": session ids are
 * UUIDs, which are full of hyphens, so a loose suffix match would let a
 * manifest named for one session's rung read as belonging to another.
 */
const RUNG_SUFFIXES: readonly Rung[] = ['commit', 'push', 'ci'];

function isSessionManifest(id: string, sessionId: string): boolean {
  return (
    id === sessionId ||
    RUNG_SUFFIXES.some((rung) => id === `${sessionId}-${rung}`)
  );
}

/**
 * The rung that wrote the manifest `id`, read from its suffix: a manifest
 * records its rung only in its file name, and the bare session id is Stop's.
 */
export function manifestRung(id: string): Rung {
  return RUNG_SUFFIXES.find((rung) => id.endsWith(`-${rung}`)) ?? 'stop';
}

/**
 * Is this manifest's fix loop still open?
 *
 * Its marker has to exist. A RUNG marker must also be younger than the lease
 * TTL, because nothing else would ever clear it: the stop rung's marker is
 * refreshed or removed by the very next Stop, but a commit-rung marker is only
 * cleared by the next commit attempt that passes, which an agent may never make.
 * On Codex and Copilot, which cannot say which agent is calling, a live marker
 * confines the WHOLE session, so a marker that outlived its fixer would lock the
 * main agent to a handful of files for days.
 */
function isLoopOpen(directory: string, id: string, now: number): boolean {
  const marker = statSync(path.join(directory, `${id}${ACTIVE_SUFFIX}`), {
    throwIfNoEntry: false,
  });
  if (marker === undefined) {
    return false;
  }
  return manifestRung(id) === 'stop' || now - marker.mtimeMs < LEASE_TTL_MS;
}

/**
 * The violations recorded in ONE manifest, read by that manifest's own path.
 * Reading the entry the loop inspected — rather than rebuilding a path from a
 * session id sliced back out of its name — is what makes the suffix filter
 * load-bearing: a stray `notes.json` dropped in the state directory is skipped
 * because it is skipped, not because the rebuilt path happened not to exist.
 * A missing, malformed, or non-array file yields nothing, so a corrupt manifest
 * narrows the fixer's scope rather than widening it.
 */
function readManifest(file: string): Violation[] {
  const { parsed } = readJsonFile(file);
  return Array.isArray(parsed)
    ? parsed.filter((entry) => isViolation(entry))
    : [];
}

/**
 * Which open manifests the caller's session owns: with no session id, one open
 * manifest is unambiguous and several select none.
 */
function selectManifests(
  open: readonly string[],
  sessionId: string | undefined,
): readonly string[] {
  if (sessionId === undefined) {
    return open.length === 1 ? open : [];
  }
  return open.filter((id) => isSessionManifest(id, sessionId));
}

/**
 * The fixer's editable surface in one state directory.
 *
 * With a session id, every open loop of THAT session counts -- its stop
 * manifest and any rung manifest (`<session>-commit`) -- and their files are
 * unioned: they are the same session's work, and a fixer handed either one is
 * a fixer of this session. Without a session id, one open manifest is
 * unambiguous and several fail closed with an empty active scope, as before.
 */
export function collectManifestScope(
  directory: string,
  sessionId?: string,
  now: number = Date.now(),
): ManifestScope {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return {
      files: new Set(),
      ruleIds: new Set(),
      active: false,
      manifestIds: [],
      isStructuralOnly: false,
    };
  }
  const open = entries
    .filter((name) => name.endsWith(MANIFEST_SUFFIX))
    .map((name) => name.slice(0, -MANIFEST_SUFFIX.length))
    .filter((id) => isLoopOpen(directory, id, now));
  const selected = selectManifests(open, sessionId);
  if (selected.length === 0) {
    // Several manifests with no session id are ambiguous, not additive. An
    // empty active scope denies every edit and cannot inherit permissions from
    // a crashed or concurrently-running session.
    return {
      files: new Set(),
      ruleIds: new Set(),
      active: sessionId === undefined && open.length > 0,
      manifestIds: [],
      isStructuralOnly: false,
    };
  }
  const files = new Set<string>();
  const ruleIds = new Set<string>();
  let isStructuralOnly = true;
  for (const id of selected) {
    const manifested = readManifest(
      path.join(directory, `${id}${MANIFEST_SUFFIX}`),
    );
    isStructuralOnly &&= isStructuralManifest(manifested);
    for (const violation of manifested) {
      ruleIds.add(violation.ruleId);
    }
    // A violation's related tests are editable too: a surviving mutant is
    // filed against the source file but killed by strengthening a test, and
    // the manifest names those tests precisely so the fixer can find them.
    const named = manifested.flatMap((violation) => [
      violation.file,
      ...(violation.relatedTests ?? []),
    ]);
    for (const candidate of named) {
      const file = path.normalize(candidate);
      if (!isDeniedFile(file)) {
        files.add(file);
      }
    }
  }
  return {
    files,
    ruleIds,
    active: true,
    manifestIds: selected.toSorted((left, right) => left.localeCompare(right)),
    isStructuralOnly,
  };
}

/**
A manifest with at least one finding, every one of them structural.
*/
function isStructuralManifest(violations: readonly Violation[]): boolean {
  return (
    violations.length > 0 &&
    violations.every((violation) => isStructural(violation.ruleId))
  );
}

/**
 * What the add-only grant (#287) may use in one checkout with an open loop
 * of the session.
 */
interface RootGrant {
  /**
  The checkout, resolved.
  */
  readonly root: string;
  /**
  See `ManifestScope.isStructuralOnly`.
  */
  readonly isStructuralOnly: boolean;
  readonly manifestIds: readonly string[];
  /**
   * The lowercased extensions of the files the manifests name: the only
   * kinds of file the grant may add.
   */
  readonly extensions: ReadonlySet<string>;
  /**
   * The loop's record, read only where the grant can apply: structural-only,
   * with exactly ONE open manifest, since a record belongs to one loop. A
   * closed record is an earlier loop's, so it reads as an empty open one: it
   * grants nothing and counts nothing. `undefined` means no grant here.
   */
  readonly record: LoopAdditionsRead | undefined;
}

function rootGrant(root: string, scope: ManifestScope): RootGrant {
  const [only, ...others] = scope.isStructuralOnly
    ? scope.manifestIds.map((id) => currentLoopRecord(stateDirectory(root), id))
    : [];
  const record = others.length === 0 ? only : undefined;
  return {
    root,
    isStructuralOnly: scope.isStructuralOnly,
    manifestIds: scope.manifestIds,
    extensions: new Set(
      [...scope.files].map((file) => path.extname(file).toLowerCase()),
    ),
    record,
  };
}

/**
 * The record of the loop now open on manifest `id`; a closed one is past, so
 * it reads as an empty open one.
 */
export function currentLoopRecord(
  directory: string,
  id: string,
): LoopAdditionsRead {
  const read = loadLoopAdditions(directory, id);
  return read.kind === 'record' && read.record.isClosed
    ? { kind: 'record', record: { created: [], addedTo: [], isClosed: false } }
    : read;
}

/**
 * The scope-lock's view across every checkout a hook call touches.
 */
export interface SessionScope {
  /**
  Whether any of the checkouts holds an open fix loop for this session.
  */
  readonly active: boolean;
  /**
  The rule ids of every open manifest in every checkout, sorted, once each.
  */
  readonly ruleIds: readonly string[];
  /**
   * The one shell line a fixer may run for each open manifest of the caller's
   * OWN checkout (`roots[0]`), in manifest-id order (#287). A line names its
   * manifest by a path relative to its checkout, so a line for another root
   * would be wrong when run from this cwd.
   */
  readonly checkLines: readonly string[];
  /**
   * The line for each open manifest of EVERY checkout, naming it by its
   * absolute path (decision 11), which means the same from any cwd. What a
   * pointer read from another checkout prints (#334, #349), and how a fixer
   * runs its check from the session's checkout while its manifest lives in a
   * nested or sibling worktree (#364).
   */
  readonly absoluteCheckLines: readonly string[];
  /**
  The add-only grant's view of each checkout with an open loop (#287).
  */
  readonly grants: readonly RootGrant[];
  /**
  May the fixer write this ABSOLUTE path?
  */
  allowsEdit(file: string): boolean;
  /**
  May the fixer read this ABSOLUTE path?
  */
  allowsRead(file: string): boolean;
}

/**
 * Collect the session's scope from several repository roots at once.
 *
 * One root is not enough once worktrees nest. Claude Code puts subagent
 * worktrees under `.claude/worktrees/` INSIDE the project, and a fixer a lane
 * agent spawns can run with the parent checkout as its cwd while the manifest
 * it was handed -- and the files it edits -- live in the lane's worktree.
 * Looking only at the cwd's root read that as "no fixer running" and left the
 * fixer unconfined in exactly the place it was working.
 *
 * `roots[0]` is the caller's own checkout and is always readable. Every other
 * root counts only if it holds an open loop for this session: a target path's
 * root is a candidate, never a grant, so a read of some unrelated repository
 * cannot widen the read-lock just by naming a file inside it.
 */
export function collectSessionScope(
  roots: readonly string[],
  sessionId: string | undefined,
  now: number,
): SessionScope {
  const unique = [...new Set(roots.map((root) => path.resolve(root)))];
  const open = unique
    .map((root) => ({
      root,
      scope: collectManifestScope(stateDirectory(root), sessionId, now),
    }))
    .filter((entry) => entry.scope.active);
  const editable = new Set(
    open.flatMap(({ root, scope }) =>
      [...scope.files].map((file) => path.resolve(root, file)),
    ),
  );
  const readable = [...unique.slice(0, 1), ...open.map((entry) => entry.root)];
  const ruleIds = new Set(open.flatMap(({ scope }) => [...scope.ruleIds]));
  return {
    active: open.length > 0,
    ruleIds: [...ruleIds].toSorted((left, right) => left.localeCompare(right)),
    checkLines: open
      .filter((entry) => entry.root === unique[0])
      .flatMap(({ root, scope }) =>
        checkLinesOf(scope.manifestIds, (id) => manifestPointerPath(root, id)),
      ),
    absoluteCheckLines: open.flatMap(({ root, scope }) =>
      checkLinesOf(scope.manifestIds, (id) =>
        manifestFile(stateDirectory(root), id),
      ),
    ),
    grants: open.map(({ root, scope }) => rootGrant(root, scope)),
    allowsEdit: (file) => editable.has(path.resolve(file)),
    allowsRead: (file) => readable.some((root) => isWithinRepo(root, file)),
  };
}

/**
 * The check lines for `ids`, each naming its manifest by `pathOf`, leaving
 * out an id no line can carry.
 */
function checkLinesOf(
  ids: readonly string[],
  pathOf: (id: string) => string,
): string[] {
  return ids
    .map((id) => fixerCheckLine(pathOf(id)))
    .filter((line) => line !== undefined);
}

/**
 * Read-scope guard (Finding 3 from the dogfooding proof): is `candidate` inside
 * the repo? The fixer may read anything *within* the repo (the manifest, the
 * files it edits, even `node_modules` rule sources — that in-repo exploration is
 * how the thorough tier diagnoses subtle rules), but never *outside* it (e.g.
 * the user's `~/.claude` project memory).
 */
export function isWithinRepo(repoRoot: string, candidate: string): boolean {
  // `path.relative(root, root)` is '', which already satisfies both clauses
  // below — it starts with neither '..' nor a root — so an explicit
  // `relative === ''` disjunct would be dead weight no test could distinguish.
  const relative = path.relative(repoRoot, path.resolve(repoRoot, candidate));
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}
