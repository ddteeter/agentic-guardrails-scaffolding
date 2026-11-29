/**
 * The Swift mutation runner's entry point (GR-15): a request file in, a
 * report file out, and an exit code that says which of three things
 * happened. This and `request.ts` are the only files the rest of
 * guardrails may import from the runner.
 *
 * The loop: generate the mutants of each requested file; share the files
 * between workers; each worker syncs its sandbox, takes a baseline and
 * runs its mutants; the outcomes become one report and one ledger row.
 * Workers run at once. A run with no mutant to run builds nothing.
 */

import path from 'node:path';

import {
  EXIT_BASELINE_FAILED,
  EXIT_ERROR,
  EXIT_REPORTED,
  USAGE,
  nodeFiles,
  requestPathIn,
} from './cli.js';
import { planRun, resultsOf } from './plan.js';
import {
  type LedgerRow,
  type MutationReport,
  type Outcome,
  buildReport,
  isUnbuilt,
  ledgerRow,
} from './report.js';
import { type MutationRequest, parseRequest } from './request.js';
import type { Files, Spawn } from './sandbox.js';
import {
  type WorkerResult,
  type WorkerSeams,
  didBuildRunOutOfTime,
  retestTimeouts,
  runWorker,
} from './worker.js';

/**
What the runner reaches the machine through.
*/
export interface RunSeams {
  /**
  See `Spawn`: a timed-out command must be interrupted, not just killed.
  */
  readonly spawn: Spawn;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /**
  Where the runner says what it did, a line at a time.
  */
  readonly log: (line: string) => void;
  /**
  Defaults to the real file system.
  */
  readonly files?: Files;
  /**
  Milliseconds since the epoch. Defaults to `Date.now`.
  */
  readonly now?: () => number;
}

type Done = Extract<WorkerResult, { kind: 'done' }>;

type Failure = Exclude<WorkerResult, Done>;

type RunOutcome =
  Failure | { readonly kind: 'report'; report: MutationReport; row: LedgerRow };

/**
 * The workers that finished, or the failure the run ends with if any
 * worker had one: an error before a failed baseline, since an error says
 * nothing can be trusted.
 */
function settle(results: readonly WorkerResult[]): Done[] | Failure {
  const done: Done[] = [];
  const failures: Failure[] = [];
  for (const result of results) {
    if (result.kind === 'done') {
      done.push(result);
    } else {
      failures.push(result);
    }
  }
  return (
    failures.find((failure) => failure.kind === 'error') ??
    failures.at(0) ??
    done
  );
}

type Ran = Done['files'][number]['ran'][number];

/**
Every mutant the finished workers ran, with its verdict.
*/
function ranIn(done: readonly Done[]): Ran[] {
  return done.flatMap((result) => result.files).flatMap((file) => file.ran);
}

function timeoutsIn(ran: readonly Ran[]): number {
  return ran.filter((each) => each.outcome.status === 'Timeout').length;
}

/**
 * What running again did, beside what the first run found. Running again
 * replaces a mutant's verdict and keeps the mutant, so a mutant of `after`
 * is known by being the same one as in `before`.
 */
function rerunsOf(
  request: MutationRequest,
  before: readonly Ran[],
  after: readonly Ran[],
): Pick<LedgerRow, 'retested' | 'rescored' | 'rebuilt' | 'rebuiltAgain'> {
  const outOfTime = new Set(
    before
      .filter((each) => didBuildRunOutOfTime(each.outcome, request))
      .map((each) => each.mutant),
  );
  const rebuilt = after.filter((each) => outOfTime.has(each.mutant));
  const retested = timeoutsIn(before);
  return {
    retested,
    rescored: retested - timeoutsIn(after),
    rebuilt: rebuilt.length,
    rebuiltAgain: rebuilt.filter((each) => isUnbuilt(each.outcome)).length,
  };
}

async function runRequest(
  request: MutationRequest,
  seams: WorkerSeams,
): Promise<RunOutcome> {
  const started = seams.now();
  const plan = planRun(request, (file) =>
    seams.files.read(path.resolve(seams.cwd, file)),
  );
  if ('problem' in plan) {
    return { kind: 'error', detail: plan.problem };
  }
  const results = await Promise.all(
    plan.lanes.map((planned, worker) =>
      runWorker(seams, request, worker, planned),
    ),
  );
  const first = settle(results);
  if (!Array.isArray(first)) {
    return first;
  }
  // Every worker has finished: a mutant whose tests or build ran out of
  // time is now run again with nothing else of this run beside it, a
  // worker at a time.
  const done: Done[] = [];
  for (const [worker, result] of first.entries()) {
    const again = await retestTimeouts(seams, request, worker, result);
    if (again.kind !== 'done') {
      return again;
    }
    done.push(again);
  }
  const ran = new Map(
    done.flatMap((result) =>
      result.files.map((file): [string, Outcome[]] => [
        file.path,
        file.ran.map((each) => each.outcome),
      ]),
    ),
  );
  const report = buildReport(
    plan.files.map((file) => ({
      path: path.posix.join(request.packageRoot, file.path),
      source: file.source,
      results: resultsOf(file, ran.get(file.path)),
    })),
  );
  const row = ledgerRow(report, {
    at: new Date(started).toISOString(),
    packageRoot: request.packageRoot,
    workers: done.length,
    baselineBuildMs: Math.max(0, ...done.map((each) => each.baselineBuildMs)),
    baselineTestMs: Math.max(0, ...done.map((each) => each.baselineTestMs)),
    ...rerunsOf(request, ranIn(first), ranIn(done)),
    totalMs: seams.now() - started,
  });
  return { kind: 'report', report, row };
}

function summaryOf(row: LedgerRow): string {
  const seconds = (row.totalMs / 1000).toFixed(1);
  return (
    `swift-mutate: ${row.packageRoot}: ${String(row.mutants)} mutant(s): ` +
    `${String(row.killed)} killed, ${String(row.survived)} survived, ` +
    `${String(row.timeout)} timed out, ${String(row.compileError)} did ` +
    `not compile, ${String(row.buildTimeout)} did not build in time, ` +
    `${String(row.ignored)} ignored (${seconds} s)`
  );
}

/**
What was run again alone, a line for each kind there was any of.
*/
function rerunLines(row: LedgerRow): string[] {
  const { retested, rescored, rebuilt, rebuiltAgain } = row;
  return [
    ...(retested > 0
      ? [
          `swift-mutate: re-tested ${String(retested)} timed-out mutant(s) ` +
            `alone: ${String(retested - rescored)} timed out again (killed), ` +
            `${String(rescored)} re-scored.`,
        ]
      : []),
    ...(rebuilt > 0
      ? [
          `swift-mutate: built ${String(rebuilt)} mutant(s) whose build ran ` +
            `out of time once more, alone: ${String(rebuiltAgain)} ran out of ` +
            `time again (failing the gate), ` +
            `${String(rebuilt - rebuiltAgain)} re-scored.`,
        ]
      : []),
  ];
}

/**
 * Append the run's row to the ledger, if the request names one. A row that
 * cannot be written is said and fails nothing: the report is the verdict.
 */
function appendRow(
  request: MutationRequest,
  seams: WorkerSeams & Pick<RunSeams, 'log'>,
  row: LedgerRow,
): void {
  if (request.metricsPath === undefined) {
    return;
  }
  try {
    seams.files.append(
      path.resolve(seams.cwd, request.metricsPath),
      `${JSON.stringify(row)}\n`,
    );
  } catch (error) {
    seams.log(
      `swift-mutate: could not add the run to ${request.metricsPath}: ` +
        String(error),
    );
  }
}

async function run(
  args: readonly string[],
  seams: WorkerSeams & Pick<RunSeams, 'log'>,
): Promise<number> {
  const requestPath = requestPathIn(args);
  if (requestPath === undefined) {
    seams.log(USAGE);
    return EXIT_ERROR;
  }
  const text = seams.files.read(path.resolve(seams.cwd, requestPath));
  if (text === undefined) {
    seams.log(`swift-mutate: cannot read the request ${requestPath}`);
    return EXIT_ERROR;
  }
  const parsed = parseRequest(text);
  if ('problems' in parsed) {
    seams.log(`swift-mutate: ${requestPath} is not a request:`);
    for (const problem of parsed.problems) {
      seams.log(`  ${problem}`);
    }
    return EXIT_ERROR;
  }
  const { request } = parsed;
  const outcome = await runRequest(request, {
    ...seams,
    env:
      request.developerDir === undefined
        ? seams.env
        : { ...seams.env, DEVELOPER_DIR: request.developerDir },
  });
  if (outcome.kind !== 'report') {
    seams.log(`swift-mutate: ${outcome.detail}`);
    return outcome.kind === 'baseline-failed'
      ? EXIT_BASELINE_FAILED
      : EXIT_ERROR;
  }
  seams.files.write(
    path.resolve(seams.cwd, request.reportPath),
    `${JSON.stringify(outcome.report, undefined, 2)}\n`,
  );
  appendRow(request, seams, outcome.row);
  for (const line of rerunLines(outcome.row)) {
    seams.log(line);
  }
  seams.log(summaryOf(outcome.row));
  return EXIT_REPORTED;
}

/**
 * `swift-mutate --request <file>`. Answers the exit code: 0 when a report
 * was written, 2 when the package's baseline failed, 3 for anything else,
 * a thrown error included.
 */
export async function swiftMutate(
  args: readonly string[],
  seams: RunSeams,
): Promise<number> {
  try {
    return await run(args, {
      ...seams,
      files: seams.files ?? nodeFiles(),
      now: seams.now ?? Date.now,
    });
  } catch (error) {
    seams.log(`swift-mutate: ${String(error)}`);
    return EXIT_ERROR;
  }
}

export { EXIT_BASELINE_FAILED } from './cli.js';
export { isUnbuilt } from './report.js';
