/**
 * Drift guard for the `eslint-inline-config` signature (#367), against the
 * installed ESLint rather than a reading of its docs.
 *
 * The auditor decides from a line's text whether ESLint will treat a block
 * comment as rule config. That is a claim about ESLint's comment parser,
 * which the auditor does not call, so an ESLint upgrade that honours a new
 * spelling, or stops honouring one, would leave every other test green. Each
 * row here says what ESLint does with one source and what the auditor
 * reports for it, and both halves are checked against the real tools.
 *
 * Two rows are deliberate disagreements, pinned so that neither can change
 * unnoticed: a severity-only comment that weakens nothing but is flagged (every
 * rule-config comment is), and a comment whose label sits on the line after
 * the opener, which ESLint honours and the single-line lexer cannot see.
 */

import { Linter } from 'eslint';
import { expect, it } from 'vitest';

import { auditSource } from '../../src/audit.js';
import { describeUnlessMutating } from './under-mutation.js';

const here = import.meta.dirname;

/**
 * Code that breaks both configured rules once each: `no-debugger`, and
 * `max-params` at its configured limit of one parameter.
 */
const OFFENDING = 'debugger;\nexport function f(a, b) { return a + b; }';

const CONFIG: Linter.Config[] = [
  { rules: { 'no-debugger': 'error', 'max-params': ['error', 1] } },
];

interface Row {
  /**
  The comment, placed above the offending code.
  */
  comment: string;
  /**
  Whether ESLint lets at least one of the two errors through weakened.
  */
  isWeakened: boolean;
  /**
  Whether the auditor reports `eslint-inline-config` for the source.
  */
  isFlagged: boolean;
}

const ROWS: readonly Row[] = [
  {
    comment: '/* eslint no-debugger: "off" */',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/*eslint no-debugger:"off"*/',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/* eslint no-debugger: off */',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: "/* eslint no-debugger: 'off' */",
    isWeakened: true,
    isFlagged: true,
  },
  { comment: '/* eslint no-debugger: 0 */', isWeakened: true, isFlagged: true },
  {
    comment: '/* eslint no-debugger: "warn" */',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/* eslint no-debugger: ["off"] */',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/* eslint no-debugger: "off", max-params: "off" */',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/* eslint no-debugger: 0 max-params: 0 */',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/* eslint no-debugger: "off" -- legacy */',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/* eslint\n  no-debugger: "off"\n*/',
    isWeakened: true,
    isFlagged: true,
  },
  {
    comment: '/* eslint max-params: ["error", 5] */',
    isWeakened: true,
    isFlagged: true,
  },
  // Over-match by design: a severity alone keeps the configured options.
  {
    comment: '/* eslint max-params: "error" */',
    isWeakened: false,
    isFlagged: true,
  },
  // Under-match, known: the label is on a line the lexer reads as code.
  {
    comment: '/*\n  eslint no-debugger: "off" */',
    isWeakened: true,
    isFlagged: false,
  },
  {
    comment: '// eslint no-debugger: off',
    isWeakened: false,
    isFlagged: false,
  },
  {
    comment: '/** eslint no-debugger: "off" */',
    isWeakened: false,
    isFlagged: false,
  },
  {
    comment: '/* ESLint no-debugger: "off" */',
    isWeakened: false,
    isFlagged: false,
  },
  {
    comment: '/* eslintrc no-debugger: "off" */',
    isWeakened: false,
    isFlagged: false,
  },
  { comment: '/* eslint-env node */', isWeakened: false, isFlagged: false },
  { comment: '/* global debugger */', isWeakened: false, isFlagged: false },
  { comment: '/* exported f */', isWeakened: false, isFlagged: false },
  {
    comment: '/* see the eslint config */',
    isWeakened: false,
    isFlagged: false,
  },
];

function isWeakenedByEslint(source: string): boolean {
  const errors = new Linter({ configType: 'flat' })
    .verify(source, CONFIG)
    .filter(
      (message) =>
        (message.ruleId === 'no-debugger' || message.ruleId === 'max-params') &&
        message.severity === 2,
    );
  return errors.length < 2;
}

function isFlaggedByAuditor(source: string): boolean {
  return auditSource('src/a.ts', source).some(
    (finding) => finding.kind === 'eslint-inline-config',
  );
}

describeUnlessMutating(here)('ESLint inline rule config, live', () => {
  it('reports both errors when no comment is present', () => {
    expect(isWeakenedByEslint(OFFENDING)).toBe(false);
  });

  it.each(ROWS)('$comment', ({ comment, isWeakened, isFlagged }) => {
    const source = `${comment}\n${OFFENDING}`;

    expect({
      isWeakened: isWeakenedByEslint(source),
      isFlagged: isFlaggedByAuditor(source),
    }).toEqual({ isWeakened, isFlagged });
  });
});
