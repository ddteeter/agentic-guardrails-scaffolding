/**
 * Where a Swift tool's finding is, as the repository names it.
 *
 * The tools print absolute paths, and not always in the form they were
 * given: SwiftLint reported `/tmp/…` for a file passed as `/private/tmp/…`
 * (recorded). So a path is matched against every form the repository root
 * can take, and a finding in no form of it is dropped, as is one inside a
 * `.build` directory, which holds dependencies' checkouts and generated
 * code, not the consumer's.
 */

import path from 'node:path';

const PRIVATE = '/private';

function withAndWithoutPrivate(root: string): string[] {
  return root.startsWith(`${PRIVATE}/`)
    ? [root, root.slice(PRIVATE.length)]
    : [`${PRIVATE}${root}`, root];
}

/**
 * Every absolute form of the repository root: as given and as its real
 * path, each with and without macOS's `/private` prefix, the longest first
 * (a shorter form can be a prefix of a longer one's directory).
 */
export function rootForms(root: string, realRoot: string): string[] {
  const forms = new Set([
    ...withAndWithoutPrivate(realRoot),
    ...withAndWithoutPrivate(root),
  ]);
  return [...forms].toSorted((left, right) => right.length - left.length);
}

/**
 * `file` relative to the repository, POSIX-style, or `undefined` when it is
 * outside it or under a `.build` directory.
 */
export function repoPathOf(
  file: string,
  roots: readonly string[],
): string | undefined {
  const root = roots.find((form) => file.startsWith(`${form}/`));
  if (root === undefined) {
    return undefined;
  }
  const relative = file.slice(root.length + 1);
  return relative.split(path.posix.sep).includes('.build')
    ? undefined
    : relative;
}
