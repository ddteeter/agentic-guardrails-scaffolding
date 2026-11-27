/**
 * ast-grep adapter (GR-07): `ast-grep scan --json=stream` into violations.
 *
 * One JSON object per line. `file` is relative to the working directory,
 * which is the stack root; `range.start.line` is 0-based. Only `error`
 * blocks; `warning`, `info` and `hint` advise (a stale `ast-grep-ignore` is
 * reported as `unused-suppression` at `hint`). The stream's order varies
 * from run to run (recorded), so findings are sorted.
 */

import path from 'node:path';

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { Violation } from '../violation.js';

interface AstGrepFinding {
  ruleId: string;
  severity: string;
  message: string;
  file: string;
  line: number;
}

function findingOf(value: unknown): AstGrepFinding | undefined {
  if (
    !isRecord(value) ||
    typeof value.ruleId !== 'string' ||
    typeof value.severity !== 'string' ||
    typeof value.message !== 'string' ||
    typeof value.file !== 'string' ||
    !isRecord(value.range) ||
    !isRecord(value.range.start) ||
    typeof value.range.start.line !== 'number'
  ) {
    return undefined;
  }
  return {
    ruleId: value.ruleId,
    severity: value.severity,
    message: value.message,
    file: value.file,
    line: value.range.start.line + 1,
  };
}

function byPlace(left: Violation, right: Violation): number {
  return (
    left.file.localeCompare(right.file) ||
    (left.line ?? 0) - (right.line ?? 0) ||
    left.ruleId.localeCompare(right.ruleId)
  );
}

export function parseAstGrepStream(
  stdout: string,
  stackRoot: string,
): Violation[] {
  const violations: Violation[] = [];
  for (const line of stdout.split('\n')) {
    const finding = findingOf(parseJsonText(line).parsed);
    if (finding !== undefined) {
      violations.push({
        ruleId: `ast-grep/${finding.ruleId}`,
        file: path.posix.join(stackRoot, finding.file),
        line: finding.line,
        message: finding.message,
        severity: finding.severity === 'error' ? 'error' : 'warn',
        fixable: false,
        tool: 'ast-grep',
      });
    }
  }
  return violations.toSorted(byPlace);
}
