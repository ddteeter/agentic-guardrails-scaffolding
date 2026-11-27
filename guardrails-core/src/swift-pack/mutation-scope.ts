/**
 * A Swift stack's mutation scope (GR-09): the `.swift` files that match one
 * of its `mutate` globs and none of its `mutateExclude` globs. These are
 * the files held to the mutation bar, and to the coverage floor until the
 * mutation runner gates the stack. A stack with no `mutate` has no scope.
 */

import path from 'node:path';

import type { StackConfig } from '../packs/pack.js';
import { isSwiftFile } from '../packs/swift-files.js';

function isMatchedBy(
  file: string,
  globs: readonly string[] | undefined,
): boolean {
  return globs?.some((glob) => path.posix.matchesGlob(file, glob)) === true;
}

/**
Is `file` (repo-relative, POSIX) in `stack`'s mutation scope?
*/
export function isInMutationScope(stack: StackConfig, file: string): boolean {
  return (
    isSwiftFile(file) &&
    isMatchedBy(file, stack.mutate) &&
    !isMatchedBy(file, stack.mutateExclude)
  );
}
