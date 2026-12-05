/**
 * The durable record of what the scope-check hook refused a fixer, and the
 * report over it (#287).
 *
 * Until this existed, a refusal was visible only by reading the transcript it
 * happened in. The rows answer the question the structural-fixer work needs
 * answered from data rather than anecdote: which findings push a fixer out of
 * its scope, and how. Each row carries the rule ids of the session's open
 * manifests at the moment of the refusal, so the report can name them.
 *
 * Shaped like `decision-log.ts`: this module is the pure half (the row, its
 * validator, the summary and the formatter); appending and reading live in
 * `./state-store.js` with the rest of the persistence.
 */

import { isRecord } from './is-record.js';
import { countOccurrences, sortedTotals } from './tally.js';

/**
Which of the hook's locks refused the call.
*/
export type RefusalKind = 'capability' | 'read' | 'scope' | 'suppression';

// `ReadonlySet<unknown>` for the reason `decision-log.ts` gives for OUTCOMES:
// `Set.has` already rejects every non-member, so no separate typeof check.
const KINDS: ReadonlySet<unknown> = new Set<RefusalKind>([
  'capability',
  'read',
  'scope',
  'suppression',
]);

/**
One refusal, as one line of `.guardrails/state/refusals.jsonl`.
*/
export interface RefusalRecord {
  /**
  ISO-8601 instant of the refusal.
  */
  at: string;
  /**
  The session the refused call belonged to.
  */
  session: string;
  kind: RefusalKind;
  /**
  The path as the call named it. Absent for a capability refusal.
  */
  path?: string;
  /**
  The agent type the host reported. Absent when it reported none.
  */
  agentType?: string;
  /**
  The rule ids in the session's open manifests, sorted.
  */
  rules: string[];
}

/**
 * Build a row, leaving out a path or an agent type that is not known, so the
 * row on disk never carries an explicit `undefined` key.
 */
export function refusalRecord(fields: {
  at: string;
  session: string;
  kind: RefusalKind;
  path: string | undefined;
  agentType: string | undefined;
  rules: readonly string[];
}): RefusalRecord {
  return {
    at: fields.at,
    session: fields.session,
    kind: fields.kind,
    ...(fields.path !== undefined && { path: fields.path }),
    ...(fields.agentType !== undefined && { agentType: fields.agentType }),
    rules: [...fields.rules],
  };
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

/**
 * Runtime validator for one logged row. The log is append-only and read back
 * by another process, so a malformed line is dropped rather than counted.
 */
export function isRefusalRecord(value: unknown): value is RefusalRecord {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.at === 'string' &&
    typeof value.session === 'string' &&
    KINDS.has(value.kind) &&
    isOptionalString(value.path) &&
    isOptionalString(value.agentType) &&
    Array.isArray(value.rules) &&
    value.rules.every((ruleId) => typeof ruleId === 'string')
  );
}

export interface RefusalSummary {
  total: number;
  sessions: number;
  /**
  The span the log covers, or `undefined` when it is empty.
  */
  first: string | undefined;
  last: string | undefined;
  /**
  Kind → refusals, most frequent first.
  */
  kinds: [string, number][];
  /**
  Rule id → refusals that carried it, most frequent first.
  */
  rules: [string, number][];
}

function tally(values: readonly string[]): [string, number][] {
  return sortedTotals(countOccurrences(values));
}

/**
Aggregate the log into the numbers the report prints.
*/
export function summarizeRefusals(
  records: readonly RefusalRecord[],
): RefusalSummary {
  // ISO-8601 instants sort lexicographically, as in `summarizeDecisions`.
  const instants = records
    .map((entry) => entry.at)
    .toSorted((left, right) => left.localeCompare(right));
  return {
    total: records.length,
    sessions: new Set(records.map((entry) => entry.session)).size,
    first: instants.at(0),
    last: instants.at(-1),
    kinds: tally(records.map((entry) => entry.kind)),
    rules: tally(records.flatMap((entry) => entry.rules)),
  };
}

/**
How many rule ids the report names before it stops.
*/
const MAX_REPORTED_RULES = 10;

function countLines(counts: readonly [string, number][]): string[] {
  return counts.map(([name, count]) => `  ${name}  ${String(count)}`);
}

/**
 * Render the summary for `guardrails report`, which prints it after the
 * decision report. An empty log renders as nothing, so a repo whose fixers
 * were never refused sees no extra section.
 */
export function formatRefusalReport(summary: RefusalSummary): string {
  if (summary.total === 0) {
    return '';
  }
  return [
    '',
    `guardrails refusal log — ${String(summary.total)} refusal(s) across ` +
      `${String(summary.sessions)} session(s), ${String(summary.first)} .. ` +
      String(summary.last),
    '',
    'by kind',
    ...countLines(summary.kinds),
    '',
    'by rule (the rule ids in the open manifests when the fixer was refused)',
    ...countLines(summary.rules.slice(0, MAX_REPORTED_RULES)),
    '',
  ].join('\n');
}
