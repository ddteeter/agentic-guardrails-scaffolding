import {
  appendFileSync,
  mkdirSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Exec } from '../src/exec.js';
import {
  beginPendingGate,
  endPendingGate,
  gateHoldCapReader,
  type GateRunInput,
  logAbandonedGate,
  logGateRun,
  logLockRun,
  logShipRun,
  type PendingGate,
  projectName,
  readRunLogFrom,
  recentRuns,
  runLogSize,
  type RunClock,
  startRun,
} from '../src/gate-run-log.js';
import { parseRuns, runLogPath } from '../src/run-log.js';
import type { MutationRunRecord } from '../src/verify/mutation-run.js';

let directory: string;
let lockPath: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'guardrails-gate-run-log-'));
  lockPath = path.join(directory, 'gate.lock');
});

/**
Where a log path built from an undefined lock would land.
*/
const STRAY = path.resolve('undefined.runs.jsonl');

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  rmSync(STRAY, { force: true });
});

function collecting(): { warnings: string[]; warn: (line: string) => void } {
  const warnings: string[] = [];
  return {
    warnings,
    warn: (line) => {
      warnings.push(line);
    },
  };
}

const CLOCK: RunClock = {
  now: () => new Date('2026-11-19T10:05:00.000Z'),
  sample: () => ({ load1: 7, freeMb: 1800 }),
  cores: () => 10,
};

const START = {
  startedAt: '2026-11-19T10:00:00.000Z',
  machine: { load1: 6, freeMb: 2100 },
};

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

/**
What `onBranch` answers, by the question git is asked.
*/
function onBranchAnswer(args: readonly string[]): string {
  if (args.includes('--git-common-dir')) {
    return '/work/app-clone/.git\n';
  }
  return args.includes('--verify') ? `${HEAD_SHA}\n` : 'feat/x\n';
}

/**
On `feat/x` at `HEAD_SHA`, in a lane worktree of the `app-clone` clone.
*/
const onBranch: Exec = (_command, args) =>
  Promise.resolve({ stdout: onBranchAnswer(args), stderr: '', code: 0 });

/**
`onBranch`, on a branch with no commit yet.
*/
const unborn: Exec = (command, args) =>
  args.includes('--verify')
    ? Promise.resolve({ stdout: '', stderr: '', code: 1 })
    : onBranch(command, args);

const DIFF = { files: 3, tsFiles: 2, added: 40, removed: 5 };

const ANALYZERS = {
  ran: [{ tool: 'eslint', provider: 'eslint', ms: 900 }],
  skipped: [{ tool: 'knip', provider: 'knip', why: 'rung' as const }],
};

const RAN: MutationRunRecord = {
  didRun: true,
  lock: { queuedMs: 1000, heldMs: 4000, depthOnArrival: 0 },
  stryker: {
    files: 2,
    cache: { local: 'kept', seed: 'off' },
    mutants: 9,
    timeouts: 0,
    survivors: 1,
    noCoverage: 0,
    report: 'read',
  },
  concurrency: '3',
};

const QUEUED_ONLY: MutationRunRecord = {
  didRun: false,
  lock: {
    queuedMs: 60_000,
    heldMs: 0,
    holderOnArrival: 'app (push)',
    depthOnArrival: 1,
  },
  stryker: {
    files: 2,
    cache: { local: 'kept', seed: 'off' },
    report: 'missing',
  },
};

/**
A run its hook budget stopped part-way (#317).
*/
const CUT: MutationRunRecord = {
  ...RAN,
  stryker: { ...RAN.stryker, budgetMs: 150_000, overBudget: 'run' },
};

/**
A run whose hook budget was spent before it could start (#317).
*/
const NEVER_STARTED: MutationRunRecord = {
  ...QUEUED_ONLY,
  stryker: { ...QUEUED_ONLY.stryker, budgetMs: 0, overBudget: 'run' },
};

/**
A run its hold cap stopped (#421): it ran, and its report was not read.
*/
const CAPPED: MutationRunRecord = {
  ...QUEUED_ONLY,
  didRun: true,
  lock: { queuedMs: 0, heldMs: 1_200_000, depthOnArrival: 0 },
  capMs: 1_200_000,
};

const CLONES = { judged: 1, reshaped: 0, released: 2 };

function ignoreWarning(line: string): void {
  expect(line).toBeTypeOf('string');
}

function input(over: Partial<GateRunInput> = {}): GateRunInput {
  return {
    lockPath,
    repoRoot: '/work/dialed.run',
    exec: onBranch,
    rung: 'push',
    start: START,
    mutationRun: RAN,
    isBlocked: false,
    checked: {
      cached: false,
      analyzers: ANALYZERS,
      diff: DIFF,
      clones: CLONES,
    },
    environment: {},
    warn: ignoreWarning,
    clock: CLOCK,
    ...over,
  };
}

function rows() {
  const file = `${lockPath}.runs.jsonl`;
  return existsSync(file) ? parseRuns(readFileSync(file, 'utf8')) : [];
}

describe('logGateRun', () => {
  it('appends one row beside the lock, with every part', async () => {
    await logGateRun(input({ environment: { GUARDRAILS_SHIP_ID: 'ship-7' } }));
    expect(rows()).toEqual([
      {
        v: 1,
        kind: 'gate',
        rung: 'push',
        repo: 'dialed.run',
        project: 'app-clone',
        branch: 'feat/x',
        ship: 'ship-7',
        startedAt: '2026-11-19T10:00:00.000Z',
        finishedAt: '2026-11-19T10:05:00.000Z',
        outcome: 'pass',
        lock: RAN.lock,
        stryker: RAN.stryker,
        cached: false,
        head: HEAD_SHA,
        diff: DIFF,
        analyzers: ANALYZERS,
        clones: CLONES,
        machine: {
          cores: 10,
          concurrency: '3',
          start: { load1: 6, freeMb: 2100 },
          end: { load1: 7, freeMb: 1800 },
        },
      },
    ]);
  });

  it.each<[string, MutationRunRecord | undefined, boolean, string]>([
    ['a block', RAN, true, 'block'],
    ['a deferral', QUEUED_ONLY, false, 'defer'],
    ['a lock timeout', QUEUED_ONLY, true, 'lock-timeout'],
    ['a pass whose run its budget cut', CUT, false, 'over-budget'],
    [
      'a pass whose run its budget never started',
      NEVER_STARTED,
      false,
      'over-budget',
    ],
    ['a block whose run its budget cut', CUT, true, 'block'],
    [
      'a block whose run its budget never started',
      NEVER_STARTED,
      true,
      'block',
    ],
    [
      'a deferral of a run stopped at its hold cap',
      CAPPED,
      false,
      'hold-capped',
    ],
    ['a block by a run stopped at its hold cap', CAPPED, true, 'hold-capped'],
    ['a pass with nothing to mutate', undefined, false, 'pass'],
    [
      'a pass whose stryker ran in no time and left no report',
      { ...QUEUED_ONLY, didRun: true },
      false,
      'pass',
    ],
    [
      'a block whose stryker ran in no time and left no report',
      { ...QUEUED_ONLY, didRun: true },
      true,
      'block',
    ],
  ])('records %s', async (_label, mutationRun, isBlocked, outcome) => {
    await logGateRun(input({ mutationRun, isBlocked, rung: 'commit' }));
    expect(rows()[0]).toMatchObject({ outcome });
  });

  it('records the cap a run was stopped at, and none on a run that was not (#421)', async () => {
    await logGateRun(input({ mutationRun: CAPPED, isBlocked: true }));
    await logGateRun(input());
    expect(rows()[0]).toMatchObject({
      outcome: 'hold-capped',
      capMs: 1_200_000,
    });
    expect(rows()[1]).not.toHaveProperty('capMs');
  });

  it('learns a gate’s hold cap from its project’s rows at its rung (#421)', async () => {
    const long: MutationRunRecord = {
      ...RAN,
      lock: { queuedMs: 0, heldMs: 30 * 60_000, depthOnArrival: 0 },
    };
    for (const rung of ['push', 'push', 'push', 'commit']) {
      await logGateRun(input({ mutationRun: long, rung }));
    }
    const config = {
      commitWaitSeconds: 60,
      pushWaitSeconds: 10_800,
      stopGraceSeconds: 30,
      minHoldSeconds: 1200,
    };
    const read = gateHoldCapReader(onBranch, '/work/dialed.run');
    expect(await read({ path: lockPath, config }, 'push')).toEqual({
      ms: 90 * 60_000,
      basis: 'history',
      samples: 3,
      medianMs: 30 * 60_000,
    });
    expect(await read({ path: lockPath, config }, 'commit')).toMatchObject({
      basis: 'no-history',
      samples: 1,
    });
  });

  it('writes a commit gate’s row with nothing to mutate, without lock or stryker parts', async () => {
    await logGateRun(input({ mutationRun: undefined, rung: 'commit' }));
    const [row] = rows();
    expect(row).not.toHaveProperty('lock');
    expect(row).not.toHaveProperty('stryker');
    expect(row?.machine?.concurrency).toBe('default');
  });

  it('writes a stop turn with nothing to mutate (#284)', async () => {
    await logGateRun(input({ mutationRun: undefined, rung: 'stop' }));
    const [row] = rows();
    expect(rows()).toHaveLength(1);
    expect(row).toMatchObject({
      rung: 'stop',
      outcome: 'pass',
      cached: false,
      head: HEAD_SHA,
      diff: DIFF,
      analyzers: ANALYZERS,
    });
    expect(row).not.toHaveProperty('stryker');
  });

  it('writes a cached stop turn: its head and diff, and no analyzers (#284)', async () => {
    await logGateRun(
      input({
        mutationRun: undefined,
        rung: 'stop',
        checked: { cached: true, diff: DIFF },
      }),
    );
    const [row] = rows();
    expect(row).toMatchObject({ cached: true, head: HEAD_SHA, diff: DIFF });
    expect(row).not.toHaveProperty('analyzers');
  });

  it('writes a row whose change set could not be read, without its diff', async () => {
    await logGateRun(input({ rung: 'stop', checked: {} }));
    const [row] = rows();
    expect(row).toMatchObject({ rung: 'stop', head: HEAD_SHA });
    for (const part of ['cached', 'diff', 'analyzers', 'clones']) {
      expect(row).not.toHaveProperty(part);
    }
  });

  it('writes a null head on an unborn branch', async () => {
    await logGateRun(input({ exec: unborn }));
    expect(rows()[0]?.kind === 'gate' && rows()[0]).toMatchObject({
      head: null,
    });
  });

  it('writes a stop turn’s row when stryker had something in scope', async () => {
    await logGateRun(input({ rung: 'stop' }));
    expect(rows()).toHaveLength(1);
  });

  it('writes nothing without a gate lock to sit beside', async () => {
    const { warnings, warn } = collecting();
    const asked: string[] = [];
    const exec: Exec = (command) => {
      asked.push(command);
      return Promise.resolve({ stdout: '', stderr: '', code: 0 });
    };
    await logGateRun(input({ lockPath: undefined, warn, exec }));
    expect(asked).toEqual([]);
    expect(existsSync(`${lockPath}.runs.jsonl`)).toBe(false);
    expect(existsSync(STRAY)).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('warns nothing when the row is written', async () => {
    const { warnings, warn } = collecting();
    await logGateRun(input({ warn }));
    expect(rows()).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it.each<[string, Exec]>([
    [
      'git fails',
      () => Promise.resolve({ stdout: 'x', stderr: 'fatal', code: 128 }),
    ],
    [
      'git prints nothing',
      () => Promise.resolve({ stdout: '\n', stderr: '', code: 0 }),
    ],
  ])(
    'leaves out the branch, and names the project by its folder, when %s',
    async (_label, exec) => {
      await logGateRun(input({ exec }));
      expect(rows()[0]).not.toHaveProperty('branch');
      expect(rows()[0]).not.toHaveProperty('head');
      expect(rows()[0]).toMatchObject({
        repo: 'dialed.run',
        project: 'dialed.run',
      });
    },
  );

  it('asks git for the branch, the clone and HEAD in the repository it gates', async () => {
    const asked: (string | undefined)[] = [];
    const exec: Exec = (command, args, options) => {
      asked.push([command, ...args, options?.cwd].join(' '));
      return onBranch(command, args);
    };
    await logGateRun(input({ exec }));
    expect(
      asked.toSorted((left, right) =>
        String(left).localeCompare(String(right)),
      ),
    ).toEqual([
      'git rev-parse --abbrev-ref HEAD /work/dialed.run',
      'git rev-parse --git-common-dir /work/dialed.run',
      'git rev-parse --verify --quiet HEAD /work/dialed.run',
    ]);
  });

  it('leaves out an empty ship id', async () => {
    await logGateRun(input({ environment: { GUARDRAILS_SHIP_ID: '' } }));
    expect(rows()[0]).not.toHaveProperty('ship');
  });

  it('warns, and does not throw, when the log cannot be written', async () => {
    // A directory where the log should be: nobody can append to that, root
    // included, which a read-only directory does not stop.
    mkdirSync(runLogPath(lockPath));
    const warnings: string[] = [];
    await logGateRun(
      input({
        warn: (line) => {
          warnings.push(line);
        },
      }),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^guardrails: could not write the run log \(/);
  });
});

/**
A commit gate pending in `/work/dialed.run` since `START`.
*/
function begin(over: { lockPath?: string | undefined } = {}): PendingGate {
  const gate = {
    lockPath,
    repoRoot: '/work/dialed.run',
    rung: 'commit',
    start: START,
    ...over,
  };
  beginPendingGate(gate);
  return gate;
}

describe('logAbandonedGate (#317)', () => {
  afterEach(() => {
    logAbandonedGate({
      phase: undefined,
      environment: {},
      warn: ignoreWarning,
    });
  });

  it('writes the pending gate’s row, abandoned, with the phase it was in', () => {
    begin();
    const { warnings, warn } = collecting();
    logAbandonedGate({
      phase: 'mutating 3 file(s)',
      environment: { GUARDRAILS_SHIP_ID: 'ship-7' },
      warn,
      clock: CLOCK,
    });
    expect(rows()).toEqual([
      {
        v: 1,
        kind: 'gate',
        rung: 'commit',
        repo: 'dialed.run',
        ship: 'ship-7',
        startedAt: '2026-11-19T10:00:00.000Z',
        finishedAt: '2026-11-19T10:05:00.000Z',
        outcome: 'abandoned',
        phase: 'mutating 3 file(s)',
        machine: {
          cores: 10,
          concurrency: 'default',
          start: { load1: 6, freeMb: 2100 },
          end: { load1: 7, freeMb: 1800 },
        },
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('writes one row only, however often it is asked', () => {
    begin();
    const quiet = { environment: {}, warn: ignoreWarning, clock: CLOCK };
    logAbandonedGate({ phase: undefined, ...quiet });
    logAbandonedGate({ phase: undefined, ...quiet });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).not.toHaveProperty('phase');
  });

  it('leaves out a ship id that is set but empty', () => {
    begin();
    logAbandonedGate({
      phase: 'x',
      environment: { GUARDRAILS_SHIP_ID: '' },
      warn: ignoreWarning,
      clock: CLOCK,
    });
    expect(rows()[0]).not.toHaveProperty('ship');
  });

  it('writes nothing for a gate that already ended', () => {
    endPendingGate(begin());
    logAbandonedGate({ phase: 'x', environment: {}, warn: ignoreWarning });
    expect(rows()).toEqual([]);
  });

  it('keeps a later gate pending when an earlier one ends', () => {
    const earlier = begin();
    begin();
    endPendingGate(earlier);
    logAbandonedGate({ phase: 'x', environment: {}, warn: ignoreWarning });
    expect(rows()).toHaveLength(1);
  });

  it('writes nothing without a gate lock to sit beside', () => {
    begin({ lockPath: undefined });
    logAbandonedGate({ phase: 'x', environment: {}, warn: ignoreWarning });
    expect(existsSync(STRAY)).toBe(false);
    expect(rows()).toEqual([]);
  });

  it('warns, and does not throw, when the log cannot be written', () => {
    mkdirSync(runLogPath(lockPath));
    begin();
    const { warnings, warn } = collecting();
    logAbandonedGate({ phase: 'x', environment: {}, warn, clock: CLOCK });
    expect(warnings).toEqual([
      expect.stringContaining('guardrails: could not write the run log'),
    ]);
  });
});

describe('startRun', () => {
  it('records the start time and the machine', () => {
    expect(startRun(CLOCK)).toEqual({
      startedAt: '2026-11-19T10:05:00.000Z',
      machine: { load1: 7, freeMb: 1800 },
    });
  });

  it('reads the real clock and machine by default', () => {
    const start = startRun();
    expect(Date.parse(start.startedAt)).not.toBeNaN();
    expect(start.machine.freeMb).toBeGreaterThan(0);
  });
});

function gateRow(ship: string, seconds: number): string {
  return JSON.stringify({
    v: 1,
    kind: 'gate',
    rung: 'push',
    repo: 'r',
    ship,
    startedAt: '2026-11-19T10:00:00.000Z',
    finishedAt: new Date(
      Date.parse('2026-11-19T10:00:00.000Z') + seconds * 1000,
    ).toISOString(),
    outcome: 'pass',
  });
}

describe('logShipRun', () => {
  const STATUS = { state: 'green', branch: 'feat/x', pr: 9 };

  it('sums the time of every gate row with its id: ship’s gate and the hook’s (#204)', () => {
    writeFileSync(
      `${lockPath}.runs.jsonl`,
      `${[gateRow('ship-1', 10), gateRow('ship-2', 99), gateRow('ship-1', 40)].join('\n')}\n`,
    );
    logShipRun({
      lockPath,
      repoRoot: '/work/app',
      project: 'app-clone',
      shipId: 'ship-1',
      start: START,
      status: STATUS,
      pushMs: 5000,
      ciMs: undefined,
      warn: ignoreWarning,
      clock: CLOCK,
    });
    expect(rows().at(-1)).toMatchObject({
      kind: 'ship',
      repo: 'app',
      project: 'app-clone',
      gateMs: 50_000,
      pushMs: 5000,
    });
  });

  it('warns, and does not throw, when the log cannot be written', () => {
    // A directory where the log should be: nobody can append to that, root
    // included, which a read-only directory does not stop.
    mkdirSync(runLogPath(lockPath));
    const warnings: string[] = [];
    logShipRun({
      lockPath,
      repoRoot: '/work/app',
      project: 'app-clone',
      shipId: 'ship-1',
      start: START,
      status: STATUS,
      pushMs: undefined,
      ciMs: undefined,
      warn: (line) => {
        warnings.push(line);
      },
      clock: CLOCK,
    });
    expect(warnings[0]).toMatch(/^guardrails: could not write the run log \(/);
  });
});

describe('logShipRun, further', () => {
  const STATUS = { state: 'green', branch: 'feat/x', pr: 9 };

  function ship(over: Partial<Parameters<typeof logShipRun>[0]> = {}) {
    const { warnings, warn } = collecting();
    logShipRun({
      lockPath,
      repoRoot: '/work/app',
      project: 'app-clone',
      shipId: 'ship-1',
      start: START,
      status: STATUS,
      pushMs: 1000,
      ciMs: 2000,
      warn,
      clock: CLOCK,
      ...over,
    });
    return warnings;
  }

  it('warns nothing when the row is written', () => {
    expect(ship()).toEqual([]);
    expect(rows()).toHaveLength(1);
  });

  it('writes nothing, anywhere, without a gate lock', () => {
    // STRAY is one cwd-relative path that every test's afterEach deletes, and
    // stryker's workers share one sandbox cwd: a sibling can delete a stray
    // this test's mutant wrote before it is looked for. A row is never built
    // without the clock, so an unread clock is the race-free proof.
    const read: string[] = [];
    const watched: RunClock = {
      now: () => {
        read.push('now');
        return CLOCK.now();
      },
      sample: () => {
        read.push('sample');
        return CLOCK.sample();
      },
      cores: () => {
        read.push('cores');
        return CLOCK.cores();
      },
    };
    expect(ship({ lockPath: undefined, clock: watched })).toEqual([]);
    expect(read).toEqual([]);
    expect(existsSync(`${lockPath}.runs.jsonl`)).toBe(false);
    expect(existsSync(STRAY)).toBe(false);
  });

  it('reads its gate time from a gate row, never from a ship row with its id', () => {
    const shipRow = JSON.stringify({
      v: 1,
      kind: 'ship',
      repo: 'r',
      ship: 'ship-1',
      startedAt: '2026-11-19T10:00:00.000Z',
      finishedAt: '2026-11-19T10:00:01.000Z',
      state: 'green',
      pushMs: 0,
    });
    writeFileSync(
      `${lockPath}.runs.jsonl`,
      `${[gateRow('ship-1', 40), gateRow('ship-2', 99), shipRow].join('\n')}\n`,
    );
    ship();
    expect(rows().at(-1)).toMatchObject({ kind: 'ship', gateMs: 40_000 });
  });

  it('records no gate time, not zero, when no gate row carries its id', () => {
    writeFileSync(`${lockPath}.runs.jsonl`, `${gateRow('ship-2', 99)}\n`);
    ship();
    expect(rows().at(-1)).not.toHaveProperty('gateMs');
  });

  it('reads its gate time only from rows appended since logOffset', () => {
    const file = `${lockPath}.runs.jsonl`;
    writeFileSync(file, `${gateRow('ship-1', 99)}\n`);
    const logOffset = runLogSize(lockPath);
    appendFileSync(file, `${gateRow('ship-1', 40)}\n`);
    ship({ logOffset });
    expect(rows().at(-1)).toMatchObject({ kind: 'ship', gateMs: 40_000 });
  });

  it('reads the whole log when it is shorter than logOffset, as a replaced one is', () => {
    writeFileSync(`${lockPath}.runs.jsonl`, `${gateRow('ship-1', 40)}\n`);
    ship({ logOffset: 1_000_000 });
    expect(rows().at(-1)).toMatchObject({ kind: 'ship', gateMs: 40_000 });
  });
});

describe('runLogSize', () => {
  it('is the byte length of the run log beside the lock', () => {
    writeFileSync(`${lockPath}.runs.jsonl`, 'twelve bytes');
    expect(runLogSize(lockPath)).toBe(12);
  });

  it('is 0 when there is no run log yet', () => {
    expect(runLogSize(lockPath)).toBe(0);
  });

  it('is 0 without a lock, never the size of a log built from "undefined"', () => {
    writeFileSync(STRAY, 'twelve bytes');
    expect(runLogSize(undefined)).toBe(0);
  });
});

function file(): string {
  return `${lockPath}.runs.jsonl`;
}

describe('readRunLogFrom', () => {
  it('is exactly the text appended after the offset', () => {
    writeFileSync(file(), 'old row\n');
    appendFileSync(file(), 'new row\n');
    expect(readRunLogFrom(file(), 'old row\n'.length)).toBe('new row\n');
  });

  it('is empty when nothing was appended after the offset', () => {
    writeFileSync(file(), 'old row\n');
    expect(readRunLogFrom(file(), 'old row\n'.length)).toBe('');
  });

  it('is the whole log when it is shorter than the offset', () => {
    writeFileSync(file(), 'row\n');
    expect(readRunLogFrom(file(), 100)).toBe('row\n');
  });

  it('is undefined when there is no log', () => {
    expect(readRunLogFrom(file(), 0)).toBeUndefined();
  });

  it('closes the log it opened', () => {
    writeFileSync(file(), 'row\n');
    const before = readdirSync('/dev/fd').length;
    readRunLogFrom(file(), 0);
    expect(readdirSync('/dev/fd')).toHaveLength(before);
  });

  it('is undefined, not a throw, when the log opens but cannot be read', () => {
    // A directory opens for reading and fails on the read itself (EISDIR).
    mkdirSync(file());
    expect(readRunLogFrom(file(), 0)).toBeUndefined();
  });

  it('closes what it opened when the read fails', () => {
    mkdirSync(file());
    const before = readdirSync('/dev/fd').length;
    readRunLogFrom(file(), 0);
    expect(readdirSync('/dev/fd')).toHaveLength(before);
  });
});

/**
A lock row of `command`, as one line of the log.
*/
function lockLine(command: string): string {
  return JSON.stringify({
    v: 1,
    kind: 'lock',
    repo: 'app',
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:00:01.000Z',
    command,
    commandHash: 'hash',
    exitCode: 0,
    outcome: 'ran',
  });
}

/**
That many lock rows, each just over 1 MiB.
*/
function megabytes(count: number): string {
  return `${lockLine('x'.repeat(1024 * 1024))}\n`.repeat(count);
}

function firstRecent(): string | undefined {
  const [row] = recentRuns(lockPath);
  return row?.kind === 'lock' ? row.command : undefined;
}

describe('recentRuns (#421)', () => {
  it('reads every row of a log shorter than its window', () => {
    writeFileSync(file(), `${lockLine('a')}\n${lockLine('b')}\n`);
    expect(
      recentRuns(lockPath).map((run) => run.kind === 'lock' && run.command),
    ).toEqual(['a', 'b']);
  });

  it('reads only the window at the end, dropping the row it cuts', () => {
    writeFileSync(
      file(),
      `${lockLine('a')}\n${lockLine('b')}\n${lockLine('c')}\n`,
    );
    const window = lockLine('c').length + 10;
    expect(
      recentRuns(lockPath, window).map(
        (run) => run.kind === 'lock' && run.command,
      ),
    ).toEqual(['c']);
  });

  it('reads past a busy day of other rows, and not without end (#453)', () => {
    writeFileSync(file(), `${lockLine('old')}\n${megabytes(15)}`);
    expect(firstRecent()).toBe('old');
    writeFileSync(file(), `${lockLine('old')}\n${megabytes(16)}`);
    expect(firstRecent()).not.toBe('old');
  });

  it('reads nothing when there is no log', () => {
    expect(recentRuns(lockPath)).toEqual([]);
  });
});

function logged(): unknown[] {
  return parseRuns(readFileSync(`${lockPath}.runs.jsonl`, 'utf8'));
}

describe('logLockRun (#201)', () => {
  const RUN = {
    command: 'npm',
    commandHash: '0123456789abcdef',
    exitCode: 0,
    outcome: 'ran',
  };

  it('appends one lock row beside the lock, with every part', () => {
    const { warnings, warn } = collecting();
    logLockRun({
      lockPath,
      repoRoot: '/dev/app',
      project: 'app-clone',
      branch: 'feat/x',
      start: START,
      run: {
        ...RUN,
        lock: { queuedMs: 5, heldMs: 7, depthOnArrival: 1 },
      },
      environment: { GUARDRAILS_SHIP_ID: 'ship-9' },
      warn,
      clock: CLOCK,
    });
    expect(logged()).toEqual([
      {
        v: 1,
        kind: 'lock',
        repo: 'app',
        project: 'app-clone',
        branch: 'feat/x',
        ship: 'ship-9',
        startedAt: '2026-11-19T10:00:00.000Z',
        finishedAt: '2026-11-19T10:05:00.000Z',
        ...RUN,
        lock: { queuedMs: 5, heldMs: 7, depthOnArrival: 1 },
        machine: {
          cores: 10,
          concurrency: 'default',
          start: { load1: 6, freeMb: 2100 },
          end: { load1: 7, freeMb: 1800 },
        },
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('leaves out an empty ship id, an unknown branch and a missing signal', () => {
    logLockRun({
      lockPath,
      repoRoot: '/dev/app',
      project: 'app-clone',
      branch: undefined,
      start: START,
      run: RUN,
      environment: { GUARDRAILS_SHIP_ID: '' },
      warn: collecting().warn,
      clock: CLOCK,
    });
    const [row] = logged();
    expect(row).not.toHaveProperty('ship');
    expect(row).not.toHaveProperty('branch');
    expect(row).not.toHaveProperty('signal');
    expect(row).not.toHaveProperty('lock');
  });

  it('records the signal of a run that was killed', () => {
    logLockRun({
      lockPath,
      repoRoot: '/dev/app',
      project: 'app-clone',
      branch: undefined,
      start: START,
      run: { ...RUN, exitCode: 143, signal: 'SIGTERM', outcome: 'killed' },
      environment: {},
      warn: collecting().warn,
      clock: CLOCK,
    });
    expect(logged()).toMatchObject([
      { exitCode: 143, signal: 'SIGTERM', outcome: 'killed' },
    ]);
  });

  it('warns, and does not throw, when the log cannot be written', () => {
    // A directory where the log should be: nobody can append to that, root
    // included, which a read-only directory does not stop.
    mkdirSync(runLogPath(lockPath));
    const { warnings, warn } = collecting();
    logLockRun({
      lockPath,
      repoRoot: '/dev/app',
      project: 'app-clone',
      branch: undefined,
      start: START,
      run: RUN,
      environment: {},
      warn,
      clock: CLOCK,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /^guardrails: could not write the run log \(.*EISDIR.*\)\.$/,
    );
  });
});

describe('projectName (#236)', () => {
  function commonDirectory(stdout: string, code = 0): Exec {
    return () => Promise.resolve({ stdout, stderr: '', code });
  }

  it.each<[string, Exec, string]>([
    ['an absolute .git', commonDirectory('/x/main/.git\n'), 'main'],
    [
      'a relative .git, resolved against the repository',
      commonDirectory('.git\n'),
      'app',
    ],
    ['a bare repository', commonDirectory('/x/foo.git\n'), 'foo'],
    [
      'a submodule’s modules folder',
      commonDirectory('/x/main/.git/modules/lib\n'),
      'lib',
    ],
    [
      'a relative submodule folder',
      commonDirectory('../.git/modules/lib\n'),
      'lib',
    ],
    ['git failing', commonDirectory('fatal: not a git repository', 128), 'app'],
    ['git printing nothing', commonDirectory('\n'), 'app'],
  ])('names the project from %s', async (_label, exec, name) => {
    await expect(projectName(exec, '/work/lanes/app')).resolves.toBe(name);
  });

  it('names a linked worktree by the clone it belongs to', async () => {
    const exec = commonDirectory('/work/main/.git\n');
    await expect(
      projectName(exec, '/work/main/.claude/worktrees/lane-1'),
    ).resolves.toBe('main');
  });

  it('asks git for the common directory in the repository it names', async () => {
    const asked: string[] = [];
    const exec: Exec = (command, args, options) => {
      asked.push([command, ...args, options?.cwd].join(' '));
      return Promise.resolve({ stdout: '.git\n', stderr: '', code: 0 });
    };
    await projectName(exec, '/work/app');
    expect(asked).toEqual(['git rev-parse --git-common-dir /work/app']);
  });

  it.each(['/x/a/b/.git', '/x/a/b.git', '.git', '/x/.git/modules/a', '/'])(
    'answers a name with no path separator for %s',
    async (stdout) => {
      const name = await projectName(commonDirectory(stdout), '/work/app');
      expect(name).not.toContain(path.sep);
      expect(name).not.toBe('');
    },
  );
});
