/**
 * Is `value` a list whose every entry is a string, or a number? The two
 * shapes the Swift tools' JSON is checked for before it is read: a list of
 * names, and a list of positions and counts.
 */
export function isListOf(value: unknown, kind: 'string'): value is string[];
export function isListOf(value: unknown, kind: 'number'): value is number[];
export function isListOf(value: unknown, kind: string): boolean {
  return Array.isArray(value) && value.every((entry) => typeof entry === kind);
}
