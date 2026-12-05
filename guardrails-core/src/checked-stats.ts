/**
 * What the gates checked, for `guardrails stats` (#284): the share of a
 * rung's runs that were cached, the share whose change set was empty, and
 * how long each analyzer took.
 *
 * Read from the run-log rows' `cached`, `diff` and `analyzers`. A row written
 * before they were recorded says nothing of them, so it counts as unknown,
 * never as a run that was not cached or not empty.
 */
import type { GateRow } from './run-log.js';
import { type Spread, spreadOfSome } from './spread.js';

/**
`count` of the `of` runs that say, and the `unknown` runs that do not.
*/
interface Share {
  count: number;
  of: number;
  unknown: number;
}

interface AnalyzerTime {
  tool: string;
  runs: number;
  ms: Spread;
}

export interface CheckedSummary {
  cached?: Share | undefined;
  emptyDiff?: Share | undefined;
  /**
  Slowest median first, then by name.
  */
  analyzers: AnalyzerTime[];
}

/**
The share of `rows` `isCounted` says yes to, of those `knows` reads; none
when no row knows.
*/
function shareOf<Value>(
  rows: readonly GateRow[],
  knows: (row: GateRow) => Value | undefined,
  isCounted: (value: Value) => boolean,
): Share | undefined {
  const known = rows.flatMap((row) => {
    const value = knows(row);
    return value === undefined ? [] : [value];
  });
  return known.length === 0
    ? undefined
    : {
        count: known.filter((value) => isCounted(value)).length,
        of: known.length,
        unknown: rows.length - known.length,
      };
}

function analyzerTimes(rows: readonly GateRow[]): AnalyzerTime[] {
  const times = new Map<string, number[]>();
  const runs = rows.flatMap((row) => row.analyzers?.ran ?? []);
  for (const { tool, ms } of runs) {
    times.set(tool, [...(times.get(tool) ?? []), ms]);
  }
  // Every tool in `times` was put there with a time, so none is empty.
  return [...times]
    .map(([tool, values]) => ({
      tool,
      runs: values.length,
      ms: spreadOfSome(values),
    }))
    .toSorted(
      (left, right) =>
        right.ms.median - left.ms.median || left.tool.localeCompare(right.tool),
    );
}

/**
What a rung's rows say they checked, or `undefined` when none says.
*/
export function summarizeChecked(
  rows: readonly GateRow[],
): CheckedSummary | undefined {
  const summary: CheckedSummary = {
    cached: shareOf(
      rows,
      (row) => row.cached,
      (cached) => cached,
    ),
    emptyDiff: shareOf(
      rows,
      (row) => row.diff,
      (diff) => diff.files === 0,
    ),
    analyzers: analyzerTimes(rows),
  };
  return summary.cached === undefined &&
    summary.emptyDiff === undefined &&
    summary.analyzers.length === 0
    ? undefined
    : summary;
}

/**
`ms` in milliseconds under a second, to a tenth under ten seconds, and as
`duration` says it above that.
*/
function analyzerDuration(
  ms: number,
  duration: (ms: number) => string,
): string {
  if (ms < 1000) {
    return `${String(ms)}ms`;
  }
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : duration(ms);
}

function shareLine(label: string, share: Share | undefined): string[] {
  if (share === undefined) {
    return [];
  }
  const percent = Math.round((share.count / share.of) * 100);
  const unknown =
    share.unknown === 0 ? '' : `; ${String(share.unknown)} run(s) did not say`;
  return [
    `  ${label}: ${String(share.count)} of ${String(share.of)} (${String(percent)}%)${unknown}`,
  ];
}

/**
The summary's lines under its rung, `duration` formatting long times.
*/
export function checkedLines(
  summary: CheckedSummary | undefined,
  duration: (ms: number) => string,
): string[] {
  if (summary === undefined) {
    return [];
  }
  return [
    ...shareLine('cached', summary.cached),
    ...shareLine('empty change set', summary.emptyDiff),
    ...summary.analyzers.map(
      ({ tool, runs, ms }) =>
        `  analyzer ${tool}: ${String(runs)} run(s), ` +
        `median ${analyzerDuration(ms.median, duration)}, ` +
        `p90 ${analyzerDuration(ms.p90, duration)}`,
    ),
  ];
}
