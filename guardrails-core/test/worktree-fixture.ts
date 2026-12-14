/**
 * Linked worktrees written by hand, the way git writes them: a linked
 * worktree's `.git` is a file naming its own git directory, and that
 * directory's `commondir` names the shared one, relative to itself. What
 * reads them (`session-worktrees.ts`) reads the filesystem only, so no git is
 * spawned to make them.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
Write `checkout` as a linked worktree, named `name`, of the repository whose `.git` directory is `gitDirectory`.
*/
export function linkWorktree(
  gitDirectory: string,
  checkout: string,
  name: string,
): string {
  const own = path.join(gitDirectory, 'worktrees', name);
  mkdirSync(own, { recursive: true });
  writeFileSync(path.join(own, 'commondir'), '../..\n');
  mkdirSync(checkout, { recursive: true });
  writeFileSync(path.join(checkout, '.git'), `gitdir: ${own}\n`);
  return checkout;
}
