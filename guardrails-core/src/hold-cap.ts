/**
How long one `guardrails lock` run, or one gate's mutation run, may hold the
gate lock (#421), and the watch that stops it there.

A holder that hangs -- a test stuck on a child that never exits -- holds the
machine-wide lock with nobody left to end it, and every gate on the machine
queues behind it. The cap ends such a hold. It is learnt from the command's
own past holds in the run log, so a long command that is legitimately long
keeps its time; a fixed cap (`mutationLock.maxHoldSeconds`, or `--max-hold`)
replaces what history says. A gate's mutation run learns from the gate's own
rows at its rung, since its holds are another history.

Pure: the run log is read, and the clock and timer kept, by the caller.
*/
import type { MutationLockConfig } from './config.js';
import {
  type GateRow,
  type LockRow,
  projectOf,
  type RunRow,
} from './run-log.js';
import { spreadOfSome } from './spread.js';

/**
The exit code of a `guardrails lock` run stopped at its cap: GNU `timeout`'s.
*/
export const HOLD_CAP_EXIT = 124;

/**
What starts the last line of a run stopped at its cap. `ship` classifies a
preflight on it, together with `HOLD_CAP_EXIT`, so it lives beside the cap.
*/
export const HOLD_CAP_MARKER =
  'guardrails lock: held the gate lock past its cap';

/**
Where a cap came from: `--max-hold`, `mutationLock.maxHoldSeconds`, the
command's past holds, or too few of them to learn from.
*/
type HoldCapBasis = 'flag' | 'config' | 'history' | 'no-history';

export interface HoldCap {
  ms: number;
  basis: HoldCapBasis;
  /**
  How many past holds the cap was learnt from; on a learnt cap only.
  */
  samples?: number;
  /**
  Their median hold; with three or more only.
  */
  medianMs?: number;
}

export interface HoldCapQuery {
  /**
  The clone the run belongs to: every lane of it shares one history.
  */
  project: string;
  commandHash: string;
  config: Pick<MutationLockConfig, 'maxHoldSeconds' | 'minHoldSeconds'>;
  /**
  `--max-hold`, which beats the config.
  */
  flagSeconds?: number | undefined;
}

/**
Fewer past holds than this give `NO_HISTORY_MS`, not the floor: a command
that runs longer than the floor would otherwise be stopped on every run and
never log a hold to learn from.
*/
const MIN_SAMPLES = 3;
const MAX_SAMPLES = 10;
const MEDIAN_FACTOR = 3;
const NO_HISTORY_MS = 60 * 60_000;
const MS_PER_SECOND = 1000;

/**
The cap for one run of `commandHash`, or `undefined` for none (a fixed cap
of 0).
*/
export function holdCapOf(
  rows: readonly RunRow[],
  query: HoldCapQuery,
): HoldCap | undefined {
  return capFrom(rows, query, (row) => isPastHold(row, query));
}

/**
Which gate runs a gate's mutation run learns its cap from (#421).
*/
export interface GateHoldCapQuery {
  project: string;
  /**
  The rung whose lock policy the run waits by: a local `verify` waits as
  push does, and learns from push.
  */
  rung: string;
  config: HoldCapQuery['config'];
}

/**
The cap for one gate's mutation run, or `undefined` for none: as
`holdCapOf`, but learnt from the gate rows of the same project at the same
rung, and never from a flag.
*/
export function gateHoldCapOf(
  rows: readonly RunRow[],
  query: GateHoldCapQuery,
): HoldCap | undefined {
  return capFrom(rows, query, (row) => isPastGateHold(row, query));
}

/**
A row that held the lock, for how long.
*/
type Held = (GateRow | LockRow) & { lock: { heldMs: number } };

/**
The fixed cap, `undefined` for a fixed 0; else the cap learnt from the rows
`isPast` keeps, oldest first: from the last `MAX_SAMPLES` of their holds,
or `NO_HISTORY_MS` with too few.
*/
function capFrom(
  rows: readonly RunRow[],
  query: Pick<HoldCapQuery, 'config' | 'flagSeconds'>,
  isPast: (row: RunRow) => row is Held,
): HoldCap | undefined {
  const fixed = fixedCapOf(query);
  if (fixed !== undefined) {
    return fixed.ms === 0 ? undefined : fixed;
  }
  const held = rows
    .filter(isPast)
    .slice(-MAX_SAMPLES)
    .map((row) => row.lock.heldMs);
  if (held.length < MIN_SAMPLES) {
    return { ms: NO_HISTORY_MS, basis: 'no-history', samples: held.length };
  }
  const { median } = spreadOfSome(held);
  return {
    ms: Math.max(
      query.config.minHoldSeconds * MS_PER_SECOND,
      MEDIAN_FACTOR * median,
    ),
    basis: 'history',
    samples: held.length,
    medianMs: median,
  };
}

/**
The flag's cap, else the config's, else `undefined` to learn one.
*/
function fixedCapOf(
  query: Pick<HoldCapQuery, 'config' | 'flagSeconds'>,
): HoldCap | undefined {
  if (query.flagSeconds !== undefined) {
    return { ms: query.flagSeconds * MS_PER_SECOND, basis: 'flag' };
  }
  const seconds = query.config.maxHoldSeconds;
  return seconds === undefined
    ? undefined
    : { ms: seconds * MS_PER_SECOND, basis: 'config' };
}

/**
A row of `project` that held the lock: every lane of a clone shares one
history.
*/
function hasHeldIn(row: GateRow | LockRow, project: string): row is Held {
  return projectOf(row) === project && row.lock !== undefined;
}

/**
A hold that went the whole way: the same command in the same project, run
under the lock, exiting 0.
*/
function isPastHold(row: RunRow, query: HoldCapQuery): row is Held {
  return (
    row.kind === 'lock' &&
    row.commandHash === query.commandHash &&
    row.outcome === 'ran' &&
    row.exitCode === 0 &&
    hasHeldIn(row, query.project)
  );
}

/**
A gate whose mutation run went the whole way. A pass or a block -- a block is
often its survivors -- but no run the gate stopped: one its hook budget cut,
which is a block only when something else blocked, or one stopped at its cap.
*/
const COMPLETED_GATES: ReadonlySet<string> = new Set(['pass', 'block']);

function isPastGateHold(row: RunRow, query: GateHoldCapQuery): row is Held {
  return (
    row.kind === 'gate' &&
    row.rung === query.rung &&
    COMPLETED_GATES.has(row.outcome) &&
    row.stryker?.overBudget !== 'run' &&
    hasHeldIn(row, query.project)
  );
}

const BASIS_TEXT: Readonly<Record<HoldCapBasis, (cap: HoldCap) => string>> = {
  flag: () => 'set by --max-hold',
  config: () => 'set by mutationLock.maxHoldSeconds',
  history: (cap) =>
    `${String(MEDIAN_FACTOR)}× the median of ${String(cap.samples)} recent ` +
    'holds, at least mutationLock.minHoldSeconds',
  'no-history': () =>
    `fewer than ${String(MIN_SAMPLES)} recent holds to learn from`,
};

/**
`1203s`: how a hold and a cap are said.
*/
export function secondsText(ms: number): string {
  return `${String(Math.round(ms / MS_PER_SECOND))}s`;
}

/**
`cap 1200s, 3× the median of 7 recent holds, …`: a cap, and where it came
from.
*/
export function capClause(cap: HoldCap): string {
  return `cap ${secondsText(cap.ms)}, ${BASIS_TEXT[cap.basis](cap)}`;
}

/**
The last line of a run stopped at its cap: the marker, then what was
stopped, after how long, and how to change the cap.
*/
export function holdCapLine(
  command: string,
  heldMs: number,
  cap: HoldCap,
): string {
  return (
    `${HOLD_CAP_MARKER}: stopped "${command}" after ${secondsText(heldMs)} ` +
    `(${capClause(cap)}; set ` +
    'mutationLock.maxHoldSeconds or --max-hold to change it). Its process ' +
    'group was stopped; the lock is free.'
  );
}

/**
How often a hold is checked against its cap.
*/
const HOLD_TICK_MS = 1000;

/**
What a hold is read from: when the lock was asked for, when it was taken,
if it has been yet, and the time now.
*/
interface Hold {
  /**
  When the lock was asked for: a taking recorded earlier is clamped to it.
  */
  since: number;
  acquiredAt: () => number | undefined;
  clock: () => number;
}

/**
Call `onExpire` once the lock has been held for `capMs`, checking every
`HOLD_TICK_MS`. The hold starts when `acquiredAt` first answers, so the wait
for the lock never counts. Returns the stop function; it stops the ticks
once, however often called.
*/
export function watchHold(
  input: Hold & {
    capMs: number;
    onExpire: () => void;
    every: (milliseconds: number, tick: () => void) => () => void;
  },
): () => void {
  let isWatching = true;
  const stopTicks = input.every(HOLD_TICK_MS, () => {
    // NaN, before the lock is taken, is never over the cap.
    const isOver = heldFor(input) >= input.capMs;
    if (!isWatching || !isOver) {
      return;
    }
    stop();
    input.onExpire();
  });
  function stop(): void {
    if (!isWatching) {
      return;
    }
    isWatching = false;
    stopTicks();
  }
  return stop;
}

/**
How long the lock has been held, NaN before it was taken. The taking is
clamped into `[since, now]`, as a start mark's mtime must be.
*/
export function heldFor(hold: Hold): number {
  // Not taken yet: NaN, which reaches no cap.
  const mark = hold.acquiredAt() ?? NaN;
  const now = hold.clock();
  return now - Math.min(Math.max(mark, hold.since), now);
}
