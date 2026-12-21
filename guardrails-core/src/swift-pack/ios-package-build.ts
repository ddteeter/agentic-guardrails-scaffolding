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
import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import { analyzerFailedViolation } from '../verify/analyzer-failure.js';
import type { Violation } from '../violation.js';
import { buildForDevice } from './device-build.js';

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
  The package's name, from its manifest.
  */
  name: string;
  /**
  Every absolute form of the repository root.
  */
  roots: readonly string[];
  /**
  An empty directory of this run's own, for the result bundle.
  */
  scratch: string;
  /**
  Write a file, making its directory first.
  */
  writeFile: (file: string, text: string) => void;
}

/**
The schemes `xcodebuild -list -json` lists for a package, or `undefined`
when `stdout` is not such a list.
*/
function schemesFrom(stdout: string): string[] | undefined {
  const { parsed } = parseJsonText(stdout);
  const schemes =
    isRecord(parsed) && isRecord(parsed.workspace)
      ? parsed.workspace.schemes
      : undefined;
  return Array.isArray(schemes) &&
    schemes.every((scheme) => typeof scheme === 'string')
    ? schemes
    : undefined;
}

/**
The scheme that builds the whole package: `<name>-Package`, which
xcodebuild lists for a package with more or fewer than one product, else
the package's name, which it lists for a package with one.
*/
function schemeOf(
  schemes: readonly string[],
  name: string,
): string | undefined {
  return [`${name}-Package`, name].find((scheme) => schemes.includes(scheme));
}

function noScheme(
  run: IosPackageRun,
  manifest: string,
  schemes: readonly string[],
): Violation {
  const listed = schemes.length === 0 ? 'none' : schemes.join(', ');
  return {
    ruleId: `${SWIFT_BUILD}/no-scheme`,
    file: manifest,
    message:
      `${run.directory} supports only iOS, so swift-build builds it with ` +
      `xcodebuild, but \`xcodebuild -list\` names neither its package ` +
      `scheme, ${run.name}-Package, nor ${run.name}, so it was NOT built. ` +
      `The schemes it lists: ${listed}. A build that did not happen is a ` +
      `failed gate, not a clean one.`,
    severity: 'error',
    fixable: false,
    tool: SWIFT_BUILD,
  };
}

export async function iosPackageBuildOver(
  run: IosPackageRun,
): Promise<Violation[]> {
  const absolute = path.join(run.repoRoot, run.directory);
  const manifest = path.posix.join(run.directory, 'Package.swift');
  const listed = await run.exec('xcodebuild', ['-list', '-json'], {
    cwd: absolute,
    env: run.env,
  });
  if (listed.spawnFailed === true) {
    return [];
  }
  const schemes =
    listed.signal === undefined && listed.code === 0
      ? schemesFrom(listed.stdout)
      : undefined;
  if (schemes === undefined) {
    return [analyzerFailedViolation(SWIFT_BUILD, listed)];
  }
  const scheme = schemeOf(schemes, run.name);
  if (scheme === undefined) {
    return [noScheme(run, manifest, schemes)];
  }
  const derivedData = path.join(absolute, '.build', 'guardrails-ios');
  run.writeFile(path.join(derivedData, '.gitignore'), '*\n');
  return buildForDevice({
    exec: run.exec,
    env: run.env,
    cwd: absolute,
    tool: SWIFT_BUILD,
    action: ['build-for-testing', '-scheme', scheme, KEEP_WARNINGS],
    derivedData,
    scratch: run.scratch,
    roots: run.roots,
    fallbackFile: manifest,
  });
}
