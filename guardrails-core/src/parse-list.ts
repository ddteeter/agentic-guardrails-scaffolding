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

/**
 * One parsed entry: the value, or a human-readable reason it was rejected.
 */
export type ParsedEntry<T> = { value: T } | { malformed: string };

/**
 * Walk a config array, splitting entries into the ones that validated and the
 * reasons the rest did not.
 *
 * Shared by both sanction forms. The two used to carry a copy each of this
 * loop, which the `dupes` analyzer reported as 17 duplicated lines the moment
 * the second one was written — the duplication was introduced and removed in
 * the same change, which is the analyzer working exactly as intended. Moved
 * here from config.ts when fallow 3.53 named two more copies, one of them in
 * a Swift pack key that config.ts imports.
 *
 * Positions are 1-based, because the message is read by a human counting
 * entries in a JSON array.
 */
export function parseEntryList<T>(
  value: unknown,
  parseEntry: (entry: unknown, position: number) => ParsedEntry<T>,
): { values: T[]; malformed: string[] } {
  if (!Array.isArray(value)) {
    return { values: [], malformed: [] };
  }
  const values: T[] = [];
  const malformed: string[] = [];
  for (const [index, entry] of value.entries()) {
    const parsed = parseEntry(entry, index + 1);
    if ('malformed' in parsed) {
      malformed.push(parsed.malformed);
    } else {
      values.push(parsed.value);
    }
  }
  return { values, malformed };
}

/**
 * A config key's value, or `undefined` with the warnings that say why.
 */
export interface ParsedKey<T> {
  value: T | undefined;
  warnings: string[];
}

/**
 * A key whose value must be a list, read by `read`: absent leaves it out
 * silently, any other shape leaves it out and is named by `problem`.
 */
export function fromList<T>(
  value: unknown,
  problem: string,
  read: (list: readonly unknown[]) => ParsedKey<T>,
): ParsedKey<T> {
  if (value === undefined) {
    return { value: undefined, warnings: [] };
  }
  return Array.isArray(value)
    ? read(value)
    : { value: undefined, warnings: [problem] };
}
