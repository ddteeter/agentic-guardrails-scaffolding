import { describe, expect, it } from 'vitest';

import { isEveryLineKept, textAfterEdit } from '../src/add-only.js';

describe('isEveryLineKept (#287)', () => {
  it.each([
    ['an insertion at the top', 'a\nb\n', 'x\na\nb\n'],
    ['an insertion in the middle', 'a\nb\n', 'a\nx\nb\n'],
    ['an insertion at the end', 'a\nb\n', 'a\nb\nx\n'],
    ['a final newline added', 'a\nb', 'a\nb\n'],
    ['an empty file to anything', '', 'x'],
    ['an empty file to a BOM', '', '\u{FEFF}x\n'],
    ['a line repeated below itself', 'a\nb\n', 'a\nb\na\n'],
    ['a CRLF file with CRLF lines inserted', 'a\r\nb\r\n', 'a\r\nx\r\nb\r\n'],
    ['nothing changed', 'a\nb\n', 'a\nb\n'],
    ['a BOM kept on the first line', '\u{FEFF}a\n', '\u{FEFF}a\nx\n'],
  ])('keeps every line after %s', (_name, before, after) => {
    expect(isEveryLineKept(before, after)).toBe(true);
  });

  it.each([
    ['two lines swapped', 'a\nb\n', 'b\na\n'],
    ['a superset in a different order', 'a\nb\n', 'b\nx\na\n'],
    ['leading whitespace changed', '  a\n', '    a\n'],
    ['trailing whitespace changed', 'a\n', 'a \n'],
    ['a tab for spaces', '  a\n', '\ta\n'],
    ['CRLF to LF', 'a\r\nb\r\n', 'a\nb\n'],
    ['LF to CRLF', 'a\nb\n', 'a\r\nb\r\n'],
    [String.raw`one line's \r dropped`, 'a\r\nb\r\n', 'a\nb\r\n'],
    ['a blank line deleted', 'a\n\nb\n', 'a\nb\n'],
    ['the final newline removed', 'a\n', 'a'],
    ['text appended to a line', 'a\n', 'ab\n'],
    ['text prepended to a line', 'a\n', 'ba\n'],
    ['a line split in two', 'ab\n', 'a\nb\n'],
    ['one of two equal lines removed', 'a\na\n', 'a\n'],
    ['a BOM added', 'a\n', '\u{FEFF}a\n'],
    ['a BOM added on a new first line', 'a\n', '\u{FEFF}x\na\n'],
    ['a BOM removed', '\u{FEFF}a\n', 'a\n'],
    ['a BOM removed above a kept line', '\u{FEFF}\na\n', '\na\n'],
    ['everything removed', 'a\n', ''],
  ])('does not keep every line after %s', (_name, before, after) => {
    expect(isEveryLineKept(before, after)).toBe(false);
  });

  it('answers for 10,000 lines in linear time', () => {
    const lines = Array.from({ length: 10_000 }, (_, index) => `line ${index}`);
    const before = lines.join('\n');
    // Reversed: a search that restarts from the top for every line would make
    // 50 million comparisons here.
    const reversed = lines.toReversed().join('\n');
    const inserted = lines.flatMap((line) => [line, 'x']).join('\n');
    const started = performance.now();
    expect(isEveryLineKept(before, reversed)).toBe(false);
    expect(isEveryLineKept(before, inserted)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

function replace(
  before: string | undefined,
  after: string,
  isReplaceAll = false,
): { before?: string; after: string; isReplaceAll: boolean } {
  return before === undefined
    ? { after, isReplaceAll }
    : { before, after, isReplaceAll };
}

describe('textAfterEdit (#287)', () => {
  it('replaces a unique before', () => {
    expect(textAfterEdit('a\nb\nc\n', replace('b\n', 'b\nx\n'))).toBe(
      'a\nb\nx\nc\n',
    );
  });

  it('gives the after itself when there is no before', () => {
    expect(textAfterEdit('old\n', replace(undefined, 'new\n'))).toBe('new\n');
  });

  it.each([
    ['an absent before', 'a\n', 'z'],
    ['an empty before', 'a\n', ''],
    ['a before found twice', 'a\na\n', 'a'],
  ])('cannot know the text for %s', (_name, current, before) => {
    expect(textAfterEdit(current, replace(before, 'y'))).toBeUndefined();
  });

  it('replaces every occurrence under replace_all', () => {
    expect(textAfterEdit('a\nb\na\n', replace('a', 'c', true))).toBe(
      'c\nb\nc\n',
    );
  });

  it('cannot know the text for an empty before even under replace_all', () => {
    expect(textAfterEdit('a\n', replace('', 'x', true))).toBeUndefined();
  });

  it('cannot know the text for an absent before under replace_all', () => {
    expect(textAfterEdit('a\n', replace('z', 'x', true))).toBeUndefined();
  });

  it('inserts the after literally, with no replacement patterns', () => {
    expect(textAfterEdit('a\n', replace('a', "$&$'$`$$"))).toBe("$&$'$`$$\n");
    expect(textAfterEdit('a a\n', replace('a', '$&', true))).toBe('$& $&\n');
  });

  it('rebuilds a mid-line edit to text that does not keep every line', () => {
    const current = 'const a = 1;\n';
    const after = textAfterEdit(current, replace('a = 1;', 'x\na = 1;'));
    expect(after).toBe('const x\na = 1;\n');
    expect(isEveryLineKept(current, after ?? '')).toBe(false);
  });
});
