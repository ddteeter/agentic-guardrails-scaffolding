/**
An xcodebuild run for a generic iOS device, with no simulator and no
signing, whose verdict is read from its result bundle
(`app-build-adapter.ts`) and not from its log. `swift-app-build` builds
the stack's app this way (GR-10), and `swift-build` an iOS-only package
(#415).
*/

import type { Exec } from '../exec.js';
import {
  analyzerFailedViolation,
  withExitCodeCheck,
} from '../verify/analyzer-failure.js';
import type { Violation } from '../violation.js';
import { parseBuildResults } from './app-build-adapter.js';

export interface DeviceBuild {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  /**
  Every command's working directory, absolute.
  */
  cwd: string;
  /**
  The analyzer whose findings these are.
  */
  tool: string;
  /**
  The action and what it builds: `build -project <p> -scheme <s>`,
  `build-for-testing -scheme <s>`.
  */
  action: readonly string[];
  /**
  Where xcodebuild keeps its derived data between runs, absolute.
  */
  derivedData: string;
  /**
  Where the result bundle goes, absolute. xcodebuild refuses a path that
  is taken, and leaves a bundle there even when it built nothing.
  */
  bundle: string;
  /**
  Every absolute form of the repository root.
  */
  roots: readonly string[];
  /**
  What an error in no file is filed against, repo-relative.
  */
  fallbackFile: string;
  /**
  What to answer when the project or workspace has no such scheme, so
  nothing was built. Absent, that is a build with no verdict.
  */
  withoutScheme?: () => Promise<Violation[]>;
  /**
  Told the log of a build that succeeded and whose findings were read.
  */
  onBuilt?: ((log: string) => void) | undefined;
}

/**
What xcodebuild says on stderr of a scheme that is not there.
*/
const NO_SCHEME =
  /^xcodebuild: error: The \w+ named ".*" does not contain a scheme named /m;

/**
Build, and read what the build came to. A build with no verdict (killed;
a bundle that cannot be read; a scheme that is not there, so nothing was
built) is a failed check that quotes whichever command failed. A tool
that could not be started is the orchestrator's to report.
*/
export async function buildForDevice(build: DeviceBuild): Promise<Violation[]> {
  const spawn = { cwd: build.cwd, env: build.env };
  const built = await build.exec(
    'xcodebuild',
    [
      ...build.action,
      '-destination',
      'generic/platform=iOS',
      '-derivedDataPath',
      build.derivedData,
      '-resultBundlePath',
      build.bundle,
      'CODE_SIGNING_ALLOWED=NO',
    ],
    spawn,
  );
  if (built.spawnFailed === true) {
    return [];
  }
  if (built.signal !== undefined) {
    return [analyzerFailedViolation(build.tool, built)];
  }
  if (build.withoutScheme !== undefined && NO_SCHEME.test(built.stderr)) {
    return build.withoutScheme();
  }
  const read = await build.exec(
    'xcrun',
    [
      'xcresulttool',
      'get',
      'build-results',
      '--path',
      build.bundle,
      '--compact',
    ],
    spawn,
  );
  if (read.spawnFailed === true) {
    return [];
  }
  const violations =
    read.signal === undefined
      ? parseBuildResults(
          read.stdout,
          build.roots,
          build.fallbackFile,
          build.tool,
        )
      : undefined;
  if (violations === undefined) {
    return [
      analyzerFailedViolation(build.tool, built.code === 0 ? read : built),
    ];
  }
  if (built.code === 0) {
    build.onBuilt?.(built.stdout);
  }
  return withExitCodeCheck(build.tool, built, violations);
}
