/**
 * `swift-dupes`: the Swift duplication analyzer, on jscpd.
 *
 * jscpd is an npm package that reads text, so this is the one Swift
 * analyzer that needs no Xcode and is not held to a stack's `tools` pin.
 * It is held to `JSCPD_VERSION`, guardrails-core's own: the diff auditor's
 * rules for jscpd (which spellings of its marker suppress, which files it
 * reads its config from) were measured against that version.
 *
 * Every Swift file of the stack is named on the command line. A file that
 * is named is scanned whatever `.ignore`, `.gitignore` or
 * `.git/info/exclude` says, where a directory would be walked through
 * them; and the whole stack is scanned because a clone needs both of its
 * sides, while the adapter reports only the groups the change touches.
 *
 * The flags are what the tool was measured to need. `--mode weak` drops
 * comments first (a few comment lines hide a copy in the default mode).
 * `--similarity` parses each file and finds a copy whose names were
 * changed, and one the token pass was blinded to by a `/*` in a multi-line
 * string. `-a` reports canonical absolute paths: without it a file comes
 * back as its bare name. No `--exit-code`: the report is the verdict. No
 * `--config`: the tool finds the repository's own, which the diff auditor
 * holds.
 */

import path from 'node:path';

import type { Exec } from '../exec.js';
import type { StackConfig } from '../packs/pack.js';
import { stackOf } from '../packs/stacks.js';
import { analyzerFailedViolation } from '../verify/analyzer-failure.js';
import type { Violation } from '../violation.js';
import { parseJscpdReport } from './jscpd-adapter.js';
import { JSCPD_VERSION } from './tool-versions.js';

const TOOL = 'swift-dupes';

const REPORT_NAME = 'dupes';

const SCAN_FLAGS = [
  '--no-tips',
  '--format',
  'swift',
  '--mode',
  'weak',
  '--min-tokens',
  '70',
  '--min-lines',
  '5',
  '--similarity=0.85',
  '--no-gitignore',
  '-a',
  '-r',
  'json',
] as const;

/**
 * Every file git tracks or would track: the files a change can touch.
 * Build products and dependency checkouts are ignored files and are not
 * among them. Asked from the repository root, as every other git command
 * here is: inside a hook git is told where its directory is, and then
 * takes the working directory for the top of the work tree.
 */
const LIST_FILES = [
  'ls-files',
  '-z',
  '--cached',
  '--others',
  '--exclude-standard',
  '--',
] as const;

const REPOSITORY_ROOT = '.';

/**
The pathspec for every Swift file under `root`, at any depth: git's `*`
crosses directories.
*/
function swiftFilesUnder(root: string): string {
  return root === REPOSITORY_ROOT ? '*.swift' : `${root}/*.swift`;
}

/**
 * A package manifest, plain or for one compiler (`Package@swift-6.0.swift`).
 * Two manifests are near copies of each other by nature, and jscpd reports
 * them as a clone.
 */
const MANIFEST = /^Package(?:@swift-[\d.]+)?\.swift$/;

/**
What the analyzer is run with.
*/
export interface DupesRun {
  exec: Exec;
  bin: string;
  env: NodeJS.ProcessEnv;
  repoRoot: string;
  stack: StackConfig;
  /**
  The changed Swift files, repo-relative.
  */
  changed: readonly string[];
  /**
  Every absolute form of the repository root.
  */
  roots: readonly string[];
  exists: (file: string) => boolean;
  readFile: (file: string) => string | undefined;
  /**
  An empty directory the report is written to, removed by the caller.
  */
  scratch: string;
}

/**
 * The violation for a jscpd that is not at guardrails-core's pin, or
 * `undefined` when it is. Filed against `package.json`, which is where the
 * version is declared.
 */
export function jscpdPinMismatch(
  installed: string | undefined,
): Violation | undefined {
  if (installed === JSCPD_VERSION) {
    return undefined;
  }
  const found =
    installed === undefined
      ? 'jscpd printed no version'
      : `jscpd ${installed} is installed`;
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: 'package.json',
    message:
      `${found}, but this version of guardrails-core runs ${TOOL} with ` +
      `jscpd ${JSCPD_VERSION} and no other, so the Swift duplication check ` +
      `did NOT run: which markers and config files switch jscpd off was ` +
      `measured at that version, and the diff auditor holds exactly those. ` +
      `Install it: \`npm install --save-dev --save-exact ` +
      `jscpd@${JSCPD_VERSION}\`.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

function isScanned(run: DupesRun, file: string): boolean {
  const segments = file.split('/');
  return (
    !MANIFEST.test(segments.at(-1) ?? '') &&
    !segments.includes('.build') &&
    stackOf(file, [run.stack]) === run.stack &&
    run.stack.dupesExclude?.some((glob) =>
      path.posix.matchesGlob(file, glob),
    ) !== true &&
    run.exists(path.join(run.repoRoot, file))
  );
}

/**
 * The Swift files of the stack that are scanned, repo-relative: what git
 * listed (each ended by a NUL), once each (a file in a merge conflict is
 * listed for every side), less what `isScanned` leaves out.
 */
function scannedFiles(run: DupesRun, listing: string): string[] {
  const listed = new Set(listing.split('\0').filter((file) => file !== ''));
  return [...listed].filter((file) => isScanned(run, file));
}

/**
 * Scan the stack and report the clone groups the change touches. A scan
 * that was killed, or left no report that reads as one, is a failed run
 * whatever it exited with; one that left a report is judged by it.
 */
export async function swiftDupesOver(run: DupesRun): Promise<Violation[]> {
  const listing = await run.exec(
    'git',
    [...LIST_FILES, swiftFilesUnder(run.stack.root)],
    { cwd: run.repoRoot, env: run.env },
  );
  if (listing.code !== 0) {
    return [analyzerFailedViolation(TOOL, listing)];
  }
  const files = scannedFiles(run, listing.stdout);
  const changed = new Set(run.changed);
  if (files.every((file) => !changed.has(file))) {
    return [];
  }
  const result = await run.exec(
    run.bin,
    [
      ...SCAN_FLAGS,
      '-o',
      run.scratch,
      '--report-name',
      REPORT_NAME,
      ...files.map((file) => path.posix.relative(run.stack.root, file)),
    ],
    { cwd: path.join(run.repoRoot, run.stack.root), env: run.env },
  );
  if (result.spawnFailed === true) {
    return [];
  }
  const report = parseJscpdReport(
    run.readFile(path.join(run.scratch, `${REPORT_NAME}.json`)) ?? '',
    { roots: run.roots, changed },
  );
  return result.signal === undefined && report.isReport
    ? report.violations
    : [analyzerFailedViolation(TOOL, result)];
}
