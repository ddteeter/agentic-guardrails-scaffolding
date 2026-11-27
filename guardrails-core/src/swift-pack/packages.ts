/**
 * Which Swift package a file belongs to (GR-07): the nearest directory, at
 * or below the stack root, that holds a `Package.swift`. Read from the
 * layout alone, so the Stop rung can decide what to build without running
 * SwiftPM. Paths are repo-relative and POSIX; `.` is the repository root.
 */

import path from 'node:path';

const ROOT = '.';

/**
Is `directory` at or below `stackRoot`?
*/
function isInside(directory: string, stackRoot: string): boolean {
  return (
    stackRoot === ROOT ||
    directory === stackRoot ||
    directory.startsWith(`${stackRoot}/`)
  );
}

/**
 * The package directory that owns `file`, or `undefined` when no ancestor
 * of it inside the stack holds a manifest (an app target's file).
 */
export function packageOf(
  file: string,
  stackRoot: string,
  hasManifest: (directory: string) => boolean,
): string | undefined {
  let directory = path.posix.dirname(file);
  while (isInside(directory, stackRoot)) {
    if (hasManifest(directory)) {
      return directory;
    }
    if (directory === ROOT) {
      return undefined;
    }
    directory = path.posix.dirname(directory);
  }
  return undefined;
}

/**
The packages that own `files`, each once, in the order first touched.
*/
export function touchedPackages(
  files: readonly string[],
  stackRoot: string,
  hasManifest: (directory: string) => boolean,
): string[] {
  const packages = new Set<string>();
  for (const file of files) {
    const owner = packageOf(file, stackRoot, hasManifest);
    if (owner !== undefined) {
      packages.add(owner);
    }
  }
  return [...packages];
}

const TARGET_PARENTS = new Set(['Sources', 'Tests']);

/**
 * Who owns a file, as a violation's `package`: `<package dir>:<target>`
 * for a file under `Sources/<Target>/` or `Tests/<Target>/` (SwiftPM's
 * default layout), the package directory alone for any other file of a
 * package, and nothing for a file in no package.
 */
export function ownerIn(
  stackRoot: string,
  hasManifest: (directory: string) => boolean,
): (file: string) => string | undefined {
  return (file) => {
    const owner = packageOf(file, stackRoot, hasManifest);
    if (owner === undefined) {
      return;
    }
    const [parent = '', target = '', ...rest] = path.posix
      .relative(owner, file)
      .split('/');
    return rest.length > 0 && TARGET_PARENTS.has(parent)
      ? `${owner}:${target}`
      : owner;
  };
}
