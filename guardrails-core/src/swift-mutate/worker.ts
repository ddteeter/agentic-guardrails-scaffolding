/**
 * One worker of the mutation loop (GR-15): its sandbox is synced, the
 * package is built and tested as it stands (the baseline), and then each
 * mutant is written into the sandbox, built, tested and taken back out.
 *
 * A worker's mutants run one after another, in one sandbox: the build is
 * incremental, which is what makes a mutant cost seconds.
 */

import { applyMutant } from './generate.js';
import { type Outcome, unbuiltReason } from './report.js';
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

/**
What a mutant that was built and tested came to, and how long that took.
*/
interface Verdict extends Outcome {
  readonly duration: number;
}

/**
One file a worker ran: each of its mutants with its verdict, in order.
*/
interface RanFile {
  /**
  Relative to the package.
  */
  readonly path: string;
  readonly source: string;
  readonly ran: readonly {
    readonly mutant: Mutant;
    readonly outcome: Verdict;
  }[];
}

export type WorkerResult =
  | {
      readonly kind: 'done';
      readonly baselineBuildMs: number;
      readonly baselineTestMs: number;
      /**
      What a mutant's tests were given, in milliseconds.
      */
      readonly testLimitMs: number;
      readonly files: readonly RanFile[];
    }
  /**
  The package does not build, or its tests do not pass, with no mutant in it.
  */
  | { readonly kind: 'baseline-failed'; readonly detail: string }
  | { readonly kind: 'error'; readonly detail: string };

/**
 * Why a mutant that timed out, and did not when it was run again alone,
 * has the verdict it has. The same words the TypeScript gate writes for
 * its own re-test (`verify/timeout-retest.ts`), so the report's reader
 * says the same thing of both; a test holds the two together.
 */
export const SWIFT_RETESTED_REASON =
  'it timed out in the full run but not when re-tested alone, so that ' +
  'timeout was the machine’s load, not this mutant';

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
 * `swift` with `args` in the sandbox's package, stopped at `limitMs`, timed.
 *
 * Throws when the command could not be started. Such a result reads as an
 * exit of 1, and a test run that exits 1 is a kill and a build that does a
 * compile error: under pressure for processes, mutants no test ever saw
 * would be counted caught, or dropped. The run ends instead.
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
  if (result.spawnFailed === true) {
    throw new Error(
      `could not start swift ${args.join(' ')}: ${result.stderr.trim()}. ` +
        `No verdict can be trusted from a run whose commands do not start.`,
    );
  }
  return { args, limitMs, result, ms: seams.now() - started };
}

function isOutOfTime(ran: Ran): boolean {
  return ran.result.timedOut === true;
}

function didNotPass(ran: Ran): boolean {
  return isOutOfTime(ran) || hasFailed(ran.result);
}

/**
What is said of a command that ran out of time.
*/
function outOfTime(args: readonly string[], limitMs: number): string {
  return `${['swift', ...args].join(' ')} did not finish in ${String(limitMs)} ms`;
}

/**
The command, and how it ended: `swift build --build-tests exited 1`.
*/
function ending(ran: Ran): string {
  if (isOutOfTime(ran)) {
    return outOfTime(ran.args, ran.limitMs);
  }
  const command = ['swift', ...ran.args].join(' ');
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
 * and a compiler that hangs has shown nothing about the tests. It is built
 * once more, alone, before it counts as anything (`retestTimeouts`).
 */
async function verdictOf(
  seams: WorkerSeams,
  request: MutationRequest,
  sandbox: Sandbox,
  testLimitMs: number,
): Promise<Verdict> {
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
What a worker runs a mutant in.
*/
interface Bench {
  readonly seams: WorkerSeams;
  readonly request: MutationRequest;
  readonly sandbox: Sandbox;
  readonly testLimitMs: number;
}

/**
 * Write `mutant` into the sandbox, build and test it, and take it back
 * out. `undefined` when it could not be taken back out.
 */
async function runMutant(
  bench: Bench,
  file: Pick<PlannedFile, 'path' | 'source'>,
  mutant: Mutant,
): Promise<Verdict | undefined> {
  const { seams, sandbox } = bench;
  writeSource(
    seams.files,
    sandbox,
    file.path,
    applyMutant(file.source, mutant),
  );
  const verdict = await verdictOf(
    seams,
    bench.request,
    sandbox,
    bench.testLimitMs,
  );
  return didRestoreSource(seams.files, sandbox, file.path, file.source)
    ? verdict
    : undefined;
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
  const bench = { seams, request, sandbox, testLimitMs };
  const files: RanFile[] = [];
  for (const file of planned) {
    const ran: RanFile['ran'][number][] = [];
    files.push({ path: file.path, source: file.source, ran });
    for (const mutant of file.mutants) {
      const outcome = await runMutant(bench, file, mutant);
      if (outcome === undefined) {
        return stuckMutant(sandbox, file.path);
      }
      ran.push({ mutant, outcome });
    }
  }
  return {
    kind: 'done',
    baselineBuildMs: baseline.buildMs,
    baselineTestMs: baseline.testMs,
    testLimitMs,
    files,
  };
}

type Done = Extract<WorkerResult, { kind: 'done' }>;

/**
 * True when `outcome` is a build that ran out of the request's time, in the
 * words `ending` gives it; only a `CompileError` is given them. Such a mutant
 * has shown nothing either way, about its tests or about whether it compiles.
 */
export function didBuildRunOutOfTime(
  outcome: Outcome,
  request: MutationRequest,
): boolean {
  return outcome.statusReason === outOfTime(BUILD, request.buildTimeoutMs);
}

/**
True for a mutant that is run once more, alone: its tests or its build ran out of time.
*/
function isRunAgain(outcome: Outcome, request: MutationRequest): boolean {
  return outcome.status === 'Timeout' || didBuildRunOutOfTime(outcome, request);
}

/**
 * What a mutant that ran out of time, and was run again alone, comes to.
 *
 * A build out of time the second time too is unbuilt (`unbuiltReason`): not
 * a kill and not a compile error, but a mutant no test ever ran against,
 * which the analyzer fails the gate on. Tests out of time twice stay a
 * timeout. Anything else is what the second run found, which is the one
 * made without the first run's load.
 */
function retested(
  first: Verdict,
  second: Verdict,
  request: MutationRequest,
): Verdict {
  const duration = first.duration + second.duration;
  if (didBuildRunOutOfTime(second, request)) {
    return {
      status: 'CompileError',
      statusReason: unbuiltReason(request.buildTimeoutMs),
      duration,
    };
  }
  return first.status === 'Timeout' && second.status === 'Timeout'
    ? {
        status: 'Timeout',
        statusReason: `${String(first.statusReason)}, and again when re-tested alone`,
        duration,
      }
    : {
        status: second.status,
        statusReason: second.statusReason ?? SWIFT_RETESTED_REASON,
        duration,
      };
}

/**
 * `file` with each of its mutants that ran out of time run once more;
 * `undefined` when one could not be taken back out of the sandbox.
 */
async function retestFile(
  bench: Bench,
  file: RanFile,
): Promise<RanFile | undefined> {
  const ran: RanFile['ran'][number][] = [];
  for (const each of file.ran) {
    const second = isRunAgain(each.outcome, bench.request)
      ? await runMutant(bench, file, each.mutant)
      : each.outcome;
    if (second === undefined) {
      return undefined;
    }
    ran.push(
      second === each.outcome
        ? each
        : {
            mutant: each.mutant,
            outcome: retested(each.outcome, second, bench.request),
          },
    );
  }
  return { ...file, ran };
}

/**
 * Run each of a finished worker's mutants that ran out of time once more,
 * in its own sandbox, and answer the worker's result with their verdicts
 * replaced.
 *
 * A timeout counts as a kill, and a run slowed by the machine's load can
 * time out on a mutant the tests do not catch. So a timeout is believed
 * only when it happens twice, the second time with nothing else running:
 * the caller runs this after every worker has finished, one worker at a
 * time. The limit is the one the worker's own baseline set.
 *
 * A build out of time is run again for the same reason the other way
 * round: dropped as a compile error, a mutant the load kept from building
 * is a mutant nobody tested (the Swift pack design, Owner decisions 23).
 */
export async function retestTimeouts(
  seams: WorkerSeams,
  request: MutationRequest,
  worker: number,
  done: Done,
): Promise<WorkerResult> {
  const sandbox = sandboxFor(request, seams.cwd, worker);
  const bench = { seams, request, sandbox, testLimitMs: done.testLimitMs };
  const files: RanFile[] = [];
  for (const file of done.files) {
    const again = await retestFile(bench, file);
    if (again === undefined) {
      return stuckMutant(sandbox, file.path);
    }
    files.push(again);
  }
  return { ...done, files };
}
