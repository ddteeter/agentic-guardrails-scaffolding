/**
 * The linked worktrees a Claude Code main thread edited this session (#334).
 *
 * #175 anchored the Stop gate on the session root, so a coordinator that only
 * `cd`'d into a lane worktree no longer gated the lane. That also stopped it
 * gating a worktree its main thread edited ITSELF, which nothing else checks
 * before a commit. The PostToolUse `autofix` hook records each such worktree
 * here, after the edit has landed, and the Stop gate checks every live one
 * beside the session root.
 *
 * A worktree counts when it is a linked worktree of the session root's own
 * repository, wherever it sits: nested under `.claude/worktrees/` or a sibling
 * folder. Submodules, other repositories' worktrees and the session root
 * itself never count. Everything is read from the filesystem, the way git
 * writes it, and no git is spawned: this runs after every edit.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { findGitRoot } from './repo-root.js';
import {
  loadEditedWorktrees,
  saveEditedWorktrees,
  stateDirectory,
} from './state-store.js';

const GITDIR_PREFIX = 'gitdir: ';

/**
 * `candidate`'s real path, or `undefined` when nothing is there. Asked
 * first rather than caught, so a missing path is a branch a test can tell
 * apart, not a catch block whose removal returns the same `undefined`.
 */
function realPath(candidate: string): string | undefined {
  return existsSync(candidate) ? realpathSync(candidate) : undefined;
}

/**
The text of `file`, or `undefined` when it is not a file (missing, or a directory).
*/
function readText(file: string): string | undefined {
  return statSync(file, { throwIfNoEntry: false })?.isFile() === true
    ? readFileSync(file, 'utf8')
    : undefined;
}

/**
 * The git directory a linked checkout's `.git` FILE names, when it exists. A
 * `.git` directory, a missing one, and a file with no `gitdir:` line name
 * none.
 */
function linkedGitDirectory(checkout: string): string | undefined {
  const line = readText(path.join(checkout, '.git'))
    ?.split('\n')
    .find((entry) => entry.startsWith(GITDIR_PREFIX));
  return line === undefined
    ? undefined
    : realPath(path.resolve(checkout, line.slice(GITDIR_PREFIX.length).trim()));
}

/**
 * The directory a linked worktree's git directory shares with every other
 * worktree of its repository. A submodule's git directory has no `commondir`,
 * so it shares none.
 */
function commonDirectory(gitDirectory: string): string | undefined {
  const common = readText(path.join(gitDirectory, 'commondir'));
  return common === undefined
    ? undefined
    : realPath(path.resolve(gitDirectory, common.trim()));
}

/**
 * The git directory every worktree of `checkout`'s repository shares: the
 * main checkout's own `.git` directory, or a linked worktree's `commondir`.
 */
function sharedGitDirectory(checkout: string): string | undefined {
  const linked = linkedGitDirectory(checkout);
  if (linked !== undefined) {
    return commonDirectory(linked);
  }
  // A `.git` that is neither (a file with no `gitdir:` line) resolves to a
  // file, which no worktree's `commondir` names.
  return realPath(path.join(checkout, '.git'));
}

/**
 * `candidate`'s real path when it is a linked worktree of the repository
 * sharing `shared`, other than the session root itself.
 */
function otherWorktree(
  candidate: string,
  sessionRoot: string,
  shared: string,
): string | undefined {
  const real = realPath(candidate);
  const linked = linkedGitDirectory(candidate);
  const isOther =
    real !== realPath(sessionRoot) &&
    linked !== undefined &&
    commonDirectory(linked) === shared;
  return isOther ? real : undefined;
}

function isDefined(value: string | undefined): value is string {
  return value !== undefined;
}

/**
 * Is `candidate` a linked worktree of `root`'s repository, other than `root`
 * itself (#364)? Read from the filesystem the way `recordEditedWorktrees`
 * reads it, so a fixer-check line can nominate the worktree it names without
 * a git spawn.
 */
export function isLinkedWorktreeOf(candidate: string, root: string): boolean {
  const shared = sharedGitDirectory(root);
  return (
    shared !== undefined && otherWorktree(candidate, root, shared) !== undefined
  );
}

/**
 * Add the worktrees `files` sit in to session `sessionId`'s record, kept at
 * `sessionRoot`. The record is written only when it gains an entry.
 */
export function recordEditedWorktrees(
  sessionRoot: string,
  sessionId: string,
  files: readonly string[],
): void {
  const shared = sharedGitDirectory(sessionRoot);
  if (shared === undefined) {
    return;
  }
  const directory = stateDirectory(sessionRoot);
  const recorded = loadEditedWorktrees(directory, sessionId);
  const added = new Set(
    files
      .map((file) => findGitRoot(file))
      .filter(isDefined)
      .map((checkout) => otherWorktree(checkout, sessionRoot, shared))
      .filter(isDefined)
      .filter((worktree) => !recorded.includes(worktree)),
  );
  if (added.size > 0) {
    saveEditedWorktrees(directory, sessionId, [...recorded, ...added]);
  }
}

/**
 * The recorded worktrees that are still linked worktrees of this repository.
 * Any that are not -- removed since, or never one -- are dropped from the
 * record, which is rewritten only when that changes it.
 */
export function liveEditedWorktrees(
  sessionRoot: string,
  sessionId: string,
): string[] {
  const directory = stateDirectory(sessionRoot);
  const recorded = loadEditedWorktrees(directory, sessionId);
  const shared = sharedGitDirectory(sessionRoot);
  const live =
    shared === undefined
      ? []
      : recorded.filter(
          (worktree) =>
            otherWorktree(worktree, sessionRoot, shared) === worktree,
        );
  if (live.length !== recorded.length) {
    saveEditedWorktrees(directory, sessionId, live);
  }
  return live;
}
