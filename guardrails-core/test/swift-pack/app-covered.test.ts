/**
`swift-build` at ci leaves an iOS-only package with no tests to the app's
build (#485). What the app's build compiled is read from its log, whose
lines here have the shape xcodebuild's have (Xcode 26.6; the live suite
reads a real one).
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import { swiftAnalyzers } from '../../src/swift-pack/analyzers.js';
import {
  compiledModules,
  isCompiled,
} from '../../src/swift-pack/app-covered.js';
import {
  type PackageManifest,
  parseDumpPackage,
} from '../../src/swift-pack/manifest.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import { readRecording } from '../swift-tools/recording.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';

/**
The lines xcodebuild prints as it compiles one module.
*/
function compileOf(module: string, flags: string): string {
  return [
    `SwiftDriver ${module} normal arm64 com.apple.xcode.tools.swift.compiler (in target '${module}' from project '${module}')`,
    '    cd /repo/ios/Demo.xcodeproj',
    `    builtin-SwiftDriver -- ${XCODE}/usr/bin/swiftc -module-name ${module} -Onone ${flags} -swift-version 6`,
    '',
  ].join('\n');
}

function dumpOf(
  name: string,
  { platform = 'ios', targets = [[name, 'regular']] }: PackageShape = {},
): string {
  return JSON.stringify({
    name,
    platforms: [{ platformName: platform, version: '26.0' }],
    dependencies: [],
    products: [],
    targets: targets.map(([target, type]) => ({
      name: target,
      type,
      dependencies: [],
      settings: [],
    })),
    toolsVersion: { _version: '6.2.0' },
  });
}

interface PackageShape {
  platform?: string;
  targets?: [string, string][];
}

function manifestOf(name: string, shape?: PackageShape): PackageManifest {
  const manifest = parseDumpPackage(dumpOf(name, shape));
  if (manifest === undefined) {
    throw new Error('the manifest does not parse');
  }
  return manifest;
}

describe('compiledModules', () => {
  it('names each package module that was compiled with its warnings on', () => {
    const log = [
      compileOf('Feed', '-package-name feed'),
      compileOf('Quiet', '-package-name quiet -suppress-warnings'),
      compileOf('DemoApp', '-DDEBUG'),
      '    swiftc -module-name Copied -package-name copied',
      compileOf('Kit', '-package-name feed'),
    ].join('\n');
    expect([...compiledModules(log)]).toStrictEqual(['feed/Feed', 'feed/Kit']);
  });
});

describe('isCompiled', () => {
  const both = new Set(['feed_ui/Feed', 'feed_ui/Feed_Kit']);
  const twoTargets = manifestOf('Anything', {
    targets: [
      ['Feed', 'regular'],
      ['Feed-Kit', 'regular'],
    ],
  });

  it('is so when every target was, by the names the compiler is given', () => {
    expect(isCompiled(both, 'ios/Feed-UI', twoTargets, ['ios/Shell'])).toBe(
      true,
    );
  });

  it('is not so when one target was not', () => {
    const one = new Set(['feed_ui/Feed']);
    expect(isCompiled(one, 'ios/Feed-UI', twoTargets, [])).toBe(false);
  });

  it('is not so for a package whose directory name another shares', () => {
    expect(
      isCompiled(both, 'ios/Feed-UI', twoTargets, ['ios/Shell', 'old/feed-ui']),
    ).toBe(false);
  });
});

const PACKAGES = ['ios/Packages/Feed', 'ios/Packages/Shell'];

const STACK: StackConfig = {
  pack: 'swift',
  root: 'ios',
  exclude: [],
  wholeProjectTrigger: 'stack-changes',
  debugTargets: [],
  developerDir: XCODE,
  tools: { xcodegen: '2.49.0' },
  packages: ['ios/Packages/*'],
  app: { xcodegen: 'ios/project.yml', scheme: 'DemoApp' },
};

const BOTH =
  compileOf('Feed', '-package-name feed') +
  compileOf('Shell', '-package-name shell');

interface Given {
  /**
  The app build's log.
  */
  log?: string;
  app?: Partial<ExecResult>;
  xcodegen?: Partial<ExecResult>;
  /**
  What reading the app build's result bundle answers.
  */
  appResults?: Partial<ExecResult>;
  /**
  The result bundle of a package built by itself.
  */
  results?: string;
  shapes?: Record<string, PackageShape>;
  profile?: Rung;
  selected?: string[] | undefined;
  packages?: string[];
}

/**
What the fake tools answer from, and where they note each build.
*/
interface Tools {
  given: Given;
  built: string[];
}

function answerSwift(
  { given, built }: Tools,
  args: readonly string[],
): Partial<ExecResult> {
  const last = String(args.at(-1));
  const name = last.slice(last.lastIndexOf('/') + 1);
  if (args[0] === 'build') {
    built.push(`host ${name}`);
    return {};
  }
  return { stdout: dumpOf(name, given.shapes?.[name]) };
}

function answerXcodebuild(
  { given, built }: Tools,
  args: readonly string[],
): Partial<ExecResult> {
  const scheme = String(args[args.indexOf('-scheme') + 1]);
  built.push(scheme);
  return scheme === 'DemoApp'
    ? { stdout: given.log ?? BOTH, ...given.app }
    : {};
}

function answerResults(
  { given }: Tools,
  args: readonly string[],
): Partial<ExecResult> {
  const isApp = args.includes('/scratch/build.xcresult');
  if (isApp && given.appResults !== undefined) {
    return given.appResults;
  }
  return {
    stdout: readRecording(
      isApp ? 'app-build-clean' : (given.results ?? 'ios-package-build-clean'),
      isApp ? '/repo/ios' : '/repo/ios/Packages/Shell',
    ).stdout,
  };
}

function answer(
  tools: Tools,
  command: string,
  args: readonly string[],
): Partial<ExecResult> {
  if (command === 'swift') {
    return answerSwift(tools, args);
  }
  if (command === 'xcodegen') {
    return args[0] === '--version'
      ? (tools.given.xcodegen ?? { stdout: 'Version: 2.49.0\n' })
      : readGenerated();
  }
  if (command === 'xcodebuild') {
    return answerXcodebuild(tools, args);
  }
  return answerResults(tools, args);
}

/**
`swift-build` and then `swift-app-build` over the two packages: what each
found, the schemes xcodebuild built, in order, and what was said.
*/
async function gate(given: Given = {}) {
  const packages = given.packages ?? PACKAGES;
  const built: string[] = [];
  const said: string[] = [];
  const exec: Exec = (command, args) =>
    Promise.resolve({
      code: 0,
      stdout: '',
      stderr: '',
      ...answer({ given, built }, command, args),
    });
  const table = swiftAnalyzers({
    seams: {
      env: () => ({ PATH: '/bin' }),
      exists: (file) =>
        file === `${XCODE}/usr/bin/xcodebuild` ||
        packages.some(
          (directory) => file === `/repo/${directory}/Package.swift`,
        ),
      realpath: (directory) => directory,
      glob: () => packages,
      readFile: () => undefined,
      removeFile: () => undefined,
    },
    mutation: {
      writeFile: () => undefined,
      runner: () => undefined,
      newId: () => 'run-1',
    },
    scratch: { withScratch: (use) => use('/scratch') },
  });
  const run = (tool: string) => {
    const analyzer = table.find((candidate) => candidate.tool === tool);
    if (analyzer === undefined) {
      throw new Error(`no Swift analyzer is named ${tool}`);
    }
    const selected =
      'selected' in given ? given.selected : ['swift-build', 'swift-app-build'];
    return analyzer.run(
      {
        exec,
        repoRoot: '/repo',
        profile: given.profile ?? 'ci',
        progress: (line) => {
          said.push(line);
        },
        ...(selected !== undefined && { selected: new Set(selected) }),
      },
      (name) => name,
      packages.map((directory) => `${directory}/Sources/A.swift`),
      STACK,
    );
  };
  const first = await run('swift-build');
  const beforeApp = [...built];
  const second = await run('swift-app-build');
  return { first, second, beforeApp, built, said };
}

function readGenerated(): Partial<ExecResult> {
  return { stdout: readRecording('xcodegen-generate', '/repo/ios').stdout };
}

function covered(name: string): string {
  return (
    `guardrails: swift-build: ios/Packages/${name} was compiled by the ` +
    'app’s build, so it was not built alone (#485).'
  );
}

describe('swift-build at ci and the packages the app’s build compiles (#485)', () => {
  it('builds neither by itself, and names each with why', async () => {
    const { first, second, built, said } = await gate();
    expect([...first, ...second]).toStrictEqual([]);
    expect(built).toStrictEqual(['DemoApp']);
    expect(said).toStrictEqual([covered('Feed'), covered('Shell')]);
  });

  it('builds a package the app no longer includes by itself again, and reports what it finds', async () => {
    const { first, second, beforeApp, built, said } = await gate({
      log: compileOf('Feed', '-package-name feed'),
      results: 'ios-package-build-type-error',
    });
    expect(beforeApp).toStrictEqual([]);
    expect(built).toStrictEqual(['DemoApp', 'Shell-Package']);
    expect(said).toStrictEqual([covered('Feed')]);
    expect(first).toStrictEqual([]);
    expect(second.map(({ tool, file }) => [tool, file])).toStrictEqual([
      ['swift-build', 'ios/Packages/Shell/Sources/Shell/Broken.swift'],
    ]);
  });

  it('always builds a package that has tests by itself', async () => {
    const { beforeApp, built, said } = await gate({
      shapes: {
        Shell: {
          targets: [
            ['Shell', 'regular'],
            ['ShellTests', 'test'],
          ],
        },
      },
    });
    expect(beforeApp).toStrictEqual(['Shell-Package']);
    expect(built).toStrictEqual(['Shell-Package', 'DemoApp']);
    expect(said).toStrictEqual([covered('Feed')]);
  });

  it('still builds a package the host can build on the host', async () => {
    const { built, said } = await gate({
      shapes: { Shell: { platform: 'macos' } },
    });
    expect(built).toStrictEqual(['host Shell', 'DemoApp']);
    expect(said).toStrictEqual([covered('Feed')]);
  });

  it('builds two packages in directories of one name by themselves: the log does not say which it compiled', async () => {
    const { built, said } = await gate({
      packages: ['ios/Packages/Feed', 'ios/Old/Feed'],
    });
    expect(built).toStrictEqual(['DemoApp', 'Feed-Package', 'Feed-Package']);
    expect(said).toStrictEqual([]);
  });

  it.each<[string, Given]>([
    ['below ci', { profile: 'push' }],
    ['when the app’s build is turned off', { selected: ['swift-build'] }],
    ['when what the pass runs is not known', { selected: undefined }],
  ])('builds each by itself, before the app, %s', async (_when, given) => {
    const { beforeApp, said } = await gate(given);
    expect(beforeApp).toStrictEqual(['Feed-Package', 'Shell-Package']);
    expect(said).toStrictEqual([]);
  });

  it.each<[string, Given, string[]]>([
    ['the app’s build failed', { app: { code: 65 } }, ['DemoApp']],
    [
      'XcodeGen is not at its pin',
      { xcodegen: { stdout: 'Version: 1.0.0\n' } },
      [],
    ],
    [
      'XcodeGen could not be started',
      { xcodegen: { code: 127, spawnFailed: true } },
      [],
    ],
    [
      'the reader of the app build’s findings could not be started',
      { appResults: { code: 127, spawnFailed: true } },
      ['DemoApp'],
    ],
    [
      'the app build’s findings could not be read',
      { appResults: { code: 64, stderr: 'Error: no bundle' } },
      ['DemoApp'],
    ],
    ['every module was up to date', { log: 'Build succeeded\n' }, ['DemoApp']],
  ])('builds each by itself when %s', async (_when, given, app) => {
    const { built, said } = await gate(given);
    expect(built).toStrictEqual([...app, 'Feed-Package', 'Shell-Package']);
    expect(said).toStrictEqual([]);
  });
});
