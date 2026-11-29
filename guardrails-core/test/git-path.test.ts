import { describe, expect, it } from 'vitest';

import { unquoteGitPath } from '../src/git-path.js';

describe('unquoteGitPath', () => {
  it('leaves a name git did not quote as it is', () => {
    expect(unquoteGitPath('src/a.ts')).toBe('src/a.ts');
    expect(unquoteGitPath('')).toBe('');
  });

  it('reads the bytes git wrote in octal as UTF-8', () => {
    // What `git diff --name-only` prints for Sources/Core/Café.swift under
    // the default `core.quotePath`.
    expect(unquoteGitPath(String.raw`"Sources/Core/Caf\303\251.swift"`)).toBe(
      'Sources/Core/Café.swift',
    );
    expect(unquoteGitPath(String.raw`"\346\227\245\346\234\254.swift"`)).toBe(
      '日本.swift',
    );
  });

  it('reads a quote and a backslash in a name', () => {
    expect(unquoteGitPath(String.raw`"a\"b\\c.ts"`)).toBe(String.raw`a"b\c.ts`);
  });

  it('reads each control character git names by letter', () => {
    expect(unquoteGitPath(String.raw`"\a\b\f\n\r\t\v"`)).toBe(
      '\u{7}\b\f\n\r\t\v',
    );
  });

  it('keeps a character that follows a backslash and is no escape', () => {
    expect(unquoteGitPath(String.raw`"a\qb"`)).toBe('aqb');
  });

  it('keeps what is written plainly between the escapes', () => {
    // Under `core.quotePath=false` git writes the accent itself and still
    // quotes the name for the tab.
    expect(unquoteGitPath(String.raw`"Café\tau lait.swift"`)).toBe(
      'Café\tau lait.swift',
    );
  });

  it('reads only a name quoted at both ends', () => {
    expect(unquoteGitPath('"half')).toBe('"half');
    expect(unquoteGitPath('half"')).toBe('half"');
    expect(unquoteGitPath('"')).toBe('"');
  });

  it('reads two quotes with nothing between them as an empty name', () => {
    expect(unquoteGitPath('""')).toBe('');
  });
});
