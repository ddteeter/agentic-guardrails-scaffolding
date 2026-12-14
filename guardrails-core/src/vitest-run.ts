/**
 * The tests `fixer-check` runs (#338), through vitest: its JSON report read
 * into the failures a fixer acts on.
 *
 * The report is vitest's `--reporter=json` shape, which follows Jest's: one
 * `testResults` entry per test file, each with its `assertionResults`. Only
 * the fields read here are checked; anything else in the report is ignored.
 */

import path from 'node:path';

import { isRecord } from './is-record.js';
import type { TestFailure, TestVerdict } from './packs/pack.js';

/**
 * `file` as a repo-relative POSIX path when it is under `repoRoot`; any
 * other path as vitest wrote it.
 */
function repoRelative(file: string, repoRoot: string): string {
  const relative = path.relative(repoRoot, file);
  return relative.startsWith('..') || path.isAbsolute(relative)
    ? file
    : relative.split(path.sep).join('/');
}

function firstLine(text: unknown, fallback: string): string {
  const line = typeof text === 'string' ? text.split('\n', 1)[0] : undefined;
  return line === undefined || line.trim() === '' ? fallback : line;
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
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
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
