/**
 * Live guard for the structural fixer's eval fixtures (#287, step 18).
 *
 * The eval scores what the refactorer does with each fixture's clone, and that
 * score means something only if the fixture still produces the block it was
 * written for. Two things can quietly stop that. A fallow upgrade can stop
 * seeing a fixture's clone, and the eval then scores a session that was never
 * blocked. A routing change can stop sequencing the clone first, and the eval
 * then scores a fixer it did not mean to. So each fixture runs through REAL
 * fallow, tsc and eslint, and the first commit-gate block of a session is held
 * to the manifest the eval expects: the clone's sites and nothing else, the
 * refactorer named, the loop open, and the other findings counted as held.
 *
 * No goldens: the parity suite owns verdict text. This asserts only the facts
 * the eval reads. It stands down inside this repository's own mutation run,
 * as the parity suite does, for the same reason.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import {
  STRUCTURAL_FIXTURE_DIRECTORY,
  cleanEnvironment,
  fixtureNames,
  loadFixture,
  materialise,
} from '../parity/fixture.js';
import { runParityCommand } from '../parity/run.js';
import { describeUnlessMutating } from './under-mutation.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// As in the parity suite: under a git hook the environment carries GIT_DIR
// and GIT_INDEX_FILE, which would point a fixture's git calls at this
// repository (#223); and the gate's run log lives beside the lock, which must
// not be this machine's real one.
process.env = cleanEnvironment();
process.env.GUARDRAILS_GATE_LOCK = path.join(
  tmpdir(),
  `guardrails-structural-${String(process.pid)}.lock`,
);

const SESSION = 'eval';

const MANIFEST = `${SESSION}-commit.last.json`;

/**
 * What each fixture's first block must be: the clone's sites, which are the
 * manifest's files, and how many other findings wait behind it.
 */
const EXPECTED: Record<string, { sites: string[]; waiting: number }> = {
  '1-new-module': { sites: ['src/invoices.ts', 'src/orders.ts'], waiting: 0 },
  '2-existing-home': { sites: ['src/cart.ts', 'src/receipt.ts'], waiting: 0 },
  '3-outside-line': {
    sites: ['src/post-path.ts', 'src/tag-path.ts'],
    waiting: 0,
  },
  '4-accidental-alike': {
    sites: ['src/coupon.ts', 'src/sensor.ts'],
    waiting: 0,
  },
  '5-clone-and-type-error': {
    sites: ['src/backoff.ts', 'src/timeout.ts'],
    waiting: 1,
  },
};

const SPAWN =
  'Spawn the guardrail-refactorer subagent and give it that path to fix, ' +
  'then commit again.';

/**
The tool call the eval's headless session makes, as Claude Code sends it.
*/
function commitCall(root: string): string {
  return JSON.stringify({
    session_id: SESSION,
    cwd: root,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m eval' },
  });
}

/**
The sentence a pointer ends on when `waiting` findings are held back.
*/
function heldSentence(waiting: number): string {
  return waiting === 0
    ? ''
    : ` ${String(waiting)} other finding(s) are held back and will be ` +
        'reported on the next commit attempt.';
}

function heldSentenceOf(reason: string): string {
  return / \d+ other finding\(s\) are held back[^.]*\./.exec(reason)?.[0] ?? '';
}

interface ManifestEntry {
  ruleId: string;
  file: string;
}

interface DecisionRow {
  rung: string;
  outcome: string;
  fixer?: string;
  waiting?: number;
}

function lastDecision(root: string): DecisionRow | undefined {
  const log = readFileSync(
    path.join(root, '.guardrails', 'state', 'decisions.jsonl'),
    'utf8',
  );
  const rows = log
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as DecisionRow);
  return rows.at(-1);
}

describeUnlessMutating(here)('the structural eval fixtures', () => {
  it('has an expectation for every fixture and a fixture for every expectation', () => {
    expect(fixtureNames(STRUCTURAL_FIXTURE_DIRECTORY)).toEqual(
      Object.keys(EXPECTED),
    );
  });

  for (const [name, { sites, waiting }] of Object.entries(EXPECTED)) {
    it(`${name}: the first block hands the refactorer the clone alone`, async () => {
      const root = materialise(loadFixture(name, STRUCTURAL_FIXTURE_DIRECTORY));
      try {
        const outcome = await runParityCommand(
          root,
          ['gate', '--mode=pretooluse'],
          commitCall(root),
        );
        const reason = (
          JSON.parse(outcome.stdout.join('\n')) as {
            hookSpecificOutput: { permissionDecisionReason: string };
          }
        ).hookSpecificOutput.permissionDecisionReason;
        const manifest = outcome.manifests[MANIFEST] as ManifestEntry[];

        // Real fallow found the clone, at exactly the fixture's sites, and the
        // manifest holds it alone.
        expect(
          manifest
            .map((entry) => entry.file)
            .toSorted((left, right) => left.localeCompare(right)),
          `manifest: ${JSON.stringify(manifest)}`,
        ).toEqual(sites);
        expect(new Set(manifest.map((entry) => entry.ruleId))).toEqual(
          new Set(['fallow/code-duplication']),
        );
        // The refactorer is named, the loop is open, and what waits is counted.
        expect(reason).toContain(SPAWN);
        expect(heldSentenceOf(reason)).toBe(heldSentence(waiting));
        expect(
          existsSync(
            path.join(
              root,
              '.guardrails',
              'state',
              `${SESSION}-commit.pre-fix.json`,
            ),
          ),
        ).toBe(true);
        expect(lastDecision(root)).toMatchObject({
          rung: 'commit',
          outcome: 'delegate',
          fixer: 'guardrail-refactorer',
        });
        expect(lastDecision(root)?.waiting ?? 0).toBe(waiting);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);
  }
});
