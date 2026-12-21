/**
#202 through `runVerify`: a timed-out mutant no test is named as killing is
re-tested once, alone, in a second stryker run, and the gate scores what
that run found. The selection and merge rules are tested in
`timeout-retest.test.ts`; this pins the wiring — the second run's
arguments, the cache it reads, and the verdict that comes out.

Stryker is faked: each call "writes" the next report in `reports` to the
report path and the incremental cache, the way stryker writes both.
*/
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { Violation } from '../../src/violation.js';
import { runCommitGate, runStopGate } from '../../src/gate.js';
import type { GateConfig } from '../../src/gate-decision.js';
import {
  computeFingerprint,
  serializeFingerprint,
} from '../../src/verify/cache-fingerprint.js';
import { parseIncrementalCache } from '../../src/verify/incremental-cache.js';
import { currentGatePhase } from '../../src/gate-phase.js';
import { isRecord } from '../../src/is-record.js';
import { parseJsonText } from '../../src/json-file.js';
import { runVerify } from '../../src/verify/index.js';
import { OVER_BUDGET_MARKER } from '../../src/verify/lock-violations.js';
import type { MutationRunRecord } from '../../src/verify/mutation-run.js';
import {
  RETESTED_REASON,
  timeoutKeys,
  unexaminedReason,
} from '../../src/verify/timeout-retest.js';
import {
  timeoutFixtureExec,
  writeTimeoutFixture,
} from '../timeout-retest-fixture.js';

const ROOT = '/repo';
const REPORT = path.join(ROOT, 'reports', 'mutation', 'mutation.json');
const CACHE = path.join(ROOT, 'reports', 'stryker-incremental.json');
const SIDECAR = path.join(
  ROOT,
  'reports',
  'stryker-incremental.fingerprint.json',
);
const STRYKER_CONFIG = '{"testRunner":"vitest"}';
const SUMMARY = path.join(ROOT, 'reports', 'guardrails-run.json');
const UNSETTLED = path.join(
  ROOT,
  'reports',
  'mutation',
  'guardrails-unsettled.json',
);

function sidecar(): string {
  const fingerprint = computeFingerprint({
    strykerVersion: '10.0.0',
    config: STRYKER_CONFIG,
    dependencies: { lockfiles: [] },
  });
  return fingerprint === undefined ? '' : serializeFingerprint(fingerprint);
}

interface MutantSpec {
  status: string;
  line: number;
  killedBy?: string[];
  testsCompleted?: number;
}

function mutant(spec: MutantSpec): Record<string, unknown> {
  return {
    id: String(spec.line),
    mutatorName: 'UpdateOperator',
    replacement: 'index--',
    status: spec.status,
    coveredBy: ['0'],
    location: {
      start: { line: spec.line, column: 3 },
      end: { line: spec.line, column: 10 },
    },
    ...(spec.killedBy !== undefined && { killedBy: spec.killedBy }),
    ...(spec.testsCompleted !== undefined && {
      testsCompleted: spec.testsCompleted,
    }),
  };
}

function report(...mutants: MutantSpec[]): string {
  return JSON.stringify({
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60 },
    files: {
      'src/foo.ts': {
        language: 'typescript',
        source: '',
        mutants: mutants.map((spec) => mutant(spec)),
      },
    },
    testFiles: {
      'test/foo.test.ts': { source: '', tests: [{ id: '0', name: 'foo' }] },
    },
  });
}

const KILLED = { status: 'Killed', line: 7, killedBy: ['0'] };
const TIMED_OUT = { status: 'Timeout', line: 3 };

/**
What one stryker call does: the report it writes, or none, and its exit.
*/
interface StrykerCall {
  report?: string;
  /**
  The cache it writes, when not the report itself.
  */
  cache?: string;
  code?: number;
  /**
  The process could not be started.
  */
  spawnFailed?: true;
  /**
  The process was killed by this signal.
  */
  signal?: NodeJS.Signals;
  /**
  The progress plugin's run summary it writes, as an object.
  */
  summary?: Record<string, unknown>;
  /**
  The run outlived the `timeoutMs` it was given and was stopped (#317).
  */
  timedOut?: true;
  /**
  What the run does to the clock while it runs, in milliseconds (#317).
  */
  takesMs?: number;
  /**
  The run goes on until its hold watch stops it: on fake timers, a second
  after it starts (#421).
  */
  holdCapped?: true;
}

/**
What a scripted stryker call exits with.
*/
function strykerResult(call: StrykerCall): ExecResult {
  return {
    stdout: '',
    stderr: '',
    code: call.code ?? 0,
    ...(call.spawnFailed !== undefined && { spawnFailed: call.spawnFailed }),
    ...(call.signal !== undefined && { signal: call.signal }),
    ...(call.timedOut !== undefined && { timedOut: call.timedOut }),
  };
}

/**
A scripted call that goes on until its hold watch aborts it, which the fake
timers make a second after it starts (#421).
*/
function untilStopped(
  call: StrykerCall,
  abort: AbortSignal | undefined,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    abort?.addEventListener('abort', () => {
      resolve(strykerResult({ ...call, timedOut: true }));
    });
    vi.advanceTimersByTime(1000);
  });
}

/**
A second changed file whose kills a warm cache holds (#379): five of them,
so the cache supplies most of a warm run's verdicts and the limit applies.
*/
const WARM_FILE = 'src/warm.ts';

const WARM_FILE_ENTRY = {
  language: 'typescript',
  source: '',
  mutants: [20, 21, 22, 23, 24].map((line) =>
    mutant({ status: 'Killed', line, killedBy: ['0'] }),
  ),
};

/**
A report or cache's text with the warm file's kills added, or the text as
it was when it is not a report.
*/
function withWarm(text: string): string {
  const { parsed } = parseJsonText(text);
  if (!isRecord(parsed) || !isRecord(parsed.files)) {
    return text;
  }
  return JSON.stringify({
    ...parsed,
    files: { ...parsed.files, [WARM_FILE]: WARM_FILE_ENTRY },
  });
}

/**
What every command but stryker and the lock answers: git's changed files,
the warm file among them for a warm run.
*/
function gitResult(args: readonly string[], isWarm: boolean): ExecResult {
  const changed = isWarm ? `src/foo.ts\n${WARM_FILE}\n` : 'src/foo.ts\n';
  return {
    stdout: args.includes('--name-only') ? changed : '',
    stderr: '',
    code: 0,
  };
}

function seedGateFiles(
  isWarm: boolean,
  cache: string | undefined,
  unsettled: string | undefined,
): Map<string, string> {
  const files = new Map<string, string>([
    [path.join(ROOT, 'stryker.conf.json'), STRYKER_CONFIG],
  ]);
  const seededCache = isWarm ? withWarm(cache ?? report()) : cache;
  if (seededCache !== undefined) {
    // A cache the gate keeps: its sidecar matches this checkout.
    files.set(CACHE, seededCache);
    files.set(SIDECAR, sidecar());
    files.set(
      path.join(
        ROOT,
        'node_modules',
        '@stryker-mutator',
        'core',
        'package.json',
      ),
      '{"version":"10.0.0"}',
    );
  }
  if (unsettled !== undefined) {
    files.set(UNSETTLED, unsettled);
  }
  return files;
}

function gate(
  calls: StrykerCall[],
  options: {
    retestLimit?: number;
    retestAll?: boolean;
    cache?: string;
    /**
    Seed a cache that supplies most of the run's verdicts, and add its
    kills to every report, so the run is warm and the limit applies (#379).
    */
    warm?: boolean;
    /**
    The rung, when not push; `lockPath` makes it stop.
    */
    profile?: 'commit' | 'push' | 'ci';
    lockPath?: string;
    /**
    The 1-based lock probe from which another gate holds the lock.
    */
    busyFromProbe?: number;
    /**
    When the gate's stryker run must stop by, epoch milliseconds (#317).
    */
    budgetEnd?: number;
    /**
    The unsettled-timeouts marker a killed run left behind (#317).
    */
    unsettled?: string;
    /**
    `mutationLock.maxHoldSeconds`, with `lockPath` (#421).
    */
    maxHoldSeconds?: number;
  } = {},
) {
  const isWarm = options.warm === true;
  const files = seedGateFiles(isWarm, options.cache, options.unsettled);
  const strykerArguments: string[][] = [];
  const cacheAtCall: (string | undefined)[] = [];
  const unsettledAtCall: (string | undefined)[] = [];
  const phaseAtCall: (string | undefined)[] = [];
  const phaseAtCacheRead: (string | undefined)[] = [];
  const budgets: (number | undefined)[] = [];
  /**
  What a scripted call leaves behind: the time it took, its report and cache,
  and its run summary.
  */
  const play = (call: StrykerCall): void => {
    if (call.takesMs !== undefined) {
      vi.setSystemTime(Date.now() + call.takesMs);
    }
    if (call.report !== undefined) {
      const warmed = (text: string) => (isWarm ? withWarm(text) : text);
      files.set(REPORT, warmed(call.report));
      files.set(CACHE, warmed(call.cache ?? call.report));
    }
    if (call.summary !== undefined) {
      files.set(SUMMARY, JSON.stringify(call.summary));
    }
  };
  const stryker = (
    args: string[],
    timeoutMs: number | undefined,
    abort?: AbortSignal,
  ): Promise<ExecResult> => {
    strykerArguments.push(args);
    cacheAtCall.push(files.get(CACHE));
    unsettledAtCall.push(files.get(UNSETTLED));
    phaseAtCall.push(currentGatePhase());
    budgets.push(timeoutMs);
    const call = calls[strykerArguments.length - 1] ?? {};
    play(call);
    return call.holdCapped === undefined
      ? Promise.resolve(strykerResult(call))
      : untilStopped(call, abort);
  };
  let probes = 0;
  // Free for the first run, held by another gate by the re-test.
  const probeLock = (): Promise<ExecResult> => {
    probes += 1;
    return Promise.resolve({
      stdout: '',
      stderr: '',
      code: probes >= (options.busyFromProbe ?? 2) ? 75 : 0,
    });
  };
  const exec: Exec = (command, args, execOptions) => {
    const timeoutMs = execOptions?.timeoutMs;
    if (command === 'stryker') {
      return stryker(args, timeoutMs);
    }
    if (command === 'lockf') {
      return args.at(-1) === 'true'
        ? probeLock()
        : stryker(args.slice(6), timeoutMs, execOptions?.abort);
    }
    return Promise.resolve(gitResult(args, isWarm));
  };
  const progress: string[] = [];
  const records: MutationRunRecord[] = [];
  const result = runVerify({
    repoRoot: ROOT,
    baseBranch: 'main',
    exec,
    ...(options.lockPath === undefined
      ? { profile: options.profile ?? 'push' }
      : {
          profile: options.profile ?? ('stop' as const),
          analyzerRungs: { stryker: 'stop' as const },
          mutationLock: {
            path: options.lockPath,
            config: {
              commitWaitSeconds: 60,
              pushWaitSeconds: 10_800,
              stopGraceSeconds: 30,
              minHoldSeconds: 1200,
              ...(options.maxHoldSeconds !== undefined && {
                maxHoldSeconds: options.maxHoldSeconds,
              }),
            },
          },
        }),
    resolveBin: (tool) => tool,
    analyzers: {
      eslint: 'off',
      tsc: 'off',
      knip: 'off',
      'npm-peers': 'off',
      'dependency-cruiser': 'off',
      stryker: 'required',
      dupes: 'off',
      complexity: 'off',
    },
    declaredProviders: new Set(['@stryker-mutator/core']),
    mutationScope: {
      lines: false,
      padding: 0,
      wholeFileAbove: 0,
      enclosing: false,
    },
    ...(options.retestLimit !== undefined && {
      mutationTimeoutRetestLimit: options.retestLimit,
    }),
    mutationTimeoutRetestAll: options.retestAll,
    ...(options.budgetEnd !== undefined && {
      mutationBudgetEnd: options.budgetEnd,
    }),
    readFile: (filePath) => {
      if (filePath === CACHE) {
        phaseAtCacheRead.push(currentGatePhase());
      }
      const text = files.get(filePath);
      return text === undefined
        ? Promise.reject(new Error('ENOENT'))
        : Promise.resolve(text);
    },
    writeFile: (filePath, contents) => {
      files.set(filePath, contents);
      return Promise.resolve();
    },
    removeFile: (filePath) => {
      files.delete(filePath);
      return Promise.resolve();
    },
    // The cache is newer than every test, so the gate keeps its verdicts.
    fileModifiedTime: (filePath) => Promise.resolve(filePath === CACHE ? 2 : 1),
    progress: (line) => {
      progress.push(line);
    },
    onMutationRun: (record) => {
      records.push(record);
    },
  });
  return {
    result,
    strykerArgs: strykerArguments,
    budgets,
    cacheAtCall,
    unsettledAtCall,
    phaseAtCall,
    phaseAtCacheRead,
    progress,
    records,
    files,
  };
}

function mutantsAt(cacheText = ''): unknown[] {
  return (
    parseIncrementalCache(cacheText)
      ?.files.get('src/foo.ts')
      ?.mutants.map((each) => [each.status, each.raw.id]) ?? []
  );
}

/**
A run summary whose timeouts are `costs`, the rest zero.
*/
function summaryWith(
  costs: Record<string, number>,
  mutatingMs = 0,
): Record<string, unknown> {
  return {
    startedAt: 1000,
    planReadyAt: 2000,
    reportReadyAt: 2000 + mutatingMs,
    total: 1,
    reused: 0,
    timeouts: {
      wallClock: 0,
      hitLimit: 0,
      budgetMs: 0,
      wallClockGapMs: 0,
      otherGapMs: 0,
      byFile: [],
      ...costs,
    },
  };
}

describe('a timed-out mutant is re-tested once, alone (#202)', () => {
  it('re-scores one that times out only under load as the survivor it is', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT) },
      {
        report: report(KILLED, {
          status: 'Survived',
          line: 3,
          testsCompleted: 1,
        }),
      },
    ]);
    const { violations } = await run.result;

    expect(run.strykerArgs).toHaveLength(2);
    expect(run.strykerArgs[1]).toEqual(
      expect.arrayContaining(['--incremental', '--concurrency', '1']),
    );
    const second = run.strykerArgs[1] ?? [];
    expect(second[second.indexOf('--mutate') + 1]).toBe('src/foo.ts:3-3');
    expect(mutantsAt(run.cacheAtCall[1])).toEqual([['Killed', '7']]);
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'stryker/survived',
        file: 'src/foo.ts',
        line: 3,
        message: expect.stringContaining(RETESTED_REASON),
      }),
    ]);
    expect(run.progress).toContain(
      'guardrails: re-testing 1 timed-out mutant alone, in one more stryker run, before counting it killed.',
    );
    expect(run.progress).toContain(
      'guardrails: re-test: 0 timed out again (killed), 1 re-scored.',
    );
    expect(run.records[0]?.stryker).toMatchObject({
      timeouts: 1,
      retested: 1,
      rescored: 1,
      unexamined: 0,
    });
  });

  it('keeps one that really hangs counted as killed', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT) },
      { report: report(KILLED, TIMED_OUT) },
    ]);
    const { violations } = await run.result;

    expect(run.strykerArgs).toHaveLength(2);
    expect(violations).toEqual([]);
    expect(mutantsAt(run.files.get(CACHE))).toEqual([
      ['Killed', '7'],
      ['Timeout', '3'],
    ]);
    expect(run.progress).toContain(
      'guardrails: re-test: 1 timed out again (killed), 0 re-scored.',
    );
    expect(run.records[0]?.stryker).toMatchObject({
      retested: 1,
      rescored: 0,
    });
  });

  it('records what the re-test measured, from its own summary (#236)', async () => {
    const run = gate([
      {
        report: report(KILLED, TIMED_OUT),
        summary: summaryWith({ wallClock: 1, budgetMs: 9000 }, 60_000),
      },
      {
        report: report(KILLED, TIMED_OUT),
        summary: summaryWith({ wallClock: 1, budgetMs: 4000 }, 7000),
      },
    ]);
    await run.result;
    expect(run.records[0]?.stryker).toMatchObject({
      mutatingMs: 60_000,
      timeoutCost: { wallClock: 1, budgetMs: 9000 },
      retested: 1,
      retestMutatingMs: 7000,
      retestBudgetMs: 4000,
      retestTimedOut: 1,
    });
  });

  it('records no re-test measurement from the first run’s summary', async () => {
    const run = gate([
      {
        report: report(KILLED, TIMED_OUT),
        summary: summaryWith({ wallClock: 1, budgetMs: 9000 }, 60_000),
      },
      { report: report(KILLED, TIMED_OUT) },
    ]);
    await run.result;
    const stryker = run.records[0]?.stryker;
    expect(stryker).toMatchObject({ retested: 1, mutatingMs: 60_000 });
    expect(stryker).not.toHaveProperty('retestMutatingMs');
    expect(stryker).not.toHaveProperty('retestBudgetMs');
    expect(stryker).not.toHaveProperty('retestTimedOut');
  });

  it('records no re-test measurement from a re-test stopped before its report', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT) },
      {
        report: report(KILLED, TIMED_OUT),
        summary: { startedAt: 1000, planReadyAt: 2000, total: 1, reused: 0 },
      },
    ]);
    await run.result;
    const stryker = run.records[0]?.stryker;
    expect(stryker).toMatchObject({ retested: 1 });
    expect(stryker).not.toHaveProperty('retestMutatingMs');
    expect(stryker).not.toHaveProperty('retestBudgetMs');
    expect(stryker).not.toHaveProperty('retestTimedOut');
  });

  it('runs stryker once when no timeout qualifies', async () => {
    const run = gate([
      { report: report(KILLED, { ...TIMED_OUT, killedBy: ['0'] }) },
    ]);
    const { violations } = await run.result;
    expect(run.strykerArgs).toHaveLength(1);
    expect(violations).toEqual([]);
    expect(run.records[0]?.stryker).not.toHaveProperty('retested');
  });

  it('runs stryker once for a Timeout the cache held before the run', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
      cache: report(TIMED_OUT),
    });
    await run.result;
    expect(mutantsAt(run.cacheAtCall[0])).toEqual([['Timeout', '3']]);
    expect(run.strykerArgs).toHaveLength(1);
  });

  it('runs stryker once when mutationTimeouts.retestLimit is 0', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
      retestLimit: 0,
      warm: true,
    });
    await run.result;
    expect(run.strykerArgs).toHaveLength(1);
  });

  it('reports every timeout as unexamined, and caches none, at a limit of 0 (#254)', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
      retestLimit: 0,
      warm: true,
    });
    const { violations } = await run.result;
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'stryker/timeout-unexamined',
        file: 'src/foo.ts',
        line: 3,
        severity: 'error',
        message: expect.stringContaining(unexaminedReason(0)),
      }),
    ]);
    expect(mutantsAt(run.files.get(CACHE))).toEqual([['Killed', '7']]);
    expect(run.records[0]?.stryker).toMatchObject({
      retested: 0,
      rescored: 0,
      unexamined: 1,
    });
    expect(run.progress).toContain(
      'guardrails: mutationTimeouts.retestLimit is 0, so 1 timed-out ' +
        'mutant is not re-tested alone. 1 is not counted as killed: ' +
        'reported as stryker/timeout-unexamined.',
    );
  });

  it('says "are" when a limit of 0 leaves two unexamined', async () => {
    const run = gate(
      [{ report: report(KILLED, { status: 'Timeout', line: 2 }, TIMED_OUT) }],
      { retestLimit: 0, warm: true },
    );
    const { violations } = await run.result;
    expect(violations).toHaveLength(2);
    expect(run.progress).toContain(
      'guardrails: mutationTimeouts.retestLimit is 0, so 2 timed-out ' +
        'mutants are not re-tested alone. 2 are not counted as killed: ' +
        'reported as stryker/timeout-unexamined.',
    );
  });

  it('says how many it left counted as killed when the cap bites', async () => {
    const run = gate(
      [
        { report: report({ status: 'Timeout', line: 2 }, TIMED_OUT) },
        { report: report({ status: 'Timeout', line: 2 }, TIMED_OUT) },
      ],
      { retestLimit: 1, warm: true },
    );
    const { violations } = await run.result;
    expect(run.progress).toContain(
      'guardrails: re-testing 1 of 2 timed-out mutants alone, in one more ' +
        'stryker run (at most 1: mutationTimeouts.retestLimit); 1 is not ' +
        'counted as killed: reported as stryker/timeout-unexamined.',
    );
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'stryker/timeout-unexamined',
        line: 3,
      }),
    ]);
    expect(run.records[0]?.stryker).toMatchObject({
      retested: 1,
      unexamined: 1,
    });
    const second = run.strykerArgs[1] ?? [];
    expect(second[second.indexOf('--mutate') + 1]).toBe('src/foo.ts:2-2');
  });

  it('launches the re-test over a cache with neither the planned nor the unexamined', async () => {
    const run = gate(
      [
        { report: report(KILLED, { status: 'Timeout', line: 2 }, TIMED_OUT) },
        { report: report(KILLED, { status: 'Timeout', line: 2 }) },
      ],
      { retestLimit: 1, warm: true },
    );
    await run.result;
    expect(mutantsAt(run.cacheAtCall[1])).toEqual([['Killed', '7']]);
    expect(mutantsAt(run.files.get(CACHE))).toEqual([
      ['Killed', '7'],
      ['Timeout', '2'],
    ]);
  });

  it('reports a failed re-test alongside timeouts past the cap (#391)', async () => {
    const run = gate(
      [
        { report: report(KILLED, { status: 'Timeout', line: 2 }, TIMED_OUT) },
        { code: 1 },
      ],
      { retestLimit: 1, warm: true },
    );
    const { violations } = await run.result;
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'stryker/timeout-unexamined',
        line: 2,
        message: expect.stringContaining('re-test produced no usable report'),
      }),
      expect.objectContaining({
        ruleId: 'stryker/timeout-unexamined',
        line: 3,
        message: expect.stringContaining(unexaminedReason(1)),
      }),
    ]);
    expect(run.records[0]?.stryker).toMatchObject({ unexamined: 2 });
    expect(mutantsAt(run.files.get(CACHE))).toEqual([['Killed', '7']]);
  });

  it('measures an unexamined timeout again on the next run, and re-tests it', async () => {
    const first = gate([{ report: report(KILLED, TIMED_OUT) }], {
      retestLimit: 0,
      warm: true,
    });
    await first.result;
    const next = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { cache: first.files.get(CACHE) ?? '' },
    );
    const { violations } = await next.result;
    expect(mutantsAt(next.cacheAtCall[0])).toEqual([['Killed', '7']]);
    const second = next.strykerArgs[1] ?? [];
    expect(second[second.indexOf('--mutate') + 1]).toBe('src/foo.ts:3-3');
    expect(violations).toEqual([]);
  });

  it('re-tests every candidate past the limit under --retest-all (#254)', async () => {
    const twelve = Array.from({ length: 12 }, (_, index) => ({
      status: 'Timeout',
      line: 11 + index,
    }));
    const run = gate(
      [
        { report: report(KILLED, ...twelve) },
        { report: report(KILLED, ...twelve) },
      ],
      { retestAll: true, warm: true },
    );
    const { violations } = await run.result;
    expect(run.progress).toContain(
      'guardrails: re-testing 12 timed-out mutants alone, in one more ' +
        'stryker run, before counting them killed.',
    );
    const second = run.strykerArgs[1] ?? [];
    expect(second[second.indexOf('--mutate') + 1]?.split(',')).toHaveLength(12);
    expect(violations).toEqual([]);
  });

  it('re-tests a Timeout the cache held under --retest-all (#254)', async () => {
    const run = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { cache: report(TIMED_OUT), retestAll: true },
    );
    await run.result;
    expect(run.strykerArgs).toHaveLength(2);
  });

  it('re-tests without the cache when the run left one it cannot read', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT), cache: '{"files":' },
      { report: report(KILLED, TIMED_OUT) },
    ]);
    const { violations } = await run.result;
    expect(run.strykerArgs).toHaveLength(2);
    expect(run.cacheAtCall[1]).toBeUndefined();
    expect(violations).toEqual([]);
  });

  it('keeps a timeout the re-test’s report does not hold, and says so', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT) },
      { report: report(KILLED) },
    ]);
    const { violations } = await run.result;
    expect(violations).toEqual([]);
    expect(run.progress).toContain(
      'guardrails: re-test: 0 timed out again (killed), 0 re-scored. 1 ' +
        'missing from its report stays counted as killed.',
    );
  });

  it.each(['push', 'ci'] as const)(
    'blocks at %s when a re-test crashes (#391)',
    async (profile) => {
      const run = gate(
        [
          {
            report: report(KILLED, TIMED_OUT, {
              status: 'Survived',
              line: 8,
              testsCompleted: 1,
            }),
          },
          { code: 1 },
        ],
        { profile },
      );
      const { violations } = await run.result;
      expect(violations).toEqual([
        expect.objectContaining({
          ruleId: 'stryker/timeout-unexamined',
          severity: 'error',
          line: 3,
          message: expect.stringContaining('re-test produced no usable report'),
        }),
        expect.objectContaining({ ruleId: 'stryker/survived', line: 8 }),
      ]);
      expect(run.progress).toContain(
        'guardrails: the re-test of 1 timed-out mutant did not finish ' +
          '(stryker exited 1 with no report). 1 is not counted as killed: reported as stryker/timeout-unexamined.',
      );
      expect(run.records[0]?.stryker).toMatchObject({
        retested: 1,
        rescored: 0,
        unexamined: 1,
      });
      expect(timeoutKeys(run.files.get(CACHE) ?? '').size).toBe(0);
    },
  );

  it('keeps the first verdict at commit when the re-test writes no report', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT) }, { code: 1 }], {
      profile: 'commit',
    });
    const { violations } = await run.result;
    expect(violations).toEqual([]);
    expect(run.progress).toContain(
      'guardrails: the re-test of 1 timed-out mutant did not finish ' +
        '(stryker exited 1 with no report), so it stays counted as killed.',
    );
    expect(run.files.get(REPORT)).toBe(report(KILLED, TIMED_OUT));
  });

  it('distinguishes a push lock timeout from a failed re-test (#391)', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-retest-'));
    try {
      const run = gate([{ report: report(TIMED_OUT) }, { code: 75 }], {
        profile: 'push',
        busyFromProbe: 3,
        lockPath: path.join(directory, 'gate.lock'),
      });
      const { violations } = await run.result;
      expect(violations).toEqual([]);
      expect(run.progress).toContainEqual(
        expect.stringContaining('the mutation lock was busy'),
      );
      expect(run.records[0]?.stryker).toMatchObject({ unexamined: 0 });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the timeouts as kills, and says so, when another gate holds the lock by the re-test', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-retest-'));
    try {
      const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
        lockPath: path.join(directory, 'gate.lock'),
      });
      const { violations } = await run.result;
      expect(run.strykerArgs).toHaveLength(1);
      expect(violations).toEqual([]);
      expect(run.progress).toContainEqual(
        expect.stringMatching(
          /^guardrails: the re-test of 1 timed-out mutant did not finish \(the mutation lock was busy: .+\), so it stays counted as killed\.$/,
        ),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const TWO_TIMED_OUT = [{ status: 'Timeout', line: 2 }, TIMED_OUT] as const;

  it('says "them" when it re-tests two and none are left out', async () => {
    const run = gate([
      { report: report(KILLED, ...TWO_TIMED_OUT) },
      { report: report(KILLED, ...TWO_TIMED_OUT) },
    ]);
    await run.result;
    expect(run.progress).toContain(
      'guardrails: re-testing 2 timed-out mutants alone, in one more ' +
        'stryker run, before counting them killed.',
    );
  });

  it('says "stay" when the cap leaves two out', async () => {
    const run = gate(
      [
        {
          report: report({ status: 'Timeout', line: 2 }, TIMED_OUT, {
            status: 'Timeout',
            line: 4,
          }),
        },
        { report: report({ status: 'Timeout', line: 2 }) },
      ],
      { retestLimit: 1, warm: true },
    );
    await run.result;
    expect(run.progress).toContain(
      'guardrails: re-testing 1 of 3 timed-out mutants alone, in one more ' +
        'stryker run (at most 1: mutationTimeouts.retestLimit); 2 are not ' +
        'counted as killed: reported as stryker/timeout-unexamined.',
    );
  });

  it('says "stay" when two are missing from the re-test’s report', async () => {
    const run = gate([
      { report: report(KILLED, ...TWO_TIMED_OUT) },
      { report: report(KILLED) },
    ]);
    await run.result;
    expect(run.progress).toContain(
      'guardrails: re-test: 0 timed out again (killed), 0 re-scored. 2 ' +
        'missing from its report stay counted as killed.',
    );
  });

  it('says "they stay" at commit when a re-test of two leaves no report', async () => {
    const run = gate(
      [{ report: report(KILLED, ...TWO_TIMED_OUT) }, { code: 1 }],
      { profile: 'commit' },
    );
    await run.result;
    expect(run.progress).toContain(
      'guardrails: the re-test of 2 timed-out mutants did not finish ' +
        '(stryker exited 1 with no report), so they stay counted as killed.',
    );
    expect(run.records[0]?.stryker).toMatchObject({
      retested: 2,
      rescored: 0,
    });
  });

  it('says stryker could not be started when the re-test cannot spawn it', async () => {
    const run = gate(
      [{ report: report(KILLED, TIMED_OUT) }, { spawnFailed: true, code: 1 }],
      { profile: 'commit' },
    );
    await run.result;
    expect(run.progress).toContain(
      'guardrails: the re-test of 1 timed-out mutant did not finish ' +
        '(stryker could not be started), so it stays counted as killed.',
    );
  });

  it('names the signal that stopped the re-test', async () => {
    const run = gate(
      [{ report: report(KILLED, TIMED_OUT) }, { signal: 'SIGTERM', code: 0 }],
      { profile: 'commit' },
    );
    await run.result;
    expect(run.progress).toContain(
      'guardrails: the re-test of 1 timed-out mutant did not finish ' +
        '(stryker was stopped by SIGTERM), so it stays counted as killed.',
    );
  });

  it('does not re-test when the first run could not start stryker', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT), spawnFailed: true, code: 1 },
      { report: report(KILLED, TIMED_OUT) },
    ]);
    await run.result;
    expect(run.strykerArgs).toHaveLength(1);
    expect(run.progress).not.toContainEqual(
      expect.stringContaining('re-testing'),
    );
  });

  it('does not re-test when another gate holds the lock for the first run', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-retest-'));
    try {
      const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
        lockPath: path.join(directory, 'gate.lock'),
        busyFromProbe: 1,
      });
      await run.result;
      expect(run.strykerArgs).toHaveLength(0);
      expect(run.progress).not.toContainEqual(
        expect.stringContaining('re-test'),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const SURVIVED = { status: 'Survived', line: 5, testsCompleted: 1 };

describe('a cold run re-tests every timeout (#379)', () => {
  const TWO_TIMEOUTS = [{ status: 'Timeout', line: 2 }, TIMED_OUT] as const;

  it('re-tests every timeout past the limit at push, and says why', async () => {
    const run = gate(
      [
        { report: report(KILLED, ...TWO_TIMEOUTS) },
        { report: report(KILLED, ...TWO_TIMEOUTS) },
      ],
      { retestLimit: 1 },
    );
    const { violations } = await run.result;
    expect(violations).toEqual([]);
    const second = run.strykerArgs[1] ?? [];
    expect(second[second.indexOf('--mutate') + 1]).toBe(
      'src/foo.ts:2-2,src/foo.ts:3-3',
    );
    expect(run.progress).toContain(
      'guardrails: re-testing all 2 timed-out mutants alone, in one more ' +
        'stryker run, before counting them killed: this run reused 0 of 3 ' +
        'verdicts from the cache, so mutationTimeouts.retestLimit (1) does ' +
        'not apply.',
    );
  });

  it('records the run as cold, and how much the cache supplied', async () => {
    const run = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { retestLimit: 0 },
    );
    await run.result;
    expect(run.records[0]?.stryker).toMatchObject({
      fromCache: 0,
      retestCap: 'cold',
    });
  });

  it('records a warm run as capped, and under --retest-all as all', async () => {
    const warm = gate([{ report: report(KILLED, TIMED_OUT) }], {
      retestLimit: 0,
      warm: true,
    });
    await warm.result;
    expect(warm.records[0]?.stryker).toMatchObject({
      fromCache: 5,
      retestCap: 'limit',
    });
    const all = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { retestAll: true },
    );
    await all.result;
    expect(all.records[0]?.stryker).toMatchObject({ retestCap: 'all' });
  });

  it('re-tests at a limit of 0', async () => {
    const run = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { retestLimit: 0 },
    );
    const { violations } = await run.result;
    expect(run.strykerArgs).toHaveLength(2);
    expect(violations).toEqual([]);
  });

  it('re-tests every timeout at ci', async () => {
    const run = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { retestLimit: 0, profile: 'ci' },
    );
    await run.result;
    expect(run.strykerArgs).toHaveLength(2);
  });

  it('keeps the limit on a warm run', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
      retestLimit: 0,
      warm: true,
    });
    const { violations } = await run.result;
    expect(run.strykerArgs).toHaveLength(1);
    expect(violations).toEqual([
      expect.objectContaining({ ruleId: 'stryker/timeout-unexamined' }),
    ]);
  });

  it('says "it" when the one timeout past the limit is re-tested', async () => {
    const run = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { retestLimit: 0 },
    );
    await run.result;
    expect(run.progress).toContain(
      'guardrails: re-testing 1 timed-out mutant alone, in one more stryker ' +
        'run, before counting it killed: this run reused 0 of 2 verdicts ' +
        'from the cache, so mutationTimeouts.retestLimit (0) does not apply.',
    );
  });

  it('keeps the usual line when the timeouts exactly fill the limit', async () => {
    const run = gate(
      [
        { report: report(KILLED, TIMED_OUT) },
        { report: report(KILLED, TIMED_OUT) },
      ],
      { retestLimit: 1 },
    );
    await run.result;
    expect(run.progress).toContain(
      'guardrails: re-testing 1 timed-out mutant alone, in one more stryker ' +
        'run, before counting it killed.',
    );
  });

  it('keeps the usual line when every timeout fits under the limit', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT) },
      { report: report(KILLED, TIMED_OUT) },
    ]);
    await run.result;
    expect(run.progress).toContain(
      'guardrails: re-testing 1 timed-out mutant alone, in one more stryker ' +
        'run, before counting it killed.',
    );
  });

  it('still leaves a Timeout the cache held alone', async () => {
    const run = gate(
      [
        {
          report: report(
            KILLED,
            TIMED_OUT,
            { status: 'Killed', line: 8, killedBy: ['0'] },
            { status: 'Killed', line: 9, killedBy: ['0'] },
          ),
        },
      ],
      { cache: report(TIMED_OUT), retestLimit: 0 },
    );
    const { violations } = await run.result;
    expect(run.strykerArgs).toHaveLength(1);
    expect(violations).toEqual([]);
  });
});

describe('a hook budget stops stryker, and defers what it cut (#317)', () => {
  const NOW = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
  The over-budget deferral of `src/foo.ts`.
  */
  const DEFERRED = expect.objectContaining({
    ruleId: 'guardrails/mutation-deferred',
    file: 'src/foo.ts',
    severity: 'warn',
    fixable: false,
    message: expect.stringMatching(
      new RegExp(`^${OVER_BUDGET_MARKER}.*A rung with no deadline runs it`),
    ),
  });

  it('spawns stryker with the budget that is left', async () => {
    const run = gate([{ report: report(KILLED) }], { budgetEnd: NOW + 90_000 });
    await run.result;
    expect(run.budgets).toEqual([90_000]);
    expect(run.records[0]?.stryker).toMatchObject({ budgetMs: 90_000 });
    expect(run.records[0]?.stryker).not.toHaveProperty('overBudget');
  });

  it('defers every file, and reports no analyzer failure, when the budget stops the run', async () => {
    const run = gate([{ timedOut: true, signal: 'SIGINT' }], {
      budgetEnd: NOW + 90_000,
    });
    const { violations } = await run.result;
    expect(violations).toEqual([DEFERRED]);
    expect(run.records[0]).toMatchObject({
      didRun: true,
      stryker: { budgetMs: 90_000, overBudget: 'run' },
    });
  });

  it('launches nothing, and defers, when the budget is already spent', async () => {
    const run = gate([{ report: report(KILLED) }], { budgetEnd: NOW - 5000 });
    const { violations } = await run.result;
    expect(run.strykerArgs).toEqual([]);
    expect(violations).toEqual([DEFERRED]);
    expect(run.records[0]).toMatchObject({
      didRun: false,
      stryker: { budgetMs: 0, overBudget: 'run' },
    });
  });

  it('judges a run that wrote its report as time ran out on that report', async () => {
    const run = gate(
      [{ report: report(KILLED, SURVIVED), timedOut: true, signal: 'SIGINT' }],
      { budgetEnd: NOW + 90_000 },
    );
    const { violations } = await run.result;
    expect(violations).toEqual([
      expect.objectContaining({ ruleId: 'stryker/survived', line: 5 }),
    ]);
    expect(run.records[0]?.stryker).not.toHaveProperty('overBudget');
  });

  it("keeps the first report's survivor and defers the re-tested file when the re-test is stopped", async () => {
    const run = gate(
      [
        { report: report(KILLED, TIMED_OUT, SURVIVED), takesMs: 30_000 },
        { timedOut: true, signal: 'SIGINT' },
      ],
      { budgetEnd: NOW + 90_000 },
    );
    const { violations } = await run.result;
    expect(run.budgets).toEqual([90_000, 60_000]);
    expect(violations).toEqual([
      expect.objectContaining({ ruleId: 'stryker/survived', line: 5 }),
      DEFERRED,
    ]);
    expect(run.files.get(REPORT)).toBe(report(KILLED, TIMED_OUT, SURVIVED));
    expect(run.records[0]?.stryker).toMatchObject({
      overBudget: 'retest',
      retested: 1,
      rescored: 0,
    });
    expect(run.progress).toContain(
      'guardrails: the hook ran out of time for the re-test of 1 timed-out ' +
        'mutant; deferred to a rung with no deadline: src/foo.ts.',
    );
  });

  it('defers the re-tested file without a re-test when the first run spent the budget', async () => {
    const run = gate(
      [{ report: report(KILLED, TIMED_OUT, SURVIVED), takesMs: 90_000 }],
      { budgetEnd: NOW + 90_000 },
    );
    const { violations } = await run.result;
    expect(run.strykerArgs).toHaveLength(1);
    expect(violations).toEqual([
      expect.objectContaining({ ruleId: 'stryker/survived', line: 5 }),
      DEFERRED,
    ]);
    // Out of the cache all the same, so a later rung measures it again.
    expect(mutantsAt(run.files.get(CACHE))).toEqual([
      ['Killed', '7'],
      ['Survived', '5'],
    ]);
    expect(run.records[0]?.stryker).toMatchObject({
      overBudget: 'retest',
      retested: 1,
      rescored: 0,
    });
  });

  it('defers the timeouts a cold run lifts the limit on when the budget is spent (#379)', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT), takesMs: 90_000 }], {
      budgetEnd: NOW + 90_000,
      retestLimit: 0,
    });
    const { violations } = await run.result;
    expect(run.strykerArgs).toHaveLength(1);
    expect(violations).toEqual([DEFERRED]);
  });

  it('gives stryker no timeout with no budget', async () => {
    const run = gate([{ report: report(KILLED) }]);
    await run.result;
    expect(run.budgets).toEqual([undefined]);
    expect(run.records[0]?.stryker).not.toHaveProperty('budgetMs');
  });
});

describe('the gate phase follows stryker (#317)', () => {
  it('names the cache, the mutation and the re-test as each starts', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT) },
      { report: report(KILLED, TIMED_OUT) },
    ]);
    await run.result;
    expect(run.phaseAtCacheRead[0]).toBe(
      'preparing stryker’s incremental cache',
    );
    expect(run.phaseAtCall).toEqual([
      'mutating 1 file(s)',
      're-testing 1 timed-out mutant',
    ]);
  });
});

describe('a killed run’s timeouts are not reused (#317)', () => {
  /**
  The key of the fixture's timed-out mutant, as the cache keys it.
  */
  const TIMEOUT_KEY = [...timeoutKeys(report(TIMED_OUT))][0] ?? '';

  it('marks the timeouts the cache held as stryker started, while it runs', async () => {
    const run = gate([{ report: report(KILLED) }], {
      cache: report(KILLED, TIMED_OUT),
      retestLimit: 0,
    });
    await run.result;
    expect(run.unsettledAtCall).toEqual([
      JSON.stringify({ timeouts: [TIMEOUT_KEY] }),
    ]);
  });

  it('leaves no marker after a run that finished', async () => {
    const run = gate([
      { report: report(KILLED, TIMED_OUT) },
      { report: report(KILLED, TIMED_OUT) },
    ]);
    await run.result;
    expect(run.unsettledAtCall).toHaveLength(2);
    expect(run.files.has(UNSETTLED)).toBe(false);
  });

  it.each<[string, StrykerCall]>([
    ['stopped by a signal', { signal: 'SIGINT', cache: report(TIMED_OUT) }],
    ['stopped by its budget', { timedOut: true, cache: report(TIMED_OUT) }],
  ])('leaves the marker behind for a run %s', async (_label, call) => {
    const run = gate([call], { cache: report(KILLED) });
    await run.result;
    expect(run.files.get(UNSETTLED)).toBe(JSON.stringify({ timeouts: [] }));
  });

  it('leaves the marker behind for a run stopped at its hold cap (#421)', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-retest-'));
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const run = gate([{ holdCapped: true, cache: report(TIMED_OUT) }], {
        cache: report(KILLED),
        lockPath: path.join(directory, 'gate.lock'),
        maxHoldSeconds: 1,
      });
      await run.result;
      expect(run.files.get(UNSETTLED)).toBe(JSON.stringify({ timeouts: [] }));
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not count the timeouts of a push re-test stopped at its cap as killed (#421)', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-retest-'));
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const run = gate(
        [{ report: report(KILLED, TIMED_OUT) }, { holdCapped: true }],
        {
          lockPath: path.join(directory, 'gate.lock'),
          profile: 'push',
          busyFromProbe: 99,
          maxHoldSeconds: 1,
        },
      );
      const { violations } = await run.result;
      expect(run.progress).toContain(
        'guardrails: the re-test of 1 timed-out mutant did not finish ' +
          '(stryker held the gate lock past its cap: cap 1s, set by ' +
          'mutationLock.maxHoldSeconds). 1 is not counted as killed: ' +
          'reported as stryker/timeout-unexamined.',
      );
      expect(violations).toEqual([
        expect.objectContaining({
          ruleId: 'stryker/timeout-unexamined',
          severity: 'error',
        }),
      ]);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves no marker when the lock kept stryker from running', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-retest-'));
    try {
      const run = gate([{ report: report(KILLED) }], {
        lockPath: path.join(directory, 'gate.lock'),
        busyFromProbe: 1,
      });
      await run.result;
      expect(run.strykerArgs).toEqual([]);
      expect(run.files.has(UNSETTLED)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('starts the next run without the killed run’s timeouts, so it measures them', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
      cache: report(KILLED, TIMED_OUT),
      unsettled: JSON.stringify({ timeouts: [] }),
      retestLimit: 0,
    });
    await run.result;
    expect(mutantsAt(run.cacheAtCall[0])).toEqual([['Killed', '7']]);
  });

  it('keeps a timeout the marker settled', async () => {
    const run = gate([{ report: report(KILLED, TIMED_OUT) }], {
      cache: report(KILLED, TIMED_OUT),
      unsettled: JSON.stringify({ timeouts: [TIMEOUT_KEY] }),
      retestLimit: 0,
    });
    await run.result;
    expect(mutantsAt(run.cacheAtCall[0])).toEqual([
      ['Killed', '7'],
      ['Timeout', '3'],
    ]);
  });
});

const GATE_CONFIG: GateConfig = {
  maxAttempts: 3,
  recurThreshold: 3,
  graduationThreshold: 3,
  fastFixer: 'guardrail-fixer',
  thoroughFixer: 'guardrail-fixer-thorough',
};

/**
`mutationTimeoutRetestLimit` reaches the re-test through both gates: a
limit of 0 leaves the fixture's timeout un-re-tested, one stryker run; the
default re-tests it, two. The CLI's half is in `cli-core.test.ts`.
*/
describe.each<[string, number | undefined, number]>([
  ['re-tested by default', undefined, 2],
  ['not re-tested at a limit of 0', 0, 1],
])('a gate’s timed-out mutant: %s', (_label, limit, runs) => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'guardrails-retest-gate-'));
    writeTimeoutFixture(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const policy = { mutationTimeoutRetestLimit: limit };

  it('in the stop gate', async () => {
    const { exec, strykerRuns } = timeoutFixtureExec(root);
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec,
      config: GATE_CONFIG,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'stop' },
      ...policy,
    });
    expect(strykerRuns()).toBe(runs);
  });

  it('in the commit gate', async () => {
    const { exec, strykerRuns } = timeoutFixtureExec(root);
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec,
      config: GATE_CONFIG,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      ...policy,
    });
    expect(strykerRuns()).toBe(runs);
  });
});

/**
The `stryker/timeout-unexamined` findings among `violations`.
*/
function unexamined(violations: readonly Violation[]): Violation[] {
  return violations.filter(
    (violation) => violation.ruleId === 'stryker/timeout-unexamined',
  );
}

/**
Stryker alone, so a block is the finding's and no other analyzer's.
*/
const ONLY_STRYKER = {
  eslint: 'off',
  tsc: 'off',
  knip: 'off',
  'npm-peers': 'off',
  'dependency-cruiser': 'off',
  stryker: 'required',
  dupes: 'off',
  complexity: 'off',
} as const;

/**
A timeout past the limit is a finding at every rung, but it blocks only
where the rung measures it again (#254): push and ci. At commit and stop it
asks for a measurement those rungs do not take, so it is advisory there.
*/
describe('a timeout past the limit, by rung (#254)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'guardrails-unexamined-'));
    writeTimeoutFixture(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function commitRung(profile: 'commit' | 'push' | 'ci') {
    // Warm at push and ci, so the limit applies there too (#379). Commit
    // stays cold: the limit applies there however cold the run.
    const fixture = { warm: profile !== 'commit' };
    writeTimeoutFixture(root, fixture);
    const { exec } = timeoutFixtureExec(root, fixture);
    return runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec,
      config: GATE_CONFIG,
      resolveBin: (tool) => tool,
      analyzers: ONLY_STRYKER,
      profile,
      changedScope: profile === 'commit' ? 'staged' : 'branch',
      mutationTimeoutRetestLimit: 0,
    });
  }

  it('is a warning that does not block at the commit rung', async () => {
    const result = await commitRung('commit');
    expect(unexamined(result.violations)).toEqual([
      expect.objectContaining({
        file: 'src/loop.ts',
        line: 1,
        severity: 'warn',
      }),
    ]);
    expect(result.blocked).toBe(false);
  });

  it.each(['push', 'ci'] as const)(
    'is an error that blocks, and is in the manifest, at the %s rung',
    async (profile) => {
      const result = await commitRung(profile);
      expect(unexamined(result.violations)).toEqual([
        expect.objectContaining({ line: 1, severity: 'error' }),
      ]);
      expect(result.blocked).toBe(true);
      const manifest = readFileSync(
        path.join(root, result.delegation?.manifestPath ?? ''),
        'utf8',
      );
      expect(manifest).toContain('stryker/timeout-unexamined');
    },
  );

  it.each(['push', 'ci'] as const)(
    'is not reported on a cold run at the %s rung, which re-tests every timeout (#379)',
    async (profile) => {
      const { exec, strykerRuns } = timeoutFixtureExec(root);
      const result = await runCommitGate({
        repoRoot: root,
        baseBranch: 'main',
        exec,
        config: GATE_CONFIG,
        resolveBin: (tool) => tool,
        analyzers: ONLY_STRYKER,
        profile,
        changedScope: 'branch',
        mutationTimeoutRetestLimit: 0,
      });
      expect(strykerRuns()).toBe(2);
      expect(unexamined(result.violations)).toEqual([]);
      expect(result.blocked).toBe(false);
    },
  );

  it('is an advisory, not a block, at the stop rung', async () => {
    const { exec } = timeoutFixtureExec(root);
    const result = await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec,
      config: GATE_CONFIG,
      resolveBin: (tool) => tool,
      analyzers: ONLY_STRYKER,
      analyzerRungs: { stryker: 'stop' },
      mutationTimeoutRetestLimit: 0,
    });
    expect(unexamined(result.advisories)).toEqual([
      expect.objectContaining({ line: 1, severity: 'warn' }),
    ]);
    expect(result.decision.block).toBe(false);
  });
});
