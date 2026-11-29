/**
 * The interim coverage floor (GR-09): until the Swift mutation runner gates
 * a stack, every file in its mutation scope is held to 100% line and region
 * coverage, read from the llvm-cov export `swift test
 * --enable-code-coverage` writes (`llvm.coverage.json.export`, 3.0.1).
 *
 * Swift's coverage has no branch data, so the floor is lines and regions.
 * A file with no executable code is not in the export at all, which is why
 * a file's absence cannot be read as a failure on its own; a whole target
 * absent from the export is.
 */

import path from 'node:path';

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';
import { isListOf } from './list-of.js';

interface Ratio {
  count: number;
  covered: number;
}

interface FileCoverage {
  /**
  Absolute, as the export has it.
  */
  file: string;
  lines: Ratio;
  regions: Ratio;
}

/**
A code region no test ran: where it starts and ends, `[line, column]`.
*/
interface UnrunRegion {
  file: string;
  start: [number, number];
  end: [number, number];
}

export interface CoverageReport {
  files: FileCoverage[];
  unrun: UnrunRegion[];
}

function ratioOf(value: unknown): Ratio | undefined {
  return isRecord(value) &&
    typeof value.count === 'number' &&
    typeof value.covered === 'number'
    ? { count: value.count, covered: value.covered }
    : undefined;
}

function fileCoverageOf(value: unknown): FileCoverage | undefined {
  if (!isRecord(value) || !isRecord(value.summary)) {
    return undefined;
  }
  const lines = ratioOf(value.summary.lines);
  const regions = ratioOf(value.summary.regions);
  return lines !== undefined &&
    regions !== undefined &&
    typeof value.filename === 'string'
    ? { file: value.filename, lines, regions }
    : undefined;
}

/**
The region kind that is code, not an expansion, a skipped span or a gap.
*/
const CODE_REGION = 0;

/**
 * One region of one function: `[lineStart, colStart, lineEnd, colEnd,
 * executionCount, fileId, expandedFileId, kind]`.
 */
interface Region {
  key: string;
  count: number;
  region: UnrunRegion;
}

function regionOf(value: unknown, filenames: unknown[]): Region | undefined {
  if (!isListOf(value, 'number')) {
    return undefined;
  }
  // A list too short to hold a kind has none, and is refused with the
  // regions that are not code.
  const [lineStart = 0, columnStart = 0, lineEnd = 0, columnEnd = 0] = value;
  const count = value[4] ?? 0;
  const kind = value[7];
  const file = filenames[value[5] ?? 0];
  if (kind !== CODE_REGION || typeof file !== 'string') {
    return undefined;
  }
  return {
    key: [file, lineStart, columnStart, lineEnd, columnEnd].join(':'),
    count,
    region: {
      file,
      start: [lineStart, columnStart],
      end: [lineEnd, columnEnd],
    },
  };
}

/**
One entry of the export's `functions`, as far as it is read.
*/
interface FunctionEntry {
  filenames: unknown[];
  regions: unknown[];
}

function isFunctionEntry(entry: unknown): entry is FunctionEntry {
  return (
    isRecord(entry) &&
    Array.isArray(entry.filenames) &&
    Array.isArray(entry.regions)
  );
}

function byPlace(left: UnrunRegion, right: UnrunRegion): number {
  return (
    left.file.localeCompare(right.file) ||
    left.start[0] - right.start[0] ||
    left.start[1] - right.start[1]
  );
}

/**
 * The code regions no instantiation of any function ran. A generic function
 * is listed once per instantiation, each with its own counts, so a region
 * is unrun only when every listing of it has a count of 0.
 */
function unrunRegions(functions: unknown[]): UnrunRegion[] {
  const runs = new Map<string, Region>();
  const entries = functions.filter((entry) => isFunctionEntry(entry));
  for (const entry of entries) {
    for (const raw of entry.regions) {
      const found = regionOf(raw, entry.filenames);
      if (found !== undefined) {
        const seen = runs.get(found.key);
        runs.set(found.key, {
          ...found,
          count: found.count + (seen?.count ?? 0),
        });
      }
    }
  }
  return runs
    .values()
    .filter(({ count }) => count === 0)
    .map(({ region }) => region)
    .toArray()
    .toSorted(byPlace);
}

/**
The export, as far as the floor reads it; `undefined` when it is not one.
*/
export function parseCoverageExport(text: string): CoverageReport | undefined {
  const { parsed } = parseJsonText(text);
  const data: unknown =
    isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data[0] : undefined;
  if (
    !isRecord(data) ||
    !Array.isArray(data.files) ||
    !Array.isArray(data.functions)
  ) {
    return undefined;
  }
  return {
    files: data.files.flatMap((entry: unknown) => {
      const coverage = fileCoverageOf(entry);
      return coverage === undefined ? [] : [coverage];
    }),
    unrun: unrunRegions(data.functions),
  };
}

export interface FloorScope {
  /**
  Every absolute form of the repository root (`rootForms`).
  */
  roots: readonly string[];
  /**
  The package the export is of, repo-relative.
  */
  packageDirectory: string;
  /**
  Is this repo-relative file in the stack's mutation scope?
  */
  isInScope: (file: string) => boolean;
  /**
   * The package's targets that hold Swift source to be tested, each with
   * the directory its manifest gives it, relative to the package
   * (`Sources/Core`, or wherever `path:` says).
   */
  targets: readonly FloorTarget[];
  /**
   * The Swift files on disk under those targets' directories,
   * repo-relative: what a target that is missing from the export is
   * counted from.
   */
  sourceFiles: readonly string[];
}

interface FloorTarget {
  name: string;
  directory: string;
}

const THE_FLOOR =
  'Until mutation testing gates this stack, every file in its mutation ' +
  'scope is held to 100% line and region coverage';

function violation(
  ruleId: string,
  file: string,
  message: string,
  line?: number,
): Violation {
  return {
    ruleId: `swift-test/${ruleId}`,
    file,
    ...(line !== undefined && { line }),
    message,
    severity: 'error',
    fixable: false,
    tool: 'swift-test',
  };
}

function isShort(ratio: Ratio): boolean {
  return ratio.covered < ratio.count;
}

/**
 * The target a package file is in: the one whose directory holds it. The
 * directory is the manifest's, so a target kept outside `Sources/`
 * (`path: "Lib/Core"`) is a target like any other; read off the path
 * alone, such a target had no files and was never missed from a report.
 */
function targetOf(file: string, scope: FloorScope): string | undefined {
  const relative = path.posix.relative(scope.packageDirectory, file);
  return scope.targets.find((target) =>
    relative.startsWith(`${target.directory}/`),
  )?.name;
}

function untestedTargets(
  reported: readonly string[],
  scope: FloorScope,
): Violation[] {
  const tested = new Set(reported.map((file) => targetOf(file, scope)));
  const counts = new Map<string, number>();
  const scoped = scope.sourceFiles.filter((file) => scope.isInScope(file));
  for (const file of scoped) {
    const target = targetOf(file, scope);
    if (target !== undefined && !tested.has(target)) {
      counts.set(target, (counts.get(target) ?? 0) + 1);
    }
  }
  return [...counts]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([target, count]) =>
      violation(
        'untested-target',
        path.posix.join(scope.packageDirectory, 'Package.swift'),
        `target ${target} has ${String(count)} ${count === 1 ? 'file' : 'files'} ` +
          `in the mutation scope and none of its files is in the coverage ` +
          `report: no test target links it, so nothing it holds was run. ` +
          `Add a test target that depends on ${target} (or take it out of ` +
          `the stack’s "mutate" scope, which is the owner’s decision).`,
      ),
    );
}

/**
 * What of `report` is short of the floor, for the files in scope: each
 * unrun region, a file short of its counts with no region to point at, and
 * a target with scoped files and nothing in the report.
 */
export function coverageFloor(
  report: CoverageReport,
  scope: FloorScope,
): Violation[] {
  // A file outside the repository has no repo path; the empty path stands
  // in for it, and is in no scope.
  const inScope = (file: string): string | undefined => {
    const relative = repoPathOf(file, scope.roots) ?? '';
    return scope.isInScope(relative) ? relative : undefined;
  };
  const violations: Violation[] = [];
  const pointedAt = new Set<string>();
  for (const region of report.unrun) {
    const file = inScope(region.file);
    if (file !== undefined) {
      pointedAt.add(file);
      violations.push(
        violation(
          'uncovered-region',
          file,
          `this code never ran under the package’s tests ` +
            `(${region.start.join(':')} to ${region.end.join(':')}). ` +
            `${THE_FLOOR}: add a test that reaches it and asserts on what ` +
            `it does.`,
          region.start[0],
        ),
      );
    }
  }
  for (const { file: absolute, lines, regions } of report.files) {
    const file = inScope(absolute);
    if (
      file !== undefined &&
      !pointedAt.has(file) &&
      (isShort(lines) || isShort(regions))
    ) {
      violations.push(
        violation(
          'uncovered-file',
          file,
          `the package’s tests ran ${String(lines.covered)} of ` +
            `${String(lines.count)} lines and ${String(regions.covered)} of ` +
            `${String(regions.count)} regions of this file. ${THE_FLOOR}: ` +
            `add a test that reaches the rest and asserts on what it does.`,
        ),
      );
    }
  }
  const reported = report.files.map(
    ({ file }) => repoPathOf(file, scope.roots) ?? '',
  );
  return [...violations, ...untestedTargets(reported, scope)];
}
