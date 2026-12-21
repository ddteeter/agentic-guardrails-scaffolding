/**
What a `swift-mutate --all` run leaves for a workflow
(`guardrails-swift-mutation.yml`) to upload (#395):
this run's own ledger rows, and a table of them for a person. The ledger
keeps every run's rows, so what it held before is counted first and the
rest is this run's.

They are kept in `.run`, beside the packages' own directories, which are
named after where each package is.
*/

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { isRecord } from './is-record.js';
import type { LedgerRow } from './swift-mutate/run.js';
import { LEDGER, MUTATION_DIRECTORY } from './swift-pack/mutation-request.js';

/**
The table's counts: each heading, and the ledger row's field under it.
*/
const COUNTS = [
  ['Files', 'files'],
  ['Mutants', 'mutants'],
  ['Killed', 'killed'],
  ['Timed out', 'timeout'],
  ['Survived', 'survived'],
  ['Did not compile', 'compileError'],
  ['Never built', 'buildTimeout'],
  ['Ignored', 'ignored'],
] as const;

type Row = Pick<
  LedgerRow,
  'packageRoot' | 'totalMs' | (typeof COUNTS)[number][1]
>;

function isRow(value: unknown): value is Row {
  return (
    isRecord(value) &&
    typeof value.packageRoot === 'string' &&
    typeof value.totalMs === 'number' &&
    COUNTS.every(([, field]) => typeof value[field] === 'number')
  );
}

/**
The row on a ledger line; none for a line cut short by a runner that was
killed as it wrote, which must not cost the run its verdict.
*/
function rowsOn(line: string): Row[] {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRow(parsed) ? [parsed] : [];
  } catch {
    return [];
  }
}

const HEADING = '## Swift mutation, whole scope';

function tableLine(cells: readonly (string | number)[]): string {
  return `| ${cells.join(' | ')} |`;
}

/**
The rows as a Markdown table, under a heading.
*/
export function summaryOf(rows: readonly Row[]): string {
  if (rows.length === 0) {
    return `${HEADING}\n\nNo package was mutated. The log says why.\n`;
  }
  return [
    HEADING,
    '',
    tableLine(['Package', ...COUNTS.map(([heading]) => heading), 'Minutes']),
    tableLine(['---', ...COUNTS.map(() => '---'), '---']),
    ...rows.map((row) =>
      tableLine([
        row.packageRoot,
        ...COUNTS.map(([, field]) => row[field]),
        (row.totalMs / 60_000).toFixed(1),
      ]),
    ),
    '',
  ].join('\n');
}

/**
Empty the last run's record, and answer what writes this one's when the run
is over. `stepSummary` is the file a GitHub job's summary page is read from.
*/
export function recordWholeRun(
  repoRoot: string,
  stepSummary: string | undefined,
): () => void {
  const home = path.join(repoRoot, MUTATION_DIRECTORY);
  const directory = path.join(home, '.run');
  const ledger = path.join(repoRoot, LEDGER);
  const ledgerText = (): string =>
    existsSync(ledger) ? readFileSync(ledger, 'utf8') : '';
  const before = ledgerText().length;
  rmSync(directory, { recursive: true, force: true });
  return () => {
    const added = ledgerText().slice(before);
    const summary = summaryOf(
      added.split('\n').flatMap((line) => rowsOn(line)),
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(home, '.gitignore'), '*\n');
    writeFileSync(path.join(directory, 'rows.jsonl'), added);
    writeFileSync(path.join(directory, 'summary.md'), summary);
    if (stepSummary !== undefined) {
      appendFileSync(stepSummary, summary);
    }
  };
}
