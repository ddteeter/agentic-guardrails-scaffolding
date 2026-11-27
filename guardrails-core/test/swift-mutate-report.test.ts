/**
 * The Swift mutation runner's report (GR-15), held against the reader that
 * consumes it: `stryker-adapter.ts` reads the mutation-testing-elements
 * schema, and the runner writes it. Needs no toolchain.
 */

import { describe, expect, it } from 'vitest';

import {
  type MutatedFile,
  type Outcome,
  buildReport,
  ledgerRow,
} from '../src/swift-mutate/report.js';
import type { Mutant } from '../src/swift-mutate/types.js';
import {
  isStrykerReportJson,
  parseStrykerJson,
} from '../src/verify/stryker-adapter.js';

function mutantAt(line: number, mutatorName: string): Mutant {
  return {
    id: '0',
    mutatorName,
    replacement: `r${String(line)}`,
    location: { start: { line, column: 5 }, end: { line, column: 7 } },
  };
}

function result(
  line: number,
  outcome: Outcome,
): MutatedFile['results'][number] {
  return { mutant: mutantAt(line, `Operator${String(line)}`), outcome };
}

const VERDICT = 'ios/Packages/Core/Sources/Core/Verdict.swift';
const TIER = 'ios/Packages/Core/Sources/Core/Tier.swift';

const FILES: MutatedFile[] = [
  {
    path: VERDICT,
    source: 'let verdict = 1\n',
    results: [
      result(3, { status: 'Killed', duration: 1200 }),
      result(5, { status: 'Survived', duration: 900 }),
      result(8, { status: 'Timeout', duration: 6500 }),
    ],
  },
  {
    path: TIER,
    source: 'let tier = 2\n',
    results: [
      result(2, {
        status: 'CompileError',
        statusReason: 'the build failed',
        duration: 400,
      }),
      result(4, { status: 'Ignored', statusReason: 'equivalent' }),
      result(9, { status: 'Survived', duration: 800 }),
    ],
  },
];

describe('buildReport', () => {
  it('writes the mutation-testing-elements shape, ids counting across files', () => {
    expect(buildReport(FILES)).toStrictEqual({
      schemaVersion: '1',
      thresholds: { high: 100, low: 100 },
      files: {
        [VERDICT]: {
          language: 'swift',
          source: 'let verdict = 1\n',
          mutants: [
            {
              id: '0',
              mutatorName: 'Operator3',
              replacement: 'r3',
              location: {
                start: { line: 3, column: 5 },
                end: { line: 3, column: 7 },
              },
              status: 'Killed',
              duration: 1200,
            },
            {
              id: '1',
              mutatorName: 'Operator5',
              replacement: 'r5',
              location: {
                start: { line: 5, column: 5 },
                end: { line: 5, column: 7 },
              },
              status: 'Survived',
              duration: 900,
            },
            {
              id: '2',
              mutatorName: 'Operator8',
              replacement: 'r8',
              location: {
                start: { line: 8, column: 5 },
                end: { line: 8, column: 7 },
              },
              status: 'Timeout',
              duration: 6500,
            },
          ],
        },
        [TIER]: {
          language: 'swift',
          source: 'let tier = 2\n',
          mutants: [
            {
              id: '3',
              mutatorName: 'Operator2',
              replacement: 'r2',
              location: {
                start: { line: 2, column: 5 },
                end: { line: 2, column: 7 },
              },
              status: 'CompileError',
              statusReason: 'the build failed',
              duration: 400,
            },
            {
              id: '4',
              mutatorName: 'Operator4',
              replacement: 'r4',
              location: {
                start: { line: 4, column: 5 },
                end: { line: 4, column: 7 },
              },
              status: 'Ignored',
              statusReason: 'equivalent',
            },
            {
              id: '5',
              mutatorName: 'Operator9',
              replacement: 'r9',
              location: {
                start: { line: 9, column: 5 },
                end: { line: 9, column: 7 },
              },
              status: 'Survived',
              duration: 800,
            },
          ],
        },
      },
    });
  });

  it('is an empty report for no files', () => {
    expect(buildReport([])).toStrictEqual({
      schemaVersion: '1',
      thresholds: { high: 100, low: 100 },
      files: {},
    });
  });
});

describe('the report, read by the Stryker adapter', () => {
  it('is accepted as a mutation report', () => {
    expect(isStrykerReportJson(JSON.stringify(buildReport(FILES)))).toBe(true);
  });

  it('yields exactly the surviving mutants, at their file and line', () => {
    const violations = parseStrykerJson(JSON.stringify(buildReport(FILES)), [
      VERDICT,
      TIER,
    ]);

    expect(
      violations.map(({ ruleId, file, line, message }) => ({
        ruleId,
        file,
        line,
        message,
      })),
    ).toStrictEqual([
      {
        ruleId: 'stryker/survived',
        file: VERDICT,
        line: 5,
        message:
          'Operator5 mutant survived — a test executes this line but does ' +
          'not assert its behavior. It replaced the code with `r5`.',
      },
      {
        ruleId: 'stryker/survived',
        file: TIER,
        line: 9,
        message:
          'Operator9 mutant survived — a test executes this line but does ' +
          'not assert its behavior. It replaced the code with `r9`.',
      },
    ]);
  });
});

describe('ledgerRow', () => {
  it('counts the report by status beside what the run measured', () => {
    const measured = {
      at: '2026-11-27T10:00:00.000Z',
      packageRoot: 'ios/Packages/Core',
      workers: 2,
      baselineBuildMs: 6600,
      baselineTestMs: 1700,
      retested: 2,
      rescored: 1,
      totalMs: 20_000,
    };

    expect(ledgerRow(buildReport(FILES), measured)).toStrictEqual({
      at: '2026-11-27T10:00:00.000Z',
      packageRoot: 'ios/Packages/Core',
      workers: 2,
      baselineBuildMs: 6600,
      baselineTestMs: 1700,
      retested: 2,
      rescored: 1,
      totalMs: 20_000,
      files: 2,
      mutants: 6,
      killed: 1,
      survived: 2,
      timeout: 1,
      compileError: 1,
      ignored: 1,
    });
  });

  it('is all zeroes for an empty report', () => {
    const measured = {
      at: 'now',
      packageRoot: 'p',
      workers: 1,
      baselineBuildMs: 0,
      baselineTestMs: 0,
      retested: 0,
      rescored: 0,
      totalMs: 1,
    };

    expect(ledgerRow(buildReport([]), measured)).toStrictEqual({
      ...measured,
      files: 0,
      mutants: 0,
      killed: 0,
      survived: 0,
      timeout: 0,
      compileError: 0,
      ignored: 0,
    });
  });
});
