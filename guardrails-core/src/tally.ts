/**
 * Counting for the reports: how often each value occurs, and the counts in a
 * stable order. Shared by the decision log, the refusal log and the timeout
 * statistics, which each count rule ids, kinds or settings the same way.
 */

/**
How many times each value occurs, in the order values were first seen.
*/
export function countOccurrences(
  values: Iterable<string>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

/**
 * A tally as entries, most frequent first and alphabetical within a count, so
 * a report's output does not depend on the order rows were read.
 */
export function sortedTotals(
  totals: ReadonlyMap<string, number>,
): [string, number][] {
  return [...totals].toSorted((left, right) => {
    const byCount = right[1] - left[1];
    return byCount === 0 ? left[0].localeCompare(right[0]) : byCount;
  });
}
