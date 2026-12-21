import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  appendRun,
  concurrencyOf,
  type GateRow,
  type LockRow,
  parseRuns,
  projectOf,
  runLogPath,
  sampleMachine,
  type ShipRow,
} from '../src/run-log.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'guardrails-run-log-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const MACHINE = {
  cores: 10,
  concurrency: 'default',
  start: { load1: 6.1, freeMb: 2100 },
  end: { load1: 7.4, freeMb: 1800 },
};

const GATE: GateRow = {
  v: 1,
  kind: 'gate',
  rung: 'push',
  repo: 'dialed.run',
  branch: 'w15-sec-l23',
  ship: 'ship-1',
  startedAt: '2026-11-19T10:00:00.000Z',
  finishedAt: '2026-11-19T10:40:00.000Z',
  outcome: 'pass',
  lock: {
    queuedMs: 812_000,
    heldMs: 1_460_000,
    holderOnArrival: 'dialed.run (push), mutating 120/400',
    depthOnArrival: 2,
  },
  stryker: {
    files: 3,
    cache: { local: 'none', seed: 'refused', why: 'different stryker options' },
    dryRunMs: 95_000,
    mutatingMs: 1_300_000,
    mutants: 412,
    reused: 380,
    timeouts: 6,
    survivors: 0,
    noCoverage: 0,
    retested: 4,
    rescored: 1,
    unexamined: 2,
    retestMutatingMs: 40_000,
    retestBudgetMs: 24_000,
    retestTimedOut: 3,
    timeoutCost: {
      wallClock: 5,
      hitLimit: 1,
      budgetMs: 600_000,
      wallClockGapMs: 900_000,
      otherGapMs: 400_000,
      byFile: [{ file: 'src/table.ts', count: 5, firstLine: 12, lastLine: 80 }],
    },
    timeoutSettings: {
      timeoutMS: 5000,
      timeoutFactor: 1.5,
      concurrency: 4,
      dryRunNetMs: 30_000,
      dryRunOverheadMs: 115_000,
    },
    dryRunCounts: { tests: 1840, testFiles: 212 },
    mutantRuns: {
      ran: 32,
      testsCompleted: 410,
      coveredBy: 960,
      withCoveredBy: 30,
      static: 2,
      byMutator: {
        ConditionalExpression: { Killed: 20, Timeout: 2 },
        StringLiteral: { Killed: 10 },
      },
    },
    report: 'read',
  },
  machine: MACHINE,
};

const SHIP: ShipRow = {
  v: 1,
  kind: 'ship',
  repo: 'dialed.run',
  branch: 'w15-sec-l23',
  ship: 'ship-1',
  startedAt: '2026-11-19T10:00:00.000Z',
  finishedAt: '2026-11-19T11:00:00.000Z',
  pr: 885,
  state: 'green',
  pushMs: 2_400_000,
  gateMs: 2_390_000,
  ciMs: 1_200_000,
  machine: MACHINE,
};

describe('runLogPath', () => {
  it('sits beside the gate lock', () => {
    expect(runLogPath('/home/u/.guardrails-gate.lock')).toBe(
      '/home/u/.guardrails-gate.lock.runs.jsonl',
    );
  });
});

describe('appendRun and parseRuns', () => {
  it('round-trips rows one line each, oldest first', () => {
    const file = path.join(directory, 'runs.jsonl');
    expect(appendRun(file, GATE)).toBeUndefined();
    expect(appendRun(file, SHIP)).toBeUndefined();
    const text = readFileSync(file, 'utf8');
    expect(text.split('\n')).toHaveLength(3);
    expect(text.endsWith('\n')).toBe(true);
    expect(parseRuns(text)).toEqual([GATE, SHIP]);
  });

  it('answers an error, rather than throwing, when the log cannot be written', () => {
    // A directory where the log should be: nobody can append to that, root
    // included, which a read-only directory does not stop.
    mkdirSync(path.join(directory, 'runs.jsonl'));
    const error = appendRun(path.join(directory, 'runs.jsonl'), GATE);
    expect(error).toMatch(/EISDIR/);
  });

  it('skips a line that is malformed, of another version, or of no known kind', () => {
    const text = [
      JSON.stringify(GATE),
      '{"v":1,"kind":"gate"',
      JSON.stringify({ ...GATE, v: 2 }),
      JSON.stringify({ ...GATE, kind: 'other' }),
      JSON.stringify({ ...GATE, repo: 3 }),
      JSON.stringify({ ...GATE, startedAt: undefined }),
      JSON.stringify({ ...SHIP, finishedAt: 1 }),
      '',
      JSON.stringify(SHIP),
    ].join('\n');
    expect(parseRuns(text)).toEqual([GATE, SHIP]);
  });

  it('keeps a row but drops a part that is malformed', () => {
    const row = {
      ...GATE,
      lock: { queuedMs: 'long' },
      stryker: { ...GATE.stryker, dryRunMs: '95s' },
      machine: { cores: 'ten' },
    };
    const [parsed] = parseRuns(JSON.stringify(row));
    expect(parsed).toBeDefined();
    expect(parsed).not.toHaveProperty('lock');
    expect(parsed).not.toHaveProperty('machine');
    expect(parsed?.kind === 'gate' && parsed.stryker).toEqual({
      ...GATE.stryker,
      dryRunMs: undefined,
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['without a rung', { ...GATE, rung: undefined }],
    ['without an outcome', { ...GATE, outcome: 7 }],
    ['without a state', { ...SHIP, state: undefined }],
    ['without a push time', { ...SHIP, pushMs: '40m' }],
    ['of a ship row’s fields but another kind', { ...SHIP, kind: 'other' }],
  ])('skips a row %s', (_label, row) => {
    const text = [JSON.stringify(row), JSON.stringify(SHIP)].join('\n');
    expect(parseRuns(text)).toEqual([SHIP]);
  });

  it('skips a ship row whose push time overflows to infinity', () => {
    const text = JSON.stringify(SHIP).replace(
      '"pushMs":2400000',
      '"pushMs":1e999',
    );
    expect(text).toContain('1e999');
    expect(parseRuns(`${text}\n${JSON.stringify(GATE)}`)).toEqual([GATE]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['its cores', { ...MACHINE, cores: 'ten' }],
    ['its concurrency', { ...MACHINE, concurrency: undefined }],
    ['its start', { ...MACHINE, start: { load1: 6.1 } }],
    ['its end', { ...MACHINE, end: 'later' }],
  ])('drops a machine part missing %s', (_label, machine) => {
    const [parsed] = parseRuns(JSON.stringify({ ...SHIP, machine }));
    expect(parsed).toEqual({ ...SHIP, machine: undefined });
    expect(parsed).not.toHaveProperty('machine');
  });

  it.each<[string, Record<string, unknown>]>([
    ['without a file count', { ...GATE.stryker, files: undefined }],
    ['with a report of no known state', { ...GATE.stryker, report: 'lost' }],
    ['without a report state', { ...GATE.stryker, report: undefined }],
  ])('drops a stryker part %s', (_label, stryker) => {
    const [parsed] = parseRuns(JSON.stringify({ ...GATE, stryker }));
    expect(parsed).toEqual({ ...GATE, stryker: undefined });
    expect(parsed).not.toHaveProperty('stryker');
  });

  it('drops a timeout part that is malformed, and keeps the rest (#236)', () => {
    const stryker = {
      ...GATE.stryker,
      timeoutCost: { wallClock: 'many' },
      timeoutSettings: { timeoutMS: '5s' },
      retestBudgetMs: '24s',
    };
    const [parsed] = parseRuns(JSON.stringify({ ...GATE, stryker }));
    expect(parsed?.kind === 'gate' && parsed.stryker).toStrictEqual(
      Object.fromEntries(
        Object.entries(GATE.stryker ?? {}).filter(
          ([key]) =>
            !['timeoutCost', 'timeoutSettings', 'retestBudgetMs'].includes(key),
        ),
      ),
    );
  });

  it('drops dry-run counts that are malformed, and keeps the rest (#200)', () => {
    const stryker = {
      ...GATE.stryker,
      dryRunCounts: { tests: 'many' },
      mutantRuns: { ran: 'some' },
    };
    const [parsed] = parseRuns(JSON.stringify({ ...GATE, stryker }));
    expect(parsed?.kind === 'gate' && parsed.stryker).toStrictEqual(
      Object.fromEntries(
        Object.entries(GATE.stryker ?? {}).filter(
          ([key]) => !['dryRunCounts', 'mutantRuns'].includes(key),
        ),
      ),
    );
  });

  it('keeps a stryker part whose report went missing', () => {
    const stryker = { files: 2, report: 'missing' };
    expect(parseRuns(JSON.stringify({ ...GATE, stryker }))).toEqual([
      { ...GATE, stryker },
    ]);
  });

  it('reads a ship row with no PR, gate or CI time', () => {
    const row: ShipRow = {
      ...SHIP,
      pr: null,
      state: 'gate-blocked',
      gateMs: undefined,
      ciMs: undefined,
    };
    const file = path.join(directory, 'runs.jsonl');
    writeFileSync(file, `${JSON.stringify(row)}\n`);
    const [parsed] = parseRuns(readFileSync(file, 'utf8'));
    expect(parsed).toEqual(row);
    expect(parsed).not.toHaveProperty('gateMs');
    expect(parsed).not.toHaveProperty('ciMs');
  });
});

describe('project identity (#236)', () => {
  it('keeps a row’s project, at version 1', () => {
    const row: GateRow = { ...GATE, repo: 'lane-3', project: 'app' };
    const file = path.join(directory, 'runs.jsonl');
    expect(appendRun(file, row)).toBeUndefined();
    const text = readFileSync(file, 'utf8');
    expect(JSON.parse(text)).toMatchObject({ v: 1, project: 'app' });
    expect(parseRuns(text)).toEqual([row]);
  });

  it('reads a row written before projects unchanged', () => {
    const [parsed] = parseRuns(JSON.stringify(SHIP));
    expect(parsed).toEqual(SHIP);
    expect(parsed).not.toHaveProperty('project');
  });

  it('drops a project that is not a string, and keeps the row', () => {
    const [parsed] = parseRuns(JSON.stringify({ ...SHIP, project: 7 }));
    expect(parsed).toEqual(SHIP);
    expect(parsed).not.toHaveProperty('project');
  });

  it('keeps why a seed was skipped, and drops a reason that is not text', () => {
    const cache = { local: 'none', seed: 'skipped', seedWhy: 'no graph' };
    const stryker = { files: 1, cache, report: 'read' as const };
    expect(parseRuns(JSON.stringify({ ...GATE, stryker }))).toEqual([
      { ...GATE, stryker },
    ]);
    const [parsed] = parseRuns(
      JSON.stringify({
        ...GATE,
        stryker: { ...stryker, cache: { ...cache, seedWhy: 3 } },
      }),
    );
    expect(parsed?.kind === 'gate' && parsed.stryker?.cache).toStrictEqual({
      local: 'none',
      seed: 'skipped',
    });
  });

  it('names a row’s project, or its folder for a row from before projects', () => {
    expect(projectOf({ ...SHIP, repo: 'lane-3', project: 'app' })).toBe('app');
    expect(projectOf({ ...SHIP, repo: 'lane-3' })).toBe('lane-3');
  });
});

const CHECKED: GateRow = {
  ...GATE,
  rung: 'stop',
  cached: false,
  head: '0123456789abcdef0123456789abcdef01234567',
  diff: { files: 4, tsFiles: 3, added: 120, removed: 7 },
  analyzers: {
    ran: [
      { tool: 'eslint', provider: 'eslint', ms: 812 },
      { tool: 'tsc', provider: 'typescript', ms: 2400 },
    ],
    skipped: [
      { tool: 'knip', provider: 'knip', why: 'rung' },
      { tool: 'dupes', provider: 'fallow', why: 'off' },
      { tool: 'stryker', provider: '@stryker-mutator/core', why: 'no-files' },
      { tool: 'complexity', provider: 'fallow', why: 'no-trigger' },
      { tool: 'swiftlint', provider: 'swiftlint', why: 'undeclared' },
    ],
  },
  clones: { judged: 2, reshaped: 2, released: 1 },
};

describe('what a gate row checked (#284)', () => {
  it('round-trips a row with every part, at version 1', () => {
    const file = path.join(directory, 'runs.jsonl');
    expect(appendRun(file, CHECKED)).toBeUndefined();
    const text = readFileSync(file, 'utf8');
    expect(JSON.parse(text)).toMatchObject({ v: 1, cached: false });
    expect(parseRuns(text)).toEqual([CHECKED]);
  });

  it('keeps a cached row, and an unborn branch’s null head', () => {
    const cached: GateRow = {
      ...GATE,
      cached: true,
      head: null,
      diff: { files: 0, tsFiles: 0, added: 0, removed: 0 },
    };
    const [parsed] = parseRuns(JSON.stringify(cached));
    expect(parsed).toStrictEqual(cached);
  });

  it('reads an old row with none of the parts unchanged', () => {
    const [parsed] = parseRuns(JSON.stringify(GATE));
    expect(parsed).toStrictEqual(GATE);
    for (const part of ['cached', 'head', 'diff', 'analyzers', 'clones']) {
      expect(parsed).not.toHaveProperty(part);
    }
  });

  it.each<[string, string, unknown]>([
    ['a cached flag that is not a boolean', 'cached', 'yes'],
    ['a head that is not text', 'head', 7],
    ['a diff that is not an object', 'diff', 'big'],
    [
      'a diff without a file count',
      'diff',
      { tsFiles: 1, added: 1, removed: 1 },
    ],
    [
      'a diff without a TypeScript count',
      'diff',
      { files: 1, added: 1, removed: 1 },
    ],
    [
      'a diff without added lines',
      'diff',
      { files: 1, tsFiles: 1, removed: 1 },
    ],
    [
      'a diff with removed lines as text',
      'diff',
      { files: 1, tsFiles: 1, added: 1, removed: '1' },
    ],
    ['a diff that is null', 'diff', null],
    ['analyzers that are null', 'analyzers', null],
    ['analyzers that are not an object', 'analyzers', []],
    [
      'analyzers whose ran is not a list',
      'analyzers',
      { ran: {}, skipped: [] },
    ],
    [
      'analyzers whose skipped is not a list',
      'analyzers',
      { ran: [], skipped: 'none' },
    ],
    ['analyzers without a skipped list', 'analyzers', { ran: [] }],
    [
      'a run without a time',
      'analyzers',
      { ran: [{ tool: 'tsc', provider: 'typescript' }], skipped: [] },
    ],
    [
      'a run without a tool',
      'analyzers',
      { ran: [{ provider: 'typescript', ms: 1 }], skipped: [] },
    ],
    [
      'a run without a provider',
      'analyzers',
      { ran: [{ tool: 'tsc', ms: 1 }], skipped: [] },
    ],
    ['a run that is not an object', 'analyzers', { ran: ['tsc'], skipped: [] }],
    [
      'a good run beside a bad one',
      'analyzers',
      {
        ran: [{ tool: 'tsc', provider: 'typescript', ms: 1 }, { tool: 'knip' }],
        skipped: [],
      },
    ],
    [
      'a skip of no known reason',
      'analyzers',
      { ran: [], skipped: [{ tool: 'knip', provider: 'knip', why: 'bored' }] },
    ],
    [
      'a skip without a reason',
      'analyzers',
      { ran: [], skipped: [{ tool: 'knip', provider: 'knip' }] },
    ],
    [
      'a skip without a tool',
      'analyzers',
      { ran: [], skipped: [{ provider: 'knip', why: 'off' }] },
    ],
    [
      'a skip without a provider',
      'analyzers',
      { ran: [], skipped: [{ tool: 'knip', why: 'off' }] },
    ],
    ['clone counts that are not an object', 'clones', 3],
    [
      'clone counts without a judged count',
      'clones',
      { reshaped: 0, released: 0 },
    ],
    [
      'clone counts without a reshaped count',
      'clones',
      { judged: 1, released: 0 },
    ],
    [
      'clone counts with released as text',
      'clones',
      { judged: 1, reshaped: 0, released: '2' },
    ],
  ])('drops %s, and keeps the rest of the row', (_label, key, value) => {
    const [parsed] = parseRuns(JSON.stringify({ ...CHECKED, [key]: value }));
    expect(parsed).toStrictEqual(
      Object.fromEntries(
        Object.entries(CHECKED).filter(([field]) => field !== key),
      ),
    );
  });

  it('keeps one good run beside an empty skip list', () => {
    const analyzers = {
      ran: [{ tool: 'tsc', provider: 'typescript', ms: 0 }],
      skipped: [],
    };
    const [parsed] = parseRuns(JSON.stringify({ ...GATE, analyzers }));
    expect(parsed).toStrictEqual({ ...GATE, analyzers });
  });
});

const LOCK: LockRow = {
  v: 1,
  kind: 'lock',
  repo: 'app',
  branch: 'main',
  startedAt: '2026-11-19T10:00:00.000Z',
  finishedAt: '2026-11-19T10:30:00.000Z',
  command: 'npm',
  commandHash: '0123456789abcdef',
  exitCode: 0,
  outcome: 'ran',
  lock: {
    queuedMs: 60_000,
    heldMs: 1_740_000,
    holderOnArrival: 'app (push) is mutating',
    depthOnArrival: 1,
  },
  machine: MACHINE,
};

describe('a stryker run over its hook budget (#317)', () => {
  const OVER = {
    ...GATE,
    outcome: 'over-budget',
    stryker: { ...GATE.stryker, budgetMs: 150_000, overBudget: 'run' },
  };

  it('round-trips the budget and what it cut', () => {
    expect(parseRuns(JSON.stringify(OVER))).toEqual([OVER]);
  });

  it('keeps a re-test cut by the budget', () => {
    const retest = {
      ...OVER,
      stryker: { ...OVER.stryker, overBudget: 'retest' },
    };
    expect(parseRuns(JSON.stringify(retest))).toEqual([retest]);
  });

  it('drops a budget or a cut that is malformed, and keeps the rest', () => {
    const row = {
      ...OVER,
      stryker: { ...OVER.stryker, budgetMs: '2m', overBudget: 'soon' },
    };
    const [parsed] = parseRuns(JSON.stringify(row));
    expect(parsed?.kind === 'gate' && parsed.stryker).toEqual(GATE.stryker);
  });

  it('reads a row written before budgets unchanged', () => {
    const [parsed] = parseRuns(JSON.stringify(GATE));
    expect(parsed?.kind === 'gate' && parsed.stryker).not.toHaveProperty(
      'overBudget',
    );
  });
});

describe('a gate whose stryker run was stopped at its hold cap (#421)', () => {
  const CAPPED: GateRow = { ...GATE, outcome: 'hold-capped', capMs: 1_200_000 };

  it('round-trips the cap', () => {
    expect(parseRuns(JSON.stringify(CAPPED))).toEqual([CAPPED]);
  });

  it('drops a cap that is not a number, and reads an older row with none', () => {
    const [parsed] = parseRuns(JSON.stringify({ ...CAPPED, capMs: '20m' }));
    expect(parsed).not.toHaveProperty('capMs');
    expect(parseRuns(JSON.stringify(GATE))[0]).not.toHaveProperty('capMs');
  });
});

describe('a run’s cache reuse and re-test cap (#379)', () => {
  const COLD = {
    ...GATE,
    stryker: { ...GATE.stryker, fromCache: 92, retestCap: 'cold' },
  };

  it.each(['limit', 'cold', 'all'])('round-trips a cap of %s', (cap) => {
    const row = { ...COLD, stryker: { ...COLD.stryker, retestCap: cap } };
    expect(parseRuns(JSON.stringify(row))).toEqual([row]);
  });

  it('drops a reuse count or a cap that is malformed, and keeps the rest', () => {
    const row = {
      ...COLD,
      stryker: { ...COLD.stryker, fromCache: '92', retestCap: 'warm' },
    };
    const [parsed] = parseRuns(JSON.stringify(row));
    expect(parsed?.kind === 'gate' && parsed.stryker).toEqual(GATE.stryker);
  });
});

describe('an abandoned gate’s row (#317)', () => {
  const ABANDONED = {
    v: 1,
    kind: 'gate',
    rung: 'commit',
    repo: 'dialed.run',
    startedAt: GATE.startedAt,
    finishedAt: GATE.finishedAt,
    outcome: 'abandoned',
    phase: 'running eslint',
  };

  it('round-trips the phase it was in', () => {
    expect(parseRuns(JSON.stringify(ABANDONED))).toEqual([ABANDONED]);
  });

  it('drops a phase that is not text, and keeps the row', () => {
    const [parsed] = parseRuns(JSON.stringify({ ...ABANDONED, phase: 3 }));
    expect(parsed).toEqual({ ...ABANDONED, phase: undefined });
    expect(parsed).not.toHaveProperty('phase');
  });
});

describe('lock rows (#201)', () => {
  it('round-trips a lock row', () => {
    const file = path.join(directory, 'runs.jsonl');
    expect(appendRun(file, LOCK)).toBeUndefined();
    expect(parseRuns(readFileSync(file, 'utf8'))).toEqual([LOCK]);
  });

  it('keeps the signal of a run that was killed', () => {
    const killed: LockRow = {
      ...LOCK,
      exitCode: 130,
      signal: 'SIGINT',
      outcome: 'killed',
    };
    expect(parseRuns(JSON.stringify(killed))).toEqual([killed]);
  });

  it('reads a row that took no lock, with no lock part', () => {
    const unserialized: LockRow = {
      ...LOCK,
      outcome: 'unserialized',
      lock: undefined,
    };
    const [parsed] = parseRuns(JSON.stringify(unserialized));
    expect(parsed).toEqual(unserialized);
    expect(parsed).not.toHaveProperty('lock');
    expect(parsed).not.toHaveProperty('signal');
  });

  it.each<[string, Record<string, unknown>]>([
    ['without a command', { ...LOCK, command: undefined }],
    ['without a command hash', { ...LOCK, commandHash: 5 }],
    ['without an exit code', { ...LOCK, exitCode: '0' }],
    ['without an outcome', { ...LOCK, outcome: undefined }],
  ])('skips a lock row %s', (_label, row) => {
    const text = [JSON.stringify(row), JSON.stringify(SHIP)].join('\n');
    expect(parseRuns(text)).toEqual([SHIP]);
  });

  it('drops a signal that is not a string', () => {
    const [parsed] = parseRuns(JSON.stringify({ ...LOCK, signal: 2 }));
    expect(parsed).toEqual(LOCK);
  });

  it('round-trips the cap of a run stopped at it (#421)', () => {
    const capped: LockRow = {
      ...LOCK,
      exitCode: 124,
      signal: 'SIGINT',
      outcome: 'hold-capped',
      capMs: 1_200_000,
    };
    expect(parseRuns(JSON.stringify(capped))).toEqual([capped]);
  });

  it('reads a row written before caps, with no cap (#421)', () => {
    const [parsed] = parseRuns(JSON.stringify(LOCK));
    expect(parsed).not.toHaveProperty('capMs');
  });

  it('drops a cap that is not a number (#421)', () => {
    const [parsed] = parseRuns(JSON.stringify({ ...LOCK, capMs: '20m' }));
    expect(parsed).toEqual(LOCK);
  });
});

describe('sampleMachine', () => {
  it('reads the 1-minute load and free memory in MB, rounded', () => {
    expect(
      sampleMachine({
        loadavg: () => [6.123, 5, 4],
        freemem: () => 2.5 * 1024 * 1024 * 1024,
      }),
    ).toEqual({ load1: 6.12, freeMb: 2560 });
  });

  it('reads the real machine', () => {
    const sample = sampleMachine();
    expect(sample.load1).toBeGreaterThanOrEqual(0);
    expect(sample.freeMb).toBeGreaterThan(0);
  });
});

describe('concurrencyOf', () => {
  it.each([
    ['{"concurrency":4}', '4'],
    ['{"concurrency":"50%"}', '50%'],
    ['{"testRunner":"vitest"}', 'default'],
    ['{"concurrency":true}', 'default'],
    ['not json', 'default'],
  ])('reads %s as %s', (config, expected) => {
    expect(concurrencyOf(config)).toBe(expected);
  });
});
