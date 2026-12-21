/**
`runVerify` over a Swift stack (GR-07): the real Swift pack and its real
runners, with the tools' answers taken from the recordings and the disk
and environment supplied through the pack's seams, so nothing here needs
a toolchain.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import { swiftPack } from '../../src/packs/swift.js';
import {
  type SwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import type { AnalyzerMode, Rung } from '../../src/verify/analyzer-policy.js';
import { runVerify, stackPacks } from '../../src/verify/index.js';
import type { Violation } from '../../src/violation.js';
import { readRecording } from '../swift-tools/recording.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';

const PINS = {
  swiftlint: '0.65.1',
  swiftformat: '0.64.7',
  'ast-grep': '0.51.3',
};

const WEB: StackConfig = {
  pack: 'typescript',
  root: '.',
  exclude: ['ios/**'],
  wholeProjectTrigger: 'always',
  debugTargets: [],
};

function ios(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE,
    tools: PINS,
    ...keys,
  };
}

function noFile(): undefined {
  return;
}

const SEAMS: SwiftSeams = {
  env: () => ({}),
  exists: (file) =>
    [`${XCODE}/usr/bin/xcodebuild`, '/repo/ios/Package.swift'].includes(file),
  realpath: (directory) => directory,
  glob: () => [],
  readFile: noFile,
  removeFile: noFile,
};

const VERSIONS: Record<string, string> = {
  'swiftlint version': PINS.swiftlint,
  'swiftformat --version': PINS.swiftformat,
  'ast-grep --version': `ast-grep ${PINS['ast-grep']}`,
};

function recorded(name: string): ExecResult {
  const { exitCode, stdout, stderr } = readRecording(name, '/repo/ios');
  return { code: exitCode, stdout, stderr };
}

function noSource(): undefined {
  return;
}

const ok: ExecResult = { code: 0, stdout: '', stderr: '' };

interface Machine {
  staged: readonly string[];
  /**
  What each tool answers to anything but its version command.
  */
  answers?: Record<string, ExecResult>;
  /**
  Commands that cannot be started.
  */
  missing?: readonly string[];
}

function machine(given: Machine): { exec: Exec; spawned: string[] } {
  const spawned: string[] = [];
  const exec: Exec = (command, args) => {
    if (command === 'git') {
      return Promise.resolve(
        args[0] === 'diff'
          ? { ...ok, stdout: `${given.staged.join('\n')}\n` }
          : ok,
      );
    }
    spawned.push(command);
    if (given.missing?.includes(command) === true) {
      return Promise.resolve({ ...ok, code: 1, spawnFailed: true as const });
    }
    const version = VERSIONS[[command, ...args].join(' ')];
    return Promise.resolve(
      version === undefined
        ? (given.answers?.[command] ?? ok)
        : { ...ok, stdout: version },
    );
  };
  return { exec, spawned };
}

interface Run {
  stacks: readonly StackConfig[];
  profile?: Rung;
  analyzers?: Readonly<Record<string, AnalyzerMode>>;
}

async function verify(
  given: Machine,
  run: Run,
): Promise<{ violations: Violation[]; spawned: string[]; skipped: string[] }> {
  const { exec, spawned } = machine(given);
  const result = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    changedScope: 'staged',
    profile: run.profile ?? 'stop',
    readSource: noSource,
    declaredProviders: new Set<string>(),
    packs: [swiftPack(swiftAnalyzers({ seams: SEAMS }), SEAMS)],
    stacks: run.stacks,
    ...(run.analyzers !== undefined && { analyzers: run.analyzers }),
  });
  return {
    violations: result.violations,
    spawned,
    skipped: result.skippedAnalyzers.map(([tool]) => tool),
  };
}

const LINT = 'ios/Sources/Demo/Lint.swift';

describe('a Swift stack at the Stop rung', () => {
  it('builds, lints, format-checks and scans a changed Swift file, in that order', async () => {
    const { violations, spawned } = await verify(
      {
        staged: [LINT],
        answers: { swiftlint: recorded('swiftlint-findings') },
      },
      { stacks: [ios()] },
    );
    // `swift` reads the package's manifest (is it iOS-only? #415), then builds.
    expect(spawned).toStrictEqual([
      'swift',
      'swift',
      'swiftlint',
      'swiftlint',
      'swiftformat',
      'swiftformat',
      'ast-grep',
      'ast-grep',
    ]);
    expect(violations).toStrictEqual([
      {
        ruleId: 'swiftlint/force_cast',
        file: LINT,
        line: 2,
        message: 'Force casts should be avoided',
        severity: 'error',
        fixable: false,
        tool: 'swiftlint',
        stack: 'swift',
        package: 'ios:Demo',
      },
      {
        ruleId: 'swiftlint/force_unwrapping',
        file: LINT,
        line: 3,
        message: 'Force unwrapping should be avoided',
        severity: 'warn',
        fixable: false,
        tool: 'swiftlint',
        stack: 'swift',
        package: 'ios:Demo',
      },
    ]);
  });

  it('does not run a tool the stack does not pin, and does not nag about it', async () => {
    const { violations, spawned, skipped } = await verify(
      { staged: [LINT] },
      { stacks: [ios({ tools: { swiftlint: PINS.swiftlint } })] },
    );
    expect(spawned).toStrictEqual(['swift', 'swift', 'swiftlint', 'swiftlint']);
    expect(violations).toStrictEqual([]);
    expect(skipped).toStrictEqual([]);
  });

  it('fails a tool that is required and has no pin', async () => {
    const { violations, spawned } = await verify(
      { staged: [LINT] },
      {
        stacks: [ios({ tools: {} })],
        analyzers: { swiftformat: 'required' },
      },
    );
    expect(spawned).toStrictEqual(['swift', 'swift']);
    expect(
      violations.map(({ ruleId, message }) => [ruleId, message]),
    ).toStrictEqual([
      [
        'guardrails/analyzer-failed',
        expect.stringContaining(
          'swiftformat is enabled for the Swift stack at "ios" but has no pin',
        ),
      ],
    ]);
  });

  it('reports a pinned tool that is not installed, with how to install it', async () => {
    const { violations } = await verify(
      { staged: [LINT], missing: ['swiftlint'] },
      { stacks: [ios({ tools: { swiftlint: PINS.swiftlint } })] },
    );
    expect(
      violations.map(({ ruleId, message }) => [ruleId, message]),
    ).toStrictEqual([
      [
        'guardrails/analyzer-missing',
        expect.stringContaining(
          'swiftlint could not be started — it is not installed in this ' +
            'repo, so its checks did NOT run. Install it: `brew install ' +
            'swiftlint`, at the version the stack’s "tools" pins',
        ),
      ],
    ]);
  });

  it('reports a missing toolchain as the toolchain, not as a package to install', async () => {
    const { violations } = await verify(
      { staged: [LINT], missing: ['swift'] },
      { stacks: [ios({ tools: {} })] },
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain(
      'swift-build could not be started',
    );
    expect(violations[0]?.message).toContain('Install it: install Xcode');
  });

  it('turns an analyzer off when the config says so', async () => {
    const { spawned } = await verify(
      { staged: [LINT] },
      {
        stacks: [ios()],
        analyzers: { 'swift-build': 'off', 'ast-grep': 'off' },
      },
    );
    expect(spawned).toStrictEqual([
      'swiftlint',
      'swiftlint',
      'swiftformat',
      'swiftformat',
    ]);
  });

  it('builds on a change to a file of the package that is not Swift, and lints nothing', async () => {
    // A C shim, a resource: the package is built from it, so its change
    // alone has to reach the build.
    for (const file of [
      'ios/Sources/CShim/shim.c',
      'ios/Sources/Demo/Resources/table.json',
    ]) {
      const { spawned } = await verify({ staged: [file] }, { stacks: [ios()] });
      expect(spawned).toContain('swift');
      expect(spawned).not.toContain('swiftlint');
      expect(spawned).not.toContain('swiftformat');
      expect(spawned).not.toContain('ast-grep');
    }
  });

  it('runs no Swift tool on a change to documentation alone', async () => {
    const { spawned } = await verify(
      { staged: ['ios/README.md', 'ios/Sources/Demo/Notes.TXT'] },
      { stacks: [ios()] },
    );
    expect(spawned).toStrictEqual([]);
  });

  it('runs no Swift tool on a web-only change', async () => {
    // Only the Swift pack is in this registry, so the web stack itself is
    // reported as unsupported; what matters here is that nothing spawned.
    const { spawned } = await verify(
      { staged: ['src/a.ts'] },
      { stacks: [WEB, ios()] },
    );
    expect(spawned).toStrictEqual([]);
  });

  it('runs no Swift tool on a Swift file outside the Swift stack', async () => {
    const { spawned } = await verify(
      { staged: ['tools/Script.swift'] },
      { stacks: [ios()] },
    );
    expect(spawned).toStrictEqual([]);
  });
});

describe('the built-in registry and a repository with no Swift stack', () => {
  it.each(['stop', 'commit', 'push', 'ci'] as const)(
    'spawns no Swift tool at %s, whatever changed',
    async (profile) => {
      const { exec, spawned } = machine({ staged: ['ios/Sources/A.swift'] });
      await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
        changedScope: 'staged',
        profile,
        readSource: noSource,
        declaredProviders: new Set<string>(),
        analyzers: {
          eslint: 'off',
          tsc: 'off',
          knip: 'off',
          'npm-peers': 'off',
          'dependency-cruiser': 'off',
          stryker: 'off',
        },
      });
      expect(spawned).toStrictEqual([]);
    },
  );

  it('knows the Swift analyzers’ names, so none reads as a typo', async () => {
    const { exec } = machine({ staged: [] });
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
      readSource: noSource,
      declaredProviders: new Set<string>(),
      analyzers: Object.fromEntries(
        stackPacks().flatMap((pack) =>
          pack.analyzers.map((analyzer) => [analyzer.tool, 'off' as const]),
        ),
      ),
    });
    expect(result.violations).toStrictEqual([]);
  });
});
