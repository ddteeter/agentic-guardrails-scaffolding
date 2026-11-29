/**
 * `swift-app-build` (GR-10): the stack's app target, generated and built.
 *
 * A generated project is a list of files, so one that is on disk is never
 * trusted: a file added since it was generated is not in it, and the stale
 * project builds clean without it (measured). The project is generated on
 * every run, in place, where a developer's own `xcodegen generate` puts
 * it, so `SRCROOT` and every path in it are the ones the developer builds
 * with. The scheme is then built for a generic iOS device, with no
 * simulator and no signing, and the verdict is read from the build's
 * result bundle (`app-build-adapter.ts`).
 *
 * The derived data is kept between runs, under the stack root's `.build`:
 * every reader in this pack already takes `.build` as not the
 * repository's own, and Xcode checks remote packages out under it.
 */

import path from 'node:path';

import type { Exec, ExecResult } from '../exec.js';
import type { AppTarget } from '../packs/pack.js';
import {
  analyzerFailedViolation,
  withExitCodeCheck,
} from '../verify/analyzer-failure.js';
import type { Violation } from '../violation.js';
import {
  APP_BUILD,
  parseBuildResults,
  projectFrom,
} from './app-build-adapter.js';

/**
Where the gate keeps what an app build leaves, under the stack root.
*/
const BUILD_HOME = path.join('.build', 'guardrails-app-build');

export interface AppBuildRun {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  /**
  XcodeGen's binary.
  */
  bin: string;
  repoRoot: string;
  /**
  The stack root, absolute: every command's working directory.
  */
  cwd: string;
  app: AppTarget;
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

function specRefused(spec: string, generated: ExecResult): Violation {
  const said = `${generated.stderr.trim()}\n${generated.stdout.trim()}`.trim();
  return {
    ruleId: `${APP_BUILD}/project-spec`,
    file: spec,
    message:
      `XcodeGen could not generate the project from ${spec}, so the app ` +
      `was NOT built. It said: ${said === '' ? 'nothing' : said}`,
    severity: 'error',
    fixable: false,
    tool: APP_BUILD,
  };
}

function projectUnnamed(spec: string, generated: ExecResult): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: spec,
    message:
      '`xcodegen generate` exited 0 without a "Created project at" line, ' +
      'so where the project is is not known and the app was NOT built. A ' +
      'build that did not happen is a failed gate, not a clean one. ' +
      `XcodeGen printed: ${generated.stdout.trim()}`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
 * Generate the project: where it was written, or the violations that say
 * why there is none (none at all when XcodeGen could not be started, which
 * is the orchestrator's to report).
 */
async function generate(run: AppBuildRun): Promise<string | Violation[]> {
  const spec = run.app.xcodegen;
  const generated = await run.exec(
    run.bin,
    ['generate', '--spec', path.join(run.repoRoot, spec)],
    { cwd: run.cwd, env: run.env },
  );
  if (generated.spawnFailed === true) {
    return [];
  }
  if (generated.signal !== undefined) {
    return [analyzerFailedViolation('xcodegen', generated)];
  }
  if (generated.code !== 0) {
    return [specRefused(spec, generated)];
  }
  return projectFrom(generated.stdout) ?? [projectUnnamed(spec, generated)];
}

/**
 * Build `project` and read what the build came to. A build with no
 * verdict (killed; a bundle that cannot be read; a scheme that is not
 * there, so nothing was built) is a failed check that quotes whichever
 * command failed.
 */
async function build(run: AppBuildRun, project: string): Promise<Violation[]> {
  const spawn = { cwd: run.cwd, env: run.env };
  const home = path.join(run.cwd, BUILD_HOME);
  const bundle = path.join(run.scratch, 'build.xcresult');
  run.writeFile(path.join(home, '.gitignore'), '*\n');
  const built = await run.exec(
    'xcodebuild',
    [
      'build',
      '-project',
      project,
      '-scheme',
      run.app.scheme,
      '-destination',
      'generic/platform=iOS',
      '-derivedDataPath',
      path.join(home, 'DerivedData'),
      '-resultBundlePath',
      bundle,
      'CODE_SIGNING_ALLOWED=NO',
    ],
    spawn,
  );
  if (built.spawnFailed === true) {
    return [];
  }
  if (built.signal !== undefined) {
    return [analyzerFailedViolation(APP_BUILD, built)];
  }
  const read = await run.exec(
    'xcrun',
    ['xcresulttool', 'get', 'build-results', '--path', bundle, '--compact'],
    spawn,
  );
  if (read.spawnFailed === true) {
    return [];
  }
  const violations =
    read.signal === undefined
      ? parseBuildResults(read.stdout, run.roots, run.app.xcodegen)
      : undefined;
  if (violations === undefined) {
    return [
      analyzerFailedViolation(APP_BUILD, built.code === 0 ? read : built),
    ];
  }
  return withExitCodeCheck(APP_BUILD, built, violations);
}

export async function appBuildOver(run: AppBuildRun): Promise<Violation[]> {
  const project = await generate(run);
  return typeof project === 'string' ? build(run, project) : project;
}
