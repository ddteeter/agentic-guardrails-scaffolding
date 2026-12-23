/**
`swift-build` over an iOS-only package (#415): the scheme is read off
the manifest, built for testing for a generic iOS device, and
the verdict read from the result bundle. The tools' answers are the
recordings under `fixtures/swift-tools/ios-package-*`, read as if the
package were at `/repo/ios/Shell`.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import {
  type IosPackageRun,
  iosPackageBuildOver,
  packageSchemes,
} from '../../src/swift-pack/ios-package-build.js';
import type { PackageManifest } from '../../src/swift-pack/manifest.js';
import { readRecording } from '../swift-tools/recording.js';

const PACKAGE = '/repo/ios/Shell';

function recorded(name: string): Partial<ExecResult> {
  const { exitCode, stdout, stderr } = readRecording(name, PACKAGE);
  return { code: exitCode, stdout, stderr };
}

/**
What each command answers, and the build of a scheme in `schemes` in place
of `build`; a command with no answer throws.
*/
interface Answers {
  schemes?: Record<string, Partial<ExecResult>>;
  build?: Partial<ExecResult>;
  results?: Partial<ExecResult>;
}

const CLEAN: Answers = {
  build: {},
  results: recorded('ios-package-build-clean'),
};

const NO_SCHEME = recorded('ios-package-no-scheme');

/**
A manifest with the given products and targets: `[name, targets]` and
`[name, type]`.
*/
function manifestOf(
  products: [string, string[]][],
  targets: [string, string][],
): PackageManifest {
  return {
    name: 'Shell',
    toolsMajor: 6,
    remote: [],
    local: [],
    products: products.map(([name, vended]) => ({ name, targets: vended })),
    targets: targets.map(([name, type]) => ({
      name,
      type,
      dependencies: [],
      plugins: [],
      settings: [],
    })),
  };
}

const ONE_PRODUCT = manifestOf([['Shell', ['Shell']]], [['Shell', 'regular']]);

interface Spawned {
  line: string;
  cwd: string | undefined;
  developerDir: string | undefined;
}

function answerOf(answers: Answers, command: string, scheme: string) {
  return command === 'xcrun'
    ? answers.results
    : (answers.schemes?.[scheme] ?? answers.build);
}

async function built(
  answers: Answers,
  manifest = ONE_PRODUCT,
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
    const answer = answerOf(answers, command, String(args[2]));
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
    manifest,
    roots: ['/private/repo', '/repo'],
    scratch: '/scratch',
    writeFile: (file, text) => {
      written.push([file, text]);
    },
  };
  const violations = await iosPackageBuildOver(run);
  return { violations, spawned, written };
}

function buildOf(scheme: string): string {
  return (
    `xcodebuild build-for-testing -scheme ${scheme} ` +
    'SWIFT_SUPPRESS_WARNINGS=NO ' +
    '-destination generic/platform=iOS ' +
    '-derivedDataPath /repo/ios/Shell/.build/guardrails-ios ' +
    `-resultBundlePath /scratch/${scheme}.xcresult CODE_SIGNING_ALLOWED=NO`
  );
}

function resultsOf(scheme: string): string {
  return (
    'xcrun xcresulttool get build-results --path ' +
    `/scratch/${scheme}.xcresult --compact`
  );
}

const LIBRARY: [string, string] = ['Lib', 'regular'];
const TOOL: [string, string] = ['Tool', 'executable'];
const PLUGIN: [string, string] = ['Plug', 'plugin'];

// Each is a package `xcodebuild -list` was asked about on Xcode 26.6; the
// live suite asks it again.
describe('packageSchemes', () => {
  it.each<[string, [string, string[]][], [string, string][]]>([
    ['one library, whatever it is called', [['Other', ['Lib']]], [LIBRARY]],
    ['one executable product', [['run-it', ['Tool']]], [TOOL]],
    ['an executable target that no product names', [], [TOOL]],
    [
      'one library and a plugin',
      [
        ['Lib', ['Lib']],
        ['Plug', ['Plug']],
      ],
      [LIBRARY, PLUGIN],
    ],
    ['an executable target and a plugin', [['Plug', ['Plug']]], [TOOL, PLUGIN]],
  ])('is the package’s name for %s', (_what, products, targets) => {
    expect(packageSchemes(manifestOf(products, targets))).toStrictEqual([
      'Shell',
      'Shell-Package',
    ]);
  });

  it.each<[string, [string, string[]][], [string, string][]]>([
    ['no product', [], [LIBRARY]],
    [
      'two libraries',
      [
        ['A', ['Lib']],
        ['B', ['Lib']],
      ],
      [LIBRARY],
    ],
    ['only a plugin', [['Plug', ['Plug']]], [PLUGIN]],
    [
      'a library and an executable target no product names',
      [['Lib', ['Lib']]],
      [LIBRARY, TOOL],
    ],
    [
      'two executable targets, one of them a product',
      [['run', ['Tool']]],
      [TOOL, ['Tool2', 'executable']],
    ],
  ])('is `<name>-Package` for %s', (_what, products, targets) => {
    expect(packageSchemes(manifestOf(products, targets))).toStrictEqual([
      'Shell-Package',
      'Shell',
    ]);
  });
});

describe('iosPackageBuildOver', () => {
  it('builds the package for testing and reads the bundle, in the package with the developer directory', async () => {
    const { violations, spawned, written } = await built(CLEAN);
    expect(violations).toStrictEqual([]);
    expect(spawned).toStrictEqual(
      [buildOf('Shell'), resultsOf('Shell')].map((line) => ({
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
    const { spawned } = await built(
      CLEAN,
      manifestOf(
        [
          ['Shell', ['Shell']],
          ['ShellKit', ['Shell']],
        ],
        [['Shell', 'regular']],
      ),
    );
    expect(spawned[0]?.line).toBe(buildOf('Shell-Package'));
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

  it('reports a package with neither scheme, naming both and how to see the rest, and reads no bundle', async () => {
    const { violations, spawned } = await built({ build: NO_SCHEME });
    expect(violations).toStrictEqual([
      {
        ruleId: 'swift-build/no-scheme',
        file: 'ios/Shell/Package.swift',
        message:
          'ios/Shell supports only iOS, so swift-build builds it with ' +
          'xcodebuild, but xcodebuild finds neither of the schemes a ' +
          'package gets, Shell and Shell-Package, so it was NOT built. ' +
          '`xcodebuild -list` in ios/Shell names the schemes there are. A ' +
          'build that did not happen is a failed gate, not a clean one.',
        severity: 'error',
        fixable: false,
        tool: 'swift-build',
      },
    ]);
    expect(spawned.map(({ line }) => line)).toStrictEqual([
      buildOf('Shell'),
      buildOf('Shell-Package'),
    ]);
  });

  it('builds the other scheme, into a bundle of its own, when the first is not there', async () => {
    const { violations, spawned } = await built({
      ...CLEAN,
      schemes: { Shell: NO_SCHEME },
    });
    expect(violations).toStrictEqual([]);
    expect(spawned.map(({ line }) => line)).toStrictEqual([
      buildOf('Shell'),
      buildOf('Shell-Package'),
      resultsOf('Shell-Package'),
    ]);
  });

  it('does not take the words in a build’s own output for a missing scheme', async () => {
    const { spawned } = await built({
      ...CLEAN,
      build: {
        stderr: String(NO_SCHEME.stderr).replace(
          'xcodebuild: error:',
          'note: xcodebuild: error:',
        ),
      },
    });
    expect(spawned.map(({ line }) => line)).toStrictEqual([
      buildOf('Shell'),
      resultsOf('Shell'),
    ]);
  });

  it('reports a killed build as killed, and reads no bundle', async () => {
    const { violations, spawned } = await built({
      ...CLEAN,
      build: { signal: 'SIGTERM' },
    });
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('swift-build was killed by SIGTERM'),
    ]);
    expect(spawned.map(({ line }) => line)).toStrictEqual([buildOf('Shell')]);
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

  it('leaves a build that could not be started to the orchestrator, and stops there', async () => {
    const { violations, spawned } = await built({
      ...CLEAN,
      build: { code: 127, spawnFailed: true },
    });
    expect(violations).toStrictEqual([]);
    expect(spawned).toHaveLength(1);
  });
});
