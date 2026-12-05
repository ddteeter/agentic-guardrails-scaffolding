/**
 * `parse` applied to every element of `list`, or `undefined` if it is not an
 * array or any one element does not parse — a list is valid whole or not at
 * all.
 *
 * Shared by the readers of two files read from disk, the incremental mutation
 * cache and the machine-wide run log, which carried one copy each until the
 * `dupes` analyzer named the pair.
 */
export function parseList<T>(
  list: unknown,
  parse: (element: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(list)) {
    return undefined;
  }
  const parsed = list.map((element) => parse(element));
  const valid = parsed.filter((element) => element !== undefined);
  return valid.length === parsed.length ? valid : undefined;
}
