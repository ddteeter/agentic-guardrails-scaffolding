/**
 * Periphery adapter (GR-08): `periphery scan --format json` into
 * violations. The report is a JSON list, one entry per declaration, each
 * with a `kind`, a `name`, its `hints` (`unused`, `assignOnlyProperty`,
 * `redundantProtocol`, …) and a `location` of `<absolute path>:<line>:<col>`.
 *
 * Periphery exits 0 whether or not it found anything, so the report itself
 * is the only sign that it ran: output that is not a JSON list is not a
 * report, and the runner fails the gate on it.
 */

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';

const WHOLE_NUMBER = /^\d+$/;

/**
`<path>:<line>:<column>`, read from the right: a path may hold a colon.
*/
function placeOf(
  location: unknown,
  roots: readonly string[],
): { file: string; line: number } | undefined {
  const parts = (typeof location === 'string' ? location : '').split(':');
  const column = parts.pop() ?? '';
  const line = parts.pop() ?? '';
  const file = repoPathOf(parts.join(':'), roots);
  return file !== undefined &&
    WHOLE_NUMBER.test(line) &&
    WHOLE_NUMBER.test(column)
    ? { file, line: Number(line) }
    : undefined;
}

function messageOf(name: string, kind: string, hint: string): string {
  const what = `${name} (${kind})`;
  return hint === 'unused'
    ? `${what} is unused: nothing Periphery indexed in this package refers ` +
        `to it. Remove it, or use it; if it is reached in a way the index ` +
        `cannot see, say how rather than keep it by an ignore comment.`
    : `${what} is reported by Periphery as ${hint}. Remove what is ` +
        `redundant; do not keep it by an ignore comment.`;
}

function violationsOf(entry: unknown, roots: readonly string[]): Violation[] {
  if (
    !isRecord(entry) ||
    typeof entry.kind !== 'string' ||
    typeof entry.name !== 'string' ||
    !Array.isArray(entry.hints)
  ) {
    return [];
  }
  const place = placeOf(entry.location, roots);
  if (place === undefined) {
    return [];
  }
  const { kind, name } = entry;
  return entry.hints
    .filter((hint) => typeof hint === 'string')
    .map((hint) => ({
      ruleId: `periphery/${hint}`,
      ...place,
      message: messageOf(name, kind, hint),
      severity: 'error' as const,
      fixable: false,
      tool: 'periphery',
    }));
}

function byPlace(left: Violation, right: Violation): number {
  return (
    left.file.localeCompare(right.file) || (left.line ?? 0) - (right.line ?? 0)
  );
}

/**
 * What a scan printed: whether it is a report at all, and the findings in
 * it, by file and line.
 */
export function parsePeripheryJson(
  stdout: string,
  roots: readonly string[],
): { isReport: boolean; violations: Violation[] } {
  const { parsed } = parseJsonText(stdout);
  if (!Array.isArray(parsed)) {
    return { isReport: false, violations: [] };
  }
  return {
    isReport: true,
    violations: parsed
      .flatMap((entry: unknown) => violationsOf(entry, roots))
      .toSorted(byPlace),
  };
}
