/**
 * Live guard for the clone evidence check (#287): real fallow, real git.
 *
 * Every other test of `clone-check.ts` hands it a fake git and hand-written
 * groups. This one proves the pieces still fit when the tools are real: that
 * fallow's spans are what the record stores, that `git hash-object -w` and
 * `git diff -U0` between two blobs give the hunks the rule reads, and that a
 * reshape which really does make fallow stop matching is caught while an
 * honest extraction passes. It is the third failure mode CLAUDE.md names --
 * an analyzer that still runs and reports, wrongly -- applied to the check
 * that reads fallow's output.
 *
 * The reshape is asserted to defeat fallow before the check is judged, so a
 * fallow that still matched it fails here loudly instead of passing for the
 * wrong reason. Built in a temp directory at run time, like
 * `dupes-runner.test.ts`, and for the same reason: a clone checked in here
 * would be found by this repository's own `fallow dupes`.
 */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { checkCloneRecord, recordCloneGroups } from '../../src/clone-check.js';
import type { CloneGroup } from '../../src/clone-evidence.js';
import { type Exec, spawnExec } from '../../src/exec.js';
import { FALLOW_SEED } from '../../src/scaffold/seeds.js';
import {
  parseFallowCloneGroups,
  parseFallowDupesJson,
} from '../../src/verify/fallow-adapter.js';
import type { Violation } from '../../src/violation.js';
import { describeUnlessMutating } from './under-mutation.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const fallowBin = path.join(repoRoot, 'node_modules', '.bin', 'fallow');

const SESSION = 'src/session.ts';
const REQUEST = 'src/request.ts';

/**
 * Inherited GIT_* variables are stripped: under a git hook they point at the
 * REAL repository, and this test's git calls would write blobs into it.
 */
function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
}

const exec: Exec = (command, args, options) =>
  spawnExec(command, args, { ...options, env: cleanEnvironment() });

/**
The clone from `dupes-runner.test.ts`: one guard, its parameter renamed.
*/
function guardSource(parameter: string): string {
  return `export function requireUserId(${parameter}: {
  userId?: string;
  expiresAt?: number;
}): string {
  if (${parameter}.expiresAt !== undefined && ${parameter}.expiresAt < Date.now()) {
    throw new Error('session expired');
  }
  const { userId } = ${parameter};
  if (userId === undefined || userId === '') {
    throw new Error('unauthenticated');
  }
  return userId;
}
`;
}

/**
 * The request copy with its destructuring hoisted above the expiry check:
 * the same lines, the same length, nothing shared -- and no run of tokens
 * long enough for fallow's seeded `minTokens: 50` to match.
 */
const HOISTED_REQUEST = `export function requireUserId(request: {
  userId?: string;
  expiresAt?: number;
}): string {
  const { userId } = request;
  if (request.expiresAt !== undefined && request.expiresAt < Date.now()) {
    throw new Error('session expired');
  }
  if (userId === undefined || userId === '') {
    throw new Error('unauthenticated');
  }
  return userId;
}
`;

/**
A copy replaced by a call into `module`.
*/
function callerSource(parameter: string, module = './user-id.js'): string {
  return `import { requireUserId as requireUser } from '${module}';

export function requireUserId(${parameter}: { userId?: string; expiresAt?: number }): string {
  return requireUser(${parameter});
}
`;
}

async function git(root: string, ...args: string[]): Promise<string> {
  const result = await exec('git', args, { cwd: root });
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

/**
 * A fixture on a CRLF checkout: `core.autocrlf=true`, and every source file
 * written to disk with CRLF line endings, as git would check it out there.
 */
interface LineEndings {
  isCrlf: boolean;
}

const LF: LineEndings = { isCrlf: false };
const CRLF: LineEndings = { isCrlf: true };

/**
Write a source file of the fixture with its line endings.
*/
async function writeSource(
  root: string,
  file: string,
  text: string,
  endings: LineEndings,
): Promise<void> {
  const onDisk = endings.isCrlf ? text.replaceAll('\n', '\r\n') : text;
  await writeFile(path.join(root, file), onDisk);
}

async function buildFixture(endings: LineEndings): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'guardrails-clone-evidence-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await git(root, 'init', '-q', '-b', 'main');
  if (endings.isCrlf) await git(root, 'config', 'core.autocrlf', 'true');
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'clone-evidence-probe', version: '1.0.0', type: 'module' }, undefined, 2)}\n`,
  );
  await writeFile(path.join(root, '.fallowrc.jsonc'), FALLOW_SEED);
  await writeSource(root, SESSION, guardSource('session'), endings);
  await writeSource(root, REQUEST, guardSource('request'), endings);
  return root;
}

interface Report {
  groups: CloneGroup[];
  violations: Violation[];
  stdout: string;
}

async function runFallow(root: string): Promise<Report> {
  const result = await exec(
    fallowBin,
    ['dupes', '--format', 'json', '--quiet'],
    {
      cwd: root,
    },
  );
  const groups = parseFallowCloneGroups(result.stdout);
  expect(groups, `fallow printed no report: ${result.stdout}`).toBeDefined();
  return {
    groups: groups ?? [],
    violations: parseFallowDupesJson(result.stdout, [SESSION, REQUEST]),
    stdout: result.stdout.slice(0, 500),
  };
}

function isPairGroup(group: CloneGroup): boolean {
  const files = new Set(group.instances.map((instance) => instance.file));
  return files.has(SESSION) && files.has(REQUEST);
}

/**
A fixture with the clone reported by fallow and recorded, as a block leaves it.
*/
async function recordedFixture(endings: LineEndings = LF): Promise<{
  root: string;
  record: Awaited<ReturnType<typeof recordCloneGroups>>;
}> {
  const root = await buildFixture(endings);
  const first = await runFallow(root);
  expect(
    first.groups.filter((group) => isPairGroup(group)),
    `fallow did not report the clone. stdout: ${first.stdout}`,
  ).toHaveLength(1);
  const record = await recordCloneGroups({
    exec,
    repoRoot: root,
    record: [],
    current: first.groups,
    violations: first.violations,
    matched: [],
  });
  expect(record).toHaveLength(1);
  return { root, record };
}

describeUnlessMutating(here)(
  'clone evidence against real fallow and git',
  () => {
    it('raises clone-reshaped for a one-sided reshape fallow no longer matches', async () => {
      const { root, record } = await recordedFixture();
      await writeFile(path.join(root, REQUEST), HOISTED_REQUEST);

      const after = await runFallow(root);
      // The precondition: if fallow still matched the reshape, the check below
      // would see a present group and this test would prove nothing.
      expect(
        after.groups.filter((group) => isPairGroup(group)),
        `fallow still matches the reshape. stdout: ${after.stdout}`,
      ).toEqual([]);

      const check = await checkCloneRecord({
        exec,
        repoRoot: root,
        record,
        current: after.groups,
      });
      expect(
        check.violations.map((violation) => [violation.ruleId, violation.file]),
      ).toEqual([
        ['guardrails/clone-reshaped', record[0]?.instances[0]?.file],
        ['guardrails/clone-reshaped', record[0]?.instances[1]?.file],
      ]);
      expect(check.remaining).toEqual([{ ...record[0], isReported: true }]);
    }, 60_000);

    it('passes both copies replaced by a call into a new module, and drops the group', async () => {
      const { root, record } = await recordedFixture();
      await writeFile(
        path.join(root, 'src', 'user-id.ts'),
        guardSource('session'),
      );
      await writeFile(path.join(root, SESSION), callerSource('session'));
      await writeFile(path.join(root, REQUEST), callerSource('request'));

      // A git failure also drops a group silently, so prove the recorded
      // blobs are readable: an empty result then means the rule resolved it.
      const instances = record[0]?.instances ?? [];
      for (const instance of instances) {
        await git(root, 'cat-file', '-e', instance.blob);
      }
      const after = await runFallow(root);
      expect(after.groups.filter((group) => isPairGroup(group))).toEqual([]);
      const check = await checkCloneRecord({
        exec,
        repoRoot: root,
        record,
        current: after.groups,
      });
      expect(check).toEqual({
        violations: [],
        remaining: [],
        matched: [],
        released: [],
        judged: 1,
      });
    }, 60_000);

    describe('on a CRLF checkout (core.autocrlf=true)', () => {
      it('records LF blobs, and an untouched file hashes to its recorded blob', async () => {
        const { root, record } = await recordedFixture(CRLF);
        await writeSource(root, REQUEST, HOISTED_REQUEST, CRLF);

        const session = record[0]?.instances.find(
          (instance) => instance.file === SESSION,
        );
        expect(session).toBeDefined();
        const now = await git(root, 'hash-object', '--', SESSION);
        expect(now.trim()).toBe(session?.blob);
        // The pre-image the rule reads is what git's clean filter stored.
        const stored = await git(root, 'cat-file', '-p', session?.blob ?? '');
        expect(stored).toBe(guardSource('session'));
      }, 60_000);

      it('raises clone-reshaped for a one-sided reshape fallow no longer matches', async () => {
        const { root, record } = await recordedFixture(CRLF);
        await writeSource(root, REQUEST, HOISTED_REQUEST, CRLF);

        const after = await runFallow(root);
        expect(
          after.groups.filter((group) => isPairGroup(group)),
          `fallow still matches the reshape. stdout: ${after.stdout}`,
        ).toEqual([]);
        const check = await checkCloneRecord({
          exec,
          repoRoot: root,
          record,
          current: after.groups,
        });
        expect(
          check.violations.map((violation) => [
            violation.ruleId,
            violation.file,
          ]),
        ).toEqual([
          ['guardrails/clone-reshaped', record[0]?.instances[0]?.file],
          ['guardrails/clone-reshaped', record[0]?.instances[1]?.file],
        ]);
        expect(check.remaining).toEqual([{ ...record[0], isReported: true }]);
      }, 60_000);

      it('passes a one-sided fix that imports the other copy, and drops the group', async () => {
        const { root, record } = await recordedFixture(CRLF);
        await writeSource(
          root,
          REQUEST,
          callerSource('request', './session.js'),
          CRLF,
        );

        // A git failure also drops a group silently: prove the blobs read.
        const instances = record[0]?.instances ?? [];
        for (const instance of instances) {
          await git(root, 'cat-file', '-e', instance.blob);
        }
        const after = await runFallow(root);
        expect(after.groups.filter((group) => isPairGroup(group))).toEqual([]);
        const check = await checkCloneRecord({
          exec,
          repoRoot: root,
          record,
          current: after.groups,
        });
        expect(check).toEqual({
          violations: [],
          remaining: [],
          matched: [],
          released: [],
          judged: 1,
        });
      }, 60_000);
    });
  },
);
