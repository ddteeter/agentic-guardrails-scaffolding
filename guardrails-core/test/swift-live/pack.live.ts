/**
The Swift pack, end to end, against the real tools (`npm run
test:swift-live`): the registered pack's own runners and autofix, the
real file system and environment, one small package on disk. What the
unit tests assert from recordings, this asserts from the binaries.
*/

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { spawnExec } from '../../src/exec.js';
import { SWIFTLINT_SEED } from '../../src/scaffold/seeds.js';
import type { StackConfig } from '../../src/packs/pack.js';
import { packageSchemes } from '../../src/swift-pack/ios-package-build.js';
import { parseDumpPackage } from '../../src/swift-pack/manifest.js';
import { stackPacks } from '../../src/verify/index.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import type { Violation } from '../../src/violation.js';
import { TOOL_PINS, XCODE_DEVELOPER_DIR } from '../swift-tools/pins.js';
import { onDisk } from '../swift-tools/live-fixture.js';
import { writeFiles } from '../swift-tools/recording.js';
import {
  APP,
  APP_OVER_PACKAGES,
  APP_TYPE_ERROR,
  CORE_MANIFEST,
  DEAD_CODE,
  FAILING_TESTS,
  FLOOR_PACKAGES,
  IOS_PACKAGE,
  IOS_PACKAGE_STRICT_DEPENDENCY,
  IOS_TYPE_ERROR,
  LAYERED_PACKAGE,
  LEAKY_APP,
  LINTED,
  LIVE_PACKAGE,
  PARTLY_COVERED,
  PATH_DEPENDENTS,
  RICH_MANIFEST,
  SHIPPED_APP,
  STUBBED_APP,
  TARGETLESS_PACKAGES,
  UNUSED_IN_DEPENDENCY,
  UNUSED_VALUE,
} from '../swift-tools/scenarios.js';

const FILES = Object.keys(LIVE_PACKAGE);

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: '.',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE_DEVELOPER_DIR,
    tools: TOOL_PINS,
    ...keys,
  };
}

const pack = stackPacks().find((candidate) => candidate.id === 'swift');

let root = '';

/**
Write `files` to a new temporary directory, and say where.
*/
function materialise(files: Readonly<Record<string, string>>): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-pack-'));
  writeFiles(directory, files);
  return directory;
}

/**
A package on disk for the tests of the enclosing `describe`: written
before them, removed after. The function it returns says where.
*/
function packageOnDisk(files: Readonly<Record<string, string>>): () => string {
  return onDisk(() => materialise(files));
}

/**
One of the registered pack's analyzers, run over a package on disk.
*/
async function analyze(
  tool: string,
  repoRoot: string,
  files: string[],
  over: StackConfig,
  told: {
    profile?: Rung;
    progress?: (line: string) => void;
    selected?: ReadonlySet<string>;
  } = {},
): Promise<Violation[]> {
  const analyzer = pack?.analyzers.find((candidate) => candidate.tool === tool);
  if (analyzer === undefined) {
    throw new Error(`the Swift pack has no ${tool} analyzer`);
  }
  // The runners read only `exec`, `repoRoot` and `profile` of these options;
  // `onMutationRun` is Stryker's and is never called here.
  return analyzer.run(
    {
      exec: spawnExec,
      repoRoot,
      baseBranch: 'main',
      ...told,
      onMutationRun: () => {
        throw new Error('no Swift analyzer reports a mutation run');
      },
    },
    (name) => name,
    files,
    over,
  );
}

/**
A `progress` for `analyze`, and the lines it was told.
*/
function listener(): { said: string[]; progress: (line: string) => void } {
  const said: string[] = [];
  return {
    said,
    progress: (line) => {
      said.push(line);
    },
  };
}

function run(tool: string, over: StackConfig = stack()): Promise<Violation[]> {
  return analyze(tool, root, FILES, over);
}

function places(violations: readonly Violation[], inFile?: string): string[] {
  const kept =
    inFile === undefined
      ? violations
      : violations.filter(({ file }) => file === inFile);
  return kept.map(
    ({ ruleId, file, line }) => `${ruleId} ${file}:${String(line)}`,
  );
}

beforeAll(() => {
  root = materialise(LIVE_PACKAGE);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('the Swift pack against the real tools', () => {
  it('swift-build reports the type error, in the repository’s own path', async () => {
    expect(places(await run('swift-build'))).toStrictEqual([
      'swift-build/error Sources/Demo/Broken.swift:2',
    ]);
  });

  it('swiftlint reports the force cast and the force unwrap', async () => {
    expect(
      places(await run('swiftlint'), 'Sources/Demo/Lint.swift'),
    ).toStrictEqual([
      'swiftlint/force_cast Sources/Demo/Lint.swift:2',
      'swiftlint/force_unwrapping Sources/Demo/Lint.swift:3',
    ]);
  });

  it('ast-grep reports the findings left standing, and honours each suppression', async () => {
    expect(places(await run('ast-grep'))).toStrictEqual([
      'ast-grep/no-print Sources/Demo/Printing.swift:2',
      'ast-grep/no-dump Sources/Demo/Printing.swift:3',
      'ast-grep/unused-suppression Sources/Demo/Printing.swift:11',
      'ast-grep/no-print Sources/Demo/Printing.swift:12',
      'ast-grep/no-print Sources/Demo/Printing.swift:14',
      'ast-grep/no-print Sources/Demo/Printing.swift:16',
    ]);
  });

  it('refuses a tool at another version than its pin', async () => {
    const violations = await run(
      'swiftlint',
      stack({ tools: { ...TOOL_PINS, swiftlint: '0.0.1' } }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain(
      `swiftlint ${TOOL_PINS.swiftlint} is installed, but guardrails.config.json pins 0.0.1`,
    );
  });

  it('refuses a developer directory that is not an Xcode', async () => {
    const violations = await run(
      'swiftlint',
      stack({ developerDir: '/Library/Developer/CommandLineTools' }),
    );
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('holds no usr/bin/xcodebuild');
  });

  it('swiftformat reports the unformatted file, and autofix leaves it clean', async () => {
    const shout = 'Sources/Demo/Shout.swift';
    const before = await run('swiftformat');
    expect(places(before, shout)).toStrictEqual([
      `swiftformat/indent ${shout}:2`,
    ]);
    await pack?.autofix(
      {
        repoRoot: root,
        stack: stack(),
        exec: spawnExec,
        resolveBin: (name) => name,
      },
      [shout],
    );
    expect(readFileSync(path.join(root, shout), 'utf8')).toContain(
      '\n    return text.uppercased()\n',
    );
    const after = await run('swiftformat');
    expect(places(after, shout)).toStrictEqual([]);
  });
});

describe('swift-test against the real toolchain', () => {
  const packageRoot = packageOnDisk(PARTLY_COVERED);

  const scoped = stack({ mutate: ['Sources/**'] });

  function test(): Promise<Violation[]> {
    return analyze(
      'swift-test',
      packageRoot(),
      ['Sources/Demo/Tier.swift'],
      scoped,
    );
  }

  it('holds passing tests to the floor: the unrun regions, and the target nothing tests', async () => {
    expect(places(await test())).toStrictEqual([
      'swift-test/uncovered-region Sources/Demo/Tier.swift:5',
      'swift-test/uncovered-region Sources/Demo/Tier.swift:8',
      'swift-test/untested-target Package.swift:undefined',
    ]);
  });

  it('reports a failure of each test library at its own line, and leaves no event stream behind', async () => {
    writeFileSync(
      path.join(packageRoot(), 'Tests/DemoTests/TierTests.swift'),
      FAILING_TESTS,
    );
    expect(places(await test())).toStrictEqual([
      'swift-test/failed Tests/DemoTests/TierTests.swift:23',
      'swift-test/failed Tests/DemoTests/TierTests.swift:11',
    ]);
    expect(
      existsSync(
        path.join(packageRoot(), '.build', 'guardrails-test-events.jsonl'),
      ),
    ).toBe(false);
  });
});

describe('a change to a package, and the package that depends on it by path (GR-22)', () => {
  const repo = packageOnDisk(PATH_DEPENDENTS);
  const BASE = 'Base/Sources/Base/Base.swift';
  const layered = stack({ packages: ['*'] });

  function change(text: string): void {
    writeFileSync(path.join(repo(), BASE), text);
  }

  /**
  `swift-build` at Stop over a change to `Base`, and how long it took.
  */
  async function stop(
    over: StackConfig,
  ): Promise<{ violations: Violation[]; ms: number }> {
    const started = performance.now();
    const violations = await analyze('swift-build', repo(), [BASE], over, {
      profile: 'stop',
    });
    return { violations, ms: performance.now() - started };
  }

  it('builds the dependent at Stop, and says what the change broke in it', async () => {
    change('public func base(_ offset: Int) -> Int { 1 + offset }\n');
    const { violations } = await stop(layered);
    expect(places(violations)).toContain(
      'swift-build/error Feature/Sources/Feature/Feature.swift:3',
    );
  });

  it('tests the dependent at commit, and reports the test the change broke', async () => {
    change('public func base() -> Int { 2 }\n');
    const violations = await analyze('swift-test', repo(), [BASE], layered, {
      profile: 'commit',
    });
    expect(rulesOf(violations)).toStrictEqual(['swift-test/failed']);
    expect(violations[0]?.file).toBe(
      'Feature/Tests/FeatureTests/FeatureTests.swift',
    );
  });

  it('costs Stop the dependent’s manifest and build: measured, warm', async () => {
    change('public func base() -> Int { 1 }\n');
    await stop(layered);
    change('public func base() -> Int { 1 } // touched\n');
    const alone = await stop(stack());
    change('public func base() -> Int { 1 } // touched again\n');
    const withDependent = await stop(layered);
    expect(alone.violations).toStrictEqual([]);
    expect(withDependent.violations).toStrictEqual([]);
    console.info(
      `GR-22 Stop, warm: Base alone ${alone.ms.toFixed(0)} ms; ` +
        `Base and its dependent ${withDependent.ms.toFixed(0)} ms`,
    );
  });
});

describe('the floor over packages that depend on one another (#427, #428)', () => {
  const repo = packageOnDisk(FLOOR_PACKAGES);

  function test(file: string, mutateExclude: string[]): Promise<Violation[]> {
    return analyze(
      'swift-test',
      repo(),
      [file],
      stack({ mutate: ['*/Sources/**'], mutateExclude }),
      { profile: 'commit' },
    );
  }

  it('does not hold a package to code of its dependency that only the dependency’s tests run', async () => {
    const feature = await test('Feature/Sources/Feature/Feature.swift', []);
    expect(feature).toStrictEqual([]);
    const base = await test('Base/Sources/Base/Spare.swift', []);
    expect(base).toStrictEqual([]);
  });

  it('passes a package with no test target, and reports it when its code is in scope', async () => {
    const exports = 'Exports/Sources/Exports/Exports.swift';
    expect(await test(exports, ['Exports/**'])).toStrictEqual([]);
    expect(places(await test(exports, []))).toStrictEqual([
      'swift-test/untested-target Exports/Package.swift:undefined',
    ]);
  });
});

describe('an unused type in a package that another depends on (#438)', () => {
  const repo = packageOnDisk(UNUSED_IN_DEPENDENCY);
  const BASE = 'Base/Sources/Base/Base.swift';
  const FEATURE = 'Feature/Sources/Feature/Feature.swift';
  const SPARE = 'periphery/unused Base/Sources/Base/Spare.swift:1';

  async function scan(
    files: string[],
    packages: string[],
    profile: Rung,
  ): Promise<string[]> {
    const over = stack({ packages });
    return places(await analyze('periphery', repo(), files, over, { profile }));
  }

  it('is not the dependent’s to answer for at commit', async () => {
    expect(await scan([FEATURE], ['*'], 'commit')).toStrictEqual([]);
  });

  it('is reported once, by its own package’s scan and as its own settings say', async () => {
    expect(await scan([FEATURE, BASE], ['*'], 'commit')).toStrictEqual([SPARE]);
    expect(await scan([], ['*'], 'ci')).toStrictEqual([SPARE]);
  });

  it('is reported at ci from the dependent when no glob names its package', async () => {
    expect(await scan([], ['Feature'], 'ci')).toContain(SPARE);
  });
});

describe('packages with no targets (#433)', () => {
  const repo = packageOnDisk(TARGETLESS_PACKAGES);

  it.each(['swift-build', 'swift-test', 'periphery'])(
    '%s passes both, and says it left each out',
    async (tool) => {
      const { said, progress } = listener();
      const violations = await analyze(
        tool,
        repo(),
        ['Pins/Package.swift', 'Bare/Package.swift'],
        stack(),
        {
          profile: 'commit',
          progress,
        },
      );
      expect(violations).toStrictEqual([]);
      expect(said).toStrictEqual([
        expect.stringMatching(`^guardrails: ${tool}: Pins has no `),
        expect.stringMatching(`^guardrails: ${tool}: Bare has no `),
      ]);
    },
  );
});

/**
The rule ids `violations` hold, each once, in the order first seen.
*/
function rulesOf(violations: readonly Violation[]): string[] {
  return [...new Set(violations.map(({ ruleId }) => ruleId))];
}

describe('the commit-rung package analyzers against the real tools', () => {
  // With the local package it depends on beside it: the manifest rules
  // follow a `.package(path:)` and read that manifest too.
  const manifestOnly = packageOnDisk({
    'Package.swift': RICH_MANIFEST,
    'Core/Package.swift': CORE_MANIFEST,
  });
  const deadCode = packageOnDisk({
    'Package.swift': CORE_MANIFEST,
    'Sources/Core/Core.swift': DEAD_CODE,
  });
  const allowed = stack({
    allowlist: [{ identity: 'swift-tagged', version: '0.10.0' }],
  });

  it.each([
    {
      tool: 'swift-settings',
      root: manifestOnly,
      over: stack(),
      found: [
        'swift-settings/language-mode',
        'swift-settings/missing',
        'swift-settings/downgrade',
      ],
    },
    {
      tool: 'spm-lock',
      root: manifestOnly,
      over: allowed,
      found: [
        'spm-lock/not-exact',
        'spm-lock/not-allowlisted',
        'spm-lock/branch-pin',
        'spm-lock/revision-pin',
        'spm-lock/plugin',
        'spm-lock/unsafe-flags',
        'spm-lock/binary-target',
        'spm-lock/unresolved',
      ],
    },
    {
      tool: 'periphery',
      root: deadCode,
      over: stack(),
      found: ['periphery/unused'],
    },
  ])('$tool reports $found', async ({ tool, root, over, found }) => {
    const violations = await analyze(tool, root(), ['Package.swift'], over);
    expect(rulesOf(violations)).toStrictEqual(found);
  });

  const layered = packageOnDisk(LAYERED_PACKAGE);

  it('swift-settings passes the target that carries the strict set', async () => {
    const strict = await analyze(
      'swift-settings',
      manifestOnly(),
      ['Package.swift'],
      stack(),
    );
    expect(
      strict.filter(({ message }) => message.startsWith('target App ')),
    ).toStrictEqual([]);
  });

  it.each([
    {
      // The undeclared import, the forbidden module, the testable import of
      // another target; the import in a comment is not one.
      tool: 'swift-imports',
      root: layered,
      at: [
        'swift-imports/no-undeclared-import Sources/Domain/Model.swift:4',
        'swift-imports/domain-has-no-ui Sources/Domain/Model.swift:5',
        'swift-imports/tests-testable-own Tests/DomainTests/ModelTests.swift:3',
      ],
    },
    {
      // The three unused internals, and none of the public API.
      tool: 'periphery',
      root: deadCode,
      at: [
        'periphery/unused Sources/Core/Core.swift:11',
        'periphery/unused Sources/Core/Core.swift:15',
        'periphery/unused Sources/Core/Core.swift:19',
      ],
    },
  ])(
    '$tool names each finding at its file and line',
    async ({ tool, root, at }) => {
      const violations = await analyze(
        tool,
        root(),
        ['Package.swift'],
        stack(),
      );
      expect(places(violations)).toStrictEqual(at);
    },
  );
});

describe('swift-app-build against the real XcodeGen and xcodebuild', () => {
  const app = packageOnDisk(APP);
  const build = (): Promise<Violation[]> =>
    analyze(
      'swift-app-build',
      app(),
      ['App/DemoApp.swift'],
      stack({ app: { xcodegen: 'project.yml', scheme: 'DemoApp' } }),
    );

  it('generates and builds the app clean, and keeps what the build leaves out of git', async () => {
    await expect(build()).resolves.toStrictEqual([]);
    expect(existsSync(path.join(app(), 'Demo.xcodeproj'))).toBe(true);
    expect(
      readFileSync(
        path.join(app(), '.build', 'guardrails-app-build', '.gitignore'),
        'utf8',
      ),
    ).toBe('*\n');
    expect(
      existsSync(
        path.join(app(), '.build', 'guardrails-app-build', 'DerivedData'),
      ),
    ).toBe(true);
  });

  // The project the test above generated is still on disk, and does not
  // list this file: built as it stands, it is clean.
  it('reports an error in a file added since the project was last generated', async () => {
    writeFileSync(path.join(app(), 'App', 'Broken.swift'), APP_TYPE_ERROR);
    expect(places(await build())).toStrictEqual([
      'swift-app-build/swift-compiler-error App/Broken.swift:3',
    ]);
  });

  it('says what xcodebuild said of a scheme the project does not have', async () => {
    const violations = await analyze(
      'swift-app-build',
      app(),
      ['App/DemoApp.swift'],
      stack({ app: { xcodegen: 'project.yml', scheme: 'Nope' } }),
    );
    expect(places(violations)).toStrictEqual([
      'guardrails/analyzer-failed package.json:undefined',
    ]);
    expect(violations[0]?.message).toContain(
      'does not contain a scheme named "Nope"',
    );
  });
});

describe('swift-bundle against a real archive (GR-20)', () => {
  const shipped = packageOnDisk(SHIPPED_APP);
  const leaky = packageOnDisk(LEAKY_APP);
  const stubbed = packageOnDisk(STUBBED_APP);
  const check = (root: string): Promise<Violation[]> =>
    analyze(
      'swift-bundle',
      root,
      [],
      stack({
        debugTargets: ['Hooks'],
        app: {
          xcodegen: 'project.yml',
          scheme: 'DemoApp',
          bundle: {
            libraries: ['Foundation', 'SwiftUI', 'UIKit'],
            entitlements: {
              'com.apple.security.application-groups': [
                'group.run.example.demo',
              ],
            },
            maxMegabytes: root === leaky() ? 0.01 : 1,
            debugStubs: ['Hooks.Settings'],
          },
        },
      }),
      { profile: 'ci' },
    );

  it('passes an app that is what the stack says, its debug package empty in Release', async () => {
    await expect(check(shipped())).resolves.toStrictEqual([]);
  });

  it('misses a privacy manifest that was deleted since the last archive', async () => {
    rmSync(path.join(shipped(), 'App/PrivacyInfo.xcprivacy'));
    const violations = await check(shipped());
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'swift-bundle/no-privacy-manifest',
    ]);
  });

  it('finds a private function beside a stub the stack lists', async () => {
    const violations = await check(stubbed());
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('Hooks.(leak in '),
    ]);
  });

  it('reports each thing wrong with one that is not', async () => {
    const violations = await check(leaky());
    expect(
      violations.map(({ ruleId, message }) => [
        ruleId,
        /StoreKit|Hooks\b|healthkit|application-groups|top level|budget/.exec(
          message,
        )?.[0],
      ]),
    ).toStrictEqual([
      ['swift-bundle/unexpected-library', 'StoreKit'],
      ['swift-bundle/debug-module', 'Hooks'],
      ['swift-bundle/no-privacy-manifest', 'top level'],
      ['swift-bundle/entitlements', 'healthkit'],
      ['swift-bundle/entitlements', 'application-groups'],
      ['swift-bundle/size', 'budget'],
    ]);
  });
});

describe('iOS-only packages beside the real app build at ci (#485)', () => {
  const app = packageOnDisk(APP_OVER_PACKAGES);

  it('leaves the package the app links to the app’s build, and builds the one it only lists by itself', async () => {
    const { said, progress } = listener();
    const over = stack({
      app: { xcodegen: 'project.yml', scheme: 'DemoApp' },
      packages: ['Packages/*'],
    });
    const both = ['swift-build', 'swift-app-build'];
    const found: Violation[] = [];
    for (const tool of both) {
      found.push(
        ...(await analyze(
          tool,
          app(),
          ['Packages/Linked/Package.swift'],
          over,
          {
            profile: 'ci',
            progress,
            selected: new Set(both),
          },
        )),
      );
    }
    expect(found).toStrictEqual([]);
    expect(said).toStrictEqual([
      'guardrails: swift-build: Packages/Linked was compiled by the app’s ' +
        'build, so it was not built alone (#485).',
    ]);
    const builtAlone = ['Linked', 'Dropped'].filter((name) =>
      existsSync(
        path.join(app(), 'Packages', name, '.build', 'guardrails-ios'),
      ),
    );
    expect(builtAlone).toStrictEqual(['Dropped']);
  });
});

describe('an iOS-only package against the real xcodebuild (#415)', () => {
  const shell = packageOnDisk(IOS_PACKAGE);
  const SCREEN = 'Sources/Shell/Screen.swift';

  /**
  `swift-build` at Stop over a change to `files`, and how long it took.
  */
  async function stop(
    files: string[] = [SCREEN],
  ): Promise<{ violations: Violation[]; ms: number }> {
    const started = performance.now();
    const violations = await analyze('swift-build', shell(), files, stack(), {
      profile: 'stop',
    });
    return { violations, ms: performance.now() - started };
  }

  it('builds it for iOS at Stop, its tests too, cold and then warm, and keeps the build out of git', async () => {
    const cold = await stop();
    const warm = await stop();
    expect(cold.violations).toStrictEqual([]);
    expect(warm.violations).toStrictEqual([]);
    const home = path.join(shell(), '.build', 'guardrails-ios');
    expect(readFileSync(path.join(home, '.gitignore'), 'utf8')).toBe('*\n');
    expect(
      existsSync(
        path.join(
          home,
          'Build',
          'Products',
          'Debug-iphoneos',
          'ShellTests.xctest',
        ),
      ),
    ).toBe(true);
    console.info(
      `#415 Stop swift-build of an iOS-only package: cold ` +
        `${cold.ms.toFixed(0)} ms, warm ${warm.ms.toFixed(0)} ms`,
    );
  });

  it('leaves it out of swift-test at commit, says so, and reports nothing', async () => {
    const { said, progress } = listener();
    const violations = await analyze('swift-test', shell(), [SCREEN], stack(), {
      profile: 'commit',
      progress,
    });
    expect(violations).toStrictEqual([]);
    expect(said).toStrictEqual([
      'guardrails: swift-test: Shell supports only iOS, and is not tested ' +
        '(#415).',
    ]);
  });

  it('blocks Stop on a type error in it, at the file and line', async () => {
    const broken = 'Sources/Shell/Broken.swift';
    writeFileSync(path.join(shell(), broken), IOS_TYPE_ERROR);
    const { violations } = await stop([broken]);
    expect(places(violations)).toStrictEqual([
      `swift-build/swift-compiler-error ${broken}:4`,
    ]);
  });
});

/**
A package named `Shapes` with these products and targets, and an empty
source file for each target in `sources`.
*/
function shape(
  products: string,
  targets: string,
  sources: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return {
    'Package.swift':
      '// swift-tools-version: 6.0\nimport PackageDescription\n' +
      'let package = Package(name: "Shapes", platforms: [.iOS(.v18)], ' +
      `products: [${products}], targets: [${targets}])\n`,
    ...sources,
  };
}

/**
Of the two schemes read off the package's manifest, in order, whether
xcodebuild lists each.
*/
async function listedOrNot(
  files: Readonly<Record<string, string>>,
): Promise<boolean[]> {
  const root = materialise(files);
  try {
    const inPackage = {
      cwd: root,
      env: { ...process.env, DEVELOPER_DIR: XCODE_DEVELOPER_DIR },
    };
    const [dumped, listed] = await Promise.all([
      spawnExec('xcrun', ['swift', 'package', 'dump-package'], inPackage),
      spawnExec('xcodebuild', ['-list', '-json'], inPackage),
    ]);
    const manifest = parseDumpPackage(dumped.stdout);
    if (manifest === undefined) {
      throw new Error(`no manifest: ${dumped.stderr}`);
    }
    return packageSchemes(manifest).map((scheme) =>
      listed.stdout.includes(`"${scheme}"`),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('the scheme xcodebuild gives a package, against its manifest (#419)', () => {
  const LIB = '.target(name: "Lib")';
  const TOOL = '.executableTarget(name: "Tool")';
  const PLUG = '.plugin(name: "Plug", capability: .buildTool())';
  const LIB_PRODUCT = '.library(name: "Lib", targets: ["Lib"])';
  const PLUG_PRODUCT = '.plugin(name: "Plug", targets: ["Plug"])';
  const library = { 'Sources/Lib/Lib.swift': '' };
  const tool = { 'Sources/Tool/main.swift': '' };
  const plug = { 'Plugins/Plug/Plug.swift': '' };

  it.each([
    ['no product', '', LIB, library],
    ['one library', LIB_PRODUCT, LIB, library],
    [
      'two libraries',
      `${LIB_PRODUCT}, .library(name: "B", targets: ["Lib"])`,
      LIB,
      library,
    ],
    ['an executable target only', '', TOOL, tool],
    [
      'an executable product',
      '.executable(name: "run", targets: ["Tool"])',
      TOOL,
      tool,
    ],
    [
      'a library and an executable target',
      LIB_PRODUCT,
      `${LIB}, ${TOOL}`,
      { ...library, ...tool },
    ],
    ['a plugin only', PLUG_PRODUCT, PLUG, plug],
    [
      'a library and a plugin',
      `${LIB_PRODUCT}, ${PLUG_PRODUCT}`,
      `${LIB}, ${PLUG}`,
      { ...library, ...plug },
    ],
  ])(
    'lists the first one read for %s, and not the other',
    async (_what, products, targets, sources) => {
      expect(
        await listedOrNot(shape(products, targets, sources)),
      ).toStrictEqual([true, false]);
    },
  );

  it('lists the second one for a plain target with a main.swift, which no manifest shows', async () => {
    expect(
      await listedOrNot(shape('', '.target(name: "Tool")', tool)),
    ).toStrictEqual([false, true]);
  });

  it('builds that package all the same, by the second scheme', async () => {
    const root = materialise(shape('', '.target(name: "Tool")', tool));
    try {
      const violations = await analyze(
        'swift-build',
        root,
        ['Sources/Tool/main.swift'],
        stack(),
        { profile: 'stop' },
      );
      expect(violations).toStrictEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('an iOS-only package whose local dependency treats warnings as errors (#426)', () => {
  const shell = packageOnDisk(IOS_PACKAGE_STRICT_DEPENDENCY);

  function stop(): Promise<Violation[]> {
    return analyze(
      'swift-build',
      shell(),
      ['Sources/Shell/Screen.swift'],
      stack(),
      { profile: 'stop' },
    );
  }

  it('builds', async () => {
    expect(await stop()).toStrictEqual([]);
  });

  it('reports a warning in the dependency there, at its file and line', async () => {
    const unused = 'Kit/Sources/Kit/Unused.swift';
    writeFileSync(path.join(shell(), unused), UNUSED_VALUE);
    expect(places(await stop())).toStrictEqual([
      `swift-build/no-usage ${unused}:2`,
    ]);
  });
});

describe('the SwiftLint config `guardrails init` seeds, under the real SwiftLint', () => {
  const seeded = packageOnDisk({
    '.swiftlint.yml': SWIFTLINT_SEED,
    'Sources/Demo/Lint.swift': LINTED,
  });

  it('is accepted as written, and makes every finding an error', async () => {
    const violations = await analyze(
      'swiftlint',
      seeded(),
      ['Sources/Demo/Lint.swift'],
      stack(),
    );
    expect(
      violations.map(({ ruleId, line, severity }) => [ruleId, line, severity]),
    ).toStrictEqual([
      ['swiftlint/force_cast', 2, 'error'],
      ['swiftlint/force_unwrapping', 3, 'error'],
    ]);
  });
});
