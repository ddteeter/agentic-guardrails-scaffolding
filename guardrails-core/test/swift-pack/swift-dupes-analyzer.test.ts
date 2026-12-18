/**
`swift-dupes`: what the runner spawns, which files it names, and what it
makes of jscpd's answer. jscpd is faked here; the real one is run by
`test/drift/swift-dupes-runner.test.ts`.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftAnalyzer,
  type SwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import { JSCPD_VERSION } from '../../src/swift-pack/tool-versions.js';

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    ...keys,
  };
}

interface Call {
  command: string;
  args: string[];
  cwd: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
}

type Answer = Partial<ExecResult>;

const ANOTHER_STACK = stack({ root: 'mac' });

/**
What git lists, as `ls-files -z` prints it: paths from the repository root.
*/
function listed(...files: string[]): Answer {
  return { stdout: files.map((file) => `${file}\0`).join('') };
}

/**
A machine with jscpd at its pin. `git` and `scan` are what `git ls-files`
and the scan answer; `version` is what `jscpd --version` does.
*/
function machine(
  answers: { git?: Answer; scan?: Answer; version?: Answer } = {},
): { exec: Exec; calls: Call[]; ran: () => string[] } {
  const calls: Call[] = [];
  const exec: Exec = (command, args, options) => {
    calls.push({ command, args, cwd: options?.cwd, env: options?.env });
    let answer: Answer | undefined;
    if (command === 'git') {
      answer =
        answers.git ?? listed('ios/Sources/A.swift', 'ios/Sources/B.swift');
    } else if (args[0] === '--version') {
      answer = answers.version ?? { stdout: `jscpd ${JSCPD_VERSION}\n` };
    } else {
      answer = answers.scan;
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer });
  };
  return {
    exec,
    calls,
    ran: () => calls.map(({ command, args }) => [command, ...args].join(' ')),
  };
}

function pair(first: string, second: string): unknown {
  return {
    kind: 'exact',
    firstFile: { name: `/private/repo/${first}`, start: 7, end: 23 },
    secondFile: { name: `/private/repo/${second}`, start: 1, end: 17 },
  };
}

function report(...duplicates: unknown[]): string {
  return JSON.stringify({ duplicates });
}

const PAIR = report(pair('ios/Sources/A.swift', 'ios/Sources/B.swift'));

/**
A repository at `/repo` (really `/private/repo`) in which every file is
on disk but those in `missing`, and whose scan leaves `written` as its
report.
*/
function seams(
  written: string | undefined,
  missing: readonly string[] = [],
): SwiftSeams {
  return {
    env: () => ({ PATH: '/bin' }),
    // No Xcode anywhere: this analyzer must not ask for one.
    exists: (file) => !file.includes('Xcode') && !missing.includes(file),
    realpath: (directory) => `/private${directory}`,
    glob: () => [],
    readFile: (file) => (file === '/scratch/dupes.json' ? written : undefined),
    removeFile: () => {
      throw new Error('swift-dupes removes no file itself');
    },
  };
}

function analyzer(given: SwiftSeams = seams(PAIR)): SwiftAnalyzer {
  const found = swiftAnalyzers({
    seams: given,
    scratch: { withScratch: (use) => use('/scratch') },
  }).find((candidate) => candidate.tool === 'swift-dupes');
  if (found === undefined) {
    throw new Error('no Swift analyzer is named swift-dupes');
  }
  return found;
}

const asIs = (tool: string): string => tool;

const CHANGED = ['ios/Sources/B.swift'];

const SCAN =
  'jscpd --no-tips --format swift --mode weak --min-tokens 70 --min-lines 5 ' +
  '--similarity=0.85 --no-gitignore -a -r json -o /scratch --report-name dupes';

const LIST =
  'git ls-files -z --cached --others --exclude-standard -- ios/*.swift';

function run(
  given: { exec: Exec },
  {
    files = CHANGED,
    stack: stackConfig = stack(),
    seams,
  }: { files?: string[]; stack?: StackConfig; seams?: SwiftSeams } = {},
) {
  return analyzer(seams).run(
    { exec: given.exec, repoRoot: '/repo' },
    asIs,
    files,
    stackConfig,
  );
}

describe('swift-dupes', () => {
  it('is a commit-rung analyzer over changed files, provided by jscpd', () => {
    const { tool, provider, minRung, scope } = analyzer();

    expect({ tool, provider, minRung, scope }).toStrictEqual({
      tool: 'swift-dupes',
      provider: 'jscpd',
      minRung: 'commit',
      scope: 'changed-files',
    });
  });

  it('checks the pin, lists the stack’s Swift files, and scans them by name from the stack root', async () => {
    const box = machine();

    const violations = await run(box);

    const environment = { PATH: '/bin' };
    expect(box.calls).toStrictEqual([
      {
        command: 'jscpd',
        args: ['--version'],
        cwd: undefined,
        env: environment,
      },
      {
        command: 'git',
        args: LIST.split(' ').slice(1),
        cwd: '/repo',
        env: environment,
      },
      {
        command: 'jscpd',
        args: [
          ...SCAN.split(' ').slice(1),
          'Sources/A.swift',
          'Sources/B.swift',
        ],
        cwd: '/repo/ios',
        env: environment,
      },
    ]);
    expect(
      violations.map(({ ruleId, file, line, tool }) => [
        ruleId,
        file,
        line,
        tool,
      ]),
    ).toStrictEqual([
      ['jscpd/code-duplication', 'ios/Sources/A.swift', 7, 'swift-dupes'],
      ['jscpd/code-duplication', 'ios/Sources/B.swift', 1, 'swift-dupes'],
    ]);
  });

  it('needs no Xcode: a stack whose developer directory is missing is scanned all the same', async () => {
    const box = machine();

    const violations = await run(box, {
      stack: stack({ developerDir: '/Applications/Xcode-gone.app/Dev' }),
    });

    expect(violations).toHaveLength(2);
    expect([...new Set(box.calls.map(({ command }) => command))]).toStrictEqual(
      ['jscpd', 'git'],
    );
  });

  it('reports only a group the change touches', async () => {
    const violations = await run(machine(), { files: ['ios/Sources/C.swift'] });

    expect(violations).toStrictEqual([]);
  });

  it('reads no file that is not Swift as changed', async () => {
    const box = machine();

    expect(
      await run(box, {
        files: ['ios/.swiftlint.yml', 'ios/Sources/B.swiftinterface'],
      }),
    ).toStrictEqual([]);
    expect(box.calls).toStrictEqual([]);
  });

  it('asks for the version once a run, however many stacks it scans', async () => {
    const box = machine();
    const table = analyzer();
    const options = { exec: box.exec, repoRoot: '/repo' };

    await table.run(options, asIs, CHANGED, stack());
    await table.run(options, asIs, ['mac/Sources/B.swift'], ANOTHER_STACK);

    expect(
      box.ran().filter((command) => command === 'jscpd --version'),
    ).toHaveLength(1);
    expect(
      box.ran().filter((command) => command.startsWith('git ')),
    ).toStrictEqual([LIST, LIST.replace('ios/', 'mac/')]);
  });

  describe('the pin', () => {
    it('does not scan with another version, and says which to install', async () => {
      const box = machine({ version: { stdout: 'jscpd 5.5.0\n' } });

      expect(await run(box)).toStrictEqual([
        {
          ruleId: 'guardrails/analyzer-failed',
          file: 'package.json',
          message:
            `jscpd 5.5.0 is installed, but this version of guardrails-core ` +
            `runs swift-dupes with jscpd ${JSCPD_VERSION} and no other, so ` +
            `the Swift duplication check did NOT run: which markers and ` +
            `config files switch jscpd off was measured at that version, ` +
            `and the diff auditor holds exactly those. Install it: \`npm ` +
            `install --save-dev --save-exact jscpd@${JSCPD_VERSION}\`.`,
          severity: 'error',
          fixable: false,
          tool: 'guardrails',
        },
      ]);
      expect(box.ran()).toStrictEqual(['jscpd --version']);
    });

    it('reads the version from either stream, and refuses a tool that prints none', async () => {
      const onStderr = machine({
        version: { stderr: `jscpd ${JSCPD_VERSION}` },
      });
      expect(await run(onStderr)).toHaveLength(2);

      const silent = machine({
        version: { stdout: 'jscpd: binary not found' },
      });
      const [violation] = await run(silent);
      expect(violation?.message).toMatch(/^jscpd printed no version, but /);
      expect(silent.ran()).toStrictEqual(['jscpd --version']);
    });

    it('leaves a tool that could not be started to the orchestrator', async () => {
      const box = machine({ version: { code: 1, spawnFailed: true } });

      expect(await run(box)).toStrictEqual([]);
      expect(box.ran()).toStrictEqual(['jscpd --version']);
    });
  });

  describe('the files it names', () => {
    it('leaves out manifests, build directories, what the stack does not own, what it excludes, and what is not on disk', async () => {
      const box = machine({
        git: listed(
          'ios/Package.swift',
          'ios/Packages/Core/Package@swift-6.0.swift',
          'ios/Packages/Core/Sources/MyPackage.swift',
          'ios/Packages/Core/.build/checkouts/Dep/Sources/Dep.swift',
          'ios/.build/Gen.swift',
          'ios/Vendor/Lib.swift',
          'ios/Sources/Generated/Client.swift',
          'ios/Sources/Gone.swift',
          'ios/Sources/A.swift',
          'ios/Sources/B.swift',
          'ios/Sources/B.swift',
          'ios/Sources/My File.swift',
        ),
      });

      await run(box, {
        stack: stack({
          exclude: ['ios/Vendor/**'],
          // A file is left out by any one of them, not only by all.
          dupesExclude: ['ios/**/Generated/**', 'ios/**/Fixtures/**'],
        }),
        seams: seams(PAIR, ['/repo/ios/Sources/Gone.swift']),
      });

      expect(
        box.calls.at(-1)?.args.slice(SCAN.split(' ').length - 1),
      ).toStrictEqual([
        'Packages/Core/Sources/MyPackage.swift',
        'Sources/A.swift',
        'Sources/B.swift',
        'Sources/My File.swift',
      ]);
    });

    it('names a file that only begins like a manifest', async () => {
      const box = machine({
        git: listed(
          'ios/Sources/Package.swift',
          'ios/Sources/Package.swiftlint.swift',
          'ios/Sources/A.swift',
          'ios/Sources/B.swift',
        ),
      });

      await run(box);

      expect(
        box.calls.at(-1)?.args.slice(SCAN.split(' ').length - 1),
      ).toStrictEqual([
        'Sources/Package.swiftlint.swift',
        'Sources/A.swift',
        'Sources/B.swift',
      ]);
    });

    it('names them from the repository root for a stack that is the repository', async () => {
      const box = machine({
        git: listed('Sources/A.swift', 'Sources/B.swift', 'Gen/C.swift'),
      });

      await run(box, {
        files: ['Sources/B.swift'],
        stack: stack({ root: '.', dupesExclude: ['Gen/**'] }),
      });

      expect(box.calls.map(({ cwd }) => cwd)).toStrictEqual([
        undefined,
        '/repo',
        '/repo',
      ]);
      expect(box.calls[1]?.args.at(-1)).toBe('*.swift');
      expect(box.calls.at(-1)?.args.slice(-2)).toStrictEqual([
        'Sources/A.swift',
        'Sources/B.swift',
      ]);
    });

    it('does not scan when no changed file is among them', async () => {
      const box = machine({
        git: listed('ios/Package.swift', 'ios/Sources/A.swift'),
      });

      expect(await run(box, { files: ['ios/Package.swift'] })).toStrictEqual(
        [],
      );
      expect(box.ran()).toStrictEqual(['jscpd --version', LIST]);
    });

    it('fails the run when git cannot list them', async () => {
      const box = machine({
        git: { code: 128, stderr: 'fatal: not a git repository' },
      });

      const violations = await run(box);

      expect(
        violations.map(({ ruleId, message }) => [ruleId, message]),
      ).toStrictEqual([
        [
          'guardrails/analyzer-failed',
          expect.stringContaining('swift-dupes exited with code 128'),
        ],
      ]);
      expect(violations[0]?.message).toContain('not a git repository');
      expect(box.ran()).toStrictEqual(['jscpd --version', LIST]);
    });
  });

  describe('what the scan left', () => {
    it('fails the run when there is no report, whatever the exit code', async () => {
      const clean = await run(machine(), {
        seams: seams(undefined),
      });
      expect(
        clean.map(({ ruleId, message }) => [ruleId, message]),
      ).toStrictEqual([
        [
          'guardrails/analyzer-failed',
          expect.stringContaining('swift-dupes exited with code 0'),
        ],
      ]);

      const failed = await run(
        machine({
          scan: { code: 1, stderr: 'Error: path does not exist: X.swift' },
        }),
        { seams: seams(undefined) },
      );
      expect(failed[0]?.message).toContain('path does not exist: X.swift');
    });

    it('fails the run when the report is not one', async () => {
      const [violation, ...rest] = await run(machine(), {
        seams: seams('{"statistics":{}}'),
      });

      expect(violation?.ruleId).toBe('guardrails/analyzer-failed');
      expect(rest).toStrictEqual([]);
    });

    it('fails the run when the scan was killed, though it left a report', async () => {
      const violations = await run(machine({ scan: { signal: 'SIGKILL' } }));

      expect(
        violations.map(({ ruleId, message }) => [ruleId, message]),
      ).toStrictEqual([
        [
          'guardrails/analyzer-failed',
          expect.stringContaining('swift-dupes was killed by SIGKILL'),
        ],
      ]);
    });

    it('takes the report as the verdict when the scan exits non-zero with one', async () => {
      // A `threshold` or `exitCode` in the repository's own jscpd config
      // does this; the report is as complete as any other.
      const violations = await run(machine({ scan: { code: 3 } }));

      expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
        'jscpd/code-duplication',
        'jscpd/code-duplication',
      ]);
    });

    it('leaves a scan that could not be started to the orchestrator', async () => {
      const violations = await run(
        machine({ scan: { code: 1, spawnFailed: true } }),
        { seams: seams(undefined) },
      );

      expect(violations).toStrictEqual([]);
    });

    it('is clean when the report holds no clone', async () => {
      expect(await run(machine(), { seams: seams(report()) })).toStrictEqual(
        [],
      );
    });
  });
});
