/**
`mutationCache.invalidation` reaches the rewriter through both gates.

The rule itself is tested in `verify/prepare-cache.test.ts`; this pins the
wiring, which is the part that regresses silently — the key would parse, be
forwarded nowhere, and every gate would quietly run the default. The fixture
is described in `mutation-cache-fixture.ts`; the CLI's half of the wiring is
in `cli-core.test.ts`.
*/
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import type { Exec } from '../src/exec.js';
import { runCommitGate, runStopGate } from '../src/gate.js';
import type { GateConfig } from '../src/gate-decision.js';
import type { CacheInvalidation } from '../src/verify/incremental-cache.js';
import { defaultConfig } from '../src/config.js';
import type { TracingLimits } from '../src/verify/importing-tests.js';
import { DEFAULT_TRACING } from '../src/verify/index.js';
import { parseRuns } from '../src/run-log.js';
import {
  computeFingerprint,
  serializeFingerprint,
} from '../src/verify/cache-fingerprint.js';
import {
  CHANGED_FILES,
  SEED_COMMAND,
  STRYKER_CONFIG,
  SUPPORT_CHANGED_FILES,
  keptKills,
  keptKillsOf,
  seedFixtureExec,
  writeCacheFixture,
  writeSeedFixture,
  writeSupportFixture,
} from './mutation-cache-fixture.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-cache-wiring-'));
  writeCacheFixture(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const config: GateConfig = {
  maxAttempts: 3,
  recurThreshold: 3,
  graduationThreshold: 3,
  fastFixer: 'guardrail-fixer',
  thoroughFixer: 'guardrail-fixer-thorough',
};

const exec: Exec = (command, args) =>
  Promise.resolve({
    stdout: args.includes('--name-only') ? CHANGED_FILES : '',
    stderr: '',
    code: 0,
  });

describe.each<[string, CacheInvalidation | undefined, number]>([
  ['targeted, by default', undefined, 0],
  ['any-test-change, when asked', 'any-test-change', 1],
])('the cache rule the gates apply: %s', (_label, invalidation, kills) => {
  const policy = { mutationCacheInvalidation: invalidation };

  it('is the stop gate’s', async () => {
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'stop' },
      ...policy,
    });
    expect(keptKills(root)).toBe(kills);
  });

  it('is the commit gate’s', async () => {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      ...policy,
    });
    expect(keptKills(root)).toBe(kills);
  });
});

/**
Everything a commit gate over `src/foo.ts` alone wrote to stderr.
*/
async function said(): Promise<string> {
  const written: string[] = [];
  const spy: MockInstance = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
  try {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: (command, args) =>
        Promise.resolve({
          stdout: args.includes('--name-only') ? 'src/foo.ts\n' : '',
          stderr: '',
          code: 0,
        }),
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
    });
    return written.join('');
  } finally {
    spy.mockRestore();
  }
}

describe('what the gate says of the local mutation cache (#473)', () => {
  it('says what a test changed on the base cost it', async () => {
    const test = path.join(root, 'test', 'foo.test.ts');
    utimesSync(test, new Date(3_000_000), new Date(3_000_000));
    expect(await said()).toContain(
      "guardrails: mutation cache: dropped 1 of this checkout's cached result(s)",
    );
  });

  it('says nothing when it cost nothing', async () => {
    expect(await said()).not.toContain('guardrails: mutation cache:');
  });
});

/**
`mutationCache.seedFrom` reaches the seeder through both gates (#157). The
fixture's worktree has no cache; a gate that runs the seed leaves the CI
report's one kill behind, and one that does not leaves no cache at all.
*/
describe.each<
  [string, { command: string; timeoutSeconds: number } | undefined, number]
>([
  ['seeded, when configured', { command: SEED_COMMAND, timeoutSeconds: 5 }, 1],
  ['cold, by default', undefined, -1],
])('a fresh worktree’s mutation cache: %s', (_label, seed, kills) => {
  beforeEach(() => {
    writeSeedFixture(root);
  });

  const policy = { mutationCacheSeed: seed };

  it('is the stop gate’s', async () => {
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec: seedFixtureExec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'stop' },
      ...policy,
    });
    expect(keptKills(root)).toBe(kills);
  });

  it('is the commit gate’s', async () => {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: seedFixtureExec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      ...policy,
    });
    expect(keptKills(root)).toBe(kills);
  });
});

/**
The fixture's git, which also lists one tracked package.json.
*/
const tracking: Exec = (command, args) =>
  args[0] === 'ls-files' && args.includes('*/package.json')
    ? Promise.resolve({ stdout: 'package.json\0', stderr: '', code: 0 })
    : exec(command, args);

function writtenSidecar(): string {
  return readFileSync(
    path.join(root, 'reports', 'stryker-incremental.fingerprint.json'),
    'utf8',
  );
}

/**
The fingerprint's dependency pins reach the sidecar through both gates
(#177), with `mutationCache.verdictDependencies` added to them. The
fixture tracks one manifest depending on an installed `zod`.
*/
describe.each<[string, readonly string[] | undefined, string[]]>([
  ['by default', undefined, ['zod@4.1.0']],
  ['with extra names', ['extra'], ['extra@missing', 'zod@4.1.0']],
])('the fingerprint’s dependency pins, %s', (_label, extra, pins) => {
  beforeEach(() => {
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ dependencies: { zod: '*' } }),
    );
    mkdirSync(path.join(root, 'node_modules', 'zod'), { recursive: true });
    writeFileSync(
      path.join(root, 'node_modules', 'zod', 'package.json'),
      JSON.stringify({ name: 'zod', version: '4.1.0' }),
    );
  });

  function expectedSidecar(): string {
    const fingerprint = computeFingerprint({
      strykerVersion: '10.0.0',
      config: STRYKER_CONFIG,
      dependencies: { pins },
    });
    return fingerprint === undefined ? '' : serializeFingerprint(fingerprint);
  }

  it('is the stop gate’s', async () => {
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec: tracking,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'stop' },
      mutationVerdictDependencies: extra,
    });
    expect(writtenSidecar()).toBe(expectedSidecar());
  });

  it('is the commit gate’s', async () => {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: tracking,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      mutationVerdictDependencies: extra,
    });
    expect(writtenSidecar()).toBe(expectedSidecar());
  });
});

const supportExec: Exec = (command, args) =>
  Promise.resolve({
    stdout: args.includes('--name-only') ? SUPPORT_CHANGED_FILES : '',
    stderr: '',
    code: 0,
  });

function supportKills(): [number, number] {
  return [keptKillsOf(root, 'src/foo.ts'), keptKillsOf(root, 'src/bar.ts')];
}

/**
A changed test-support file reaches the import graph through both gates
(#197): traced by the repo's own TypeScript, it costs only the kill of the
test that imports it, unless `mutationCache.maxTracedModules` is too small
to trace that far, which discards both.
*/
// A run given no tracing (a library caller of `runVerify`) traces as a repo
// with no `mutationCache` section does: the two defaults must not drift.
it('traces by the config’s defaults when given no tracing (#265)', () => {
  const { maxTracedModules, runtimeModules } = defaultConfig().mutationCache;
  expect(DEFAULT_TRACING).toEqual({
    maxModules: maxTracedModules,
    runtimeModules,
  });
});

/**
The tracing a test-support run gets: the default, or `cap` modules.
*/
function tracing(cap: number | undefined): TracingLimits | undefined {
  return cap === undefined
    ? undefined
    : { maxModules: cap, runtimeModules: [] };
}

describe.each<[string, number | undefined, [number, number]]>([
  ['traced, by default', undefined, [0, 1]],
  ['refused, past the module cap', 1, [-1, -1]],
])('a test-support change: %s', (_label, cap, expected) => {
  beforeEach(() => {
    writeSupportFixture(root);
  });

  it('is the stop gate’s', async () => {
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec: supportExec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'stop' },
      mutationCacheTracing: tracing(cap),
    });
    expect(supportKills()).toEqual(expected);
  });

  it('is the commit gate’s', async () => {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: supportExec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      mutationCacheTracing: tracing(cap),
    });
    expect(supportKills()).toEqual(expected);
  });
});

function logged(): ReturnType<typeof parseRuns> {
  const file = path.join(root, 'gate.lock.runs.jsonl');
  return existsSync(file) ? parseRuns(readFileSync(file, 'utf8')) : [];
}

/**
Every analyzer off but stryker, so a gate's verdict is stryker's alone.
*/
const ONLY_STRYKER = {
  eslint: 'off',
  tsc: 'off',
  knip: 'off',
  'npm-peers': 'off',
  'dependency-cruiser': 'off',
  stryker: 'required',
  dupes: 'off',
  complexity: 'off',
} as const;

/**
Both gates write their row to the run log beside the gate lock (#176). The
fixture's fake git answers everything with success, so it reads as a
machine with `lockf`, and the lock file is a real one in the temp repo.
*/
describe('the gates’ rows in the run log', () => {
  const lockConfig = {
    commitWaitSeconds: 60,
    pushWaitSeconds: 60,
    stopGraceSeconds: 1,
    minHoldSeconds: 1200,
  };

  it('is written by the commit gate, with its stryker part', async () => {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
    expect(logged()).toMatchObject([
      {
        kind: 'gate',
        rung: 'commit',
        repo: path.basename(root),
        stryker: { files: 1, cache: { local: 'kept', seed: 'off' } },
      },
    ]);
  });

  it('is written by the stop gate when stryker had something in scope', async () => {
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'stop' },
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
    expect(logged()).toMatchObject([{ kind: 'gate', rung: 'stop' }]);
  });

  it('is written by a stop gate with nothing to mutate (#284)', async () => {
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec,
      config,
      resolveBin: (tool) => tool,
      analyzers: { stryker: 'off' },
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({ kind: 'gate', rung: 'stop' });
    expect(logged()[0]).not.toHaveProperty('stryker');
  });

  /**
  The fixture's git, with a stryker that leaves an empty report behind, so
  the gate has nothing to block on.
  */
  const passing: Exec = (command, args) => {
    const line = new Set([command, ...args]);
    if (line.has('stryker') && line.has('run')) {
      mkdirSync(path.join(root, 'reports', 'mutation'), { recursive: true });
      writeFileSync(
        path.join(root, 'reports', 'mutation', 'mutation.json'),
        '{"files":{}}',
      );
    }
    return exec(command, args);
  };

  const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

  /**
  `passing`, answering the questions a row asks (#284) as a checkout does:
  HEAD names a commit, the branch changed one file and the index another,
  and the working tree has a fingerprint.
  */
  const checkout: Exec = (command, args) => {
    const line = args.join(' ');
    const answers: Record<string, string> = {
      'rev-parse --verify --quiet HEAD': `${HEAD_SHA}\n`,
      'diff --numstat -z main': '3\t1\tsrc/foo.ts\0',
      'diff --cached --numstat -z': '2\t0\tsrc/foo.ts\0README.md\0',
      'rev-parse --git-path index': '.git/index\n',
      'write-tree': 'TREE1\n',
    };
    const answer = answers[line];
    return answer === undefined
      ? passing(command, args)
      : Promise.resolve({ stdout: answer, stderr: '', code: 0 });
  };

  const NOTHING_ON = { ...ONLY_STRYKER, stryker: 'off' } as const;

  function stopTurn(
    analyzers: Record<string, 'off' | 'required'>,
    git: Exec = checkout,
  ) {
    return runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec: git,
      config,
      resolveBin: (tool) => tool,
      analyzers,
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
  }

  it('says what a stop turn checked: its analyzers, head and change set (#284)', async () => {
    await stopTurn({ stryker: 'off' });
    const [row] = logged();
    expect(row).toMatchObject({
      rung: 'stop',
      cached: false,
      head: HEAD_SHA,
      diff: { files: 1, tsFiles: 1, added: 3, removed: 1 },
    });
    const analyzers = row?.kind === 'gate' ? row.analyzers : undefined;
    expect(analyzers?.ran.map(({ tool }) => tool)).toEqual(['eslint', 'tsc']);
    expect(analyzers?.skipped).toContainEqual({
      tool: 'stryker',
      provider: '@stryker-mutator/core',
      why: 'off',
    });
    expect(analyzers?.skipped).toContainEqual({
      tool: 'knip',
      provider: 'knip',
      why: 'rung',
    });
  });

  it('lists the untracked files once for the audit and the row, not twice', async () => {
    const listed: string[] = [];
    await stopTurn(NOTHING_ON, (command, args) => {
      if (args.includes('--others')) {
        listed.push(args.join(' '));
      }
      return checkout(command, args);
    });
    // One for the audit and the row, one for verify's change set.
    expect(listed).toHaveLength(2);
  });

  it("counts an untracked file's lines in the stop row, from the audit's read (#284)", async () => {
    writeFileSync(path.join(root, 'notes.ts'), 'one\ntwo\n');
    await stopTurn(NOTHING_ON, (command, args) =>
      args.includes('--others')
        ? Promise.resolve({ stdout: 'notes.ts\n', stderr: '', code: 0 })
        : checkout(command, args),
    );
    const [row] = logged();
    expect(row).toMatchObject({
      rung: 'stop',
      diff: { files: 2, tsFiles: 2, added: 5, removed: 1 },
    });
  });

  it('writes a stop turn that could not read its diff, without its change set (#284)', async () => {
    await stopTurn(NOTHING_ON, (command, args) =>
      args.join(' ') === 'diff HEAD'
        ? Promise.resolve({
            stdout: '',
            stderr: '',
            code: 0,
            signal: 'SIGTERM',
          })
        : checkout(command, args),
    );
    const [row] = logged();
    expect(row).toMatchObject({
      rung: 'stop',
      outcome: 'block',
      head: HEAD_SHA,
    });
    for (const part of ['cached', 'diff', 'analyzers']) {
      expect(row).not.toHaveProperty(part);
    }
  });

  it('writes a cached stop turn, with no analyzers (#284)', async () => {
    await stopTurn(NOTHING_ON);
    await stopTurn(NOTHING_ON);
    const [first, second] = logged();
    expect(first).toMatchObject({ cached: false });
    expect(first).toHaveProperty('analyzers');
    expect(second).toMatchObject({
      rung: 'stop',
      outcome: 'pass',
      cached: true,
      head: HEAD_SHA,
      diff: { files: 1, tsFiles: 1, added: 3, removed: 1 },
    });
    expect(second).not.toHaveProperty('analyzers');
  });

  it('says what a commit checked: its analyzers and its staged change set (#284)', async () => {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: checkout,
      config,
      resolveBin: (tool) => tool,
      analyzers: ONLY_STRYKER,
      changedScope: 'staged',
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
    const [row] = logged();
    expect(row).toMatchObject({
      rung: 'commit',
      cached: false,
      head: HEAD_SHA,
      diff: { files: 2, tsFiles: 1, added: 2, removed: 0 },
      analyzers: {
        ran: [
          {
            tool: 'stryker',
            provider: '@stryker-mutator/core',
            ms: expect.any(Number),
          },
        ],
      },
    });
    expect(
      row?.kind === 'gate' && row.analyzers?.skipped.map(({ why }) => why),
    ).toEqual(Array.from({ length: 7 }, () => 'off'));
  });

  function pushTurn() {
    return runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: checkout,
      config,
      resolveBin: (tool) => tool,
      analyzers: ONLY_STRYKER,
      profile: 'push',
      changedScope: 'branch',
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
  }

  it('writes a remembered push as cached, with no analyzers (#284)', async () => {
    await pushTurn();
    const second = await pushTurn();
    expect(second.cached).toBe(true);
    const [, row] = logged();
    expect(row).toMatchObject({
      rung: 'push',
      outcome: 'pass',
      cached: true,
      head: HEAD_SHA,
      diff: { files: 1, tsFiles: 1, added: 3, removed: 1 },
    });
    expect(row).not.toHaveProperty('analyzers');
  });

  it.each<[string, Exec, Partial<GateConfig>, string]>([
    ['a delegation', exec, {}, 'block'],
    ['an escalation', exec, { maxAttempts: 0 }, 'block'],
    ['a clean turn', passing, {}, 'pass'],
  ])('records the stop gate’s %s', async (_label, run, change, outcome) => {
    await runStopGate({
      repoRoot: root,
      sessionId: 'sid',
      baseBranch: 'main',
      exec: run,
      config: { ...config, ...change },
      resolveBin: (tool) => tool,
      analyzers: ONLY_STRYKER,
      analyzerRungs: { stryker: 'stop' },
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
    expect(logged()[0]?.kind === 'gate' && logged()[0]).toMatchObject({
      outcome,
    });
  });

  it.each<[string, Exec, string]>([
    ['a block', exec, 'block'],
    ['a pass', passing, 'pass'],
  ])('records the commit gate’s %s', async (_label, run, outcome) => {
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      exec: run,
      config,
      resolveBin: (tool) => tool,
      analyzers: ONLY_STRYKER,
      mutationLock: { path: path.join(root, 'gate.lock'), config: lockConfig },
    });
    expect(logged()[0]).toMatchObject({ outcome });
  });

  it('warns on stderr, and still answers, when its row cannot be written', async () => {
    mkdirSync(path.join(root, 'gate.lock.runs.jsonl'));
    const stderr: MockInstance<typeof process.stderr.write> = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true);
    try {
      const result = await runCommitGate({
        repoRoot: root,
        baseBranch: 'main',
        exec: passing,
        config,
        resolveBin: (tool) => tool,
        analyzers: ONLY_STRYKER,
        mutationLock: {
          path: path.join(root, 'gate.lock'),
          config: lockConfig,
        },
      });
      expect(result).toBeDefined();
      const lines = stderr.mock.calls.map(([chunk]) => String(chunk));
      expect(
        lines.filter((line) =>
          /^guardrails: could not write the run log \(.+\)\.\n$/.test(line),
        ),
      ).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });
});
