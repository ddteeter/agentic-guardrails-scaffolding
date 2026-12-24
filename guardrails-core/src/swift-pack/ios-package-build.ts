/**
`swift-build` over an iOS-only package (#415). SwiftPM builds on the
macOS host, where such a package's `import UIKit` does not resolve, so the
package is built with xcodebuild instead: for testing (so its test targets
are built too), for a generic iOS device, with no simulator and no
signing, in the package's own directory. The verdict is read from the
build's result bundle (`device-build.ts`), as `swift-build`'s findings.

The derived data is kept between runs under the package's `.build`,
which every reader in this pack already takes as not the repository's
own.
*/

import path from 'node:path';

import type { Exec } from '../exec.js';
import type { Violation } from '../violation.js';
import { buildForDevice } from './device-build.js';
import type { PackageManifest } from './manifest.js';

const SWIFT_BUILD = 'swift-build';

/**
xcodebuild compiles the packages a package depends on with
`-suppress-warnings`, which the compiler refuses beside the
`-warnings-as-errors` of a dependency that treats warnings as errors
(#426). An app's project build does not add it.
*/
const KEEP_WARNINGS = 'SWIFT_SUPPRESS_WARNINGS=NO';

export interface IosPackageRun {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  repoRoot: string;
  /**
  The package's directory, repo-relative.
  */
  directory: string;
  /**
  What its `dump-package` says.
  */
  manifest: PackageManifest;
  /**
  Every absolute form of the repository root.
  */
  roots: readonly string[];
  /**
  An empty directory of this run's own, for the result bundles.
  */
  scratch: string;
  /**
  Write a file, making its directory first.
  */
  writeFile: (file: string, text: string) => void;
}

/**
The two names xcodebuild gives the scheme that builds a whole package,
the one this manifest should have first (#419). It is the package's own
name when the package has exactly one product, whatever the product is
called, else `<name>-Package`. A plugin does not count as a product, and an
executable target that no product names counts as one (measured, Xcode
26.6). An executable that is a plain target with a `main.swift` counts too,
and no manifest shows it, so the first name can be wrong.
*/
export function packageSchemes({
  name,
  products,
  targets,
}: PackageManifest): [string, string] {
  const ofType = (type: string): string[] =>
    targets.filter((target) => target.type === type).map(({ name }) => name);
  const plugins = new Set<string | undefined>(ofType('plugin'));
  const vended = new Set(products.flatMap((product) => product.targets));
  // SwiftPM refuses a product that holds a plugin beside anything else, and
  // one with no targets, so a product's first target says which it is.
  const built = products.filter(({ targets }) => !plugins.has(targets[0]));
  const unnamed = ofType('executable').filter((target) => !vended.has(target));
  const whole = `${name}-Package`;
  return built.length + unnamed.length === 1 ? [name, whole] : [whole, name];
}

function noScheme(
  directory: string,
  manifest: string,
  [first, second]: readonly [string, string],
): Violation {
  return {
    ruleId: `${SWIFT_BUILD}/no-scheme`,
    file: manifest,
    message:
      `${directory} supports only iOS, so swift-build builds it with ` +
      `xcodebuild, but xcodebuild finds neither of the schemes a package ` +
      `gets, ${first} and ${second}, so it was NOT built. \`xcodebuild ` +
      `-list\` in ${directory} names the schemes there are. A build that ` +
      `did not happen is a failed gate, not a clean one.`,
    severity: 'error',
    fixable: false,
    tool: SWIFT_BUILD,
  };
}

/**
Where the build of the package at `absolute` keeps its derived data.
*/
export function iosPackageDerivedData(absolute: string): string {
  return path.join(absolute, '.build', 'guardrails-ios');
}

export function iosPackageBuildOver(run: IosPackageRun): Promise<Violation[]> {
  const absolute = path.join(run.repoRoot, run.directory);
  const manifest = path.posix.join(run.directory, 'Package.swift');
  const derivedData = iosPackageDerivedData(absolute);
  run.writeFile(path.join(derivedData, '.gitignore'), '*\n');
  const schemes = packageSchemes(run.manifest);
  const buildOf = (
    scheme: string,
    withoutScheme: () => Promise<Violation[]>,
  ): Promise<Violation[]> =>
    buildForDevice({
      exec: run.exec,
      env: run.env,
      cwd: absolute,
      tool: SWIFT_BUILD,
      action: ['build-for-testing', '-scheme', scheme, KEEP_WARNINGS],
      derivedData,
      bundle: path.join(run.scratch, `${scheme}.xcresult`),
      roots: run.roots,
      fallbackFile: manifest,
      withoutScheme,
    });
  return buildOf(schemes[0], () =>
    buildOf(schemes[1], () =>
      Promise.resolve([noScheme(run.directory, manifest, schemes)]),
    ),
  );
}
