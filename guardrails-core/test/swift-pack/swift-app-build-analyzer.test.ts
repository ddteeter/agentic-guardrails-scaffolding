/**
`swift-app-build` (GR-10): the project is generated on every run, built
for a generic iOS device, and the verdict read from the result bundle.
The tools' answers are the recordings under `fixtures/swift-tools/`, read
as if the stack were at `/repo/ios`.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftAnalyzer,
  type SwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import { readRecording } from '../swift-tools/recording.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE,
    tools: { xcodegen: '2.49.0' },
    app: { xcodegen: 'ios/project.yml', scheme: 'DemoApp' },
    ...keys,
  };
}

type Answer = Partial<ExecResult>;

interface Call {
  command: string;
  args: string[];
  cwd: string | undefined;
  developerDir: string | undefined;
}

function recorded(name: string, root = '/repo/ios'): Answer {
  const { exitCode, stdout, stderr } = readRecording(name, root);
  return { code: exitCode, stdout, stderr };
}

const GENERATED = recorded('xcodegen-generate');
const KILLED: Answer = { signal: 'SIGTERM' };
const NOT_STARTED: Answer = { code: 127, spawnFailed: true };

/**
A machine with XcodeGen at its pin, which answers `generate`, the build
and the reading of the bundle with what it is given.
*/
function machine(answers: {
  generate?: Answer;
  build?: Answer;
  results?: Answer;
}): { exec: Exec; calls: Call[]; ran: () => string[] } {
  const calls: Call[] = [];
  const byCommand: Record<string, Answer | undefined> = {
    'xcodegen --version': { stdout: 'Version: 2.49.0\n' },
    'xcodegen generate': answers.generate ?? GENERATED,
    'xcodebuild build': answers.build,
    'xcrun xcresulttool': answers.results,
  };
  const exec: Exec = (command, args, options) => {
    calls.push({
      command,
      args,
      cwd: options?.cwd,
      developerDir: options?.env?.DEVELOPER_DIR,
    });
    const answer = byCommand[`${command} ${String(args[0])}`];
    if (answer === undefined) {
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer });
  };
  return {
    exec,
    calls,
    ran: () => calls.map(({ command, args }) => [command, ...args].join(' ')),
  };
}

const SEAMS: SwiftSeams = {
  env: () => ({ PATH: '/bin' }),
  exists: (file) => file === `${XCODE}/usr/bin/xcodebuild`,
  realpath: (directory) => `/private${directory}`,
  glob: () => [],
  readFile: () => {
    throw new Error('swift-app-build reads no file itself');
  },
  removeFile: () => {
    throw new Error('swift-app-build removes no file itself');
  },
};

function table(written: [string, string][] = []): SwiftAnalyzer[] {
  return swiftAnalyzers({
    seams: SEAMS,
    mutation: {
      writeFile: (file, text) => {
        written.push([file, text]);
      },
      newId: () => 'run-1',
      runner: () => {
        throw new Error('swift-app-build starts no mutation runner');
      },
    },
    scratch: { withScratch: (use) => use('/scratch') },
  });
}

function analyzer(written?: [string, string][]): SwiftAnalyzer {
  const found = table(written).find(
    (candidate) => candidate.tool === 'swift-app-build',
  );
  if (found === undefined) {
    throw new Error('no Swift analyzer is named swift-app-build');
  }
  return found;
}

const asIs = (tool: string): string => tool;

function run(
  given: { exec: Exec },
  over: StackConfig = stack(),
  written?: [string, string][],
) {
  return analyzer(written).run(
    { exec: given.exec, repoRoot: '/repo', profile: 'push' },
    asIs,
    ['ios/App/DemoApp.swift'],
    over,
  );
}

const GENERATE = 'xcodegen generate --spec /repo/ios/project.yml';

const BUILD =
  'xcodebuild build -project /repo/ios/Demo.xcodeproj -scheme DemoApp ' +
  '-destination generic/platform=iOS ' +
  '-derivedDataPath /repo/ios/.build/guardrails-app-build/DerivedData ' +
  '-resultBundlePath /scratch/build.xcresult CODE_SIGNING_ALLOWED=NO';

const RESULTS =
  'xcrun xcresulttool get build-results --path /scratch/build.xcresult ' +
  '--compact';

const FAILED_BUILD: Answer = { code: 65 };

describe('swift-app-build', () => {
  it('is a push-rung, whole-project analyzer held to the xcodegen pin', () => {
    const { tool, provider, minRung, scope } = analyzer();
    expect({ tool, provider, minRung, scope }).toStrictEqual({
      tool: 'swift-app-build',
      provider: 'xcodegen',
      minRung: 'push',
      scope: 'whole-project',
    });
  });

  it('generates the project, builds the scheme and reads the bundle, from the stack root with the developer directory', async () => {
    const written: [string, string][] = [];
    const given = machine({
      build: {},
      results: recorded('app-build-clean'),
    });
    await expect(run(given, stack(), written)).resolves.toStrictEqual([]);
    expect(given.ran()).toStrictEqual([
      'xcodegen --version',
      GENERATE,
      BUILD,
      RESULTS,
    ]);
    expect(given.calls.slice(1).map(({ cwd }) => cwd)).toStrictEqual([
      '/repo/ios',
      '/repo/ios',
      '/repo/ios',
    ]);
    expect(given.calls.map(({ developerDir }) => developerDir)).toStrictEqual([
      XCODE,
      XCODE,
      XCODE,
      XCODE,
    ]);
    // What the build leaves in the stack is kept out of git by the gate.
    expect(written).toStrictEqual([
      ['/repo/ios/.build/guardrails-app-build/.gitignore', '*\n'],
    ]);
  });

  it('builds the app although no Swift file changed: it is a whole-project check', async () => {
    const given = machine({
      build: {},
      results: recorded('app-build-clean'),
    });
    await expect(
      analyzer().run(
        { exec: given.exec, repoRoot: '/repo', profile: 'push' },
        asIs,
        [],
        stack(),
      ),
    ).resolves.toStrictEqual([]);
    expect(given.ran()).toStrictEqual([
      'xcodegen --version',
      GENERATE,
      BUILD,
      RESULTS,
    ]);
  });

  it('builds a stack at the repository root from the root', async () => {
    const given = machine({
      generate: recorded('xcodegen-generate', '/repo'),
      build: {},
      results: recorded('app-build-clean', '/repo'),
    });
    const written: [string, string][] = [];
    await run(
      given,
      stack({ root: '.', app: { xcodegen: 'project.yml', scheme: 'Other' } }),
      written,
    );
    expect(given.ran().slice(1, 3)).toStrictEqual([
      'xcodegen generate --spec /repo/project.yml',
      'xcodebuild build -project /repo/Demo.xcodeproj -scheme Other ' +
        '-destination generic/platform=iOS ' +
        '-derivedDataPath /repo/.build/guardrails-app-build/DerivedData ' +
        '-resultBundlePath /scratch/build.xcresult CODE_SIGNING_ALLOWED=NO',
    ]);
    expect(given.calls[2]?.cwd).toBe('/repo');
    expect(written[0]?.[0]).toBe(
      '/repo/.build/guardrails-app-build/.gitignore',
    );
  });

  it('builds nothing, and says nothing, for a stack that names no app', async () => {
    const given = machine({});
    const { app: _app, ...packagesOnly } = stack();
    const written: [string, string][] = [];
    await expect(run(given, packagesOnly, written)).resolves.toStrictEqual([]);
    expect(given.ran()).toStrictEqual(['xcodegen --version']);
    expect(written).toStrictEqual([]);
  });

  it('reports a compiler error at its file, under the repository’s own name for it', async () => {
    const given = machine({
      build: FAILED_BUILD,
      results: recorded('app-build-type-error'),
    });
    await expect(run(given)).resolves.toStrictEqual([
      {
        ruleId: 'swift-app-build/swift-compiler-error',
        file: 'ios/App/Broken.swift',
        line: 3,
        message:
          "Cannot convert return expression of type 'String' to return type " +
          "'Int'",
        severity: 'error',
        fixable: false,
        tool: 'swift-app-build',
      },
    ]);
  });

  it('reports a warning in a file although the build succeeded', async () => {
    const given = machine({
      build: {},
      results: recorded('app-build-warning'),
    });
    const violations = await run(given);
    expect(
      violations.map(({ ruleId, file, line }) => [ruleId, file, line]),
    ).toStrictEqual([['swift-app-build/no-usage', 'ios/App/Unused.swift', 2]]);
  });

  it('files a link failure against the stack’s spec', async () => {
    const given = machine({
      build: FAILED_BUILD,
      results: recorded('app-build-link-error'),
    });
    const violations = await run(given);
    expect(
      violations.map(({ file, message }) => [file, message]),
    ).toStrictEqual([
      ['ios/project.yml', 'Undefined symbol: _guardrails_missing_symbol'],
      [
        'ios/project.yml',
        'Linker command failed with exit code 1 (use -v to see invocation)',
      ],
    ]);
  });

  it('reports a spec XcodeGen refuses with what XcodeGen said, and builds nothing', async () => {
    const given = machine({
      generate: recorded('xcodegen-unknown-target-type'),
    });
    await expect(run(given)).resolves.toStrictEqual([
      {
        ruleId: 'swift-app-build/project-spec',
        file: 'ios/project.yml',
        message:
          'XcodeGen could not generate the project from ios/project.yml, so ' +
          'the app was NOT built. It said: Parsing project spec failed: ' +
          'Unknown Target type: nonsense',
        severity: 'error',
        fixable: false,
        tool: 'swift-app-build',
      },
    ]);
    expect(given.ran()).toStrictEqual(['xcodegen --version', GENERATE]);
  });

  it('quotes both of XcodeGen’s streams, and says so when it printed nothing', async () => {
    const [both] = await run(
      machine({ generate: { code: 1, stdout: ' out \n', stderr: ' err \n' } }),
    );
    expect(both?.message).toMatch(/It said: err\nout$/);
    const [silent] = await run(machine({ generate: { code: 1 } }));
    expect(silent?.message).toMatch(/It said: nothing$/);
  });

  it('fails the check when XcodeGen exits clean without naming a project', async () => {
    const given = machine({ generate: { stdout: 'Loaded project\n' } });
    await expect(run(given)).resolves.toStrictEqual([
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'ios/project.yml',
        message:
          '`xcodegen generate` exited 0 without a "Created project at" ' +
          'line, so where the project is is not known and the app was NOT ' +
          'built. A build that did not happen is a failed gate, not a clean ' +
          'one. XcodeGen printed: Loaded project',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
    expect(given.ran()).toStrictEqual(['xcodegen --version', GENERATE]);
  });

  it('reports a killed XcodeGen as killed, and builds nothing', async () => {
    const given = machine({ generate: { ...GENERATED, ...KILLED } });
    const violations = await run(given);
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('xcodegen was killed by SIGTERM');
    expect(given.ran()).toStrictEqual(['xcodegen --version', GENERATE]);
  });

  it('reports a scheme the project does not have with what xcodebuild said', async () => {
    const given = machine({
      build: recorded('xcodebuild-no-scheme'),
      results: recorded('app-build-no-scheme'),
    });
    const violations = await run(given);
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain(
      'swift-app-build exited with code 65',
    );
    expect(violations[0]?.message).toContain(
      'does not contain a scheme named "Nope"',
    );
  });

  it('reports a killed build as killed, and reads no bundle', async () => {
    const given = machine({ build: KILLED });
    const violations = await run(given);
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain(
      'swift-app-build was killed by SIGTERM',
    );
    expect(given.ran()).toStrictEqual(['xcodegen --version', GENERATE, BUILD]);
  });

  it('fails the check when a clean build’s bundle cannot be read, with why', async () => {
    const given = machine({
      build: {},
      results: {
        code: 64,
        stderr: 'Error: File or directory doesn’t exist at path\n',
      },
    });
    const violations = await run(given);
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain(
      'swift-app-build exited with code 64',
    );
    expect(violations[0]?.message).toContain('File or directory doesn’t exist');
  });

  it('fails the check when the reading of a clean build’s bundle is killed', async () => {
    const given = machine({
      build: {},
      results: { ...recorded('app-build-clean'), ...KILLED },
    });
    const violations = await run(given);
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('swift-app-build was killed by SIGTERM'),
    ]);
  });

  it('reports the build’s own failure when its bundle cannot be read', async () => {
    const given = machine({
      build: { code: 70, stderr: 'xcodebuild: error: unable to write\n' },
      results: { code: 64, stderr: 'Error: no bundle\n' },
    });
    const violations = await run(given);
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('swift-app-build exited with code 70'),
    ]);
    expect(violations[0]?.message).toContain('unable to write');
  });

  it('fails the check when a failed build’s report holds no issue', async () => {
    const given = machine({
      build: FAILED_BUILD,
      results: {
        stdout: JSON.stringify({
          status: 'failed',
          errors: [],
          warnings: [],
          analyzerWarnings: [],
        }),
      },
    });
    const violations = await run(given);
    expect(violations.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining('swift-app-build exited with code 65'),
    ]);
  });

  it.each([
    ['XcodeGen', { generate: NOT_STARTED }, [GENERATE]],
    ['xcodebuild', { build: NOT_STARTED }, [GENERATE, BUILD]],
    ['xcrun', { build: {}, results: NOT_STARTED }, [GENERATE, BUILD, RESULTS]],
  ])(
    'leaves a %s that could not be started to the orchestrator, and stops there',
    async (_name, answers, spawned) => {
      const given = machine(answers);
      await expect(run(given)).resolves.toStrictEqual([]);
      expect(given.ran()).toStrictEqual(['xcodegen --version', ...spawned]);
    },
  );

  it('refuses to build an app whose stack does not pin xcodegen', async () => {
    const given = machine({});
    const violations = await run(given, stack({ tools: {} }));
    expect(violations.map(({ ruleId, file }) => [ruleId, file])).toStrictEqual([
      ['guardrails/analyzer-failed', 'guardrails.config.json'],
    ]);
    expect(violations[0]?.message).toContain(
      'xcodegen is enabled for the Swift stack at "ios" but has no pin',
    );
    expect(given.ran()).toStrictEqual([]);
  });
});
