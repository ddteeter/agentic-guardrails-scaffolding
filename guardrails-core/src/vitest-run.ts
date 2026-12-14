/**
 * The tests `fixer-check` runs (#338), through vitest: its JSON report read
 * into the failures a fixer acts on.
 *
 * The report is vitest's `--reporter=json` shape, which follows Jest's: one
 * `testResults` entry per test file, each with its `assertionResults`. Only
 * the fields read here are checked; anything else in the report is ignored.
 */

import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ExecResult } from './exec.js';
import { isRecord } from './is-record.js';
import type {
  StackRun,
  TestFailure,
  TestRun,
  TestVerdict,
} from './packs/pack.js';
import { analyzerFailedViolation } from './verify/analyzer-failure.js';

/**
 * `file` as a repo-relative POSIX path when it is under `repoRoot`; any
 * other path as vitest wrote it.
 */
function repoRelative(file: string, repoRoot: string): string {
  const relative = path.relative(repoRoot, file);
  return relative.startsWith('..') ? file : relative.split(path.sep).join('/');
}

function firstLine(text: unknown, fallback: string): string {
  const line = typeof text === 'string' ? text.split('\n', 1)[0] : undefined;
  return line === undefined || line === '' ? fallback : line;
}

function titlesOf(assertion: Record<string, unknown>): string {
  const ancestors = Array.isArray(assertion.ancestorTitles)
    ? assertion.ancestorTitles.filter(
        (title): title is string => typeof title === 'string',
      )
    : [];
  const title = typeof assertion.title === 'string' ? assertion.title : '';
  return [...ancestors, title].join(' › ');
}

function messageOf(assertion: Record<string, unknown>): unknown {
  return Array.isArray(assertion.failureMessages)
    ? assertion.failureMessages[0]
    : undefined;
}

/**
 * One test file's failures: each failed test, or, for a file that failed
 * with no failed test (it did not load, or a hook threw), the file itself.
 * `undefined` when the entry is not a test file result.
 */
function fileFailures(
  result: unknown,
  repoRoot: string,
): TestFailure[] | undefined {
  if (
    !isRecord(result) ||
    typeof result.name !== 'string' ||
    !Array.isArray(result.assertionResults)
  ) {
    return undefined;
  }
  const file = repoRelative(result.name, repoRoot);
  const failures = result.assertionResults
    .filter(
      (assertion): assertion is Record<string, unknown> =>
        isRecord(assertion) && assertion.status === 'failed',
    )
    .map((assertion) => ({
      file,
      name: titlesOf(assertion),
      message: firstLine(messageOf(assertion), 'the test failed'),
    }));
  if (failures.length > 0 || result.status !== 'failed') {
    return failures;
  }
  return [{ file, message: firstLine(result.message, 'the file failed') }];
}

function parsedJson(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON: no report.
  }
  return parsed;
}

/**
 * What vitest's JSON report `text` says, or `undefined` when it is not one:
 * a run that wrote no readable report gave no verdict.
 */
export function parseVitestReport(
  text: string,
  repoRoot: string,
): TestVerdict | undefined {
  const report = parsedJson(text);
  if (!isRecord(report) || !Array.isArray(report.testResults)) {
    return undefined;
  }
  const failures: TestFailure[] = [];
  for (const result of report.testResults) {
    const found = fileFailures(result, repoRoot);
    if (found === undefined) {
      return undefined;
    }
    failures.push(...found);
  }
  return { files: report.testResults.length, failures };
}

function readReport(file: string): string {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // vitest wrote no report: the run gave no verdict.
  }
  return text;
}

/**
 * What a finished vitest run came to: a budget stop or a crash is no
 * verdict, a run of no test file is not a run.
 */
function outcomeOf(
  result: ExecResult,
  text: string,
  repoRoot: string,
  budgetMs: number,
): TestRun {
  if (result.spawnFailed === true) {
    return { outcome: 'not-run', reason: 'vitest could not be started' };
  }
  if (result.timedOut === true) {
    return {
      outcome: 'no-verdict',
      message:
        `vitest was stopped at the ${String(budgetMs / 1000)} s fixer-check ` +
        `gives the tests, before it reported, so the tests gave no verdict.`,
    };
  }
  const verdict =
    result.signal === undefined
      ? parseVitestReport(text, realpathSync(repoRoot))
      : undefined;
  if (verdict === undefined) {
    return {
      outcome: 'no-verdict',
      message: analyzerFailedViolation('vitest', result).message,
    };
  }
  return verdict.files === 0
    ? { outcome: 'not-run', reason: "vitest's config includes none of them" }
    : { outcome: 'ran', tool: 'vitest', ...verdict };
}

/**
 * Run `files` (repo-relative test files) with the repository's own vitest,
 * from its root, for at most `budgetMs`. Coverage is off, so a repository's
 * coverage thresholds cannot fail a partial run; the report goes to a
 * temporary file, because what the tests print would corrupt stdout, and the
 * file is removed afterwards.
 */
export async function runVitest(
  run: Pick<StackRun, 'exec' | 'repoRoot' | 'resolveBin'>,
  files: readonly string[],
  budgetMs: number,
): Promise<TestRun> {
  const bin = run.resolveBin('vitest');
  if (bin === 'vitest') {
    return { outcome: 'not-run', reason: 'vitest is not installed' };
  }
  const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-vitest-'));
  const reportFile = path.join(directory, 'report.json');
  try {
    const result = await run.exec(
      bin,
      [
        'run',
        '--reporter=json',
        `--outputFile.json=${reportFile}`,
        '--coverage.enabled=false',
        '--passWithNoTests',
        ...files,
      ],
      { cwd: run.repoRoot, timeoutMs: budgetMs },
    );
    return outcomeOf(result, readReport(reportFile), run.repoRoot, budgetMs);
  } finally {
    rmSync(directory, { recursive: true });
  }
}
