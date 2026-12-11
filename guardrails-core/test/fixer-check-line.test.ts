import { describe, expect, it } from 'vitest';

import {
  FIXER_CHECK_COMMAND,
  fixerCheckLine,
  fixerCheckNote,
} from '../src/fixer-check-line.js';

const MANIFEST = '.guardrails/state/abc-commit.last.json';
const LINE =
  'npx --no-install guardrails-core fixer-check .guardrails/state/abc-commit.last.json';

describe('fixerCheckLine', () => {
  it('is the one command line for a manifest path', () => {
    expect(fixerCheckLine(MANIFEST)).toBe(LINE);
  });

  it('runs the subcommand the CLI registers', () => {
    expect(FIXER_CHECK_COMMAND).toBe('fixer-check');
    expect(fixerCheckLine(MANIFEST)?.split(' ', 4)[3]).toBe(
      FIXER_CHECK_COMMAND,
    );
  });

  it('keeps every character the safe set allows', () => {
    expect(
      fixerCheckLine(String.raw`.guardrails\state\A-z_0.9-commit.last.json`),
    ).toBe(
      String.raw`npx --no-install guardrails-core fixer-check .guardrails\state\A-z_0.9-commit.last.json`,
    );
  });

  it.each([
    ['a space', '.guardrails/state/a b.last.json'],
    ['a double quote', '.guardrails/state/a".last.json'],
    ['a single quote', ".guardrails/state/a'.last.json"],
    ['a dollar sign', '.guardrails/state/$HOME.last.json'],
    ['a semicolon', '.guardrails/state/a;ls.last.json'],
    ['an ampersand', '.guardrails/state/a&ls.last.json'],
    ['a backtick', '.guardrails/state/a`ls`.last.json'],
    ['a newline', '.guardrails/state/a\nls.last.json'],
    ['a newline at the end', '.guardrails/state/a.last.json\n'],
    ['a leading newline', '\n.guardrails/state/a.last.json'],
    ['a tab', '.guardrails/state/a\t.last.json'],
    ['a non-ASCII letter', '.guardrails/state/é.last.json'],
  ])('has no line for a path holding %s', (_label, manifest) => {
    expect(fixerCheckLine(manifest)).toBeUndefined();
  });

  it.each([
    ['the pre-fix marker', '.guardrails/state/abc.pre-fix.json'],
    ['a plain JSON file', '.guardrails/state/abc.json'],
    ['the suffix in the middle', '.guardrails/state/abc.last.json.bak'],
    ['an empty path', ''],
    ['an empty id', '.last.json'],
    ['a lookalike suffix', '.guardrails/state/abc-last.json'],
    ['a lookalike extension', '.guardrails/state/abc.last-json'],
  ])('has no line for %s', (_label, manifest) => {
    expect(fixerCheckLine(manifest)).toBeUndefined();
  });
});

describe('fixerCheckNote', () => {
  it('carries the line exactly once', () => {
    const note = fixerCheckNote(MANIFEST);
    expect(note.split(LINE)).toHaveLength(2);
    expect(note).toBe(
      ' To check its own edit the fixer may run exactly this and nothing ' +
        `else; pass it on with the path: \`${LINE}\``,
    );
  });

  it('is empty when the path has no line', () => {
    expect(fixerCheckNote('.guardrails/state/a b.last.json')).toBe('');
  });
});
