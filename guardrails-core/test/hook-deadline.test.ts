import { describe, expect, it } from 'vitest';

import {
  HOOK_DEADLINE_VARIABLE,
  hookDeadline,
  mutationBudgetEnd,
} from '../src/hook-deadline.js';

describe('hookDeadline', () => {
  it('counts from the process start, as a whole number of milliseconds', () => {
    expect(hookDeadline({ startedAt: 1000.6, seconds: 240 })).toBe(241_000);
  });

  it('decides two seconds before the parent run it was delegated by', () => {
    expect(
      hookDeadline({ startedAt: 5000, seconds: 240, parent: '200000' }),
    ).toBe(198_000);
  });

  it('ignores a parent deadline later than its own', () => {
    expect(
      hookDeadline({ startedAt: 5000, seconds: 240, parent: '900000' }),
    ).toBe(245_000);
  });

  it.each([
    ['an empty value', ''],
    ['a word', 'soon'],
    ['a negative number', '-5'],
    ['a fraction', '1.5'],
    ['no value at all', undefined],
  ])('ignores %s as a parent deadline', (_label, parent) => {
    expect(hookDeadline({ startedAt: 5000, seconds: 240, parent })).toBe(
      245_000,
    );
  });
});

describe('mutationBudgetEnd', () => {
  it("ends the stop grace and twenty seconds before the hook's deadline", () => {
    expect(mutationBudgetEnd(240_000, 30)).toBe(190_000);
  });
});

describe('HOOK_DEADLINE_VARIABLE', () => {
  it('names the variable a delegated run reads its parent deadline from', () => {
    expect(HOOK_DEADLINE_VARIABLE).toBe('GUARDRAILS_HOOK_DEADLINE');
  });
});
