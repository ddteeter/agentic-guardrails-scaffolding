import { describe, expect, it } from 'vitest';

import {
  HOLD_CAP_MARKER,
  holdCapLine,
  holdCapOf,
  type HoldCapQuery,
} from '../src/hold-cap.js';
import type { LockRow, RunRow } from '../src/run-log.js';

const MINUTE = 60_000;

/**
A successful hold of `heldMs` by the command `hash`, in project `app`.
*/
function hold(heldMs: number, over: Partial<LockRow> = {}): LockRow {
  return {
    v: 1,
    kind: 'lock',
    repo: 'app',
    project: 'app',
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:10:00.000Z',
    command: 'npm',
    commandHash: 'hash',
    exitCode: 0,
    outcome: 'ran',
    lock: { queuedMs: 0, heldMs, depthOnArrival: 0 },
    ...over,
  };
}

const query: HoldCapQuery = {
  project: 'app',
  commandHash: 'hash',
  config: { minHoldSeconds: 1200 },
};

describe('holdCapOf', () => {
  it('caps at three times the median hold, when that is above the floor', () => {
    const rows = [hold(10 * MINUTE), hold(12 * MINUTE), hold(30 * MINUTE)];
    expect(holdCapOf(rows, query)).toEqual({
      ms: 36 * MINUTE,
      basis: 'history',
      samples: 3,
      medianMs: 12 * MINUTE,
    });
  });

  it('keeps to the floor for short holds', () => {
    const rows = [hold(MINUTE), hold(MINUTE), hold(2 * MINUTE)];
    expect(holdCapOf(rows, query)).toMatchObject({
      ms: 20 * MINUTE,
      basis: 'history',
      medianMs: MINUTE,
    });
  });

  it('gives 60 minutes, not the floor, with fewer than three holds', () => {
    const rows = [hold(30 * MINUTE), hold(30 * MINUTE)];
    expect(holdCapOf(rows, query)).toEqual({
      ms: 60 * MINUTE,
      basis: 'no-history',
      samples: 2,
    });
  });

  it('counts only successful holds of the same command in the same project', () => {
    const others: RunRow[] = [
      hold(30 * MINUTE, { outcome: 'hold-capped' }),
      hold(30 * MINUTE, { exitCode: 1 }),
      hold(30 * MINUTE, { commandHash: 'other' }),
      hold(30 * MINUTE, { project: 'elsewhere' }),
      hold(30 * MINUTE, { outcome: 'unserialized', lock: undefined }),
      hold(30 * MINUTE, { lock: undefined }),
    ];
    expect(holdCapOf([...others, hold(MINUTE)], query)).toMatchObject({
      basis: 'no-history',
      samples: 1,
    });
  });

  it('learns only from guardrails lock runs, whatever else a row carries', () => {
    // A gate row that ran the same command under the lock, as a gate's own
    // stryker does: its holds are another history (#421, ruling 2).
    const asGate = { kind: 'gate', rung: 'push' } as const;
    const gateRows: RunRow[] = [1, 2, 3].map(() => ({
      ...hold(30 * MINUTE),
      ...asGate,
    }));
    expect(holdCapOf([...gateRows, hold(MINUTE)], query)).toMatchObject({
      basis: 'no-history',
      samples: 1,
    });
  });

  it('counts the holds of every lane of the project', () => {
    const rows = [
      hold(10 * MINUTE, { repo: 'app-lane-1' }),
      hold(10 * MINUTE, { repo: 'app-lane-2' }),
      hold(10 * MINUTE, { repo: 'app', project: undefined }),
    ];
    expect(holdCapOf(rows, query)).toMatchObject({
      ms: 30 * MINUTE,
      samples: 3,
    });
  });

  it('learns from the last ten holds only', () => {
    const old = Array.from({ length: 5 }, () => hold(100 * MINUTE));
    const recent = Array.from({ length: 10 }, () => hold(10 * MINUTE));
    expect(holdCapOf([...old, ...recent], query)).toMatchObject({
      ms: 30 * MINUTE,
      samples: 10,
    });
  });

  it('takes mutationLock.maxHoldSeconds over history', () => {
    const rows = [hold(MINUTE), hold(MINUTE), hold(MINUTE)];
    expect(
      holdCapOf(rows, {
        ...query,
        config: { maxHoldSeconds: 90, minHoldSeconds: 1200 },
      }),
    ).toEqual({ ms: 90_000, basis: 'config' });
  });

  it('takes --max-hold over the config', () => {
    expect(
      holdCapOf([], {
        ...query,
        config: { maxHoldSeconds: 90, minHoldSeconds: 1200 },
        flagSeconds: 5,
      }),
    ).toEqual({ ms: 5000, basis: 'flag' });
  });

  it('caps nothing at 0, from the flag or the config', () => {
    expect(holdCapOf([], { ...query, flagSeconds: 0 })).toBeUndefined();
    expect(
      holdCapOf([], {
        ...query,
        config: { maxHoldSeconds: 0, minHoldSeconds: 1200 },
      }),
    ).toBeUndefined();
  });

  it('lets the flag cap a run the config leaves uncapped', () => {
    expect(
      holdCapOf([], {
        ...query,
        config: { maxHoldSeconds: 0, minHoldSeconds: 1200 },
        flagSeconds: 7,
      }),
    ).toEqual({ ms: 7000, basis: 'flag' });
  });
});

describe('holdCapLine', () => {
  it('names the command, the time held, the cap and where it came from', () => {
    expect(
      holdCapLine('sh', 1_203_400, {
        ms: 1_200_000,
        basis: 'history',
        samples: 7,
        medianMs: 300_000,
      }),
    ).toBe(
      `${HOLD_CAP_MARKER}: stopped "sh" after 1203s (cap 1200s, 3× the ` +
        'median of 7 recent holds, at least mutationLock.minHoldSeconds; ' +
        'set mutationLock.maxHoldSeconds or --max-hold to change it). Its ' +
        'process group was stopped; the lock is free.',
    );
  });

  it.each([
    [
      { ms: 3_600_000, basis: 'no-history', samples: 1 },
      'fewer than 3 recent holds to learn from',
    ],
    [{ ms: 90_000, basis: 'config' }, 'set by mutationLock.maxHoldSeconds'],
    [{ ms: 5000, basis: 'flag' }, 'set by --max-hold'],
  ] as const)('says where a %o cap came from', (cap, why) => {
    expect(holdCapLine('make', 0, cap)).toContain(`, ${why}; set`);
  });
});
