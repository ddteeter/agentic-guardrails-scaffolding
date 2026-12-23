/**
`guardrails swift-mutate --all` at the CLI (#395): the lock it asks for
and the code it exits with. What it runs is stood in for, because a run
from source has no built CLI to start under a lock.
*/

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCommand } from '../src/cli-core.js';
import { swiftMutateAll } from '../src/swift-mutate-all.js';

vi.mock('../src/swift-mutate-all.js', () => ({ swiftMutateAll: vi.fn() }));

// See cli-core.test.ts: a hook's environment must not re-root these runs.
delete process.env.CLAUDE_PROJECT_DIR;

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-cli-swift-mutate-all-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function exitOf(
  found: { ruleId: string; severity: 'error' | 'warn' }[],
  env?: NodeJS.ProcessEnv,
) {
  vi.mocked(swiftMutateAll).mockResolvedValue(
    found.map((violation) => ({
      ...violation,
      file: 'A.swift',
      message: 'said',
      fixable: false,
      tool: 'guardrails',
    })),
  );
  const said: string[] = [];
  const code = await runCommand('swift-mutate', ['--all'], {
    cwd: root,
    exec: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }),
    readStdin: () => Promise.resolve(''),
    selfPath: path.join(root, 'node_modules', 'guardrails-core', 'cli.mjs'),
    stdout: () => {
      // Nothing is printed there.
    },
    stderr: (text) => {
      said.push(text);
    },
    ...(env !== undefined && { env }),
  });
  const handed = vi.mocked(swiftMutateAll).mock.lastCall?.[0];
  return { code, said, handed };
}

describe('guardrails swift-mutate --all', () => {
  it('waits for the machine’s lock as a push does', async () => {
    const { handed } = await exitOf([], {});

    expect(handed?.mutationLock?.waitAs).toBe('push');
    expect(handed?.mutationLock?.path).toMatch(/gate\.lock$/);
    expect(handed?.repoRoot).toBe(root);
    // A repository that configures no stacks hands on none to mutate.
    expect(handed?.stacks).toStrictEqual([]);
    expect(handed?.resolveBin('no-such-tool')).toContain('no-such-tool');
  });

  it('takes no lock on a CI runner, by the environment it is given or its own', async () => {
    const given = await exitOf([], { CI: 'true' });
    expect(given.handed).toHaveProperty('mutationLock', undefined);

    vi.stubEnv('CI', 'true');
    const inherited = await exitOf([]);
    expect(inherited.handed).toHaveProperty('mutationLock', undefined);
    const cleared = await exitOf([], {});
    expect(cleared.handed?.mutationLock).toBeDefined();
  });

  it('leaves its record, and adds it to the job’s summary page', async () => {
    const page = path.join(root, 'step.md');
    await exitOf([], { GITHUB_STEP_SUMMARY: page });

    const kept = path.join(root, '.guardrails/mutation/.run/summary.md');
    expect(readFileSync(page, 'utf8')).toContain('No package was mutated');
    expect(readFileSync(kept, 'utf8')).toBe(readFileSync(page, 'utf8'));
  });

  it('exits 0 and says so when nothing was found', async () => {
    const { code, said } = await exitOf([], {});

    expect(code).toBe(0);
    expect(said).toStrictEqual(['guardrails: clean (0 violations).\n']);
  });

  it.each([
    ['a survivor', 'swift-mutate/survived', 'error' as const, 1],
    ['a warning', 'swift-mutate/noted', 'warn' as const, 0],
    [
      'a lock it never got',
      'guardrails/mutation-lock-timeout',
      'error' as const,
      75,
    ],
  ])('prints %s and exits by it', async (_what, ruleId, severity, expected) => {
    const { code, said } = await exitOf([{ ruleId, severity }], {});

    expect(code).toBe(expected);
    expect(said[0]).toBe(`A.swift:? [${ruleId}] said (guardrails)\n`);
  });
});
