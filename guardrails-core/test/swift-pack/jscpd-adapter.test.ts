/**
 * The jscpd adapter (`swift-dupes`): a report of clone PAIRS, as jscpd
 * 5.4.3 writes it with `-a -r json`, into one violation per member of each
 * clone group that the change touches. The shapes here are the ones the
 * real tool wrote; `test/drift/swift-dupes-runner.test.ts` holds it to them.
 */

import { describe, expect, it } from 'vitest';

import { parseJscpdReport } from '../../src/swift-pack/jscpd-adapter.js';

const ROOTS = ['/private/repo', '/repo'];

type Side = [file: string, start: number, end: number];

function side([file, start, end]: Side): Record<string, unknown> {
  return {
    name: `/private/repo/${file}`,
    start,
    end,
    startLoc: { line: start, column: 0, position: 0 },
    endLoc: { line: end, column: 1, position: 0 },
  };
}

function pair(first: Side, second: Side, kind = 'exact'): unknown {
  return {
    format: 'swift',
    kind,
    lines: first[2] - first[1] + 1,
    tokens: 84,
    fragment: 'public func total() {}',
    isNew: false,
    firstFile: side(first),
    secondFile: side(second),
  };
}

function report(...duplicates: unknown[]): string {
  return JSON.stringify({ duplicates, statistics: {} });
}

function parse(text: string, ...changed: string[]) {
  return parseJscpdReport(text, { roots: ROOTS, changed: new Set(changed) });
}

const SIZE = /^Duplicated code \((\d+) lines\)/;
const OTHERS = /also at (.*?)\. [A-Z]/;

/**
What each violation says of where it is and what else it names.
*/
function places(text: string, ...changed: string[]): string[] {
  return parse(text, ...changed).violations.map(
    ({ file, line, message }) =>
      `${file}:${String(line)} ${SIZE.exec(message)?.[1] ?? '?'} -> ` +
      (OTHERS.exec(message)?.[1] ?? '?'),
  );
}

const CRITERION =
  'Extract the shared logic when the duplicated behaviour should evolve ' +
  'together; leave it duplicated when the similarity is accidental and ' +
  'likely to diverge.';

describe('parseJscpdReport', () => {
  it('reports both sides of a pair, each naming the other', () => {
    expect(
      parse(
        report(pair(['ios/A.swift', 7, 23], ['ios/B.swift', 1, 17])),
        'ios/B.swift',
      ),
    ).toStrictEqual({
      isReport: true,
      violations: [
        {
          ruleId: 'jscpd/code-duplication',
          file: 'ios/A.swift',
          line: 7,
          message: `Duplicated code (17 lines), also at ios/B.swift:1. ${CRITERION}`,
          severity: 'error',
          fixable: false,
          tool: 'swift-dupes',
        },
        {
          ruleId: 'jscpd/code-duplication',
          file: 'ios/B.swift',
          line: 1,
          message: `Duplicated code (17 lines), also at ios/A.swift:7. ${CRITERION}`,
          severity: 'error',
          fixable: false,
          tool: 'swift-dupes',
        },
      ],
    });
  });

  it('joins the pairs that share a fragment into one group', () => {
    // Four copies come back as three pairs off the first.
    const text = report(
      pair(['A.swift', 7, 23], ['B.swift', 1, 17]),
      pair(['A.swift', 7, 23], ['C.swift', 1, 17]),
      pair(['A.swift', 7, 23], ['D.swift', 1, 17]),
    );

    expect(places(text, 'D.swift')).toStrictEqual([
      'A.swift:7 17 -> B.swift:1, C.swift:1, D.swift:1',
      'B.swift:1 17 -> A.swift:7, C.swift:1, D.swift:1',
      'C.swift:1 17 -> A.swift:7, B.swift:1, D.swift:1',
      'D.swift:1 17 -> A.swift:7, B.swift:1, C.swift:1',
    ]);
  });

  it('joins a pair into a group through either of its sides', () => {
    const text = report(
      pair(['B.swift', 1, 17], ['A.swift', 7, 23]),
      pair(['C.swift', 1, 17], ['A.swift', 7, 23]),
    );

    expect(places(text, 'C.swift')).toStrictEqual([
      'A.swift:7 17 -> B.swift:1, C.swift:1',
      'B.swift:1 17 -> A.swift:7, C.swift:1',
      'C.swift:1 17 -> A.swift:7, B.swift:1',
    ]);
  });

  it('joins two groups when a later pair touches both', () => {
    const text = report(
      pair(['A.swift', 1, 10], ['B.swift', 1, 10]),
      pair(['C.swift', 1, 10], ['D.swift', 1, 10]),
      pair(['B.swift', 1, 10], ['C.swift', 1, 10]),
    );

    expect(places(text, 'A.swift')).toStrictEqual([
      'A.swift:1 10 -> B.swift:1, C.swift:1, D.swift:1',
      'B.swift:1 10 -> A.swift:1, C.swift:1, D.swift:1',
      'C.swift:1 10 -> A.swift:1, B.swift:1, D.swift:1',
      'D.swift:1 10 -> A.swift:1, B.swift:1, C.swift:1',
    ]);
  });

  it('reads two overlapping fragments of a file as one member', () => {
    const text = report(
      pair(['A.swift', 8, 20], ['B.swift', 1, 13]),
      pair(['A.swift', 7, 23], ['C.swift', 1, 17]),
      pair(['A.swift', 23, 30], ['D.swift', 1, 8]),
    );

    expect(places(text, 'A.swift')).toStrictEqual([
      'A.swift:7 24 -> B.swift:1, C.swift:1, D.swift:1',
      'B.swift:1 13 -> A.swift:7, C.swift:1, D.swift:1',
      'C.swift:1 17 -> A.swift:7, B.swift:1, D.swift:1',
      'D.swift:1 8 -> A.swift:7, B.swift:1, C.swift:1',
    ]);
  });

  it('reads fragments that share one line as overlapping', () => {
    // A.swift 5-10 ends on the line that A.swift 10-20 starts on.
    const text = report(
      pair(['A.swift', 10, 20], ['B.swift', 1, 11]),
      pair(['A.swift', 5, 10], ['C.swift', 1, 6]),
    );

    expect(places(text, 'C.swift')).toStrictEqual([
      'A.swift:5 16 -> B.swift:1, C.swift:1',
      'B.swift:1 11 -> A.swift:5, C.swift:1',
      'C.swift:1 6 -> A.swift:5, B.swift:1',
    ]);
  });

  it('keeps fragments apart that only sit next to each other', () => {
    const text = report(
      pair(['A.swift', 1, 10], ['B.swift', 1, 10]),
      pair(['A.swift', 11, 20], ['C.swift', 1, 10]),
    );

    expect(places(text, 'C.swift')).toStrictEqual([
      'A.swift:11 10 -> C.swift:1',
      'C.swift:1 10 -> A.swift:11',
    ]);
  });

  it('keeps them apart when the later one is reported first', () => {
    const text = report(
      pair(['A.swift', 11, 20], ['C.swift', 1, 10]),
      pair(['A.swift', 1, 10], ['B.swift', 1, 10]),
    );

    expect(places(text, 'B.swift')).toStrictEqual([
      'A.swift:1 10 -> B.swift:1',
      'B.swift:1 10 -> A.swift:1',
    ]);
  });

  it('keeps the same lines of two files apart', () => {
    const text = report(
      pair(['A.swift', 1, 10], ['B.swift', 1, 10]),
      pair(['C.swift', 1, 10], ['D.swift', 1, 10]),
    );

    expect(places(text, 'D.swift')).toStrictEqual([
      'C.swift:1 10 -> D.swift:1',
      'D.swift:1 10 -> C.swift:1',
    ]);
  });

  it('reports a copy within one file at both places', () => {
    const text = report(pair(['A.swift', 7, 23], ['A.swift', 25, 41]));

    expect(places(text, 'A.swift')).toStrictEqual([
      'A.swift:7 17 -> A.swift:25',
      'A.swift:25 17 -> A.swift:7',
    ]);
  });

  it('reports nothing of a group the change does not touch', () => {
    const text = report(pair(['A.swift', 7, 23], ['B.swift', 1, 17]));

    expect(parse(text, 'C.swift')).toStrictEqual({
      isReport: true,
      violations: [],
    });
  });

  it('says so when a group holds a copy that is not word for word', () => {
    const text = report(
      pair(['A.swift', 7, 23], ['B.swift', 1, 17]),
      pair(['A.swift', 7, 23], ['C.swift', 3, 19], 'similar'),
    );

    expect(
      parse(text, 'C.swift').violations.map(({ message }) => message),
    ).toStrictEqual([
      `Duplicated code (17 lines), also at B.swift:1, C.swift:3. Some of these are the same code under other names or in another order. ${CRITERION}`,
      `Duplicated code (17 lines), also at A.swift:7, C.swift:3. Some of these are the same code under other names or in another order. ${CRITERION}`,
      `Duplicated code (17 lines), also at A.swift:7, B.swift:1. Some of these are the same code under other names or in another order. ${CRITERION}`,
    ]);
  });

  it('keeps that note when an exact pair joins the group afterwards', () => {
    const text = report(
      pair(['A.swift', 7, 23], ['C.swift', 3, 19], 'similar'),
      pair(['A.swift', 7, 23], ['B.swift', 1, 17]),
    );

    expect(parse(text, 'C.swift').violations[0]?.message).toContain(
      'under other names',
    );
  });

  it('names at most eight other places', () => {
    const others = Array.from({ length: 10 }, (_, index) =>
      pair(['A.swift', 1, 10], [`F${String(index)}.swift`, 1, 10]),
    );

    expect(places(report(...others), 'A.swift')[0]).toBe(
      'A.swift:1 10 -> F0.swift:1, F1.swift:1, F2.swift:1, F3.swift:1, ' +
        'F4.swift:1, F5.swift:1, F6.swift:1, F7.swift:1',
    );
  });

  it('reads a path in any form the repository root takes', () => {
    const text = JSON.stringify({
      duplicates: [
        {
          kind: 'exact',
          firstFile: { name: '/repo/A.swift', start: 1, end: 9 },
          secondFile: { name: '/private/repo/B.swift', start: 2, end: 10 },
        },
      ],
    });

    expect(places(text, 'A.swift')).toStrictEqual([
      'A.swift:1 9 -> B.swift:2',
      'B.swift:2 9 -> A.swift:1',
    ]);
  });

  it('is a clean report when there are no clones', () => {
    expect(parse(report(), 'A.swift')).toStrictEqual({
      isReport: true,
      violations: [],
    });
  });

  it.each([
    ['nothing', ''],
    ['text that is not JSON', 'JSON report saved'],
    ['a list', '[]'],
    ['an object with no duplicates', '{"statistics":{}}'],
    ['duplicates that are not a list', '{"duplicates":{}}'],
    ['a pair that is not an object', '{"duplicates":[3]}'],
    ['a pair that is null', '{"duplicates":[null]}'],
    [
      'a pair with only a second side',
      JSON.stringify({
        duplicates: [{ secondFile: side(['A.swift', 1, 9]) }],
      }),
    ],
    [
      'a first side with no name',
      report({
        firstFile: { start: 1, end: 9 },
        secondFile: side(['A.swift', 1, 9]),
      }),
    ],
    [
      'a pair with one side',
      JSON.stringify({
        duplicates: [{ firstFile: side(['A.swift', 1, 9]) }],
      }),
    ],
    [
      'a side that is not an object',
      JSON.stringify({
        duplicates: [{ firstFile: side(['A.swift', 1, 9]), secondFile: 3 }],
      }),
    ],
    [
      'a side with no name',
      report({
        firstFile: side(['A.swift', 1, 9]),
        secondFile: { start: 1, end: 9 },
      }),
    ],
    [
      'a side with no start',
      report({
        firstFile: side(['A.swift', 1, 9]),
        secondFile: { name: '/repo/B.swift', end: 9 },
      }),
    ],
    [
      'a side with no end',
      report({
        firstFile: side(['A.swift', 1, 9]),
        secondFile: { name: '/repo/B.swift', start: 1 },
      }),
    ],
    [
      'a side outside the repository',
      report({
        firstFile: side(['A.swift', 1, 9]),
        secondFile: { name: '/elsewhere/B.swift', start: 1, end: 9 },
      }),
    ],
  ])('is not a report: %s', (_, text) => {
    // A changed file the readable half names: a pair that half-parses must
    // fail the run, not report what could be read of it.
    expect(parse(text, 'A.swift')).toStrictEqual({
      isReport: false,
      violations: [],
    });
  });

  it('is not a report when one pair of several cannot be read', () => {
    const text = report(pair(['A.swift', 7, 23], ['B.swift', 1, 17]), {
      firstFile: side(['A.swift', 1, 9]),
    });

    expect(parse(text, 'A.swift')).toStrictEqual({
      isReport: false,
      violations: [],
    });
  });
});
