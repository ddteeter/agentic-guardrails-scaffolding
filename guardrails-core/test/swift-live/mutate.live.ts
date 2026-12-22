/**
The Swift mutation runner against the real toolchain (`npm run
test:swift-live`; GR-15): `guardrails swift-mutate --request <file>`
through the CLI's own command and `spawnExec`, over two tiny packages on
disk. What the unit tests script, this runs: a sandbox that mirrors a
package and its local dependency, an incremental build per mutant, and a
hanging mutant whose test helper has to be stopped.
*/

import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCommand } from '../../src/cli-core.js';
import {
  nodeMutationSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import { spawnExec } from '../../src/exec.js';
import { XCODE_DEVELOPER_DIR } from '../swift-tools/pins.js';
import {
  BUILT_CLI,
  itHasTheBuiltCli,
  onDisk,
} from '../swift-tools/live-fixture.js';
import { writeFiles } from '../swift-tools/recording.js';
import {
  COUNT_SOURCE,
  FAILING_BASELINE_FIXTURE,
  MUTATION_FIXTURE,
  TIER_SOURCE,
} from '../swift-tools/mutation-fixture.js';

const TIER = 'Packages/Core/Sources/Core/Tier.swift';
const COUNT = 'Packages/Core/Sources/Core/Count.swift';

const REQUEST = {
  packageRoot: 'Packages/Core',
  localDependencies: ['Packages/Base'],
  files: [
    { path: 'Sources/Core/Tier.swift' },
    { path: 'Sources/Core/Count.swift' },
  ],
  testFilter: ['CoreTests'],
  operators: [
    'RelationalBoundary',
    'RelationalNegation',
    'ConditionalExpression',
    'ArithmeticOperator',
  ],
  workers: 2,
  sandboxRoot: '.guardrails/mutation',
  developerDir: XCODE_DEVELOPER_DIR,
  reportPath: '.guardrails/mutation/Core/report.json',
  metricsPath: '.guardrails/mutation/ledger.jsonl',
};

interface ReportMutant {
  mutatorName: string;
  replacement: string;
  status: string;
  statusReason?: string;
  duration?: number;
  location: { start: { line: number } };
}

interface Report {
  files: Record<string, { language: string; mutants: ReportMutant[] }>;
}

/**
Write `files` to a new temporary directory, with `request` beside them.
*/
function materialise(
  files: Readonly<Record<string, string>>,
  request: unknown,
): string {
  // The real path: SwiftPM and `pkill -f` both name it that way.
  const directory = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'guardrails-swift-mutate-')),
  );
  writeFiles(directory, { ...files, 'request.json': JSON.stringify(request) });
  return directory;
}

async function swiftMutate(
  root: string,
): Promise<{ code: number; said: string }> {
  const said: string[] = [];
  const code = await runCommand('swift-mutate', ['--request', 'request.json'], {
    cwd: root,
    exec: spawnExec,
    env: { ...process.env },
    readStdin: () => Promise.resolve(''),
    selfPath: path.join(root, 'node_modules', 'guardrails-core', 'cli.mjs'),
    stdout: (text) => {
      said.push(text);
    },
    stderr: (text) => {
      said.push(text);
    },
  });
  return { code, said: said.join('') };
}

/**
The report's mutants of `file`, as `line mutator replacement: status`.
*/
function verdicts(root: string, file: string): string[] {
  const report = JSON.parse(
    readFileSync(path.join(root, REQUEST.reportPath), 'utf8'),
  ) as Report;
  return (report.files[file]?.mutants ?? []).map(
    (mutant) =>
      `${String(mutant.location.start.line)} ${mutant.mutatorName} ` +
      `${mutant.replacement}: ${mutant.status}`,
  );
}

/**
The processes whose command line names a path under `root`.
*/
async function runningUnder(root: string): Promise<string> {
  const listed = await spawnExec('pgrep', ['-fl', root]);
  return listed.stdout;
}

describe('swift-mutate over a package with a local dependency', () => {
  let root = '';
  let first = { code: -1, said: '' };

  beforeAll(async () => {
    root = materialise(MUTATION_FIXTURE, REQUEST);
    first = await swiftMutate(root);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes a report and exits 0', () => {
    expect(first.said).toContain(
      'swift-mutate: re-tested 1 timed-out mutant(s) alone: 1 timed out ' +
        'again (killed), 0 re-scored.\n',
    );
    expect(first.said).toContain('swift-mutate: Packages/Core: 9 mutant(s)');
    expect(first.code).toBe(0);
  });

  // `Core` treats warnings as errors, and a condition made constant still
  // compiles: the compiler does not warn of the branch it makes unreachable.
  it('finds the boundary the tests miss, kills the rest, and marks the mutant that does not compile', () => {
    expect(verdicts(root, TIER)).toStrictEqual([
      '4 ConditionalExpression false: Killed',
      '4 ConditionalExpression true: Killed',
      '4 RelationalBoundary >: Survived',
      '4 RelationalNegation <: Killed',
      '11 ArithmeticOperator -: CompileError',
    ]);
  });

  it('times out the loop that never ends, and kills the rest', () => {
    expect(verdicts(root, COUNT)).toStrictEqual([
      '3 ConditionalExpression false: Killed',
      '3 ConditionalExpression true: Timeout',
      '3 RelationalBoundary >=: Killed',
      '3 RelationalNegation <=: Killed',
    ]);
  });

  it('says why a mutant did not compile, in the compiler’s words', () => {
    const report = JSON.parse(
      readFileSync(path.join(root, REQUEST.reportPath), 'utf8'),
    ) as Report;
    const reasons = Object.values(report.files).flatMap((file) =>
      file.mutants
        .filter((mutant) => mutant.status === 'CompileError')
        .map((mutant) => `${mutant.replacement}: ${mutant.statusReason ?? ''}`),
    );

    expect(reasons).toStrictEqual([
      "-: error: binary operator '-' cannot be applied to two 'String' operands",
    ]);
  });

  it('leaves nothing running out of the sandboxes after the timeout', async () => {
    expect(await runningUnder(path.join(root, '.guardrails'))).toBe('');
  });

  it('builds only in the sandboxes, and leaves the package as it was', () => {
    expect(existsSync(path.join(root, 'Packages/Core/.build'))).toBe(false);
    expect(readFileSync(path.join(root, TIER), 'utf8')).toBe(TIER_SOURCE);
    expect(readFileSync(path.join(root, COUNT), 'utf8')).toBe(COUNT_SOURCE);
    for (const worker of ['0', '1']) {
      const sandbox = path.join(root, '.guardrails/mutation/Core', worker);
      expect(
        ['Packages/Core/.build', 'Packages/Base/Package.swift'].map((file) =>
          existsSync(path.join(sandbox, file)),
        ),
      ).toStrictEqual([true, true]);
      // Each sandbox ends holding the original, not its last mutant.
      expect(
        [TIER, COUNT].map((file) =>
          readFileSync(path.join(sandbox, file), 'utf8'),
        ),
      ).toStrictEqual([TIER_SOURCE, COUNT_SOURCE]);
    }
  });

  it('adds one row to the ledger', () => {
    const rows = readFileSync(path.join(root, REQUEST.metricsPath), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      packageRoot: 'Packages/Core',
      workers: 2,
      files: 2,
      mutants: 9,
      killed: 6,
      survived: 1,
      timeout: 1,
      compileError: 1,
      ignored: 0,
      // The loop that never ends timed out, was run again alone, and timed
      // out again.
      retested: 1,
      rescored: 0,
    });
  });

  it('gives the same verdicts again from the warm sandboxes, after a change to the package', async () => {
    // A change the sandbox has to pick up: a comment that moves nothing.
    writeFileSync(path.join(root, COUNT), `${COUNT_SOURCE}// synced\n`);
    const before = verdicts(root, COUNT);

    const second = await swiftMutate(root);

    expect(second.code).toBe(0);
    expect(verdicts(root, COUNT)).toStrictEqual(before);
    expect(
      readFileSync(
        path.join(root, '.guardrails/mutation/Core/1', COUNT),
        'utf8',
      ),
    ).toBe(`${COUNT_SOURCE}// synced\n`);
    const rows = readFileSync(path.join(root, REQUEST.metricsPath), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { baselineBuildMs: number });
    // Printed, not asserted: a timing is not a fact to fail a suite on.
    console.log(
      `swift-mutate baseline build: cold ${String(rows[0]?.baselineBuildMs)} ms, ` +
        `warm ${String(rows[1]?.baselineBuildMs)} ms\n${first.said}${second.said}`,
    );
    expect(rows).toHaveLength(2);
  });
});

describe('swift-mutate over a package whose tests fail', () => {
  let root = '';

  beforeAll(() => {
    root = materialise(FAILING_BASELINE_FIXTURE, { ...REQUEST, workers: 1 });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('exits 2 before any mutant, with what the tests said, and writes no report', async () => {
    const { code, said } = await swiftMutate(root);

    expect(code).toBe(2);
    expect(said).toContain(
      'swift-mutate: the tests of the package do not pass before any ' +
        'mutant (swift test --skip-build --filter CoreTests exited 1):',
    );
    expect(said).toContain('countdown(3)');
    expect(existsSync(path.join(root, REQUEST.reportPath))).toBe(false);
  });
});

describe('swift-mutate --all, as its own process (#395)', () => {
  const fixture = onDisk(() =>
    materialise(
      {
        ...MUTATION_FIXTURE,
        '.gitignore': 'node_modules/\n',
        'guardrails.config.json': JSON.stringify({
          stacks: [
            {
              pack: 'swift',
              root: '.',
              developerDir: XCODE_DEVELOPER_DIR,
              mutate: ['Packages/*/Sources/**'],
              mutateExclude: ['Packages/Base/**'],
              mutation: { operators: REQUEST.operators, workers: 2 },
            },
          ],
        }),
      },
      {},
    ),
  );

  itHasTheBuiltCli();

  it('mutates every file git tracks in scope, with no base branch, and leaves its record', async () => {
    const root = fixture();
    const git = (...args: string[]) => spawnExec('git', args, { cwd: root });
    await git('init', '-q');
    await git('add', '-A');
    // Installed in the repository: the CLI refuses to gate one it is outside.
    const installed = path.join(root, 'node_modules/guardrails-core/dist');
    cpSync(path.dirname(BUILT_CLI), installed, { recursive: true });

    const run = await spawnExec(
      process.execPath,
      [path.join(installed, 'cli.mjs'), 'swift-mutate', '--all'],
      { cwd: root, env: { ...process.env, CI: 'true' } },
    );

    expect(run.stderr).toContain(`${TIER}:4 [swift-mutate/survived]`);
    expect(run.stderr).toContain('guardrails: 1 error(s), 0 warning(s).');
    expect(run.code).toBe(1);
    const kept = (file: string): string =>
      readFileSync(path.join(root, '.guardrails/mutation', file), 'utf8');
    const report = JSON.parse(kept('Packages__Core/report.json')) as Report;
    expect(new Set(Object.keys(report.files))).toStrictEqual(
      new Set([COUNT, TIER]),
    );
    expect(JSON.parse(kept('.run/rows.jsonl'))).toMatchObject({
      packageRoot: 'Packages/Core',
      files: 2,
      survived: 1,
      run: { rung: 'ci', scope: 'whole' },
    });
    expect(kept('.run/summary.md')).toContain('| Packages/Core | 2 |');
    // Nothing the run wrote is for git to see.
    const untracked = await git('ls-files', '--others', '--exclude-standard');
    expect(untracked.stdout).toBe('');
  });
});

describe('the swift-mutate analyzer, through the built CLI', () => {
  const builtCli = BUILT_CLI;
  const fixture = onDisk(() => materialise(MUTATION_FIXTURE, {}));

  itHasTheBuiltCli();

  it('writes the request from the real manifest, runs the runner as its own process, and reports the one survivor', async () => {
    const analyzer = swiftAnalyzers({
      mutation: {
        ...nodeMutationSeams,
        // The suite runs from source, which has no CLI beside it.
        runner: () => ({ command: process.execPath, args: [builtCli] }),
      },
    }).find((candidate) => candidate.tool === 'swift-mutate');

    const violations = await analyzer?.run(
      { exec: spawnExec, repoRoot: fixture(), profile: 'push' },
      (name) => name,
      [TIER, COUNT, 'Packages/Core/Tests/CoreTests/CoreTests.swift'],
      {
        pack: 'swift',
        root: '.',
        exclude: [],
        wholeProjectTrigger: 'stack-changes',
        debugTargets: [],
        developerDir: XCODE_DEVELOPER_DIR,
        mutate: ['Packages/*/Sources/**'],
        mutation: { operators: REQUEST.operators, workers: 2 },
      },
    );

    expect(
      violations?.map(({ ruleId, file, line, message }) => ({
        ruleId,
        file,
        line,
        message,
      })),
    ).toStrictEqual([
      {
        ruleId: 'swift-mutate/survived',
        file: TIER,
        line: 4,
        message:
          'RelationalBoundary mutant survived — a test executes this line ' +
          'but does not assert its behavior. It replaced the code with `>`.',
      },
    ]);
    const request = JSON.parse(
      readFileSync(
        path.join(
          fixture(),
          '.guardrails/mutation/Packages__Core/request.json',
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
    // Read from `swift package dump-package`, not from the layout.
    expect(request).toMatchObject({
      packageRoot: 'Packages/Core',
      localDependencies: ['Packages/Base'],
      testFilter: ['CoreTests'],
    });
    expect(
      readFileSync(
        path.join(fixture(), '.guardrails/mutation/.gitignore'),
        'utf8',
      ),
    ).toBe('*\n');
    expect(await runningUnder(path.join(fixture(), '.guardrails'))).toBe('');
  });
});
