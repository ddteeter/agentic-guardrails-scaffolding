import { describe, expect, it } from 'vitest';

import { countOccurrences, sortedTotals } from '../src/tally.js';

describe('countOccurrences', () => {
  it('counts each value, in the order values were first seen', () => {
    expect([...countOccurrences(['b', 'a', 'b', 'c', 'b', 'a'])]).toEqual([
      ['b', 3],
      ['a', 2],
      ['c', 1],
    ]);
  });

  it('is empty for no values', () => {
    expect(countOccurrences([]).size).toBe(0);
  });
});

describe('sortedTotals', () => {
  it('puts the most frequent first', () => {
    expect(
      sortedTotals(
        new Map([
          ['a', 1],
          ['b', 3],
          ['c', 2],
        ]),
      ),
    ).toEqual([
      ['b', 3],
      ['c', 2],
      ['a', 1],
    ]);
  });

  it('breaks a tie alphabetically, whatever the insertion order', () => {
    expect(
      sortedTotals(
        new Map([
          ['z', 2],
          ['m', 1],
          ['a', 2],
        ]),
      ),
    ).toEqual([
      ['a', 2],
      ['z', 2],
      ['m', 1],
    ]);
  });
});
