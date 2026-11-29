/**
 * The held counts of a Swift stack's import rules (the Swift pack design,
 * Owner decisions 10 and 21). The diff auditor flags every added line of the rules file,
 * but a deleted rule, layer member or module adds none. So the stack
 * declares how many rules and how many names the file holds, in
 * `guardrails.config.json`, and a file that no longer matches fails every
 * rung: the deletion then needs an edit to the count, which is made where
 * a sanction is granted and is the developer's to approve.
 *
 * Two files read, nothing spawned, so it runs wherever the sanction counts
 * do. Counted from the raw JSON, not through the rules' own parser: a rule
 * that parser rejects is still a rule someone wrote.
 */

import path from 'node:path';

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { ImportCounts, StackConfig } from '../packs/pack.js';
import type { Violation } from '../violation.js';

/**
The import rules file a stack has at its root unless it names another.
*/
const IMPORT_RULES_FILE = 'guardrails-imports.json';

/**
The stack's import rules file, repo-relative.
*/
export function importRulesOf(stack: StackConfig): string {
  return stack.importRules ?? path.posix.join(stack.root, IMPORT_RULES_FILE);
}

function lengthOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function sum(numbers: readonly number[]): number {
  let total = 0;
  for (const number of numbers) {
    total += number;
  }
  return total;
}

/**
 * The names a rule holds: one for each of its keys (`name`, `rule`, `from`,
 * `to`), and for a key that holds a list (`modules`), one for each entry.
 * So a key deleted as a line of its own changes the count, as a deleted
 * module does. An entry that is not an object holds none.
 */
function namesIn(rule: unknown): number {
  return isRecord(rule)
    ? sum(
        Object.values(rule).map((value) =>
          Array.isArray(value) ? value.length : 1,
        ),
      )
    : 0;
}

/**
 * What a rules file holds: `rules`, the entries of `forbidden`; and
 * `names`, every layer's members and every name of every rule, added up.
 * Text that is not a JSON object holds none of either.
 */
export function countImportRules(text: string): Required<ImportCounts> {
  const { parsed } = parseJsonText(text);
  const file = isRecord(parsed) ? parsed : {};
  const layers = Object.values(isRecord(file.layers) ? file.layers : {});
  const forbidden = Array.isArray(file.forbidden) ? file.forbidden : [];
  return {
    rules: forbidden.length,
    names:
      sum(layers.map((members) => lengthOf(members))) +
      sum(forbidden.map((rule: unknown) => namesIn(rule))),
  };
}

/**
One count of one stack that the rules file no longer matches.
*/
export interface ImportCountDrift {
  /**
  The stack, by its root.
  */
  root: string;
  /**
  The rules file, repo-relative.
  */
  file: string;
  what: keyof ImportCounts;
  /**
  `undefined` when the stack declares no such count.
  */
  declared: number | undefined;
  found: number;
}

const COUNTED = ['rules', 'names'] as const;

/**
 * Each declared count of each Swift stack that differs from its rules
 * file. A count the stack does not declare is held to zero, so a file with
 * rules and no count is a drift too; a file that cannot be read holds
 * nothing, which is what deleting it amounts to.
 */
export function importCountDrift(
  stacks: readonly StackConfig[],
  readSource: (file: string) => string | undefined,
): ImportCountDrift[] {
  return stacks
    .filter((stack) => stack.pack === 'swift')
    .flatMap((stack) => {
      const file = importRulesOf(stack);
      const found = countImportRules(readSource(file) ?? '');
      return COUNTED.map((what) => ({
        root: stack.root,
        file,
        what,
        declared: stack.importCounts?.[what],
        found: found[what],
      })).filter((count) => (count.declared ?? 0) !== count.found);
    });
}

const WHAT = {
  rules: { counted: 'import rule(s)', one: 'A rule', detail: '' },
  names: {
    counted: 'import name(s)',
    one: 'A layer member, or a key or a module of a rule,',
    detail: ' (layer members, and each rule’s keys and modules)',
  },
};

function messageOf(drift: ImportCountDrift): string {
  const { counted, one, detail } = WHAT[drift.what];
  const key = `importCounts.${drift.what}`;
  const where = `The Swift stack at "${drift.root}" declares`;
  if (drift.declared === undefined) {
    return (
      `${where} no count of ${counted} (${key}) and ${drift.file} has ` +
      `${String(drift.found)}${detail}. A count nobody wrote protects ` +
      `nothing: a name deleted from the file would loosen a boundary with ` +
      `no line added for the diff auditor to see. Ask the developer before ` +
      `adding it, as for a sanction.`
    );
  }
  return (
    `${where} ${String(drift.declared)} ${counted} (${key}) and ` +
    `${drift.file} has ${String(drift.found)}. ${one} was removed or added ` +
    `without the count being changed with it. Removing one loosens a ` +
    `boundary, and the count is where that is approved: ask the developer ` +
    `before changing it, as for a sanction.`
  );
}

/**
 * The drifts as violations, each against the config file: that is where
 * the count is, the fixer scope-lock denies it, and re-counting a boundary
 * is the developer's decision.
 */
export function toImportCountViolations(
  drifts: readonly ImportCountDrift[],
  configPath: string,
): Violation[] {
  return drifts.map((drift) => ({
    ruleId: 'guardrails/import-count-drift',
    file: configPath,
    message: messageOf(drift),
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  }));
}
