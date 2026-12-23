/**
The `swift-mutate` analyzer's own logic (GR-15): which files it hands the
runner, the request it writes, and what it makes of each way the run can
end. The runner is a launch that answers; the table's wiring of the lock,
the manifest and the diff is in `swift-mutate-wiring.test.ts`.
*/

import process from 'node:process';

import { describe, expect, it } from 'vitest';

import type { ExecResult } from '../../src/exec.js';
import type { LockedRun } from '../../src/mutation-lock.js';
import type { StackConfig } from '../../src/packs/pack.js';
import { generateMutants } from '../../src/swift-mutate/index.js';
import {
  type MutatedFile,
  buildReport,
  unbuiltReason,
} from '../../src/swift-mutate/report.js';
import type { PackageManifest } from '../../src/swift-pack/manifest.js';
import {
  type MutateRun,
  runnerBeside,
  swiftMutateOver,
} from '../../src/swift-pack/swift-mutate-analyzer.js';
import type { Violation } from '../../src/violation.js';

const STACK: StackConfig = {
  pack: 'swift',
  root: 'ios',
  exclude: [],
  wholeProjectTrigger: 'stack-changes',
  debugTargets: [],
  mutate: ['ios/Packages/*/Sources/**'],
  mutateExclude: ['ios/Packages/UI/**'],
  mutation: { workers: 3 },
};

const CORE: PackageManifest = {
  name: 'Core',
  toolsMajor: 6,
  remote: [],
  local: [{ identity: 'base', path: '/repo/ios/Packages/Base' }],
  products: [],
  targets: [
    {
      name: 'Core',
      type: 'regular',
      dependencies: [],
      plugins: [],
      settings: [],
    },
    {
      name: 'CoreTests',
      type: 'test',
      dependencies: ['Core'],
      plugins: [],
      settings: [],
    },
  ],
};

const EMPTY: PackageManifest = {
  ...CORE,
  name: 'Base',
  local: [],
  targets: [],
};

const TIER = 'ios/Packages/Core/Sources/Core/Tier.swift';
const VERDICT = 'ios/Packages/Core/Sources/Core/Verdict.swift';
const BASE = 'ios/Packages/Base/Sources/Base/Base.swift';

function report(statuses: Record<string, string[]>): string {
  return JSON.stringify({
    schemaVersion: '1',
    thresholds: { high: 100, low: 100 },
    files: Object.fromEntries(
      Object.entries(statuses).map(([file, each]) => [
        file,
        {
          language: 'swift',
          source: '',
          mutants: each.map((status, index) => ({
            id: String(index),
            mutatorName: 'RelationalBoundary',
            replacement: '>',
            status,
            location: {
              start: { line: 4 + index, column: 1 },
              end: { line: 4 + index, column: 3 },
            },
          })),
        },
      ]),
    ),
  });
}

/**
A report as the runner writes it.
*/
function runnerReport(files: MutatedFile[]): string {
  return JSON.stringify(buildReport(files));
}

/**
A `RelationalBoundary` mutant on `line` that did not build, and why.
*/
function compileError(
  line: number,
  statusReason: string,
  replacement = '>',
): MutatedFile['results'][number] {
  return {
    mutant: {
      id: String(line),
      mutatorName: 'RelationalBoundary',
      replacement,
      location: {
        start: { line, column: 13 },
        end: { line, column: 15 },
      },
    },
    outcome: { status: 'CompileError', statusReason, duration: 240_000 },
  };
}

const RAN: ExecResult = { code: 0, stdout: '', stderr: '' };

interface Given {
  files?: string[];
  stack?: StackConfig;
  /**
  What the launch answers, in order; the last one repeats.
  */
  runs?: LockedRun[];
  /**
  The report on disk after each launch, by its repo-relative path.
  */
  reports?: Record<string, string>;
  manifests?: Record<string, PackageManifest | Violation[]>;
  ranges?: Map<string, { start: number; end: number }[]>;
  hasRunner?: boolean;
  /**
  The packages the run leaves out, as one that supports only iOS (#415).
  */
  untested?: string[];
}

function world(given: Given = {}) {
  const launched: string[][] = [];
  const disk = new Map<string, string>();
  const log: string[] = [];
  let asked = 0;
  const run: MutateRun = {
    repoRoot: '/repo',
    stack: given.stack ?? STACK,
    rung: 'push',
    runId: 'run-1',
    scope: 'changed',
    files: given.files ?? [TIER],
    roots: ['/repo'],
    developerDir: '/xcode',
    packageOf: (file) => /^ios\/Packages\/\w+/.exec(file)?.[0],
    isTested: (directory) =>
      Promise.resolve(given.untested?.includes(directory) !== true),
    manifestOf: (directory) =>
      Promise.resolve(
        given.manifests?.[directory] ??
          (directory.endsWith('Core') ? CORE : EMPTY),
      ),
    lineRanges: () => {
      asked += 1;
      return Promise.resolve(given.ranges ?? new Map());
    },
    launch: (args) => {
      // The report the runner is about to write must not be there yet.
      const reports = disk
        .keys()
        .filter((file) => file.endsWith('report.json'))
        .toArray();
      log.push(`launch with ${String(reports.length)} report(s) on disk`);
      launched.push(args);
      const written = Object.entries(given.reports ?? {});
      for (const [file, text] of written) {
        disk.set(`/repo/${file}`, text);
      }
      const runs = given.runs ?? [{ kind: 'ran', result: RAN }];
      const answer = runs[launched.length - 1] ?? runs.at(-1);
      if (answer === undefined) {
        throw new Error('the test gave the launch nothing to answer');
      }
      return Promise.resolve(answer);
    },
    readFile: (file) => disk.get(file),
    writeFile: (file, text) => {
      log.push(`write ${file}`);
      disk.set(file, text);
    },
    removeFile: (file) => {
      log.push(`remove ${file}`);
      disk.delete(file);
    },
  };
  if (given.hasRunner === false) {
    run.launch = undefined;
  }
  return { run, launched, disk, log, rangesAsked: () => asked };
}

const CORE_REPORT = '.guardrails/mutation/ios__Packages__Core/report.json';

describe('swiftMutateOver', () => {
  it('writes the package’s request, runs the runner on it, and reports the survivors as its own', async () => {
    const made = world({
      files: [TIER, VERDICT],
      reports: {
        [CORE_REPORT]: report({
          [TIER]: ['Killed', 'Survived', 'Timeout', 'CompileError', 'Ignored'],
          [VERDICT]: ['Survived'],
        }),
      },
      ranges: new Map([[TIER, [{ start: 3, end: 9 }]]]),
    });

    const violations = await swiftMutateOver(made.run);

    expect(violations).toStrictEqual([
      {
        ruleId: 'swift-mutate/survived',
        file: TIER,
        line: 5,
        message:
          'RelationalBoundary mutant survived — a test executes this line ' +
          'but does not assert its behavior. It replaced the code with `>`.',
        severity: 'error',
        fixable: false,
        tool: 'swift-mutate',
      },
      {
        ruleId: 'swift-mutate/survived',
        file: VERDICT,
        line: 4,
        message:
          'RelationalBoundary mutant survived — a test executes this line ' +
          'but does not assert its behavior. It replaced the code with `>`.',
        severity: 'error',
        fixable: false,
        tool: 'swift-mutate',
      },
    ]);
    expect(made.launched).toStrictEqual([
      [
        'swift-mutate',
        '--request',
        '.guardrails/mutation/ios__Packages__Core/request.json',
      ],
    ]);
    expect(
      JSON.parse(
        made.disk.get(
          '/repo/.guardrails/mutation/ios__Packages__Core/request.json',
        ) ?? '',
      ),
    ).toStrictEqual({
      packageRoot: 'ios/Packages/Core',
      localDependencies: ['ios/Packages/Base'],
      files: [
        { path: 'Sources/Core/Tier.swift', ranges: [[3, 9]] },
        { path: 'Sources/Core/Verdict.swift' },
      ],
      testFilter: ['CoreTests'],
      workers: 3,
      sandboxRoot: '.guardrails/mutation',
      developerDir: '/xcode',
      reportPath: CORE_REPORT,
      metricsPath: '.guardrails/mutation/ledger.jsonl',
      run: { id: 'run-1', rung: 'push', scope: 'changed' },
    });
  });

  it('keeps the runner’s directory out of git, and takes away a report an earlier run left', async () => {
    const made = world({ reports: { [CORE_REPORT]: report({}) } });
    made.disk.set(`/repo/${CORE_REPORT}`, 'stale');

    await swiftMutateOver(made.run);

    expect(made.disk.get('/repo/.guardrails/mutation/.gitignore')).toBe('*\n');
    expect(made.log).toStrictEqual([
      'write /repo/.guardrails/mutation/.gitignore',
      'write /repo/.guardrails/mutation/ios__Packages__Core/request.json',
      `remove /repo/${CORE_REPORT}`,
      'launch with 0 report(s) on disk',
    ]);
  });

  it('runs nothing when no changed file is in the stack’s mutation scope', async () => {
    const made = world({
      files: [
        'ios/Packages/Core/Tests/CoreTests/TierTests.swift',
        'ios/Packages/UI/Sources/UI/View.swift',
        'ios/Packages/Core/Package.swift',
      ],
    });

    expect(await swiftMutateOver(made.run)).toStrictEqual([]);
    expect(made.launched).toStrictEqual([]);
    expect(made.rangesAsked()).toBe(0);
    expect(made.log).toStrictEqual([]);
  });

  it('runs each package with a file in scope, one after another, in the order first touched', async () => {
    const made = world({
      files: [BASE, TIER, 'ios/Packages/Base/Sources/Base/More.swift'],
      reports: {
        [CORE_REPORT]: report({ [TIER]: ['Survived'] }),
        '.guardrails/mutation/ios__Packages__Base/report.json': report({
          [BASE]: ['Survived'],
        }),
      },
    });

    const violations = await swiftMutateOver(made.run);

    expect(made.launched.map((args) => args[2])).toStrictEqual([
      '.guardrails/mutation/ios__Packages__Base/request.json',
      '.guardrails/mutation/ios__Packages__Core/request.json',
    ]);
    expect(violations.map(({ file }) => file)).toStrictEqual([BASE, TIER]);
    expect(made.rangesAsked()).toBe(1);
    expect(
      JSON.parse(
        made.disk.get(
          '/repo/.guardrails/mutation/ios__Packages__Base/request.json',
        ) ?? '',
      ),
    ).toMatchObject({
      packageRoot: 'ios/Packages/Base',
      localDependencies: [],
      files: [
        { path: 'Sources/Base/Base.swift' },
        { path: 'Sources/Base/More.swift' },
      ],
      testFilter: [],
    });
  });

  it('mutates no file of a package the run leaves out, and goes on to the next (#415)', async () => {
    const made = world({
      files: [TIER, BASE],
      untested: ['ios/Packages/Core'],
      reports: {
        '.guardrails/mutation/ios__Packages__Base/report.json': report({
          [BASE]: ['Survived'],
        }),
      },
    });

    const violations = await swiftMutateOver(made.run);

    expect(made.launched.map((args) => args[2])).toStrictEqual([
      '.guardrails/mutation/ios__Packages__Base/request.json',
    ]);
    expect(violations.map(({ file }) => file)).toStrictEqual([BASE]);
    expect(
      made.disk.has(
        '/repo/.guardrails/mutation/ios__Packages__Core/request.json',
      ),
    ).toBe(false);
  });

  it('reports only the files it asked about, whatever else a report holds', async () => {
    const made = world({
      reports: {
        [CORE_REPORT]: report({ [TIER]: ['Killed'], [VERDICT]: ['Survived'] }),
      },
    });

    expect(await swiftMutateOver(made.run)).toStrictEqual([]);
  });

  describe('a mutant whose build ran out of time even when built alone', () => {
    const MESSAGE =
      'RelationalBoundary mutant was never tested: swift build ' +
      '--build-tests did not finish in 120000 ms, even when built alone ' +
      '(the stack’s `mutation.buildTimeoutMs`), so no test ran against it. ' +
      'It replaced the code with `>`. A mutant nobody tested is a failed ' +
      'gate, not a clean one. If the machine was busy, run the gate again. ' +
      'If the compiler cannot build this mutant in time, the way past is ' +
      '`// guardrails-mutate:disable-next-line RelationalBoundary -- <why>` ' +
      'on the line above line 7 (or RelationalBoundary added to the one ' +
      'there), which is a suppression for the owner to approve.';

    it('fails the gate on it, at its line, naming the limit and the directive that answers it', async () => {
      const made = world({
        files: [TIER, VERDICT],
        reports: {
          [CORE_REPORT]: runnerReport([
            {
              path: TIER,
              source: '',
              results: [
                compileError(7, unbuiltReason(120_000)),
                compileError(8, 'error: cannot convert X to Y'),
                compileError(
                  9,
                  'swift build --build-tests did not finish in 120000 ms',
                ),
              ],
            },
          ]),
        },
      });

      expect(await swiftMutateOver(made.run)).toStrictEqual([
        {
          ruleId: 'swift-mutate/build-timeout',
          file: TIER,
          line: 7,
          message: MESSAGE,
          severity: 'error',
          fixable: false,
          tool: 'swift-mutate',
        },
      ]);
    });

    it('reports it after the survivors, and only in the files it asked about', async () => {
      const made = world({
        reports: {
          [CORE_REPORT]: runnerReport([
            {
              path: TIER,
              source: '',
              results: [
                compileError(7, unbuiltReason(9000)),
                {
                  ...compileError(4, ''),
                  outcome: { status: 'Survived', duration: 1 },
                },
              ],
            },
            {
              path: BASE,
              source: '',
              results: [compileError(2, unbuiltReason(9000))],
            },
          ]),
        },
      });

      const violations = await swiftMutateOver(made.run);

      expect(
        violations.map(({ ruleId, file, line }) => [ruleId, file, line]),
      ).toStrictEqual([
        ['swift-mutate/survived', TIER, 4],
        ['swift-mutate/build-timeout', TIER, 7],
      ]);
      expect(violations[1]?.message).toContain(
        'did not finish in 9000 ms, even when built alone',
      );
    });

    it('says what the mutant replaced only when the report says', async () => {
      const made = world({
        reports: {
          [CORE_REPORT]: runnerReport([
            {
              path: TIER,
              source: '',
              results: [compileError(7, unbuiltReason(120_000), '')],
            },
          ]),
        },
      });

      const [violation] = await swiftMutateOver(made.run);

      expect(violation?.message).toBe(
        MESSAGE.replace(' It replaced the code with `>`.', ''),
      );
    });

    it('names a directive that, on the line above, keeps the generator from making that mutant', async () => {
      const made = world({
        reports: {
          [CORE_REPORT]: runnerReport([
            {
              path: TIER,
              source: '',
              results: [compileError(2, unbuiltReason(120_000))],
            },
          ]),
        },
      });
      const [violation] = await swiftMutateOver(made.run);
      const directive = /`(\/\/ guardrails-mutate:[^`]+)`/u.exec(
        violation?.message ?? '',
      )?.[1];
      const source = ['let small = 1', directive, 'let big = a >= b', ''];

      const mutants = generateMutants({ source: source.join('\n') });

      expect(directive).toBe(
        '// guardrails-mutate:disable-next-line RelationalBoundary -- <why>',
      );
      expect(
        mutants
          .filter((mutant) => mutant.location.start.line === 3)
          .map((mutant) => [mutant.mutatorName, mutant.status]),
      ).toStrictEqual([
        ['RelationalBoundary', 'Ignored'],
        ['RelationalNegation', undefined],
      ]);
    });
  });

  it('says so, as an error, when a file in scope is in no package', async () => {
    const made = world({
      stack: { ...STACK, mutate: ['ios/**'] },
      files: ['ios/App/Loose.swift'],
    });

    expect(await swiftMutateOver(made.run)).toStrictEqual([
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'ios/App/Loose.swift',
        message:
          'swift-mutate could not mutate ios/App/Loose.swift: it is in the ' +
          'stack’s mutation scope ("mutate") but in no Swift package, and ' +
          'the runner builds and tests a package. Move it into a package, ' +
          'or take it out of the scope with "mutateExclude" (which is the ' +
          'owner’s to approve). A file that was not mutated is a failed ' +
          'gate, not a clean one.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
    expect(made.launched).toStrictEqual([]);
  });

  it('says so when the built CLI the runner is started from is not there', async () => {
    const made = world({ hasRunner: false });

    expect(await swiftMutateOver(made.run)).toStrictEqual([
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'package.json',
        message:
          'swift-mutate could not start: guardrails-core’s built CLI ' +
          '(dist/cli.mjs) is not beside the code that is running, so there ' +
          'is no runner to start. Reinstall guardrails-core, or build it ' +
          '(`npm run build`) in a checkout. NO mutant was tested. A ' +
          'mutation run that did not happen is a failed gate, not a clean ' +
          'one.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
    expect(made.launched).toStrictEqual([]);
  });

  it('answers a manifest that cannot be read with what its read said, and runs nothing', async () => {
    const unread: Violation[] = [
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'package.json',
        message: 'dump-package exited 1',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ];
    const made = world({ manifests: { 'ios/Packages/Core': unread } });

    expect(await swiftMutateOver(made.run)).toStrictEqual(unread);
    expect(made.launched).toStrictEqual([]);
  });

  it('answers a local dependency that cannot be followed the same way', async () => {
    const outside: PackageManifest = {
      ...CORE,
      local: [{ identity: 'shared', path: '/elsewhere/Shared' }],
    };
    const made = world({ manifests: { 'ios/Packages/Core': outside } });

    const violations = await swiftMutateOver(made.run);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain('/elsewhere/Shared is outside');
    expect(made.launched).toStrictEqual([]);
  });

  it('warns for each file when the lock deferred the run', async () => {
    const made = world({
      files: [TIER, VERDICT],
      runs: [{ kind: 'deferred', holding: 'another checkout holds it' }],
    });
    made.run.rung = 'commit';

    const violations = await swiftMutateOver(made.run);

    expect(
      violations.map(({ ruleId, file, severity }) => [ruleId, file, severity]),
    ).toStrictEqual([
      ['guardrails/mutation-deferred', TIER, 'warn'],
      ['guardrails/mutation-deferred', VERDICT, 'warn'],
    ]);
    expect(violations[0]?.message).toContain(
      '(another checkout holds it). This file will be mutation-tested at ' +
        'the push rung.',
    );
  });

  it('reports one lock timeout, on the package’s first file, when the wait ran out', async () => {
    const made = world({
      files: [TIER, VERDICT],
      runs: [
        {
          kind: 'timed-out',
          holding: 'w1 is running stryker',
          lock: {
            path: '/home/gate.lock',
            config: {
              commitWaitSeconds: 60,
              pushWaitSeconds: 900,
              stopGraceSeconds: 30,
              minHoldSeconds: 1200,
            },
          },
        },
      ],
    });

    const violations = await swiftMutateOver(made.run);

    expect(
      violations.map(({ ruleId, file, severity }) => [ruleId, file, severity]),
    ).toStrictEqual([['guardrails/mutation-lock-timeout', TIER, 'error']]);
    expect(violations[0]?.message).toContain(
      'after 900s (w1 is running stryker)',
    );
  });

  it.each([
    ['push', [['guardrails/mutation-hold-capped', TIER, 'error']]],
    [
      'commit',
      [
        ['guardrails/mutation-deferred', TIER, 'warn'],
        ['guardrails/mutation-deferred', VERDICT, 'warn'],
      ],
    ],
  ] as const)(
    'reads no report of a run held past its cap, at %s (#421)',
    async (rung, expected) => {
      const made = world({
        files: [TIER, VERDICT],
        runs: [
          {
            kind: 'hold-capped',
            result: { ...RAN, timedOut: true },
            cap: { ms: 3_600_000, basis: 'no-history', samples: 0 },
            heldMs: 3_600_400,
            timing: { queuedAt: 0, releasedAt: 3_600_400, depthOnArrival: 0 },
          },
        ],
        reports: { [CORE_REPORT]: report({ [TIER]: ['Survived'] }) },
      });
      made.run.rung = rung;

      const violations = await swiftMutateOver(made.run);

      expect(
        violations.map(({ ruleId, file, severity }) => [
          ruleId,
          file,
          severity,
        ]),
      ).toStrictEqual(expected);
      expect(violations[0]?.message).toContain('3600s');
    },
  );

  it('goes on to the next package after one the lock kept from running', async () => {
    const made = world({
      files: [BASE, TIER],
      runs: [
        { kind: 'deferred', holding: 'busy' },
        { kind: 'ran', result: RAN },
      ],
      reports: { [CORE_REPORT]: report({ [TIER]: ['Survived'] }) },
    });

    const violations = await swiftMutateOver(made.run);

    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/mutation-deferred',
      'swift-mutate/survived',
    ]);
  });

  it('reports a failed baseline against the package, with what the runner said on one line', async () => {
    const made = world({
      runs: [
        {
          kind: 'ran',
          result: {
            code: 2,
            stdout: '',
            stderr:
              'swift-mutate: the tests of the package do not pass before ' +
              'any mutant (swift test --skip-build exited 1):\n' +
              '  ✘ Test gold() failed\n\n✘ Test run failed\n',
          },
        },
      ],
    });

    expect(await swiftMutateOver(made.run)).toStrictEqual([
      {
        ruleId: 'swift-mutate/baseline-failed',
        file: 'ios/Packages/Core/Package.swift',
        message:
          'NO mutant of ios/Packages/Core was tested: swift-mutate: the ' +
          'tests of the package do not pass before any mutant (swift test ' +
          '--skip-build exited 1): / ✘ Test gold() failed / ✘ Test run ' +
          'failed. Fix the package’s build and tests first; a mutation run ' +
          'that did not happen is a failed gate, not a clean one.',
        severity: 'error',
        fixable: false,
        tool: 'swift-mutate',
      },
    ]);
  });

  it('shows a baseline failure of exactly 600 characters whole', async () => {
    const made = world({
      runs: [
        {
          kind: 'ran',
          result: { code: 2, stdout: '', stderr: 'x'.repeat(600) },
        },
      ],
    });

    const [violation] = await swiftMutateOver(made.run);

    expect(violation?.message).toBe(
      `NO mutant of ios/Packages/Core was tested: ${'x'.repeat(600)}. Fix ` +
        'the package’s build and tests first; a mutation run that did not ' +
        'happen is a failed gate, not a clean one.',
    );
  });

  it('shows no more than the first 600 characters of a long baseline failure', async () => {
    const made = world({
      runs: [
        {
          kind: 'ran',
          result: { code: 2, stdout: '', stderr: 'x'.repeat(700) },
        },
      ],
    });

    const [violation] = await swiftMutateOver(made.run);

    expect(violation?.message).toBe(
      `NO mutant of ios/Packages/Core was tested: ${'x'.repeat(600)}…. Fix ` +
        'the package’s build and tests first; a mutation run that did not ' +
        'happen is a failed gate, not a clean one.',
    );
  });

  it.each([
    ['exits 3', { code: 3, stdout: '', stderr: 'swift-mutate: cannot read x' }],
    ['exits 1', { code: 1, stdout: '', stderr: 'node: bad option' }],
  ])('is a failed analyzer when the runner %s', async (_name, result) => {
    const made = world({
      runs: [{ kind: 'ran', result }],
      reports: { [CORE_REPORT]: report({ [TIER]: ['Survived'] }) },
    });

    const violations = await swiftMutateOver(made.run);

    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain(
      `swift-mutate exited with code ${String(result.code)}`,
    );
    expect(violations[0]?.message).toContain(result.stderr);
  });

  it('is a failed analyzer when the runner exits 0 and leaves no report', async () => {
    const made = world({ reports: {} });

    const violations = await swiftMutateOver(made.run);

    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('exited with code 0');
  });

  it.each([
    ['with the baseline’s exit code', 2, 'SIGKILL' as const],
    ['with an exit code that reads 0', 0, 'SIGTERM' as const],
  ])(
    'is a killed analyzer when the runner was killed %s, whatever report is on disk',
    async (_name, code, signal) => {
      const made = world({
        runs: [
          { kind: 'ran', result: { code, signal, stdout: '', stderr: '' } },
        ],
        reports: { [CORE_REPORT]: report({ [TIER]: ['Survived'] }) },
      });

      const violations = await swiftMutateOver(made.run);

      expect(violations).toHaveLength(1);
      expect(violations[0]?.ruleId).toMatch(/^guardrails\/analyzer-/);
      expect(violations[0]?.message).toContain(signal);
    },
  );

  it('is a failed analyzer when what the runner left is not a report', async () => {
    const made = world({ reports: { [CORE_REPORT]: '{"files": 3}' } });

    const violations = await swiftMutateOver(made.run);

    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
  });

  it('leaves a runner that could not be started to the orchestrator', async () => {
    const made = world({
      runs: [
        {
          kind: 'ran',
          result: { code: 1, stdout: '', stderr: '', spawnFailed: true },
        },
      ],
    });

    expect(await swiftMutateOver(made.run)).toStrictEqual([]);
  });
});

describe('runnerBeside', () => {
  it('is this Node and the CLI beside the module, when the CLI is there', () => {
    const asked: string[] = [];

    const runner = runnerBeside('file:///pkg/dist/chunk-abc.mjs', (file) => {
      asked.push(file);
      return true;
    });

    expect(runner).toStrictEqual({
      command: process.execPath,
      args: ['/pkg/dist/cli.mjs'],
    });
    expect(asked).toStrictEqual(['/pkg/dist/cli.mjs']);
  });

  it('is nothing when it is not', () => {
    expect(
      runnerBeside('file:///pkg/src/swift-pack/analyzers.ts', () => false),
    ).toBeUndefined();
  });

  it('looks on the real disk unless told how', () => {
    // No `cli.mjs` sits beside this test file.
    expect(runnerBeside(import.meta.url)).toBeUndefined();
  });
});
