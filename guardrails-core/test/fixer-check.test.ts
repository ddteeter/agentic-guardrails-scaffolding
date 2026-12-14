/**
 * `fixer-check` (#287): a fixer re-runs the checks behind its manifest and
 * reads what is still there and what is new, with nothing written and no
 * mutation testing. Every test runs on a fake `Exec`; no real tool is needed.
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RecordedGroup } from '../src/clone-check.js';
import type { Exec, ExecResult } from '../src/exec.js';
import { type FixerCheckReport, runFixerCheck } from '../src/fixer-check.js';
import type {
  StackConfig,
  StackContext,
  StackPack,
  TestRun,
} from '../src/packs/pack.js';
import type { Rung } from '../src/verify/analyzer-policy.js';
import { type Analyzer, stackPacks } from '../src/verify/index.js';
import type { Violation } from '../src/violation.js';
import { saveLoopAdditions, stateDirectory } from '../src/state-store.js';

let repoRoot: string;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'fixer-check-'));
});

afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

interface EslintMessage {
  file: string;
  line: number;
  ruleId: string;
  message?: string;
  severity?: 1 | 2;
}

/**
What the fake tools answer. Anything unnamed answers exit 0 and no output.
*/
interface Tools {
  staged?: readonly string[];
  modified?: readonly string[];
  eslint?: readonly EslintMessage[];
  tsc?: readonly string[];
  knip?: string;
  fallow?: string;
  git?: Readonly<Record<string, string>>;
  /**
  Tools that exit 2 having printed nothing parseable.
  */
  failing?: readonly string[];
  /**
  Tools that cannot be started.
  */
  missing?: readonly string[];
}

interface Call {
  command: string;
  args: readonly string[];
}

function ok(stdout: string): ExecResult {
  return { stdout, stderr: '', code: 0 };
}

function eslintReport(messages: readonly EslintMessage[]): string {
  return JSON.stringify(
    messages.map((message) => ({
      filePath: path.join(repoRoot, message.file),
      messages: [
        {
          ruleId: message.ruleId,
          severity: message.severity ?? 2,
          message: message.message ?? `${message.ruleId} here.`,
          line: message.line,
          column: 1,
        },
      ],
    })),
  );
}

function gitAnswer(tools: Tools, args: readonly string[]): string {
  const line = args.join(' ');
  if (line === 'diff --cached --name-only --diff-filter=ACMR') {
    return (tools.staged ?? []).join('\n');
  }
  if (line === 'ls-files --modified') {
    return (tools.modified ?? []).join('\n');
  }
  return tools.git?.[line] ?? '';
}

/**
 * A project with no references: what `tsc --showConfig` answers after a
 * clean run. Without it a clean tsc reads as a failed one (decision 19 made
 * that visible).
 */
const SHOWN_CONFIG = JSON.stringify({ compilerOptions: {} });

/**
Each analyzer's answer, by command.
*/
const TOOL_ANSWERS = new Map<
  string,
  (tools: Tools, args: readonly string[]) => string
>([
  [
    'tsc',
    (tools, args) =>
      args.includes('--showConfig')
        ? SHOWN_CONFIG
        : (tools.tsc ?? []).join('\n'),
  ],
  ['eslint', (tools) => eslintReport(tools.eslint ?? [])],
  ['knip', (tools) => tools.knip ?? ''],
  ['fallow', (tools) => tools.fallow ?? ''],
]);

function toolAnswer(
  tools: Tools,
  command: string,
  args: readonly string[],
): string {
  return TOOL_ANSWERS.get(command)?.(tools, args) ?? '';
}

function fakeExec(tools: Tools = {}): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = (command, args) => {
    calls.push({ command, args });
    if (tools.failing?.includes(command) === true) {
      return Promise.resolve({ stdout: '', stderr: '', code: 2 });
    }
    if (tools.missing?.includes(command) === true) {
      return Promise.resolve({
        stdout: '',
        stderr: '',
        code: 1,
        spawnFailed: true,
      });
    }
    return Promise.resolve(
      ok(
        command === 'git'
          ? gitAnswer(tools, args)
          : toolAnswer(tools, command, args),
      ),
    );
  };
  return { exec, calls };
}

function violation(
  file: string,
  line: number,
  ruleId: string,
  tool: string,
): Violation {
  return {
    ruleId,
    file,
    line,
    message: `${ruleId} here.`,
    severity: 'error',
    fixable: false,
    tool,
  };
}

function tscError(file: string, line: number, code = 'TS2304'): string {
  return `${file}(${String(line)},1): error ${code}: Cannot find name 'oops'.`;
}

interface Run {
  manifest: readonly Violation[];
  rung?: Rung;
  analyzers?: Record<string, 'off' | 'auto' | 'required'>;
  packs?: readonly StackPack<Analyzer>[];
  stacks?: readonly StackConfig[];
  alwaysRun?: readonly string[];
}

/**
 * The packs `runVerify` defaults to, without the TypeScript pack's test
 * runner: these tests are about the analyzers, and the covering tests (#338)
 * have their own describe, on a stub pack.
 */
function packsWithoutTests(): StackPack<Analyzer>[] {
  return stackPacks().map((pack) => {
    const copy = { ...pack };
    delete copy.runTests;
    return copy;
  });
}

async function check(run: Run, exec: Exec): Promise<FixerCheckReport> {
  return runFixerCheck({
    exec,
    repoRoot,
    baseBranch: 'main',
    rung: run.rung ?? 'commit',
    manifestId: 'session-1-commit',
    manifest: run.manifest,
    settings: {
      ...(run.analyzers !== undefined && { analyzers: run.analyzers }),
      packs: run.packs ?? packsWithoutTests(),
      ...(run.stacks !== undefined && { stacks: run.stacks }),
      declaredProviders: new Set<string>(),
    },
    resolveBin: (tool) => tool,
    ...(run.alwaysRun !== undefined && { alwaysRun: run.alwaysRun }),
  });
}

/**
Each tool spawned, once, in first-spawn order (a clean tsc asks twice).
*/
function spawned(calls: readonly Call[]): string[] {
  return [
    ...new Set(
      calls.map((call) => call.command).filter((command) => command !== 'git'),
    ),
  ];
}

function lines(violations: readonly Violation[]): string[] {
  return violations.map(
    (found) => `${found.file}:${String(found.line)} ${found.ruleId}`,
  );
}

describe('which analyzers run', () => {
  it('never spawns stryker, even for a manifest of survived mutants it requires', async () => {
    const { exec, calls } = fakeExec({ staged: ['src/a.ts'] });
    const report = await check(
      {
        manifest: [
          violation('src/a.ts', 3, 'stryker/survived', 'stryker'),
          violation('src/a.ts', 9, 'stryker/survived', 'stryker'),
        ],
        analyzers: { stryker: 'required' },
      },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc']);
    expect(report.ran).toEqual(['eslint', 'tsc']);
    expect(lines(report.notRechecked)).toEqual([
      'src/a.ts:3 stryker/survived',
      'src/a.ts:9 stryker/survived',
    ]);
  });

  it('never runs swift-mutate or stryker by name, whatever the config says', async () => {
    const runs: string[] = [];
    const { exec } = fakeExec();
    const report = await check(
      {
        manifest: [
          violation(
            'Sources/A.swift',
            3,
            'swift-mutate/survived',
            'swift-mutate',
          ),
          violation('src/a.ts', 3, 'stryker/survived', 'stryker'),
        ],
        analyzers: { 'swift-mutate': 'required', stryker: 'required' },
        packs: [
          recordingPack(['eslint', 'stryker', 'swift-mutate', 'other'], runs),
        ],
      },
      exec,
    );
    expect(runs).toEqual(['eslint']);
    expect(report.ran).toEqual(['eslint']);
  });

  it('runs tsc and eslint alone for a manifest of tsc errors, at the commit rung', async () => {
    const { exec, calls } = fakeExec({ staged: ['src/a.ts'] });
    await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc']);
  });

  it('runs knip for a manifest that names it', async () => {
    const { exec, calls } = fakeExec();
    const report = await check(
      { manifest: [violation('src/dead.ts', 1, 'knip/files', 'knip')] },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc', 'knip']);
    expect(report.ran).toEqual(['eslint', 'tsc', 'knip']);
  });

  it('runs npm-peers for an npm finding, and counts the finding as re-checked', async () => {
    // npm-peers files its findings as `tool: 'npm'`, the binary it runs.
    const runs: string[] = [];
    const peer = violation('package.json', 1, 'npm/invalid-peer', 'npm');
    const pack = recordingPack(['eslint', 'npm-peers'], runs);
    const { exec } = fakeExec();
    const report = await check(
      {
        manifest: [peer],
        packs: [
          {
            ...pack,
            analyzers: pack.analyzers.map((analyzer) =>
              analyzer.tool === 'npm-peers'
                ? {
                    ...analyzer,
                    run: () => {
                      runs.push('npm-peers');
                      return Promise.resolve([peer]);
                    },
                  }
                : analyzer,
            ),
          },
        ],
      },
      exec,
    );
    expect(runs).toEqual(['eslint', 'npm-peers']);
    expect(report.notRechecked).toEqual([]);
    expect(lines(report.stillThere)).toEqual([
      'package.json:1 npm/invalid-peer',
    ]);
  });

  it('keeps a manifest tool the repository turned off, off', async () => {
    const { exec, calls } = fakeExec();
    await check(
      {
        manifest: [violation('src/dead.ts', 1, 'knip/files', 'knip')],
        analyzers: { knip: 'off' },
      },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc']);
  });

  it('skips a tool below its rung, and does not count its findings as resolved', async () => {
    const { exec, calls } = fakeExec();
    const report = await check(
      {
        manifest: [violation('src/dead.ts', 1, 'knip/files', 'knip')],
        rung: 'stop',
      },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc']);
    expect(lines(report.notRechecked)).toEqual(['src/dead.ts:1 knip/files']);
  });

  it('runs dupes when a clone record exists for the manifest', async () => {
    writeRecord([group(false)]);
    const { exec, calls } = fakeExec({ fallow: fallowReport([]) });
    await check(
      {
        manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')],
        analyzers: { dupes: 'auto' },
      },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc', 'fallow']);
  });

  it('does not run dupes when no clone record exists', async () => {
    const { exec, calls } = fakeExec({ fallow: fallowReport([]) });
    await check(
      {
        manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')],
        analyzers: { dupes: 'auto' },
      },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc']);
  });
});

function nothing(): undefined {
  return;
}

function nobody(): () => undefined {
  return nothing;
}

/**
A pack whose analyzers record each run; every file counts as source.
*/
function recordingPack(
  tools: readonly string[],
  runs: string[],
  files: string[][] = [],
): StackPack<Analyzer> {
  return {
    id: 'typescript',
    isSourceFile: () => true,
    isTestFile: () => false,
    isConfigFile: () => false,
    analyzers: tools.map((tool) => ({
      tool,
      provider: tool,
      minRung: 'stop',
      scope: 'changed-files',
      run: (_options, _resolveBin, changed) => {
        runs.push(tool);
        files.push(changed);
        return Promise.resolve([]);
      },
    })),
    isProviderDeclared: () => false,
    installHint: (provider) => provider,
    autofix: () => Promise.resolve(),
    ownerOf: nobody,
    coveringTests: nobody,
  };
}

function didAskIndex(calls: readonly Call[]): boolean {
  return calls.some((call) => call.args.includes('--cached'));
}

describe('the change set', () => {
  it('is the staged files plus the manifest files and their related tests, and nothing else', async () => {
    const runs: string[] = [];
    const files: string[][] = [];
    const { exec } = fakeExec({ staged: ['src/staged.ts'] });
    await check(
      {
        manifest: [
          {
            ...violation('src/a.ts', 2, 'TS2304', 'eslint'),
            relatedTests: ['test/a.test.ts'],
          },
          violation('src/a.ts', 5, 'TS2304', 'eslint'),
        ],
        packs: [recordingPack(['eslint'], runs, files)],
      },
      exec,
    );
    expect(files).toEqual([['src/staged.ts', 'src/a.ts', 'test/a.test.ts']]);
  });

  it('is judged from disk at the commit rung, when a staged file was edited since', async () => {
    const { exec, calls } = fakeExec({
      staged: ['src/a.ts'],
      modified: ['src/a.ts'],
      eslint: [{ file: 'src/a.ts', line: 4, ruleId: 'no-console' }],
    });
    const report = await check(
      { manifest: [violation('src/a.ts', 4, 'no-console', 'eslint')] },
      exec,
    );
    expect(spawned(calls)).toEqual(['eslint', 'tsc']);
    expect(lines(report.stillThere)).toEqual(['src/a.ts:4 no-console']);
    expect(calls.map((call) => call.args.join(' '))).not.toContain(
      'ls-files --modified',
    );
  });

  it('reads the index at the commit rung and the branch at the others', async () => {
    const commit = fakeExec();
    await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      commit.exec,
    );
    const stop = fakeExec();
    await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')], rung: 'stop' },
      stop.exec,
    );
    expect(didAskIndex(commit.calls)).toBe(true);
    expect(didAskIndex(stop.calls)).toBe(false);
  });
});

describe('the split', () => {
  it('keeps an unfixed finding as still there, and a resolved one out of both lists', async () => {
    const { exec } = fakeExec({ tsc: [tscError('src/a.ts', 2)] });
    const report = await check(
      {
        manifest: [
          violation('src/a.ts', 2, 'TS2304', 'tsc'),
          violation('src/b.ts', 7, 'TS2304', 'tsc'),
        ],
      },
      exec,
    );
    expect(lines(report.stillThere)).toEqual(['src/a.ts:2 TS2304']);
    expect(report.introduced).toEqual([]);
  });

  it('lists a new error in a manifest file as new, and hides one outside the manifest', async () => {
    const { exec } = fakeExec({
      tsc: [
        tscError('src/a.ts', 2),
        tscError('src/a.ts', 8, 'TS2322'),
        tscError('src/elsewhere.ts', 1, 'TS2322'),
      ],
    });
    const report = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    expect(lines(report.stillThere)).toEqual(['src/a.ts:2 TS2304']);
    expect(lines(report.introduced)).toEqual(['src/a.ts:8 TS2322']);
    expect(report.text).not.toContain('src/elsewhere.ts');
  });

  it('keys by file and rule, so a finding that moved is still there, not new', async () => {
    const { exec } = fakeExec({ tsc: [tscError('src/a.ts', 12)] });
    const report = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    expect(lines(report.stillThere)).toEqual(['src/a.ts:12 TS2304']);
    expect(report.introduced).toEqual([]);
  });

  it('counts a second finding of the same file and rule as new, keeping the unmoved one as still there', async () => {
    const { exec } = fakeExec({
      tsc: [tscError('src/a.ts', 9), tscError('src/a.ts', 2)],
    });
    const report = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    expect(lines(report.stillThere)).toEqual(['src/a.ts:2 TS2304']);
    expect(lines(report.introduced)).toEqual(['src/a.ts:9 TS2304']);
  });

  it('keeps as many of a file and rule as the manifest held, and lists the surplus as new', async () => {
    const { exec } = fakeExec({
      tsc: [
        tscError('src/a.ts', 2),
        tscError('src/a.ts', 9),
        tscError('src/a.ts', 10),
      ],
    });
    const report = await check(
      {
        manifest: [
          violation('src/a.ts', 2, 'TS2304', 'tsc'),
          violation('src/a.ts', 5, 'TS2304', 'tsc'),
        ],
      },
      exec,
    );
    expect(lines(report.stillThere)).toEqual([
      'src/a.ts:2 TS2304',
      'src/a.ts:9 TS2304',
    ]);
    expect(lines(report.introduced)).toEqual(['src/a.ts:10 TS2304']);
  });

  it('does not let a finding whose tool did not run absorb a current finding of the same file and rule', async () => {
    const { exec } = fakeExec({ tsc: [tscError('src/a.ts', 2)] });
    const report = await check(
      {
        manifest: [violation('src/a.ts', 2, 'TS2304', 'stryker')],
      },
      exec,
    );
    expect(lines(report.introduced)).toEqual(['src/a.ts:2 TS2304']);
    expect(report.stillThere).toEqual([]);
    expect(lines(report.notRechecked)).toEqual(['src/a.ts:2 TS2304']);
  });

  it('leaves warnings out of both lists', async () => {
    const { exec } = fakeExec({
      eslint: [
        { file: 'src/a.ts', line: 4, ruleId: 'no-console', severity: 1 },
      ],
    });
    const report = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    expect(report.introduced).toEqual([]);
    expect(report.stillThere).toEqual([]);
  });

  it('never shows a finding whose tool did not run as resolved', async () => {
    const { exec } = fakeExec();
    const report = await check(
      {
        manifest: [
          violation('src/a.ts', 3, 'stryker/survived', 'stryker'),
          violation(
            'src/a.ts',
            4,
            'guardrails/added-suppression',
            'guardrails',
          ),
          violation('src/a.ts', 5, 'stryker/survived', 'stryker'),
        ],
      },
      exec,
    );
    expect(report.stillThere).toEqual([]);
    expect(report.introduced).toEqual([]);
    expect(report.text).toContain(
      'not re-checked here: stryker/survived ×2, guardrails/added-suppression ×1' +
        " — the gate's re-verify decides those",
    );
  });
});

describe('the text', () => {
  it('names the tools, then each list in the verify line shape', async () => {
    const { exec } = fakeExec({
      tsc: [tscError('src/a.ts', 2), tscError('src/a.ts', 8, 'TS2322')],
    });
    const report = await check(
      {
        manifest: [
          violation('src/a.ts', 2, 'TS2304', 'tsc'),
          violation('src/a.ts', 6, 'stryker/survived', 'stryker'),
        ],
      },
      exec,
    );
    expect(report.text).toBe(
      [
        'guardrails fixer-check: ran eslint, tsc',
        'still there (1):',
        "  src/a.ts:2 [TS2304] Cannot find name 'oops'. (tsc)",
        'new since the manifest (1):',
        "  src/a.ts:8 [TS2322] Cannot find name 'oops'. (tsc)",
        "not re-checked here: stryker/survived ×1 — the gate's re-verify decides those",
        '',
      ].join('\n'),
    );
  });

  it('prints empty lists with their counts and no not-re-checked line when all ran', async () => {
    const { exec } = fakeExec();
    const report = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    expect(report.text).toBe(
      [
        'guardrails fixer-check: ran eslint, tsc',
        'still there (0):',
        'new since the manifest (0):',
        '',
      ].join('\n'),
    );
  });

  it('shows fifteen lines of a list, then how many more', async () => {
    const tsc = Array.from({ length: 17 }, (_, index) =>
      tscError('src/a.ts', index + 1),
    );
    const { exec } = fakeExec({ tsc });
    const report = await check(
      {
        manifest: Array.from({ length: 17 }, (_, index) =>
          violation('src/a.ts', index + 1, 'TS2304', 'tsc'),
        ),
      },
      exec,
    );
    const shown = report.text.split('\n');
    expect(report.stillThere).toHaveLength(17);
    expect(shown[1]).toBe('still there (17):');
    expect(shown[16]).toContain('src/a.ts:15 [TS2304]');
    expect(shown[17]).toBe('  +2 more');
    expect(shown[18]).toBe('new since the manifest (0):');
  });

  it('prints all fifteen of a list of fifteen, with no more line', async () => {
    const tsc = Array.from({ length: 15 }, (_, index) =>
      tscError('src/a.ts', index + 1),
    );
    const { exec } = fakeExec({ tsc });
    const report = await check(
      {
        manifest: Array.from({ length: 15 }, (_, index) =>
          violation('src/a.ts', index + 1, 'TS2304', 'tsc'),
        ),
      },
      exec,
    );
    expect(report.text).not.toContain('more');
    expect(report.text.split('\n', 18)[17]).toBe('new since the manifest (0):');
  });

  it('cuts a long message at 200 characters', async () => {
    const long = 'x'.repeat(250);
    const exact = 'y'.repeat(200);
    const { exec } = fakeExec({
      eslint: [
        { file: 'src/a.ts', line: 1, ruleId: 'no-console', message: long },
        { file: 'src/a.ts', line: 2, ruleId: 'no-alert', message: exact },
      ],
    });
    const report = await check(
      {
        manifest: [
          violation('src/a.ts', 1, 'no-console', 'eslint'),
          violation('src/a.ts', 2, 'no-alert', 'eslint'),
        ],
      },
      exec,
    );
    expect(report.text).toContain(
      `  src/a.ts:1 [no-console] ${'x'.repeat(200)}… (eslint)\n`,
    );
    expect(report.text).toContain(
      `  src/a.ts:2 [no-alert] ${exact} (eslint)\n`,
    );
  });

  it('prints a question mark for a finding with no line', async () => {
    const { exec } = fakeExec({
      knip: JSON.stringify({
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
      }),
    });
    const report = await check(
      { manifest: [violation('src/dead.ts', 1, 'knip/files', 'knip')] },
      exec,
    );
    expect(report.text).toContain('  src/dead.ts:? [knip/files]');
  });

  it('says nothing about being done or about another command to run', async () => {
    const { exec } = fakeExec();
    const report = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    expect(report.text).not.toMatch(/done|push|ship|guardrails gate/i);
  });
});

// Ten lines; the copy is lines 3-8.
const SOURCE = [
  "import { log } from './log.js';",
  '',
  'export function total(items) {',
  '  let sum = 0;',
  '  for (const item of items) {',
  '    sum += item.price;',
  '  }',
  '  return sum;',
  '}',
  '',
].join('\n');

// b.ts with lines 5 and 6 rewritten in place: a one-sided reshape.
const RESHAPED = SOURCE.replace(
  '  for (const item of items) {\n    sum += item.price;\n  }',
  '  for (const entry of items) {\n    sum = sum + entry.price;\n  }',
);

function group(isReported: boolean): RecordedGroup {
  return {
    lineCount: 6,
    isReported,
    instances: [
      { file: 'src/a.ts', start: 3, end: 8, blob: 'aaa' },
      { file: 'src/b.ts', start: 3, end: 8, blob: 'bbb' },
    ],
  };
}

function recordFile(): string {
  return path.join(
    repoRoot,
    '.guardrails',
    'state',
    'session-1-commit.clones.json',
  );
}

function writeRecord(groups: readonly RecordedGroup[]): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true });
  writeFileSync(recordFile(), `${JSON.stringify(groups, null, 2)}\n`);
}

function fallowReport(
  groups: readonly { file: string; start: number }[][],
): string {
  return JSON.stringify({
    kind: 'dupes',
    schema_version: 7,
    clone_groups: groups.map((instances) => ({
      line_count: 6,
      instances: instances.map((instance) => ({
        file: instance.file,
        start_line: instance.start,
      })),
    })),
    stats: { duplication_percentage: 0 },
  });
}

/**
Both copies on disk; a.ts as recorded, b.ts reshaped; fallow reports no group.
*/
function reshapedTree(): Tools {
  mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'src', 'a.ts'), SOURCE);
  writeFileSync(path.join(repoRoot, 'src', 'b.ts'), RESHAPED);
  return {
    fallow: fallowReport([]),
    git: {
      'hash-object -w -- src/a.ts': 'aaa\n',
      'hash-object -w -- src/b.ts': 'bbb2\n',
      'diff --no-color --no-ext-diff -U0 bbb bbb2':
        '@@ -5,2 +5,2 @@\n-x\n-y\n+x\n+y\n',
      'cat-file -p bbb': SOURCE,
    },
  };
}

const DUPLICATION_MANIFEST: readonly Violation[] = [
  violation('src/a.ts', 3, 'fallow/code-duplication', 'dupes'),
  violation('src/b.ts', 3, 'fallow/code-duplication', 'dupes'),
];

describe('the clone evidence check', () => {
  it.each([false, true])(
    'reports a reshaped copy as new, and leaves a record that said isReported: %s as it was',
    async (isReported) => {
      writeRecord([group(isReported)]);
      const before = readFileSync(recordFile());
      const { exec } = fakeExec(reshapedTree());
      const report = await check(
        { manifest: DUPLICATION_MANIFEST, analyzers: { dupes: 'auto' } },
        exec,
      );
      expect(lines(report.introduced)).toEqual([
        'src/a.ts:3 guardrails/clone-reshaped',
        'src/b.ts:3 guardrails/clone-reshaped',
      ]);
      expect(report.stillThere).toEqual([]);
      expect(readFileSync(recordFile())).toEqual(before);
    },
  );

  it('checks nothing and fails nothing when dupes printed no report', async () => {
    writeRecord([group(false)]);
    const tree = reshapedTree();
    const { exec, calls } = fakeExec({ ...tree, fallow: 'not json' });
    const report = await check(
      { manifest: DUPLICATION_MANIFEST, analyzers: { dupes: 'auto' } },
      exec,
    );
    expect(report.introduced).toEqual([]);
    expect(
      calls.some((call) => call.args.join(' ').startsWith('hash-object')),
    ).toBe(false);
  });
});

/**
 * What the refactorer added under the add-only grant (#287), as the loop's
 * record beside the manifest holds it.
 */
function recordAdditions(additions: {
  created?: string[];
  addedTo?: string[];
  isClosed?: boolean;
}): void {
  saveLoopAdditions(stateDirectory(repoRoot), 'session-1-commit', {
    created: additions.created ?? [],
    addedTo: additions.addedTo ?? [],
    isClosed: additions.isClosed ?? false,
  });
}

const CLONE_MANIFEST = [
  violation('src/a.ts', 1, 'fallow/code-duplication', 'dupes'),
  violation('src/b.ts', 1, 'fallow/code-duplication', 'dupes'),
];

describe('the files a refactorer added (#287)', () => {
  it('lists a new error in a created file as new since the manifest', async () => {
    recordAdditions({ created: ['src/shared.ts'] });
    const { exec } = fakeExec({ tsc: [tscError('src/shared.ts', 3)] });

    const report = await check({ manifest: CLONE_MANIFEST }, exec);

    expect(lines(report.introduced)).toEqual(['src/shared.ts:3 TS2304']);
  });

  it('lists a new error in a file it added lines to', async () => {
    recordAdditions({ addedTo: ['src/util.ts'] });
    const { exec } = fakeExec({ tsc: [tscError('src/util.ts', 7)] });

    const report = await check({ manifest: CLONE_MANIFEST }, exec);

    expect(lines(report.introduced)).toEqual(['src/util.ts:7 TS2304']);
  });

  it('still hides an error in a file it did not touch', async () => {
    recordAdditions({ created: ['src/shared.ts'] });
    const { exec } = fakeExec({ tsc: [tscError('src/other.ts', 3)] });

    const report = await check({ manifest: CLONE_MANIFEST }, exec);

    expect(report.introduced).toEqual([]);
    expect(report.text).not.toContain('src/other.ts');
  });

  it('judges the added files as they are on disk', async () => {
    recordAdditions({ created: ['src/shared.ts'], addedTo: ['src/util.ts'] });
    const runs: string[] = [];
    const files: string[][] = [];
    const { exec } = fakeExec();

    await check(
      {
        manifest: CLONE_MANIFEST,
        packs: [recordingPack(['eslint'], runs, files)],
      },
      exec,
    );

    expect(files).toEqual([
      ['src/a.ts', 'src/b.ts', 'src/shared.ts', 'src/util.ts'],
    ]);
  });

  it('runs knip and dependency-cruiser once the loop has added a file', async () => {
    recordAdditions({ created: ['src/shared.ts'] });
    const runs: string[] = [];
    const { exec } = fakeExec();

    const report = await check(
      {
        manifest: CLONE_MANIFEST,
        packs: [
          recordingPack(
            ['eslint', 'tsc', 'knip', 'dependency-cruiser', 'stryker'],
            runs,
          ),
        ],
        analyzers: { stryker: 'required' },
      },
      exec,
    );

    expect(runs).toEqual(['eslint', 'tsc', 'knip', 'dependency-cruiser']);
    expect(report.ran).toEqual(runs);
  });

  it('keeps knip and dependency-cruiser at the modes the repository set', async () => {
    recordAdditions({ addedTo: ['src/util.ts'] });
    const runs: string[] = [];
    const { exec } = fakeExec();

    await check(
      {
        manifest: CLONE_MANIFEST,
        packs: [recordingPack(['eslint', 'knip', 'dependency-cruiser'], runs)],
        analyzers: { knip: 'off' },
      },
      exec,
    );

    expect(runs).toEqual(['eslint', 'dependency-cruiser']);
  });

  it.each([
    ['no record', undefined],
    ['a record of nothing', {}],
    ['a closed record', { created: ['src/shared.ts'], isClosed: true }],
  ])(
    'runs neither when the loop added nothing: %s',
    async (_label, additions) => {
      if (additions !== undefined) {
        recordAdditions(additions);
      }
      const runs: string[] = [];
      const { exec } = fakeExec();

      await check(
        {
          manifest: CLONE_MANIFEST,
          packs: [
            recordingPack(['eslint', 'knip', 'dependency-cruiser'], runs),
          ],
        },
        exec,
      );

      expect(runs).toEqual(['eslint']);
    },
  );

  it('never spawns stryker, with a record or without', async () => {
    recordAdditions({ created: ['src/shared.ts'] });
    const { exec, calls } = fakeExec();

    await check(
      { manifest: CLONE_MANIFEST, analyzers: { stryker: 'required' } },
      exec,
    );

    expect(spawned(calls)).not.toContain('stryker');
    expect(spawned(calls)).toContain('knip');
  });
});

describe('an analyzer that did not report (#287, decision 19)', () => {
  it('prints it as failed before both lists, which stay empty, and fails the check', async () => {
    const { exec } = fakeExec({ failing: ['knip'] });

    const report = await check(
      { manifest: [violation('src/dead.ts', 1, 'knip/files', 'knip')] },
      exec,
    );

    expect(report.stillThere).toEqual([]);
    expect(report.introduced).toEqual([]);
    expect(report.text.split('\n').slice(0, 4)).toEqual([
      'guardrails fixer-check: ran eslint, tsc, knip',
      'analyzer failed: knip exited with code 2 and produced no parseable ' +
        'violations — it either did not complete cleanly (a bad config, a ' +
        'crash, an unexpected flag) or reported only issue kinds this ' +
        'adapter does not map. A …',
      'still there (0):',
      'new since the manifest (0):',
    ]);
    expect(report.isPassed).toBe(false);
  });

  it('prints one line per failed analyzer, whatever files the manifest names', async () => {
    const { exec } = fakeExec({ failing: ['tsc', 'knip'] });

    const report = await check(
      { manifest: [violation('src/dead.ts', 1, 'knip/files', 'knip')] },
      exec,
    );

    const failed = report.text
      .split('\n')
      .filter((line) => line.startsWith('analyzer failed: '));
    expect(failed.map((line) => line.split(' ', 3)[2])).toEqual([
      'tsc',
      'knip',
    ]);
    expect(report.isPassed).toBe(false);
  });

  it('prints a required analyzer that could not be started', async () => {
    const { exec } = fakeExec({ missing: ['knip'] });

    const report = await check(
      {
        manifest: [violation('src/dead.ts', 1, 'knip/files', 'knip')],
        analyzers: { knip: 'required' },
      },
      exec,
    );

    expect(report.text).toContain(
      '\nanalyzer failed: knip could not be started — it is not installed',
    );
    expect(report.isPassed).toBe(false);
  });

  it('prints no failed line on a clean run, which passes', async () => {
    const { exec } = fakeExec();

    const report = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );

    expect(report.text).not.toContain('analyzer failed');
    expect(report.isPassed).toBe(true);
  });

  it('fails a check that found something, with no analyzer failing', async () => {
    const { exec } = fakeExec({ tsc: [tscError('src/a.ts', 2)] });

    const still = await check(
      { manifest: [violation('src/a.ts', 2, 'TS2304', 'tsc')] },
      exec,
    );
    const added = await check(
      { manifest: [violation('src/a.ts', 9, 'no-console', 'eslint')] },
      exec,
    );

    expect(still.isPassed).toBe(false);
    expect(added.isPassed).toBe(false);
  });
});

interface TestingPackOptions {
  /**
   * The tests that import each source file. Absent: there is no import graph
   * to ask (no TypeScript), so no file's tests are worked out.
   */
  graph?: Readonly<Record<string, readonly string[]>>;
  /**
  Files whose tests are not worked out, though there is a graph.
  */
  unresolved?: readonly string[];
  /**
  What the run answers. Absent: every file it was handed ran, and passed.
  */
  outcome?: TestRun;
  /**
  Called inside the one analyzer's run, which waits for it.
  */
  duringVerify?: () => Promise<void>;
  /**
  Called when the tests are asked to run.
  */
  onRun?: () => void;
}

interface TestingPack {
  pack: StackPack<Analyzer>;
  /**
  The files and budget of each test run, in call order.
  */
  runs: { files: readonly string[]; budgetMs: number }[];
  /**
  The context each covering-tests lookup was bound to.
  */
  bound: StackContext[];
}

/**
 * A pack with one analyzer (eslint, which finds nothing) and a test runner
 * that records what it was asked to run. A file is a test when its name has
 * `.test.` in it.
 */
function testingPack(options: TestingPackOptions = {}): TestingPack {
  const runs: TestingPack['runs'] = [];
  const bound: StackContext[] = [];
  const { graph, unresolved = [] } = options;
  const pack = recordingPack(['eslint'], []);
  const testsOf = (file: string): readonly string[] | undefined =>
    graph === undefined || unresolved.includes(file)
      ? undefined
      : (graph[file] ?? []);
  return {
    runs,
    bound,
    pack: {
      ...pack,
      isTestFile: (file) => file.includes('.test.'),
      analyzers: pack.analyzers.map((analyzer) => ({
        ...analyzer,
        run: async () => {
          await options.duringVerify?.();
          return [];
        },
      })),
      coveringTests: (context) => {
        bound.push(context);
        return testsOf;
      },
      runTests: (_run, files, budgetMs) => {
        options.onRun?.();
        runs.push({ files, budgetMs });
        return Promise.resolve(
          options.outcome ?? {
            outcome: 'ran',
            tool: 'vitest',
            files: files.length,
            failures: [],
          },
        );
      },
    },
  };
}

function testFilesRun(testing: TestingPack): (readonly string[])[] {
  return testing.runs.map((run) => run.files);
}

function stack(root: string): StackConfig {
  return {
    pack: 'typescript',
    root,
    exclude: [],
    wholeProjectTrigger: 'always',
    debugTargets: [],
  };
}

const SUM_MANIFEST = [violation('src/sum.ts', 2, 'no-console', 'eslint')];

describe('the covering tests (#338)', () => {
  it('fails the check on a failing test that covers a manifest file, and lists it', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
      outcome: {
        outcome: 'ran',
        tool: 'vitest',
        files: 1,
        failures: [
          {
            file: 'test/sum.test.ts',
            name: 'sum › adds',
            message: 'expected 3 to be 4',
          },
          { file: 'test/sum.test.ts', message: 'Cannot find module' },
        ],
      },
    });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(testFilesRun(testing)).toEqual([['test/sum.test.ts']]);
    expect(report.text).toContain(
      [
        'tests failing (2):',
        '  test/sum.test.ts › sum › adds: expected 3 to be 4',
        '  test/sum.test.ts: Cannot find module',
        '',
      ].join('\n'),
    );
    expect(report.stillThere).toEqual([]);
    expect(report.introduced).toEqual([]);
    expect(report.isPassed).toBe(false);
  });

  it('shows fifteen failing tests, then how many more', async () => {
    const failures = Array.from({ length: 16 }, (_, index) => ({
      file: 'test/sum.test.ts',
      name: `case ${String(index + 1)}`,
      message: 'x'.repeat(250),
    }));
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
      outcome: { outcome: 'ran', tool: 'vitest', files: 1, failures },
    });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    const shown = report.text.split('\n');
    const heading = shown.indexOf('tests failing (16):');
    expect(shown[heading + 1]).toBe(
      `  test/sum.test.ts › case 1: ${'x'.repeat(200)}…`,
    );
    expect(shown[heading + 15]).toContain('case 15:');
    expect(shown[heading + 16]).toBe('  +1 more');
  });

  it('runs a test file the loop created, and the tests importing a source file it created', async () => {
    recordAdditions({ created: ['test/shared.test.ts', 'src/shared.ts'] });
    const testing = testingPack({
      graph: { 'src/shared.ts': ['test/user.test.ts', 'test/a.test.ts'] },
    });

    await check(
      { manifest: CLONE_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(testFilesRun(testing)).toEqual([
      ['test/a.test.ts', 'test/shared.test.ts', 'test/user.test.ts'],
    ]);
  });

  it('runs a test file the manifest names, once, however many findings name it', async () => {
    const testing = testingPack({ graph: {} });

    await check(
      {
        manifest: [
          violation('test/sum.test.ts', 3, 'vitest/expect-expect', 'eslint'),
          violation('test/sum.test.ts', 9, 'vitest/expect-expect', 'eslint'),
        ],
        packs: [testing.pack],
      },
      fakeExec().exec,
    );

    expect(testFilesRun(testing)).toEqual([['test/sum.test.ts']]);
  });

  it('names the runner and how many test files ran in the header when they pass, and passes', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts', 'test/total.test.ts'] },
    });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(report.text).toBe(
      [
        'guardrails fixer-check: ran eslint, vitest (2 test files)',
        'still there (0):',
        'new since the manifest (0):',
        '',
      ].join('\n'),
    );
    expect(report.isPassed).toBe(true);
  });

  it('says "test file" of one', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
    });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(report.text.split('\n', 1)[0]).toBe(
      'guardrails fixer-check: ran eslint, vitest (1 test file)',
    );
  });

  it('gives the run a 75 second budget', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
    });

    await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(testing.runs.map((run) => run.budgetMs)).toEqual([75_000]);
  });

  it('fails the check as an analyzer that gave no verdict when the budget stopped the run', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
      outcome: { outcome: 'no-verdict', message: 'vitest was stopped.' },
    });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(report.text.split('\n').slice(0, 2)).toEqual([
      'guardrails fixer-check: ran eslint',
      'analyzer failed: vitest was stopped.',
    ]);
    expect(report.isPassed).toBe(false);
  });

  it('says why no test ran, and passes, when there is no import graph to ask', async () => {
    const testing = testingPack();

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(testing.runs).toEqual([]);
    expect(report.text).toContain(
      '\ntests not run: which tests cover the changed files could not be ' +
        'worked out (no TypeScript to read their imports with)\n',
    );
    expect(report.isPassed).toBe(true);
  });

  it('says why no test ran, and passes, when no test covers the files', async () => {
    const testing = testingPack({ graph: {} });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(testing.runs).toEqual([]);
    expect(report.text).toContain(
      '\ntests not run: no test file imports the changed files, directly or ' +
        'through one module\n',
    );
    expect(report.isPassed).toBe(true);
  });

  it('runs none of 41 test files, and says so', async () => {
    const many = Array.from(
      { length: 41 },
      (_, index) => `test/t${String(index)}.test.ts`,
    );
    const testing = testingPack({ graph: { 'src/sum.ts': many } });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(testing.runs).toEqual([]);
    expect(report.text).toContain(
      '\ntests not run: 41 test files cover the changed files, more than ' +
        'the 40 a check runs\n',
    );
    expect(report.isPassed).toBe(true);
  });

  it('runs all of 40 test files', async () => {
    const many = Array.from(
      { length: 40 },
      (_, index) => `test/t${String(index)}.test.ts`,
    );
    const testing = testingPack({ graph: { 'src/sum.ts': many } });

    await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(testing.runs.map((run) => run.files.length)).toEqual([40]);
  });

  it('passes on what the runner says of a run it did not make', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
      outcome: { outcome: 'not-run', reason: 'vitest is not installed' },
    });

    const report = await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(report.text).toContain('\ntests not run: vitest is not installed\n');
    expect(report.isPassed).toBe(true);
  });

  it('starts the tests before the analyzers finish', async () => {
    let isStarted = false;
    let wasStartedDuringVerify = false;
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
      duringVerify: async () => {
        // Give a run started alongside a turn of the event loop to begin.
        await new Promise((resolve) => setTimeout(resolve, 10));
        wasStartedDuringVerify = isStarted;
      },
      onRun: () => {
        isStarted = true;
      },
    });

    await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack] },
      fakeExec().exec,
    );

    expect(wasStartedDuringVerify).toBe(true);
  });

  it("runs each stack's tests on their own, none for a stack with none, and none for a file in no stack", async () => {
    const testing = testingPack({
      graph: {
        'web/sum.ts': ['web/test/sum.test.ts'],
        'api/total.ts': ['api/test/total.test.ts'],
      },
    });

    const report = await check(
      {
        manifest: [
          violation('web/sum.ts', 1, 'no-console', 'eslint'),
          violation('api/total.ts', 1, 'no-console', 'eslint'),
          violation('docs/none.ts', 1, 'no-console', 'eslint'),
          violation('app/empty.ts', 1, 'no-console', 'eslint'),
          violation('ios/App.swift', 1, 'swiftlint/x', 'eslint'),
        ],
        packs: [testing.pack],
        stacks: [
          stack('web'),
          stack('api'),
          stack('app'),
          { ...stack('ios'), pack: 'swift' },
        ],
      },
      fakeExec().exec,
    );

    // One lookup per stack, bound to that stack; none for the Swift stack,
    // whose pack this run does not have.
    expect(testing.bound).toEqual([
      { repoRoot, stack: stack('web') },
      { repoRoot, stack: stack('api') },
      { repoRoot, stack: stack('app') },
    ]);

    expect(testFilesRun(testing)).toEqual([
      ['web/test/sum.test.ts'],
      ['api/test/total.test.ts'],
    ]);
    // The analyzers are named once for each stack they ran in.
    expect(report.text.split('\n', 1)[0]).toMatch(
      /, eslint, vitest \(1 test file\), vitest \(1 test file\)$/,
    );
  });

  it('says the lookup could not be worked out when one stack could not, though another found none', async () => {
    const testing = testingPack({ graph: {}, unresolved: ['api/total.ts'] });

    const report = await check(
      {
        manifest: [
          violation('web/sum.ts', 1, 'no-console', 'eslint'),
          violation('api/total.ts', 1, 'no-console', 'eslint'),
        ],
        packs: [testing.pack],
        stacks: [stack('web'), stack('api')],
      },
      fakeExec().exec,
    );

    expect(report.text).toContain(
      '\ntests not run: which tests cover the changed files could not be ' +
        'worked out (no TypeScript to read their imports with)\n',
    );
  });

  it('runs nothing and says nothing for files no pack runs tests for', async () => {
    const report = await check(
      {
        manifest: SUM_MANIFEST,
        packs: [recordingPack(['eslint'], [])],
      },
      fakeExec().exec,
    );

    expect(report.text).not.toContain('tests');
    expect(report.isPassed).toBe(true);
  });
});

/**
What `git ls-files` lists, as the alwaysRun globs are matched against it.
*/
function listing(files: readonly string[]): Tools {
  return {
    git: {
      'ls-files -z --cached --others --exclude-standard': files
        .map((file) => `${file}\0`)
        .join(''),
    },
  };
}

const REPO_FILES = [
  'src/sum.ts',
  'test/sum.test.ts',
  'test/architecture/layers.test.ts',
  'test/architecture/registry.test.ts',
  'test/architecture/helpers.ts',
];

describe('fixerCheck.alwaysRun (#338)', () => {
  it('runs the tests a glob names beside the covering tests, on every check', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/sum.test.ts'] },
    });

    await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/architecture/*.test.ts'],
      },
      fakeExec(listing(REPO_FILES)).exec,
    );

    expect(testFilesRun(testing)).toEqual([
      [
        'test/architecture/layers.test.ts',
        'test/architecture/registry.test.ts',
        'test/sum.test.ts',
      ],
    ]);
  });

  it('runs them when no test covers the judged files', async () => {
    const testing = testingPack({ graph: {} });

    await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/architecture/layers.test.ts'],
      },
      fakeExec(listing(REPO_FILES)).exec,
    );

    expect(testFilesRun(testing)).toEqual([
      ['test/architecture/layers.test.ts'],
    ]);
  });

  it('fails the check on a failing test a glob named', async () => {
    const testing = testingPack({
      graph: {},
      outcome: {
        outcome: 'ran',
        tool: 'vitest',
        files: 1,
        failures: [
          {
            file: 'test/architecture/layers.test.ts',
            name: 'registers every source file',
            message: 'src/shared.ts is not in the mutation config',
          },
        ],
      },
    });

    const report = await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/architecture/layers.test.ts'],
      },
      fakeExec(listing(REPO_FILES)).exec,
    );

    expect(report.text).toContain(
      'tests failing (1):\n' +
        '  test/architecture/layers.test.ts › registers every source file: ' +
        'src/shared.ts is not in the mutation config\n',
    );
    expect(report.isPassed).toBe(false);
  });

  it('ignores a glob that matches nothing, and names it when no test runs', async () => {
    const testing = testingPack({ graph: {} });

    const report = await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/none/*.test.ts', 'test/gone.test.ts'],
      },
      fakeExec(listing(REPO_FILES)).exec,
    );

    expect(testing.runs).toEqual([]);
    expect(report.text).toContain(
      '\ntests not run: no test file imports the changed files, directly or ' +
        'through one module; fixerCheck.alwaysRun\'s "test/none/*.test.ts", ' +
        '"test/gone.test.ts" matched no file\n',
    );
    expect(report.isPassed).toBe(true);
  });

  it('runs what one glob matches when another matches nothing', async () => {
    const testing = testingPack({ graph: {} });

    const report = await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/none/*.test.ts', 'test/architecture/layers.test.ts'],
      },
      fakeExec(listing(REPO_FILES)).exec,
    );

    expect(testFilesRun(testing)).toEqual([
      ['test/architecture/layers.test.ts'],
    ]);
    expect(report.text).not.toContain('tests not run');
  });

  it('counts the files it names toward the 40 a check runs', async () => {
    const many = Array.from(
      { length: 39 },
      (_, index) => `test/t${String(index)}.test.ts`,
    );
    const testing = testingPack({ graph: { 'src/sum.ts': many } });

    const report = await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/architecture/*.test.ts'],
      },
      fakeExec(listing(REPO_FILES)).exec,
    );

    expect(testing.runs).toEqual([]);
    expect(report.text).toContain(
      '\ntests not run: 41 test files cover the changed files, more than ' +
        'the 40 a check runs\n',
    );
  });

  it('runs a file both a glob and the import graph name once', async () => {
    const testing = testingPack({
      graph: { 'src/sum.ts': ['test/architecture/layers.test.ts'] },
    });

    await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/architecture/layers.test.ts'],
      },
      fakeExec(listing(REPO_FILES)).exec,
    );

    expect(testFilesRun(testing)).toEqual([
      ['test/architecture/layers.test.ts'],
    ]);
  });

  it('lists the repository only when a glob is configured', async () => {
    const testing = testingPack({ graph: {} });
    const { exec, calls } = fakeExec(listing(REPO_FILES));

    await check({ manifest: SUM_MANIFEST, packs: [testing.pack] }, exec);

    expect(
      calls.some((call) => call.args.join(' ').startsWith('ls-files -z')),
    ).toBe(false);
  });
});

describe('fixerCheck.alwaysRun (#338): where the globs are matched', () => {
  it('lists the repository from its root', async () => {
    const testing = testingPack({ graph: {} });
    const { exec } = fakeExec(listing(REPO_FILES));
    const cwds: (string | undefined)[] = [];
    const recording: Exec = (command, args, options) => {
      if (args[0] === 'ls-files' && args[1] === '-z') cwds.push(options?.cwd);
      return exec(command, args, options);
    };

    await check(
      {
        manifest: SUM_MANIFEST,
        packs: [testing.pack],
        alwaysRun: ['test/architecture/layers.test.ts'],
      },
      recording,
    );

    expect(cwds).toEqual([repoRoot]);
  });

  it('never runs the empty name the listing ends with', async () => {
    const testing = testingPack({ graph: {} });

    await check(
      { manifest: SUM_MANIFEST, packs: [testing.pack], alwaysRun: ['**'] },
      fakeExec(listing(['test/sum.test.ts'])).exec,
    );

    expect(testFilesRun(testing)).toEqual([['test/sum.test.ts']]);
  });

  it('names only the globs that matched nothing, when what one matched is in no stack', async () => {
    const testing = testingPack({ graph: {} });

    const report = await check(
      {
        manifest: [violation('web/sum.ts', 1, 'no-console', 'eslint')],
        packs: [testing.pack],
        stacks: [stack('web')],
        alwaysRun: ['docs/*.test.ts', 'web/none/*.test.ts'],
      },
      fakeExec(listing(['docs/guide.test.ts', 'web/sum.ts'])).exec,
    );

    expect(testing.runs).toEqual([]);
    expect(report.text).toContain(
      'through one module; fixerCheck.alwaysRun\'s "web/none/*.test.ts" ' +
        'matched no file\n',
    );
  });
});
