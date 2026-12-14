/**
 * A repo whose stryker run leaves one timed-out mutant no test is named as
 * killing, for the tests that pin `mutationTimeouts.retestLimit`'s wiring
 * (#202). Stryker is faked by `timeoutFixtureExec`, which writes that report
 * on every run and counts the runs: two under the default limit (the run and
 * its re-test), one when the limit is 0.
 *
 * With `warm`, the repo also holds an incremental cache the gate keeps, which
 * supplies most of the run's verdicts: kills in a second changed file. A push
 * run over it is warm, so the limit applies there (#379); without it the run
 * is cold, and at push, ci and verify every timeout is re-tested.
 */
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Exec, ExecResult } from '../src/exec.js';
import {
  computeFingerprint,
  serializeFingerprint,
} from '../src/verify/cache-fingerprint.js';

interface FixtureOptions {
  warm?: boolean;
}

/**
The file whose kills the warm cache holds.
*/
const WARM_FILE = 'src/warm.ts';

const WARM_TEST_FILE = 'test/warm.test.ts';

const STRYKER_CONFIG = '{"testRunner":"vitest"}';

/**
Five kills the warm cache holds, and every warm run reports again.
*/
const WARM_MUTANTS = [1, 2, 3, 4, 5].map((line) => ({
  id: `w${String(line)}`,
  mutatorName: 'UpdateOperator',
  replacement: 'index--',
  status: 'Killed',
  killedBy: ['w0'],
  coveredBy: ['w0'],
  location: {
    start: { line, column: 1 },
    end: { line, column: 8 },
  },
}));

const TIMED_OUT_MUTANT = {
  id: '0',
  mutatorName: 'UpdateOperator',
  replacement: 'index--',
  status: 'Timeout',
  coveredBy: ['0'],
  location: {
    start: { line: 1, column: 1 },
    end: { line: 1, column: 8 },
  },
};

const WARM_FILE_ENTRY = {
  language: 'typescript',
  source: '',
  mutants: WARM_MUTANTS,
};

const TEST_FILES = {
  [WARM_TEST_FILE]: { source: '', tests: [{ id: 'w0', name: 'warm' }] },
};

function reportOf(files: Record<string, unknown>): string {
  return JSON.stringify({
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60 },
    files,
    testFiles: TEST_FILES,
  });
}

const LOOP_FILE_ENTRY = {
  language: 'typescript',
  source: 'const a = 1;\n',
  mutants: [TIMED_OUT_MUTANT],
};

const REPORT = reportOf({ 'src/loop.ts': LOOP_FILE_ENTRY });

const WARM_REPORT = reportOf({
  'src/loop.ts': LOOP_FILE_ENTRY,
  [WARM_FILE]: WARM_FILE_ENTRY,
});

function writeAt(root: string, file: string, contents: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), contents);
}

/**
The warm cache, its fingerprint sidecar, and what that fingerprint reads.
*/
function writeWarmCache(root: string): void {
  // A config that reports per-test coverage, which a cache needs to be kept.
  writeAt(root, 'stryker.conf.json', STRYKER_CONFIG);
  writeAt(root, WARM_FILE, 'const w = 1;\n');
  writeAt(root, WARM_TEST_FILE, '');
  // Older than the cache, so the gate keeps the kills it vouches for.
  utimesSync(path.join(root, WARM_TEST_FILE), 1, 1);
  writeAt(
    root,
    'node_modules/@stryker-mutator/core/package.json',
    '{"version":"10.0.0"}',
  );
  writeAt(
    root,
    'reports/stryker-incremental.json',
    reportOf({ [WARM_FILE]: WARM_FILE_ENTRY }),
  );
  const fingerprint = computeFingerprint({
    strykerVersion: '10.0.0',
    config: STRYKER_CONFIG,
    dependencies: { lockfiles: [] },
  });
  writeAt(
    root,
    'reports/stryker-incremental.fingerprint.json',
    fingerprint === undefined ? '' : serializeFingerprint(fingerprint),
  );
}

export function writeTimeoutFixture(
  root: string,
  options: FixtureOptions = {},
): void {
  writeAt(root, 'src/loop.ts', 'const a = 1;\n');
  if (options.warm === true) {
    writeWarmCache(root);
  }
}

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });

/**
A git and stryker stand-in, and how many stryker runs it saw.
*/
export function timeoutFixtureExec(
  root: string,
  options: FixtureOptions = {},
): {
  exec: Exec;
  strykerRuns: () => number;
} {
  const isWarm = options.warm === true;
  let runs = 0;
  const exec: Exec = (_command, args) => {
    if (args.includes('--name-only')) {
      return Promise.resolve(
        ok(isWarm ? `src/loop.ts\n${WARM_FILE}\n` : 'src/loop.ts\n'),
      );
    }
    if (args.includes('--mutate')) {
      runs += 1;
      writeAt(
        root,
        'reports/mutation/mutation.json',
        isWarm ? WARM_REPORT : REPORT,
      );
    }
    return Promise.resolve(ok(''));
  };
  return { exec, strykerRuns: () => runs };
}
