/**
`swift-mutate` in the Swift analyzer table (GR-15): what the table hands
the analyzer. The manifest comes from the run's own `dump-package`, the
changed lines from the diff the changed-file list comes from, and the
runner is this Node and guardrails-core's CLI, started under the
machine's lock from the repository root.
*/

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { MutationLock } from '../../src/mutation-lock.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type MutationSeams,
  type SwiftSeams,
  nodeMutationSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import type { Violation } from '../../src/violation.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';
const TIER = 'ios/Packages/Core/Sources/Core/Tier.swift';
const REQUEST = '.guardrails/mutation/ios__Packages__Core/request.json';
const REPORT = '/repo/.guardrails/mutation/ios__Packages__Core/report.json';

const STACK: StackConfig = {
  pack: 'swift',
  root: 'ios',
  exclude: [],
  wholeProjectTrigger: 'stack-changes',
  debugTargets: [],
  developerDir: XCODE,
  mutate: ['ios/Packages/*/Sources/**'],
};

const MANIFEST = JSON.stringify({
  name: 'Core',
  dependencies: [],
  products: [],
  targets: [
    { name: 'Core', type: 'regular', dependencies: [] },
    {
      name: 'CoreTests',
      type: 'test',
      dependencies: [{ byName: ['Core', null] }],
    },
  ],
});

const DIFF = [
  `diff --git a/${TIER} b/${TIER}`,
  `--- a/${TIER}`,
  `+++ b/${TIER}`,
  '@@ -4,0 +5,2 @@',
  '+    let one = 1',
  '+    let two = 2',
  '',
].join('\n');

const SURVIVOR = JSON.stringify({
  schemaVersion: '1',
  thresholds: { high: 100, low: 100 },
  files: {
    [TIER]: {
      language: 'swift',
      source: '',
      mutants: [
        {
          id: '0',
          mutatorName: 'IntegerLiteral',
          replacement: '2',
          status: 'Survived',
          location: {
            start: { line: 5, column: 15 },
            end: { line: 5, column: 16 },
          },
        },
      ],
    },
  },
});

const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', code: 0 });

let directory = '';
let lock: MutationLock;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-mutate-'));
  lock = {
    path: path.join(directory, 'gate.lock'),
    config: {
      commitWaitSeconds: 0,
      pushWaitSeconds: 900,
      stopGraceSeconds: 30,
      minHoldSeconds: 1200,
    },
  };
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface Given {
  /**
  Is the machine's lock held by someone else?
  */
  isLockBusy?: boolean;
  hasRunner?: boolean;
  hasXcode?: boolean;
  /**
  The stack's changed files; one Swift file in scope unless given.
  */
  files?: string[];
  /**
  Does the package's manifest support only iOS (#415)?
  */
  isIosOnly?: boolean;
}

/**
The package's manifest, supporting only iOS.
*/
const IOS_ONLY_MANIFEST = JSON.stringify({
  ...(JSON.parse(MANIFEST) as Record<string, unknown>),
  platforms: [{ platformName: 'ios', version: '26.0', options: [] }],
});

/**
What `swift` answers: the package's manifest.
*/
function toolAnswer(command: string, given: Given): ExecResult | undefined {
  if (command !== 'swift') {
    return undefined;
  }
  return ok(given.isIosOnly === true ? IOS_ONLY_MANIFEST : MANIFEST);
}

/**
What git answers: a merge base, and the branch's diff.
*/
function gitAnswer(line: string): ExecResult | undefined {
  if (line.startsWith('git merge-base')) {
    return ok(`${'a'.repeat(40)}\n`);
  }
  return line.startsWith('git diff') ? ok(DIFF) : undefined;
}

/**
What the locker answers: this machine has `lockf`, and it is busy when
`given` says so.
*/
function lockerAnswer(
  command: string,
  args: readonly string[],
  given: Given,
): ExecResult | undefined {
  if (command === 'sh') {
    return { ...ok(), code: args.at(-1)?.endsWith(' lockf') === true ? 0 : 1 };
  }
  if (command === 'lockf') {
    return { ...ok(), code: given.isLockBusy === true ? 75 : 0 };
  }
  return undefined;
}

function world(given: Given = {}) {
  const spawned: { line: string; cwd: string | undefined }[] = [];
  const written = new Map<string, string>();
  const removed: string[] = [];
  const askedBeside: string[] = [];
  const exec: Exec = (command, args, options) => {
    const line = [command, ...args].join(' ');
    spawned.push({ line, cwd: options?.cwd });
    return Promise.resolve(
      toolAnswer(command, given) ??
        gitAnswer(line) ??
        lockerAnswer(command, args, given) ??
        ok(),
    );
  };
  const seams: SwiftSeams = {
    env: () => ({ PATH: '/bin' }),
    exists: (file) =>
      [
        ...(given.hasXcode === false ? [] : [`${XCODE}/usr/bin/xcodebuild`]),
        '/repo/ios/Packages/Core/Package.swift',
      ].includes(file),
    realpath: (given_) => given_,
    glob: () => [],
    readFile: (file) => (file === REPORT ? SURVIVOR : undefined),
    removeFile: (file) => {
      removed.push(file);
    },
  };
  const mutation: MutationSeams = {
    writeFile: (file, text) => {
      written.set(file, text);
    },
    newId: () => 'run-1',
    runner: (moduleUrl) => {
      askedBeside.push(moduleUrl);
      return given.hasRunner === false
        ? undefined
        : { command: '/usr/bin/node', args: ['/pkg/dist/cli.mjs'] };
    },
  };
  const analyzer = swiftAnalyzers({ seams, mutation }).find(
    (candidate) => candidate.tool === 'swift-mutate',
  );
  if (analyzer === undefined) {
    throw new Error('the Swift pack has no swift-mutate analyzer');
  }
  const run = (
    options: {
      profile?: Rung;
      baseBranch?: string;
      changedScope?: 'branch' | 'staged';
      mutationLock?: MutationLock;
      progress?: (line: string) => void;
    } = {},
  ): Promise<Violation[]> =>
    analyzer.run(
      { exec, repoRoot: '/repo', ...options },
      (tool) => tool,
      given.files ?? [TIER],
      STACK,
    );
  const request = (): Record<string, unknown> =>
    JSON.parse(written.get(`/repo/${REQUEST}`) ?? '{}') as Record<
      string,
      unknown
    >;
  return { analyzer, run, spawned, written, removed, request, askedBeside };
}

const RUNNER = `/usr/bin/node /pkg/dist/cli.mjs swift-mutate --request ${REQUEST}`;

describe('swift-mutate in the Swift table', () => {
  it('names each run apart from the last (#395)', () => {
    const { newId } = nodeMutationSeams;
    expect(newId()).toMatch(/^[\da-f-]{36}$/);
    expect(newId()).not.toBe(newId());
  });

  it('is a changed-files analyzer of the toolchain, at the push rung', () => {
    const { tool, provider, minRung, scope } = world().analyzer;

    expect({ tool, provider, minRung, scope }).toStrictEqual({
      tool: 'swift-mutate',
      provider: 'swift',
      minRung: 'push',
      scope: 'changed-files',
    });
  });

  it('dumps the package’s manifest, reads the branch’s changed lines, and starts the runner from the repository root', async () => {
    const made = world();

    const violations = await made.run({ profile: 'push', baseBranch: 'main' });

    expect(
      violations.map(({ ruleId, file, line }) => [ruleId, file, line]),
    ).toStrictEqual([['swift-mutate/survived', TIER, 5]]);
    expect(
      made.spawned.filter(({ line }) => line.startsWith('swift ')),
    ).toStrictEqual([
      {
        line: 'swift package dump-package --package-path /repo/ios/Packages/Core',
        cwd: '/repo/ios',
      },
    ]);
    expect(made.spawned.at(-1)).toStrictEqual({ line: RUNNER, cwd: '/repo' });
    expect(
      made.spawned.some(
        ({ line }) =>
          line.startsWith('git diff --unified=0') &&
          line.endsWith(' ' + 'a'.repeat(40)),
      ),
    ).toBe(true);
    expect(made.request()).toMatchObject({
      packageRoot: 'ios/Packages/Core',
      files: [{ path: 'Sources/Core/Tier.swift', ranges: [[5, 6]] }],
      testFilter: ['CoreTests'],
      developerDir: XCODE,
      run: { id: 'run-1', rung: 'push', scope: 'changed' },
    });
    expect(made.removed).toStrictEqual([REPORT]);
  });

  it('reads the index’s changed lines for a staged run', async () => {
    const made = world();

    await made.run({
      profile: 'commit',
      baseBranch: 'main',
      changedScope: 'staged',
    });

    expect(
      made.spawned
        .filter(({ line }) => line.startsWith('git '))
        .map(({ line }) => line.split(' ').at(-1)),
    ).toStrictEqual(['--cached']);
  });

  it('mutates whole files, and asks git nothing, when it is handed no base', async () => {
    const made = world();

    await made.run({ profile: 'push' });

    expect(
      made.spawned.filter(({ line }) => line.startsWith('git ')),
    ).toStrictEqual([]);
    expect(made.request()).toMatchObject({
      files: [{ path: 'Sources/Core/Tier.swift' }],
      run: { id: 'run-1', rung: 'push', scope: 'whole' },
    });
    expect(JSON.stringify(made.request())).not.toContain('ranges');
  });

  it('holds the machine’s lock around the runner', async () => {
    const made = world();

    await made.run({ profile: 'push', baseBranch: 'main', mutationLock: lock });

    const last = made.spawned.at(-1);
    expect(last?.cwd).toBe('/repo');
    expect(last?.line.startsWith('lockf ')).toBe(true);
    expect(last?.line).toContain(` 900 ${lock.path} ${RUNNER}`);
  });

  it('defers, at a rung that does not wait, when the lock is busy', async () => {
    const made = world({ isLockBusy: true });

    const violations = await made.run({
      profile: 'commit',
      baseBranch: 'main',
      mutationLock: lock,
    });

    expect(violations.map(({ ruleId, file }) => [ruleId, file])).toStrictEqual([
      ['guardrails/mutation-deferred', TIER],
    ]);
    expect(violations[0]?.message).toContain(
      'mutation-tested at the push rung',
    );
    expect(made.spawned.some(({ line }) => line.includes('--request'))).toBe(
      false,
    );
  });

  it('runs as the stop rung when it is handed none', async () => {
    const made = world({ isLockBusy: true });

    const violations = await made.run({
      baseBranch: 'main',
      mutationLock: lock,
    });

    expect(violations[0]?.message).toContain(
      'mutation-tested at the commit rung',
    );
  });

  it('hands the lock’s own lines to the run’s progress', async () => {
    const made = world({ isLockBusy: true });
    const lines: string[] = [];

    const violations = await made.run({
      profile: 'push',
      baseBranch: 'main',
      mutationLock: lock,
      progress: (line) => {
        lines.push(line);
      },
    });

    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/mutation-lock-timeout',
    ]);
    expect(lines.join('\n')).toContain('waiting for the mutation lock');
  });

  it('writes those lines to stderr when the run names no progress', async () => {
    const made = world({ isLockBusy: true });
    const said: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      said.push(String(text));
      return true;
    });

    await made.run({ profile: 'push', baseBranch: 'main', mutationLock: lock });

    expect(said.join('')).toMatch(/waiting for the mutation lock.*\n/);
  });

  it('looks for the built CLI beside its own module', async () => {
    const made = world();

    await made.run({ profile: 'push' });

    expect(made.askedBeside).toHaveLength(1);
    expect(made.askedBeside[0]).toMatch(/^file:.*\/swift-pack\/analyzers\.ts$/);
  });

  it('does nothing at all, not even look for an Xcode, when no Swift file changed', async () => {
    const made = world({
      hasXcode: false,
      files: ['ios/.swiftlint.yml', 'ios/Packages/Core/README.md'],
    });

    expect(
      await made.run({ profile: 'push', baseBranch: 'main' }),
    ).toStrictEqual([]);
    expect(made.spawned).toStrictEqual([]);
  });

  it('reports the missing Xcode once a Swift file did change', async () => {
    const made = world({ hasXcode: false });

    const violations = await made.run({ profile: 'push', baseBranch: 'main' });

    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('has no Xcode');
  });

  it.each(['push', 'ci'] as const)(
    'at %s leaves an iOS-only package out, says so, and starts no runner (#415)',
    async (profile) => {
      const made = world({ isIosOnly: true });
      const said: string[] = [];

      const violations = await made.run({
        profile,
        baseBranch: 'main',
        progress: (line) => {
          said.push(line);
        },
      });

      expect(violations).toStrictEqual([]);
      expect(said).toStrictEqual([
        'guardrails: swift-mutate: ios/Packages/Core supports only iOS, and ' +
          'is not tested (#415).',
      ]);
      expect(made.spawned.some(({ line }) => line === RUNNER)).toBe(false);
      expect(made.written.size).toBe(0);
    },
  );

  it('says there is no runner when the built CLI is not there', async () => {
    const made = world({ hasRunner: false });

    const violations = await made.run({ profile: 'push', baseBranch: 'main' });

    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('built CLI');
    expect(made.written.size).toBe(0);
  });
});

describe('nodeMutationSeams', () => {
  it('writes a file under directories it makes', () => {
    const file = path.join(directory, 'a/b/request.json');

    nodeMutationSeams.writeFile(file, 'one');
    nodeMutationSeams.writeFile(file, 'two');

    expect(readFileSync(file, 'utf8')).toBe('two');
  });

  it('finds no runner beside the source, which has no built CLI', () => {
    expect(nodeMutationSeams.runner(import.meta.url)).toBeUndefined();
  });

  it('finds the runner beside a module that has a CLI next to it', () => {
    const cli = path.join(directory, 'cli.mjs');
    nodeMutationSeams.writeFile(cli, '');

    expect(
      nodeMutationSeams.runner(
        pathToFileURL(path.join(directory, 'x.mjs')).href,
      ),
    ).toStrictEqual({ command: process.execPath, args: [cli] });
  });
});
