/**
The Swift mutation runner's request (GR-15): the one file a caller hands
it. Every problem is named and none is thrown, because the caller is
another process and the file is JSON off disk.
*/

import { describe, expect, it } from 'vitest';

import { parseRequest, parseSettings } from '../src/swift-mutate/request.js';

const MINIMAL = {
  packageRoot: 'ios/Packages/Core',
  files: [{ path: 'Sources/Core/Tier.swift' }],
  sandboxRoot: '.guardrails/mutation',
  reportPath: '.guardrails/mutation/Core/report.json',
};

const FULL = {
  packageRoot: 'ios/Packages/Core',
  localDependencies: ['ios/Packages/Base', 'ios/Packages/Platform'],
  files: [
    {
      path: 'Sources/Core/Tier.swift',
      ranges: [
        [20, 41],
        [50, 50],
      ],
    },
    { path: 'Sources/Core/Verdict.swift' },
  ],
  testFilter: ['CoreTests', 'CoreMoreTests'],
  operators: ['EqualityOperator', 'MethodSwap'],
  workers: 3,
  sandboxRoot: '/abs/sandbox',
  timeoutFactor: 2.5,
  timeoutMs: 0,
  buildTimeoutMs: 60_000,
  developerDir: '/Applications/Xcode.app/Contents/Developer',
  reportPath: 'out/report.json',
  metricsPath: 'out/ledger.jsonl',
  run: { id: 'r1', rung: 'ci', scope: 'whole' },
};

function problemsOf(overrides: Record<string, unknown>): string[] {
  const parsed = parseRequest(JSON.stringify({ ...FULL, ...overrides }));
  return 'problems' in parsed ? parsed.problems : [];
}

describe('parseRequest', () => {
  it('reads a request that sets everything, as written', () => {
    expect(parseRequest(JSON.stringify(FULL))).toStrictEqual({
      request: FULL,
    });
  });

  it('fills the defaults of one that sets only what it must', () => {
    expect(parseRequest(JSON.stringify(MINIMAL))).toStrictEqual({
      request: {
        ...MINIMAL,
        localDependencies: [],
        testFilter: [],
        operators: 'default',
        workers: 2,
        timeoutFactor: 1.5,
        timeoutMs: 5000,
        buildTimeoutMs: 120_000,
      },
    });
  });

  it('leaves out what it does not know', () => {
    const parsed = parseRequest(JSON.stringify({ ...MINIMAL, extra: 1 }));

    expect(parsed).toStrictEqual(parseRequest(JSON.stringify(MINIMAL)));
  });

  it('keeps the word default for the operators', () => {
    const parsed = parseRequest(
      JSON.stringify({ ...FULL, operators: 'default' }),
    );

    expect(parsed).toStrictEqual({
      request: { ...FULL, operators: 'default' },
    });
  });

  it.each([['not json'], ['[]'], ['null'], ['"text"'], ['3']])(
    'refuses %s as not a JSON object',
    (text) => {
      expect(parseRequest(text)).toStrictEqual({
        problems: ['the request is not a JSON object'],
      });
    },
  );

  it('names every missing required field at once', () => {
    expect(parseRequest('{}')).toStrictEqual({
      problems: [
        'packageRoot is required',
        'files is required',
        'sandboxRoot is required',
        'reportPath is required',
      ],
    });
  });

  it.each(['packageRoot', 'files', 'sandboxRoot', 'reportPath'])(
    'requires %s',
    (key) => {
      expect(problemsOf({ [key]: undefined })).toStrictEqual([
        `${key} is required`,
      ]);
    },
  );

  it.each([
    'localDependencies',
    'testFilter',
    'operators',
    'workers',
    'timeoutFactor',
    'timeoutMs',
    'buildTimeoutMs',
    'developerDir',
    'metricsPath',
    'run',
  ])('does not require %s', (key) => {
    expect(problemsOf({ [key]: undefined })).toStrictEqual([]);
  });

  const INSIDE = 'a path inside the working directory';

  it.each([
    ['packageRoot', 3, INSIDE],
    ['packageRoot', '', INSIDE],
    ['packageRoot', '/abs/Core', INSIDE],
    ['packageRoot', 'ios/../../Core', INSIDE],
    ['packageRoot', '..', INSIDE],
    ['localDependencies', 'ios/Base', `a list, each ${INSIDE}`],
    ['localDependencies', ['ios/Base', '/abs'], `a list, each ${INSIDE}`],
    ['localDependencies', ['ios/Base', '../x'], `a list, each ${INSIDE}`],
    ['localDependencies', [7], `a list, each ${INSIDE}`],
    ['testFilter', 'CoreTests', 'a list of names'],
    ['testFilter', ['CoreTests', ''], 'a list of names'],
    ['testFilter', [5], 'a list of names'],
    ['workers', 0, 'a whole number, 1 or more'],
    ['workers', 1.5, 'a whole number, 1 or more'],
    ['workers', '2', 'a whole number, 1 or more'],
    ['timeoutFactor', 0.99, 'a number, 1 or more'],
    ['timeoutFactor', '2', 'a number, 1 or more'],
    ['timeoutMs', -1, 'a number, 0 or more'],
    ['timeoutMs', '5', 'a number, 0 or more'],
    ['buildTimeoutMs', 0, 'a number above 0'],
    ['buildTimeoutMs', '9', 'a number above 0'],
    ['sandboxRoot', '', 'a path'],
    ['sandboxRoot', 4, 'a path'],
    ['reportPath', '', 'a path'],
    ['reportPath', {}, 'a path'],
    ['developerDir', '', 'a path'],
    ['developerDir', 1, 'a path'],
    ['metricsPath', '', 'a path'],
    ['metricsPath', false, 'a path'],
    ...[
      'r1',
      { rung: 'ci', scope: 'whole' },
      { id: 'r1', scope: 'whole' },
      { id: 'r1', rung: 'ci', scope: 'all' },
    ].map((run): [string, unknown, string] => [
      'run',
      run,
      '{ id, rung, scope }, the scope "changed" or "whole"',
    ]),
  ])('refuses %s %j', (key, value, expected) => {
    expect(problemsOf({ [key]: value })).toStrictEqual([
      `${key} must be ${expected}`,
    ]);
  });

  it.each([
    ['run', { id: 'r1', rung: 'push', scope: 'changed' }],
    ['workers', 1],
    ['timeoutFactor', 1],
    ['timeoutMs', 0],
    ['buildTimeoutMs', 1],
    ['packageRoot', '.'],
    ['packageRoot', 'ios/..Packages/Core'],
  ])('accepts %s %j, the least it may be', (key, value) => {
    expect(
      parseRequest(JSON.stringify({ ...FULL, [key]: value })),
    ).toHaveProperty(['request', key], value);
  });

  const FILES = 'a list of one or more { path, ranges? }';

  it.each([
    ['not a list', 'Sources/Core/Tier.swift'],
    ['an empty list', []],
    ['an entry that is not an object', ['Sources/Core/Tier.swift']],
    ['a null entry', [null]],
    ['an entry with no path', [{ ranges: [[1, 2]] }]],
    ['an absolute path', [{ path: '/abs/Tier.swift' }]],
    ['a path that climbs out', [{ path: '../Tier.swift' }]],
    ['ranges that are not a list', [{ path: 'a.swift', ranges: '1-2' }]],
    ['a range that is not a pair', [{ path: 'a.swift', ranges: [[1]] }]],
    ['a range of three', [{ path: 'a.swift', ranges: [[1, 2, 3]] }]],
    ['a range that is not a list', [{ path: 'a.swift', ranges: [12] }]],
    ['a range from line 0', [{ path: 'a.swift', ranges: [[0, 2]] }]],
    [
      'a range that ends before it starts',
      [{ path: 'a.swift', ranges: [[3, 2]] }],
    ],
    ['a fractional start', [{ path: 'a.swift', ranges: [[1.5, 2]] }]],
    ['a fractional end', [{ path: 'a.swift', ranges: [[1, 2.5]] }]],
    ['a text line number', [{ path: 'a.swift', ranges: [['1', 2]] }]],
    ['one bad entry among good ones', [{ path: 'a.swift' }, { path: '' }]],
  ])('refuses files with %s', (_name, files) => {
    expect(problemsOf({ files })).toStrictEqual([`files must be ${FILES}`]);
  });

  it('accepts a one-line range on line 1', () => {
    const files = [{ path: 'a.swift', ranges: [[1, 1]] }];

    expect(problemsOf({ files })).toStrictEqual([]);
  });

  const OPERATORS = '"default" or a list of one or more operator names';

  it.each([
    ['another word', 'all'],
    ['an empty list', []],
    ['a name that is no operator', ['EqualityOperator', 'Equality']],
    ['a number', 3],
  ])('refuses operators that are %s', (_name, operators) => {
    expect(problemsOf({ operators })).toStrictEqual([
      `operators must be ${OPERATORS}`,
    ]);
  });

  it('lists the problems of several fields in the order of the contract', () => {
    expect(
      problemsOf({ workers: 0, packageRoot: '/abs', reportPath: undefined }),
    ).toStrictEqual([
      `packageRoot must be ${INSIDE}`,
      'workers must be a whole number, 1 or more',
      'reportPath is required',
    ]);
  });
});

describe('parseSettings', () => {
  it('keeps the runner settings that are valid, and nothing else', () => {
    expect(
      parseSettings({
        operators: ['MethodSwap'],
        workers: 4,
        timeoutFactor: 2,
        timeoutMs: 0,
        buildTimeoutMs: 1000,
        packageRoot: 'ios/Core',
        reportPath: 'r.json',
        extra: true,
      }),
    ).toStrictEqual({
      settings: {
        operators: ['MethodSwap'],
        workers: 4,
        timeoutFactor: 2,
        timeoutMs: 0,
        buildTimeoutMs: 1000,
      },
      problems: [],
    });
  });

  it('is empty for an object that sets none', () => {
    expect(parseSettings({})).toStrictEqual({ settings: {}, problems: [] });
  });

  it('leaves out each setting that is wrong, and says what it must be', () => {
    expect(
      parseSettings({
        operators: ['NoSuchOperator'],
        workers: 0,
        timeoutFactor: 0.5,
        timeoutMs: 250,
        buildTimeoutMs: 'long',
      }),
    ).toStrictEqual({
      settings: { timeoutMs: 250 },
      problems: [
        'operators must be "default" or a list of one or more operator names',
        'workers must be a whole number, 1 or more',
        'timeoutFactor must be a number, 1 or more',
        'buildTimeoutMs must be a number above 0',
      ],
    });
  });

  it('keeps the word default for the operators', () => {
    expect(parseSettings({ operators: 'default' })).toStrictEqual({
      settings: { operators: 'default' },
      problems: [],
    });
  });
});
