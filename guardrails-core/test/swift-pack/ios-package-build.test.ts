/**
`swift-build` over an iOS-only package (#415): the scheme is picked from
`xcodebuild -list -json`, built for testing for a generic iOS device, and
the verdict read from the result bundle. The tools' answers are the
recordings under `fixtures/swift-tools/ios-package-*`, read as if the
package were at `/repo/ios/Shell`.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import {
  type IosPackageRun,
  iosPackageBuildOver,
} from '../../src/swift-pack/ios-package-build.js';
import { readRecording } from '../swift-tools/recording.js';

const PACKAGE = '/repo/ios/Shell';

function recorded(name: string): Partial<ExecResult> {
  const { exitCode, stdout, stderr } = readRecording(name, PACKAGE);
  return { code: exitCode, stdout, stderr };
}

/**
What each of the three commands answers; a command with no answer throws.
*/
interface Answers {
  list?: Partial<ExecResult>;
  build?: Partial<ExecResult>;
  results?: Partial<ExecResult>;
}

const CLEAN: Answers = {
  list: recorded('ios-package-list'),
  build: {},
  results: recorded('ios-package-build-clean'),
};

interface Spawned {
  line: string;
  cwd: string | undefined;
  developerDir: string | undefined;
}

function answerOf(answers: Answers, command: string, first: string) {
  if (command === 'xcrun') {
    return answers.results;
  }
  return first === '-list' ? answers.list : answers.build;
}

async function built(
  answers: Answers,
  name = 'Shell',
): Promise<{
  violations: Awaited<ReturnType<typeof iosPackageBuildOver>>;
  spawned: Spawned[];
  written: [string, string][];
}> {
  const spawned: Spawned[] = [];
  const written: [string, string][] = [];
  const exec: Exec = (command, args, options) => {
    spawned.push({
      line: [command, ...args].join(' '),
      cwd: options?.cwd,
      developerDir: options?.env?.DEVELOPER_DIR,
    });
    const answer = answerOf(answers, command, String(args[0]));
    if (answer === undefined) {
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer });
  };
  const run: IosPackageRun = {
    exec,
    env: { DEVELOPER_DIR: '/xcode' },
    repoRoot: '/repo',
    directory: 'ios/Shell',
    name,
    roots: ['/private/repo', '/repo'],
    scratch: '/scratch',
    writeFile: (file, text) => {
      written.push([file, text]);
    },
  };
  const violations = await iosPackageBuildOver(run);
  return { violations, spawned, written };
}

const LIST = 'xcodebuild -list -json';

function buildOf(scheme: string): string {
  return (
    `xcodebuild build-for-testing -scheme ${scheme} ` +
    'SWIFT_SUPPRESS_WARNINGS=NO ' +
    '-destination generic/platform=iOS ' +
    '-derivedDataPath /repo/ios/Shell/.build/guardrails-ios ' +
    '-resultBundlePath /scratch/build.xcresult CODE_SIGNING_ALLOWED=NO'
  );
}

const RESULTS =
  'xcrun xcresulttool get build-results --path /scratch/build.xcresult ' +
  '--compact';

describe('iosPackageBuildOver', () => {
  it('lists the schemes, builds the package for testing and reads the bundle, in the package with the developer directory', async () => {
    const { violations, spawned, written } = await built(CLEAN);
    expect(violations).toStrictEqual([]);
    expect(spawned).toStrictEqual(
      [LIST, buildOf('Shell'), RESULTS].map((line) => ({
        line,
        cwd: PACKAGE,
        developerDir: '/xcode',
      })),
    );
    // What the build leaves in the package is kept out of git by the gate.
    expect(written).toStrictEqual([
      [`${PACKAGE}/.build/guardrails-ios/.gitignore`, '*\n'],
    ]);
  });

  it('builds the package’s own scheme, `<name>-Package`, when the package has several products', async () => {
    const { spawned } = await built({
      ...CLEAN,
      list: recorded('ios-package-list-products'),
    });
    expect(spawned[1]?.line).toBe(buildOf('Shell-Package'));
  });

  it('reports nothing for a package whose local dependency treats warnings as errors (#426)', async () => {
    const { violations } = await built({
      ...CLEAN,
      results: recorded('ios-package-build-strict-dependency'),
    });
    expect(violations).toStrictEqual([]);
  });

  it('reports a type error at its file and line, as swift-build’s', async () => {
    const { violations } = await built({
      ...CLEAN,
      build: { code: 65 },
      results: recorded('ios-package-build-type-error'),
    });
    expect(violations).toStrictEqual([
      {
        ruleId: 'swift-build/swift-compiler-error',
        file: 'ios/Shell/Sources/Shell/Broken.swift',
        line: 4,
        message:
          "Cannot convert return expression of type 'String' to return type " +
          "'UIColor'",
        severity: 'error',
        fixable: false,
        tool: 'swift-build',
      },
    ]);
  });

  it('reports a warning in a file of the package, although the build succeeded', async () => {
    const { violations } = await built({
      ...CLEAN,
      results: recorded('ios-package-build-warning'),
    });
    expect(
      violations.map(({ ruleId, file, line }) => [ruleId, file, line]),
    ).toStrictEqual([
      ['swift-build/no-usage', 'ios/Shell/Sources/Shell/Unused.swift', 2],
    ]);
  });

  it('files an error in no file against the package’s manifest', async () => {
    const { violations } = await built({
      ...CLEAN,
      build: { code: 65 },
      results: recorded('app-build-link-error'),
    });
    expect(violations.map(({ file }) => file)).toStrictEqual([
      'ios/Shell/Package.swift',
      'ios/Shell/Package.swift',
    ]);
  });

  it('reports a package with neither scheme, naming the ones listed, and builds nothing', async () => {
    const { violations, spawned } = await built(CLEAN, 'Other');
    expect(violations).toStrictEqual([
      {
        ruleId: 'swift-build/no-scheme',
        file: 'ios/Shell/Package.swift',
        message:
          'ios/Shell supports only iOS, so swift-build builds it with ' +
          'xcodebuild, but `xcodebuild -list` names neither its package ' +
          'scheme, Other-Package, nor Other, so it was NOT built. The schemes ' +
          'it lists: Shell. A build that did not happen is a failed gate, ' +
          'not a clean one.',
        severity: 'error',
        fixable: false,
        tool: 'swift-build',
      },
    ]);
    expect(spawned.map(({ line }) => line)).toStrictEqual([LIST]);
  });

  it('says so when the list holds no scheme at all', async () => {
    const { violations } = await built({
      list: { stdout: '{"workspace":{"name":"x","schemes":[]}}' },
    });
    expect(violations[0]?.message).toContain('The schemes it lists: none.');
  });

  it.each([
    ['exits non-zero', { code: 74, stderr: 'xcodebuild: error: no package\n' }],
    [
      'exits non-zero after printing a good list',
      { ...recorded('ios-package-list'), code: 74 },
    ],
    ['prints no list', { stdout: 'not json' }],
    ['prints a list with no workspace', { stdout: '{"project":{}}' }],
    [
      'prints schemes that are not names',
      { stdout: '{"workspace":{"schemes":[3]}}' },
    ],
    ['is killed', { ...recorded('ios-package-list'), signal: 'SIGTERM' }],
  ] as const)(
    'fails the check when the listing %s, and builds nothing',
    async (_how, list) => {
      const { violations, spawned } = await built({ list });
      expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
        'guardrails/analyzer-failed',
      ]);
      expect(violations[0]?.message).toContain('swift-build');
      expect(spawned).toHaveLength(1);
    },
  );

  it('reports a killed build as killed, and reads no bundle', async () => {
    const { violations, spawned } = await built({
      ...CLEAN,
      build: { signal: 'SIGTERM' },
    });
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('swift-build was killed by SIGTERM'),
    ]);
    expect(spawned.map(({ line }) => line)).toStrictEqual([
      LIST,
      buildOf('Shell'),
    ]);
  });

  it('fails the check when the bundle cannot be read, with why', async () => {
    const { violations } = await built({
      ...CLEAN,
      results: { code: 64, stderr: 'Error: File or directory doesn’t exist\n' },
    });
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('swift-build exited with code 64'),
    ]);
    expect(violations[0]?.message).toContain('File or directory doesn’t exist');
  });

  it.each([
    ['the listing', { list: { code: 127, spawnFailed: true } }, 1],
    ['the build', { ...CLEAN, build: { code: 127, spawnFailed: true } }, 2],
  ] as const)(
    'leaves %s that could not be started to the orchestrator, and stops there',
    async (_which, answers, count) => {
      const { violations, spawned } = await built(answers);
      expect(violations).toStrictEqual([]);
      expect(spawned).toHaveLength(count);
    },
  );
});
