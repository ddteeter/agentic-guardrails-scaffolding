import { describe, expect, it } from 'vitest';

import { fromList, parseEntryList } from '../src/parse-list.js';

const positive = (
  entry: unknown,
  position: number,
): { value: number } | { malformed: string } =>
  typeof entry === 'number' && entry > 0
    ? { value: entry }
    : { malformed: `entry ${String(position)} is not positive` };

describe('parseEntryList', () => {
  it('keeps what parses and names the rest by 1-based position', () => {
    expect(parseEntryList([3, 'x', 5, -1, 7], positive)).toEqual({
      values: [3, 5, 7],
      malformed: ['entry 2 is not positive', 'entry 4 is not positive'],
    });
  });

  it('reads anything but a list as nothing, with nothing to say', () => {
    expect(parseEntryList('3', positive)).toEqual({
      values: [],
      malformed: [],
    });
  });
});

const total = (list: readonly unknown[]) => ({
  value: list.length,
  warnings: ['read'],
});

describe('fromList', () => {
  it('leaves an absent key out silently', () => {
    expect(fromList(undefined, 'not a list', total)).toEqual({
      value: undefined,
      warnings: [],
    });
  });

  it('leaves any other shape out, named by the problem', () => {
    expect(fromList({ length: 2 }, 'not a list', total)).toEqual({
      value: undefined,
      warnings: ['not a list'],
    });
  });

  it('hands a list to the reader', () => {
    expect(fromList([1, 2], 'not a list', total)).toEqual({
      value: 2,
      warnings: ['read'],
    });
  });
});
