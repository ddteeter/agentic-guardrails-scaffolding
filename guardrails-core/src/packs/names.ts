/**
 * The names in a config list: its strings that are not blank, trimmed. A
 * list of globs, targets or settings is read this way wherever the config
 * holds one, so a stray number or an empty string drops out and the rest
 * stands.
 */
export function namesIn(list: readonly unknown[]): string[] {
  return list.flatMap((name: unknown) =>
    typeof name === 'string' && name.trim() !== '' ? [name.trim()] : [],
  );
}
