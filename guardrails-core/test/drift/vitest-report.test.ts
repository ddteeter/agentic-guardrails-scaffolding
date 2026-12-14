/**
 * Drift guard for the vitest JSON report `fixer-check` reads (#338).
 *
 * `vitest-run.test.ts` pins `parseVitestReport` against hand-written copies of
 * the report. Those copies cannot notice the installed vitest writing a
 * different shape: a renamed `assertionResults`, a file that failed to load
 * reported some other way. Either would turn every fixer-check run into
 * "no verdict", or worse, into a run that read as clean.
 *
 * So this runs the INSTALLED vitest through `runVitest`, exactly as fixer-check
 * does, over a fixture with one failure of each kind the parser distinguishes —
 * a failed test inside nested suites, and a file that never loaded — beside one
 * that passes, and asserts what comes back. It is the same shape as
 * `stryker-runner.test.ts`: a fixture whose expected finding is known, run
 * through the real tool.
 *
 * The fixture is written to a temp directory with `node_modules` symlinked in,
 * for the reason the stryker guard gives: a nested vitest cannot start from
 * inside this repository's own mutation sandbox.
 */

import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { spawnExec } from '../../src/exec.js';
import { runVitest } from '../../src/vitest-run.js';
import { describeUnlessMutating } from './under-mutation.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const PASSING_TEST = `import { expect, it } from 'vitest';

it('adds', () => {
  expect(1 + 1).toBe(2);
});
`;

const FAILING_TEST = `import { describe, expect, it } from 'vitest';

describe('outer', () => {
  describe('inner', () => {
    it('passes', () => {
      expect(1).toBe(1);
    });
    it('fails', () => {
      expect(1).toBe(2);
    });
  });
});
`;

const UNLOADABLE_TEST = `import { it } from 'vitest';

import './no-such-module.js';

it('never runs', () => {});
`;

async function buildFixture(): Promise<string> {
  const directory = await mkdtemp(
    path.join(tmpdir(), 'guardrails-vitest-report-'),
  );
  await writeFile(path.join(directory, 'passing.test.ts'), PASSING_TEST);
  await writeFile(path.join(directory, 'failing.test.ts'), FAILING_TEST);
  await writeFile(path.join(directory, 'unloadable.test.ts'), UNLOADABLE_TEST);
  await writeFile(
    path.join(directory, 'package.json'),
    `${JSON.stringify({ name: 'vitest-report-fixture', private: true, type: 'module' }, undefined, 2)}\n`,
  );
  await writeFile(
    path.join(directory, 'vitest.config.ts'),
    `import { defineConfig } from 'vitest/config';\n\nexport default defineConfig({ test: { include: ['*.test.ts'] } });\n`,
  );
  await symlink(
    path.join(repoRoot, 'node_modules'),
    path.join(directory, 'node_modules'),
    'dir',
  );
  return directory;
}

describeUnlessMutating(here)('drift-guard: vitest JSON report', () => {
  it('still reads a failed test and an unloadable file from the installed vitest', async () => {
    const directory = await buildFixture();

    const run = await runVitest(
      {
        exec: spawnExec,
        repoRoot: directory,
        resolveBin: (tool) => path.join(repoRoot, 'node_modules', '.bin', tool),
      },
      ['passing.test.ts', 'failing.test.ts', 'unloadable.test.ts'],
      120_000,
    );

    expect(run).toMatchObject({ outcome: 'ran', tool: 'vitest', files: 3 });
    const failures = run.outcome === 'ran' ? run.failures : [];
    // vitest finishes files in no fixed order, so the report's order is not
    // asserted -- only that these two, and nothing else, came back.
    expect(failures).toHaveLength(2);
    expect(failures).toEqual(
      expect.arrayContaining([
        {
          file: 'failing.test.ts',
          name: 'outer › inner › fails',
          message: expect.stringContaining('expected 1 to be 2'),
        },
        {
          file: 'unloadable.test.ts',
          message: expect.stringContaining('no-such-module'),
        },
      ]),
    );
  }, 180_000);
});
