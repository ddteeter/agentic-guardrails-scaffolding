/**
What the runner writes (GR-15): a report in the mutation-testing-elements
JSON schema, the format Stryker writes, so whatever reads a Stryker report
reads this one; and one row for the ledger, which is what a run cost.
*/

import type { GateRun } from './request.js';
import type { Location, Mutant } from './types.js';

/**
What a mutant's build and test came to.
*/
type RunStatus = 'Killed' | 'Survived' | 'Timeout' | 'CompileError';

/**
What became of one mutant. `Ignored` is the generator's (a disable
directive); the rest are the loop's. `NoCoverage` is never written: the
runner has no coverage data, so a mutant on a line no test runs is
`Survived`.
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
The report of a run. A mutant's id is its place in the whole report: the
generator numbers each file's mutants from zero, and the schema wants an
id no other mutant of the report has.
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
Why a mutant whose build ran out of time, and ran out of it again when it
was built alone after the workers had finished, has the status it has.

It is a `CompileError` by status, the nearest the schema has, but it is not
one: no test ever ran against it, and nothing showed it does not compile.
Dropped like a compile error, it would be a green gate over a mutant nobody
tested, so the analyzer fails the gate on it, and knows it by these words
(`isUnbuilt`); the report is all that crosses from the runner's process.
*/
export function unbuiltReason(limitMs: number): string {
  return (
    `swift build --build-tests did not finish in ${String(limitMs)} ms, ` +
    'even when built alone'
  );
}

const UNBUILT_REASON =
  /^swift build --build-tests did not finish in \d+ ms, even when built alone$/u;

/**
True for a mutant whose build ran out of time even when built alone
(`unbuiltReason`). Takes a report's mutant, read off disk.
*/
export function isUnbuilt(mutant: {
  readonly status: string;
  readonly statusReason?: unknown;
}): boolean {
  return (
    mutant.status === 'CompileError' &&
    UNBUILT_REASON.test(String(mutant.statusReason))
  );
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
  /**
  Mutants whose build ran out of time, built again alone, and how many of them
  ran out of time again.
  */
  readonly rebuilt: number;
  readonly rebuiltAgain: number;
  readonly totalMs: number;
  /**
  The gate run this is one package of, when the request named it.
  */
  readonly run?: GateRun | undefined;
}

/**
One run in the ledger: what it measured, and its mutants by status. A
mutant whose build ran out of time even alone is `buildTimeout`, not
`compileError`: the compile-error share is a measure of the operators, and
such a mutant says nothing about them.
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
      | 'buildTimeout'
      | 'ignored',
      number
    >
  >;

export function ledgerRow(
  report: MutationReport,
  measured: RunMeasure,
): LedgerRow {
  const files = Object.values(report.files);
  const mutants = files.flatMap((file) => file.mutants);
  const count = (status: Outcome['status']): number =>
    mutants.filter((mutant) => mutant.status === status).length;
  const unbuilt = mutants.filter((mutant) => isUnbuilt(mutant)).length;
  return {
    ...measured,
    files: files.length,
    mutants: mutants.length,
    killed: count('Killed'),
    survived: count('Survived'),
    timeout: count('Timeout'),
    compileError: count('CompileError') - unbuilt,
    buildTimeout: unbuilt,
    ignored: count('Ignored'),
  };
}
