/**
 * One worker of the mutation loop (GR-15): its sandbox is synced, the
 * package is built and tested as it stands (the baseline), and then each
 * mutant is written into the sandbox, built, tested and taken back out.
 *
 * A worker's mutants run one after another, in one sandbox: the build is
 * incremental, which is what makes a mutant cost seconds.
 */

import { applyMutant } from './generate.js';
import type { Outcome } from './report.js';
import type { MutationRequest } from './request.js';
import {
  type Files,
  type Sandbox,
  type SpawnContext,
  type SpawnResult,
  didRestoreSource,
  hasFailed,
  killLeftovers,
  sandboxFor,
  syncSandbox,
  writeSource,
} from './sandbox.js';
import type { Mutant } from './types.js';

/**
One file's mutants to run, in order. None of them is `Ignored`.
*/
export interface PlannedFile {
  /**
  Relative to the package.
  */
  readonly path: string;
  readonly source: string;
  readonly mutants: readonly Mutant[];
}

export type WorkerResult =
  | {
      readonly kind: 'done';
      readonly baselineBuildMs: number;
      readonly baselineTestMs: number;
      /**
      Each file's outcomes, by its path, in the order of its mutants.
      */
      readonly outcomes: ReadonlyMap<string, readonly Outcome[]>;
    }
  /**
  The package does not build, or its tests do not pass, with no mutant in it.
  */
  | { readonly kind: 'baseline-failed'; readonly detail: string }
  | { readonly kind: 'error'; readonly detail: string };

export interface WorkerSeams extends SpawnContext {
  readonly files: Files;
  /**
  Milliseconds, from any fixed point.
  */
  readonly now: () => number;
}

const BUILD = ['build', '--build-tests'];

function testArguments(request: MutationRequest): string[] {
  return [
    'test',
    '--skip-build',
    ...request.testFilter.flatMap((name) => ['--filter', name]),
  ];
}

/**
How many lines of a failed baseline's output are passed on.
*/
const TAIL_LINES = 20;

function linesOf(result: SpawnResult): string[] {
  return `${result.stdout}\n${result.stderr}`
    .split('\n')
    .filter((line) => line.trim() !== '');
}

interface Ran {
  readonly args: readonly string[];
  readonly limitMs: number;
  readonly result: SpawnResult;
  readonly ms: number;
}

/**
`swift` with `args` in the sandbox's package, stopped at `limitMs`, timed.
*/
async function swift(
  seams: WorkerSeams,
  sandbox: Sandbox,
  args: string[],
  limitMs: number,
): Promise<Ran> {
  const started = seams.now();
  const result = await seams.spawn('swift', args, {
    cwd: sandbox.packageDirectory,
    env: seams.env,
    timeoutMs: limitMs,
  });
  return { args, limitMs, result, ms: seams.now() - started };
}

function isOutOfTime(ran: Ran): boolean {
  return ran.result.timedOut === true;
}

function didNotPass(ran: Ran): boolean {
  return isOutOfTime(ran) || hasFailed(ran.result);
}

/**
The command, and how it ended: `swift build --build-tests exited 1`.
*/
function ending(ran: Ran): string {
  const command = ['swift', ...ran.args].join(' ');
  if (isOutOfTime(ran)) {
    return `${command} did not finish in ${String(ran.limitMs)} ms`;
  }
  const { signal, code } = ran.result;
  return signal === undefined
    ? `${command} exited ${String(code)}`
    : `${command} was ended by ${signal}`;
}

function baselineFailure(what: string, ran: Ran): WorkerResult {
  const tail = linesOf(ran.result).slice(-TAIL_LINES).join('\n');
  return {
    kind: 'baseline-failed',
    detail: `${what} before any mutant (${ending(ran)}):\n${tail}`,
  };
}

/**
 * Why a mutant did not build: that the build ran out of time, else the
 * compiler's first error from `error:` on (what precedes it is a path in
 * the sandbox), else how the build ended.
 */
function buildFailure(build: Ran): string {
  const error = isOutOfTime(build)
    ? undefined
    : linesOf(build.result).find((line) => line.includes('error:'));
  return error === undefined
    ? ending(build)
    : error.slice(error.indexOf('error:')).trim();
}

/**
 * What the mutant now in the sandbox comes to. A build that runs out of
 * time is a compile error and not a timeout: a timeout counts as killed,
 * and a compiler that hangs has shown nothing about the tests.
 */
async function verdictOf(
  seams: WorkerSeams,
  request: MutationRequest,
  sandbox: Sandbox,
  testLimitMs: number,
): Promise<Outcome> {
  const build = await swift(seams, sandbox, BUILD, request.buildTimeoutMs);
  if (didNotPass(build)) {
    return {
      status: 'CompileError',
      statusReason: buildFailure(build),
      duration: build.ms,
    };
  }
  const test = await swift(seams, sandbox, testArguments(request), testLimitMs);
  const duration = build.ms + test.ms;
  if (isOutOfTime(test)) {
    await killLeftovers(seams, sandbox);
    return {
      status: 'Timeout',
      statusReason: `the tests did not finish in ${String(testLimitMs)} ms`,
      duration,
    };
  }
  return { status: hasFailed(test.result) ? 'Killed' : 'Survived', duration };
}

interface Baseline {
  readonly buildMs: number;
  readonly testMs: number;
}

/**
 * Build and test the package as it stands. The test run is held to the
 * build's limit: a baseline with no limit could hang for ever.
 */
async function baselineOf(
  seams: WorkerSeams,
  request: MutationRequest,
  sandbox: Sandbox,
): Promise<Baseline | WorkerResult> {
  const build = await swift(seams, sandbox, BUILD, request.buildTimeoutMs);
  if (didNotPass(build)) {
    return baselineFailure('the package does not build', build);
  }
  const test = await swift(
    seams,
    sandbox,
    testArguments(request),
    request.buildTimeoutMs,
  );
  return didNotPass(test)
    ? baselineFailure('the tests of the package do not pass', test)
    : { buildMs: build.ms, testMs: test.ms };
}

function stuckMutant(sandbox: Sandbox, file: string): WorkerResult {
  return {
    kind: 'error',
    detail:
      `could not put ${file} back in the sandbox after a mutant ` +
      `(${sandbox.packageDirectory}/${file} is not the original); every ` +
      'later verdict from that sandbox would be about some other source',
  };
}

/**
 * Run `planned` in worker `worker`'s sandbox. A mutant's tests may take the
 * baseline's time, times the request's factor, plus its allowance.
 */
export async function runWorker(
  seams: WorkerSeams,
  request: MutationRequest,
  worker: number,
  planned: readonly PlannedFile[],
): Promise<WorkerResult> {
  const sandbox = sandboxFor(request, seams.cwd, worker);
  const problem = await syncSandbox(
    { ...seams, makeDirectory: seams.files.makeDirectory },
    request,
    sandbox,
  );
  if (problem !== undefined) {
    return { kind: 'error', detail: problem };
  }
  const baseline = await baselineOf(seams, request, sandbox);
  if ('kind' in baseline) {
    return baseline;
  }
  const testLimitMs = Math.ceil(
    baseline.testMs * request.timeoutFactor + request.timeoutMs,
  );
  const outcomes = new Map<string, Outcome[]>();
  for (const file of planned) {
    const ofFile: Outcome[] = [];
    outcomes.set(file.path, ofFile);
    for (const mutant of file.mutants) {
      writeSource(
        seams.files,
        sandbox,
        file.path,
        applyMutant(file.source, mutant),
      );
      ofFile.push(await verdictOf(seams, request, sandbox, testLimitMs));
      if (!didRestoreSource(seams.files, sandbox, file.path, file.source)) {
        return stuckMutant(sandbox, file.path);
      }
    }
  }
  return {
    kind: 'done',
    baselineBuildMs: baseline.buildMs,
    baselineTestMs: baseline.testMs,
    outcomes,
  };
}
