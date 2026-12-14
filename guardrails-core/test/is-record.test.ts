import { describe, expect, it } from 'vitest';

import { isAbsentOr } from '../src/is-record.js';

describe('isAbsentOr', () => {
  it('accepts an absent field', () => {
    expect(isAbsentOr(undefined, 'number')).toBe(true);
  });

  it('accepts a field of the type named', () => {
    expect(isAbsentOr(3, 'number')).toBe(true);
    expect(isAbsentOr('x', 'string')).toBe(true);
    expect(isAbsentOr(false, 'boolean')).toBe(true);
  });

  it('rejects a field of another type', () => {
    expect(isAbsentOr('3', 'number')).toBe(false);
    expect(isAbsentOr(1, 'boolean')).toBe(false);
    expect(isAbsentOr({}, 'string')).toBe(false);
  });
});
