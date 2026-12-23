/**
What `swift-mutate --all` leaves for a workflow to upload (#395).
*/

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordWholeRun, summaryOf } from '../src/swift-mutate-record.js';
import type { LedgerRow } from '../src/swift-mutate/run.js';

function rowOf(packageRoot: string): LedgerRow {
  return {
    at: '2026-12-21T10:00:00.000Z',
    packageRoot,
    workers: 2,
    baselineBuildMs: 1,
    baselineTestMs: 1,
    retested: 0,
    rescored: 0,
    rebuilt: 0,
    rebuiltAgain: 0,
    totalMs: 90_000,
    files: 3,
    mutants: 21,
    killed: 11,
    timeout: 1,
    survived: 2,
    compileError: 4,
    buildTimeout: 0,
    ignored: 5,
  };
}

const TABLE = `## Swift mutation, whole scope

| Package | Files | Mutants | Killed | Timed out | Survived | Did not compile | Never built | Ignored | Minutes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ios/Core | 3 | 21 | 11 | 1 | 2 | 4 | 0 | 5 | 1.5 |
| ios/Base | 3 | 21 | 11 | 1 | 2 | 4 | 0 | 5 | 1.5 |
`;

const NOTHING =
  '## Swift mutation, whole scope\n\nNo package was mutated. The log says why.\n';

const lines = (...rows: object[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join('');

describe('summaryOf', () => {
  it('is a line for each package', () => {
    expect(summaryOf([rowOf('ios/Core'), rowOf('ios/Base')])).toBe(TABLE);
  });

  it('says when there was none', () => {
    expect(summaryOf([])).toBe(NOTHING);
  });
});

describe('recordWholeRun', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-mutate-record-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const at = (file: string): string =>
    path.join(root, '.guardrails/mutation', file);
  const read = (file: string): string => readFileSync(at(file), 'utf8');

  it('keeps the rows this run added, not the ones the ledger had', () => {
    mkdirSync(at(''), { recursive: true });
    const old = lines(rowOf('old'));
    const added = lines(rowOf('ios/Core'), rowOf('ios/Base'));
    writeFileSync(at('ledger.jsonl'), old);

    const finish = recordWholeRun(root, undefined);
    writeFileSync(at('ledger.jsonl'), old + added);
    finish();

    expect(read('.run/rows.jsonl')).toBe(added);
    expect(read('.run/summary.md')).toBe(TABLE);
    expect(read('ledger.jsonl')).toBe(old + added);
  });

  it.each([
    ['a line cut short', '{"packageRoot":"ios/Co'],
    ['a line that is no row', '7\n'],
    ['a row with no package', lines({ ...rowOf('x'), packageRoot: undefined })],
    ['a row with no time', lines({ ...rowOf('x'), totalMs: undefined })],
    ['a row with no count', lines({ ...rowOf('x'), survived: undefined })],
  ])('keeps %s in the rows, and out of the table', (_what, odd) => {
    const good = lines(rowOf('ios/Core'), rowOf('ios/Base'));

    const finish = recordWholeRun(root, undefined);
    mkdirSync(at(''), { recursive: true });
    writeFileSync(at('ledger.jsonl'), good + odd);
    finish();

    expect(read('.run/rows.jsonl')).toBe(good + odd);
    expect(read('.run/summary.md')).toBe(TABLE);
  });

  it('empties what the last run left before this one starts', () => {
    mkdirSync(at('.run'), { recursive: true });
    writeFileSync(at('.run/rows.jsonl'), 'stale');

    recordWholeRun(root, undefined);

    expect(existsSync(at('.run'))).toBe(false);
  });

  it('records a run that mutated nothing, out of git’s sight, and adds to the job’s summary', () => {
    const page = path.join(root, 'step.md');
    writeFileSync(page, 'earlier step\n');

    recordWholeRun(root, page)();

    expect(read('.run/rows.jsonl')).toBe('');
    expect(read('.run/summary.md')).toBe(NOTHING);
    expect(read('.gitignore')).toBe('*\n');
    expect(readFileSync(page, 'utf8')).toBe(`earlier step\n${NOTHING}`);
  });
});
