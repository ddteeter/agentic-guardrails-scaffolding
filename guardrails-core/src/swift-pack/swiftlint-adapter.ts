/**
 * SwiftLint adapter (GR-07): `swiftlint lint --reporter json` into
 * violations. SwiftLint's own severity is kept: `Error` blocks, `Warning`
 * advises (with `strict: true`, which the stack's config sets, every
 * finding is an `Error`). Not `fixable`: `--fix` corrects only some rules,
 * and the report does not say which.
 */

import type { Violation } from '../violation.js';
import {
  type LintFinding,
  isLintFinding,
  parseLintReport,
} from './lint-report.js';

interface SwiftlintFinding extends LintFinding {
  severity: string;
}

function isFinding(value: unknown): value is SwiftlintFinding {
  return isLintFinding(value) && typeof value.severity === 'string';
}

export function parseSwiftlintJson(
  stdout: string,
  roots: readonly string[],
): Violation[] {
  return parseLintReport(stdout, roots, {
    tool: 'swiftlint',
    fixable: false,
    isFinding,
    severityOf: (finding) => (finding.severity === 'Error' ? 'error' : 'warn'),
  });
}
