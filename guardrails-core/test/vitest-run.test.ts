/**
 * The tests `fixer-check` runs (#338): what vitest's JSON report says, read
 * into failures a fixer can act on. The fixtures are trimmed copies of what
 * vitest 4 writes with `--reporter=json`.
 */

import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../src/exec.js';
import { parseVitestReport, runVitest } from '../src/vitest-run.js';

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
      'a result with assertions and no name',
      '{"testResults":[{"status":"passed","assertionResults":[]}]}',
    ],
    ['a result that is null', '{"testResults":[null]}'],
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

  it('names a test whose title is not text by its ancestors alone', () => {
    const text = report([
      testFile('test/a.test.ts', 'failed', [
        { status: 'failed', ancestorTitles: ['outer'], title: 7 },
      ]),
    ]);

    expect(parseVitestReport(text, ROOT)?.failures).toEqual([
      { file: 'test/a.test.ts', name: 'outer › ', message: 'the test failed' },
    ]);
  });

  it('names a test from what titles it has, when the report leaves fields out', () => {
    const text = report([
      testFile('test/a.test.ts', 'failed', [
        { status: 'failed', title: 'bare' },
        { status: 'failed', ancestorTitles: ['outer', 7], failureMessages: 3 },
      ]),
    ]);

    expect(parseVitestReport(text, ROOT)?.failures).toEqual([
      { file: 'test/a.test.ts', name: 'bare', message: 'the test failed' },
      { file: 'test/a.test.ts', name: 'outer › ', message: 'the test failed' },
    ]);
  });
});

let repoRoot: string;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'vitest-run-'));
});

afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

const OUTPUT_FLAG = '--outputFile.json=';

interface Spawn {
  command: string;
  args: readonly string[];
  cwd: string | undefined;
  timeoutMs: number | undefined;
}

/**
 * A vitest that writes `written` (when given) where it was told to, then
 * exits as `result` says. Records each spawn, and whether its report file
 * was still there once the run returned.
 */
function fakeVitest(
  written: string | undefined,
  result: Partial<ExecResult> = {},
): { exec: Exec; spawns: Spawn[]; reportPath: () => string } {
  const spawns: Spawn[] = [];
  let reportPath = '';
  const exec: Exec = (command, args, options) => {
    spawns.push({
      command,
      args,
      cwd: options?.cwd,
      timeoutMs: options?.timeoutMs,
    });
    const flag =
      args.find((argument) => argument.startsWith(OUTPUT_FLAG)) ?? '';
    reportPath = flag.slice(OUTPUT_FLAG.length);
    if (written !== undefined) writeFileSync(reportPath, written);
    return Promise.resolve({ stdout: '', stderr: '', code: 0, ...result });
  };
  return { exec, spawns, reportPath: () => reportPath };
}

function run(exec: Exec, resolveBin = (tool: string) => `/bin/${tool}`) {
  return runVitest(
    { exec, repoRoot, resolveBin },
    ['test/a.test.ts', 'test/b.test.ts'],
    75_000,
  );
}

const PASSING = report([
  testFile('test/a.test.ts', 'passed', [assertion('passed', [], 'adds')]),
]);

describe('runVitest', () => {
  it('runs vitest once, from the root, under the budget, with the report in a file', async () => {
    const { exec, spawns, reportPath } = fakeVitest(PASSING);

    await run(exec);

    expect(spawns).toEqual([
      {
        command: '/bin/vitest',
        args: [
          'run',
          '--reporter=json',
          `${OUTPUT_FLAG}${reportPath()}`,
          '--coverage.enabled=false',
          '--passWithNoTests',
          'test/a.test.ts',
          'test/b.test.ts',
        ],
        cwd: repoRoot,
        timeoutMs: 75_000,
      },
    ]);
    expect(path.isAbsolute(reportPath())).toBe(true);
  });

  it('gives the verdict of the report it wrote, and removes the report', async () => {
    // vitest runs with the root as its cwd, so it names files by the real
    // path: on macOS the temporary directory is behind a symlink.
    const { exec, reportPath } = fakeVitest(
      JSON.stringify({
        testResults: [
          {
            name: path.join(realpathSync(repoRoot), 'test/a.test.ts'),
            status: 'failed',
            message: '',
            assertionResults: [
              assertion('failed', ['sum'], 'adds', ['expected 3 to be 4']),
            ],
          },
        ],
      }),
      { code: 1 },
    );

    const outcome = await run(exec);

    expect(outcome).toEqual({
      outcome: 'ran',
      tool: 'vitest',
      files: 1,
      failures: [
        {
          file: 'test/a.test.ts',
          name: 'sum › adds',
          message: 'expected 3 to be 4',
        },
      ],
    });
    expect(existsSync(reportPath())).toBe(false);
    expect(existsSync(path.dirname(reportPath()))).toBe(false);
  });

  it('gives no verdict when the budget stopped it', async () => {
    const { exec } = fakeVitest(undefined, {
      code: 1,
      signal: 'SIGTERM',
      timedOut: true,
    });

    const outcome = await run(exec);

    expect(outcome).toEqual({
      outcome: 'no-verdict',
      message:
        'vitest was stopped at the 75 s fixer-check gives the tests, before ' +
        'it reported, so the tests gave no verdict.',
    });
  });

  it('gives no verdict when it wrote no report it could be read from', async () => {
    const empty = await run(fakeVitest(undefined, { code: 1 }).exec);
    const garbled = await run(fakeVitest('{"testResults":', { code: 1 }).exec);

    for (const outcome of [empty, garbled]) {
      expect(outcome.outcome === 'no-verdict' && outcome.message).toMatch(
        /^vitest exited with code 1 and produced no parseable violations/,
      );
    }
  });

  it('gives no verdict when it was killed for another reason, whatever it wrote', async () => {
    const outcome = await run(
      fakeVitest(PASSING, { code: 1, signal: 'SIGKILL' }).exec,
    );

    expect(outcome.outcome === 'no-verdict' && outcome.message).toMatch(
      /^vitest was killed by SIGKILL before it reported/,
    );
  });

  it('does not run when vitest is not installed', async () => {
    const { exec, spawns } = fakeVitest(PASSING);

    const outcome = await run(exec, (tool) => tool);

    expect(outcome).toEqual({
      outcome: 'not-run',
      reason: 'vitest is not installed',
    });
    expect(spawns).toEqual([]);
  });

  it('does not run when vitest could not be started', async () => {
    const outcome = await run(
      fakeVitest(undefined, { code: 1, spawnFailed: true }).exec,
    );

    expect(outcome).toEqual({
      outcome: 'not-run',
      reason: 'vitest could not be started',
    });
  });

  it('does not run when the config includes none of the files', async () => {
    const outcome = await run(fakeVitest(report([])).exec);

    expect(outcome).toEqual({
      outcome: 'not-run',
      reason: "vitest's config includes none of them",
    });
  });
});
