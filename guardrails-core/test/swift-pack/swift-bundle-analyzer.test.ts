/**
`swift-bundle` (GR-20): the app is archived with no signing, and each
check reads one tool's answer about it. The stack is at `/repo/ios`, and
the archive in `/scratch`.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { BundleContract, StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftAnalyzer,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import type { ArchivedFile } from '../../src/swift-pack/swift-bundle-analyzer.js';
import type { Violation } from '../../src/violation.js';
import { readRecording } from '../swift-tools/recording.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';
const SPEC = 'ios/project.yml';
const APP = 'Products/Applications/DemoApp.app';
const DSYM = 'dSYMs/DemoApp.app.dSYM/Contents/Resources/DWARF/DemoApp';

const CLEAN: BundleContract = {
  libraries: ['SwiftUI'],
  entitlements: { 'com.apple.developer.healthkit': true },
  maxMegabytes: 0.001,
};

const DEMO = { xcodegen: SPEC, scheme: 'DemoApp' };

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: ['Hooks'],
    developerDir: XCODE,
    tools: { xcodegen: '2.49.0' },
    app: { ...DEMO, bundle: CLEAN },
    ...keys,
  };
}

const FILES: readonly ArchivedFile[] = [
  { file: 'Info.plist', bytes: 5000, isBinary: false },
  { file: `${APP}/DemoApp`, bytes: 700, isBinary: true },
  { file: `${APP}/PrivacyInfo.xcprivacy`, bytes: 300, isBinary: false },
  { file: DSYM, bytes: 9000, isBinary: true },
];

type Answer = Partial<ExecResult>;

const KILLED: Answer = { signal: 'SIGTERM' };
const NOT_STARTED: Answer = { code: 127, spawnFailed: true };

function recorded(name: string): Answer {
  const { exitCode, stdout, stderr } = readRecording(name, '/repo/ios');
  return { code: exitCode, stdout, stderr };
}

const SETTINGS = JSON.stringify([
  {
    buildSettings: {
      WRAPPER_NAME: 'DemoApp.app',
      SRCROOT: '/repo/ios',
      CODE_SIGN_ENTITLEMENTS: 'App.entitlements',
    },
  },
]);

const ANSWERS = {
  'xcodegen --version': { stdout: 'Version: 2.49.0\n' },
  'xcodegen generate': recorded('xcodegen-generate'),
  'xcodebuild archive -project': {},
  'xcrun xcresulttool': recorded('app-build-clean'),
  'xcrun otool': {
    stdout:
      '/scratch/DemoApp:\n' +
      '\t/System/Library/Frameworks/SwiftUI.framework/SwiftUI ' +
      '(compatibility version 1.0.0, current version 7.5.3)\n',
  },
  'xcrun nm': { stdout: '\n/a:\n_$s4Core1aSiyF\n__mh_execute_header\n' },
  'xcrun swift-demangle': { stdout: 'Core.a() -> Swift.Int\n' },
  'xcodebuild archive -showBuildSettings': { stdout: SETTINGS },
  'plutil PrivacyInfo.xcprivacy': { stdout: '{"NSPrivacyTracking":false}' },
  'plutil App.entitlements': {
    stdout: '{"com.apple.developer.healthkit":true}',
  },
} satisfies Record<string, Answer>;

type Answers = Partial<Record<keyof typeof ANSWERS, Answer>>;

interface Call {
  line: string;
  cwd: string | undefined;
  developerDir: string | undefined;
  input: string | undefined;
  /**
  Was the command given an input at all, even an undefined one?
  */
  hasInput: boolean;
}

/**
The entry of the answers that a command is given: by its first argument,
its second as well for xcodebuild, and the file it reads for plutil.
*/
function keyOf(command: string, args: readonly string[]): string {
  if (command === 'plutil') {
    return `plutil ${String(args.at(-1)?.split('/').at(-1))}`;
  }
  return [command, ...args.slice(0, command === 'xcodebuild' ? 2 : 1)].join(
    ' ',
  );
}

function machine(answers: Answers = {}): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const byKey = new Map<string, Answer>(
    Object.entries({ ...ANSWERS, ...answers }),
  );
  const exec: Exec = (command, args, options) => {
    calls.push({
      line: [command, ...args].join(' '),
      cwd: options?.cwd,
      developerDir: options?.env?.DEVELOPER_DIR,
      input: options?.input,
      hasInput: options !== undefined && 'input' in options,
    });
    const answer = byKey.get(keyOf(command, args));
    if (answer === undefined) {
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer });
  };
  return { exec, calls };
}

interface Given {
  answers?: Answers;
  files?: readonly ArchivedFile[];
  keys?: Partial<StackConfig>;
  bundle?: BundleContract;
}

function refuse(): never {
  throw new Error('swift-bundle does not use this');
}

function analyzerOver(
  files: readonly ArchivedFile[],
  written: [string, string][],
): SwiftAnalyzer {
  const found = swiftAnalyzers({
    seams: {
      env: () => ({ PATH: '/bin' }),
      exists: (file) => file === `${XCODE}/usr/bin/xcodebuild`,
      realpath: (directory) => `/private${directory}`,
      glob: refuse,
      readFile: refuse,
      removeFile: refuse,
    },
    mutation: {
      writeFile: (file, text) => {
        written.push([file, text]);
      },
      newId: refuse,
      runner: refuse,
    },
    scratch: { withScratch: (use) => use('/scratch') },
    archivedFiles: (directory) =>
      directory === '/scratch/app.xcarchive' ? [...files] : refuse(),
  }).find(({ tool }) => tool === 'swift-bundle');
  if (found === undefined) {
    throw new Error('no Swift analyzer is named swift-bundle');
  }
  return found;
}

async function run({
  answers,
  files = FILES,
  keys,
  bundle = CLEAN,
}: Given = {}): Promise<{
  violations: Violation[];
  calls: Call[];
  written: [string, string][];
}> {
  const { exec, calls } = machine(answers);
  const written: [string, string][] = [];
  const violations = await analyzerOver(files, written).run(
    { exec, repoRoot: '/repo', profile: 'ci' },
    (tool) => tool,
    [],
    stack({ app: { ...DEMO, bundle }, ...keys }),
  );
  return { violations, calls, written };
}

async function found(given: Given): Promise<string[]> {
  const { violations } = await run(given);
  return violations.map(
    ({ ruleId, file, message }) => `${ruleId} ${file} ${message}`,
  );
}

const SETTINGS_CALL =
  'xcodebuild archive -showBuildSettings -json ' +
  '-project /repo/ios/Demo.xcodeproj -scheme DemoApp ' +
  '-destination generic/platform=iOS ' +
  '-derivedDataPath /repo/ios/.build/guardrails-bundle/DerivedData';

describe('swift-bundle: the archive', () => {
  it('archives the scheme unsigned, reads what is in it, and passes one that is as expected', async () => {
    const { violations, calls, written } = await run();
    expect(violations).toStrictEqual([]);
    const lines = calls.map(({ line }) => line);
    expect(lines.slice(0, 4)).toStrictEqual([
      'xcodegen --version',
      'xcodegen generate --spec /repo/ios/project.yml',
      'xcodebuild archive -project /repo/ios/Demo.xcodeproj -scheme DemoApp ' +
        '-archivePath /scratch/app.xcarchive ' +
        '-destination generic/platform=iOS ' +
        '-derivedDataPath /repo/ios/.build/guardrails-bundle/DerivedData ' +
        '-resultBundlePath /scratch/archive.xcresult CODE_SIGNING_ALLOWED=NO',
      'xcrun xcresulttool get build-results --path /scratch/archive.xcresult ' +
        '--compact',
    ]);
    const binary = `/scratch/app.xcarchive/${APP}/DemoApp`;
    expect(lines.slice(4).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(
      [
        'plutil -convert json -o - -- /repo/ios/App.entitlements',
        `plutil -convert json -o - -- /scratch/app.xcarchive/${APP}/PrivacyInfo.xcprivacy`,
        SETTINGS_CALL,
        `xcrun nm -jU ${binary} /scratch/app.xcarchive/${DSYM}`,
        `xcrun otool -L ${binary}`,
        'xcrun swift-demangle --compact',
      ],
    );
    expect(new Set(calls.slice(1).map(({ cwd }) => cwd))).toStrictEqual(
      new Set(['/repo/ios']),
    );
    expect(
      new Set(calls.map(({ developerDir }) => developerDir)),
    ).toStrictEqual(new Set([XCODE]));
    expect(
      calls.map(({ input }) => input).filter((input) => input !== undefined),
    ).toStrictEqual(['_$s4Core1aSiyF']);
    expect(
      calls.filter(({ hasInput }) => hasInput).map(({ line }) => line),
    ).toStrictEqual(['xcrun swift-demangle --compact']);
    expect(written).toStrictEqual([
      ['/repo/ios/.build/guardrails-bundle/.gitignore', '*\n'],
    ]);
  });

  it.each([
    ['an app with no bundle', { app: DEMO }],
    ['a stack with no app', { app: undefined }],
  ])('archives nothing for %s', async (_name, { app }) => {
    const { exec, calls } = machine();
    const { app: _app, ...rest } = stack();
    await expect(
      analyzerOver(FILES, []).run(
        { exec, repoRoot: '/repo', profile: 'ci' },
        (tool) => tool,
        [],
        { ...rest, ...(app !== undefined && { app }) },
      ),
    ).resolves.toStrictEqual([]);
    expect(calls.map(({ line }) => line)).toStrictEqual(['xcodegen --version']);
  });

  it('reports a spec XcodeGen refuses as its own finding, and archives nothing', async () => {
    const { violations, calls } = await run({
      answers: {
        'xcodegen generate': recorded('xcodegen-unknown-target-type'),
      },
    });
    expect(
      violations.map(({ ruleId, file, tool }) => [ruleId, file, tool]),
    ).toStrictEqual([['swift-bundle/project-spec', SPEC, 'swift-bundle']]);
    expect(calls).toHaveLength(2);
  });

  it('reports what stopped a Release build, and checks nothing', async () => {
    const { violations, calls } = await run({
      answers: {
        'xcodebuild archive -project': { code: 65 },
        'xcrun xcresulttool': recorded('app-build-type-error'),
      },
      files: [],
    });
    expect(
      violations.map(({ ruleId, file, line }) => [ruleId, file, line]),
    ).toStrictEqual([
      ['swift-bundle/swift-compiler-error', 'ios/App/Broken.swift', 3],
    ]);
    expect(calls).toHaveLength(4);
  });

  it('reports a warning of the Release build, and still checks the app', async () => {
    await expect(
      found({
        answers: { 'xcrun xcresulttool': recorded('app-build-warning') },
        bundle: { ...CLEAN, libraries: [] },
      }),
    ).resolves.toStrictEqual([
      expect.stringMatching(/^swift-bundle\/no-usage ios\/App\/Unused\.swift /),
      expect.stringMatching(/^swift-bundle\/unexpected-library /),
    ]);
  });

  it('fails an archive with no app in it', async () => {
    await expect(
      found({
        files: [
          { file: 'Info.plist', bytes: 1, isBinary: false },
          { file: 'x/Products/Applications/A.app/A', bytes: 1, isBinary: true },
          { file: 'Products/Applications/A.app', bytes: 1, isBinary: false },
        ],
      }),
    ).resolves.toStrictEqual([
      `guardrails/analyzer-failed ${SPEC} the archive of the scheme DemoApp ` +
        'holds no app, so nothing in it was checked. A check that did not ' +
        'happen is a failed gate, not a clean one.',
    ]);
  });

  it('files a finding, and a check that did not happen, as errors no fix removes', async () => {
    const { violations } = await run({
      answers: { 'xcodebuild archive -showBuildSettings': { stdout: '[]' } },
      bundle: { ...CLEAN, libraries: [] },
    });
    const error = {
      file: SPEC,
      message: expect.any(String) as unknown,
      severity: 'error',
      fixable: false,
    };
    expect(violations).toStrictEqual([
      {
        ...error,
        ruleId: 'swift-bundle/unexpected-library',
        tool: 'swift-bundle',
      },
      { ...error, ruleId: 'guardrails/analyzer-failed', tool: 'guardrails' },
    ]);
  });

  it('leaves an xcodebuild that could not be started to the orchestrator', async () => {
    await expect(
      found({
        answers: { 'xcodebuild archive -project': NOT_STARTED },
        files: [],
      }),
    ).resolves.toStrictEqual([]);
  });
});

describe('swift-bundle: size', () => {
  it('passes an app exactly at its budget, counting only the app', async () => {
    await expect(found({})).resolves.toStrictEqual([]);
  });

  it('fails one that is a byte over', async () => {
    await expect(
      found({
        files: [...FILES, { file: `${APP}/extra`, bytes: 1, isBinary: false }],
      }),
    ).resolves.toStrictEqual([
      `swift-bundle/size ${SPEC} the archived app’s files add up to 1001 ` +
        'bytes (0.00 MB), over the budget of 0.001 MB (app.bundle.maxMegabytes).',
    ]);
  });

  it('fails one that has no budget, with its size', async () => {
    const { maxMegabytes: _maxMegabytes, ...bundle } = CLEAN;
    await expect(found({ bundle })).resolves.toStrictEqual([
      `swift-bundle/size ${SPEC} the archived app’s files add up to 1000 ` +
        'bytes (0.00 MB), and the stack has no budget for it. Ask the ' +
        'developer for one, as app.bundle.maxMegabytes in guardrails.config.json.',
    ]);
  });
});

describe('swift-bundle: the privacy manifest', () => {
  it('fails an app without one at its top level', async () => {
    await expect(
      found({
        files: FILES.map((entry) =>
          entry.file.endsWith('.xcprivacy')
            ? { ...entry, file: `${APP}/Kit.bundle/PrivacyInfo.xcprivacy` }
            : entry,
        ),
      }),
    ).resolves.toStrictEqual([
      `swift-bundle/no-privacy-manifest ${SPEC} the archived app has no ` +
        'PrivacyInfo.xcprivacy at its top level. Add the file to the app ' +
        'target’s resources.',
    ]);
  });

  it('fails one that is a property list with no dictionary at its top', async () => {
    await expect(
      found({ answers: { 'plutil PrivacyInfo.xcprivacy': { stdout: '[]' } } }),
    ).resolves.toStrictEqual([
      `swift-bundle/no-privacy-manifest ${SPEC} the archived app’s ` +
        'PrivacyInfo.xcprivacy is not a property list with a dictionary at ' +
        'its top, so it declares nothing.',
    ]);
  });
});

describe('swift-bundle: libraries', () => {
  it('fails a library that is not listed, and a listed one that is not there', async () => {
    await expect(
      found({ bundle: { ...CLEAN, libraries: ['UIKit'] } }),
    ).resolves.toStrictEqual([
      `swift-bundle/unexpected-library ${SPEC} the app links or embeds ` +
        'SwiftUI, which the stack’s app.bundle.libraries does not list. If it ' +
        'belongs in the app, ask the developer to add it to ' +
        'guardrails.config.json; if not, find what brings it in.',
      `swift-bundle/stale-library ${SPEC} the stack’s app.bundle.libraries lists ` +
        'UIKit, which the app neither links nor embeds. Ask the developer to ' +
        'take it out of guardrails.config.json, so that it cannot come back ' +
        'unseen.',
    ]);
  });

  it('expects none when the stack lists none', async () => {
    const { libraries: _libraries, ...bundle } = CLEAN;
    await expect(found({ bundle })).resolves.toStrictEqual([
      expect.stringMatching(/^swift-bundle\/unexpected-library .* SwiftUI,/),
    ]);
  });
});

function binary(file: string): ArchivedFile {
  return { file, bytes: 0, isBinary: true };
}

describe('swift-bundle: debug modules', () => {
  it('fails an app that holds code of one, with the symbol', async () => {
    await expect(
      found({
        answers: {
          'xcrun swift-demangle': {
            stdout: 'Core.a() -> ()\nHooks.hook() -> Swift.String\n',
          },
        },
      }),
    ).resolves.toStrictEqual([
      `swift-bundle/debug-module ${SPEC} the archived app holds code of the ` +
        'debug module Hooks: Hooks.hook() -> Swift.String. Put the code ' +
        'inside `#if DEBUG`, or take the module out of the app. If it is an ' +
        'inert Release stub, ask the developer to list it in ' +
        'app.bundle.debugStubs.',
    ]);
  });

  it('passes a stub the stack lists', async () => {
    await expect(
      found({
        answers: { 'xcrun swift-demangle': { stdout: 'Hooks.hook() -> ()\n' } },
        bundle: { ...CLEAN, debugStubs: ['Hooks.hook'] },
      }),
    ).resolves.toStrictEqual([]);
  });

  it('fails an app with no debug symbols, since it cannot look, and reads none', async () => {
    const { violations, calls } = await run({
      files: FILES.map((entry) =>
        entry.file === DSYM
          ? { ...entry, file: 'dSYMs/Kit.framework.dSYM/Kit' }
          : entry,
      ),
      keys: { debugTargets: ['Hooks', 'Menu'] },
    });
    expect(
      violations.map(({ ruleId, message }) => `${ruleId} ${message}`),
    ).toStrictEqual([
      'swift-bundle/no-symbols the archive has no debug symbols for DemoApp.app, ' +
        'so the debug modules (Hooks, Menu) could NOT be looked for. Set ' +
        'DEBUG_INFORMATION_FORMAT to dwarf-with-dsym for the archived ' +
        'configuration.',
    ]);
    expect(calls.some(({ line }) => line.startsWith('xcrun nm'))).toBe(false);
  });

  const WIDGET = `${APP}/PlugIns/W.appex/W`;
  const WIDGET_DSYM = 'dSYMs/W.appex.dSYM/Contents/Resources/DWARF/W';

  it('fails an extension with no debug symbols, and reads none', async () => {
    const { violations, calls } = await run({
      files: [...FILES, binary(WIDGET)],
    });
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('has no debug symbols for W.appex, so'),
    ]);
    expect(calls.filter(({ line }) => line.includes(' nm '))).toStrictEqual([]);
  });

  it('fails an app inside the app with no debug symbols', async () => {
    const { violations } = await run({
      files: [...FILES, binary(`${APP}/Watch/Wrist.app/Wrist`)],
    });
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('has no debug symbols for Wrist.app, so'),
    ]);
  });

  it('names each bundle with no debug symbols once', async () => {
    const { violations } = await run({
      files: [
        ...FILES.filter(({ file }) => file !== DSYM),
        binary(WIDGET),
        binary(`${APP}/PlugIns/W.appex/W2`),
      ],
    });
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining(
        'has no debug symbols for DemoApp.app, W.appex, so',
      ),
    ]);
  });

  it.each([
    ['an extension with its own', [binary(WIDGET), binary(WIDGET_DSYM)]],
    [
      'a framework without, which is read by what it exports',
      [binary(`${APP}/Frameworks/Kit.framework/Kit`)],
    ],
    [
      'a binary in a folder that only starts like an app',
      [binary(`${APP}/W.app.data/W`)],
    ],
    [
      'an extension that holds no binary',
      [{ ...binary(WIDGET), isBinary: false }],
    ],
  ])('passes %s', async (_what, more) => {
    const { violations } = await run({ files: [...FILES, ...more] });
    expect(violations).toStrictEqual([]);
  });

  it('does not take a dSYM with no symbols in it for one', async () => {
    const { violations } = await run({
      files: FILES.map((entry) =>
        entry.file === DSYM ? { ...entry, isBinary: false } : entry,
      ),
    });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'swift-bundle/no-symbols',
    ]);
  });

  it('looks for a target by its module name', async () => {
    const { violations } = await run({
      answers: {
        'xcrun swift-demangle': { stdout: 'debug_menu.open() -> ()\n' },
      },
      keys: { debugTargets: ['debug-menu'] },
    });
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('the debug module debug_menu: debug_menu.open()'),
    ]);
  });

  it('looks for none when the stack names no debug target', async () => {
    const { violations, calls } = await run({
      files: FILES.filter(({ file }) => file !== DSYM),
      keys: { debugTargets: [] },
    });
    expect(violations).toStrictEqual([]);
    expect(calls.some(({ line }) => line.startsWith('xcrun nm'))).toBe(false);
  });
});

describe('swift-bundle: entitlements', () => {
  it('fails each that differs from the ones expected', async () => {
    await expect(
      found({ bundle: { ...CLEAN, entitlements: { other: 1 } } }),
    ).resolves.toStrictEqual(
      [
        'com.apple.developer.healthkit is true, and is not expected',
        'other is expected, and the app does not ask for it',
      ].map(
        (difference) =>
          `swift-bundle/entitlements ${SPEC} the entitlement ${difference} ` +
          '(the stack’s app.bundle.entitlements in guardrails.config.json, which ' +
          'is the developer’s to change).',
      ),
    );
  });

  it('expects none when the stack lists none', async () => {
    const { entitlements: _entitlements, ...bundle } = CLEAN;
    await expect(found({ bundle })).resolves.toStrictEqual([
      expect.stringMatching(/^swift-bundle\/entitlements .* is not expected/),
    ]);
  });

  it('takes a target with no entitlements file as asking for none', async () => {
    await expect(
      found({
        answers: {
          'xcodebuild archive -showBuildSettings': {
            stdout: SETTINGS.replace('App.entitlements', ''),
          },
        },
        bundle: { ...CLEAN, entitlements: {} },
      }),
    ).resolves.toStrictEqual([]);
  });

  it('fails the check when the settings name no target that builds the app', async () => {
    await expect(
      found({
        answers: {
          'xcodebuild archive -showBuildSettings': { stdout: '[]' },
        },
      }),
    ).resolves.toStrictEqual([
      `guardrails/analyzer-failed ${SPEC} xcodebuild’s build settings name no ` +
        'target that builds DemoApp.app, so its entitlements were NOT ' +
        'checked. A check that did not happen is a failed gate, not a clean ' +
        'one.',
    ]);
  });

  it('fails the check when the entitlements file is no dictionary', async () => {
    await expect(
      found({ answers: { 'plutil App.entitlements': { stdout: '[]' } } }),
    ).resolves.toStrictEqual([
      `guardrails/analyzer-failed ${SPEC} the entitlements file ` +
        'App.entitlements is not a dictionary, so the app’s entitlements ' +
        'were NOT checked. A check that did not happen is a failed gate, not ' +
        'a clean one.',
    ]);
  });
});

describe('swift-bundle: a tool that gives no answer', () => {
  const READERS = [
    'xcrun otool',
    'xcrun nm',
    'xcrun swift-demangle',
    'xcodebuild archive -showBuildSettings',
    'plutil App.entitlements',
    'plutil PrivacyInfo.xcprivacy',
  ] as const;

  it.each(READERS)(
    'fails the check when %s fails or is killed',
    async (key) => {
      for (const answer of [{ code: 1, stderr: 'boom' }, KILLED]) {
        const { violations } = await run({ answers: { [key]: answer } });
        expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
          'guardrails/analyzer-failed',
        ]);
        expect(violations[0]?.message).toMatch(
          /^swift-bundle (?:exited with code 1|was killed by SIGTERM)/,
        );
      }
    },
  );

  it.each(READERS)(
    'leaves a %s that could not be started to the orchestrator',
    async (key) => {
      await expect(
        found({ answers: { [key]: NOT_STARTED } }),
      ).resolves.toStrictEqual([]);
    },
  );
});
