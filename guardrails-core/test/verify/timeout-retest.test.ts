import { describe, expect, it } from 'vitest';

import { parseIncrementalCache } from '../../src/verify/incremental-cache.js';
import {
  RETESTED_REASON,
  cacheReuse,
  dropMutants,
  isUnexaminedReason,
  markUnexamined,
  mutantKeys,
  planRetest,
  rescore,
  retestCap,
  settledTimeouts,
  timeoutKeys,
  unexaminedReason,
  withoutUnsettledTimeouts,
} from '../../src/verify/timeout-retest.js';

interface MutantSpec {
  status?: string;
  killedBy?: string[];
  statusReason?: string;
  testsCompleted?: number;
  line?: number;
  endLine?: number;
  replacement?: string;
  id?: string;
}

function mutant(spec: MutantSpec = {}): Record<string, unknown> {
  const line = spec.line ?? 1;
  return {
    id: spec.id ?? String(line),
    mutatorName: 'UpdateOperator',
    replacement: spec.replacement ?? 'index--',
    status: spec.status ?? 'Timeout',
    coveredBy: ['0'],
    location: {
      start: { line, column: 3 },
      end: { line: spec.endLine ?? line, column: 10 },
    },
    ...(spec.killedBy !== undefined && { killedBy: spec.killedBy }),
    ...(spec.statusReason !== undefined && {
      statusReason: spec.statusReason,
    }),
    ...(spec.testsCompleted !== undefined && {
      testsCompleted: spec.testsCompleted,
    }),
  };
}

function report(files: Record<string, unknown[]>): string {
  return JSON.stringify({
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60 },
    files: Object.fromEntries(
      Object.entries(files).map(([file, mutants]) => [
        file,
        { language: 'typescript', source: `// ${file}\n`, mutants },
      ]),
    ),
    testFiles: {
      'test/a.test.ts': { source: '', tests: [{ id: '0', name: 'a' }] },
    },
  });
}

const KEY_LINE_3 = 'src/a.ts@3:3-3:10\nUpdateOperator: index--';

function plan(
  reportJson: string,
  overrides: Partial<Parameters<typeof planRetest>[1]> = {},
) {
  return planRetest(reportJson, {
    inScope: ['src/a.ts', 'src/b.ts'],
    lineRanges: new Map(),
    cachedTimeouts: new Set(),
    limit: 10,
    retestAll: false,
    ...overrides,
  });
}

describe('planRetest: which timed-out mutants are re-tested', () => {
  it('picks a Timeout no test is named as killing, keyed as stryker keys it', () => {
    const picked = plan(report({ 'src/a.ts': [mutant({ line: 3 })] }));
    expect([...picked.keys]).toEqual([KEY_LINE_3]);
    expect(picked.mutate).toEqual(['src/a.ts:3-3']);
    expect(picked.candidates).toBe(1);
  });

  it('names each file it re-tests once, for a re-test cut short (#317)', () => {
    const picked = plan(
      report({
        'src/a.ts': [mutant({ line: 3 }), mutant({ line: 9 })],
        'src/b.ts': [mutant({ line: 4 })],
      }),
    );
    expect(picked.files).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('names only the files of the timeouts the cap picked (#317)', () => {
    const picked = plan(
      report({
        'src/a.ts': [mutant({ line: 3 })],
        'src/b.ts': [mutant({ line: 4 })],
      }),
      { limit: 1 },
    );
    expect(picked.files).toEqual(['src/a.ts']);
  });

  it('spans every line of a mutant that crosses lines', () => {
    const picked = plan(
      report({ 'src/a.ts': [mutant({ line: 3, endLine: 6 })] }),
    );
    expect(picked.mutate).toEqual(['src/a.ts:3-6']);
  });

  it.each<[string, MutantSpec]>([
    ['a Timeout a named test killed', { killedBy: ['0'] }],
    [
      'a hit-limit Timeout, which load cannot cause',
      { statusReason: 'Hit limit reached (1001/1000)' },
    ],
    ['a Killed mutant', { status: 'Killed', killedBy: ['0'] }],
    ['a Survived mutant', { status: 'Survived', testsCompleted: 1 }],
  ])('leaves out %s', (_label, spec) => {
    const picked = plan(report({ 'src/a.ts': [mutant(spec)] }));
    expect(picked.keys.size).toBe(0);
    expect(picked.candidates).toBe(0);
  });

  it('picks a wall-clock Timeout whose killedBy is empty', () => {
    const picked = plan(report({ 'src/a.ts': [mutant({ killedBy: [] })] }));
    expect(picked.candidates).toBe(1);
  });

  it('leaves out a file outside this run’s scope', () => {
    const picked = plan(report({ 'src/c.ts': [mutant()] }));
    expect(picked.candidates).toBe(0);
  });

  it('leaves out a mutant outside the planned line ranges', () => {
    const picked = plan(
      report({ 'src/a.ts': [mutant({ line: 3 }), mutant({ line: 20 })] }),
      { lineRanges: new Map([['src/a.ts', [{ start: 1, end: 5 }]]]) },
    );
    expect([...picked.keys]).toEqual([KEY_LINE_3]);
  });

  it('leaves out a Timeout the cache already held before the run', () => {
    const picked = plan(report({ 'src/a.ts': [mutant({ line: 3 })] }), {
      cachedTimeouts: new Set([KEY_LINE_3]),
    });
    expect(picked.candidates).toBe(0);
  });

  it('caps the re-test at the first `limit`, by file then line', () => {
    const picked = plan(
      report({
        'src/b.ts': [mutant({ line: 1 })],
        'src/a.ts': [mutant({ line: 9 }), mutant({ line: 2 })],
      }),
      { limit: 2 },
    );
    expect(picked.mutate).toEqual(['src/a.ts:2-2', 'src/a.ts:9-9']);
    expect(picked.keys.size).toBe(2);
    expect(picked.candidates).toBe(3);
  });

  it('re-tests nothing when the limit is 0', () => {
    const picked = plan(report({ 'src/a.ts': [mutant()] }), { limit: 0 });
    expect(picked.keys.size).toBe(0);
    expect(picked.candidates).toBe(1);
  });

  it('names the candidates past the limit as unexamined (#254)', () => {
    const picked = plan(
      report({
        'src/a.ts': [1, 2, 3, 4, 5].map((line) => mutant({ line })),
      }),
      { limit: 2 },
    );
    expect(picked.mutate).toEqual(['src/a.ts:1-1', 'src/a.ts:2-2']);
    expect([...picked.unexamined]).toEqual([
      'src/a.ts@3:3-3:10\nUpdateOperator: index--',
      'src/a.ts@4:3-4:10\nUpdateOperator: index--',
      'src/a.ts@5:3-5:10\nUpdateOperator: index--',
    ]);
  });

  it('re-tests a candidate past the limit on a span it already picked', () => {
    const picked = plan(
      report({
        'src/a.ts': [
          mutant({ line: 3 }),
          mutant({ line: 3, replacement: 'x' }),
          mutant({ line: 4 }),
        ],
      }),
      { limit: 1 },
    );
    expect(picked.mutate).toEqual(['src/a.ts:3-3']);
    expect([...picked.keys]).toEqual([
      KEY_LINE_3,
      'src/a.ts@3:3-3:10\nUpdateOperator: x',
    ]);
    expect([...picked.unexamined]).toEqual([
      'src/a.ts@4:3-4:10\nUpdateOperator: index--',
    ]);
  });

  it('leaves every candidate unexamined when the limit is 0', () => {
    const picked = plan(report({ 'src/a.ts': [mutant({ line: 3 })] }), {
      limit: 0,
    });
    expect(picked.mutate).toEqual([]);
    expect([...picked.unexamined]).toEqual([KEY_LINE_3]);
  });

  it('leaves none unexamined with no limit', () => {
    const picked = plan(
      report({ 'src/a.ts': [1, 2, 3].map((line) => mutant({ line })) }),
      { limit: Infinity },
    );
    expect(picked.keys.size).toBe(3);
    expect(picked.unexamined.size).toBe(0);
  });

  it('leaves no non-candidate unexamined', () => {
    const picked = plan(
      report({ 'src/a.ts': [mutant({ line: 3, killedBy: ['0'] })] }),
      { limit: 0 },
    );
    expect(picked.unexamined.size).toBe(0);
  });

  it('re-tests every candidate, and a reused Timeout, under retest-all', () => {
    const picked = plan(
      report({
        'src/a.ts': [1, 2, 3].map((line) => mutant({ line })),
      }),
      {
        limit: 1,
        retestAll: true,
        cachedTimeouts: new Set(['src/a.ts@3:3-3:10\nUpdateOperator: index--']),
      },
    );
    expect(picked.mutate).toEqual([
      'src/a.ts:1-1',
      'src/a.ts:2-2',
      'src/a.ts:3-3',
    ]);
    expect(picked.candidates).toBe(3);
    expect(picked.unexamined.size).toBe(0);
  });

  it('still leaves out a hit-limit or attributed Timeout under retest-all', () => {
    const picked = plan(
      report({
        'src/a.ts': [
          mutant({ line: 1, killedBy: ['0'] }),
          mutant({ line: 2, statusReason: 'Hit limit reached (1001/1000)' }),
        ],
      }),
      { retestAll: true },
    );
    expect(picked.candidates).toBe(0);
  });

  it('names a line once when two picked mutants share it', () => {
    const picked = plan(
      report({
        'src/a.ts': [
          mutant({ line: 4 }),
          mutant({ line: 4, replacement: 'x' }),
        ],
      }),
    );
    expect(picked.mutate).toEqual(['src/a.ts:4-4']);
    expect(picked.keys.size).toBe(2);
  });

  it('plans nothing for a payload that is not a report', () => {
    expect(plan('not json').candidates).toBe(0);
  });

  it('leaves out a mutant whose location does not say its columns', () => {
    const bare = {
      mutatorName: 'UpdateOperator',
      status: 'Timeout',
      location: { start: { line: 1 } },
    };
    expect(plan(report({ 'src/a.ts': [bare] })).candidates).toBe(0);
  });

  const START = { line: 3, column: 3 };
  const END = { line: 3, column: 10 };
  const malformed = (
    overrides: Record<string, unknown>,
  ): Record<string, unknown> => ({
    mutatorName: 'UpdateOperator',
    replacement: 'index--',
    status: 'Timeout',
    location: { start: START, end: END },
    ...overrides,
  });

  it('picks the whole, well-formed mutant the cases below each break once', () => {
    expect(plan(report({ 'src/a.ts': [malformed({})] })).candidates).toBe(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a mutatorName that is not a string', { mutatorName: 7 }],
    ['no mutatorName', { mutatorName: undefined }],
    ['a replacement that is not a string', { replacement: 7 }],
    ['no replacement', { replacement: undefined }],
    ['a location that is not an object', { location: 'src/a.ts:3' }],
    ['no location', { location: undefined }],
    ['a null location', { location: null }],
    ['no start', { location: { end: END } }],
    ['no end', { location: { start: START } }],
    ['a start that is not an object', { location: { start: 3, end: END } }],
    ['a null start', { location: { start: null, end: END } }],
    ['an end that is not an object', { location: { start: START, end: 3 } }],
    ['a null end', { location: { start: START, end: null } }],
    [
      'a start line that is not a number',
      { location: { start: { line: '3', column: 3 }, end: END } },
    ],
    [
      'a start column that is not a number',
      { location: { start: { line: 3, column: '3' }, end: END } },
    ],
    ['a start with no column', { location: { start: { line: 3 }, end: END } }],
    [
      'an end line that is not a number',
      { location: { start: START, end: { line: '3', column: 10 } } },
    ],
    [
      'an end column that is not a number',
      { location: { start: START, end: { line: 3, column: '10' } } },
    ],
    ['an end with no column', { location: { start: START, end: { line: 3 } } }],
    [
      'an end with no line',
      { location: { start: START, end: { column: 10 } } },
    ],
  ])(
    'leaves out a mutant with %s, and keys no timeout for it',
    (_label, overrides) => {
      const text = report({ 'src/a.ts': [malformed(overrides)] });
      expect(plan(text).candidates).toBe(0);
      expect(timeoutKeys(text).size).toBe(0);
    },
  );
});

describe('timeoutKeys', () => {
  it('keys every Timeout in a cache, and nothing else', () => {
    const keys = timeoutKeys(
      report({
        'src/a.ts': [
          mutant({ line: 3 }),
          mutant({ line: 5, status: 'Killed' }),
        ],
      }),
    );
    expect([...keys]).toEqual([KEY_LINE_3]);
  });

  it('is empty for no cache', () => {
    expect(timeoutKeys('').size).toBe(0);
  });
});

describe('mutantKeys (#379)', () => {
  it('keys every mutant in a cache, whatever its status', () => {
    const keys = mutantKeys(
      report({
        'src/a.ts': [
          mutant({ line: 3 }),
          mutant({ line: 5, status: 'Killed' }),
        ],
      }),
    );
    expect([...keys]).toEqual([
      KEY_LINE_3,
      'src/a.ts@5:3-5:10\nUpdateOperator: index--',
    ]);
  });

  it('is empty for no cache', () => {
    expect(mutantKeys('').size).toBe(0);
  });
});

/**
The keys of a cache holding `mutants` in `src/a.ts`.
*/
function cacheOf(...mutants: Record<string, unknown>[]): Set<string> {
  return mutantKeys(report({ 'src/a.ts': mutants }));
}

describe('cacheReuse: how much of a run the cache supplied (#379)', () => {
  const SCOPE = {
    inScope: ['src/a.ts'],
    lineRanges: new Map<string, { start: number; end: number }[]>(),
  };

  it('counts a tested mutant whose key the cache held', () => {
    const reuse = cacheReuse(
      report({
        'src/a.ts': [
          mutant({ line: 3, status: 'Killed', killedBy: ['0'] }),
          mutant({ line: 4, status: 'Survived' }),
          mutant({ line: 5 }),
        ],
      }),
      SCOPE,
      cacheOf(mutant({ line: 3, status: 'Killed' })),
    );
    expect(reuse).toEqual({ fromCache: 1, tested: 3 });
  });

  it('does not count one whose lines moved', () => {
    const reuse = cacheReuse(
      report({ 'src/a.ts': [mutant({ line: 4, status: 'Killed' })] }),
      SCOPE,
      cacheOf(mutant({ line: 3, status: 'Killed' })),
    );
    expect(reuse).toEqual({ fromCache: 0, tested: 1 });
  });

  it('counts neither NoCoverage nor Ignored, cached or not', () => {
    const reuse = cacheReuse(
      report({
        'src/a.ts': [
          mutant({ line: 3, status: 'NoCoverage' }),
          mutant({ line: 4, status: 'Ignored' }),
          mutant({ line: 5, status: 'Killed' }),
        ],
      }),
      SCOPE,
      cacheOf(
        mutant({ line: 3, status: 'NoCoverage' }),
        mutant({ line: 4, status: 'Ignored' }),
      ),
    );
    expect(reuse).toEqual({ fromCache: 0, tested: 1 });
  });

  it('leaves out a file outside the scope and a mutant outside the ranges', () => {
    const cached = mutantKeys(
      report({
        'src/a.ts': [mutant({ line: 3, status: 'Killed' })],
        'src/b.ts': [mutant({ line: 3, status: 'Killed' })],
      }),
    );
    const reuse = cacheReuse(
      report({
        'src/a.ts': [
          mutant({ line: 3, status: 'Killed' }),
          mutant({ line: 9, status: 'Killed' }),
        ],
        'src/b.ts': [mutant({ line: 3, status: 'Killed' })],
      }),
      { ...SCOPE, lineRanges: new Map([['src/a.ts', [{ start: 9, end: 9 }]]]) },
      cached,
    );
    expect(reuse).toEqual({ fromCache: 0, tested: 1 });
  });

  it('is nothing for a report it cannot read', () => {
    expect(cacheReuse('{"files":', SCOPE, new Set())).toEqual({
      fromCache: 0,
      tested: 0,
    });
  });
});

describe('retestCap: whether the limit applies (#379)', () => {
  const COLD = { fromCache: 4, tested: 9 };
  const HALF = { fromCache: 4, tested: 8 };

  it.each([
    ['all under --retest-all, cold', true, 'push', COLD, 'all'],
    ['all under --retest-all, at commit', true, 'commit', HALF, 'all'],
    ['cold at push', false, 'push', COLD, 'cold'],
    ['cold at ci', false, 'ci', COLD, 'cold'],
    ['the limit at push at exactly half', false, 'push', HALF, 'limit'],
    [
      'the limit at commit, however cold',
      false,
      'commit',
      { fromCache: 0, tested: 9 },
      'limit',
    ],
    [
      'the limit at stop, however cold',
      false,
      'stop',
      { fromCache: 0, tested: 9 },
      'limit',
    ],
    [
      'the limit with nothing tested',
      false,
      'push',
      { fromCache: 0, tested: 0 },
      'limit',
    ],
  ] as const)('is %s', (_label, retestAll, rung, reuse, cap) => {
    expect(retestCap({ retestAll, rung, reuse })).toBe(cap);
  });
});

describe('dropMutants', () => {
  it('drops exactly the keyed mutants and keeps the rest of the cache', () => {
    const cache = report({
      'src/a.ts': [mutant({ line: 3 }), mutant({ line: 5 })],
    });
    const dropped = dropMutants(cache, new Set([KEY_LINE_3]));
    const parsed = parseIncrementalCache(dropped ?? '');
    const lines = parsed?.files
      .get('src/a.ts')
      ?.mutants.map((each) => each.raw.id);
    expect(lines).toEqual(['5']);
    expect(parsed?.testFiles.has('test/a.test.ts')).toBe(true);
  });

  it('is undefined for a cache it cannot read', () => {
    expect(dropMutants('', new Set([KEY_LINE_3]))).toBeUndefined();
  });

  it('keeps a mutant it cannot key, whatever keys it is given', () => {
    const bare = {
      id: 'bare',
      mutatorName: 'UpdateOperator',
      status: 'Timeout',
      location: { start: { line: 3 } },
    };
    const dropped = dropMutants(
      report({ 'src/a.ts': [bare, mutant({ line: 3 })] }),
      new Set([KEY_LINE_3]),
    );
    const kept = parseIncrementalCache(dropped ?? '')
      ?.files.get('src/a.ts')
      ?.mutants.map((each) => each.raw.id);
    expect(kept).toEqual(['bare']);
  });
});

function idsIn(cacheJson: string): unknown[] {
  return (
    parseIncrementalCache(cacheJson)
      ?.files.get('src/a.ts')
      ?.mutants.map((each) => each.raw.id) ?? []
  );
}

describe('withoutUnsettledTimeouts (#317)', () => {
  const KEY_LINE_5 = 'src/a.ts@5:3-5:10\nUpdateOperator: index--';

  it('drops every Timeout the list does not settle, and keeps every other verdict', () => {
    const cache = report({
      'src/a.ts': [
        mutant({ line: 3 }),
        mutant({ line: 5 }),
        mutant({ line: 7, status: 'Killed', killedBy: ['0'] }),
      ],
    });
    const scrubbed = withoutUnsettledTimeouts(cache, new Set([KEY_LINE_5]));
    expect(idsIn(scrubbed)).toEqual(['5', '7']);
    expect(
      parseIncrementalCache(scrubbed)?.testFiles.has('test/a.test.ts'),
    ).toBe(true);
  });

  it('leaves a cache it cannot read as it was', () => {
    expect(withoutUnsettledTimeouts('{"files":', new Set())).toBe('{"files":');
  });
});

describe('settledTimeouts (#317)', () => {
  it('reads the keys a run marked settled before it started', () => {
    expect(
      settledTimeouts(JSON.stringify({ timeouts: [KEY_LINE_3, 7] })),
    ).toEqual(new Set([KEY_LINE_3]));
  });

  it.each([
    ['text that is not JSON', '{"timeouts":'],
    ['a list under another name', JSON.stringify({ keys: [KEY_LINE_3] })],
    ['a list that is not one', JSON.stringify({ timeouts: KEY_LINE_3 })],
  ])('settles nothing from %s', (_label, text) => {
    expect(settledTimeouts(text)).toEqual(new Set());
  });
});

function statusesIn(reportJson: string): unknown[] {
  return (
    parseIncrementalCache(reportJson)
      ?.files.get('src/a.ts')
      ?.mutants.map((each) => [
        each.status,
        each.raw.statusReason,
        each.raw.testsCompleted,
      ]) ?? []
  );
}

describe('rescore', () => {
  const first = report({
    'src/a.ts': [mutant({ line: 3 }), mutant({ line: 5 })],
  });
  const keys = new Set([KEY_LINE_3]);

  it('takes the re-run’s Survived, and says the mutant first timed out', () => {
    const second = report({
      'src/a.ts': [
        mutant({ line: 3, status: 'Survived', testsCompleted: 2 }),
        mutant({ line: 5, status: 'Survived', testsCompleted: 2 }),
      ],
    });
    const result = rescore(first, second, keys);
    expect(statusesIn(result.report)).toEqual([
      ['Survived', RETESTED_REASON, 2],
      ['Timeout', undefined, undefined],
    ]);
    expect(result).toMatchObject({ rescored: 1, timedOutAgain: 0, missing: 0 });
  });

  it('takes the re-run’s Killed with its killing tests', () => {
    const second = report({
      'src/a.ts': [mutant({ line: 3, status: 'Killed', killedBy: ['0'] })],
    });
    const result = rescore(first, second, keys);
    const rescored = parseIncrementalCache(result.report)?.files.get('src/a.ts')
      ?.mutants[0];
    expect(rescored?.status).toBe('Killed');
    expect(rescored?.killedBy).toEqual(['0']);
    expect(result.rescored).toBe(1);
  });

  it('keeps a mutant that timed out again as a Timeout', () => {
    const second = report({ 'src/a.ts': [mutant({ line: 3 })] });
    const result = rescore(first, second, keys);
    expect(statusesIn(result.report)).toEqual([
      ['Timeout', undefined, undefined],
      ['Timeout', undefined, undefined],
    ]);
    expect(result).toMatchObject({ rescored: 0, timedOutAgain: 1, missing: 0 });
  });

  it('keeps a Timeout the re-run did not report', () => {
    const result = rescore(first, report({ 'src/a.ts': [] }), keys);
    expect(statusesIn(result.report)).toEqual([
      ['Timeout', undefined, undefined],
      ['Timeout', undefined, undefined],
    ]);
    expect(result).toMatchObject({ rescored: 0, timedOutAgain: 0, missing: 1 });
  });

  it('keeps the first mutant’s own fields and drops its stale verdict', () => {
    const stale = report({
      'src/a.ts': [mutant({ line: 3, killedBy: [], testsCompleted: 9 })],
    });
    const second = report({
      'src/a.ts': [
        mutant({
          line: 3,
          id: 'from-the-re-run',
          status: 'Survived',
          testsCompleted: 2,
        }),
      ],
    });
    const result = rescore(stale, second, keys);
    const raw = parseIncrementalCache(result.report)?.files.get('src/a.ts')
      ?.mutants[0]?.raw;
    expect(raw?.id).toBe('3');
    expect(raw?.status).toBe('Survived');
    expect(raw?.testsCompleted).toBe(2);
    expect(raw).not.toHaveProperty('killedBy');
  });

  it('takes the re-run’s coveredBy over the first run’s', () => {
    const second = report({
      'src/a.ts': [
        { ...mutant({ line: 3, status: 'Survived' }), coveredBy: ['1', '2'] },
      ],
    });
    const raw = parseIncrementalCache(
      rescore(first, second, keys).report,
    )?.files.get('src/a.ts')?.mutants[0]?.raw;
    expect(raw?.coveredBy).toEqual(['1', '2']);
  });

  it('returns the first report’s text untouched when nothing was re-scored', () => {
    const spaced = JSON.stringify(JSON.parse(first), undefined, 4);
    const second = report({ 'src/a.ts': [mutant({ line: 3 })] });
    expect(rescore(spaced, second, keys).report).toBe(spaced);
  });

  it('returns an unreadable first report untouched, still counting the re-scores', () => {
    const second = report({
      'src/a.ts': [mutant({ line: 3, status: 'Survived' })],
    });
    const result = rescore('not a report', second, keys);
    expect(result.report).toBe('not a report');
    expect(result.rescored).toBe(1);
  });

  it('keeps the first report whole when the re-run’s is not a report', () => {
    const result = rescore(first, '', keys);
    expect(result.report).toBe(first);
    expect(result.missing).toBe(1);
  });
});

describe('markUnexamined: a timeout past the limit is marked (#254)', () => {
  const both = report({
    'src/a.ts': [mutant({ line: 3 }), mutant({ line: 5 })],
  });

  it('gives exactly the keyed mutants the reason, and keeps them Timeout', () => {
    const marked = markUnexamined(both, new Set([KEY_LINE_3]), 10);
    expect(statusesIn(marked)).toEqual([
      ['Timeout', unexaminedReason(10), undefined],
      ['Timeout', undefined, undefined],
    ]);
  });

  it('keeps the rest of the report as it was', () => {
    const marked = markUnexamined(both, new Set([KEY_LINE_3]), 10);
    const parsed = parseIncrementalCache(marked);
    expect(parsed?.files.get('src/a.ts')?.mutants[0]?.raw).toMatchObject({
      id: '3',
      replacement: 'index--',
      coveredBy: ['0'],
    });
    expect(parsed?.testFiles.has('test/a.test.ts')).toBe(true);
  });

  it('returns a report it cannot read unchanged', () => {
    expect(markUnexamined('not a report', new Set([KEY_LINE_3]), 10)).toBe(
      'not a report',
    );
  });

  it('names the limit in the reason', () => {
    expect(unexaminedReason(7)).toContain('mutationTimeouts.retestLimit (7)');
    expect(unexaminedReason(7)).not.toBe(unexaminedReason(8));
  });

  it.each([0, 1, 10, 250])(
    'recognises the reason at a limit of %i',
    (limit) => {
      expect(isUnexaminedReason(unexaminedReason(limit))).toBe(true);
    },
  );

  it.each<[string, unknown]>([
    ['the re-tested reason', RETESTED_REASON],
    ['a hit-limit reason', 'Hit limit reached (1001/1000)'],
    ['no reason', undefined],
    ['a reason that is not a string', 7],
    ['the reason with text before it', `x ${unexaminedReason(3)}`],
  ])('does not recognise %s', (_label, reason) => {
    expect(isUnexaminedReason(reason)).toBe(false);
  });
});
