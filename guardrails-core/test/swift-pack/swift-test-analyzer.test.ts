/**
The `swift-test` analyzer's runner (GR-09): what it spawns, what it reads
and removes, and what it makes of the recorded answers of the real tool
(the package placed at `/repo/ios`).
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftAnalyzer,
  type SwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import type { Violation } from '../../src/violation.js';
import { type Recording, readRecording } from '../swift-tools/recording.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';
const EVENTS = '/repo/ios/.build/guardrails-test-events.jsonl';
const EXPORT = '/repo/ios/.build/arm64-apple-macosx/debug/codecov/Demo.json';
const TEST =
  'swift test --enable-code-coverage -Xswiftc -diagnostic-style=llvm ' +
  `--package-path /repo/ios --event-stream-output-path ${EVENTS}`;
/**
The same where a floor reads the coverage: one test at a time (#446).
*/
const MEASURED = TEST.replace('--package-path', '--no-parallel --package-path');
const SHOW = 'swift test --show-codecov-path --package-path /repo/ios';
const DUMP = 'swift package dump-package --package-path /repo/ios';

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE,
    mutate: ['ios/Sources/**', 'ios/Lib/**'],
    ...keys,
  };
}

/**
A run of the recorded scenario `name`: `swift test` answers as recorded
and writes the recorded event stream and coverage export, and
`--show-codecov-path` names the export.
*/
interface World {
  /**
  The recorded scenario, or an answer for the test run itself.
  */
  test: string | Partial<ExecResult>;
  show?: Partial<ExecResult>;
  /**
  Files on disk besides what the recording wrote.
  */
  disk?: Record<string, string>;
  globbed?: string[];
  /**
  What `swift package dump-package` answers, when not the two targets below.
  */
  dump?: Partial<ExecResult>;
  /**
  The packages, absolute, whose manifests support only iOS (#415).
  */
  iosOnly?: string[];
}

/**
The package's manifest: two targets and their tests, one target with a
directory of its own.
*/
const MANIFEST = JSON.stringify({
  name: 'Demo',
  dependencies: [],
  targets: [
    { name: 'Demo', type: 'regular' },
    { name: 'Idle', type: 'regular', path: 'Lib/Idle' },
    { name: 'DemoTests', type: 'test' },
    { name: 'Gen', type: 'plugin' },
  ],
});

/**
A manifest that supports only iOS.
*/
const IOS_ONLY_DUMP = JSON.stringify({
  name: 'Shell',
  platforms: [{ platformName: 'ios', version: '26.0', options: [] }],
  dependencies: [],
  targets: [{ name: 'Shell', type: 'regular' }],
});

const BASE: ExecResult = { code: 0, stdout: '', stderr: '' };

/**
What `swift test --show-codecov-path` answers: where the coverage is.
*/
function codecovAnswer(
  args: readonly string[],
  given: World,
): ExecResult | undefined {
  if (!args.includes('--show-codecov-path')) {
    return undefined;
  }
  return {
    ...BASE,
    stdout: `${args.at(-1) ?? ''}/.build/arm64-apple-macosx/debug/codecov/Demo.json\n`,
    ...given.show,
  };
}

/**
What `swift package dump-package` answers: the manifest, iOS-only for the
packages `given` names.
*/
function dumpAnswer(
  args: readonly string[],
  given: World,
): ExecResult | undefined {
  if (!args.includes('dump-package')) {
    return undefined;
  }
  return given.iosOnly?.includes(args.at(-1) ?? '') === true
    ? { ...BASE, stdout: IOS_ONLY_DUMP }
    : { ...BASE, stdout: MANIFEST, ...given.dump };
}

/**
What `swift test` answers: the recording, or what `given` says.
*/
function testAnswer(
  recording: Recording | undefined,
  given: World,
): ExecResult {
  return recording === undefined
    ? { ...BASE, ...(given.test as Partial<ExecResult>) }
    : {
        code: recording.exitCode,
        stdout: recording.stdout,
        stderr: recording.stderr,
      };
}

function world(given: World) {
  const recording =
    typeof given.test === 'string'
      ? readRecording(given.test, '/repo/ios')
      : undefined;
  const written: Record<string, string> = Object.fromEntries(
    Object.entries(recording?.files ?? {}).map(([file, text]) => [
      `/repo/ios/${file}`,
      text,
    ]),
  );
  const disk = new Map(Object.entries({ ...given.disk }));
  const log: string[] = [];
  const options: {
    cwd: string | undefined;
    developerDir: string | undefined;
  }[] = [];
  const exec: Exec = (command, args, execOptions) => {
    const line = [command, ...args].join(' ');
    log.push(line);
    options.push({
      cwd: execOptions?.cwd,
      developerDir: execOptions?.env?.DEVELOPER_DIR,
    });
    const answer = codecovAnswer(args, given) ?? dumpAnswer(args, given);
    if (answer !== undefined) {
      return Promise.resolve(answer);
    }
    // The real run writes its files as it goes.
    for (const [file, text] of Object.entries(written)) {
      disk.set(file, text);
    }
    return Promise.resolve(testAnswer(recording, given));
  };
  const globs: [readonly string[], string][] = [];
  const seams: SwiftSeams = {
    env: () => ({}),
    exists: (file) =>
      [
        `${XCODE}/usr/bin/xcodebuild`,
        '/repo/Package.swift',
        '/repo/ios/Package.swift',
        '/repo/ios/Packages/Other/Package.swift',
      ].includes(file),
    realpath: (directory) => directory,
    glob: (patterns, cwd) => {
      globs.push([patterns, cwd]);
      return (
        given.globbed ?? [
          'ios/Sources/Demo/Clock.swift',
          'ios/Sources/Demo/Covered.swift',
          'ios/Sources/Demo/Tier.swift',
          'ios/Lib/Idle/Idle.swift',
        ]
      );
    },
    readFile: (file) => {
      log.push(`read ${file}`);
      return disk.get(file);
    },
    removeFile: (file) => {
      log.push(`remove ${file}`);
      disk.delete(file);
    },
  };
  return { exec, seams, log, options, globs, disk };
}

function swiftTest(seams: SwiftSeams): SwiftAnalyzer {
  const found = swiftAnalyzers({ seams: seams }).find(
    ({ tool }) => tool === 'swift-test',
  );
  if (found === undefined) {
    throw new Error('the Swift pack has no swift-test analyzer');
  }
  return found;
}

async function run(
  given: World,
  over: {
    stack?: StackConfig;
    files?: string[];
    profile?: Rung;
    progress?: (line: string) => void;
  } = {},
): Promise<{ violations: Violation[]; made: ReturnType<typeof world> }> {
  const made = world(given);
  const violations = await swiftTest(made.seams).run(
    {
      exec: made.exec,
      repoRoot: '/repo',
      ...(over.profile !== undefined && { profile: over.profile }),
      ...(over.progress !== undefined && { progress: over.progress }),
    },
    (tool) => tool,
    over.files ?? ['ios/Sources/Demo/Tier.swift'],
    over.stack ?? stack(),
  );
  return { violations, made };
}

function ids(violations: readonly Violation[]): string[] {
  return violations.map(
    ({ ruleId, file, line }) => `${ruleId} ${file}:${String(line)}`,
  );
}

describe('the swift-test analyzer', () => {
  it('runs after the Stop-rung analyzers, at the commit rung, on changed files', () => {
    const table = swiftAnalyzers({ seams: world({ test: {} }).seams });
    expect(
      table
        .slice(0, 5)
        .map(({ tool, provider, minRung, scope }) =>
          [tool, provider, minRung, scope].join(' '),
        ),
    ).toStrictEqual([
      'swift-build swift stop changed-files',
      'swiftlint swiftlint stop changed-files',
      'swiftformat swiftformat stop changed-files',
      'ast-grep ast-grep stop changed-files',
      'swift-test swift commit changed-files',
    ]);
  });

  it('tests the touched package with coverage and an event stream, from the stack root, having read its manifest', async () => {
    const { made } = await run({ test: 'swift-test-xctest-only' });
    expect(made.log.slice(0, 3)).toStrictEqual([
      DUMP,
      `remove ${EVENTS}`,
      MEASURED,
    ]);
    expect(made.options[1]).toStrictEqual({
      cwd: '/repo/ios',
      developerDir: XCODE,
    });
  });

  it('reports the failures of both libraries, and asks for no coverage', async () => {
    const { violations, made } = await run({ test: 'swift-test-failing' });
    expect(ids(violations)).toStrictEqual([
      'swift-test/failed ios/Tests/DemoTests/TierTests.swift:23',
      'swift-test/failed ios/Tests/DemoTests/TierTests.swift:11',
    ]);
    expect(made.log).toStrictEqual([
      DUMP,
      `remove ${EVENTS}`,
      MEASURED,
      `read ${EVENTS}`,
      `remove ${EVENTS}`,
    ]);
  });

  it('removes a stale event stream before the run, so it is never read as this run’s', async () => {
    const stale = readRecording('swift-test-failing', '/repo/ios').files?.[
      '.build/guardrails-test-events.jsonl'
    ];
    const { violations } = await run({
      test: { code: 0 },
      disk: { [EVENTS]: stale ?? '' },
    });
    expect(
      violations.filter(({ ruleId }) => ruleId === 'swift-test/failed'),
    ).toStrictEqual([]);
  });

  it('holds a passing package to the floor: unrun regions, and a target nothing tests', async () => {
    const { violations, made } = await run({
      test: 'swift-test-partly-covered',
    });
    expect(ids(violations)).toStrictEqual([
      'swift-test/uncovered-region ios/Sources/Demo/Tier.swift:5',
      'swift-test/uncovered-region ios/Sources/Demo/Tier.swift:8',
      'swift-test/untested-target ios/Package.swift:undefined',
    ]);
    // The manifest is read once, before the run, and again from memory
    // for the floor.
    expect(made.log).toStrictEqual([
      DUMP,
      `remove ${EVENTS}`,
      MEASURED,
      `read ${EVENTS}`,
      `remove ${EVENTS}`,
      SHOW,
      `read ${EXPORT}`,
    ]);
    expect(made.options[2]).toStrictEqual({
      cwd: '/repo/ios',
      developerDir: XCODE,
    });
    // Each target's files are looked for where the manifest puts the
    // target; a test target and a plugin are not held to the floor.
    expect(made.globs).toStrictEqual([
      [['ios/Sources/Demo/**/*.swift', 'ios/Lib/Idle/**/*.swift'], '/repo'],
    ]);
  });

  it('fails when the manifest that says where the targets are cannot be read', async () => {
    const { violations } = await run({
      test: 'swift-test-partly-covered',
      dump: { stdout: 'not a manifest' },
    });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
  });

  it('holds only the files the stack’s mutate scope names', async () => {
    const { violations } = await run(
      { test: 'swift-test-partly-covered' },
      {
        stack: stack({
          mutate: ['ios/Sources/**'],
          mutateExclude: ['ios/Sources/Demo/Tier.swift', 'ios/Sources/Idle/**'],
        }),
      },
    );
    expect(violations).toStrictEqual([]);
  });

  it('holds a package to the floor for its own files, not those of a package it depends on (#427)', async () => {
    const other = '/repo/ios/Packages/Other/Sources/Other';
    const own = '/repo/ios/Sources/Demo';
    const short = { count: 2, covered: 1 };
    const shortFile = (filename: string) => ({
      filename,
      summary: { lines: short, regions: short },
    });
    const { violations } = await run(
      {
        test: { code: 0 },
        disk: {
          [EXPORT]: JSON.stringify({
            data: [
              {
                files: [
                  shortFile(`${own}/Short.swift`),
                  shortFile(`${own}/Unrun.swift`),
                  shortFile(`${other}/Short.swift`),
                  shortFile(`${other}/Unrun.swift`),
                ],
                functions: [own, other].map((directory) => ({
                  filenames: [`${directory}/Unrun.swift`],
                  regions: [[3, 1, 4, 2, 0, 0, 0, 0]],
                })),
              },
            ],
          }),
        },
        globbed: [],
      },
      { stack: stack({ mutate: ['ios/**'] }) },
    );
    expect(ids(violations)).toStrictEqual([
      'swift-test/uncovered-region ios/Sources/Demo/Unrun.swift:3',
      'swift-test/uncovered-file ios/Sources/Demo/Short.swift:undefined',
    ]);
  });

  describe('a package with no test target (#428)', () => {
    const dump = {
      stdout: JSON.stringify({
        name: 'Reexports',
        dependencies: [],
        targets: [{ name: 'Reexports', type: 'regular' }],
      }),
    };
    const source = 'ios/Sources/Reexports/Reexports.swift';

    async function untested(over: StackConfig, files = [source]) {
      const said: string[] = [];
      const { violations, made } = await run(
        // What `swift test` says of such a package.
        {
          test: { code: 1, stderr: 'error: no tests found\n' },
          dump,
          globbed: [source],
        },
        {
          files,
          stack: over,
          progress: (line) => {
            said.push(line);
          },
        },
      );
      return { violations, said, log: made.log };
    }

    it('is not run, and passes when none of its files is in the mutation scope', async () => {
      const { violations, said, log } = await untested(
        stack({ mutateExclude: ['ios/Sources/Reexports/**'] }),
      );
      expect(violations).toStrictEqual([]);
      expect(log).toStrictEqual([DUMP]);
      expect(said).toStrictEqual([
        'guardrails: swift-test: ios has no test target, so no tests were ' +
          'run (#428).',
      ]);
    });

    it('passes when the stack has no mutation scope', async () => {
      const { mutate: _mutate, ...unscoped } = stack();
      const { violations, log } = await untested(unscoped);
      expect(violations).toStrictEqual([]);
      expect(log).toStrictEqual([DUMP]);
    });

    it('is an untested target when it has a file in the mutation scope', async () => {
      const { violations, log } = await untested(stack());
      expect(ids(violations)).toStrictEqual([
        'swift-test/untested-target ios/Package.swift:undefined',
      ]);
      expect(violations[0]?.message).toContain(
        'target Reexports has 1 file in the mutation scope',
      );
      expect(log).toStrictEqual([DUMP]);
    });

    it('is named by its name at the repository root', async () => {
      const { said } = await untested(stack({ root: '.', mutate: [] }), [
        'Sources/Reexports/Reexports.swift',
      ]);
      expect(said).toStrictEqual([
        'guardrails: swift-test: Reexports has no test target, so no tests ' +
          'were run (#428).',
      ]);
    });
  });

  it('asks for no coverage when the stack has no mutation scope', async () => {
    const { mutate: _mutate, ...unscoped } = stack();
    const { violations, made } = await run(
      { test: 'swift-test-partly-covered' },
      { stack: unscoped },
    );
    expect(violations).toStrictEqual([]);
    expect(made.log).not.toContain(SHOW);
  });

  it('reports tests that did not build as a failed analyzer, and asks for no coverage', async () => {
    const { violations, made } = await run({ test: 'swift-test-build-error' });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('swift-test exited with code 1');
    expect(violations[0]?.message).toContain(
      "cannot convert value of type 'String' to expected argument type 'Int'",
    );
    expect(made.log).not.toContain(SHOW);
  });

  it('reports a run that was killed, and asks for no coverage', async () => {
    const { violations, made } = await run({
      test: { code: 0, signal: 'SIGTERM' },
    });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain(
      'swift-test was killed by SIGTERM',
    );
    expect(made.log).not.toContain(SHOW);
  });

  const UNREAD = {
    ruleId: 'guardrails/analyzer-failed',
    file: 'ios/Package.swift',
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };

  it('fails when the coverage export is not where swift says it is', async () => {
    const { violations } = await run({ test: { code: 0 } });
    expect(violations).toStrictEqual([
      {
        ...UNREAD,
        message:
          'the tests of ios passed, but their coverage could not be read ' +
          `(no llvm-cov export at ${EXPORT}), so the coverage floor was NOT ` +
          'checked. Run `swift test --enable-code-coverage` in the package ' +
          'to see why none was written. A floor that was not checked is a ' +
          'failed gate, not a clean one.',
      },
    ]);
  });

  it('fails when the export is not an export', async () => {
    const { violations } = await run({
      test: { code: 0 },
      disk: { [EXPORT]: '{"data":[]}' },
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain(
      `(no llvm-cov export at ${EXPORT})`,
    );
  });

  it.each([
    ['exits non-zero', { code: 1, stdout: `${EXPORT}\n` }],
    ['is killed', { signal: 'SIGKILL' as const, stdout: `${EXPORT}\n` }],
    ['prints nothing', { stdout: ' \n' }],
  ])('fails when --show-codecov-path %s', async (_label, show) => {
    const { violations, made } = await run({
      test: 'swift-test-partly-covered',
      show,
    });
    expect(violations).toStrictEqual([
      {
        ...UNREAD,
        message:
          'the tests of ios passed, but their coverage could not be read ' +
          '(`swift test --show-codecov-path` did not name an export), so ' +
          'the coverage floor was NOT checked. Run `swift test ' +
          '--enable-code-coverage` in the package to see why none was ' +
          'written. A floor that was not checked is a failed gate, not a ' +
          'clean one.',
      },
    ]);
    expect(made.log.filter((line) => line.startsWith('read '))).toStrictEqual([
      `read ${EVENTS}`,
    ]);
  });

  it('reads the export from the last line swift prints', async () => {
    const { violations } = await run({
      test: 'swift-test-partly-covered',
      show: { stdout: `warning: something\n${EXPORT}\n\n` },
    });
    expect(violations).toHaveLength(3);
  });

  it('tests each touched package in turn, and each configured one at ci', async () => {
    const other = await run(
      { test: { code: 0 }, globbed: [] },
      {
        files: [
          'ios/Packages/Other/Sources/Other/A.swift',
          'ios/Sources/B.swift',
        ],
        stack: stack({ mutate: [] }),
      },
    );
    expect(
      other.made.log.filter((line) => line.startsWith('swift test --enable')),
    ).toStrictEqual([
      TEST.replaceAll('/repo/ios', '/repo/ios/Packages/Other'),
      TEST,
    ]);
    const ci = await run(
      { test: { code: 0 }, globbed: ['ios/Packages/Other'] },
      {
        profile: 'ci',
        stack: stack({ mutate: [], packages: ['ios/Packages/*'] }),
      },
    );
    expect(
      ci.made.log.filter((line) => line.startsWith('swift test --enable')),
    ).toHaveLength(2);
  });

  it('tests each configured package that depends on a changed one by path, after it (GR-22)', async () => {
    const { made } = await run(
      {
        test: { code: 0 },
        globbed: ['ios', 'ios/Packages/Other'],
        // Every package depends on the one at `ios`.
        dump: {
          stdout: JSON.stringify({
            name: 'Any',
            targets: [{ name: 'AnyTests', type: 'test' }],
            dependencies: [
              { fileSystem: [{ identity: 'ios', path: '/repo/ios' }] },
            ],
          }),
        },
      },
      {
        files: ['ios/Sources/Demo/B.swift'],
        stack: stack({ mutate: [], packages: ['ios', 'ios/Packages/*'] }),
      },
    );
    expect(
      made.log.filter((line) => line.startsWith('swift test --enable')),
    ).toStrictEqual([
      TEST,
      TEST.replaceAll('/repo/ios', '/repo/ios/Packages/Other'),
    ]);
  });

  it('leaves a swift that could not be started to the orchestrator, and asks for no coverage', async () => {
    const { violations, made } = await run({
      test: { code: 1, spawnFailed: true },
    });
    expect(violations).toStrictEqual([]);
    expect(made.log).not.toContain(SHOW);
  });

  it('tests a package whose manifest or lockfile changed, with no Swift file in the change', async () => {
    const { made } = await run(
      { test: { code: 0 } },
      { files: ['ios/Package.resolved'], stack: stack({ mutate: [] }) },
    );
    expect(made.log).toContain(TEST);
  });

  it('spawns nothing for a change in no package', async () => {
    const { violations, made } = await run(
      { test: { code: 0 } },
      { files: ['ios/App/Main.swift'], stack: stack({ root: 'ios/App' }) },
    );
    expect(violations).toStrictEqual([]);
    expect(made.log).toStrictEqual([]);
  });

  it('goes on to the next package after one fails', async () => {
    const { violations, made } = await run(
      { test: 'swift-test-failing' },
      { files: ['ios/Packages/Other/A.swift', 'ios/Sources/B.swift'] },
    );
    // The recorded XCTest failure is printed by both runs; the recorded
    // event stream is on disk for the second package only.
    expect(violations).toHaveLength(3);
    expect(
      made.log.filter((line) => line.startsWith('swift test --enable')),
    ).toHaveLength(2);
  });

  it.each(['commit', 'ci'] as const)(
    'at %s leaves an iOS-only package out, says so, and tests a host package beside it (#415)',
    async (profile) => {
      const said: string[] = [];
      const { violations, made } = await run(
        {
          test: { code: 0 },
          globbed: ['ios/Packages/Other'],
          iosOnly: ['/repo/ios/Packages/Other'],
        },
        {
          profile,
          files: [
            'ios/Packages/Other/Sources/Other/A.swift',
            'ios/Sources/B.swift',
          ],
          stack: stack({ mutate: [], packages: ['ios/Packages/*'] }),
          progress: (line) => {
            said.push(line);
          },
        },
      );
      expect(violations).toStrictEqual([]);
      expect(
        made.log.filter((line) => line.startsWith('swift test --enable')),
      ).toStrictEqual([TEST]);
      expect(said).toStrictEqual([
        'guardrails: swift-test: ios/Packages/Other supports only iOS, and ' +
          'is not tested (#415).',
      ]);
    },
  );

  it('names an iOS-only package at the repository root by its name', async () => {
    const said: string[] = [];
    const { made } = await run(
      { test: { code: 0 }, iosOnly: ['/repo'] },
      {
        files: ['Sources/Shell/Screen.swift'],
        stack: stack({ root: '.', mutate: [] }),
        progress: (line) => {
          said.push(line);
        },
      },
    );
    expect(said).toStrictEqual([
      'guardrails: swift-test: Shell supports only iOS, and is not tested ' +
        '(#415).',
    ]);
    expect(made.log.some((line) => line.startsWith('swift test'))).toBe(false);
  });

  it('keeps a package whose manifest cannot be read, and says nothing of it', async () => {
    const said: string[] = [];
    const { made } = await run(
      { test: { code: 0 }, dump: { code: 1, stdout: '' } },
      {
        stack: stack({ mutate: [] }),
        progress: (line) => {
          said.push(line);
        },
      },
    );
    expect(made.log).toContain(TEST);
    expect(said).toStrictEqual([]);
  });
});
