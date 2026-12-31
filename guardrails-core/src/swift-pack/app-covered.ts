/**
Which packages the app's build compiled (#485), read from the build's own
log. What a project or a manifest declares is not evidence: a package that
is listed and linked by nothing is not compiled.

xcodebuild prints one command line for each Swift module it compiles. It
names the module and, for a package's, the package. A package it compiles
with `-suppress-warnings` does not count, because its warnings are not
seen; nor does a module that was up to date, which has no line.
*/

import path from 'node:path';

import type { PackageManifest } from './manifest.js';

const COMPILE = 'builtin-SwiftDriver -- ';

/**
A name as the compiler is given it: `swift-collections` is `swift_collections`.
*/
function compilerName(name: string): string {
  return name.replaceAll(/[^\p{L}\p{N}_]/gu, '_');
}

/**
The package name the compiler is given: SwiftPM's identity for a local
package, which is its directory's name.
*/
function packageNameOf(directory: string): string {
  return compilerName(path.posix.basename(directory).toLowerCase());
}

function moduleKey(packageName: string, moduleName: string): string {
  return `${packageName}/${moduleName}`;
}

/**
The package modules that the build of `log` compiled, warnings on.
*/
export function compiledModules(log: string): Set<string> {
  const compiled = new Set<string>();
  for (const line of log.split('\n')) {
    if (!line.includes(COMPILE)) {
      continue;
    }
    const words = line.split(' ');
    const after = (flag: string): string =>
      String(words[words.indexOf(flag) + 1]);
    if (
      words.includes('-package-name') &&
      !words.includes('-suppress-warnings')
    ) {
      compiled.add(moduleKey(after('-package-name'), after('-module-name')));
    }
  }
  return compiled;
}

/**
Was every target of the package at `directory` compiled? `others` are the
stack's other packages: a directory name that one of them shares does not
say which of the two was. A package outside the stack's `packages` that the
app links is not among them, so one of the same directory and target names
is not told apart.
*/
export function isCompiled(
  compiled: ReadonlySet<string>,
  directory: string,
  { targets }: PackageManifest,
  others: readonly string[],
): boolean {
  const name = packageNameOf(directory);
  return (
    others.every((other) => packageNameOf(other) !== name) &&
    targets.every((target) =>
      compiled.has(moduleKey(name, compilerName(target.name))),
    )
  );
}
