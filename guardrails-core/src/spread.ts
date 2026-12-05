/**
 * The median and 90th percentile of a set of times, as `guardrails stats`
 * reports them. Its own module so each summary beside `run-stats.ts` can take
 * a spread without importing the command that prints them.
 */
export interface Spread {
  median: number;
  p90: number;
}

/**
The value at `share` of the way through `sorted` (nearest rank).
*/
function rank(sorted: readonly number[], share: number): number {
  const index = Math.ceil(share * sorted.length) - 1;
  return sorted[Math.max(0, index)] ?? 0;
}

export function spreadOf(values: readonly number[]): Spread | undefined {
  return values.length === 0 ? undefined : spreadOfSome(values);
}

/**
The spread of `values` a caller knows holds at least one.
*/
export function spreadOfSome(values: readonly number[]): Spread {
  const sorted = values.toSorted((left, right) => left - right);
  return { median: rank(sorted, 0.5), p90: rank(sorted, 0.9) };
}
