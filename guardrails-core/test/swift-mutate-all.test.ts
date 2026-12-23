/**
`swift-mutate --all` (#395): which files it hands the Swift pack's own
analyzer, and that it never reads clean having mutated nothing.
*/

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../src/exec.js';
import type { StackConfig } from '../src/packs/pack.js';
import { type WholeRun, swiftMutateAll } from '../src/swift-mutate-all.js';
import type { SwiftAnalyzer } from '../src/swift-pack/analyzers.js';
import type { Violation } from '../src/violation.js';

const SURVIVOR: Violation = {
  ruleId: 'swift-mutate/survived',
  file: 'ios/Sources/A.swift',
  message: 'survived',
  severity: 'error',
  fixable: false,
  tool: 'swift-mutate',
};

function stackAt(root: string, given: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root,
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    mutate: ['**/Sources/**'],
    ...given,
  };
}

interface Given extends Partial<WholeRun> {
  tracked?: string[];
  git?: Partial<ExecResult>;
  /**
  What the analyzer does when it is run.
  */
  mutate?: (exec: Exec) => Promise<Violation[]>;
}

function resultOf(given: Partial<ExecResult> = {}): ExecResult {
  return { stdout: '', stderr: '', code: 0, ...given };
}

async function ran({ tracked = [], git, mutate, ...given }: Given = {}) {
  const asked: { line: string; cwd: string | undefined }[] = [];
  const handed: {
    options: Omit<Parameters<SwiftAnalyzer['run']>[0], 'exec'>;
    bin: string;
    files: string[];
    stack: string;
  }[] = [];
  const analyzer = (tool: string): SwiftAnalyzer => ({
    tool,
    provider: 'swift',
    minRung: 'push',
    scope: 'changed-files',
    run: ({ exec, ...options }, resolveBin, files, stack) => {
      if (tool !== 'swift-mutate') {
        throw new Error(`${tool} is not this command's to run`);
      }
      handed.push({ options, bin: resolveBin('x'), files, stack: stack.root });
      return mutate?.(exec) ?? Promise.resolve([]);
    },
  });
  const violations = await swiftMutateAll({
    exec: (command, args, options) => {
      asked.push({ line: [command, ...args].join(' '), cwd: options?.cwd });
      return Promise.resolve(
        resultOf(
          command === 'git'
            ? { stdout: tracked.map((f) => `${f}\0`).join(''), ...git }
            : { spawnFailed: true },
        ),
      );
    },
    repoRoot: '/repo',
    resolveBin: (tool) => `/bin/${tool}`,
    stacks: [stackAt('ios')],
    stackProblems: [],
    mutationLock: undefined,
    analyzers: [analyzer('swift-test'), analyzer('swift-mutate')],
    ...given,
  });
  return { violations, asked, handed };
}

const rulesOf = (violations: readonly Violation[]): string[] =>
  violations.map(({ ruleId }) => ruleId);

/**
A developer directory that holds an `xcodebuild`, so that a test of the
real analyzer needs no Xcode: CI runs this suite on Linux.
*/
let developerDirectory = '';

beforeAll(() => {
  developerDirectory = mkdtempSync(
    path.join(tmpdir(), 'guardrails-mutate-all-'),
  );
  mkdirSync(path.join(developerDirectory, 'usr', 'bin'), { recursive: true });
  writeFileSync(path.join(developerDirectory, 'usr', 'bin', 'xcodebuild'), '');
});

afterAll(() => {
  rmSync(developerDirectory, { recursive: true, force: true });
});

describe('swiftMutateAll', () => {
  it('hands the analyzer every tracked file in scope, at ci, with the lock and no base branch', async () => {
    const mutationLock: WholeRun['mutationLock'] = {
      path: '/gate.lock',
      waitAs: 'push',
      config: {
        commitWaitSeconds: 0,
        pushWaitSeconds: 1,
        stopGraceSeconds: 1,
        minHoldSeconds: 1,
      },
    };
    const { violations, asked, handed } = await ran({
      tracked: [
        'ios/Sources/A.swift',
        'ios/Sources/notes.md',
        'ios/Tests/ATests.swift',
        'web/Sources/B.swift',
        'ios/Sources/C.swift',
      ],
      mutationLock,
      mutate: () => Promise.resolve([SURVIVOR]),
    });

    expect(asked).toStrictEqual([{ line: 'git ls-files -z', cwd: '/repo' }]);
    expect(handed).toStrictEqual([
      {
        options: { repoRoot: '/repo', profile: 'ci', mutationLock },
        bin: '/bin/x',
        files: ['ios/Sources/A.swift', 'ios/Sources/C.swift'],
        stack: 'ios',
      },
    ]);
    expect(violations).toStrictEqual([SURVIVOR]);
  });

  it('gives a file to the most specific stack only, and runs no stack of another pack', async () => {
    const { handed, violations } = await ran({
      tracked: ['Sources/A.swift', 'ios/Sources/B.swift', 'kt/Sources/C.swift'],
      stacks: [
        stackAt('.'),
        stackAt('ios'),
        stackAt('kt', { pack: 'typescript' }),
      ],
    });

    expect(violations).toStrictEqual([]);
    expect(handed.map(({ stack, files }) => [stack, files])).toStrictEqual([
      ['.', ['Sources/A.swift']],
      ['ios', ['ios/Sources/B.swift']],
    ]);
  });

  it('fails a stack with nothing in scope, and still runs the next', async () => {
    const { handed, violations } = await ran({
      tracked: ['ios/Sources/B.swift'],
      stacks: [stackAt('mac'), stackAt('ios')],
    });

    expect(violations).toStrictEqual([
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'guardrails.config.json',
        message:
          'swift-mutate --all tested NO mutant: no file git tracks is in ' +
          'the mutation scope ("mutate" minus "mutateExclude") of the Swift ' +
          'stack at mac.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
    expect(handed.map(({ stack }) => stack)).toStrictEqual(['ios']);
  });

  it('fails when no stack is a Swift one, and asks git nothing', async () => {
    const { asked, violations } = await ran({
      stacks: [stackAt('.', { pack: 'typescript' })],
    });

    expect(asked).toStrictEqual([]);
    expect(violations.map(({ message }) => message)).toStrictEqual([
      'swift-mutate --all tested NO mutant: guardrails.config.json ' +
        'configures no Swift stack.',
    ]);
  });

  it.each<[string, Partial<ExecResult>]>([
    ['fails', { code: 128, stderr: 'not a repository' }],
    ['is killed', { signal: 'SIGKILL' }],
  ])('fails, and mutates nothing, when git %s', async (_what, git) => {
    const { handed, violations } = await ran({
      tracked: ['ios/Sources/A.swift'],
      git,
    });

    expect(rulesOf(violations)).toStrictEqual(['guardrails/analyzer-failed']);
    expect(violations[0]?.message).toContain('git');
    expect(handed).toStrictEqual([]);
  });

  it.each<[string, Given, string[]]>([
    ['the survivors', { tracked: ['ios/Sources/A.swift'] }, [SURVIVOR.ruleId]],
    ['no Swift stack', { stacks: [] }, ['guardrails/analyzer-failed']],
    ['a git failure', { git: { code: 1 } }, ['guardrails/analyzer-failed']],
  ])(
    'reports an unreadable stack ahead of %s',
    async (_what, given, expected) => {
      const { violations } = await ran({
        ...given,
        stackProblems: ['stacks[1] has no pack'],
        mutate: () => Promise.resolve([SURVIVOR]),
      });

      expect(rulesOf(violations)).toStrictEqual([
        'guardrails/stack-malformed',
        ...expected,
      ]);
      expect(violations[0]?.message).toContain('stacks[1] has no pack');
    },
  );

  it('fails for each stack whose tool could not be started, and for no other', async () => {
    const starts = [true, false];
    const { violations } = await ran({
      tracked: ['ios/Sources/A.swift', 'mac/Sources/B.swift'],
      stacks: [stackAt('ios'), stackAt('mac')],
      mutate: async (exec) => {
        if (starts.shift() === true) {
          await exec('swift', ['package']);
        }
        return [];
      },
    });

    expect(rulesOf(violations)).toStrictEqual(['guardrails/analyzer-missing']);
    expect(violations[0]?.message).toContain(
      'swift-mutate could not be started',
    );
    expect(violations[0]?.message).toContain('install Xcode');
  });

  it('runs the Swift pack’s own analyzer unless it is handed another', async () => {
    const { violations } = await ran({
      tracked: ['ios/Sources/A.swift'],
      repoRoot: developerDirectory,
      stacks: [stackAt('ios', { developerDir: developerDirectory })],
      analyzers: undefined,
    });

    // Run from source there is no built CLI, which only that analyzer says.
    expect(violations.map(({ message }) => message).join('\n')).toContain(
      'swift-mutate could not start',
    );
  });
});
