import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { type JsonFileResult, parseJsonText } from '../src/json-file.js';
import {
  describeHolder,
  type Holder,
  type LockCommandHolder,
  holderEnvironment,
  parseRunSummary,
  holderCommandOf,
  holderIn,
  holderPath,
  lockQueue,
  parentOf,
  progressPluginBeside,
  PROGRESS_REPORTER,
  readHolder,
} from '../src/lock-holder.js';

const MINUTE = 60_000;

const isAlive = (): boolean => true;

function reading(content: string): () => JsonFileResult {
  return () => parseJsonText(content);
}

function missing(): JsonFileResult {
  return { parsed: undefined };
}

const mutating: Holder = {
  repo: '/Users/someone/dev/dialed-163',
  rung: 'push',
  pid: 4242,
  startedAt: 1_000_000,
  phase: 'mutating',
  tested: 160,
  total: 258,
  reused: 0,
  survived: 3,
  mutatingSince: 1_000_000,
};

describe('holderPath', () => {
  it('puts the holder file beside the lock', () => {
    expect(holderPath('/locks/gate.lock')).toBe('/locks/gate.lock.holder.json');
  });
});

describe('readHolder', () => {
  it('reads a well-formed holder whose pid is alive', () => {
    expect(
      readHolder('/h.json', reading(JSON.stringify(mutating)), isAlive),
    ).toEqual(mutating);
  });

  it('reads a holder with no mutatingSince yet', () => {
    const starting: Holder = {
      repo: '/r/app',
      rung: 'commit',
      pid: 7,
      startedAt: 5,
      phase: 'starting',
      tested: 0,
      total: 0,
      reused: 0,
      survived: 0,
    };
    const read = readHolder(
      '/h.json',
      reading(JSON.stringify(starting)),
      isAlive,
    );
    expect(read).toEqual(starting);
    expect(read).not.toHaveProperty('mutatingSince');
  });

  it('passes the path to the reader and the pid to the liveness check', () => {
    const paths: string[] = [];
    const pids: number[] = [];
    readHolder(
      '/locks/x.holder.json',
      (path) => {
        paths.push(path);
        return parseJsonText(JSON.stringify(mutating));
      },
      (pid) => {
        pids.push(pid);
        return true;
      },
    );
    expect(paths).toEqual(['/locks/x.holder.json']);
    expect(pids).toEqual([4242]);
  });

  it('gives undefined for a missing file', () => {
    expect(readHolder('/h.json', missing, isAlive)).toBeUndefined();
  });

  it('gives undefined for garbage', () => {
    expect(
      readHolder('/h.json', reading('{not json'), isAlive),
    ).toBeUndefined();
  });

  it('gives undefined for JSON that is not an object', () => {
    expect(readHolder('/h.json', reading('[1,2]'), isAlive)).toBeUndefined();
    expect(readHolder('/h.json', reading('null'), isAlive)).toBeUndefined();
    expect(readHolder('/h.json', reading('"x"'), isAlive)).toBeUndefined();
  });

  it('gives undefined for a stale holder whose pid is dead', () => {
    expect(
      readHolder('/h.json', reading(JSON.stringify(mutating)), () => false),
    ).toBeUndefined();
  });

  it.each([
    ['repo', 42],
    ['rung', 'deploy'],
    ['pid', '4242'],
    ['startedAt', 'yesterday'],
    ['phase', 'finishing'],
    ['tested', '1'],
    ['total', undefined],
    ['reused', false],
    ['survived', '0'],
    ['mutatingSince', 'now'],
  ])('gives undefined when %s is %j', (field, value) => {
    const broken = { ...mutating, [field]: value };
    expect(
      readHolder('/h.json', reading(JSON.stringify(broken)), isAlive),
    ).toBeUndefined();
  });

  it('gives undefined for a non-finite number', () => {
    const content = JSON.stringify(mutating).replace(
      '"tested":160',
      '"tested":1e999',
    );
    expect(readHolder('/h.json', reading(content), isAlive)).toBeUndefined();
  });

  it('keeps only the known fields', () => {
    const extra = { ...mutating, secret: 'x' };
    expect(
      readHolder('/h.json', reading(JSON.stringify(extra)), isAlive),
    ).not.toHaveProperty('secret');
  });
});

describe('describeHolder', () => {
  it('names the repo by its basename and the rung', () => {
    const starting: Holder = { ...mutating, phase: 'starting' };
    expect(describeHolder(starting, 2_000_000)).toBe(
      'dialed-163 (push) is starting mutation testing',
    );
  });

  it('describes the dry run', () => {
    const dryRun: Holder = { ...mutating, rung: 'commit', phase: 'dry-run' };
    expect(describeHolder(dryRun, 2_000_000)).toBe(
      'dialed-163 (commit) is running the dry run',
    );
  });

  it('gives progress and the time left while mutating', () => {
    // 160 mutants in 4 minutes is 40/min; 98 remain, about 2.45 minutes.
    expect(describeHolder(mutating, 1_000_000 + 4 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 62% (160/258), ~2m left',
    );
  });

  it('estimates from the mutants actually run, not the reused ones', () => {
    // 100 reused arrive at once; 60 run in 6 minutes is 10/min; 98 remain.
    const incremental: Holder = { ...mutating, reused: 100 };
    expect(describeHolder(incremental, 1_000_000 + 6 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 62% (160/258), ~10m left',
    );
  });

  it('says hours when the run is long', () => {
    // 10 mutants in 10 minutes is 1/min; 248 remain, 4h 8m.
    const slow: Holder = { ...mutating, tested: 10 };
    expect(describeHolder(slow, 1_000_000 + 10 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 3% (10/258), ~4h 8m left',
    );
  });

  it('says under a minute when nearly done', () => {
    const nearly: Holder = { ...mutating, tested: 257 };
    expect(describeHolder(nearly, 1_000_000 + 10 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 99% (257/258), <1m left',
    );
  });

  it('says one minute, not under a minute, at exactly one minute left', () => {
    // 10 mutants in 10 minutes is 1/min; 1 remains.
    const oneLeft: Holder = { ...mutating, tested: 10, total: 11 };
    expect(describeHolder(oneLeft, 1_000_000 + 10 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 90% (10/11), ~1m left',
    );
  });

  it('says minutes, not hours, at 59 minutes left', () => {
    const almost: Holder = { ...mutating, tested: 10, total: 69 };
    expect(describeHolder(almost, 1_000_000 + 10 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 14% (10/69), ~59m left',
    );
  });

  it('says one hour at exactly sixty minutes left', () => {
    const hour: Holder = { ...mutating, tested: 10, total: 70 };
    expect(describeHolder(hour, 1_000_000 + 10 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 14% (10/70), ~1h 0m left',
    );
  });

  it('omits the time left before any mutant has run', () => {
    const fresh: Holder = { ...mutating, tested: 0 };
    expect(describeHolder(fresh, 1_000_000 + MINUTE)).toBe(
      'dialed-163 (push) is mutating, 0% (0/258)',
    );
  });

  it('omits the time left when only reused mutants are in', () => {
    const reusedOnly: Holder = { ...mutating, tested: 50, reused: 50 };
    expect(describeHolder(reusedOnly, 1_000_000 + MINUTE)).toBe(
      'dialed-163 (push) is mutating, 19% (50/258)',
    );
  });

  it('omits the time left with no mutatingSince', () => {
    const { mutatingSince: _omitted, ...rest } = mutating;
    expect(describeHolder(rest, 1_000_000 + 4 * MINUTE)).toBe(
      'dialed-163 (push) is mutating, 62% (160/258)',
    );
  });

  it('omits the time left when no time has passed', () => {
    expect(describeHolder(mutating, 1_000_000)).toBe(
      'dialed-163 (push) is mutating, 62% (160/258)',
    );
  });

  it('omits the percentage when there is nothing to mutate', () => {
    const empty: Holder = { ...mutating, tested: 0, total: 0 };
    expect(describeHolder(empty, 1_000_000 + MINUTE)).toBe(
      'dialed-163 (push) is mutating',
    );
  });
});

const running: LockCommandHolder = {
  kind: 'lock',
  repo: '/Users/someone/dev/app',
  pid: 777,
  startedAt: 1_000_000,
  command: 'npm',
};

describe('a guardrails lock holder (#201)', () => {
  it('reads one whose pid is alive, dropping the token and unknown fields', () => {
    const file = { ...running, token: 'abc', extra: 1 };
    expect(
      readHolder('/h.json', reading(JSON.stringify(file)), isAlive),
    ).toEqual(running);
  });

  it('asks whether its pid is alive', () => {
    expect(
      readHolder('/h.json', reading(JSON.stringify(running)), () => false),
    ).toBeUndefined();
  });

  it.each([
    ['command', undefined],
    ['command', 3],
    ['repo', 1],
    ['pid', 'x'],
    ['startedAt', undefined],
    ['kind', 'build'],
  ])('gives undefined when %s is %j', (field, value) => {
    const broken = { ...running, [field]: value };
    expect(
      readHolder('/h.json', reading(JSON.stringify(broken)), isAlive),
    ).toBeUndefined();
  });

  it('reads no holder of a kind it does not know, stryker-shaped or not', () => {
    const other = { ...mutating, kind: 'build' };
    expect(
      readHolder('/h.json', reading(JSON.stringify(other)), isAlive),
    ).toBeUndefined();
  });

  it('still reads a stryker holder, which has no kind', () => {
    expect(
      readHolder('/h.json', reading(JSON.stringify(mutating)), isAlive),
    ).toEqual(mutating);
  });

  it('names the checkout, the command and how long it has held the lock', () => {
    expect(describeHolder(running, 1_000_000 + 12 * MINUTE + 59_000)).toBe(
      'app is running npm under guardrails lock, 12m so far',
    );
  });

  it('says under a minute for a fresh hold, and hours for a long one', () => {
    expect(describeHolder(running, 1_000_000 + 59_000)).toBe(
      'app is running npm under guardrails lock, <1m so far',
    );
    expect(describeHolder(running, 1_000_000 + 125 * MINUTE)).toBe(
      'app is running npm under guardrails lock, 2h 5m so far',
    );
  });

  it('says one minute at exactly a minute, and hours from sixty', () => {
    expect(describeHolder(running, 1_000_000 + MINUTE)).toBe(
      'app is running npm under guardrails lock, 1m so far',
    );
    expect(describeHolder(running, 1_000_000 + 60 * MINUTE - 1)).toBe(
      'app is running npm under guardrails lock, 59m so far',
    );
    expect(describeHolder(running, 1_000_000 + 60 * MINUTE)).toBe(
      'app is running npm under guardrails lock, 1h 0m so far',
    );
  });

  it('reads a clock behind the start as no time so far', () => {
    expect(describeHolder(running, 0)).toBe(
      'app is running npm under guardrails lock, <1m so far',
    );
  });
});

describe('a guardrails lock holder with a hold cap (#421)', () => {
  const capped: LockCommandHolder = { ...running, capMs: 20 * MINUTE };

  it('reads the cap', () => {
    expect(
      readHolder('/h.json', reading(JSON.stringify(capped)), isAlive),
    ).toEqual(capped);
  });

  it('drops a cap that is not a number', () => {
    const file = { ...running, capMs: '20m' };
    expect(
      readHolder('/h.json', reading(JSON.stringify(file)), isAlive),
    ).toEqual(running);
  });

  it('says the cap after how long it has held the lock', () => {
    expect(describeHolder(capped, 1_000_000 + 41 * MINUTE)).toBe(
      'app is running npm under guardrails lock, 41m so far (cap 20m)',
    );
  });
});

describe('holderIn (#421)', () => {
  it('finds none for a missing or unreadable file', () => {
    expect(holderIn('/h.json', missing)).toBeUndefined();
    expect(holderIn('/h.json', reading('{'))).toBeUndefined();
  });

  it('reads a holder without asking whether its pid is alive', () => {
    expect(holderIn('/h.json', reading(JSON.stringify(mutating)))).toEqual(
      mutating,
    );
  });
});

describe('holderCommandOf (#421)', () => {
  it('names a guardrails lock holder by its command', () => {
    expect(holderCommandOf(running)).toBe('npm');
  });

  it.each([
    [{ phase: 'starting' }, 'stryker (push), starting'],
    [{ phase: 'dry-run' }, 'stryker (push), dry run'],
    [{}, 'stryker (push), mutating 62%'],
    [{ total: 0, tested: 0 }, 'stryker (push), mutating'],
  ] as const)(
    'names a stryker holder %o by its rung and phase',
    (over, name) => {
      expect(
        holderCommandOf({ ...mutating, tested: 62, total: 100, ...over }),
      ).toBe(name);
    },
  );
});

describe('parentOf (#421)', () => {
  it('gives the parent of a listed pid', () => {
    expect(parentOf('  500   400 node stryker run\n', 500)).toBe(400);
  });

  it('gives undefined for a pid ps does not list', () => {
    expect(parentOf('  500   400 node stryker run\n', 501)).toBeUndefined();
  });
});

const QUEUE_LOCK = '/Users/me/.guardrails-gate.lock';

// lockf 400 holds the lock: its child 500 is stryker. Three others wait (401
// with a lockf path, 402 with flock, 403 ours: its parent is pid 99). A
// zero-wait probe, a waiter on a different lock and on a lock whose path
// merely starts with this one, and an editor naming the lock never count.
const QUEUE_PS = [
  '  400   300 lockf -k -s -t 10800 /Users/me/.guardrails-gate.lock /bin/sh -c node gate --mode=push',
  '  500   400 node /repo/node_modules/.bin/stryker run',
  '  401   301 /usr/bin/lockf -k -s -t 60 /Users/me/.guardrails-gate.lock stryker run',
  '  402   302 flock -w 60 -E 75 /Users/me/.guardrails-gate.lock stryker run',
  '  403    99 lockf -k -s -t 10800 /Users/me/.guardrails-gate.lock stryker run',
  '  404   304 lockf -k -s -t 0 /Users/me/.guardrails-gate.lock true',
  '  405   305 lockf -k -s -t 60 /locks/other.lock stryker run',
  '  406   306 lockf -k -s -t 60 /Users/me/.guardrails-gate.lock2 stryker run',
  '  407   307 vim /Users/me/.guardrails-gate.lock notes',
  '',
].join('\n');

describe('lockQueue', () => {
  it('counts the others waiting, leaving out the holder, us and probes', () => {
    expect(lockQueue(QUEUE_PS, QUEUE_LOCK, 99)).toEqual({
      waiting: 2,
      isHeldBySelf: false,
    });
  });

  it('counts every waiter for a process with none of its own', () => {
    expect(lockQueue(QUEUE_PS, QUEUE_LOCK, 1)).toEqual({
      waiting: 3,
      isHeldBySelf: false,
    });
  });

  it('knows when our own locker is the one holding the lock', () => {
    expect(lockQueue(QUEUE_PS, QUEUE_LOCK, 300)).toEqual({
      waiting: 3,
      isHeldBySelf: true,
    });
  });

  it('does not take our waiting locker for the holder', () => {
    expect(lockQueue(QUEUE_PS, QUEUE_LOCK, 301).isHeldBySelf).toBe(false);
  });

  it('does not take a child of a locker on another lock as holding this one', () => {
    expect(lockQueue(QUEUE_PS, '/locks/other.lock', 305)).toEqual({
      waiting: 0,
      isHeldBySelf: false,
    });
  });

  it('counts the waiters on another lock for that lock', () => {
    expect(lockQueue(QUEUE_PS, '/locks/other.lock', 1).waiting).toBe(1);
  });

  it('skips lines that do not start with a pid and a ppid', () => {
    const garbled = [
      'x 300 lockf -k -s -t 60 /Users/me/.guardrails-gate.lock stryker run',
      '401 y lockf -k -s -t 60 /Users/me/.guardrails-gate.lock stryker run',
      '402 x node child',
    ].join('\n');
    expect(lockQueue(garbled, QUEUE_LOCK, 300)).toEqual({
      waiting: 0,
      isHeldBySelf: false,
    });
  });

  it('counts none in empty output', () => {
    expect(lockQueue('', QUEUE_LOCK, 99)).toEqual({
      waiting: 0,
      isHeldBySelf: false,
    });
  });
});

describe('holderEnvironment', () => {
  it('names the holder file beside the lock, the rung and the repo', () => {
    expect(holderEnvironment('/locks/gate.lock', 'push', '/r/app')).toEqual({
      GUARDRAILS_LOCK_HOLDER_FILE: '/locks/gate.lock.holder.json',
      GUARDRAILS_LOCK_RUNG: 'push',
      GUARDRAILS_LOCK_REPO: '/r/app',
      GUARDRAILS_RUN_SUMMARY_FILE: path.join(
        '/r/app',
        'reports',
        'guardrails-run.json',
      ),
    });
  });
});

describe('PROGRESS_REPORTER', () => {
  it('is the name the plugin registers', () => {
    expect(PROGRESS_REPORTER).toBe('guardrails-progress');
  });
});

describe('progressPluginBeside', () => {
  it('finds the built plugin next to the running module', () => {
    const asked: string[] = [];
    const found = progressPluginBeside('file:///pkg/dist/cli.mjs', (file) => {
      asked.push(file);
      return true;
    });
    expect(found).toBe('/pkg/dist/stryker-progress-plugin.mjs');
    expect(asked).toEqual(['/pkg/dist/stryker-progress-plugin.mjs']);
  });

  it('gives undefined when no built plugin is there', () => {
    expect(
      progressPluginBeside('file:///pkg/src/verify/index.ts', () => false),
    ).toBeUndefined();
  });
});

describe('parseRunSummary (#176)', () => {
  it('reads every time and count the plugin writes', () => {
    const summary = {
      startedAt: 1,
      planReadyAt: 2,
      reportReadyAt: 3,
      total: 10,
      reused: 4,
    };
    expect(parseRunSummary(JSON.stringify(summary))).toEqual(summary);
  });

  it('reads a run that stopped before its plan was ready', () => {
    expect(parseRunSummary('{"startedAt":1,"total":0,"reused":0}')).toEqual({
      startedAt: 1,
      total: 0,
      reused: 0,
    });
  });

  it.each([
    ['not JSON', 'nope'],
    ['not an object', '[]'],
    ['no start', '{"total":0,"reused":0}'],
    ['a non-numeric count', '{"startedAt":1,"total":"0","reused":0}'],
    ['a non-numeric reuse', '{"startedAt":1,"total":0,"reused":null}'],
  ])('reads nothing from %s', (_label, text) => {
    expect(parseRunSummary(text)).toBeUndefined();
  });

  it('drops a time that is not a number', () => {
    expect(
      parseRunSummary(
        '{"startedAt":1,"planReadyAt":"x","reportReadyAt":3,"total":0,"reused":0}',
      ),
    ).toEqual({ startedAt: 1, reportReadyAt: 3, total: 0, reused: 0 });
  });
});

describe('parseRunSummary: what timeouts cost (#236)', () => {
  const BASE = { startedAt: 1, total: 3, reused: 0 };
  const TIMEOUTS = {
    wallClock: 2,
    hitLimit: 1,
    budgetMs: 13_000,
    wallClockGapMs: 22_000,
    otherGapMs: 3000,
    byFile: [{ file: 'src/table.ts', count: 2, firstLine: 3, lastLine: 9 }],
  };
  const SETTINGS = {
    timeoutMS: 5000,
    timeoutFactor: 1.5,
    concurrency: 4,
    dryRunNetMs: 1200,
    dryRunOverheadMs: 90_000,
  };

  function parsed(extra: Record<string, unknown>): unknown {
    return parseRunSummary(JSON.stringify({ ...BASE, ...extra }));
  }

  it('reads the timeouts and the settings the plugin writes', () => {
    expect(parsed({ timeouts: TIMEOUTS, settings: SETTINGS })).toEqual({
      ...BASE,
      timeouts: TIMEOUTS,
      settings: SETTINGS,
    });
  });

  it('reads the settings it has, and drops one of the wrong kind', () => {
    expect(
      parsed({ settings: { timeoutMS: 5000, concurrency: '50%' } }),
    ).toEqual({ ...BASE, settings: { timeoutMS: 5000 } });
  });

  it.each([
    ['not an object', 'x'],
    ['empty', {}],
    ['of the wrong kind throughout', { timeoutMS: '1' }],
  ])('drops settings that are %s', (_label, settings) => {
    expect(parsed({ settings })).toEqual(BASE);
  });

  it.each([
    ['not an object', 7],
    ['missing a count', { ...TIMEOUTS, hitLimit: undefined }],
    ['with a time of the wrong kind', { ...TIMEOUTS, budgetMs: '1' }],
    ['with files that are not a list', { ...TIMEOUTS, byFile: {} }],
  ])('drops timeouts %s', (_label, timeouts) => {
    expect(parsed({ timeouts })).toEqual(BASE);
  });

  it('drops a file entry that is not all there, and keeps the rest', () => {
    const byFile = [
      TIMEOUTS.byFile[0],
      { file: 'src/a.ts', count: 1, firstLine: 1 },
      { file: 3, count: 1, firstLine: 1, lastLine: 1 },
      'src/b.ts',
      null,
    ];
    expect(parsed({ timeouts: { ...TIMEOUTS, byFile } })).toEqual({
      ...BASE,
      timeouts: TIMEOUTS,
    });
  });
});

describe('parseRunSummary: what the dry run ran (#200)', () => {
  const BASE = { startedAt: 1, total: 3, reused: 0 };

  function parsed(extra: Record<string, unknown>): unknown {
    return parseRunSummary(JSON.stringify({ ...BASE, ...extra }));
  }

  it('reads the dry run’s test and file counts', () => {
    expect(parsed({ dryRunCounts: { tests: 40, testFiles: 6 } })).toEqual({
      ...BASE,
      dryRunCounts: { tests: 40, testFiles: 6 },
    });
  });

  it('reads a test count without a file count', () => {
    expect(parsed({ dryRunCounts: { tests: 40 } })).toEqual({
      ...BASE,
      dryRunCounts: { tests: 40 },
    });
  });

  it.each([
    ['not an object', 4],
    ['without a test count', { testFiles: 2 }],
    ['with a test count of the wrong kind', { tests: '4' }],
  ])('drops dry-run counts that are %s', (_label, dryRunCounts) => {
    expect(parsed({ dryRunCounts })).toEqual(BASE);
  });

  it('drops a file count of the wrong kind, and keeps the test count', () => {
    expect(parsed({ dryRunCounts: { tests: 4, testFiles: '2' } })).toEqual({
      ...BASE,
      dryRunCounts: { tests: 4 },
    });
  });
});

describe('parseRunSummary: what the mutants stryker ran amounted to (#200)', () => {
  const BASE = { startedAt: 1, total: 3, reused: 0 };
  const RUNS = {
    ran: 3,
    testsCompleted: 45,
    coveredBy: 6,
    withCoveredBy: 2,
    static: 1,
    byMutator: {
      ConditionalExpression: { Killed: 1, Survived: 1 },
      StringLiteral: { Killed: 1 },
    },
  };

  function parsed(extra: Record<string, unknown>): unknown {
    return parseRunSummary(JSON.stringify({ ...BASE, ...extra }));
  }

  it('reads the tallies the plugin writes', () => {
    expect(parsed({ mutantRuns: RUNS })).toEqual({
      ...BASE,
      mutantRuns: RUNS,
    });
  });

  it.each([
    ['not an object', 'runs'],
    ['missing a count', { ...RUNS, static: undefined }],
    ['with a count of the wrong kind', { ...RUNS, testsCompleted: '45' }],
    ['with a mutator table that is not an object', { ...RUNS, byMutator: [] }],
  ])('drops tallies %s', (_label, mutantRuns) => {
    expect(parsed({ mutantRuns })).toEqual(BASE);
  });

  it('drops a status count that is not a number, and a mutator left with none', () => {
    const byMutator = {
      ConditionalExpression: { Killed: 1, Survived: 'one' },
      StringLiteral: { Killed: null },
      BooleanLiteral: 'Killed',
      // An array's entries are numbered counts, so only the object check drops it.
      ArrayDeclaration: [1, 2],
      // `Object.entries` throws on null, so the object check must come first.
      ObjectLiteral: null,
    };
    expect(parsed({ mutantRuns: { ...RUNS, byMutator } })).toEqual({
      ...BASE,
      mutantRuns: {
        ...RUNS,
        byMutator: { ConditionalExpression: { Killed: 1 } },
      },
    });
  });

  it('reads a mutator named like a prototype as a plain entry', () => {
    const summary = parseRunSummary(
      `{"startedAt":1,"total":1,"reused":0,"mutantRuns":{"ran":1,"testsCompleted":1,"coveredBy":0,"withCoveredBy":0,"static":0,"byMutator":{"__proto__":{"Killed":1}}}}`,
    );
    const byMutator = summary?.mutantRuns?.byMutator ?? {};
    expect(Object.entries(byMutator)).toEqual([['__proto__', { Killed: 1 }]]);
    expect(Object.getPrototypeOf(byMutator)).toBe(Object.prototype);
  });
});
