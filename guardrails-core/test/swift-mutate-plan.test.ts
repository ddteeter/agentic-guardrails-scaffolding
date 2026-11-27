/**
 * What a run of the Swift mutation runner will do (GR-15), worked out
 * before anything is built: each file's mutants, which worker takes which
 * file, and how the workers' outcomes go back beside the mutants.
 */

import { describe, expect, it } from 'vitest';

import {
  assignToWorkers,
  planRun,
  resultsOf,
} from '../src/swift-mutate/plan.js';
import type { MutationRequest } from '../src/swift-mutate/request.js';
import type { Mutant } from '../src/swift-mutate/types.js';

const REQUEST: MutationRequest = {
  packageRoot: 'pkgs/Core',
  localDependencies: [],
  files: [{ path: 'Sources/Core/Tier.swift' }],
  testFilter: [],
  operators: 'default',
  workers: 2,
  sandboxRoot: 'box',
  timeoutFactor: 1.5,
  timeoutMs: 5000,
  buildTimeoutMs: 120_000,
  reportPath: 'report.json',
};

function reader(sources: Record<string, string>) {
  return (file: string) => sources[file];
}

const COMPARE = 'let big = a >= b\n';
const DISABLED =
  '// guardrails-mutate:disable-next-line all -- equivalent\n' +
  'let big = a >= b\n';

describe('planRun', () => {
  it('generates each file’s mutants from the package, and gives the files with any to run to workers', () => {
    const request = {
      ...REQUEST,
      files: [
        { path: 'Sources/Core/Tier.swift' },
        { path: 'Sources/Core/Empty.swift' },
      ],
    };

    const plan = planRun(
      request,
      reader({
        'pkgs/Core/Sources/Core/Tier.swift': COMPARE,
        'pkgs/Core/Sources/Core/Empty.swift': '// nothing\n',
      }),
    );

    expect(plan).toMatchObject({
      files: [
        {
          path: 'Sources/Core/Tier.swift',
          source: COMPARE,
          mutants: [
            { mutatorName: 'RelationalBoundary', replacement: '>' },
            { mutatorName: 'RelationalNegation', replacement: '<' },
          ],
        },
        {
          path: 'Sources/Core/Empty.swift',
          source: '// nothing\n',
          mutants: [],
        },
      ],
      lanes: [
        [
          {
            path: 'Sources/Core/Tier.swift',
            source: COMPARE,
            mutants: [{ replacement: '>' }, { replacement: '<' }],
          },
        ],
      ],
    });
    expect(plan).not.toHaveProperty('problem');
  });

  it('keeps an ignored mutant in the file and out of every lane', () => {
    const plan = planRun(
      REQUEST,
      reader({ 'pkgs/Core/Sources/Core/Tier.swift': DISABLED }),
    );

    expect(plan).toMatchObject({
      files: [
        {
          mutants: [
            { status: 'Ignored', statusReason: 'equivalent' },
            { status: 'Ignored', statusReason: 'equivalent' },
          ],
        },
      ],
      lanes: [],
    });
  });

  it('keeps only the mutants in the requested lines', () => {
    const request = {
      ...REQUEST,
      files: [{ path: 'Sources/Core/Tier.swift', ranges: [[2, 2]] as const }],
    };

    const plan = planRun(
      request,
      reader({
        'pkgs/Core/Sources/Core/Tier.swift':
          'let one = a >= b\nlet two = c && d\n',
      }),
    );

    expect(plan).toMatchObject({
      files: [{ mutants: [{ mutatorName: 'LogicalOperator' }] }],
    });
    expect('files' in plan && plan.files[0]?.mutants).toHaveLength(1);
  });

  it('runs only the request’s operators', () => {
    const plan = planRun(
      { ...REQUEST, operators: ['RelationalNegation'] },
      reader({ 'pkgs/Core/Sources/Core/Tier.swift': COMPARE }),
    );

    expect('files' in plan && plan.files[0]?.mutants).toMatchObject([
      { mutatorName: 'RelationalNegation' },
    ]);
  });

  it('reads a package at the working directory by the file’s own path', () => {
    const plan = planRun(
      { ...REQUEST, packageRoot: '.' },
      reader({ 'Sources/Core/Tier.swift': COMPARE }),
    );

    expect(plan).toHaveProperty('lanes.0.0.path', 'Sources/Core/Tier.swift');
  });

  it('names a file it cannot read, and plans nothing', () => {
    const request = {
      ...REQUEST,
      files: [
        { path: 'Sources/Core/Tier.swift' },
        { path: 'Sources/Core/Gone.swift' },
      ],
    };

    const plan = planRun(
      request,
      reader({ 'pkgs/Core/Sources/Core/Tier.swift': COMPARE }),
    );

    expect(plan).toStrictEqual({
      problem: 'cannot read pkgs/Core/Sources/Core/Gone.swift',
    });
  });

  it('names every file whose brackets do not balance, and plans nothing', () => {
    // No mutant can be placed in such a file, and a file with none read as
    // a file with nothing to catch: it passed.
    const request = {
      ...REQUEST,
      files: [
        { path: 'Sources/Core/Tier.swift' },
        { path: 'Sources/Core/Open.swift' },
        { path: 'Sources/Core/Shut.swift' },
      ],
    };

    const plan = planRun(
      request,
      reader({
        'pkgs/Core/Sources/Core/Tier.swift': COMPARE,
        'pkgs/Core/Sources/Core/Open.swift': `func f() {\n${COMPARE}`,
        'pkgs/Core/Sources/Core/Shut.swift': `${COMPARE}}\n`,
      }),
    );

    expect(plan).toStrictEqual({
      problem:
        'no mutant of pkgs/Core was tested: the brackets of ' +
        'pkgs/Core/Sources/Core/Open.swift, ' +
        'pkgs/Core/Sources/Core/Shut.swift do not balance as the runner ' +
        'reads them, so a mutant could land anywhere. Either the code does ' +
        'not compile, or it holds Swift the runner misreads (a regex ' +
        'literal is the usual one). Rewrite that code, or have the owner ' +
        'take the file out of the scope ("mutateExclude").',
    });
  });
});

function item(path: string, load: number) {
  return { path, load };
}

describe('assignToWorkers', () => {
  it('gives each file, largest first, to the worker with the least so far', () => {
    const lanes = assignToWorkers(
      [item('a', 2), item('b', 9), item('c', 4), item('d', 3), item('e', 1)],
      2,
    );

    // b(9) | c(4) | then d(3) joins c, a(2) joins c+d (7 < 9), e(1) joins b.
    expect(lanes).toStrictEqual([
      [item('b', 9), item('e', 1)],
      [item('c', 4), item('d', 3), item('a', 2)],
    ]);
  });

  it('breaks a tie in size by path, and a tie in load by the first worker', () => {
    const lanes = assignToWorkers(
      [item('z', 1), item('m', 1), item('a', 1)],
      2,
    );

    expect(lanes).toStrictEqual([[item('a', 1), item('z', 1)], [item('m', 1)]]);
  });

  it('starts no more workers than there are files', () => {
    expect(assignToWorkers([item('a', 1), item('b', 5)], 8)).toStrictEqual([
      [item('b', 5)],
      [item('a', 1)],
    ]);
  });

  it('starts none for no files', () => {
    expect(assignToWorkers([], 4)).toStrictEqual([]);
  });

  it('keeps everything in one lane for one worker', () => {
    expect(assignToWorkers([item('a', 1), item('b', 5)], 1)).toStrictEqual([
      [item('b', 5), item('a', 1)],
    ]);
  });
});

describe('resultsOf', () => {
  function mutant(id: string, ignored?: string): Mutant {
    return {
      id,
      mutatorName: 'Swap',
      replacement: 'x',
      location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
      ...(ignored !== undefined && {
        status: 'Ignored' as const,
        statusReason: ignored,
      }),
    };
  }

  it('pairs each mutant that ran with its outcome in order, and each ignored one with its reason', () => {
    const mutants = [mutant('0'), mutant('1', 'equivalent'), mutant('2')];

    const results = resultsOf({ path: 'a.swift', mutants }, [
      { status: 'Killed', duration: 5 },
      { status: 'Survived', duration: 7 },
    ]);

    expect(results).toStrictEqual([
      { mutant: mutants[0], outcome: { status: 'Killed', duration: 5 } },
      {
        mutant: mutants[1],
        outcome: { status: 'Ignored', statusReason: 'equivalent' },
      },
      { mutant: mutants[2], outcome: { status: 'Survived', duration: 7 } },
    ]);
  });

  it('needs nothing from a worker for a file whose mutants are all ignored', () => {
    const ignored = mutant('0', '');

    expect(
      resultsOf({ path: 'a.swift', mutants: [ignored] }, undefined),
    ).toStrictEqual([
      { mutant: ignored, outcome: { status: 'Ignored', statusReason: '' } },
    ]);
  });

  it('gives an ignored mutant with no reason an empty one', () => {
    const bare: Mutant = { ...mutant('0'), status: 'Ignored' };

    expect(resultsOf({ path: 'a.swift', mutants: [bare] }, [])).toStrictEqual([
      { mutant: bare, outcome: { status: 'Ignored', statusReason: '' } },
    ]);
  });

  it('is empty for a file with no mutants', () => {
    expect(
      resultsOf({ path: 'a.swift', mutants: [] }, undefined),
    ).toStrictEqual([]);
  });

  it.each([
    ['fewer outcomes than mutants', [{ status: 'Killed' as const }]],
    ['no outcomes at all', undefined],
  ])(
    'refuses %s: a mutant with no verdict must not read as one',
    (_name, ran) => {
      expect(() =>
        resultsOf(
          { path: 'a.swift', mutants: [mutant('0'), mutant('1')] },
          ran,
        ),
      ).toThrow('a.swift: a mutant has no outcome');
    },
  );
});
