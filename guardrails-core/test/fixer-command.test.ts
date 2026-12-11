import { describe, expect, it } from 'vitest';

import { fixerCheckLine } from '../src/fixer-check-line.js';
import { isFixerReadLine, parseFixerCommand } from '../src/fixer-command.js';

const LAUNCHER = 'npx --no-install guardrails-core';

describe('parseFixerCommand', () => {
  it.each([
    [
      'a quoted regex and a bare path',
      `${LAUNCHER} search 'a|b$' src`,
      { command: 'search', arguments: ['a|b$', 'src'] },
    ],
    [
      'a quoted glob',
      `${LAUNCHER} list '**/*.ts'`,
      { command: 'list', arguments: ['**/*.ts'] },
    ],
    [
      'a file and a range',
      `${LAUNCHER} read src/a.ts 10 40`,
      { command: 'read', arguments: ['src/a.ts', '10', '40'] },
    ],
    ['no arguments', `${LAUNCHER} list`, { command: 'list', arguments: [] }],
    [
      'the fixer-check line',
      `${LAUNCHER} fixer-check .guardrails/state/sid.last.json`,
      {
        command: 'fixer-check',
        arguments: ['.guardrails/state/sid.last.json'],
      },
    ],
    [
      'a quoted string holding spaces and shell syntax',
      `${LAUNCHER} search 'git commit --no-verify; rm -rf $HOME'`,
      {
        command: 'search',
        arguments: ['git commit --no-verify; rm -rf $HOME'],
      },
    ],
    [
      'an empty quoted string',
      `${LAUNCHER} search ''`,
      { command: 'search', arguments: [''] },
    ],
    [
      'every bare character',
      `${LAUNCHER} read a-Z_0.9/b:c=d`,
      { command: 'read', arguments: ['a-Z_0.9/b:c=d'] },
    ],
    [
      'a double quote inside single quotes, literal in sh and PowerShell',
      `${LAUNCHER} search 'say "hi"'`,
      { command: 'search', arguments: ['say "hi"'] },
    ],
  ])('accepts %s', (_label, line, expected) => {
    expect(parseFixerCommand(line)).toEqual(expected);
  });

  // Each row names the shell whose reading of the line the denial guards
  // against: the hook allows a line only when every host shell reads the same
  // words out of it as the lexer does.
  it.each([
    ['sh: ; runs a second command', `${LAUNCHER} search x; ls`],
    ['sh: ; with no space', `${LAUNCHER} search x;ls`],
    ['sh: && runs a second command', `${LAUNCHER} search x && ls`],
    ['sh: | pipes into a second command', `${LAUNCHER} search x | sh`],
    ['sh: > writes a file', `${LAUNCHER} search x > out`],
    ['sh: < reads a file', `${LAUNCHER} search x < in`],
    ['sh: $( ) substitutes a command', `${LAUNCHER} search $(ls)`],
    ['sh: $ expands a variable', `${LAUNCHER} read $HOME`],
    ['sh: backticks substitute a command', `${LAUNCHER} search \`ls\``],
    ['sh: & backgrounds and continues', `${LAUNCHER} search x & ls`],
    ['sh: ( ) opens a subshell', `(${LAUNCHER} search x)`],
    [
      'sh and PowerShell: a newline inside quotes ends the line elsewhere',
      `${LAUNCHER} search 'a\nb'`,
    ],
    ['sh: a newline outside quotes runs a second line', `${LAUNCHER} list\nls`],
    [
      'sh: a double-quoted argument expands $ and backticks',
      `${LAUNCHER} search "x"`,
    ],
    [
      'sh: a quote with text attached joins into one word',
      `${LAUNCHER} search 'a'b`,
    ],
    ['sh: text with a quote attached', `${LAUNCHER} search a'b'`],
    ['sh: a bare * is a glob', `${LAUNCHER} list *.ts`],
    ['sh: a bare ? is a glob', `${LAUNCHER} read a?.ts`],
    ['sh: a bare [ ] is a glob', `${LAUNCHER} read a[b].ts`],
    ['bash: { } is brace expansion', `${LAUNCHER} read {a,b}.ts`],
    ['sh: ~ expands to a home directory', `${LAUNCHER} read ~/x`],
    ['PowerShell: a bare , builds an array', `${LAUNCHER} read a,b`],
    ['PowerShell: a bare @ splats', `${LAUNCHER} read @x`],
    ['PowerShell: --% stops parsing', `${LAUNCHER} search --% x`],
    ['sh: # starts a comment', `${LAUNCHER} search x #y`],
    ['bash: ! expands history', `${LAUNCHER} search !x`],
    [
      'sh: a backslash escapes outside quotes',
      String.raw`${LAUNCHER} read a\ b`,
    ],
    ['sh: a tab is a separator the lexer does not read', `${LAUNCHER}\tlist`],
    ['sh: a trailing space', `${LAUNCHER} list `],
    ['sh: a leading space', ` ${LAUNCHER} list`],
    ['sh: two spaces', `${LAUNCHER}  list`],
    ['sh: an unbalanced quote', `${LAUNCHER} search 'it's'`],
    ['sh: a lone quote', `${LAUNCHER} search '`],
    [
      'PowerShell: a curly quote closes a single-quoted string',
      `${LAUNCHER} search 'a’; ls; ‘b'`,
    ],
    ['PowerShell: a low-9 quote closes one too', `${LAUNCHER} search 'a‚'`],
    ['PowerShell: a reversed quote closes one too', `${LAUNCHER} search 'a‛'`],
    [
      'PowerShell: a left curly quote closes one too',
      `${LAUNCHER} search 'a‘'`,
    ],
    [
      'npx: the plain launcher can stop at an install prompt',
      'npx guardrails-core search x',
    ],
    ['npx: --yes installs', 'npx --yes guardrails-core search x'],
    [
      'npx: another package named like it',
      'npx --no-install guardrails-corex search x',
    ],
    ['an unknown command', `${LAUNCHER} verify`],
    ['an unknown command with arguments', `${LAUNCHER} gate --mode=push`],
    ['a quoted command', `${LAUNCHER} 'search' x`],
    ['a quoted launcher', `'npx' --no-install guardrails-core search x`],
    ['the launcher alone', LAUNCHER],
    ['an empty line', ''],
    ['another program', 'ls src'],
    ['a prefix assignment', `FOO=1 ${LAUNCHER} list`],
    ['a non-ASCII letter', `${LAUNCHER} read é.ts`],
  ])('denies %s', (_label, line) => {
    expect(parseFixerCommand(line)).toBeUndefined();
  });
});

describe('the line a pointer prints', () => {
  it('lexes as its fixer-check command', () => {
    const manifest = '.guardrails/state/sid.last.json';
    expect(parseFixerCommand(fixerCheckLine(manifest) ?? '')).toEqual({
      command: 'fixer-check',
      arguments: [manifest],
    });
  });
});

describe('isFixerReadLine', () => {
  it.each([
    [`${LAUNCHER} search x`, true],
    [`${LAUNCHER} list`, true],
    [`${LAUNCHER} read a.ts`, true],
    [`${LAUNCHER} fixer-check .guardrails/state/sid.last.json`, false],
    [`${LAUNCHER} search x; ls`, false],
    ['ls', false],
  ])('reads %j as %s', (line, expected) => {
    expect(isFixerReadLine(line)).toBe(expected);
  });
});
