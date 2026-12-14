/**
 * The tests `fixer-check` runs (#338): what vitest's JSON report says, read
 * into failures a fixer can act on. The fixtures are trimmed copies of what
 * vitest 4 writes with `--reporter=json`.
 */

import { describe, expect, it } from 'vitest';

import { parseVitestReport } from '../src/vitest-run.js';

const ROOT = '/repo';

function assertion(
  status: string,
  ancestorTitles: readonly string[],
  title: string,
  failureMessages: readonly string[] = [],
): Record<string, unknown> {
  return { ancestorTitles, title, status, failureMessages };
}

function testFile(
  name: string,
  status: string,
  assertionResults: readonly Record<string, unknown>[],
  message = '',
): Record<string, unknown> {
  return { name: `${ROOT}/${name}`, status, message, assertionResults };
}

function report(testResults: readonly Record<string, unknown>[]): string {
  return JSON.stringify({
    numTotalTestSuites: testResults.length,
    success: testResults.every((result) => result.status === 'passed'),
    testResults,
  });
}

describe('parseVitestReport', () => {
  it('reads a run where every test passed as its file count and no failures', () => {
    const text = report([
      testFile('test/a.test.ts', 'passed', [
        assertion('passed', ['outer'], 'adds'),
      ]),
      testFile('test/b.test.ts', 'passed', [
        assertion('passed', [], 'subtracts'),
      ]),
    ]);

    expect(parseVitestReport(text, ROOT)).toEqual({ files: 2, failures: [] });
  });

  it('names a failing test by its file, its titles and the first line of its message', () => {
    const text = report([
      testFile('test/a.test.ts', 'failed', [
        assertion('failed', ['outer', 'inner'], 'breaks', [
          'AssertionError: expected 2 to be 3 // Object.is equality\n' +
            '    at /repo/test/a.test.ts:2:88',
        ]),
        assertion('passed', ['outer'], 'ok'),
        assertion('skipped', ['outer'], 'later'),
      ]),
    ]);

    expect(parseVitestReport(text, ROOT)).toEqual({
      files: 1,
      failures: [
        {
          file: 'test/a.test.ts',
          name: 'outer › inner › breaks',
          message: 'AssertionError: expected 2 to be 3 // Object.is equality',
        },
      ],
    });
  });

  it('names a file that failed to load, with no test name', () => {
    const text = report([
      testFile(
        'test/load.test.ts',
        'failed',
        [],
        "Cannot find module './missing.js' imported from /repo/test/load.test.ts",
      ),
    ]);

    expect(parseVitestReport(text, ROOT)).toEqual({
      files: 1,
      failures: [
        {
          file: 'test/load.test.ts',
          message:
            "Cannot find module './missing.js' imported from /repo/test/load.test.ts",
        },
      ],
    });
  });

  it('says a failed file with no message failed, rather than printing nothing', () => {
    const text = report([testFile('test/a.test.ts', 'failed', [])]);

    expect(parseVitestReport(text, ROOT)?.failures).toEqual([
      { file: 'test/a.test.ts', message: 'the file failed' },
    ]);
  });

  it('reads a run of zero suites as zero files', () => {
    expect(parseVitestReport(report([]), ROOT)).toEqual({
      files: 0,
      failures: [],
    });
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['an empty file', ''],
    ['JSON with no testResults', '{"success":true}'],
    ['testResults that is not a list', '{"testResults":{}}'],
    ['a result that is not an object', '{"testResults":[3]}'],
    ['a result with no name', '{"testResults":[{"status":"passed"}]}'],
    [
      'assertions that are not a list',
      '{"testResults":[{"name":"/repo/a.test.ts","status":"passed","assertionResults":{}}]}',
    ],
  ])('returns undefined for %s', (_label, text) => {
    expect(parseVitestReport(text, ROOT)).toBeUndefined();
  });

  it('keeps a file path outside the root as vitest wrote it', () => {
    const text = JSON.stringify({
      testResults: [
        {
          name: '/elsewhere/x.test.ts',
          status: 'failed',
          message: 'boom',
          assertionResults: [],
        },
      ],
    });

    expect(parseVitestReport(text, ROOT)?.failures).toEqual([
      { file: '/elsewhere/x.test.ts', message: 'boom' },
    ]);
  });

  it('reads a failed assertion with no message as failed', () => {
    const text = report([
      testFile('test/a.test.ts', 'failed', [assertion('failed', [], 'quiet')]),
    ]);

    expect(parseVitestReport(text, ROOT)?.failures).toEqual([
      { file: 'test/a.test.ts', name: 'quiet', message: 'the test failed' },
    ]);
  });
});
