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
import type { StackPack } from '../src/packs/pack.js';
import type { Rung } from '../src/verify/analyzer-policy.js';
import type { Analyzer } from '../src/verify/index.js';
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
      ...(run.packs !== undefined && { packs: run.packs }),
      declaredProviders: new Set<string>(),
    },
    resolveBin: (tool) => tool,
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
