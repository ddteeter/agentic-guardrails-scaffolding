import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CloneGroup } from '../../src/clone-evidence.js';
import type { Exec, ExecResult } from '../../src/exec.js';
import { isRecord } from '../../src/is-record.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import {
  computeFingerprint,
  serializeFingerprint,
} from '../../src/verify/cache-fingerprint.js';
import { parseIncrementalCache } from '../../src/verify/incremental-cache.js';
import { hasErrors, type Violation } from '../../src/violation.js';
import {
  ANALYZER_TOOLS,
  runVerify,
  type VerifyOptions,
  silentlySkippedAnalyzers,
  applyMutateNegations,
  applyMutateScope,
  canReportPerTestCoverage,
  strykerMutateNegations,
  strykerMutatePositives,
} from '../../src/verify/index.js';

const eslintJson = JSON.stringify([
  {
    filePath: '/repo/src/foo.ts',
    messages: [
      {
        ruleId: 'no-console',
        severity: 2,
        message: 'Unexpected console statement.',
        line: 4,
        column: 3,
      },
    ],
  },
]);

const tscOut = "src/new.ts(2,1): error TS2304: Cannot find name 'oops'.";

/**
A stryker run that completed and found nothing — the stub every test that is
not about stryker wants for the `readFile` seam.

It has to be a REPORT, not just valid JSON. `runStryker` distinguishes a
completed run from a crash by whether the default report path holds something
that parses as one, so a bare `{}` is now (correctly) "stryker wrote nothing
usable" — `analyzer-failed`, not clean.
*/
const emptyStrykerReport = JSON.stringify({
  schemaVersion: '1.0',
  thresholds: { high: 80, low: 60 },
  files: {},
});

const knipJson = JSON.stringify({
  issues: [
    {
      file: 'src/dead.ts',
      files: [{ name: 'src/dead.ts' }],
      exports: [],
      types: [],
      dependencies: [],
      devDependencies: [],
      optionalPeerDependencies: [],
      unlisted: [],
      unresolved: [],
      binaries: [],
      duplicates: [],
      enumMembers: [],
      namespaceMembers: [],
      catalog: [],
    },
  ],
});

const depcruiseJson = JSON.stringify({
  summary: {
    violations: [
      {
        from: 'guardrails-core/src/scope.ts',
        to: 'node:child_process',
        rule: { name: 'exec-seam', severity: 'error' },
      },
    ],
    error: 1,
    warn: 0,
    info: 0,
  },
  modules: [],
});

/**
A `fallow dupes --format json` report holding one cross-file clone. The
changed set the fake exec reports is `src/foo.ts` + `src/new.ts`, so this
group is in scope for the diff filter with `src/new.ts` as the changed side.
*/
const fallowJson = JSON.stringify({
  kind: 'dupes',
  schema_version: 7,
  clone_groups: [
    {
      line_count: 7,
      instances: [
        { file: 'src/new.ts', start_line: 3 },
        { file: 'src/other.ts', start_line: 18 },
      ],
    },
  ],
  stats: { duplication_percentage: 4.2 },
});

const knipMissing = {
  'knip --reporter json': {
    stdout: '',
    stderr: '',
    code: 1,
    spawnFailed: true as const,
  },
};

interface Call {
  command: string;
  args: string[];
  options: { cwd?: string } | undefined;
}

/**
The git listings the fake exec answers, by the flag that asks for each.
*/
const GIT_LISTINGS: readonly (readonly [string, string])[] = [
  ['--name-only', 'src/foo.ts\nREADME.md'],
  ['--others', 'src/new.ts'],
];

/**
Each analyzer's canned report, matched as the command or one of its args.
*/
const TOOL_REPORTS: readonly (readonly [string, string])[] = [
  ['eslint', eslintJson],
  ['tsc', tscOut],
  ['knip', knipJson],
  ['depcruise', depcruiseJson],
  ['fallow', fallowJson],
];

/**
The canned stdout for a call: a git listing first, then a tool's report.
*/
function cannedStdout(command: string, args: string[]): string {
  const listing = GIT_LISTINGS.find(([flag]) => args.includes(flag));
  const report = TOOL_REPORTS.find(
    ([tool]) => command === tool || args.includes(tool),
  );
  return (listing ?? report)?.[1] ?? '';
}

/**
A fake exec that records calls and dispatches canned output by command.
*/
function fakeExec(overrides: Record<string, ExecResult> = {}): {
  exec: Exec;
  calls: Call[];
} {
  const calls: Call[] = [];
  const exec: Exec = (command, args, options) => {
    calls.push({ command, args, options });
    const override = overrides[[command, ...args].join(' ')];
    return Promise.resolve(
      override ?? { stdout: cannedStdout(command, args), stderr: '', code: 0 },
    );
  };
  return { exec, calls };
}

describe('runVerify', () => {
  it('aggregates eslint and tsc violations for changed TS files', async () => {
    const { exec } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    const ids = violations.map((v) => v.ruleId);
    expect(ids).toContain('no-console');
    expect(ids).toContain('TS2304');
    expect(violations.find((v) => v.tool === 'tsc')?.file).toBe('src/new.ts');
  });

  it('only lints TypeScript files (skips README.md)', async () => {
    const { exec, calls } = fakeExec();
    await runVerify({ repoRoot: '/repo', baseBranch: 'main', exec });
    const eslintCall = calls.find(
      (c) => c.command === 'eslint' || c.args.includes('eslint'),
    );
    expect(eslintCall?.args).toContain('src/foo.ts');
    expect(eslintCall?.args).toContain('src/new.ts');
    expect(eslintCall?.args).not.toContain('README.md');
  });

  it('short-circuits to clean when no TS files changed', async () => {
    const noTs = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'README.md\ndocs/guide.md',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: noTs.exec,
    });
    expect(violations).toEqual([]);
    // Neither linter should have run.
    expect(
      noTs.calls.some((c) => c.command === 'eslint' || c.command === 'tsc'),
    ).toBe(false);
  });

  it('runs knip and includes its violations at the commit profile', async () => {
    const { exec, calls } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    expect(violations.map((v) => v.ruleId)).toContain('knip/files');
    expect(
      calls.some((c) => c.command === 'knip' || c.args.includes('knip')),
    ).toBe(true);
  });

  it('does NOT run knip at the stop profile (default)', async () => {
    const { exec, calls } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec, // no profile → defaults to 'stop'
    });
    expect(violations.map((v) => v.ruleId)).not.toContain('knip/files');
    expect(
      calls.some((c) => c.command === 'knip' || c.args.includes('knip')),
    ).toBe(false);
  });

  it('runs knip at the ci profile', async () => {
    const { exec, calls } = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'ci',
    });
    expect(
      calls.some((c) => c.command === 'knip' || c.args.includes('knip')),
    ).toBe(true);
  });

  it('still runs knip at the commit profile when zero TS files changed (whole-graph, not diff-scoped)', async () => {
    const noTs = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'README.md\ndocs/guide.md',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: noTs.exec,
      profile: 'commit',
    });
    expect(
      noTs.calls.some((c) => c.command === 'knip' || c.args.includes('knip')),
    ).toBe(true);
    expect(violations.map((v) => v.ruleId)).toContain('knip/files');
    // eslint/tsc should still be skipped since there are no changed TS files.
    expect(
      noTs.calls.some((c) => c.command === 'eslint' || c.command === 'tsc'),
    ).toBe(false);
  });

  it('runs dependency-cruiser and includes its violations at the commit profile', async () => {
    const { exec, calls } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    expect(violations.map((v) => v.ruleId)).toContain(
      'dependency-cruiser/exec-seam',
    );
    expect(
      calls.some(
        (c) => c.command === 'depcruise' || c.args.includes('depcruise'),
      ),
    ).toBe(true);
  });

  it('invokes dependency-cruiser layout-generically (no repo-specific target, no pinned config)', async () => {
    // Guards the consumer-repo value prop: guardrails-core ships into other
    // repos, so runDepcruise must not hardcode this monorepo's own layout.
    const { exec, calls } = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    const depcruiseCall = calls.find(
      (c) => c.command === 'depcruise' || c.args.includes('depcruise'),
    );
    expect(depcruiseCall?.args).toEqual(['--output-type', 'json', '.']);
    // No repo-specific path, and DC auto-detects the consumer's own config
    // (mirroring runKnip) rather than pinning a filename via `--config`.
    expect(depcruiseCall?.args).not.toContain('guardrails-core/src');
    expect(depcruiseCall?.args).not.toContain('--config');
  });

  it('does NOT run dependency-cruiser at the stop profile', async () => {
    const { exec, calls } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    expect(violations.map((v) => v.ruleId)).not.toContain(
      'dependency-cruiser/exec-seam',
    );
    expect(
      calls.some(
        (c) => c.command === 'depcruise' || c.args.includes('depcruise'),
      ),
    ).toBe(false);
  });

  it('runs dependency-cruiser at the commit profile even when zero TS files changed', async () => {
    const noTs = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'README.md',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: noTs.exec,
      profile: 'commit',
    });
    expect(
      noTs.calls.some(
        (c) => c.command === 'depcruise' || c.args.includes('depcruise'),
      ),
    ).toBe(true);
  });

  it('does not spawn an analyzer turned off in config', async () => {
    const { exec, calls } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { knip: 'off' },
      declaredProviders: new Set(['knip']),
    });
    expect(calls.some((call) => call.command === 'knip')).toBe(false);
    // A recognised key must never itself be flagged as unknown.
    expect(
      violations.some(
        (violation) => violation.ruleId === 'guardrails/analyzer-unknown',
      ),
    ).toBe(false);
  });

  it('lists exactly the analyzer table’s tool names', () => {
    expect(ANALYZER_TOOLS).toEqual([
      'eslint',
      'tsc',
      'knip',
      'npm-peers',
      'dependency-cruiser',
      'stryker',
      'dupes',
      'complexity',
    ]);
  });

  it('reports a required analyzer that cannot start', async () => {
    const { exec } = fakeExec(knipMissing);
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { knip: 'required' },
      declaredProviders: new Set(),
    });
    expect(
      violations.filter(
        (violation) => violation.ruleId === 'guardrails/analyzer-missing',
      ),
    ).toHaveLength(1);
  });

  it('stays silent about an auto analyzer that is neither installed nor declared', async () => {
    const { exec } = fakeExec(knipMissing);
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      declaredProviders: new Set(),
    });
    expect(
      violations.some(
        (violation) => violation.ruleId === 'guardrails/analyzer-missing',
      ),
    ).toBe(false);
  });

  it('reports an auto analyzer that package.json declares but that cannot start', async () => {
    const { exec } = fakeExec(knipMissing);
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      declaredProviders: new Set(['knip']),
    });
    const missing = violations.filter(
      (violation) => violation.ruleId === 'guardrails/analyzer-missing',
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]?.message).toContain('knip');
  });

  it('warns about an unknown key in the analyzers block', async () => {
    const { exec } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      // Mixes a valid key alongside the typo so the filter's job — picking
      // out only the unrecognised one — is actually exercised.
      analyzers: { knip: 'off', knipp: 'off' },
      declaredProviders: new Set(),
    });
    const unknown = violations.filter(
      (violation) => violation.ruleId === 'guardrails/analyzer-unknown',
    );
    expect(unknown).toHaveLength(1);
    expect(unknown[0]?.severity).toBe('warn');
    expect(unknown[0]?.fixable).toBe(false);
    expect(unknown[0]?.message).toContain('knipp');
    expect(unknown[0]?.message).toContain('has no effect');
    // A typo'd key leaves the REAL analyzer on `auto`, so it runs only if it is
    // installed. Claiming it "is still running" would be wrong in the common
    // case; what is always true is that the entry did nothing.
    expect(unknown[0]?.message).not.toContain('still running');
  });

  it('reads a real package.json from disk when declaredProviders is not injected', async () => {
    // Every test above injects declaredProviders directly; none exercises the
    // production default (`declaredProviders(readManifest(repoRoot))`) against
    // a manifest that actually parses. Without this, a knip devDependency
    // would never be discovered outside a test double.
    const repoRoot = await mkdtemp(path.join(tmpdir(), 'guardrails-manifest-'));
    await writeFile(
      path.join(repoRoot, 'package.json'),
      JSON.stringify({ devDependencies: { knip: '^5.0.0' } }),
      'utf8',
    );
    const { exec } = fakeExec(knipMissing);
    const { violations } = await runVerify({
      repoRoot,
      baseBranch: 'main',
      exec,
      profile: 'commit',
      // deliberately no declaredProviders: exercise the real-fs default
    });
    const missing = violations.filter(
      (violation) => violation.ruleId === 'guardrails/analyzer-missing',
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]?.message).toContain('knip');
  });
});

describe('runVerify scope policy', () => {
  it('skips changed-files analyzers (eslint/tsc) when no .ts changed, runs whole-project (knip) at commit', async () => {
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'README.md\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    const didRun = (tool: string) =>
      calls.some((call) => call.command === tool || call.args.includes(tool));
    expect(didRun('eslint')).toBe(false);
    expect(didRun('tsc')).toBe(false);
    expect(didRun('knip')).toBe(true); // whole-project runs even with no .ts changed
  });
});

function reportWithMutants(mutants: unknown[]): string {
  return JSON.stringify({
    schemaVersion: '1.0',
    files: {
      'guardrails-core/src/foo.ts': {
        language: 'typescript',
        source: '',
        mutants,
      },
    },
  });
}

async function verifyWithReport(report: string): Promise<Violation[]> {
  const { exec } = fakeExec({
    'git diff --name-only --diff-filter=ACMR main': {
      stdout: 'guardrails-core/src/foo.ts\n',
      stderr: '',
      code: 0,
    },
    'git ls-files --others --exclude-standard': {
      stdout: '',
      stderr: '',
      code: 0,
    },
  });
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    profile: 'commit',
    resolveBin: (tool) => tool,
    readFile: () => Promise.resolve(report),
  });
  return violations;
}

describe('runStryker', () => {
  const strykerReport = JSON.stringify({
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60 },
    files: {
      'guardrails-core/src/foo.ts': {
        language: 'typescript',
        source: '',
        mutants: [
          {
            id: '1',
            mutatorName: 'ConditionalExpression',
            status: 'Survived',
            location: {
              start: { line: 7, column: 1 },
              end: { line: 7, column: 4 },
            },
          },
        ],
      },
    },
  });

  it('mutates changed production files, is consumer-generic, and maps survivors', async () => {
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout:
          'guardrails-core/src/foo.ts\nguardrails-core/test/foo.test.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      resolveBin: (tool) => tool,
      readFile: () => Promise.resolve(strykerReport),
    });

    const strykerCall = calls.find((call) => call.command === 'stryker');
    expect(strykerCall).toBeDefined();
    const args = strykerCall?.args ?? [];
    // diff-scoped to the production file, test file excluded
    expect(args).toContain('--mutate');
    expect(args).toContain('guardrails-core/src/foo.ts');
    expect(args.join(' ')).not.toContain('foo.test.ts');
    // incremental + machine-readable json
    expect(args).toContain('--incremental');
    expect(args).toContain('--reporters');
    // consumer-generic: no config flag, no absolute/repo-specific path
    expect(args).not.toContain('--configFile');
    expect(args.every((argument) => !argument.startsWith('/'))).toBe(true);
    // survivor mapped
    expect(violations).toContainEqual(
      expect.objectContaining({
        ruleId: 'stryker/survived',
        file: 'guardrails-core/src/foo.ts',
        line: 7,
      }),
    );
  });

  it('does not mutate an executable entry point, which no test can import', async () => {
    // A `#!` file is run as a program, never imported, so every mutant in it is
    // no-coverage by construction -- work no fixer can honestly do. eslint and
    // tsc still check it, which is where its real defects surface. Same
    // treatment, and same reasoning, as `isConfigFile`.
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'guardrails-core/src/cli.ts\nguardrails-core/src/foo.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      resolveBin: (tool) => tool,
      readFile: (filePath: string) =>
        Promise.resolve(
          filePath.endsWith('cli.ts')
            ? '#!/usr/bin/env node\nconsole.log(1);\n'
            : reportWithMutants([]),
        ),
    });
    const args = calls.find((call) => call.command === 'stryker')?.args ?? [];
    const mutate = args[args.indexOf('--mutate') + 1] ?? '';
    expect(mutate).toContain('guardrails-core/src/foo.ts');
    expect(mutate).not.toContain('cli.ts');
  });

  it('reports one analyzer-failed, not survivors, when no test ran', async () => {
    const violations = await verifyWithReport(
      reportWithMutants([
        {
          id: '1',
          mutatorName: 'EqualityOperator',
          status: 'Survived',
          location: { start: { line: 1 }, end: { line: 1 } },
          coveredBy: ['0'],
          testsCompleted: 0,
        },
        {
          id: '2',
          mutatorName: 'ConditionalExpression',
          status: 'Survived',
          location: { start: { line: 2 }, end: { line: 2 } },
          coveredBy: ['0'],
          testsCompleted: 0,
        },
      ]),
    );
    expect(
      violations.filter((violation) => violation.ruleId.startsWith('stryker/')),
    ).toEqual([]);
    const failed = violations.filter(
      (violation) => violation.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.message).toContain('2 mutant(s)');
    // The one known cause has a fixed release; naming it is the remedy.
    expect(failed[0]?.message).toContain(
      '@stryker-mutator/vitest-runner before 10.1.1',
    );
    expect(failed[0]?.severity).toBe('error');
    // Not fixer-routable: no edit to the code under test can make a run that
    // never happened into evidence.
    expect(failed[0]?.fixable).toBe(false);
  });

  it('still reports genuine survivors, which did run their tests', async () => {
    const violations = await verifyWithReport(
      reportWithMutants([
        {
          id: '1',
          mutatorName: 'EqualityOperator',
          status: 'Survived',
          location: { start: { line: 1 }, end: { line: 1 } },
          coveredBy: ['0'],
          testsCompleted: 1,
        },
      ]),
    );
    expect(
      violations.filter((violation) => violation.ruleId === 'stryker/survived'),
    ).toHaveLength(1);
    expect(
      violations.filter(
        (violation) => violation.ruleId === 'guardrails/analyzer-failed',
      ),
    ).toEqual([]);
  });

  it('returns no stryker violations when only test files changed', async () => {
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'guardrails-core/test/foo.test.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    expect(calls.some((call) => call.command === 'stryker')).toBe(false);
  });

  it('does not mutate config-as-TypeScript files alongside real sources', async () => {
    // `vitest.config.ts` and its siblings are TypeScript and are not named
    // `*.test.ts`, so the production filter used to hand them to stryker as
    // mutable source. Every mutant they yield is `NoCoverage` by construction —
    // no test covers a config literal — so the fixer is handed work it cannot
    // honestly do, and the only exits left are a sanction or a stryker
    // exclusion the adopter has to know to write.
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout:
          'guardrails-core/src/foo.ts\nvitest.config.ts\neslint.config.ts\npackages/web/playwright.config.mts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      resolveBin: (tool) => tool,
      readFile: () => Promise.resolve(strykerReport),
    });

    const args = calls.find((call) => call.command === 'stryker')?.args ?? [];
    expect(args).toContain('guardrails-core/src/foo.ts');
    expect(args.join(' ')).not.toContain('vitest.config.ts');
    expect(args.join(' ')).not.toContain('eslint.config.ts');
    expect(args.join(' ')).not.toContain('playwright.config.mts');
  });

  it('does not run stryker at all when only config-as-TypeScript files changed', async () => {
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'vitest.config.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    expect(calls.some((call) => call.command === 'stryker')).toBe(false);
  });
});

/**
The project's own mutation exclusions, honoured by the commit gate.

`--mutate` REPLACES `stryker.conf.json`'s `mutate` array rather than
intersecting with it — stryker's documented behaviour, and the right one for
a scope override. The consequence, reported from a real adoption (#56), is
that a file the project has deliberately excluded from mutation testing
still gets mutated the moment it appears in a diff, producing
`stryker/no-coverage` violations no test can fix and no grant can name. A
TanStack Start route that cannot be imported by any test at all is the
concrete case; any framework with virtual server entries guarantees one.

The fix carries the project's `!` negations through onto the CLI, which
stryker honours when they are mixed with explicit paths. No new
configuration surface: the exclusion the project already declared, in the
one place it declares it, is the exclusion the gate applies.
*/
/**
Runs the commit rung with one stryker config on disk, and hands back what
stryker was actually invoked with.

`config: undefined` is "no config file at all" — the readFile seam rejects,
exactly as `fs.readFile` does for ENOENT.
*/
async function strykerMutateArgument(
  config: string | undefined,
  changed: string,
  configFileName = 'stryker.conf.json',
): Promise<string> {
  const { exec, calls } = fakeExec({
    'git diff --name-only --diff-filter=ACMR main': {
      stdout: changed,
      stderr: '',
      code: 0,
    },
    'git ls-files --others --exclude-standard': {
      stdout: '',
      stderr: '',
      code: 0,
    },
  });
  await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    profile: 'commit',
    resolveBin: (tool) => tool,
    readFile: (filePath: string) => {
      const name = path.basename(filePath);
      if (!name.endsWith('stryker.conf.json')) {
        return Promise.resolve(emptyStrykerReport);
      }
      return config !== undefined && name === configFileName
        ? Promise.resolve(config)
        : Promise.reject(new Error('ENOENT'));
    },
  });
  const args = calls.find((call) => call.command === 'stryker')?.args ?? [];
  return args[args.indexOf('--mutate') + 1] ?? '';
}

describe('stryker honours the project’s own mutate negations', () => {
  it('passes the config’s negations through alongside the changed files', async () => {
    // The positive glob covers `.tsx` deliberately. This test is about the
    // negation reaching the CLI, and since #69 a file outside the declared
    // scope never gets that far — with a `.ts`-only glob the route would be
    // dropped as out-of-scope and the negation would have nothing to prove.
    const mutate = await strykerMutateArgument(
      JSON.stringify({
        mutate: ['src/**/*.{ts,tsx}', '!src/routes/new.tsx'],
      }),
      'src/routes/new.tsx\nsrc/lib/keep.ts\n',
    );
    expect(mutate.split(',')).toEqual([
      'src/routes/new.tsx',
      'src/lib/keep.ts',
      '!src/routes/new.tsx',
    ]);
  });

  it('splits a comma-joined mutate entry, which is the shape stryker allows', async () => {
    const mutate = await strykerMutateArgument(
      JSON.stringify({
        mutate: ['src/**/*.ts,!src/functions.ts,!src/index.ts'],
      }),
      'src/functions.ts\n',
    );
    expect(mutate.split(',')).toEqual([
      'src/functions.ts',
      '!src/functions.ts',
      '!src/index.ts',
    ]);
  });

  it('reads .stryker.conf.json too, which stryker also resolves', async () => {
    // The negated path is deliberately DIFFERENT from the changed file
    // (`src/functions.ts`), so the mutate argument's only possible source of
    // a `!` entry is the config actually being read — an assertion against
    // the SAME name would still pass if the negation were silently dropped,
    // since the changed file's own bare entry survives either way. This also
    // pins the exact resulting `--mutate` argument (not merely a substring),
    // which is the only way to fail when the SECOND candidate's config is
    // never reached: an empty `catch` after the first candidate's read
    // rejects returns `undefined` immediately (never trying `.stryker.conf.
    // json` at all), so `strykerConfig` degrades to `''`, negations become
    // `[]`, and the argument would be `src/functions.ts` alone.
    const mutate = await strykerMutateArgument(
      JSON.stringify({ mutate: ['src/**/*.ts', '!src/other.ts'] }),
      'src/functions.ts\n',
      '.stryker.conf.json',
    );
    expect(mutate.split(',')).toEqual(['src/functions.ts', '!src/other.ts']);
  });

  it('mutates a changed file the config does not negate', async () => {
    const mutate = await strykerMutateArgument(
      JSON.stringify({ mutate: ['src/**/*.ts', '!src/routes/new.tsx'] }),
      'src/lib/keep.ts\n',
    );
    expect(mutate.split(',')).toEqual([
      'src/lib/keep.ts',
      '!src/routes/new.tsx',
    ]);
  });

  it('degrades to today’s behaviour when there is no stryker config', async () => {
    const mutate = await strykerMutateArgument(undefined, 'src/lib/keep.ts\n');
    expect(mutate).toBe('src/lib/keep.ts');
  });

  it('degrades to today’s behaviour when the config does not parse', async () => {
    const mutate = await strykerMutateArgument(
      '{ not json',
      'src/lib/keep.ts\n',
    );
    expect(mutate).toBe('src/lib/keep.ts');
  });
});

/**
The negation reader, exercised directly.

Called as a function rather than only through `runVerify`, so each rejection
clause is separately observable — the same reason `report-shape.ts` exists.
*/
/**
The negation filter that decides which changed files an incremental cache is
allowed to hold.

Both failure directions cost something, so it aims to match exactly what
stryker matches. Under-matching would let a cache holding a file the project
negated survive, and stryker folds such a cache's verdicts into the report —
raising violations on a file no test can fix and no grant can name (#56).
Over-matching drops cached files the run could have reused, and a pattern
read as excluding EVERYTHING deletes the cache before every run (#168).
Every case below pins one of those two directions.
*/
/**
Whether the run ABOUT TO START will be able to tell a stale verdict from a
live one.

`hasPerTestCoverage` reads the cache and answers "could this file be
reused soundly". That is the wrong side of the question on its own:
`mutantCanBeReused` reads `testCoverage.hasCoverage`, and `testCoverage` is
built from THIS run's dry run, not from the cache. A repo that switches from
the vitest runner to `command` therefore keeps a coverage-rich cache and then
reuses every stored verdict unconditionally, survivors included — one bad
gate run, landing exactly when someone is changing test infrastructure.

The runner is the whole discriminator, measured rather than read off
stryker's source: with the vitest runner the survivor is re-run whatever
`coverageAnalysis` says, and only `command` blanket-reuses. The live proof of
both ends is in `test/drift/stryker-incremental.test.ts`.
*/
/**
The cadence rung an analyzer runs at, and the consumer's ability to move it.

Reported from an adoption (#61): stryker's cost is dominated by a fixed
per-invocation overhead — a full dry run of the suite before a single mutant
is tested — so a repo that commits often pays it on every checkpoint. On the
reporting repo a one-file change still cost ~5 minutes, which is a floor the
#59 cache work cannot get under, because that makes a REPEAT run cheap rather
than making runs rarer.

`push` did not exist as a rung before this: `runCommitGate` hardcoded
`profile: 'commit'`, and `gate --mode=push` and `--mode=ci` differed from
`--mode=commit` only in diff scope. So the ask was not expressible even
internally.

Which rung is right is a per-repo judgement — at commit you learn sooner on a
smaller diff; at push you learn later but pay once — so this is a config
choice rather than a moved default. Nothing changes for a repo that does not
set it.
*/
/**
Did `runVerify` at this profile spawn stryker?
*/
async function didRunStrykerAt(
  profile: Rung,
  analyzerRungs?: Record<string, Rung>,
): Promise<boolean> {
  const { exec, calls } = fakeExec({
    'git diff --name-only --diff-filter=ACMR main': {
      stdout: 'guardrails-core/src/foo.ts\n',
      stderr: '',
      code: 0,
    },
    'git ls-files --others --exclude-standard': {
      stdout: '',
      stderr: '',
      code: 0,
    },
  });
  await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    profile,
    resolveBin: (tool) => tool,
    readFile: () => Promise.resolve(JSON.stringify({ files: {} })),
    removeFile: () => Promise.resolve(),
    ...(analyzerRungs && { analyzerRungs }),
  });
  return calls.some((call) => call.command === 'stryker');
}

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });

const survivorOn = (line: number): object => ({
  id: String(line),
  mutatorName: 'ConditionalExpression',
  status: 'Survived',
  location: { start: { line, column: 1 }, end: { line, column: 4 } },
});

/**
A branch that changed one line of a 300-line file, and added a file. The
report it reads back holds a survivor on the changed line and one far from
it, which is what stryker folds back from its cache on a ranged run.
*/
async function runLineRanged(
  extra: Partial<VerifyOptions> = {},
  config = '',
  big = 'const line = 1;\n'.repeat(300),
): Promise<{ calls: Call[]; violations: Violation[] }> {
  const repoRoot = extra.repoRoot ?? '/repo';
  const calls: Call[] = [];
  const exec: Exec = (command, args, options) => {
    calls.push({ command, args, options });
    if (args.includes('--name-only')) {
      return Promise.resolve(ok('src/big.ts\nsrc/new.ts\n'));
    }
    if (args.includes('--unified=0')) {
      return Promise.resolve(
        ok(
          [
            'diff --git a/src/big.ts b/src/big.ts',
            '--- a/src/big.ts',
            '+++ b/src/big.ts',
            '@@ -150 +150 @@',
            '-old',
            '+new',
          ].join('\n'),
        ),
      );
    }
    return Promise.resolve(ok(''));
  };
  const report = JSON.stringify({
    files: {
      'src/big.ts': {
        mutants: [survivorOn(2), survivorOn(150), survivorOn(158)],
      },
    },
  });
  const sources: Record<string, string> = {
    'src/big.ts': big,
    'src/new.ts': 'export const fresh = 1;\n',
    'stryker.conf.json': config,
    [path.join('reports', 'mutation', 'mutation.json')]: report,
  };
  const { violations } = await runVerify({
    repoRoot,
    baseBranch: 'main',
    exec,
    profile: 'commit',
    resolveBin: (tool) => tool,
    readFile: (filePath) => {
      const text = sources[path.relative(repoRoot, filePath)];
      return text === undefined || text === ''
        ? Promise.reject(new Error('ENOENT'))
        : Promise.resolve(text);
    },
    removeFile: () => Promise.resolve(),
    ...extra,
  });
  return { calls, violations };
}

function mutateArgumentOf(calls: readonly Call[]): string {
  const args = calls.find((call) => call.command === 'stryker')?.args ?? [];
  return args[args.indexOf('--mutate') + 1] ?? '';
}

describe('stryker mutates the changed lines, not the changed files (#155)', () => {
  it('hands stryker the padded hunk, and a new file whole', async () => {
    const { calls } = await runLineRanged();
    expect(mutateArgumentOf(calls)).toBe('src/big.ts:145-155,src/new.ts');
  });

  it('reports the survivor on the changed line, not the one stryker folded back', async () => {
    const { violations } = await runLineRanged();
    expect(
      violations
        .filter((violation) => violation.ruleId === 'stryker/survived')
        .map((violation) => violation.line),
    ).toEqual([150]);
  });

  it('honours the configured padding and threshold', async () => {
    const { calls } = await runLineRanged({
      mutationScope: {
        lines: true,
        padding: 0,
        wholeFileAbove: 0.4,
        enclosing: false,
      },
    });
    expect(mutateArgumentOf(calls)).toBe('src/big.ts:150-150,src/new.ts');
  });

  it('mutates whole files, without reading the diff, when lines are off', async () => {
    const { calls, violations } = await runLineRanged({
      mutationScope: {
        lines: false,
        padding: 5,
        wholeFileAbove: 0.4,
        enclosing: true,
      },
    });
    expect(mutateArgumentOf(calls)).toBe('src/big.ts,src/new.ts');
    expect(calls.some((call) => call.args.includes('--unified=0'))).toBe(false);
    expect(
      violations.filter((violation) => violation.ruleId === 'stryker/survived'),
    ).toHaveLength(3);
  });

  it('widens the hunk to its function, and counts a cached survivor inside it (#196)', async () => {
    // This repo has typescript installed; `/repo` does not. Every read still
    // goes through the fake `readFile`.
    const lines = 'const line = 1;\n'.repeat(300).split('\n');
    lines.splice(
      139,
      21,
      'export function big(value: number): number {',
      ...Array.from({ length: 19 }, () => '  value += 1;'),
      '}',
    );
    const { calls, violations } = await runLineRanged(
      { repoRoot: path.resolve(import.meta.dirname, '..', '..', '..') },
      '',
      lines.join('\n'),
    );
    expect(mutateArgumentOf(calls)).toBe('src/big.ts:140-160,src/new.ts');
    expect(
      violations
        .filter((violation) => violation.ruleId === 'stryker/survived')
        .map((violation) => violation.line),
    ).toEqual([150, 158]);
  });

  it('still appends the project’s own negations after the ranges', async () => {
    const { calls } = await runLineRanged(
      {},
      JSON.stringify({ mutate: ['src/**/*.ts', '!src/gen/**'] }),
    );
    expect(mutateArgumentOf(calls)).toBe(
      'src/big.ts:145-155,src/new.ts,!src/gen/**',
    );
  });
});

describe('per-analyzer rung override', () => {
  it('leaves stryker at the commit rung when nothing overrides it', async () => {
    // The default is unchanged: a repo that never heard of #61 gets exactly
    // today's cadence.
    expect(await didRunStrykerAt('commit')).toBe(true);
  });

  it('moves stryker off the commit rung when the config says push', async () => {
    expect(await didRunStrykerAt('commit', { stryker: 'push' })).toBe(false);
  });

  it('runs the moved analyzer at the rung it was moved to', async () => {
    expect(await didRunStrykerAt('push', { stryker: 'push' })).toBe(true);
  });

  it('still runs a push-rung analyzer at ci, which is above it', async () => {
    // Rungs are a floor, not an equality test — `verify` (ci) must never check
    // LESS than the local gates do.
    expect(await didRunStrykerAt('ci', { stryker: 'push' })).toBe(true);
  });

  it('does not run a push-rung analyzer at the stop gate', async () => {
    expect(await didRunStrykerAt('stop', { stryker: 'push' })).toBe(false);
  });

  it('can lower an analyzer as well as raise it', async () => {
    // The override REPLACES the table's floor rather than only raising it. A
    // repo whose suite is fast enough may want mutation feedback per turn, and
    // refusing that would be this table imposing its own economics.
    expect(await didRunStrykerAt('stop', { stryker: 'stop' })).toBe(true);
  });

  it('ignores an override naming an analyzer that does not exist', async () => {
    expect(await didRunStrykerAt('commit', { nosuchtool: 'push' })).toBe(true);
  });

  it('leaves other analyzers on their own rungs', async () => {
    // Moving stryker must not move knip, which shares the commit rung.
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'guardrails-core/src/foo.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      resolveBin: (tool) => tool,
      readFile: () => Promise.resolve(JSON.stringify({ files: {} })),
      removeFile: () => Promise.resolve(),
      analyzerRungs: { stryker: 'push' },
    });
    expect(calls.some((call) => call.command === 'stryker')).toBe(false);
    expect(calls.some((call) => call.command === 'knip')).toBe(true);
  });
});

describe('canReportPerTestCoverage', () => {
  it('accepts a real runner', () => {
    expect(
      canReportPerTestCoverage(JSON.stringify({ testRunner: 'vitest' })),
    ).toBe(true);
  });

  it('accepts a real runner whatever coverageAnalysis says', () => {
    // Measured: the vitest runner writes `coveredBy` under `off` and `all`
    // alike, and the strengthened test still overturns the cached survivor.
    // Refusing these would cost reuse for a hazard that does not occur.
    for (const coverageAnalysis of ['perTest', 'all', 'off']) {
      expect(
        canReportPerTestCoverage(
          JSON.stringify({ testRunner: 'vitest', coverageAnalysis }),
        ),
        coverageAnalysis,
      ).toBe(true);
    }
  });

  it('rejects the command runner, the one measured to blanket-reuse', () => {
    // 14 of 14 mutants reused, survivor intact through a test that kills it.
    // The runner `STRYKER_SEED` ships.
    expect(
      canReportPerTestCoverage(JSON.stringify({ testRunner: 'command' })),
    ).toBe(false);
  });

  it('rejects a config that names no runner, since stryker defaults to command', () => {
    expect(
      canReportPerTestCoverage(JSON.stringify({ reporters: ['json'] })),
    ).toBe(false);
  });

  it('rejects a wrongly-typed runner', () => {
    expect(canReportPerTestCoverage(JSON.stringify({ testRunner: 5 }))).toBe(
      false,
    );
    expect(canReportPerTestCoverage(JSON.stringify({ testRunner: null }))).toBe(
      false,
    );
  });

  it('rejects a config it cannot parse, including the absent one', () => {
    // A repo whose config is `stryker.conf.mjs` reads as absent here, and takes
    // a cold run rather than a reuse this cannot justify.
    expect(canReportPerTestCoverage('')).toBe(false);
    expect(canReportPerTestCoverage('not json')).toBe(false);
    expect(canReportPerTestCoverage('"a string"')).toBe(false);
  });
});

/**
Every case resolves against the same root, as `applyMutateScope` does.
*/
function excluding(files: string[], negations: string[]): string[] {
  return applyMutateNegations(files, negations, '/repo');
}

describe('applyMutateNegations', () => {
  it('keeps every file when the config negates nothing', () => {
    expect(excluding(['src/a.ts', 'src/b.ts'], [])).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
  });

  it('drops a file a literal negation names', () => {
    expect(excluding(['src/a.ts', 'src/b.ts'], ['!src/a.ts'])).toEqual([
      'src/b.ts',
    ]);
  });

  it('matches `*` within one path segment only', () => {
    expect(excluding(['src/a.ts', 'src/nested/b.ts'], ['!src/*.ts'])).toEqual([
      'src/nested/b.ts',
    ]);
  });

  it('matches `**` across segments, including none at all', () => {
    // minimatch's `src/**/*.ts` covers `src/a.ts` as well as `src/deep/a.ts`.
    // Reading `**` as "at least one segment" would leave `src/a.ts` in the
    // allowed set and let a cache holding it through.
    expect(
      excluding(['src/a.ts', 'src/deep/a.ts', 'other/a.ts'], ['!src/**/*.ts']),
    ).toEqual(['other/a.ts']);
  });

  it('matches a trailing `**` against everything beneath it', () => {
    expect(excluding(['src/lib/a.ts', 'src/app.ts'], ['!src/lib/**'])).toEqual([
      'src/app.ts',
    ]);
  });

  it('reads braces, `?`, character classes and extglobs as stryker does (#168)', () => {
    // These used to be "syntax it cannot read", answered by excluding EVERY
    // file — which emptied the cache-allowed set, deleted the incremental
    // cache on every run, and left the gate silently cold. Each now excludes
    // exactly what it names.
    const files = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    expect(excluding(files, ['!src/{a,b}.ts'])).toEqual(['src/c.ts']);
    expect(excluding(files, ['!src/[ab].ts'])).toEqual(['src/c.ts']);
    expect(excluding(files, ['!src/!(c).ts'])).toEqual(['src/c.ts']);
    expect(excluding(['src/a.ts', 'src/ab.ts'], ['!src/?.ts'])).toEqual([
      'src/ab.ts',
    ]);
  });

  it('reads a brace with no comma as the literal file name it is (#168)', () => {
    // dialed.run's trigger: a TanStack route file whose NAME holds braces.
    // minimatch does not expand a one-item brace, so this negates one file.
    expect(
      excluding(
        ['src/routes/@{$handle}.tsx', 'src/routes/index.tsx', 'src/app.ts'],
        ['!src/routes/@{$handle}.tsx'],
      ),
    ).toEqual(['src/routes/index.tsx', 'src/app.ts']);
  });

  it('keeps every file when a negation is a glob nothing can parse', () => {
    // `!src/{a` is what stryker's comma splitter leaves of `!src/{a,b}.ts`
    // (see `strykerMutateNegations`). It matches nothing there and nothing
    // here: a negation that does not apply, never one that applies to all.
    expect(excluding(['src/a.ts', 'src/b.ts'], ['!src/{a'])).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
  });

  it('keeps every file when a negation strips to an empty body (a bare "!")', () => {
    // Stryker resolves the empty pattern to the working directory itself,
    // which is no file's path. It used to be read as excluding everything.
    expect(excluding(['src/a.ts', 'src/b.ts'], ['!'])).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
  });

  it('drops the whole file a negation with a mutation range names, and only it', () => {
    // Stryker strips the range from a NEGATED pattern and sets every file it
    // matches to `mutate: false` (`ProjectReader.resolveMutateFiles`), so
    // `!src/a.ts:1-10` excludes all of `src/a.ts`. Reading the range as part
    // of the path would match nothing and let a cached `src/a.ts` through.
    expect(excluding(['src/a.ts', 'src/b.ts'], ['!src/a.ts:1-10'])).toEqual([
      'src/b.ts',
    ]);
    expect(excluding(['src/a.ts', 'src/b.ts'], ['!src/a.ts:1:2-10:4'])).toEqual(
      ['src/b.ts'],
    );
  });

  it('does not let `*` match a dotfile, as stryker does not', () => {
    // `dot: false` for mutate patterns on both sides.
    expect(excluding(['src/.hidden.ts', 'src/a.ts'], ['!src/*.ts'])).toEqual([
      'src/.hidden.ts',
    ]);
  });

  it('applies every negation, not just the first', () => {
    expect(
      excluding(
        ['src/a.ts', 'src/b.ts', 'src/c.ts'],
        ['!src/a.ts', '!src/c.ts'],
      ),
    ).toEqual(['src/b.ts']);
  });

  it('treats a dot in a pattern as a literal, not as any character', () => {
    // `src/a.ts` must not be excluded by a negation for `src/axts`.
    expect(excluding(['src/a.ts'], ['!src/axts'])).toEqual(['src/a.ts']);
  });

  it('resolves both sides against the repo root it is given', () => {
    // A pattern that climbs out of the root and back in names the same file
    // only when the two are resolved against the SAME root.
    expect(
      applyMutateNegations(['src/a.ts'], ['!../repo/src/a.ts'], '/repo'),
    ).toEqual([]);
    expect(
      applyMutateNegations(['src/a.ts'], ['!../repo/src/a.ts'], '/elsewhere'),
    ).toEqual(['src/a.ts']);
  });
});

describe('strykerMutateNegations', () => {
  it('keeps only the negated entries, trimmed', () => {
    expect(
      strykerMutateNegations(
        JSON.stringify({
          mutate: ['src/**/*.ts', ' !src/a.ts ', 'src/b.ts,!src/c.ts'],
        }),
      ),
    ).toEqual(['!src/a.ts', '!src/c.ts']);
  });

  it('ignores a non-array mutate', () => {
    expect(
      strykerMutateNegations(JSON.stringify({ mutate: '!src/a.ts' })),
    ).toEqual([]);
  });

  it('ignores non-string entries in mutate', () => {
    expect(
      strykerMutateNegations(
        JSON.stringify({ mutate: [42, null, '!src/a.ts'] }),
      ),
    ).toEqual(['!src/a.ts']);
  });

  it('answers empty for a config with no mutate key', () => {
    expect(
      strykerMutateNegations(JSON.stringify({ testRunner: 'vitest' })),
    ).toEqual([]);
  });

  it('never lets a brace-expansion fragment escape as a positive pattern', () => {
    // Stryker's own CLI splits `--mutate` with `createSplitter(',')`, so a
    // comma inside a brace expansion is fragmented by stryker whether or not
    // it is split here — no encoding on this side survives. What must not
    // happen is the trailing fragment reaching the CLI without its `!`, where
    // it would read as a POSITIVE pattern and widen the mutation set on the
    // strength of a glob nobody wrote. The negated half (matching nothing) is
    // kept; the bare half is dropped.
    expect(
      strykerMutateNegations(
        JSON.stringify({ mutate: ['src/**', '!src/**/{foo,bar}.ts'] }),
      ),
    ).toEqual(['!src/**/{foo']);
  });

  it('answers empty for a payload that is not a JSON object', () => {
    expect(strykerMutateNegations('["!src/a.ts"]')).toEqual([]);
    expect(strykerMutateNegations('null')).toEqual([]);
    expect(strykerMutateNegations('{ not json')).toEqual([]);
  });
});

/**
The intersection, through `runVerify` (#69).

`strykerMutateArgument` above already runs the commit rung with one config
on disk; these reuse it, and a second helper collects the violations for the
out-of-scope signal that replaces the block.
*/
async function strykerScopeViolations(
  config: string | undefined,
  changed: string,
): Promise<Violation[]> {
  const { exec } = fakeExec({
    'git diff --name-only --diff-filter=ACMR main': {
      stdout: changed,
      stderr: '',
      code: 0,
    },
    'git ls-files --others --exclude-standard': {
      stdout: '',
      stderr: '',
      code: 0,
    },
  });
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    profile: 'commit',
    resolveBin: (tool) => tool,
    readFile: (filePath: string) => {
      const name = path.basename(filePath);
      if (!name.endsWith('stryker.conf.json')) {
        return Promise.resolve(emptyStrykerReport);
      }
      return config === undefined
        ? Promise.reject(new Error('ENOENT'))
        : Promise.resolve(config);
    },
  });
  return violations.filter((violation) => violation.tool === 'guardrails');
}

describe('stryker honours the project’s declared mutation scope', () => {
  it('does not mutate a changed file no positive glob covers', async () => {
    // The #69 case: `e2e/support/demo.ts` runs inside a browser through
    // Playwright's addInitScript, stryker runs vitest, and no `mutate` glob
    // ever claimed it. Before this it was mutated anyway — 27 no-coverage
    // violations no test could fix — purely because a diff touched it.
    const mutate = await strykerMutateArgument(
      JSON.stringify({ mutate: ['src/**/*.ts'] }),
      'src/lib/keep.ts\ne2e/support/demo.ts\n',
    );
    expect(mutate.split(',')).toEqual(['src/lib/keep.ts']);
  });

  it('runs stryker at all only when something is left in scope', async () => {
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'e2e/support/demo.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      resolveBin: (tool) => tool,
      readFile: (filePath: string) =>
        Promise.resolve(
          path.basename(filePath).endsWith('stryker.conf.json')
            ? JSON.stringify({ mutate: ['src/**/*.ts'] })
            : emptyStrykerReport,
        ),
    });
    expect(calls.some((call) => call.command === 'stryker')).toBe(false);
  });

  it('keeps a changed file the declared scope does cover', async () => {
    const mutate = await strykerMutateArgument(
      JSON.stringify({ mutate: ['src/**/*.{ts,tsx}'] }),
      'src/lib/keep.ts\nsrc/ui/widget.tsx\n',
    );
    expect(mutate.split(',')).toEqual(['src/lib/keep.ts', 'src/ui/widget.tsx']);
  });

  it('degrades to today’s behaviour when the project declares no scope', async () => {
    // No `mutate` key at all: stryker falls back to its own built-in default
    // patterns, which this deliberately does not model. Narrowing on a scope
    // nobody declared would drop files from the gate on a guess.
    const mutate = await strykerMutateArgument(
      JSON.stringify({ testRunner: 'vitest' }),
      'e2e/support/demo.ts\n',
    );
    expect(mutate).toBe('e2e/support/demo.ts');
  });

  it('reports an out-of-scope changed file as a non-blocking finding', async () => {
    // The property the old behaviour had, kept: a brand-new file that has
    // joined no scope is still worth saying out loud. As a warning, because
    // "this is not mutation-tested" is true and actionable, where "every
    // mutant in it survived" was neither.
    const violations = await strykerScopeViolations(
      JSON.stringify({ mutate: ['src/**/*.ts'] }),
      'src/lib/keep.ts\ne2e/support/demo.ts\n',
    );
    expect(violations).toContainEqual(
      expect.objectContaining({
        ruleId: 'guardrails/stryker-out-of-scope',
        file: 'e2e/support/demo.ts',
        severity: 'warn',
        fixable: false,
      }),
    );
    // And nothing about the file that IS in scope.
    expect(
      violations.some((violation) => violation.file === 'src/lib/keep.ts'),
    ).toBe(false);
  });

  it('says nothing about a file the project explicitly negated', async () => {
    // A negation is a decision someone made and a reviewer can read. Warning
    // about it every time the file is touched would be noise about a question
    // already answered — the signal is for files nobody has classified.
    const violations = await strykerScopeViolations(
      JSON.stringify({ mutate: ['src/**/*.ts', '!src/routes/new.ts'] }),
      'src/routes/new.ts\n',
    );
    expect(
      violations.some(
        (violation) => violation.ruleId === 'guardrails/stryker-out-of-scope',
      ),
    ).toBe(false);
  });

  it('warns without blocking', async () => {
    const violations = await strykerScopeViolations(
      JSON.stringify({ mutate: ['src/**/*.ts'] }),
      'e2e/support/demo.ts\n',
    );
    const scope = violations.filter(
      (violation) => violation.ruleId === 'guardrails/stryker-out-of-scope',
    );
    expect(scope).not.toEqual([]);
    expect(hasErrors(scope)).toBe(false);
  });
});

/**
The positive-glob reader, exercised directly.

The other half of the same `mutate` array (#69). `strykerMutateNegations`
reads what the project excluded; this reads what it declared mutation
testing is FOR. Without it the analyzer's effective scope is "every changed
TypeScript file that is not explicitly negated" — the whole repo minus
exclusions, which is not what a reader of `stryker.conf.json` assumes.
*/
/**
The intersection with the project's declared mutation scope (#69).

The mirror of `applyMutateNegations`, and its fail-safe direction is the
opposite one. A negation read too broadly costs a cold mutation run; a
POSITIVE glob read too narrowly drops a file the project declared in scope
from the gate entirely, which is the under-reporting this pack exists to
prevent. So every degradation here widens rather than narrows: no declared
scope means every changed file stays in.

Matching is `path.matchesGlob` over paths resolved against `repoRoot`, which
is how stryker's own `FileMatcher` resolves them. `test/drift/
stryker-scope.test.ts` is what notices the two drifting apart.
*/
describe('applyMutateScope', () => {
  it('keeps every file when the project declares no scope', () => {
    // The degradation that matters most: a repo with no stryker config, an
    // unreadable one, or no `mutate` key must get exactly today's behaviour.
    expect(applyMutateScope(['src/a.ts', 'other/b.ts'], [], '/repo')).toEqual([
      'src/a.ts',
      'other/b.ts',
    ]);
  });

  it('drops a changed file no positive glob covers', () => {
    expect(
      applyMutateScope(
        ['src/a.ts', 'e2e/support/demo.ts'],
        ['src/**/*.ts'],
        '/repo',
      ),
    ).toEqual(['src/a.ts']);
  });

  it('spans nested directories through **', () => {
    expect(
      applyMutateScope(
        ['src/a.ts', 'src/nested/deep/b.ts'],
        ['src/**/*.ts'],
        '/repo',
      ),
    ).toEqual(['src/a.ts', 'src/nested/deep/b.ts']);
  });

  it('reads a brace expansion', () => {
    expect(
      applyMutateScope(
        ['src/a.ts', 'src/b.tsx', 'src/c.js'],
        ['src/**/*.{ts,tsx}'],
        '/repo',
      ),
    ).toEqual(['src/a.ts', 'src/b.tsx']);
  });

  it('reads an extglob', () => {
    expect(
      applyMutateScope(
        ['lib/keep.ts', 'lib/vendor.ts'],
        ['lib/!(vendor).ts'],
        '/repo',
      ),
    ).toEqual(['lib/keep.ts']);
  });

  it('keeps a file any one glob covers, not only the first', () => {
    expect(
      applyMutateScope(
        ['src/a.ts', 'lib/b.ts'],
        ['src/**/*.ts', 'lib/**/*.ts'],
        '/repo',
      ),
    ).toEqual(['src/a.ts', 'lib/b.ts']);
  });

  it('matches a bare path entry', () => {
    expect(
      applyMutateScope(
        ['tools/one.ts', 'tools/two.ts'],
        ['tools/one.ts'],
        '/repo',
      ),
    ).toEqual(['tools/one.ts']);
  });

  it('resolves both sides against repoRoot rather than the process cwd', () => {
    // `path.matchesGlob` compares strings, so a relative file against an
    // absolute-looking pattern silently matches nothing. Resolving both is
    // what stryker's FileMatcher does, and dropping either resolve would drop
    // every file from the mutation gate.
    expect(
      applyMutateScope(['src/a.ts'], ['src/**/*.ts'], '/somewhere/else'),
    ).toEqual(['src/a.ts']);
  });

  it('excludes a hidden directory, as stryker does for mutate patterns', () => {
    // Stryker passes `allowHiddenFiles: false` for mutate patterns, so
    // minimatch runs with `dot: false`; `path.matchesGlob` defaults the same
    // way. Pinned because a divergence here is silent.
    expect(
      applyMutateScope(['src/.generated/a.ts'], ['src/**/*.ts'], '/repo'),
    ).toEqual([]);
  });
});

describe('strykerMutatePositives', () => {
  it('keeps only the entries that are not negations, trimmed', () => {
    expect(
      strykerMutatePositives(
        JSON.stringify({
          mutate: ['src/**/*.ts', ' !src/a.ts ', ' lib/**/*.ts '],
        }),
      ),
    ).toEqual(['src/**/*.ts', 'lib/**/*.ts']);
  });

  it('splits a comma-joined entry, which is the shape stryker allows', () => {
    expect(
      strykerMutatePositives(
        JSON.stringify({ mutate: ['src/**/*.ts,lib/**/*.ts,!src/a.ts'] }),
      ),
    ).toEqual(['src/**/*.ts', 'lib/**/*.ts']);
  });

  it('keeps a brace expansion whole rather than splitting inside it', () => {
    // The one place this reader must NOT behave like `strykerMutateNegations`.
    // A negation is handed to stryker's CLI, which splits on every comma with
    // no brace awareness, so splitting to match is the honest thing there. A
    // positive glob never reaches the CLI — it is resolved in this process —
    // so fragmenting `{ts,tsx}` would invent two patterns that match nothing
    // and silently narrow every repo whose config uses a brace expansion.
    expect(
      strykerMutatePositives(
        JSON.stringify({ mutate: ['src/**/*.{ts,tsx},lib/**/*.ts'] }),
      ),
    ).toEqual(['src/**/*.{ts,tsx}', 'lib/**/*.ts']);
  });

  it('keeps splitting after an unbalanced closing brace', () => {
    // A stray `}` must hold the depth at zero rather than drive it negative:
    // a negative depth never returns to zero, so every comma AFTER the stray
    // brace would stop splitting and one unreadable pattern would swallow the
    // rest of the entry.
    expect(
      strykerMutatePositives(
        JSON.stringify({ mutate: ['src/a}.ts,lib/b.ts'] }),
      ),
    ).toEqual(['src/a}.ts', 'lib/b.ts']);
  });

  it('tracks nested brace depth rather than a single level', () => {
    // A comma inside ANY level of brace nesting belongs to the pattern. Both
    // the increment and the floored decrement are load-bearing here: count the
    // wrong way and the inner `}` reads as closing the outer group, so the
    // comma after it splits a pattern in half.
    expect(
      strykerMutatePositives(
        JSON.stringify({ mutate: ['src/**/*.{ts,{tsx,mts},cts},lib/b.ts'] }),
      ),
    ).toEqual(['src/**/*.{ts,{tsx,mts},cts}', 'lib/b.ts']);
  });

  it('strips a range whose line and column numbers are multi-digit', () => {
    // `\d` where stryker writes `\d+` still matches `:1-2`, so a
    // single-digit fixture cannot tell the two apart. Every number here is
    // two digits, in every position the grammar allows one.
    expect(
      strykerMutatePositives(
        JSON.stringify({
          mutate: ['src/a.ts:12-34', 'src/b.ts:5:12-6:4', 'src/c.ts:5:4-6:45'],
        }),
      ),
    ).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('strips a range only at the end of the entry', () => {
    // Unanchored, the range grammar matches anywhere, and a path with a
    // colon-and-range shape in the MIDDLE would be truncated to its first
    // segment — turning a real path into one that matches nothing.
    expect(
      strykerMutatePositives(JSON.stringify({ mutate: ['src/a:1-2/b.ts'] })),
    ).toEqual(['src/a:1-2/b.ts']);
  });

  it('strips a mutation range, which scopes lines rather than files', () => {
    // `src/a.ts:1-11` says "mutate lines 1 to 11 of this file" — the FILE is
    // in scope. Reading the range as part of the path would match nothing and
    // drop the file from its own declared scope.
    expect(
      strykerMutatePositives(
        JSON.stringify({ mutate: ['src/a.ts:1-11', 'src/b.ts:5:4-6:4'] }),
      ),
    ).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('ignores a non-array mutate', () => {
    expect(
      strykerMutatePositives(JSON.stringify({ mutate: 'src/**/*.ts' })),
    ).toEqual([]);
  });

  it('ignores non-string entries in mutate', () => {
    expect(
      strykerMutatePositives(
        JSON.stringify({ mutate: [42, null, 'src/**/*.ts'] }),
      ),
    ).toEqual(['src/**/*.ts']);
  });

  it('drops an entry that is empty once trimmed', () => {
    // A trailing comma (`"src/**/*.ts,"`) is the shape that produces one. An
    // empty pattern reaching the matcher would be a positive glob nobody
    // wrote, and `path.matchesGlob` answers false for every file against it —
    // so it would silently contribute nothing while LOOKING like a declared
    // scope.
    expect(
      strykerMutatePositives(JSON.stringify({ mutate: ['src/**/*.ts,', ' '] })),
    ).toEqual(['src/**/*.ts']);
  });

  it('answers empty for a config with no mutate key', () => {
    expect(
      strykerMutatePositives(JSON.stringify({ testRunner: 'vitest' })),
    ).toEqual([]);
  });

  it('answers empty for a payload that is not a JSON object', () => {
    expect(strykerMutatePositives('["src/a.ts"]')).toEqual([]);
    expect(strykerMutatePositives('null')).toEqual([]);
    expect(strykerMutatePositives('{ not json')).toEqual([]);
  });
});

describe('runVerify analyzer invocation contract', () => {
  it('runs every analyzer from repoRoot', async () => {
    // Kills the `{ cwd: repoRoot }` -> `{}` mutants. A dropped cwd would make
    // each tool resolve against the process cwd instead of the consumer repo —
    // the same class of consumer-genericity break the piece-2 review caught.
    const { exec, calls } = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.options?.cwd === '/repo')).toBe(true);
  });

  it('passes the documented argv to knip and tsc', async () => {
    // Kills the `[...]` -> `[]` argv mutants: an empty argv silently changes
    // knip's reporter (breaking the JSON adapter) and drops tsc's project flag.
    const { exec, calls } = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const argvFor = (tool: string): string[] =>
      calls.find((call) => call.command === tool)?.args ?? [];
    expect(argvFor('knip')).toEqual(['--reporter', 'json']);
    expect(argvFor('tsc')).toEqual([
      '--noEmit',
      '--pretty',
      'false',
      '-p',
      'tsconfig.json',
    ]);
  });

  it('honours an explicit tsconfig and defaults when it is absent', async () => {
    // Kills the `options.tsconfig ?? 'tsconfig.json'` -> `&&` mutant.
    const custom = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: custom.exec,
      tsconfig: 'packages/core/tsconfig.json',
    });
    expect(custom.calls.find((call) => call.command === 'tsc')?.args).toContain(
      'packages/core/tsconfig.json',
    );
  });

  it('reports changed TypeScript outside a non-referencing project, except transitive imports (#312)', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: JSON.stringify({ files: ['./index.ts', './src/foo.ts'] }),
        stderr: '',
        code: 0,
      },
      'tsc --listFilesOnly -p tsconfig.json': {
        stdout: '/repo/index.ts\n/repo/src/foo.ts\n',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    expect(violations.filter((entry) => entry.tool === 'tsc')).toEqual([
      expect.objectContaining({
        ruleId: 'guardrails/tsc-unchecked',
        file: 'src/new.ts',
        fixable: false,
        severity: 'error',
        message: expect.stringContaining('tsconfig.json'),
      }),
    ]);
    expect(
      calls.find((call) => call.args.includes('--listFilesOnly'))?.options?.cwd,
    ).toBe('/repo');
  });

  it('uses the resolved file list without another tsc when it covers the whole change', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: JSON.stringify({ files: ['./src/foo.ts', './src/new.ts'] }),
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    expect(violations.filter((entry) => entry.tool === 'tsc')).toEqual([]);
    expect(calls.some((call) => call.args.includes('--listFilesOnly'))).toBe(
      false,
    );
  });

  it.each([{ code: 1 }, { code: 0, signal: 'SIGTERM' as const }])(
    'fails closed when tsc cannot list files omitted from the config %j',
    async (result) => {
      const { exec } = fakeExec({
        'tsc --noEmit --pretty false -p tsconfig.json': {
          stdout: '',
          stderr: '',
          code: 0,
        },
        'tsc --showConfig -p tsconfig.json': {
          stdout: '{"files":[]}',
          stderr: '',
          code: 0,
        },
        'tsc --listFilesOnly -p tsconfig.json': {
          stdout: '',
          stderr: 'failed',
          ...result,
        },
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
      });
      expect(violations).toContainEqual(
        expect.objectContaining({
          ruleId: 'guardrails/analyzer-failed',
          message: expect.stringContaining('listFilesOnly'),
        }),
      );
    },
  );

  it('checks referenced projects for a solution-style tsconfig', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.app.json' }],
        }),
        stderr: '',
        code: 0,
      },
      'tsc --build --noEmit --pretty false tsconfig.json': {
        stdout: tscOut,
        stderr: '',
        code: 1,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    expect(calls.some((call) => call.args.includes('--build'))).toBe(true);
    expect(
      calls
        .filter(
          (call) =>
            call.args.includes('--showConfig') || call.args.includes('--build'),
        )
        .every((call) => call.options?.cwd === '/repo'),
    ).toBe(true);
    expect(violations.map((violation) => violation.ruleId)).toContain('TS2304');
    expect(
      violations.some(
        (violation) => violation.ruleId === 'guardrails/analyzer-failed',
      ),
    ).toBe(false);
  });

  it('fails closed when an apparently-clean tsc emits unreadable showConfig output', async () => {
    const { exec } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: 'not-json',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    expect(violations.map((violation) => violation.ruleId)).toContain(
      'guardrails/analyzer-failed',
    );
  });

  it.each([
    'null',
    '[]',
    '42',
    '"string"',
    '{"files":["a.ts",7]}',
    '{"files":false}',
  ])(
    'fails closed when showConfig returns the valid JSON value %s',
    async (stdout) => {
      const { exec, calls } = fakeExec({
        'tsc --noEmit --pretty false -p tsconfig.json': {
          stdout: '',
          stderr: '',
          code: 0,
        },
        'tsc --showConfig -p tsconfig.json': { stdout, stderr: '', code: 0 },
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
      });
      expect(violations.map((violation) => violation.ruleId)).toContain(
        'guardrails/analyzer-failed',
      );
      expect(calls.some((call) => call.args.includes('--build'))).toBe(false);
    },
  );

  it('does not enter build mode when the resolved config has no references', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: '{"compilerOptions":{}}',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    expect(calls.some((call) => call.args.includes('--build'))).toBe(false);
    expect(violations.filter((violation) => violation.tool === 'tsc')).toEqual(
      [],
    );
  });

  it('fails closed when showConfig exits nonzero and never builds', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: '',
        stderr: 'bad config',
        code: 2,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      analyzers: {
        tsc: 'required',
        eslint: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
      },
    });
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'guardrails/analyzer-failed',
        message: expect.stringContaining('code 2'),
      }),
    ]);
    expect(violations[0]?.message).toContain('bad config');
    expect(calls.some((call) => call.args.includes('--build'))).toBe(false);
  });

  it('fails closed, naming the kill, when showConfig is KILLED', async () => {
    // A killed showConfig reports exit 0 with no stdout, so without the signal
    // check it reaches the shape guard and is reported as "TypeScript produced
    // an unreadable resolved configuration" — a true sentence about the wrong
    // thing, and one that sends a reader into their tsconfig.
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
        signal: 'SIGTERM',
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      analyzers: {
        tsc: 'required',
        eslint: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
      },
    });
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'guardrails/analyzer-failed',
        message: expect.stringContaining('SIGTERM'),
      }),
    ]);
    expect(violations[0]?.message).not.toContain('unreadable resolved');
    expect(calls.some((call) => call.args.includes('--build'))).toBe(false);
  });

  it('does not build after showConfig cannot be spawned', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: '',
        stderr: 'spawn ENOENT',
        code: 0,
        spawnFailed: true,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      analyzers: {
        tsc: 'required',
        eslint: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
      },
    });
    expect(new Set(violations.map((violation) => violation.ruleId))).toEqual(
      new Set(['guardrails/analyzer-failed', 'guardrails/analyzer-missing']),
    );
    expect(
      violations.find(
        (violation) => violation.ruleId === 'guardrails/analyzer-failed',
      )?.message,
    ).toContain('spawn ENOENT');
    expect(calls.some((call) => call.args.includes('--build'))).toBe(false);
  });

  it('does not inspect showConfig after the normal typecheck already failed', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: tscOut,
        stderr: '',
        code: 1,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    expect(violations.map((violation) => violation.ruleId)).toContain('TS2304');
    expect(calls.some((call) => call.args.includes('--showConfig'))).toBe(
      false,
    );
  });

  it('stops after the normal tsc executable cannot be spawned', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: 'spawn ENOENT',
        code: 0,
        spawnFailed: true,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      analyzers: {
        tsc: 'required',
        eslint: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
      },
    });
    expect(violations).toEqual([
      expect.objectContaining({ ruleId: 'guardrails/analyzer-missing' }),
    ]);
    expect(calls.some((call) => call.args.includes('--showConfig'))).toBe(
      false,
    );
  });

  it('treats an empty references array as an ordinary non-solution config', async () => {
    const { exec, calls } = fakeExec({
      'tsc --noEmit --pretty false -p tsconfig.json': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      'tsc --showConfig -p tsconfig.json': {
        stdout: '{"references":[]}',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      analyzers: {
        tsc: 'required',
        eslint: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
      },
    });
    expect(violations).toEqual([]);
    expect(calls.some((call) => call.args.includes('--build'))).toBe(false);
  });

  it('returns no violations when stryker has nothing to mutate', async () => {
    // Kills the `return []` -> non-empty mutant on runStryker's early exit.
    const { exec } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'guardrails-core/test/foo.test.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    expect(violations.filter((v) => v.tool === 'stryker')).toEqual([]);
    // ...and every emitted violation is a real Violation, not a bare value: a
    // `tool`-filtered assertion alone silently drops non-objects.
    expect(violations.every((v) => Object.hasOwn(v, 'ruleId'))).toBe(true);
  });

  it('yields no stryker violations when the report cannot be read', async () => {
    // Kills the catch-block and `return []` mutants on the missing-report path:
    // a stryker crash must not fabricate or drop violations.
    const { exec } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'guardrails-core/src/foo.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT')),
    });
    expect(violations.filter((v) => v.tool === 'stryker')).toEqual([]);
    expect(violations.every((v) => Object.hasOwn(v, 'ruleId'))).toBe(true);
  });
});

describe('runVerify default readFile/removeFile seams', () => {
  const STRYKER_REPORT_PATH = path.join('reports', 'mutation', 'mutation.json');

  it('reads stryker’s report from disk, at its default location, when no readFile is injected', async () => {
    // Kills the default-arrow mutant on the `options.readFile ?? ...` fallback:
    // with `() => undefined` the real filesystem path is never exercised, and
    // every test above injects a reader, so nothing else covers it. There is no
    // per-run path any more (no CLI flag can set one) — the fake `stryker`
    // here writes to stryker's own fixed default location, proving the real
    // reader reads that same default path runStryker reads back.
    const repoRoot = await mkdtemp(path.join(tmpdir(), 'guardrails-stryker-'));
    const { exec: base } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'src/foo.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    const exec: Exec = async (command, args, options) => {
      if (command === 'stryker') {
        const fullPath = path.join(repoRoot, STRYKER_REPORT_PATH);
        await mkdir(path.dirname(fullPath), { recursive: true });
        await writeFile(
          fullPath,
          JSON.stringify({
            files: {
              'src/foo.ts': {
                mutants: [
                  {
                    id: '1',
                    mutatorName: 'ArithmeticOperator',
                    status: 'Survived',
                    location: { start: { line: 42, column: 1 } },
                  },
                ],
              },
            },
          }),
          'utf8',
        );
        return { stdout: '', stderr: '', code: 0 };
      }
      return base(command, args, options);
    };
    const { violations } = await runVerify({
      repoRoot,
      baseBranch: 'main',
      exec,
      profile: 'commit',
      // deliberately no readFile: exercise the node:fs/promises default
    });
    expect(violations).toContainEqual(
      expect.objectContaining({
        ruleId: 'stryker/survived',
        file: 'src/foo.ts',
        line: 42,
      }),
    );
  });

  it('deletes a real stale report from disk when no removeFile is injected', async () => {
    // Proves the default `removeFile` (node:fs/promises rm) actually removes
    // the file, not just that some function was called — a stale report left
    // by a prior run must be gone before stryker is invoked, or a run that
    // writes nothing would silently read the old one as if it were fresh.
    const repoRoot = await mkdtemp(path.join(tmpdir(), 'guardrails-stryker-'));
    const fullPath = path.join(repoRoot, STRYKER_REPORT_PATH);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, JSON.stringify({ files: {} }), 'utf8');
    const { exec: base } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: 'src/foo.ts\n',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
    });
    let reportPathExistedAtStrykerInvocation: boolean | undefined;
    const exec: Exec = async (command, args, options) => {
      if (command === 'stryker') {
        reportPathExistedAtStrykerInvocation = existsSync(fullPath);
        // Never writes a report: simulates the missing-report failure mode,
        // proving the stale file above cannot be mistaken for a fresh one.
        return { stdout: '', stderr: '', code: 0 };
      }
      return base(command, args, options);
    };
    const { violations } = await runVerify({
      repoRoot,
      baseBranch: 'main',
      exec,
      profile: 'commit',
      // deliberately no removeFile: exercise the node:fs/promises default
    });
    expect(reportPathExistedAtStrykerInvocation).toBe(false);
    expect(existsSync(fullPath)).toBe(false);
    expect(violations).toContainEqual(
      expect.objectContaining({ ruleId: 'guardrails/analyzer-failed' }),
    );
  });
});

/**
An Exec where the named commands cannot be spawned at all.
*/
function execMissing(missing: readonly string[]): Exec {
  const { exec } = fakeExec();
  return (command, args, options) => {
    if (missing.some((name) => command.includes(name))) {
      return Promise.resolve({
        stdout: '',
        stderr: `spawn ${command} ENOENT`,
        code: 1,
        spawnFailed: true as const,
      });
    }
    return exec(command, args, options);
  };
}

describe('missing analyzers fail CLOSED', () => {
  it('reports every pack tool that could not be started', async () => {
    // Before this, a repo with none of the tools installed got an empty
    // violation list and a green gate: absence was indistinguishable from clean.
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: execMissing(['eslint', 'tsc', 'knip', 'depcruise', 'stryker']),
      profile: 'ci',
      // NOT a readable report: `runStryker` deletes the report path before it
      // spawns, so a stryker that never started leaves nothing there. Handing
      // one back would let the report-first branch answer before the
      // spawnFailed short-circuit this test exists to pin ever runs.
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
      declaredProviders: new Set([
        'eslint',
        'typescript',
        'knip',
        'dependency-cruiser',
        '@stryker-mutator/core',
      ]),
    });
    const missing = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-missing',
    );
    expect(missing.map((v) => v.message).join(' ')).toContain('eslint');
    expect(missing).toHaveLength(5);
    expect(missing.every((v) => v.severity === 'error' && !v.fixable)).toBe(
      true,
    );
    // A tool that could not be STARTED must be reported only as missing, never
    // ALSO as analyzer-failed (each analyzer's own spawnFailed short-circuit —
    // e.g. runStryker's `if (result.spawnFailed === true) return [];` — must
    // fire before any exit-code check runs).
    expect(
      violations.some((v) => v.ruleId === 'guardrails/analyzer-failed'),
    ).toBe(false);
  });

  it('flags only the missing tool and still runs the others', async () => {
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: execMissing(['knip']),
      profile: 'ci',
      readFile: () => Promise.resolve(emptyStrykerReport),
      declaredProviders: new Set([
        'eslint',
        'typescript',
        'knip',
        'dependency-cruiser',
        '@stryker-mutator/core',
      ]),
    });
    const missing = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-missing',
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]?.message).toContain('knip');
    // ...and the analyzers that DID run still reported their findings.
    expect(violations.map((v) => v.ruleId)).toContain('no-console');
  });

  it('does not flag a tool that ran and exited non-zero with findings', async () => {
    // eslint exits 1 when it finds problems; tsc exits non-zero on type errors.
    // A non-zero code is the NORMAL case and must never read as absence.
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: fakeExec().exec,
      profile: 'ci',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    expect(
      violations.some((v) => v.ruleId === 'guardrails/analyzer-missing'),
    ).toBe(false);
    expect(violations.map((v) => v.ruleId)).toContain('no-console');
  });

  it('reports git itself when it cannot be started', async () => {
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: execMissing(['git']),
      profile: 'stop',
    });
    const missing = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-missing',
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]?.message).toContain('git');
  });
});

describe('package attribution', () => {
  it('adds no package key in a single-package repo', async () => {
    // repoRoot '/repo' does not exist, so resolution degrades to undefined —
    // proving attribution cannot throw or fail a gate that would otherwise pass.
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: fakeExec().exec,
    });
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.every((v) => !Object.hasOwn(v, 'package'))).toBe(true);
  });

  it('attributes a violation to its declared workspace member end to end', async () => {
    // The absence assertion above only proves attribution does no harm even
    // when it cannot resolve anything; it would still pass if the wiring were
    // deleted entirely. This proves the feature actually works: a real
    // workspace on disk, a finding on a file inside a declared member, and the
    // resulting violation carrying that member's `package`.
    const repoRoot = await mkdtemp(
      path.join(tmpdir(), 'guardrails-workspace-'),
    );
    await writeFile(
      path.join(repoRoot, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
      'utf8',
    );
    const memberDirectory = path.join(repoRoot, 'packages', 'api');
    await mkdir(memberDirectory, { recursive: true });
    await writeFile(path.join(memberDirectory, 'package.json'), '{}', 'utf8');
    const changedFile = 'packages/api/src/thing.ts';
    await mkdir(path.dirname(path.join(repoRoot, changedFile)), {
      recursive: true,
    });
    await writeFile(
      path.join(repoRoot, changedFile),
      'export const thing = 1;\n',
      'utf8',
    );

    const memberEslintJson = JSON.stringify([
      {
        filePath: path.join(repoRoot, changedFile),
        messages: [
          {
            ruleId: 'no-console',
            severity: 2,
            message: 'Unexpected console statement.',
            line: 1,
          },
        ],
      },
    ]);
    const { exec } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: `${changedFile}\n`,
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
      },
      [`eslint --format json --no-warn-ignored ${changedFile}`]: {
        stdout: memberEslintJson,
        stderr: '',
        code: 1,
      },
    });

    const { violations } = await runVerify({
      repoRoot,
      baseBranch: 'main',
      exec,
    });

    expect(violations).toContainEqual(
      expect.objectContaining({
        ruleId: 'no-console',
        file: changedFile,
        package: 'packages/api',
      }),
    );
  });
});

describe('analyzers that run and then fail (defect 1: exit code ignored)', () => {
  interface GenericAnalyzer {
    tool: string;
    key: string;
    findingsStdout: string;
    findingRuleId: string;
    profile?: 'stop' | 'commit' | 'ci';
  }

  const GENERIC_ANALYZERS: GenericAnalyzer[] = [
    {
      tool: 'eslint',
      key: 'eslint --format json --no-warn-ignored src/foo.ts src/new.ts',
      findingsStdout: eslintJson,
      findingRuleId: 'no-console',
    },
    {
      tool: 'tsc',
      key: 'tsc --noEmit --pretty false -p tsconfig.json',
      findingsStdout: tscOut,
      findingRuleId: 'TS2304',
    },
    {
      tool: 'knip',
      key: 'knip --reporter json',
      findingsStdout: knipJson,
      findingRuleId: 'knip/files',
      profile: 'commit',
    },
    {
      tool: 'dependency-cruiser',
      key: 'depcruise --output-type json .',
      findingsStdout: depcruiseJson,
      findingRuleId: 'dependency-cruiser/exec-seam',
      profile: 'commit',
    },
  ];

  for (const analyzer of GENERIC_ANALYZERS) {
    it(`does NOT flag ${analyzer.tool} as analyzer-failed when it exits non-zero WITH parseable findings`, async () => {
      // eslint exits 1 on findings; tsc/knip/dependency-cruiser exit non-zero
      // on their own findings too. A non-zero code here is the NORMAL
      // findings case and must be indistinguishable from a zero exit.
      const { exec } = fakeExec({
        [analyzer.key]: {
          stdout: analyzer.findingsStdout,
          stderr: '',
          code: 1,
        },
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
        profile: analyzer.profile ?? 'stop',
        readFile: () => Promise.resolve(emptyStrykerReport),
      });
      expect(
        violations.some((v) => v.ruleId === 'guardrails/analyzer-failed'),
      ).toBe(false);
      expect(violations.map((v) => v.ruleId)).toContain(analyzer.findingRuleId);
    });

    it(`flags ${analyzer.tool} as analyzer-failed when it exits non-zero with EMPTY output (crash/misconfiguration)`, async () => {
      // A broken config or a crash starts the tool (spawnFailed never fires)
      // but writes nothing parseable — the exact hole this defect closes.
      const { exec } = fakeExec({
        [analyzer.key]: {
          stdout: '',
          stderr: `fatal error in ${analyzer.tool}\nmore detail on line 2`,
          code: 2,
        },
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
        profile: analyzer.profile ?? 'stop',
        readFile: () => Promise.resolve(emptyStrykerReport),
      });
      const failed = violations.filter(
        (v) => v.ruleId === 'guardrails/analyzer-failed',
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]?.message).toContain(analyzer.tool);
      expect(failed[0]?.message).toContain('2');
      expect(failed[0]?.message).toContain(`fatal error in ${analyzer.tool}`);
      expect(failed[0]?.severity).toBe('error');
      expect(failed[0]?.fixable).toBe(false);
      expect(failed[0]?.tool).toBe('guardrails');
      // distinct from the missing-binary case
      expect(
        violations.some((v) => v.ruleId === 'guardrails/analyzer-missing'),
      ).toBe(false);
    });

    it(`flags ${analyzer.tool} as analyzer-failed when it is KILLED by a signal`, async () => {
      // The fail-open: with `shell: false` Node reports a killed child as
      // `code === null`, which `spawnExec` coalesces to 0. A killed analyzer
      // writes nothing, every adapter parses nothing out of nothing, and the
      // exit-code check sees a zero — so the run reads exactly like a clean
      // one. A harness command timeout, a cancelled CI job, an OOM kill or a
      // Ctrl-C all produce it.
      const { exec } = fakeExec({
        [analyzer.key]: {
          stdout: '',
          stderr: '',
          code: 0,
          signal: 'SIGTERM',
        },
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
        profile: analyzer.profile ?? 'stop',
        readFile: () => Promise.resolve(emptyStrykerReport),
      });
      const failed = violations.filter(
        (v) => v.ruleId === 'guardrails/analyzer-failed',
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]?.message).toContain(analyzer.tool);
      expect(failed[0]?.message).toContain('SIGTERM');
      expect(failed[0]?.severity).toBe('error');
      // Not fixable: no edit to this repository can resolve a kill, so a fixer
      // subagent must never be handed one to work on.
      expect(failed[0]?.fixable).toBe(false);
      expect(failed[0]?.tool).toBe('guardrails');
      expect(failed[0]?.file).toBe('package.json');
      expect(hasErrors(violations)).toBe(true);
    });

    it(`does not blame ${analyzer.tool}'s config when it was killed`, async () => {
      // The message a killed run used to get (once it got one at all) offered
      // "a bad config, a crash, an unexpected flag" — three things wrong with
      // the REPO — and sent an agent hunting through its own configuration for
      // a fault in the invocation environment.
      const { exec } = fakeExec({
        [analyzer.key]: {
          stdout: '',
          stderr: '',
          code: 0,
          signal: 'SIGTERM',
        },
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
        profile: analyzer.profile ?? 'stop',
        readFile: () => Promise.resolve(emptyStrykerReport),
      });
      const failed = violations.find(
        (v) => v.ruleId === 'guardrails/analyzer-failed',
      );
      expect(failed?.message).not.toContain('a bad config');
      expect(failed?.message).toContain('killed');
    });

    it(`reads ${analyzer.tool}'s 128+N exit as the kill a wrapper collapsed`, async () => {
      // Nothing guarantees guardrails spawns the analyzer directly: npx, a
      // shell script or a package-manager shim waits on the child itself and
      // re-reports the kill the way a shell does, as 128 + the signal number.
      // 143 is the most recognisable number in this space and used to be
      // reported as an opaque one.
      const { exec } = fakeExec({
        [analyzer.key]: { stdout: '', stderr: '', code: 143 },
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
        profile: analyzer.profile ?? 'stop',
        readFile: () => Promise.resolve(emptyStrykerReport),
      });
      const failed = violations.find(
        (v) => v.ruleId === 'guardrails/analyzer-failed',
      );
      expect(failed?.message).toContain('SIGTERM');
      expect(failed?.message).not.toContain('a bad config');
    });
  }

  it('drops the quoted output of a killed run, which is mid-stream noise rather than a diagnosis', async () => {
    // The field report: stryker prints `WARN OptionsValidator Unknown stryker
    // config option "//"` on every run, successful or not. Quoted under a
    // message that had just said "a bad config", it read as a smoking gun.
    // Whatever a killed tool printed, it is not a verdict — the kill is.
    const { exec } = fakeExec({
      'eslint --format json --no-warn-ignored src/foo.ts src/new.ts': {
        stdout: '',
        stderr: 'WARN OptionsValidator Unknown option "//"',
        code: 0,
        signal: 'SIGTERM',
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.find(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed?.message).not.toContain('OptionsValidator');
  });

  it('still names the crash diagnosis when a non-zero exit was NOT a kill', async () => {
    // The kill wording must not swallow the case it was carved out of: an
    // ordinary crash still has to quote what the tool said.
    const { exec } = fakeExec({
      'eslint --format json --no-warn-ignored src/foo.ts src/new.ts': {
        stdout: '',
        stderr: "ESLint couldn't find an eslint.config.* file.",
        code: 2,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.find(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed?.message).toContain("couldn't find an eslint.config.* file");
    expect(failed?.message).not.toContain('killed');
  });

  it('omits the stderr detail entirely when stderr is empty/whitespace-only', async () => {
    const { exec } = fakeExec({
      'eslint --format json --no-warn-ignored src/foo.ts src/new.ts': {
        stdout: '',
        stderr: '   \n   \n',
        code: 2,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.find(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed).toBeDefined();
    expect(failed?.message).not.toContain('stderr:');
  });

  it('keeps the non-blank output lines, trimmed, skipping blank ones', async () => {
    const { exec } = fakeExec({
      'eslint --format json --no-warn-ignored src/foo.ts src/new.ts': {
        stdout: '',
        stderr: '\n   \n   fatal: config file not found   \nsome other detail',
        code: 2,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.find(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed?.message).toContain(
      'output: "fatal: config file not found; some other detail"',
    );
    // Neither the blank lines nor the untrimmed padding leaked through.
    expect(failed?.message).not.toContain('   fatal:');
  });
});

/**
Verbatim eslint stderr for the single most likely first-adoption failure:
a repo with no flat config. The actionable sentence is on MEANINGFUL line
3, behind a decorative banner and a version line -- so keeping only the
first line handed an unattended agent the word "Oops!" and nothing else.
*/
const eslintNoConfigStderr = [
  'Oops! Something went wrong! :(',
  '',
  'ESLint: 9.39.5',
  '',
  "ESLint couldn't find an eslint.config.* file.",
  '',
  'From ESLint v9.0.0, the default configuration file is now eslint.config.*.',
].join('\n');

async function failedMessage(stderr: string, stdout = ''): Promise<string> {
  const { exec } = fakeExec({
    'eslint --format json --no-warn-ignored src/foo.ts src/new.ts': {
      stdout,
      stderr,
      code: 2,
    },
  });
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    readFile: () => Promise.resolve(emptyStrykerReport),
  });
  return (
    violations.find((v) => v.ruleId === 'guardrails/analyzer-failed')
      ?.message ?? ''
  );
}

describe('analyzer-failed output detail', () => {
  it('surfaces the diagnosis, not just the banner', async () => {
    const message = await failedMessage(eslintNoConfigStderr);
    expect(message).toContain("couldn't find an eslint.config.* file");
    // The banner is kept rather than pattern-matched away -- recognising each
    // tool's decorative first line is hardcoded third-party copy that rots on
    // upgrade. Five lines gets past every banner without knowing any of them.
    expect(message).toContain('Oops!');
  });

  it('caps runaway stderr at five meaningful lines', async () => {
    const message = await failedMessage(
      Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n'),
    );
    expect(message).toContain('line 4');
    expect(message).not.toContain('line 5');
  });

  it('truncates a single enormous line rather than flooding the manifest', async () => {
    const message = await failedMessage('x'.repeat(5000));
    expect(message.length).toBeLessThan(1000);
    expect(message).toContain('…');
  });

  // tsc and knip write their diagnostics to STDOUT, not stderr -- so the most
  // likely tsc misconfiguration in a first adoption (`error TS5058: The
  // specified path does not exist: 'tsconfig.json'`) reached an unattended
  // agent as a violation with no diagnosis in it at all, while tsc had said
  // exactly what was wrong. This is the same failure the eslint-banner case
  // above fixed, on the other stream.
  it('surfaces a diagnosis a tool wrote to stdout with stderr empty', async () => {
    const message = await failedMessage(
      '',
      "error TS5058: The specified path does not exist: 'tsconfig.json'.",
    );
    expect(message).toContain('TS5058');
  });

  it('keeps both streams when a tool writes to each', async () => {
    const message = await failedMessage('a warning banner', 'the diagnosis');
    expect(message).toContain('a warning banner');
    expect(message).toContain('the diagnosis');
  });

  // Each stream gets its own line budget, so neither can crowd the other out.
  // The pair shares only the character cap, which is what actually bounds the
  // manifest. Both directions matter and only one of them used to hold: a
  // crashing tool that puts a stack trace on stderr and its real message on
  // stdout is the same "the diagnosis is on the stream you are not reading"
  // failure this whole change exists to fix, just one level in.
  it('caps a flooding stdout without losing the stderr lines', async () => {
    const message = await failedMessage(
      'the real diagnosis',
      Array.from({ length: 200 }, (_, index) => `out ${index}`).join('\n'),
    );
    expect(message).toContain('the real diagnosis');
    expect(message).toContain('out 0');
    expect(message).not.toContain('out 5');
  });

  it('caps a flooding stderr without losing the stdout diagnosis', async () => {
    const message = await failedMessage(
      Array.from({ length: 200 }, (_, index) => `err ${index}`).join('\n'),
      'the real diagnosis',
    );
    expect(message).toContain('the real diagnosis');
    expect(message).not.toContain('err 5');
  });

  // The distinction is between "the tool said nothing" and 'the tool said ""'.
  // A silent crash must read as a violation with no detail clause at all, not
  // as one quoting an empty string -- an agent reading `output: ""` would take
  // it as evidence the tool was asked and had nothing to report.
  it('omits the detail clause entirely when both streams are empty', async () => {
    const message = await failedMessage('', '');
    expect(message).toContain('exited with code 2');
    expect(message).not.toContain('output:');
  });

  it('keeps stderr that is exactly at the cap, untruncated', async () => {
    // The boundary. The two cases above sit far either side of 500, so they
    // cannot tell `<=` from `<` -- the difference shows up only at exactly the
    // limit, where a length-500 detail must survive whole rather than lose its
    // last character to an ellipsis.
    const exact = 'x'.repeat(500);
    const message = await failedMessage(exact);
    expect(message).toContain(exact);
    expect(message).not.toContain('…');
  });
});

describe('git exit code ignored (defect 2)', () => {
  it('flags analyzer-failed naming git — with its exit code and stderr — when the tracked-diff call exits non-zero with empty stdout (e.g. a missing/unfetched base branch)', async () => {
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: '',
        stderr: "fatal: bad revision 'main'",
        code: 128,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'ci',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('git'))).toBe(true);
    expect(failed.some((v) => v.message.includes('128'))).toBe(true);
    expect(failed.some((v) => v.message.includes("bad revision 'main'"))).toBe(
      true,
    );
    // The gate must NOT read clean: the changed-files-scoped analyzers were
    // skipped as a result of the (correctly empty) file list, but the
    // analyzer-failed violation above means the run overall is not clean.
    expect(
      calls.some((call) => call.command === 'eslint' || call.command === 'tsc'),
    ).toBe(false);
    expect(violations.length).toBeGreaterThan(0);
  });

  it('flags analyzer-failed naming git when only the untracked-files call exits non-zero', async () => {
    const { exec } = fakeExec({
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: 'fatal: not a git repository',
        code: 128,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('git'))).toBe(true);
    expect(failed.some((v) => v.message.includes('128'))).toBe(true);
  });

  it('flags analyzer-failed naming git when the tracked-diff call is KILLED', async () => {
    // Same fail-open as the analyzers, one step earlier and worse: a killed
    // `git diff` reports exit 0 with empty stdout, which reads as "nothing
    // changed" — so every diff-scoped analyzer is skipped for want of files and
    // the whole run comes back clean without checking anything.
    const { exec, calls } = fakeExec({
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: '',
        stderr: '',
        code: 0,
        signal: 'SIGTERM',
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('git'))).toBe(true);
    expect(failed.some((v) => v.message.includes('SIGTERM'))).toBe(true);
    expect(hasErrors(violations)).toBe(true);
    expect(
      calls.some((call) => call.command === 'eslint' || call.command === 'tsc'),
    ).toBe(false);
  });

  it('flags analyzer-failed naming git when the untracked-files call is KILLED', async () => {
    const { exec } = fakeExec({
      'git ls-files --others --exclude-standard': {
        stdout: '',
        stderr: '',
        code: 0,
        signal: 'SIGKILL',
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('SIGKILL'))).toBe(true);
  });

  it('does not double-report when git could not be started at all (spawnFailed pre-empts the exit-code check)', async () => {
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: execMissing(['git']),
    });
    expect(
      violations.filter((v) => v.ruleId === 'guardrails/analyzer-failed'),
    ).toHaveLength(0);
    expect(
      violations.filter((v) => v.ruleId === 'guardrails/analyzer-missing'),
    ).toHaveLength(1);
  });
});

/** The sidecar the previous run left for `config`, with stryker 10.0.0
installed and no lockfile. */
function sidecarFor(config: string): string {
  const fingerprint = computeFingerprint({
    strykerVersion: '10.0.0',
    config,
    dependencies: { lockfiles: [] },
  });
  return fingerprint === undefined ? '' : serializeFingerprint(fingerprint);
}
describe('stryker fails open twice (defect 3)', () => {
  const breakThresholdReport = JSON.stringify({
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60, break: 80 },
    files: {
      'guardrails-core/src/foo.ts': {
        language: 'typescript',
        source: '',
        mutants: [
          {
            id: '1',
            mutatorName: 'ConditionalExpression',
            status: 'Survived',
            location: {
              start: { line: 7, column: 1 },
              end: { line: 7, column: 4 },
            },
          },
        ],
      },
    },
  });
  /** A cache stryker would have written for a previous run over exactly this
  run's changed file: one kill traced to its test file, one survivor. */
  const reusableCache = JSON.stringify({
    schemaVersion: '1.0',
    files: {
      'guardrails-core/src/foo.ts': {
        language: 'typescript',
        source: '',
        mutants: [
          {
            id: '1',
            mutatorName: 'ConditionalExpression',
            status: 'Killed',
            killedBy: ['test-1'],
            coveredBy: ['test-1'],
            location: {
              start: { line: 7, column: 1 },
              end: { line: 7, column: 4 },
            },
          },
          {
            id: '2',
            mutatorName: 'EqualityOperator',
            status: 'Survived',
            coveredBy: ['test-1'],
            location: {
              start: { line: 8, column: 1 },
              end: { line: 8, column: 4 },
            },
          },
        ],
      },
    },
    testFiles: {
      'guardrails-core/test/foo.test.ts': {
        tests: [{ id: 'test-1', name: 'foo works' }],
      },
    },
  });
  const VITEST_CONFIG = JSON.stringify({ testRunner: 'vitest' });
  /**
  A `readFile` seam over a repo whose cache the previous run left in good
  order: a real runner, `cache` on disk, the sidecar that run wrote, and
  stryker installed. Anything else reads as missing, except the report,
  which reads as a clean run.
  */
  function cacheRepoReader(
    cache: string,
    config: string = VITEST_CONFIG,
  ): (filePath: string) => Promise<string> {
    const files: Record<string, string> = {
      'stryker.conf.json': config,
      [path.join('reports', 'stryker-incremental.json')]: cache,
      [path.join('reports', 'stryker-incremental.fingerprint.json')]:
        sidecarFor(config),
      [path.join('node_modules', '@stryker-mutator', 'core', 'package.json')]:
        '{"version":"10.0.0"}',
      [path.join('reports', 'mutation', 'mutation.json')]: JSON.stringify({
        files: {},
      }),
    };
    return (filePath) => {
      const contents = files[path.relative('/repo', filePath)];
      return contents === undefined
        ? Promise.reject(new Error(`ENOENT: ${filePath}`))
        : Promise.resolve(contents);
    };
  }
  const changedFilesOverrides: Record<string, ExecResult> = {
    'git diff --name-only --diff-filter=ACMR main': {
      stdout: 'guardrails-core/src/foo.ts\n',
      stderr: '',
      code: 0,
    },
    'git ls-files --others --exclude-standard': {
      stdout: '',
      stderr: '',
      code: 0,
    },
  };

  function execWithStryker(strykerResult: ExecResult): {
    exec: Exec;
    calls: Call[];
  } {
    const { exec: base, calls } = fakeExec(changedFilesOverrides);
    const exec: Exec = (command, args, options) => {
      if (command === 'stryker') {
        calls.push({ command, args, options });
        return Promise.resolve(strykerResult);
      }
      return base(command, args, options);
    };
    return { exec, calls };
  }

  it('returns the stryker run as a run-log record (#176)', async () => {
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const files: Record<string, string> = {
      [path.join('/repo', 'reports', 'mutation', 'mutation.json')]:
        JSON.stringify({
          files: {
            'src/foo.ts': {
              mutants: [
                {
                  status: 'Timeout',
                  mutatorName: 'UpdateOperator',
                  location: { start: { line: 1 } },
                },
              ],
            },
          },
        }),
      [path.join('/repo', 'reports', 'guardrails-run.json')]: JSON.stringify({
        startedAt: 10,
        planReadyAt: 30,
        reportReadyAt: 90,
        total: 1,
        reused: 0,
      }),
      [path.join('/repo', 'stryker.conf.json')]: '{"concurrency":3}',
    };
    const reported: unknown[] = [];
    const { mutationRun } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: (filePath) => {
        const text = files[filePath];
        return text === undefined
          ? Promise.reject(new Error('ENOENT'))
          : Promise.resolve(text);
      },
      writeFile: () => Promise.resolve(),
      removeFile: () => Promise.resolve(),
      onMutationRun: (record) => {
        reported.push(record);
      },
    });
    expect(mutationRun).toEqual({
      didRun: true,
      stryker: {
        files: 1,
        cache: {
          local: 'none',
          seed: 'off',
          seedWhy: 'mutationCache.seedFrom is not set',
        },
        dryRunMs: 20,
        mutatingMs: 60,
        reused: 0,
        mutants: 1,
        timeouts: 1,
        survivors: 0,
        noCoverage: 0,
        // No cache, so none of its verdicts came from one (#379).
        fromCache: 0,
        report: 'read',
      },
      concurrency: '3',
    });
    expect(reported).toEqual([mutationRun]);
  });

  it('records a run whose summary and report cannot be read as having neither (#176)', async () => {
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 1 });
    const { mutationRun } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT')),
      writeFile: () => Promise.resolve(),
      removeFile: () => Promise.resolve(),
    });
    expect(mutationRun).toEqual({
      didRun: true,
      stryker: {
        files: 1,
        cache: {
          local: 'none',
          seed: 'off',
          seedWhy: 'mutationCache.seedFrom is not set',
        },
        report: 'missing',
      },
      concurrency: 'default',
    });
  });

  it('returns no run-log record when nothing is in mutation scope (#176)', async () => {
    const { exec } = fakeExec();
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { stryker: 'off' },
    });
    expect(result).not.toHaveProperty('mutationRun');
  });

  it('flags analyzer-failed and does NOT read clean when stryker crashes (non-zero exit)', async () => {
    // A crash leaves no report behind — `runStryker` deletes the default path
    // before every run — so the missing report is what distinguishes a crash
    // from a completed run that a `break` threshold turned non-zero.
    const { exec } = execWithStryker({
      stdout: '',
      stderr: 'FATAL ERROR: Reached heap limit',
      code: 1,
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('stryker'))).toBe(true);
    expect(failed.some((v) => v.message.includes('1'))).toBe(true);
    expect(failed.some((v) => v.message.includes('Reached heap limit'))).toBe(
      true,
    );
    expect(violations.some((v) => v.ruleId === 'stryker/survived')).toBe(false);
  });

  it('says stryker was KILLED rather than that it "exited 0" with a missing report', async () => {
    // A directly-spawned kill leaves code 0 and no report. `runStryker` is
    // accidentally safe here — it decides on the report, not the exit code — so
    // it already blocked; it just told the wrong story, and "stryker exited 0
    // but its mutation report was not found" points at a jsonReporter.fileName
    // that is not what is wrong.
    const { exec } = execWithStryker({
      stdout: '',
      stderr: '',
      code: 0,
      signal: 'SIGTERM',
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('SIGTERM'))).toBe(true);
    expect(failed.some((v) => v.message.includes('exited 0'))).toBe(false);
    expect(hasErrors(violations)).toBe(true);
  });

  it('does not treat a killed zero-mutant-looking run as vacuously clean', async () => {
    // "Instrumented 0 mutants" plus a non-zero exit is the one non-zero exit
    // `runStryker` forgives. A kill must not be able to borrow that pass: the
    // banner says what the instrumenter found, not that the run finished.
    const { exec } = execWithStryker({
      stdout: 'Instrumented 0 source file(s) with 0 mutant(s)',
      stderr: '',
      code: 1,
      signal: 'SIGTERM',
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
    });
    expect(
      violations.some((v) => v.ruleId === 'guardrails/analyzer-failed'),
    ).toBe(true);
  });

  it('reads stryker exit 143 as the SIGTERM a wrapper collapsed, not as a broken config', async () => {
    // The field case (#74): a push-rung mutation sweep takes ~26 minutes, the
    // caller's command timeout fires, and the agent spends ten turns reading
    // hooks, state files and guardrails.config.json because the message
    // offered it "a bad config, a crash, an unexpected flag".
    const { exec } = execWithStryker({
      stdout: '',
      stderr: 'WARN OptionsValidator Unknown stryker config option "//"',
      code: 143,
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
    });
    const failed = violations.find(
      (v) =>
        v.ruleId === 'guardrails/analyzer-failed' &&
        v.message.includes('stryker'),
    );
    expect(failed?.message).toContain('SIGTERM');
    expect(failed?.message).not.toContain('a bad config');
    // The warning is printed on every stryker run, successful or not, and had
    // no bearing on this failure.
    expect(failed?.message).not.toContain('OptionsValidator');
  });

  it('still reports the findings in a report a killed run left behind', async () => {
    // The report path is deleted before every run and stryker writes it from
    // its reporter at the end, so anything parseable there is a completed run's
    // verdict. Evidence beats the kill; the report-presence rule stands.
    const { exec } = execWithStryker({
      stdout: '',
      stderr: '',
      code: 0,
      signal: 'SIGTERM',
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(breakThresholdReport),
    });
    expect(violations.some((v) => v.ruleId === 'stryker/survived')).toBe(true);
  });

  it('reports the mutants when a break threshold turned a COMPLETED run non-zero', async () => {
    // `adopting-guardrails` step 5 tells the adopter to set thresholds that
    // mean something. The moment they do, stryker exits non-zero on a run that
    // completed and wrote a perfectly good report — and treating every non-zero
    // exit as a crash replaced every surviving mutant with one opaque
    // `analyzer-failed`, silently disabling the most valuable check this pack
    // performs. The report on disk is the evidence the run completed.
    const { exec } = execWithStryker({
      stdout:
        'Final mutation score 0.00 under breaking threshold 80, setting exit code to 1 (failure).',
      stderr: '',
      code: 1,
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(breakThresholdReport),
    });
    expect(violations).toContainEqual(
      expect.objectContaining({
        ruleId: 'stryker/survived',
        file: 'guardrails-core/src/foo.ts',
        line: 7,
      }),
    );
    expect(
      violations.some((v) => v.ruleId === 'guardrails/analyzer-failed'),
    ).toBe(false);
  });

  it('flags analyzer-failed when a non-zero exit left something that is not a report', async () => {
    // Fail-closed counterpart to the case above: reading SOMETHING back is not
    // enough, it has to parse as a stryker report. Otherwise a truncated or
    // half-written file would read as "completed with no findings".
    const { exec } = execWithStryker({
      stdout: '',
      stderr: 'ConfigError: something else went wrong',
      code: 1,
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve('{"files": "not a report"}'),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('stryker'))).toBe(true);
  });

  it('treats a change set that instrumented zero mutants as clean, not as a crash', async () => {
    // A change touching only interfaces, a barrel of re-exports, or any other
    // file stryker finds nothing to mutate in: the framework test runners the
    // adoption guidance tells you to swap in then execute no tests and throw,
    // exiting non-zero with no report. There is nothing to check, so the
    // correct answer is "clean" — not a blocked commit pointing the agent at
    // its stryker config, which is not what is wrong.
    const { exec } = execWithStryker({
      stdout:
        'INFO Instrumenter Instrumented 1 source file(s) with 0 mutant(s)',
      stderr:
        'ConfigError: No tests were executed. Stryker will exit prematurely. Please check your configuration.',
      code: 1,
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
    });
    expect(violations.filter((v) => v.tool === 'stryker')).toEqual([]);
    expect(
      violations.some((v) => v.ruleId === 'guardrails/analyzer-failed'),
    ).toBe(false);
  });

  it('does NOT excuse the same dry-run failure when mutants were instrumented', async () => {
    // The zero-mutant excuse is fail-closed: only an explicit "0 mutant(s)"
    // reading buys clean. A suite that genuinely cannot run reports the very
    // same ConfigError, and that must stay a failed analyzer.
    const { exec } = execWithStryker({
      stdout:
        'INFO Instrumenter Instrumented 3 source file(s) with 16 mutant(s)',
      stderr:
        'ConfigError: No tests were executed. Stryker will exit prematurely. Please check your configuration.',
      code: 1,
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed.some((v) => v.message.includes('stryker'))).toBe(true);
  });

  it('flags analyzer-failed when stryker exits 0 but what it left is not a report', async () => {
    // Closed alongside the break-threshold fix. A readable file at the report
    // path used to be handed straight to `parseStrykerJson`, which answers []
    // for anything it cannot understand — so a half-written or wrong-shaped
    // file read as a clean mutation gate. "Present" was never the test;
    // "parses as a report" is.
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve('{}'),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed).toHaveLength(1);
    // The MESSAGE, not just the rule id. A zero exit with no usable report and
    // a crashed run both report `guardrails/analyzer-failed`, so asserting the
    // id alone cannot tell which branch answered — and reading a zero exit as a
    // crash would report the exit code as the cause of a report that was simply
    // never written.
    expect(failed[0]?.message).toContain('exited 0');
    expect(failed[0]?.message).toContain('was not found at');
  });

  it('flags analyzer-failed and does NOT read clean when stryker exits 0 but its report file is missing', async () => {
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('ENOENT: no such file')),
    });
    const failed = violations.filter(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.message).toContain('stryker');
    expect(failed[0]?.severity).toBe('error');
    expect(failed[0]?.fixable).toBe(false);
    expect(failed[0]?.tool).toBe('guardrails');
    expect(violations.some((v) => v.ruleId === 'stryker/survived')).toBe(false);
  });

  it('deletes the report and an unusable incremental cache before running stryker', async () => {
    // The redesign: `--jsonReporter.fileName` is a config-file-only key, never
    // registered as a CLI flag, so the report path cannot be relocated per run.
    // Staleness is closed by DELETING the default path first instead — nothing
    // there afterwards means nothing else could have written it in between.
    //
    // The cache served here is an empty report written under no known
    // fingerprint, so `prepareIncrementalCache` deletes it and the cold run is
    // taken.
    const order: string[] = [];
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: (command, args, execOptions) => {
        if (command.includes('stryker')) {
          order.push('run');
        }
        return exec(command, args, execOptions);
      },
      profile: 'commit',
      readFile: () => Promise.resolve(JSON.stringify({ files: {} })),
      writeFile: () => Promise.resolve(),
      removeFile: (filePath) => {
        order.push(`remove:${filePath}`);
        return Promise.resolve();
      },
    });
    // Deleted BEFORE the run — ordering is the property, not merely that a
    // delete happened at some point.
    expect(order.slice(0, 2)).toEqual([
      expect.stringContaining('mutation.json'),
      expect.stringContaining('stryker-incremental.json'),
    ]);
    // After the run, only its unsettled-timeouts marker is removed (#317):
    // the run ended on its own.
    expect(order.slice(order.indexOf('run'))).toEqual([
      'run',
      expect.stringContaining('guardrails-unsettled.json'),
    ]);
    expect(violations.filter((v) => v.tool === 'stryker')).toEqual([]);
  });

  /**
  The changed set for the #67 / #156 loop: one production file AND `extra`
  — the test written to kill its survivor, or a helper beside it.
  `execWithStryker` alone reports production only, so the test-suite axis
  is never exercised by it.
  */
  function execWithChangedTest(extra = 'guardrails-core/test/foo.test.ts'): {
    exec: Exec;
    calls: Call[];
  } {
    const { exec: base, calls } = fakeExec({
      ...changedFilesOverrides,
      'git diff --name-only --diff-filter=ACMR main': {
        stdout: `guardrails-core/src/foo.ts\n${extra}\n`,
        stderr: '',
        code: 0,
      },
    });
    const exec: Exec = (command, args, options) => {
      if (command === 'stryker') {
        calls.push({ command, args, options });
        return Promise.resolve({ stdout: '', stderr: '', code: 0 });
      }
      return base(command, args, options);
    };
    return { exec, calls };
  }

  /** What `runVerify` did to the cache: the statuses it wrote back per file,
  or `removed` when it deleted it instead. */
  async function cacheOutcome(
    options: Partial<VerifyOptions> & { exec: Exec },
  ): Promise<Record<string, string[]> | 'removed'> {
    const seen: { written?: string; isRemoved: boolean } = { isRemoved: false };
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      profile: 'commit',
      readFile: cacheRepoReader(reusableCache),
      fileModifiedTime: (filePath) =>
        Promise.resolve(filePath.includes('stryker-incremental') ? 3000 : 2000),
      writeFile: (filePath, contents) => {
        if (filePath.endsWith('stryker-incremental.json')) {
          seen.written = contents;
        }
        return Promise.resolve();
      },
      removeFile: (filePath) => {
        seen.isRemoved ||= filePath.endsWith('stryker-incremental.json');
        return Promise.resolve();
      },
      ...options,
    });
    const cache =
      seen.written === undefined
        ? undefined
        : parseIncrementalCache(seen.written);
    if (cache === undefined || seen.isRemoved) {
      return 'removed';
    }
    return Object.fromEntries(
      [...cache.files].map(([file, { mutants }]) => [
        file,
        mutants.map((each) => each.status),
      ]),
    );
  }

  it('rewrites a reusable cache down to its kills before running stryker', async () => {
    // #59 made `--incremental` mean something by keeping the cache; #156 keeps
    // only the verdicts the gate can vouch for. The survivor is re-tested, the
    // kill whose test did not change is reused.
    const order: string[] = [];
    const { exec, calls } = execWithStryker({
      stdout: '',
      stderr: '',
      code: 0,
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      profile: 'commit',
      readFile: cacheRepoReader(reusableCache),
      fileModifiedTime: () => Promise.resolve(0),
      removeFile: () => Promise.resolve(),
      exec: (command, args, execOptions) => {
        order.push(command === 'stryker' ? 'run' : 'other');
        return exec(command, args, execOptions);
      },
      writeFile: (filePath) => {
        order.push(`write:${path.basename(filePath)}`);
        return Promise.resolve();
      },
    });
    expect(order.filter((entry) => entry !== 'other')).toEqual([
      'write:stryker-incremental.json',
      'write:stryker-incremental.fingerprint.json',
      // The timeouts the cache holds as stryker starts (#317).
      'write:guardrails-unsettled.json',
      'run',
    ]);
    const args = calls.find((call) => call.command === 'stryker')?.args ?? [];
    expect(args).toContain('--incremental');
  });

  it('keeps a kill and drops a survivor when no test changed', async () => {
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    expect(await cacheOutcome({ exec })).toEqual({
      'guardrails-core/src/foo.ts': ['Killed'],
    });
  });

  it('drops the kills of a test this branch changed (#156)', async () => {
    // The re-ship loop: tests added to foo.test.ts. Its kills go back to
    // stryker with the survivor, however old the edit — changed AT ALL.
    const { exec } = execWithChangedTest();
    expect(await cacheOutcome({ exec })).toEqual({
      'guardrails-core/src/foo.ts': [],
    });
  });

  it('discards the whole cache when a test helper changed', async () => {
    // The changed set reaches the rewriter WHOLE, not just its production half.
    const { exec } = execWithChangedTest('guardrails-core/test/helpers.ts');
    expect(await cacheOutcome({ exec })).toBe('removed');
  });

  it('keeps the whole cache under any-test-change while no test is newer', async () => {
    const { exec } = execWithChangedTest();
    expect(
      await cacheOutcome({
        exec,
        mutationCacheInvalidation: 'any-test-change',
      }),
    ).toEqual({ 'guardrails-core/src/foo.ts': ['Killed', 'Survived'] });
  });

  it('discards the whole cache under any-test-change once a test is newer', async () => {
    const { exec } = execWithChangedTest();
    expect(
      await cacheOutcome({
        exec,
        mutationCacheInvalidation: 'any-test-change',
        fileModifiedTime: (filePath) =>
          Promise.resolve(
            filePath.includes('stryker-incremental') ? 1000 : 2000,
          ),
      }),
    ).toBe('removed');
  });

  it('deletes a cache when this run cannot report per-test coverage', async () => {
    // The cache is rich in `coveredBy` — it was written by a run that HAD
    // coverage. What decides reuse is whether THIS run will have it, and a
    // config that names the `command` runner says it will not.
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const config = JSON.stringify({ testRunner: 'command' });
    expect(
      await cacheOutcome({
        exec,
        readFile: cacheRepoReader(reusableCache, config),
      }),
    ).toBe('removed');
  });

  it('deletes a cache whose only file the project negates', async () => {
    // The gate never mutates a negated file, but a hand-run
    // `npx stryker run --mutate <that file>` overrides the config and writes a
    // cache for it. Stryker would fold its verdicts into the report — #56's
    // failure exactly: violations on a file no test can fix.
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const config = JSON.stringify({
      testRunner: 'vitest',
      mutate: ['guardrails-core/src/**', '!guardrails-core/src/foo.ts'],
    });
    expect(
      await cacheOutcome({
        exec,
        readFile: cacheRepoReader(reusableCache, config),
      }),
    ).toBe('removed');
  });

  it.each([
    '!guardrails-core/src/routes/@{$handle}.tsx',
    '!guardrails-core/src/{bar,baz}.ts',
    '!guardrails-core/src/ba?.ts',
    '!guardrails-core/src/[xy].ts',
    '!guardrails-core/src/!(foo).ts',
    '!guardrails-core/src/bar.ts:1-10',
    '!',
  ])(
    'keeps the cache when the config negates some OTHER file with %s (#168)',
    async (negation) => {
      // Each of these was once "syntax it cannot read" and excluded every
      // file, so the cache-allowed set emptied, the cache was deleted before
      // every run, and the gate ran cold while still passing. A negation that
      // does not name the changed file must leave its cached kill alone.
      const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
      const config = JSON.stringify({
        testRunner: 'vitest',
        mutate: ['guardrails-core/src/**', negation],
      });
      expect(
        await cacheOutcome({
          exec,
          readFile: cacheRepoReader(reusableCache, config),
        }),
      ).toEqual({ 'guardrails-core/src/foo.ts': ['Killed'] });
    },
  );

  /** `runVerify` over a config negating `negation`, with stryker reporting
  mutants for `reported`; answers the progress lines it emitted. */
  async function progressLines(
    negation: string,
    reported: string[],
  ): Promise<string[]> {
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const config = JSON.stringify({
      testRunner: 'vitest',
      mutate: ['guardrails-core/src/**', negation],
    });
    const reader = cacheRepoReader(reusableCache, config);
    const report = JSON.stringify({
      schemaVersion: '1.0',
      files: Object.fromEntries(
        reported.map((file) => [
          file,
          { language: 'typescript', source: '', mutants: [] },
        ]),
      ),
    });
    const lines: string[] = [];
    await cacheOutcome({
      exec,
      readFile: (filePath) =>
        filePath.endsWith('mutation.json')
          ? Promise.resolve(report)
          : reader(filePath),
      progress: (line) => {
        lines.push(line);
      },
    });
    return lines;
  }

  it('warns when stryker mutated a file guardrails had read as negated (#168)', async () => {
    // The two readings of one `mutate` array have diverged: guardrails kept
    // the file out of the cache, stryker mutated it anyway. That is a file
    // re-tested cold on every run, and nothing else would ever say so.
    const lines = await progressLines('!guardrails-core/src/foo.ts', [
      'guardrails-core/src/foo.ts',
    ]);
    expect(lines).toEqual([
      'guardrails: stryker mutated guardrails-core/src/foo.ts, which ' +
        'guardrails read as excluded by a "!" pattern in the "mutate" array ' +
        'of stryker.conf.json. Its verdicts are not cached, so every run ' +
        're-tests it from cold. Report the pattern at ' +
        'https://github.com/ddteeter/agentic-guardrails-scaffolding/issues.',
    ]);
  });

  it('does not warn when stryker left the negated file alone', async () => {
    expect(await progressLines('!guardrails-core/src/foo.ts', [])).toEqual([]);
  });

  it('does not warn about a mutated file the cache was allowed to hold', async () => {
    expect(
      await progressLines('!guardrails-core/src/bar.ts', [
        'guardrails-core/src/foo.ts',
      ]),
    ).toEqual([]);
  });

  it('drops a cached file this run does not mutate and keeps the rest', async () => {
    // Critique B: the whole cache used to go for one foreign file.
    const parsed: unknown = JSON.parse(reusableCache);
    const withForeign = JSON.stringify({
      ...(isRecord(parsed) && parsed),
      files: {
        ...(isRecord(parsed) && isRecord(parsed.files) && parsed.files),
        'guardrails-core/src/elsewhere.ts': {
          language: 'typescript',
          source: '',
          mutants: [],
        },
      },
    });
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    expect(
      await cacheOutcome({ exec, readFile: cacheRepoReader(withForeign) }),
    ).toEqual({ 'guardrails-core/src/foo.ts': ['Killed'] });
  });

  it('deletes an incremental cache it cannot read', async () => {
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    const reader = cacheRepoReader(reusableCache);
    expect(
      await cacheOutcome({
        exec,
        readFile: (filePath) =>
          filePath.endsWith('stryker-incremental.json')
            ? Promise.reject(new Error('EACCES'))
            : reader(filePath),
      }),
    ).toBe('removed');
  });

  it('reads real mtimes and writes the rewrite to disk when no seam is injected', async () => {
    // The default seams, exercised against a real filesystem — the only test
    // here that does. The test is NOT in the changed set: only its mtime,
    // stamped after the cache, says the suite moved on.
    const directory = await mkdtemp(path.join(tmpdir(), 'guardrails-cache-'));
    const at = (...parts: string[]) => path.join(directory, ...parts);
    await mkdir(at('reports'), { recursive: true });
    await mkdir(at('guardrails-core', 'test'), { recursive: true });
    await mkdir(at('node_modules', '@stryker-mutator', 'core'), {
      recursive: true,
    });
    const cachePath = at('reports', 'stryker-incremental.json');
    const testPath = at('guardrails-core', 'test', 'foo.test.ts');
    await writeFile(cachePath, reusableCache);
    await writeFile(
      at('reports', 'stryker-incremental.fingerprint.json'),
      sidecarFor(VITEST_CONFIG),
    );
    await writeFile(at('stryker.conf.json'), VITEST_CONFIG);
    await writeFile(
      at('node_modules', '@stryker-mutator', 'core', 'package.json'),
      '{"version":"10.0.0"}',
    );
    await writeFile(testPath, '// the test that kills the survivor\n');
    await utimes(cachePath, new Date(1_000_000), new Date(1_000_000));
    await utimes(testPath, new Date(2_000_000), new Date(2_000_000));

    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    await runVerify({
      repoRoot: directory,
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    const rewritten = parseIncrementalCache(await readFile(cachePath, 'utf8'));
    expect(rewritten?.files.get('guardrails-core/src/foo.ts')?.mutants).toEqual(
      [],
    );
  });

  it('creates the reports directory for a first run’s fingerprint', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'guardrails-cache-'));
    await mkdir(
      path.join(directory, 'node_modules', '@stryker-mutator', 'core'),
      {
        recursive: true,
      },
    );
    await writeFile(
      path.join(
        directory,
        'node_modules',
        '@stryker-mutator',
        'core',
        'package.json',
      ),
      '{"version":"10.0.0"}',
    );
    await writeFile(path.join(directory, 'stryker.conf.json'), VITEST_CONFIG);
    const { exec } = execWithStryker({ stdout: '', stderr: '', code: 0 });
    await runVerify({
      repoRoot: directory,
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    expect(
      await readFile(
        path.join(directory, 'reports', 'stryker-incremental.fingerprint.json'),
        'utf8',
      ),
    ).toBe(sidecarFor(VITEST_CONFIG));
  });

  it('carries no report-path flag and no repo-specific path in its argv', async () => {
    const { exec, calls } = execWithStryker({
      stdout: '',
      stderr: '',
      code: 0,
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(JSON.stringify({ files: {} })),
      removeFile: () => Promise.resolve(),
    });
    const args = calls.find((call) => call.command === 'stryker')?.args ?? [];
    // The flag does not exist in stryker's CLI; passing it made every run fail.
    expect(args).not.toContain('--jsonReporter.fileName');
    expect(args.every((argument) => !argument.startsWith('/'))).toBe(true);
  });
});

describe('base branch resolution (the CI checkout case)', () => {
  // GitHub Actions checks a PR out as a detached merge ref and never creates
  // the base branch locally, so `git diff main` fails while `origin/main`
  // resolves. This was silently fail-open: no changed files meant every
  // diff-scoped analyzer was skipped and the run read clean.
  it('diffs against origin/<branch> when the local branch does not exist', async () => {
    const { exec, calls } = fakeExec({
      'git rev-parse --verify --quiet main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet origin/main^{commit}': {
        stdout: 'abc123',
        stderr: '',
        code: 0,
      },
      'git diff --name-only --diff-filter=ACMR origin/main': {
        stdout: 'src/changed.ts',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'stop',
    });
    // The diff ran against the remote-qualified ref...
    expect(
      calls.some(
        (call) =>
          call.args.includes('origin/main') &&
          call.args.includes('--name-only'),
      ),
    ).toBe(true);
    // ...and the analyzers actually ran, rather than being skipped for want of
    // a changed-file list.
    expect(calls.some((call) => call.command.includes('eslint'))).toBe(true);
    expect(
      violations.some((v) => v.ruleId === 'guardrails/analyzer-failed'),
    ).toBe(false);
  });

  it('fails closed when neither the local nor the origin ref resolves', async () => {
    const { exec, calls } = fakeExec({
      'git rev-parse --verify --quiet main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet origin/main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'ci',
      readFile: () => Promise.resolve(emptyStrykerReport),
    });
    const failed = violations.find(
      (v) => v.ruleId === 'guardrails/analyzer-failed',
    );
    expect(failed?.message).toContain('base branch "main"');
    expect(failed?.message).toContain('SKIPPED');
    // An unresolvable base is a judgment call for a human (wrong config, or a
    // clone too shallow), never something an autofixer should touch.
    expect(failed?.fixable).toBe(false);
    expect(failed?.severity).toBe('error');
    // Paired with the positive case above: no diff was attempted, and the
    // changed-file-scoped analyzers did not run.
    expect(calls.some((call) => call.args.includes('--name-only'))).toBe(false);
    expect(calls.some((call) => call.command.includes('eslint'))).toBe(false);
  });

  it('checks every indexed and untracked TypeScript file on an unborn branch', async () => {
    const { exec, calls } = fakeExec({
      'git rev-parse --verify --quiet main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet origin/main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet HEAD': {
        stdout: '',
        stderr: 'fatal: Needed a single revision',
        code: 1,
      },
      'git ls-files': {
        stdout: 'src/index.ts\nREADME.md',
        stderr: '',
        code: 0,
      },
      'git ls-files --others --exclude-standard': {
        stdout: 'src/new.ts',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'stop',
    });
    const eslintCall = calls.find((call) => call.command === 'eslint');
    expect(eslintCall?.args).toContain('src/index.ts');
    expect(eslintCall?.args).toContain('src/new.ts');
    expect(
      calls.find(
        (call) =>
          call.command === 'git' &&
          call.args.length === 1 &&
          call.args[0] === 'ls-files',
      )?.options?.cwd,
    ).toBe('/repo');
    expect(
      violations.some((violation) =>
        violation.message.includes('base branch "main"'),
      ),
    ).toBe(false);
  });

  it('stops changed-file discovery when the base git process cannot spawn', async () => {
    const { exec, calls } = fakeExec({
      'git rev-parse --verify --quiet main^{commit}': {
        stdout: '',
        stderr: 'spawn ENOENT',
        code: 1,
        spawnFailed: true,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'stop',
    });
    expect(violations).toEqual([
      expect.objectContaining({ ruleId: 'guardrails/analyzer-missing' }),
    ]);
    expect(calls.some((call) => call.args.includes('HEAD'))).toBe(false);
    expect(calls.some((call) => call.args.includes('ls-files'))).toBe(false);
  });

  it('stops changed-file discovery when the HEAD probe cannot spawn', async () => {
    const { exec, calls } = fakeExec({
      'git rev-parse --verify --quiet main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet origin/main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet HEAD': {
        stdout: '',
        stderr: 'spawn ENOENT',
        code: 1,
        spawnFailed: true,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'stop',
    });
    expect(violations).toEqual([
      expect.objectContaining({ ruleId: 'guardrails/analyzer-missing' }),
    ]);
    expect(calls.some((call) => call.args.includes('ls-files'))).toBe(false);
    expect(calls.find((call) => call.args.includes('HEAD'))?.options?.cwd).toBe(
      '/repo',
    );
  });

  it('blames the kill, not the base branch, when the HEAD probe is KILLED', async () => {
    // A killed probe reports exit 0, which reads as "HEAD exists" — and the
    // violation that follows from that tells the reader their `baseBranch` is
    // wrong. git never answered; say so instead.
    const { exec, calls } = fakeExec({
      'git rev-parse --verify --quiet main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet origin/main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet HEAD': {
        stdout: '',
        stderr: '',
        code: 0,
        signal: 'SIGTERM',
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'stop',
    });
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'guardrails/analyzer-failed',
        message: expect.stringContaining('SIGTERM'),
      }),
    ]);
    expect(violations[0]?.message).not.toContain('base branch');
    expect(calls.some((call) => call.args.includes('ls-files'))).toBe(false);
  });

  it('fails closed when HEAD exists but the configured base cannot resolve', async () => {
    const { exec, calls } = fakeExec({
      'git rev-parse --verify --quiet main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet origin/main^{commit}': {
        stdout: '',
        stderr: '',
        code: 1,
      },
      'git rev-parse --verify --quiet HEAD': {
        stdout: 'abc123',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'stop',
    });
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'guardrails/analyzer-failed',
        message: expect.stringContaining('base branch "main"'),
      }),
    ]);
    expect(
      calls.some(
        (call) => call.command === 'git' && call.args.includes('ls-files'),
      ),
    ).toBe(false);
  });
});

/** knip walking into a nested worktree: a second checkout of this repository
reported as dead code in THIS one, alongside one genuine finding. */
const knipWithWorktreeJson = JSON.stringify({
  issues: [
    { file: '.claude/worktrees/wt/src/dead.ts', files: [{ name: 'dead' }] },
    { file: 'src/really-dead.ts', files: [{ name: 'really-dead' }] },
  ],
});

function worktreeAwareExec(worktreeStdout: string): Exec {
  return fakeExec({
    'git worktree list --porcelain': {
      stdout: worktreeStdout,
      stderr: '',
      code: 0,
    },
    'knip --reporter json': {
      stdout: knipWithWorktreeJson,
      stderr: '',
      code: 1,
    },
  }).exec;
}

/** Distinguishes the two change sets: the branch diff names one file, the
staged diff names a different one, so which files reach the analyzers says
unambiguously which scope was used. */
function scopeExec(): { exec: Exec; calls: Call[] } {
  return fakeExec({
    'git diff --name-only --diff-filter=ACMR main': {
      stdout: 'src/branch-only.ts',
      stderr: '',
      code: 0,
    },
    'git diff --cached --name-only --diff-filter=ACMR': {
      stdout: 'src/staged.ts',
      stderr: '',
      code: 0,
    },
    'git ls-files --others --exclude-standard': {
      stdout: '',
      stderr: '',
      code: 0,
    },
  });
}

function lintedFiles(calls: Call[]): string[] {
  const eslintCall = calls.find(
    (call) => call.command === 'eslint' || call.args.includes('eslint'),
  );
  return (eslintCall?.args ?? []).filter((argument) =>
    argument.startsWith('src/'),
  );
}

describe('changed-file scope', () => {
  // The mutation tax this exists to fix: with branch scope, stryker re-mutates
  // every production file the branch has touched, on EVERY commit, so cost
  // grows monotonically along a branch. Staged scope gates what is actually
  // being committed.
  it('defaults to the branch diff', async () => {
    const { exec, calls } = scopeExec();
    await runVerify({ repoRoot: '/repo', baseBranch: 'main', exec });
    expect(lintedFiles(calls)).toEqual(['src/branch-only.ts']);
  });

  it('narrows to staged files when asked', async () => {
    const { exec, calls } = scopeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(lintedFiles(calls)).toEqual(['src/staged.ts']);
  });

  it('does not consult the base branch under staged scope', async () => {
    // Staged scope needs no merge-base, which is also why it works on an
    // unborn repository without the base-resolution dance.
    const { exec, calls } = scopeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(calls.some((call) => call.args.includes('merge-base'))).toBe(false);
    expect(
      calls.some(
        (call) =>
          call.args.includes('--diff-filter=ACMR') &&
          call.args.includes('main'),
      ),
    ).toBe(false);
  });

  it('asks git for the staged list in the repo root', async () => {
    // Asserting the exact argv and cwd: without `cwd`, git answers for
    // whatever directory the process happens to be in, which in a hook is not
    // necessarily the repository being guarded.
    const { exec, calls } = scopeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(
      calls.find(
        (call) => call.command === 'git' && call.args.includes('--cached'),
      ),
    ).toEqual({
      command: 'git',
      args: ['diff', '--cached', '--name-only', '--diff-filter=ACMR'],
      options: { cwd: '/repo' },
    });
  });

  it('lints only TypeScript files from the staged list', async () => {
    // The staged set is whatever the developer added, which routinely includes
    // markdown and JSON. Without the filter those reach eslint as targets.
    //
    // The non-TS files sit under `src/` deliberately: `lintedFiles` keeps only
    // args starting with `src/`, so a README at the repo root would be dropped
    // by the ASSERTION rather than by the code, and the filter would go
    // unobserved.
    const { exec, calls } = fakeExec({
      'git diff --cached --name-only --diff-filter=ACMR': {
        stdout: 'src/kept.ts\nsrc/notes.md\nsrc/data.json',
        stderr: '',
        code: 0,
      },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(lintedFiles(calls)).toEqual(['src/kept.ts']);
  });

  it('reports a git failure under staged scope rather than reading clean', async () => {
    // Fail closed: an unreadable index must not look like "nothing changed".
    const { exec, calls } = fakeExec({
      'git diff --cached --name-only --diff-filter=ACMR': {
        stdout: '',
        stderr: 'fatal: not a git repository',
        code: 128,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(violations.map((violation) => violation.ruleId)).toContain(
      'guardrails/analyzer-failed',
    );
    // And no analyzer ran on a fabricated file list.
    expect(calls.some((call) => call.command === 'eslint')).toBe(false);
  });

  it('judges a staged file that differs on disk when the run names working-tree files', async () => {
    // fixer-check (#287): a fixer's edits are unstaged, so the files it fixed
    // differ from the index. Named, they are judged from disk by eslint and
    // tsc rather than refused.
    const { exec, calls } = fakeExec({
      'git diff --cached --name-only --diff-filter=ACMR': {
        stdout: 'src/staged.ts',
        stderr: '',
        code: 0,
      },
      'git ls-files --modified': {
        stdout: 'src/staged.ts',
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
      profile: 'commit',
      workingTreeFiles: ['src/staged.ts'],
    });
    expect(violations.map((violation) => violation.ruleId)).not.toContain(
      'guardrails/staged-differs',
    );
    expect(lintedFiles(calls)).toEqual(['src/staged.ts']);
    expect(
      calls.some((call) => call.command === 'tsc' || call.args.includes('tsc')),
    ).toBe(true);
  });

  it('lints a named working-tree file that is not staged', async () => {
    const { exec, calls } = scopeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
      workingTreeFiles: ['src/fixed.ts'],
    });
    expect(lintedFiles(calls)).toEqual(['src/staged.ts', 'src/fixed.ts']);
  });

  it('stays silent under staged scope when git cannot be spawned', async () => {
    // A missing git is reported once by runVerify's own spawn tracker; this
    // path must not blame the index for it, nor invent a changed set.
    const { exec, calls } = fakeExec({
      'git diff --cached --name-only --diff-filter=ACMR': {
        stdout: '',
        stderr: 'spawn git ENOENT',
        code: 1,
        spawnFailed: true as const,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
    });
    expect(
      violations.filter(
        (violation) => violation.ruleId === 'guardrails/analyzer-failed',
      ),
    ).toEqual([]);
    expect(calls.some((call) => call.command === 'eslint')).toBe(false);
  });
});

/** The greenfield failure, in npm's own words: `npm i -D typescript` installs a
major no released typescript-eslint accepts. */
const npmLsInvalidJson = JSON.stringify({
  dependencies: {
    typescript: {
      // `path` comes from `--long`; the adapter reports only packages
      // physically inside the repo, so a linked dependency's foreign tree
      // cannot leak in.
      path: '/repo/node_modules/typescript',
      version: '7.0.2',
      invalid: '">=4.8.4 <6.1.0" from node_modules/typescript-eslint',
    },
  },
});

const peerOnlyAnalyzers = {
  'npm-peers': 'required',
  eslint: 'off',
  tsc: 'off',
  knip: 'off',
  'dependency-cruiser': 'off',
  stryker: 'off',
} as const;

describe('npm peer-range analyzer', () => {
  it('reports peer-range violations at the commit rung', async () => {
    const { exec } = fakeExec({
      'npm ls --json --all --long': {
        stdout: npmLsInvalidJson,
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: peerOnlyAnalyzers,
    });
    expect(violations.map((violation) => violation.ruleId)).toEqual([
      'guardrails/peer-range-violation',
    ]);
  });

  it('reports findings even though npm ls exits 0', async () => {
    // Measured: `npm ls` exits 0 on a graph it has just reported problems for.
    // Wrapping this analyzer in the usual exit-code check would read a broken
    // graph as clean, which is why it is deliberately not wrapped.
    const { exec } = fakeExec({
      'npm ls --json --all --long': {
        stdout: npmLsInvalidJson,
        stderr: '',
        code: 0,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: peerOnlyAnalyzers,
    });
    expect(violations).toHaveLength(1);
  });

  it('does NOT run at the stop rung', async () => {
    // Whole-graph, so it belongs with knip at the commit rung rather than on
    // every turn.
    const { exec, calls } = fakeExec();
    await runVerify({ repoRoot: '/repo', baseBranch: 'main', exec });
    expect(calls.some((call) => call.command === 'npm')).toBe(false);
  });

  it('stays silent when npm cannot be spawned', async () => {
    // A diagnostic, not a gate of last resort: an environment without npm on
    // PATH, or a repo on pnpm, must not manufacture a blocking violation.
    const { exec } = fakeExec({
      'npm ls --json --all --long': {
        stdout: npmLsInvalidJson,
        stderr: 'not found',
        code: 1,
        spawnFailed: true as const,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { ...peerOnlyAnalyzers, 'npm-peers': 'auto' },
    });
    expect(violations).toEqual([]);
  });

  it('blocks on an npm that was killed, which is no clean graph (#452)', async () => {
    const { exec } = fakeExec({
      'npm ls --json --all --long': {
        stdout: '',
        stderr: '',
        code: 0,
        signal: 'SIGKILL' as const,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: peerOnlyAnalyzers,
    });
    expect(violations.map((found) => found.ruleId)).toEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('npm-peers');
  });

  it('asks npm for the whole tree, in the repo root', async () => {
    const { exec, calls } = fakeExec({
      'npm ls --json --all --long': { stdout: '{}', stderr: '', code: 0 },
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: peerOnlyAnalyzers,
    });
    expect(calls.find((call) => call.command === 'npm')).toEqual({
      command: 'npm',
      args: ['ls', '--json', '--all', '--long'],
      options: { cwd: '/repo' },
    });
  });
});

describe('runVerify nested-worktree filtering', () => {
  it('drops violations inside a nested worktree and keeps the rest', async () => {
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: worktreeAwareExec(
        'worktree /repo\n\nworktree /repo/.claude/worktrees/wt\n',
      ),
      profile: 'commit',
      analyzers: {
        knip: 'required',
        eslint: 'off',
        tsc: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
      },
    });
    expect(violations.map((violation) => violation.file)).toEqual([
      'src/really-dead.ts',
    ]);
  });

  it('keeps every violation when there is no nested worktree', async () => {
    // The positive control. Without it, an implementation that dropped
    // everything under '.claude/' unconditionally would also pass above.
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: worktreeAwareExec('worktree /repo\n'),
      profile: 'commit',
      analyzers: {
        knip: 'required',
        eslint: 'off',
        tsc: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
      },
    });
    expect(violations.map((violation) => violation.file)).toEqual([
      '.claude/worktrees/wt/src/dead.ts',
      'src/really-dead.ts',
    ]);
  });
});

describe('runVerify: the dupes analyzer', () => {
  it('is off unless the repo opts in, so fallow is never spawned', async () => {
    // The default-off contract from analyzer-policy's DEFAULT_MODES, asserted
    // where it actually costs something: an `auto` default would run fallow on
    // every existing consumer's commit.
    const { exec, calls } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
    });

    expect(calls.some((call) => call.command === 'fallow')).toBe(false);
    expect(violations.map((violation) => violation.ruleId)).not.toContain(
      'fallow/code-duplication',
    );
  });

  it('runs a config-agnostic, layout-generic invocation once enabled', async () => {
    // No --config, no --mode, no --min-tokens and no path argument: the
    // adopter's own .fallowrc owns every tuning knob, and a flag here would
    // silently override the file they were told to edit.
    const { exec, calls } = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { dupes: 'required' },
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
    });

    const call = calls.find((entry) => entry.command === 'fallow');
    expect(call?.args).toEqual(['dupes', '--format', 'json', '--quiet']);
    expect(call?.options?.cwd).toBe('/repo');
  });

  it('reports every instance of a clone group touching the diff', async () => {
    const { exec } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { dupes: 'required' },
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
    });

    const clones = violations.filter(
      (violation) => violation.ruleId === 'fallow/code-duplication',
    );
    // Both sides, including src/other.ts, which the diff never touched.
    expect(clones.map((violation) => violation.file)).toEqual([
      'src/new.ts',
      'src/other.ts',
    ]);
    expect(clones[0]?.tool).toBe('dupes');
  });

  it('does NOT run at the stop profile', async () => {
    // Whole-tree discovery, so it sits at the commit rung beside knip,
    // dependency-cruiser and stryker rather than on the per-turn gate.
    const { exec, calls } = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      analyzers: { dupes: 'required' },
    });

    expect(calls.some((call) => call.command === 'fallow')).toBe(false);
  });

  it('reports a missing fallow rather than a clean duplication check', async () => {
    const missing = fakeExec({
      'fallow dupes --format json --quiet': {
        stdout: '',
        stderr: '',
        code: 1,
        spawnFailed: true as const,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: missing.exec,
      profile: 'commit',
      analyzers: { dupes: 'required' },
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
    });

    const missingViolation = violations.find(
      (violation) => violation.ruleId === 'guardrails/analyzer-missing',
    );
    expect(missingViolation?.message).toContain('fallow');
  });

  it.each([
    ['killed', { stdout: '', stderr: '', code: 0, signal: 'SIGKILL' as const }],
    ['crashed', { stdout: 'thread panicked', stderr: '', code: 101 }],
  ])(
    'blocks on a fallow that %s, which is no clean check (#452)',
    async (_how, result) => {
      const { exec } = fakeExec({
        'fallow dupes --format json --quiet': result,
      });
      const { violations } = await runVerify({
        repoRoot: '/repo',
        baseBranch: 'main',
        exec,
        profile: 'commit',
        analyzers: { dupes: 'required' },
        readFile: () => Promise.resolve(emptyStrykerReport),
        removeFile: () => Promise.resolve(),
      });
      const failed = violations.filter(
        (found) => found.ruleId === 'guardrails/analyzer-failed',
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]?.message).toContain('dupes');
    },
  );

  it('reads the report of a fallow that exits non-zero on the clones it lists', async () => {
    const { exec } = fakeExec({
      'fallow dupes --format json --quiet': {
        stdout: fallowJson,
        stderr: '',
        code: 1,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { dupes: 'required' },
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
    });
    const rules = violations.map((found) => found.ruleId);
    expect(rules).toContain('fallow/code-duplication');
    expect(rules).not.toContain('guardrails/analyzer-failed');
  });

  it('lists dupes among the known analyzer tools', () => {
    expect(ANALYZER_TOOLS).toContain('dupes');
  });

  it('hands the whole report’s clone groups to onCloneReport, once', async () => {
    const { exec } = fakeExec();
    const reports: CloneGroup[][] = [];
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { dupes: 'required' },
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
      onCloneReport: (groups) => {
        reports.push(groups);
      },
    });

    expect(reports).toEqual([
      [
        {
          lineCount: 7,
          instances: [
            { file: 'src/new.ts', start: 3, end: 9 },
            { file: 'src/other.ts', start: 18, end: 24 },
          ],
        },
      ],
    ]);
  });

  it('does not call onCloneReport when fallow printed no report', async () => {
    // "No report" is not "every group is gone": a crashed fallow must not
    // read to the clone record as a tree where every clone was resolved.
    const { exec } = fakeExec({
      'fallow dupes --format json --quiet': {
        stdout: 'thread panicked',
        stderr: '',
        code: 101,
      },
    });
    const reports: CloneGroup[][] = [];
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { dupes: 'required' },
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
      onCloneReport: (groups) => {
        reports.push(groups);
      },
    });

    expect(reports).toEqual([]);
  });

  it('does not call onCloneReport when dupes is off', async () => {
    const { exec } = fakeExec();
    const reports: CloneGroup[][] = [];
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.resolve(emptyStrykerReport),
      removeFile: () => Promise.resolve(),
      onCloneReport: (groups) => {
        reports.push(groups);
      },
    });

    expect(reports).toEqual([]);
  });
});

const complexityCommand = 'fallow health --complexity --format json --quiet';

/**
A `fallow health --complexity --format json` report. The fake exec's changed
set is `src/foo.ts` + `src/new.ts`, so a finding at `src/new.ts` is in scope
and one at `src/other.ts` is not.
*/
function complexityReport(paths: string[]): string {
  return JSON.stringify({
    kind: 'health',
    schema_version: 7,
    findings: paths.map((findingPath) => ({
      path: findingPath,
      name: 'tangled',
      line: 12,
      col: 0,
      cyclomatic: 18,
      cognitive: 16,
      line_count: 60,
      exceeded: 'cognitive',
      severity: 'moderate',
      actions: [],
    })),
    summary: { max_cyclomatic_threshold: 20, max_cognitive_threshold: 15 },
  });
}

// fallow exits 1 whenever it has any finding at all.
function complexityExec(
  result: Partial<ExecResult>,
): ReturnType<typeof fakeExec> {
  return fakeExec({
    [complexityCommand]: { stdout: '', stderr: '', code: 1, ...result },
  });
}

async function verifyComplexity(
  exec: Exec,
  profile: Rung = 'commit',
): Promise<Violation[]> {
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    profile,
    analyzers: { complexity: 'required', stryker: 'off' },
  });
  return violations;
}

function complexityFailures(violations: Violation[]): Violation[] {
  return violations.filter(
    (violation) =>
      violation.ruleId === 'guardrails/analyzer-failed' &&
      violation.message.includes('complexity'),
  );
}

describe('runVerify: the complexity analyzer', () => {
  it('is off where fallow is not declared, so fallow health is never spawned', async () => {
    const { exec, calls } = fakeExec();
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { stryker: 'off' },
      declaredProviders: new Set(),
    });

    expect(calls.some((call) => call.args[0] === 'health')).toBe(false);
  });

  it('runs unconfigured where fallow is declared, and surfaces the finding', async () => {
    // No `complexity` key at all: the provider-conditional default is what
    // turns it on, so an adopter who installed fallow gets it on upgrade.
    const { exec, calls } = complexityExec({
      stdout: complexityReport(['src/new.ts']),
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { stryker: 'off' },
      declaredProviders: new Set(['fallow']),
    });

    expect(calls.filter((call) => call.args[0] === 'health')).toHaveLength(1);
    expect(
      violations.filter((violation) => violation.tool === 'complexity'),
    ).toEqual([
      expect.objectContaining({
        ruleId: 'fallow/high-cognitive-complexity',
        file: 'src/new.ts',
      }),
    ]);
  });

  it('reports a missing fallow when declared but unresolvable, with no complexity key', async () => {
    // The `auto` default inherits auto's declared-means-asked rule: a broken
    // install is an error, never a clean gate.
    const { exec } = complexityExec({ spawnFailed: true });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { stryker: 'off' },
      declaredProviders: new Set(['fallow']),
    });

    expect(
      violations.filter(
        (violation) => violation.ruleId === 'guardrails/analyzer-missing',
      ),
    ).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('fallow'),
      }),
    ]);
  });

  it('honours an explicit off even where fallow is declared', async () => {
    const { exec, calls } = complexityExec({
      stdout: complexityReport(['src/new.ts']),
    });
    await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      analyzers: { stryker: 'off', complexity: 'off' },
      declaredProviders: new Set(['fallow']),
    });

    expect(calls.some((call) => call.args[0] === 'health')).toBe(false);
  });

  it('is never listed as silently skipped, declared or not', () => {
    // The point of the conditional default: `auto` only where fallow is
    // declared, so the auto-and-undeclared nag can never name it.
    for (const declared of [new Set<string>(), new Set(['fallow'])]) {
      expect(
        silentlySkippedAnalyzers({}, declared).map(([tool]) => tool),
      ).not.toContain('complexity');
    }
  });

  it('runs a config-agnostic, layout-generic invocation and surfaces the finding', async () => {
    // No thresholds, no --config and no paths: fallow reads the adopter's own
    // thresholds and health.ignore, so this rung and pre-push agree.
    const { exec, calls } = complexityExec({
      stdout: complexityReport(['src/new.ts']),
    });
    const violations = await verifyComplexity(exec);

    const healthCalls = calls.filter((call) => call.args[0] === 'health');
    expect(healthCalls).toHaveLength(1);
    expect(healthCalls[0]?.command).toBe('fallow');
    expect(healthCalls[0]?.args).toEqual([
      'health',
      '--complexity',
      '--format',
      'json',
      '--quiet',
    ]);
    expect(healthCalls[0]?.options?.cwd).toBe('/repo');
    expect(
      violations.filter((violation) => violation.tool === 'complexity'),
    ).toEqual([
      expect.objectContaining({
        ruleId: 'fallow/high-cognitive-complexity',
        file: 'src/new.ts',
        line: 12,
      }),
    ]);
    expect(complexityFailures(violations)).toEqual([]);
  });

  it('reads exit 1 with only out-of-diff findings as clean, not as a crash', async () => {
    const { exec } = complexityExec({
      stdout: complexityReport(['src/other.ts']),
    });
    const violations = await verifyComplexity(exec);

    expect(
      violations.filter(
        (violation) =>
          violation.tool === 'complexity' ||
          violation.message.includes('complexity'),
      ),
    ).toEqual([]);
  });

  it('reports analyzer-failed for a non-zero exit with garbage on stdout', async () => {
    const { exec } = complexityExec({ stdout: 'panic: oh no', code: 2 });

    expect(complexityFailures(await verifyComplexity(exec))).toHaveLength(1);
  });

  it('reads exit 0 with unparseable stdout as clean', async () => {
    // The conjunction, not either half: a zero exit is fallow saying it found
    // nothing, whatever it printed.
    const { exec } = complexityExec({ stdout: '', code: 0 });

    expect(complexityFailures(await verifyComplexity(exec))).toEqual([]);
  });

  it('reports analyzer-failed for a killed process even when its report parsed', async () => {
    const { exec } = complexityExec({
      stdout: complexityReport(['src/new.ts']),
      code: 0,
      signal: 'SIGKILL',
    });
    const violations = await verifyComplexity(exec);

    const failures = complexityFailures(violations);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toContain('SIGKILL');
  });

  it('reports a missing fallow rather than a clean complexity check', async () => {
    const { exec } = complexityExec({ spawnFailed: true });
    const violations = await verifyComplexity(exec);

    expect(complexityFailures(violations)).toEqual([]);
    expect(
      violations.find(
        (violation) => violation.ruleId === 'guardrails/analyzer-missing',
      )?.message,
    ).toContain('fallow');
  });

  it('does NOT run at the stop profile', async () => {
    const { exec, calls } = complexityExec({
      stdout: complexityReport(['src/new.ts']),
    });
    await verifyComplexity(exec, 'stop');

    expect(calls.some((call) => call.args[0] === 'health')).toBe(false);
  });

  it.each(['commit', 'push', 'ci'] as const)(
    'runs at the %s profile',
    async (profile) => {
      const { exec, calls } = complexityExec({
        stdout: complexityReport(['src/new.ts']),
      });
      await verifyComplexity(exec, profile);

      expect(calls.some((call) => call.args[0] === 'health')).toBe(true);
    },
  );
});

/**
#103: the sanction-integrity check runs on every local rung, because it is
file reads and costs milliseconds. Before this, a count that no longer
matched the source passed the commit gate, passed the push gate, and failed
in CI over an hour later — and the commit gate cannot catch it by design, as
`spendBudget` measures a key's occurrences in the branch DIFF while the
drift is in the FILE total.
*/
const sanctionReadSource =
  (contents: Record<string, string>) =>
  (file: string): string | undefined =>
    contents[file];

describe('runVerify sanction integrity', () => {
  const DISABLE = '// Stryker disable next-line ConditionalExpression';
  const key = `src/a.ts|mutation-suppress|${DISABLE}`;

  it('reports a declared count that no longer matches the source', async () => {
    const { exec } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readSource: sanctionReadSource({
        'guardrails.config.json': JSON.stringify({
          sanctionedSuppressions: [{ key, reason: 'r', count: 1 }],
        }),
        'src/a.ts': `${DISABLE}\nfoo();\n${DISABLE}\nbar();`,
      }),
    });
    const drift = violations.find(
      (v) => v.ruleId === 'guardrails/sanction-count-drift',
    );
    expect(drift?.file).toBe('guardrails.config.json');
    expect(drift?.message).toContain('declared 1, found 2');
  });

  it('stays silent when the counts match', async () => {
    const { exec } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readSource: sanctionReadSource({
        'guardrails.config.json': JSON.stringify({
          sanctionedSuppressions: [{ key, reason: 'r', count: 1 }],
        }),
        'src/a.ts': `${DISABLE}\nfoo();`,
      }),
    });
    expect(
      violations.some((v) => v.ruleId.startsWith('guardrails/sanction-')),
    ).toBe(false);
  });

  it('stays silent when the repo has no config at all', async () => {
    const { exec } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      readSource: sanctionReadSource({}),
    });
    expect(violations.some((v) => v.ruleId.startsWith('guardrails/'))).toBe(
      false,
    );
  });

  it('runs at the staged scope too, where the commit rung reads it', async () => {
    // The commit rung passes `changedScope: 'staged'`. The drift is a property
    // of the checked-in policy file, not of the change set, so it must not
    // depend on which scope asked.
    const { exec } = fakeExec();
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      changedScope: 'staged',
      readSource: sanctionReadSource({
        'guardrails.config.json': JSON.stringify({
          sanctionedSuppressions: [{ key, reason: 'r', count: 1 }],
        }),
        'src/a.ts': `${DISABLE}\nfoo();\n${DISABLE}\nbar();`,
      }),
    });
    expect(
      violations.some((v) => v.ruleId === 'guardrails/sanction-count-drift'),
    ).toBe(true);
  });
});

/**
#105: a failed Stryker DRY RUN is not the same failure as a crash, a bad
flag, or a version mismatch, and it must not report as one.

The distinction is the one the mutation gate exists to make. A crash is the
operator's to fix before the gate can run at all; a red dry run means the
gate ran correctly and the SUITE is the problem — frequently a flake rather
than a defect. Conflated, an agent cannot tell "your code got worse" from "a
test is unreliable".
*/
describe('stryker dry-run failure', () => {
  // Stryker's real shape: 13 config warnings, THEN the verdict. Taking the
  // head of this is why the actionable line never reached anyone.
  const dryRunOutput = [
    'WARN OptionsValidator Unknown stryker config option "//".',
    'WARN OptionsValidator Unknown stryker config option "//testRunner".',
    'WARN OptionsValidator Unknown stryker config option "//coverageAnalysis".',
    'WARN OptionsValidator Unknown stryker config option "//thresholds".',
    'WARN OptionsValidator Unknown stryker config option "//concurrency".',
    'WARN OptionsValidator Unknown stryker config option "//mutate".',
    'INFO ProjectReader Found 42 of 100 file(s) to be mutated.',
    'ERROR DryRunExecutor One or more tests failed in the initial test run:',
    '\treview claims expire holds the row for exactly the lease',
    '\t\texpected { released: 1 } to strictly equal { released: +0 }',
    '\tsafety gate rejects an unsigned payload',
    '\t\texpected true to be false',
    'ERROR Stryker There were failed tests in the initial test run.',
    'ConfigError: There were failed tests in the initial test run.',
  ].join('\n');

  const STRYKER_RUN =
    'stryker run --incremental --reporters json --mutate src/foo.ts,src/new.ts';

  const strykerFails = (): Record<string, ExecResult> => ({
    [STRYKER_RUN]: { stdout: dryRunOutput, stderr: '', code: 1 },
  });

  it('reports its own violation, not the generic analyzer failure', async () => {
    const { exec } = fakeExec(strykerFails());
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    const ids = violations.map((violation) => violation.ruleId);
    expect(ids).toContain('guardrails/stryker-dry-run-failed');
    expect(ids).not.toContain('guardrails/analyzer-failed');
  });

  it('names the tests that failed', async () => {
    // The one actionable fact, and the one that used to be truncated away.
    const { exec } = fakeExec(strykerFails());
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    const dryRun = violations.find(
      (violation) => violation.ruleId === 'guardrails/stryker-dry-run-failed',
    );
    expect(dryRun?.message).toContain(
      'review claims expire holds the row for exactly the lease',
    );
    expect(dryRun?.message).toContain(
      'safety gate rejects an unsigned payload',
    );
  });

  it('does not quote the config warnings that precede the verdict', async () => {
    const { exec } = fakeExec(strykerFails());
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    const dryRun = violations.find(
      (violation) => violation.ruleId === 'guardrails/stryker-dry-run-failed',
    );
    expect(dryRun?.message).not.toContain('OptionsValidator');
  });

  it('says the suite is red rather than guessing at the config', async () => {
    const { exec } = fakeExec(strykerFails());
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    const dryRun = violations.find(
      (violation) => violation.ruleId === 'guardrails/stryker-dry-run-failed',
    );
    expect(dryRun?.message).not.toContain('a bad config');
  });

  it('reads the marker on stderr as well as stdout', async () => {
    const { exec } = fakeExec({
      [STRYKER_RUN]: { stdout: '', stderr: dryRunOutput, code: 1 },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    expect(violations.map((violation) => violation.ruleId)).toContain(
      'guardrails/stryker-dry-run-failed',
    );
  });

  it('still reports the generic failure when the marker is absent', async () => {
    // A real crash must keep its own message; this must not swallow every
    // non-zero stryker exit.
    const { exec } = fakeExec({
      [STRYKER_RUN]: {
        stdout: 'ERROR Stryker Unexpected flag --nope',
        stderr: '',
        code: 1,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    const ids = violations.map((violation) => violation.ruleId);
    expect(ids).toContain('guardrails/analyzer-failed');
    expect(ids).not.toContain('guardrails/stryker-dry-run-failed');
  });

  it('still reports a killed run as a kill, not a dry-run failure', async () => {
    // A kill outranks this: an interrupted stryker may have printed the dry-run
    // marker on its way out, and a kill points at the environment.
    const { exec } = fakeExec({
      [STRYKER_RUN]: {
        stdout: dryRunOutput,
        stderr: '',
        code: 1,
        signal: 'SIGTERM' as const,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    const ids = violations.map((violation) => violation.ruleId);
    expect(ids).toContain('guardrails/analyzer-failed');
    expect(ids).not.toContain('guardrails/stryker-dry-run-failed');
  });
});

/**
#105, second half: when the generic failure message IS the right one, it
should quote the part of the output that says what went wrong — not the
first five lines, which for a chatty tool are its warm-up.
*/
describe('analyzer-failed output detail', () => {
  it('quotes from the first error marker rather than the head', async () => {
    const { exec } = fakeExec({
      'knip --reporter json': {
        stdout: [
          'WARN preamble one',
          'WARN preamble two',
          'WARN preamble three',
          'WARN preamble four',
          'WARN preamble five',
          'ERROR the actual diagnosis',
        ].join('\n'),
        stderr: '',
        code: 2,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    const failed = violations.find(
      (violation) =>
        violation.ruleId === 'guardrails/analyzer-failed' &&
        violation.message.startsWith('knip'),
    );
    expect(failed?.message).toContain('the actual diagnosis');
  });

  it('keeps taking the head when nothing looks like an error marker', async () => {
    // The eslint case the head-lines budget was built for: a decorative banner
    // with the actionable sentence a few lines down and no marker anywhere.
    const { exec } = fakeExec({
      'knip --reporter json': {
        stdout: [
          'Oops! Something went wrong! :(',
          '',
          'knip could not find a configuration file.',
        ].join('\n'),
        stderr: '',
        code: 2,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
    });
    const failed = violations.find(
      (violation) =>
        violation.ruleId === 'guardrails/analyzer-failed' &&
        violation.message.startsWith('knip'),
    );
    expect(failed?.message).toContain('could not find a configuration file');
  });
});

/**
#105: the error-marker window, pinned from both sides. The marker is
deliberately a convention ("a line that says error or fail") rather than any
tool's wording, so each half gets a case and a line with neither falls back
to the head.
*/
const knipFailure = async (stdout: string): Promise<string | undefined> => {
  const { exec } = fakeExec({
    'knip --reporter json': { stdout, stderr: '', code: 2 },
  });
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec,
    profile: 'commit',
  });
  return violations.find(
    (violation) =>
      violation.ruleId === 'guardrails/analyzer-failed' &&
      violation.message.startsWith('knip'),
  )?.message;
};

describe('error-marker detection', () => {
  it.each([
    ['error', 'ERROR the diagnosis'],
    ['fail', 'FAILED the diagnosis'],
  ])('starts the window at a line matching %s', async (_label, marker) => {
    const message = await knipFailure(
      ['noise one', 'noise two', 'noise three', marker].join('\n'),
    );
    expect(message).toContain('the diagnosis');
    expect(message).not.toContain('noise one');
  });

  it('falls back to the head when no line matches either', async () => {
    const message = await knipFailure(
      ['first line', 'second line', 'third line'].join('\n'),
    );
    expect(message).toContain('first line');
  });

  it('keeps the head when the tool led with the marker', async () => {
    // `-1` (no marker) and `0` (led with it) are the same start, which is why
    // the implementation is a max rather than a branch.
    const message = await knipFailure(
      ['ERROR right up front', 'then the detail'].join('\n'),
    );
    expect(message).toContain('ERROR right up front');
    expect(message).toContain('then the detail');
  });
});

/**
#105: what the dry-run violation says about WHICH tests failed — the one
fact the generic message truncated away, so each shape of it is pinned.
*/
const named = (count: number): string[] =>
  Array.from({ length: count }, (_unused, index) => `\ttest number ${index}`);

describe('stryker dry-run failing-test list', () => {
  const STRYKER_RUN_LINE =
    'stryker run --incremental --reporters json --mutate src/foo.ts,src/new.ts';

  const dryRunWith = async (
    lines: string[],
  ): Promise<Violation | undefined> => {
    const { exec } = fakeExec({
      [STRYKER_RUN_LINE]: {
        stdout: [
          'ERROR DryRunExecutor One or more tests failed in the initial test run:',
          ...lines,
          'ERROR Stryker There were failed tests in the initial test run.',
        ].join('\n'),
        stderr: '',
        code: 1,
      },
    });
    const { violations } = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec,
      profile: 'commit',
      readFile: () => Promise.reject(new Error('no report')),
    });
    return violations.find(
      (violation) => violation.ruleId === 'guardrails/stryker-dry-run-failed',
    );
  };

  it('says so plainly when stryker named no tests', async () => {
    const violation = await dryRunWith([]);
    expect(violation?.message).toContain('did not name them');
  });

  it('lists every name when there are five or fewer', async () => {
    const violation = await dryRunWith(named(5));
    expect(violation?.message).toContain('test number 4');
    expect(violation?.message).not.toContain('more.)');
  });

  it('counts the remainder when there are more than five', async () => {
    const violation = await dryRunWith(named(7));
    expect(violation?.message).toContain('test number 4');
    expect(violation?.message).not.toContain('test number 5');
    expect(violation?.message).toContain('(2 more.)');
  });

  it('is a blocking, non-fixable violation', async () => {
    // Nothing about a red suite belongs to the silent autofix class.
    const violation = await dryRunWith(named(1));
    expect(violation).toMatchObject({
      severity: 'error',
      fixable: false,
      tool: 'guardrails',
    });
  });
});
