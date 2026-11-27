/**
 * SwiftFormat adapter (GR-07): `swiftformat <files> --lint --reporter json`
 * into violations. Every finding blocks (a format check has no warnings)
 * and every one is `fixable`: the PostToolUse autofix runs `swiftformat` on
 * the file, which rewrites exactly what `--lint` reports. SwiftFormat
 * reports no column.
 */

import type { Violation } from '../violation.js';
import { isLintFinding, parseLintReport } from './lint-report.js';

export function parseSwiftformatJson(
  stdout: string,
  roots: readonly string[],
): Violation[] {
  return parseLintReport(stdout, roots, {
    tool: 'swiftformat',
    fixable: true,
    isFinding: isLintFinding,
    severityOf: () => 'error',
  });
}
