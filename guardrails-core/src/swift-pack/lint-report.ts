/**
 * The report SwiftLint and SwiftFormat share: a JSON array of
 * `{ file, line, reason, rule_id }` objects with absolute paths (SwiftLint
 * adds a severity). One walk for both: parse, keep what has the shape, make
 * each path repository-relative and drop what is outside the repository.
 */

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';

export interface LintFinding {
  file: string;
  line: number;
  reason: string;
  rule_id: string;
  severity?: unknown;
}

/**
What differs between the two tools that share this report.
*/
export interface LintReportSpec<Finding extends LintFinding> {
  tool: string;
  fixable: boolean;
  isFinding: (value: unknown) => value is Finding;
  severityOf: (finding: Finding) => Violation['severity'];
}

export function isLintFinding(value: unknown): value is LintFinding {
  return (
    isRecord(value) &&
    typeof value.file === 'string' &&
    typeof value.line === 'number' &&
    typeof value.reason === 'string' &&
    typeof value.rule_id === 'string'
  );
}

export function parseLintReport<Finding extends LintFinding>(
  stdout: string,
  roots: readonly string[],
  spec: LintReportSpec<Finding>,
): Violation[] {
  const { parsed } = parseJsonText(stdout);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const findings = parsed.filter((value): value is Finding =>
    spec.isFinding(value),
  );
  return findings.flatMap((finding) => {
    const file = repoPathOf(finding.file, roots);
    if (file === undefined) {
      return [];
    }
    return [
      {
        ruleId: `${spec.tool}/${finding.rule_id}`,
        file,
        line: finding.line,
        message: finding.reason,
        severity: spec.severityOf(finding),
        fixable: spec.fixable,
        tool: spec.tool,
      },
    ];
  });
}
