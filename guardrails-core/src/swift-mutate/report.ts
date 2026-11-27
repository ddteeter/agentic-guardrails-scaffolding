/**
 * What the runner writes (GR-15): a report in the mutation-testing-elements
 * JSON schema, the format Stryker writes, so whatever reads a Stryker report
 * reads this one; and one row for the ledger, which is what a run cost.
 */

import type { Location, Mutant } from './types.js';

/**
What a mutant's build and test came to.
*/
type RunStatus = 'Killed' | 'Survived' | 'Timeout' | 'CompileError';

/**
 * What became of one mutant. `Ignored` is the generator's (a disable
 * directive); the rest are the loop's. `NoCoverage` is never written: the
 * runner has no coverage data, so a mutant on a line no test runs is
 * `Survived`.
 */
export interface Outcome {
  readonly status: RunStatus | 'Ignored';
  readonly statusReason?: string;
  /**
  Milliseconds of build and test; absent for a mutant that was not run.
  */
  readonly duration?: number;
}

/**
One file's mutants, each with its outcome, in generation order.
*/
export interface MutatedFile {
  /**
  The file as the report names it: relative to the working directory.
  */
  readonly path: string;
  readonly source: string;
  readonly results: readonly {
    readonly mutant: Mutant;
    readonly outcome: Outcome;
  }[];
}

interface ReportMutant extends Outcome {
  readonly id: string;
  readonly mutatorName: string;
  readonly replacement: string;
  readonly location: Location;
}

interface ReportFile {
  readonly language: 'swift';
  readonly source: string;
  readonly mutants: readonly ReportMutant[];
}

export interface MutationReport {
  readonly schemaVersion: '1';
  readonly thresholds: { readonly high: 100; readonly low: 100 };
  readonly files: Readonly<Record<string, ReportFile>>;
}

/**
 * The report of a run. A mutant's id is its place in the whole report: the
 * generator numbers each file's mutants from zero, and the schema wants an
 * id no other mutant of the report has.
 */
export function buildReport(files: readonly MutatedFile[]): MutationReport {
  let next = 0;
  const entries = files.map((file): [string, ReportFile] => [
    file.path,
    {
      language: 'swift',
      source: file.source,
      mutants: file.results.map(({ mutant, outcome }) => {
        const id = String(next);
        next += 1;
        return {
          id,
          mutatorName: mutant.mutatorName,
          replacement: mutant.replacement,
          location: mutant.location,
          ...outcome,
        };
      }),
    },
  ]);
  return {
    schemaVersion: '1',
    thresholds: { high: 100, low: 100 },
    files: Object.fromEntries(entries),
  };
}

/**
What a run measured of itself, for its ledger row.
*/
export interface RunMeasure {
  /**
  When the run started, ISO 8601.
  */
  readonly at: string;
  readonly packageRoot: string;
  /**
  The workers that ran a mutant.
  */
  readonly workers: number;
  /**
  The slowest worker's baseline build and baseline test, in milliseconds.
  */
  readonly baselineBuildMs: number;
  readonly baselineTestMs: number;
  /**
  Timed-out mutants run again alone, and how many of them did not time out again.
  */
  readonly retested: number;
  readonly rescored: number;
  readonly totalMs: number;
}

/**
One run in the ledger: what it measured, and its mutants by status.
*/
export type LedgerRow = RunMeasure &
  Readonly<
    Record<
      | 'files'
      | 'mutants'
      | 'killed'
      | 'survived'
      | 'timeout'
      | 'compileError'
      | 'ignored',
      number
    >
  >;

export function ledgerRow(
  report: MutationReport,
  measured: RunMeasure,
): LedgerRow {
  const files = Object.values(report.files);
  const statuses = files.flatMap((file) =>
    file.mutants.map((mutant) => mutant.status),
  );
  const count = (status: Outcome['status']): number =>
    statuses.filter((found) => found === status).length;
  return {
    ...measured,
    files: files.length,
    mutants: statuses.length,
    killed: count('Killed'),
    survived: count('Survived'),
    timeout: count('Timeout'),
    compileError: count('CompileError'),
    ignored: count('Ignored'),
  };
}
