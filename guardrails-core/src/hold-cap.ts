/**
How long one `guardrails lock` run may hold the gate lock (#421).

A holder that hangs -- a test stuck on a child that never exits -- holds the
machine-wide lock with nobody left to end it, and every gate on the machine
queues behind it. The cap ends such a hold. It is learnt from the command's
own past holds in the run log, so a long command that is legitimately long
keeps its time; a fixed cap (`mutationLock.maxHoldSeconds`, or `--max-hold`)
replaces what history says.

Pure: the run log is read by the caller.
*/
import type { MutationLockConfig } from './config.js';
import { projectOf, type LockRow, type RunRow } from './run-log.js';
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
  const fixed = fixedCapOf(query);
  if (fixed !== undefined) {
    return fixed.ms === 0 ? undefined : fixed;
  }
  const held = rows
    .filter((row) => isPastHold(row, query))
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
function fixedCapOf(query: HoldCapQuery): HoldCap | undefined {
  if (query.flagSeconds !== undefined) {
    return { ms: query.flagSeconds * MS_PER_SECOND, basis: 'flag' };
  }
  const seconds = query.config.maxHoldSeconds;
  return seconds === undefined
    ? undefined
    : { ms: seconds * MS_PER_SECOND, basis: 'config' };
}

type HeldRow = LockRow & { lock: NonNullable<LockRow['lock']> };

/**
A hold that went the whole way: the same command in the same project, run
under the lock, exiting 0.
*/
function isPastHold(row: RunRow, query: HoldCapQuery): row is HeldRow {
  return (
    row.kind === 'lock' &&
    projectOf(row) === query.project &&
    row.commandHash === query.commandHash &&
    row.outcome === 'ran' &&
    row.exitCode === 0 &&
    row.lock !== undefined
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

function secondsText(ms: number): string {
  return `${String(Math.round(ms / MS_PER_SECOND))}s`;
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
    `(cap ${secondsText(cap.ms)}, ${BASIS_TEXT[cap.basis](cap)}; set ` +
    'mutationLock.maxHoldSeconds or --max-hold to change it). Its process ' +
    'group was stopped; the lock is free.'
  );
}
