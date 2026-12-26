/**
The gate's rows in the machine-wide run log (#176).

A gate records when it started and how loaded the machine was, collects
the stryker run's record from `runVerify`, and appends one row when it
finishes: every rung, every run, a stop turn with nothing to mutate and a
cached one included (#284). Most stop turns are those, and a log without
them could not say what share of turns checked anything. Each row says
what the gate checked: whether it was cached, the analyzers it ran and
skipped, the commit it ran on and the size of its change set. Nothing here
can fail a gate: a log that cannot be written is one line on stderr.
*/
import { availableParallelism } from 'node:os';
import path from 'node:path';

import { headOf } from './diff-stat.js';
import type { Exec } from './exec.js';
import { gateHoldCapOf } from './hold-cap.js';
import type { HoldCapReader } from './mutation-lock.js';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

import {
  type AnalyzersPart,
  appendRun,
  type ClonesPart,
  type DiffPart,
  type GateRow,
  type LockRow,
  parseRuns,
  type RunRow,
  type ShipRow,
  type MachineSample,
  runLogPath,
  sampleMachine,
} from './run-log.js';
import type { MutationRunRecord } from './verify/mutation-run.js';

export interface RunStart {
  startedAt: string;
  machine: MachineSample;
}

export interface RunClock {
  now: () => Date;
  sample: () => MachineSample;
  cores: () => number;
}

const SYSTEM_CLOCK: RunClock = {
  now: () => new Date(),
  sample: () => sampleMachine(),
  cores: availableParallelism,
};

export function startRun(clock: RunClock = SYSTEM_CLOCK): RunStart {
  return { startedAt: clock.now().toISOString(), machine: clock.sample() };
}

/**
The machine part of a row: the run's start sample and one taken now.
*/
function machineSpan(
  clock: RunClock,
  start: RunStart,
  concurrency: string,
): NonNullable<GateRow['machine']> {
  return {
    cores: clock.cores(),
    concurrency,
    start: start.machine,
    end: clock.sample(),
  };
}

/**
Append `row` to the log at `file`; a write that fails is one line on `warn`.
*/
function writeRow(
  file: string,
  row: GateRow | LockRow | ShipRow,
  warn: (line: string) => void,
): void {
  const error = appendRun(file, row);
  if (error !== undefined) {
    warn(`guardrails: could not write the run log (${error}).`);
  }
}

/**
What a gate checked (#284), for its row: each part absent when the gate
could not say.
*/
export interface GateChecked {
  /**
  The gate answered from a remembered pass and ran nothing.
  */
  cached?: boolean | undefined;
  /**
  Absent on a cached run, which ran none.
  */
  analyzers?: AnalyzersPart | undefined;
  diff?: DiffPart | undefined;
  /**
  Absent unless the clone evidence check had a recorded group to check.
  */
  clones?: ClonesPart | undefined;
}

export interface GateRunInput {
  /**
  The gate lock's path; no lock, no machine-wide log to write to.
  */
  lockPath: string | undefined;
  repoRoot: string;
  exec: Exec;
  rung: string;
  start: RunStart;
  mutationRun: MutationRunRecord | undefined;
  isBlocked: boolean;
  checked: GateChecked;
  /**
  `GUARDRAILS_SHIP_ID` and the like.
  */
  environment: Readonly<Record<string, string | undefined>>;
  warn: (line: string) => void;
  clock?: RunClock;
}

/**
What the gate amounted to: a block or a pass, or -- when stryker never got
the lock -- a timeout (blocking) or a deferral (passing). A pass whose
stryker run its hook budget cut or never started is `over-budget` (#317);
a block is a block whatever its budget did. A gate whose stryker run held
the lock past its cap is `hold-capped`, block or not (#421): a capped push
always blocks, and no gate that was stopped may teach the cap a hold.
*/
function outcomeOf(
  mutationRun: MutationRunRecord | undefined,
  isBlocked: boolean,
): string {
  if (mutationRun?.capMs !== undefined) {
    return 'hold-capped';
  }
  if (mutationRun?.stryker.overBudget !== undefined) {
    return isBlocked ? 'block' : 'over-budget';
  }
  if (mutationRun?.didRun === false) {
    return isBlocked ? 'lock-timeout' : 'defer';
  }
  return isBlocked ? 'block' : 'pass';
}

export async function branchOf(
  exec: Exec,
  repoRoot: string,
): Promise<string | undefined> {
  const head = await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot,
  });
  const branch = head.stdout.trim();
  return branch !== '' && head.code === 0 ? branch : undefined;
}

/**
The clone a git common directory belongs to: the folder holding `.git`,
or the directory's own name less a trailing `.git` -- a bare repository's
`foo.git`, a submodule's `.git/modules/lib`.
*/
function cloneNameOf(commonDirectory: string): string {
  const base = path.basename(commonDirectory);
  if (base === '.git') {
    return path.basename(path.dirname(commonDirectory));
  }
  return base.endsWith('.git') ? base.slice(0, -'.git'.length) : base;
}

/**
The project a checkout belongs to (#236): one name for every worktree of a
clone, where the folder name differs per lane. Always a basename, never a
path; the folder's own name when git cannot say.
*/
export async function projectName(
  exec: Exec,
  repoRoot: string,
): Promise<string> {
  const result = await exec('git', ['rev-parse', '--git-common-dir'], {
    cwd: repoRoot,
  });
  // An empty answer resolves to `repoRoot` itself, and so to its name.
  const name =
    result.code === 0
      ? cloneNameOf(path.resolve(repoRoot, result.stdout.trim()))
      : '';
  return name === '' ? path.basename(repoRoot) : name;
}

/**
What every gate row opens with, finished or abandoned (#317): its finish is
read from `clock` now.
*/
function gateRowHead(
  gate: Pick<PendingGate, 'rung' | 'repoRoot' | 'start'>,
  environment: Readonly<Record<string, string | undefined>>,
  clock: RunClock,
): Pick<
  GateRow,
  'v' | 'kind' | 'rung' | 'repo' | 'ship' | 'startedAt' | 'finishedAt'
> {
  const ship = environment.GUARDRAILS_SHIP_ID;
  return {
    v: 1,
    kind: 'gate',
    rung: gate.rung,
    repo: path.basename(gate.repoRoot),
    ship: ship === '' ? undefined : ship,
    startedAt: gate.start.startedAt,
    finishedAt: clock.now().toISOString(),
  };
}

/**
Append this gate's row: every gate has one, when there is a lock to log beside.
*/
export async function logGateRun(input: GateRunInput): Promise<void> {
  const { lockPath, mutationRun, checked } = input;
  if (lockPath === undefined) {
    return;
  }
  const clock = input.clock ?? SYSTEM_CLOCK;
  const project = await projectName(input.exec, input.repoRoot);
  const branch = await branchOf(input.exec, input.repoRoot);
  const row: GateRow = {
    ...gateRowHead(input, input.environment, clock),
    project,
    branch,
    outcome: outcomeOf(mutationRun, input.isBlocked),
    ...(mutationRun?.lock !== undefined && { lock: mutationRun.lock }),
    ...(mutationRun !== undefined && { stryker: mutationRun.stryker }),
    // Each left undefined is left out of the line by `JSON.stringify`.
    cached: checked.cached,
    head: await headOf(input.exec, input.repoRoot),
    diff: checked.diff,
    analyzers: checked.analyzers,
    clones: checked.clones,
    capMs: mutationRun?.capMs,
    machine: machineSpan(
      clock,
      input.start,
      mutationRun?.concurrency ?? 'default',
    ),
  };
  writeRow(runLogPath(lockPath), row, input.warn);
}

/**
The part of a gate's row known as it starts, kept while it runs (#317).
*/
export interface PendingGate {
  lockPath: string | undefined;
  repoRoot: string;
  rung: string;
  start: RunStart;
}

/**
The gate running in this process, until it ends. Module state, as the
gate phase is: one gate per hook process, and the hook deadline that
abandons it has no other handle on it.
*/
const pending = new Map<'gate', PendingGate>();

/**
Note the gate starting now, for a row should it be abandoned.
*/
export function beginPendingGate(gate: PendingGate): void {
  pending.set('gate', gate);
}

/**
`gate` ended on its own: it writes its own row. Only that gate is
forgotten, so one abandoned earlier and still winding down cannot take a
later gate's place with it.
*/
export function endPendingGate(gate: PendingGate): void {
  if (pending.get('gate') === gate) {
    pending.clear();
  }
}

/**
Append the row of the gate this process is abandoning at its hook
deadline (#317): `abandoned`, with the phase it was in. Synchronous, as
`logLockRun` is, because the process ends straight after. The branch, the
project and HEAD are left out: asking git for them is what there is no
time left for. Written once; nothing without a gate pending or a lock.
*/
export function logAbandonedGate(input: {
  phase: string | undefined;
  environment: Readonly<Record<string, string | undefined>>;
  warn: (line: string) => void;
  clock?: RunClock | undefined;
}): void {
  const gate = pending.get('gate');
  pending.clear();
  if (gate?.lockPath === undefined) {
    return;
  }
  const clock = input.clock ?? SYSTEM_CLOCK;
  const row: GateRow = {
    ...gateRowHead(gate, input.environment, clock),
    outcome: 'abandoned',
    phase: input.phase,
    machine: machineSpan(clock, gate.start, 'default'),
  };
  writeRow(runLogPath(gate.lockPath), row, input.warn);
}

/**
What a `guardrails lock` run (#201) amounted to: the `LockRow` fields that
are its own, with the base and machine parts left to `logLockRun`.
*/
export type LockRunResult = Pick<
  LockRow,
  | 'command'
  | 'commandHash'
  | 'exitCode'
  | 'signal'
  | 'outcome'
  | 'lock'
  | 'capMs'
>;

export interface LockRunInput {
  lockPath: string;
  repoRoot: string;
  /**
  Read before the run, so a run killed by a signal can still be logged
  synchronously on its way out.
  */
  branch: string | undefined;
  /**
  `projectName`'s answer, read before the run for the same reason.
  */
  project: string;
  start: RunStart;
  run: LockRunResult;
  environment: Readonly<Record<string, string | undefined>>;
  warn: (line: string) => void;
  clock?: RunClock | undefined;
}

/**
Append a `guardrails lock` run's row. Synchronous, so the signal handler of
a run being killed can write it before the process exits.
*/
export function logLockRun(input: LockRunInput): void {
  const clock = input.clock ?? SYSTEM_CLOCK;
  const ship = input.environment.GUARDRAILS_SHIP_ID;
  const row: LockRow = {
    v: 1,
    kind: 'lock',
    repo: path.basename(input.repoRoot),
    project: input.project,
    branch: input.branch,
    ship: ship === '' ? undefined : ship,
    startedAt: input.start.startedAt,
    finishedAt: clock.now().toISOString(),
    ...input.run,
    machine: machineSpan(clock, input.start, 'default'),
  };
  writeRow(runLogPath(input.lockPath), row, input.warn);
}

export interface ShipRunInput {
  lockPath: string | undefined;
  repoRoot: string;
  /**
  `projectName`'s answer: the writer is synchronous.
  */
  project: string;
  shipId: string;
  /**
  `runLogSize` when the ship started: its gates' rows can only follow it,
  so the rows before it -- the machine's whole history -- are never read.
  0, the default, reads the whole log.
  */
  logOffset?: number | undefined;
  start: RunStart;
  status: { state: string; branch: string; pr: number | null };
  pushMs: number | undefined;
  ciMs: number | undefined;
  warn: (line: string) => void;
  clock?: RunClock | undefined;
}

/**
The run log beside `lockPath` in bytes, 0 when there is none yet or no
lock: where a ship starting now finds the rows written after it
(`logOffset`).
*/
export function runLogSize(lockPath: string | undefined): number {
  if (lockPath === undefined) {
    return 0;
  }
  try {
    return statSync(runLogPath(lockPath)).size;
  } catch {
    return 0;
  }
}

/**
The log's text from byte `offset` on -- or all of it, when it is shorter
than `offset`, as a log replaced since is. `undefined` when it cannot be
read, whether it fails to open or opens and fails on the read (a directory
in its place does): the caller degrades, it does not throw. Rows are
appended whole, so `offset` falls between two.
*/
export function readRunLogFrom(
  file: string,
  offset: number,
): string | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const { size } = fstatSync(descriptor);
    const start = size < offset ? 0 : offset;
    const buffer = Buffer.alloc(size - start);
    readSync(descriptor, buffer, 0, buffer.length, start);
    return buffer.toString('utf8');
  } catch {
    // A read that fails degrades as a failed open does, below. The catch
    // holds no statement so that it is not a mutant no test can kill: an
    // emptied `return undefined` here returns undefined all the same.
  } finally {
    closeSync(descriptor);
  }
  return undefined;
}

/**
How much of the end of the run log `recentRuns` reads: the log is
machine-wide and never trimmed. 1 MiB held less than a day of a busy machine,
too few push gates to learn a cap from (#453); this held eleven days of it,
read in about 60 ms.
*/
const RECENT_BYTES = 16 * 1024 * 1024;

/**
The rows at the end of the run log beside `lockPath`, oldest first: the
last `bytes` of it, less the row the window cuts. None when there is no log.
*/
export function recentRuns(lockPath: string, bytes = RECENT_BYTES): RunRow[] {
  const offset = Math.max(0, runLogSize(lockPath) - bytes);
  return parseRuns(readRunLogFrom(runLogPath(lockPath), offset) ?? '');
}

/**
How a gate in `repoRoot` reads the hold cap of its mutation run (#421):
learnt from this project's gate rows at the run's rung, in the log beside
the lock, read from its tail.
*/
export function gateHoldCapReader(exec: Exec, repoRoot: string): HoldCapReader {
  return async (lock, rung) =>
    gateHoldCapOf(recentRuns(lock.path), {
      project: await projectName(exec, repoRoot),
      rung,
      config: lock.config,
    });
}

/**
How long this ship's gates took, together: every gate row stamped with its
id -- the gate ship runs before the push, and the hook's, which is quick
when it finds that gate's pass and runs in full when it does not (#204).
`undefined` when no gate wrote a row (no stryker lock, an older hook, a
ship that never reached a gate). Only the rows from `offset` on are read:
the log is machine-wide and never trimmed.
*/
function gateMsOf(
  file: string,
  shipId: string,
  offset: number,
): number | undefined {
  const text = readRunLogFrom(file, offset);
  if (text === undefined) {
    return undefined;
  }
  const times = parseRuns(text)
    .filter((row) => row.kind === 'gate' && row.ship === shipId)
    .map((gate) => Date.parse(gate.finishedAt) - Date.parse(gate.startedAt));
  return times.length === 0
    ? undefined
    : times.reduce((total, ms) => total + ms, 0);
}

/**
Append a ship's row, with its gate's time read back from the gate's row.
*/
export function logShipRun(input: ShipRunInput): void {
  const { lockPath } = input;
  if (lockPath === undefined) {
    return;
  }
  const clock = input.clock ?? SYSTEM_CLOCK;
  const file = runLogPath(lockPath);
  const row: ShipRow = {
    v: 1,
    kind: 'ship',
    repo: path.basename(input.repoRoot),
    project: input.project,
    branch: input.status.branch,
    ship: input.shipId,
    startedAt: input.start.startedAt,
    finishedAt: clock.now().toISOString(),
    pr: input.status.pr,
    state: input.status.state,
    pushMs: input.pushMs ?? 0,
    gateMs: gateMsOf(file, input.shipId, input.logOffset ?? 0),
    ciMs: input.ciMs,
    machine: machineSpan(clock, input.start, 'default'),
  };
  writeRow(file, row, input.warn);
}
