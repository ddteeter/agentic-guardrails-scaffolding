/**
`runVerify` across stacks (GR-02, GR-03): which analyzers a change set
selects, in which order, on which files, and how each pack is asked the
questions that used to be answered for TypeScript alone.

Every pack here is a recording stand-in injected through
`VerifyOptions.packs`, so nothing depends on a real tool. The goldens
(`parity.test.ts`) are what hold the real TypeScript pack still.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type {
  StackConfig,
  StackPack,
  StackPackId,
} from '../../src/packs/pack.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import {
  type Analyzer,
  isAnalyzerSelected,
  runVerify,
  selectAnalyzers,
  stackPacks,
  type VerifyOptions,
} from '../../src/verify/index.js';
import type { Violation } from '../../src/violation.js';

const ok: ExecResult = { stdout: '', stderr: '', code: 0 };

function nothing(): undefined {
  return;
}

function isNever(): boolean {
  return false;
}

function done(): Promise<void> {
  return Promise.resolve();
}

function noTests(): () => undefined {
  return nothing;
}

interface Run {
  tool: string;
  files: string[];
}

interface ToolSpec {
  tool: string;
  scope: Analyzer['scope'];
  minRung?: Rung;
  /**
  Spawn this command through the tracked exec, so a failure to start counts.
  */
  spawns?: string;
}

/**
What each analyzer of `packs` is told runs beside it, by its own name.
*/
function tellingSelected(
  packs: readonly StackPack<Analyzer>[],
  told: Record<string, string[]>,
): StackPack<Analyzer>[] {
  return packs.map((pack) => ({
    ...pack,
    analyzers: pack.analyzers.map((analyzer) => ({
      ...analyzer,
      run: (options, resolveBin, files, over) => {
        told[analyzer.tool] = [...(options.selected ?? [])];
        return analyzer.run(options, resolveBin, files, over);
      },
    })),
  }));
}

function recordingPack(
  id: StackPackId,
  extension: string,
  tools: readonly ToolSpec[],
  runs: Run[],
): StackPack<Analyzer> {
  return {
    id,
    isSourceFile: (file) => file.endsWith(extension),
    isTestFile: isNever,
    isConfigFile: (file) => file.endsWith(`${extension}.config`),
    analyzers: tools.map((spec) => ({
      tool: spec.tool,
      provider: `${spec.tool}-provider`,
      minRung: spec.minRung ?? 'stop',
      scope: spec.scope,
      run: async (options, _resolveBin, files) => {
        runs.push({ tool: spec.tool, files });
        if (spec.spawns !== undefined) {
          await options.exec(spec.spawns, [], { cwd: options.repoRoot });
        }
        return [
          {
            ruleId: `${spec.tool}/found`,
            file: files[0] ?? `${id}.root`,
            message: `${spec.tool} ran`,
            severity: 'warn' as const,
            fixable: false,
            tool: spec.tool,
          },
        ];
      },
    })),
    isProviderDeclared: (stack, provider, manifest) =>
      manifest.has(provider) || stack.debugTargets.includes(provider),
    installHint: (provider) => `install ${provider} for ${id}`,
    autofix: done,
    ownerOf: (context) => (file) => `${id}@${context.stack.root}:${file}`,
    coveringTests: noTests,
  };
}

function stack(over: Partial<StackConfig>): StackConfig {
  return {
    pack: 'typescript',
    root: '.',
    exclude: [],
    wholeProjectTrigger: 'always',
    debugTargets: [],
    ...over,
  };
}

const WEB = stack({ exclude: ['ios/**'] });
const IOS = stack({
  pack: 'swift',
  root: 'ios',
  wholeProjectTrigger: 'stack-changes',
});

const WEB_TOOLS: readonly ToolSpec[] = [
  { tool: 'web-lint', scope: 'changed-files' },
  { tool: 'web-graph', scope: 'whole-project', minRung: 'commit' },
];
const IOS_TOOLS: readonly ToolSpec[] = [
  { tool: 'ios-lint', scope: 'changed-files' },
  { tool: 'ios-graph', scope: 'whole-project', minRung: 'commit' },
];

function gitExec(
  staged: readonly string[],
  failing: readonly string[] = [],
): Exec {
  return (command, args) => {
    if (command === 'git' && args[0] === 'diff') {
      return Promise.resolve({ ...ok, stdout: `${staged.join('\n')}\n` });
    }
    if (failing.includes(command)) {
      return Promise.resolve({ ...ok, code: 1, spawnFailed: true as const });
    }
    return Promise.resolve(ok);
  };
}

interface Scenario {
  staged: readonly string[];
  profile?: Rung;
  stacks?: readonly StackConfig[];
  over?: Partial<VerifyOptions>;
  webTools?: readonly ToolSpec[];
  iosTools?: readonly ToolSpec[];
  failing?: readonly string[];
}

async function verify(
  scenario: Scenario,
): Promise<{ runs: Run[]; violations: Violation[]; skipped: string[] }> {
  const runs: Run[] = [];
  const result = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec: gitExec(scenario.staged, scenario.failing),
    changedScope: 'staged',
    profile: scenario.profile ?? 'commit',
    readSource: nothing,
    declaredProviders: new Set<string>(),
    packs: [
      recordingPack('typescript', '.ts', scenario.webTools ?? WEB_TOOLS, runs),
      recordingPack('swift', '.swift', scenario.iosTools ?? IOS_TOOLS, runs),
    ],
    ...(scenario.stacks !== undefined && { stacks: scenario.stacks }),
    ...scenario.over,
  });
  return {
    runs,
    violations: result.violations,
    skipped: result.skippedAnalyzers.map(([tool]) => tool),
  };
}

function tools(runs: readonly Run[]): string[] {
  return runs.map((run) => run.tool);
}

describe('the pack registry', () => {
  it('holds the TypeScript pack, with the built-in analyzer table', () => {
    const packs = stackPacks();
    expect(packs.map((pack) => pack.id)).toEqual(['typescript', 'swift']);
    expect(packs[0]?.analyzers.map((analyzer) => analyzer.tool)).toEqual([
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

  it('holds the Swift pack, with its analyzer table', () => {
    expect(stackPacks()[1]?.analyzers.map((analyzer) => analyzer.tool)).toEqual(
      [
        'swift-build',
        'swiftlint',
        'swiftformat',
        'ast-grep',
        'swift-test',
        'swift-settings',
        'spm-lock',
        'swift-imports',
        'periphery',
        'swift-dupes',
        'swift-app-build',
        'swift-bundle',
        'swift-mutate',
      ],
    );
  });

  it('gives no two analyzers the same name, across every pack', () => {
    const names = stackPacks().flatMap((pack) =>
      pack.analyzers.map((analyzer) => analyzer.tool),
    );
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('runVerify with no stacks configured', () => {
  it('runs the TypeScript pack over the whole repository, as it always has', async () => {
    const { runs } = await verify({
      staged: ['src/a.ts', 'ios/App/a.swift', 'README.md'],
    });
    expect(runs).toEqual([
      { tool: 'web-lint', files: ['src/a.ts'] },
      { tool: 'web-graph', files: ['src/a.ts'] },
    ]);
  });

  it('hands over the files the pack calls source or config, and no others', async () => {
    const { runs } = await verify({
      staged: ['a.ts.config', 'src/a.ts', 'notes.txt'],
    });
    expect(runs[0]).toEqual({
      tool: 'web-lint',
      files: ['a.ts.config', 'src/a.ts'],
    });
  });

  it('does not stamp a violation with its stack', async () => {
    const { violations } = await verify({ staged: ['src/a.ts'] });
    expect(violations.map((violation) => violation.stack)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('still runs whole-project analyzers when no source file changed', async () => {
    const { runs } = await verify({ staged: ['README.md'] });
    expect(tools(runs)).toEqual(['web-graph']);
  });
});

describe('runVerify with two stacks', () => {
  const stacks = [WEB, IOS];

  it('runs no second-stack analyzer on a web-only change', async () => {
    const { runs } = await verify({ staged: ['src/a.ts'], stacks });
    expect(runs).toEqual([
      { tool: 'web-lint', files: ['src/a.ts'] },
      { tool: 'web-graph', files: ['src/a.ts'] },
    ]);
  });

  it('runs no web changed-files analyzer on a second-stack-only change', async () => {
    const { runs } = await verify({ staged: ['ios/App/a.swift'], stacks });
    expect(runs).toEqual([
      // `always`: the web stack's whole-project analyzers run on any change.
      { tool: 'web-graph', files: [] },
      { tool: 'ios-lint', files: ['ios/App/a.swift'] },
      { tool: 'ios-graph', files: ['ios/App/a.swift'] },
    ]);
  });

  it('runs each stack over its own files, in the order the stacks are listed', async () => {
    const changed = ['ios/App/a.swift', 'src/a.ts'];
    const webFirst = await verify({ staged: changed, stacks });
    expect(tools(webFirst.runs)).toEqual([
      'web-lint',
      'web-graph',
      'ios-lint',
      'ios-graph',
    ]);
    expect(webFirst.runs[0]?.files).toEqual(['src/a.ts']);
    expect(webFirst.runs[2]?.files).toEqual(['ios/App/a.swift']);
    const iosFirst = await verify({ staged: changed, stacks: [IOS, WEB] });
    expect(tools(iosFirst.runs)).toEqual([
      'ios-lint',
      'ios-graph',
      'web-lint',
      'web-graph',
    ]);
  });

  it('gives a file under an excluded path to no web analyzer', async () => {
    const { runs } = await verify({
      staged: ['ios/Tools/build.ts'],
      stacks,
    });
    // A .ts file, but the web stack excludes ios/** and the Swift pack does
    // not call it source: nobody lints it. It is still a change under ios/.
    expect(runs).toEqual([
      { tool: 'web-graph', files: [] },
      { tool: 'ios-graph', files: [] },
    ]);
  });

  it('ignores a file no stack owns', async () => {
    const { runs } = await verify({ staged: ['src/a.ts'], stacks: [IOS] });
    expect(runs).toEqual([]);
  });

  it('stamps every violation with the stack that produced it', async () => {
    const { violations } = await verify({
      staged: ['ios/App/a.swift', 'src/a.ts'],
      stacks,
    });
    expect(
      violations.map((violation) => [violation.tool, violation.stack]),
    ).toEqual([
      ['web-lint', 'typescript'],
      ['web-graph', 'typescript'],
      ['ios-lint', 'swift'],
      ['ios-graph', 'swift'],
    ]);
  });

  it('stamps a TypeScript-only stacks block too: the key is what opts in', async () => {
    const { violations } = await verify({
      staged: ['src/a.ts'],
      stacks: [stack({})],
    });
    expect(violations.map((violation) => violation.stack)).toEqual([
      'typescript',
      'typescript',
    ]);
  });
});

describe('wholeProjectTrigger', () => {
  const stacks = [WEB, IOS];

  it('stack-changes: skips the whole-project analyzers when the stack owns no changed file', async () => {
    const { runs } = await verify({ staged: ['src/a.ts'], stacks });
    expect(tools(runs)).not.toContain('ios-graph');
  });

  it('stack-changes: runs them when the stack owns a changed file of any kind', async () => {
    const { runs } = await verify({ staged: ['ios/Package.resolved'], stacks });
    expect(runs).toEqual([
      { tool: 'web-graph', files: [] },
      { tool: 'ios-graph', files: [] },
    ]);
  });

  it('always: runs them on a change the stack does not own', async () => {
    const { runs } = await verify({
      staged: ['src/a.ts'],
      stacks: [WEB, { ...IOS, wholeProjectTrigger: 'always' }],
    });
    expect(tools(runs)).toEqual(['web-lint', 'web-graph', 'ios-graph']);
  });

  it('runs every whole-project analyzer at ci, whatever changed', async () => {
    const { runs } = await verify({
      staged: ['src/a.ts'],
      stacks,
      profile: 'ci',
    });
    expect(tools(runs)).toEqual(['web-lint', 'web-graph', 'ios-graph']);
  });

  it('does not run them at push either, without a change in the stack', async () => {
    const { runs } = await verify({
      staged: ['src/a.ts'],
      stacks,
      profile: 'push',
    });
    expect(tools(runs)).toEqual(['web-lint', 'web-graph']);
  });

  it('still holds a whole-project analyzer to its rung', async () => {
    const { runs } = await verify({
      staged: ['ios/App/a.swift'],
      stacks,
      profile: 'stop',
    });
    expect(tools(runs)).toEqual(['ios-lint']);
  });
});

describe('--stack', () => {
  const stacks = [WEB, IOS];
  const changed = ['ios/App/a.swift', 'src/a.ts'];

  it('selects only the stacks of the named pack', async () => {
    const web = await verify({
      staged: changed,
      stacks,
      over: { stack: 'typescript' },
    });
    expect(tools(web.runs)).toEqual(['web-lint', 'web-graph']);
    const ios = await verify({
      staged: changed,
      stacks,
      over: { stack: 'swift' },
    });
    expect(tools(ios.runs)).toEqual(['ios-lint', 'ios-graph']);
  });

  it('selects the implicit TypeScript stack when none is configured', async () => {
    const web = await verify({
      staged: changed,
      over: { stack: 'typescript' },
    });
    expect(tools(web.runs)).toEqual(['web-lint', 'web-graph']);
    expect(web.violations.map((violation) => violation.ruleId)).toEqual([
      'web-lint/found',
      'web-graph/found',
    ]);
  });

  it('fails a run whose --stack names a pack no stack uses', async () => {
    const ios = await verify({ staged: changed, over: { stack: 'swift' } });
    expect(ios.runs).toEqual([]);
    expect(ios.violations).toEqual([
      {
        ruleId: 'guardrails/stack-unmatched',
        file: 'guardrails.config.json',
        message:
          '--stack=swift selects no stack: no entry of "stacks" in ' +
          'guardrails.config.json has "pack": "swift", so no analyzer ran. ' +
          'Add the stack, or drop the flag. A run that checked nothing is a ' +
          'failed gate, not a clean one.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
        package: 'typescript@.:guardrails.config.json',
      },
    ]);
  });

  it('reports only the selected stack’s silently skipped analyzers', async () => {
    const both = await verify({ staged: changed, stacks });
    expect(both.skipped).toEqual([
      'web-lint',
      'web-graph',
      'ios-lint',
      'ios-graph',
    ]);
    const ios = await verify({
      staged: changed,
      stacks,
      over: { stack: 'swift' },
    });
    expect(ios.skipped).toEqual(['ios-lint', 'ios-graph']);
  });
});

describe('something in stacks the config parser could not read', () => {
  it('is one error each against the config file, and the stacks that were read still run', async () => {
    const { runs, violations } = await verify({
      staged: ['src/a.ts'],
      stacks: [WEB],
      over: {
        stackProblems: [
          'stacks entry 2 names no known pack (typescript, swift); ignored',
          'stacks entry 1: tools.swiftlint is not an exact x.y.z version; ignored',
        ],
      },
    });
    expect(
      violations.filter(
        (violation) => violation.ruleId === 'guardrails/stack-malformed',
      ),
    ).toEqual(
      [
        'stacks entry 2 names no known pack (typescript, swift); ignored',
        'stacks entry 1: tools.swiftlint is not an exact x.y.z version; ignored',
      ].map((problem) => ({
        ruleId: 'guardrails/stack-malformed',
        file: 'guardrails.config.json',
        message:
          `${problem}. What "stacks" says and the gate cannot read is ` +
          'checked by nothing, so this is a failed gate, not a warning. ' +
          'Correct the entry in guardrails.config.json.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
        package: 'typescript@.:guardrails.config.json',
      })),
    );
    expect(tools(runs)).toContain('web-lint');
  });

  it('is nothing when the parser dropped nothing', async () => {
    const { violations } = await verify({
      staged: ['src/a.ts'],
      stacks: [WEB],
      over: { stackProblems: [] },
    });
    expect(violations.map((violation) => violation.ruleId)).not.toContain(
      'guardrails/stack-malformed',
    );
  });
});

describe('a stack whose pack this version does not have', () => {
  it('is one error against the config file, and runs nothing of that stack', async () => {
    const runs: Run[] = [];
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: gitExec(['ios/App/a.swift']),
      changedScope: 'staged',
      profile: 'commit',
      readSource: nothing,
      declaredProviders: new Set<string>(),
      packs: [recordingPack('typescript', '.ts', WEB_TOOLS, runs)],
      stacks: [WEB, IOS],
    });
    // Said first, beside any other finding about the config file itself.
    expect(result.violations).toEqual([
      {
        ruleId: 'guardrails/stack-unsupported',
        file: 'guardrails.config.json',
        message:
          'the "swift" stack at "ios" is configured, but this version of ' +
          'guardrails-core has no swift pack, so none of its analyzers ran. ' +
          'The diff auditor still reads its files. Upgrade guardrails-core ' +
          'to a version that ships the pack, or remove the entry until ' +
          'then. A stack that ran nothing is a failed gate, not a clean one.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
        package: 'typescript@.:guardrails.config.json',
      },
      {
        ruleId: 'web-graph/found',
        file: 'typescript.root',
        message: 'web-graph ran',
        severity: 'warn',
        fixable: false,
        tool: 'web-graph',
        stack: 'typescript',
        package: 'typescript@.:typescript.root',
      },
    ]);
    expect(runs).toEqual([{ tool: 'web-graph', files: [] }]);
  });

  it('is not reported when --stack selects another pack', async () => {
    const runs: Run[] = [];
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: gitExec(['README.md']),
      changedScope: 'staged',
      profile: 'stop',
      readSource: nothing,
      declaredProviders: new Set<string>(),
      packs: [recordingPack('typescript', '.ts', WEB_TOOLS, runs)],
      stacks: [WEB, IOS],
      stack: 'typescript',
    });
    expect(result.violations).toEqual([]);
  });
});

describe('questions a pack is asked', () => {
  const stacks = [WEB, IOS];

  it('asks the pack whether a provider was declared', async () => {
    const iosTools: readonly ToolSpec[] = [
      { tool: 'ios-lint', scope: 'changed-files', spawns: 'swiftlint' },
    ];
    const undeclared = await verify({
      staged: ['ios/App/a.swift'],
      stacks,
      iosTools,
      failing: ['swiftlint'],
    });
    // auto + undeclared: the absence is an opt-out, so nothing is reported.
    expect(
      undeclared.violations.map((violation) => violation.ruleId),
    ).not.toContain('guardrails/analyzer-missing');
    const declared = await verify({
      staged: ['ios/App/a.swift'],
      stacks: [WEB, { ...IOS, debugTargets: ['ios-lint-provider'] }],
      iosTools,
      failing: ['swiftlint'],
    });
    expect(
      declared.violations.filter(
        (violation) => violation.ruleId === 'guardrails/analyzer-missing',
      ),
    ).toEqual([
      {
        ruleId: 'guardrails/analyzer-missing',
        file: 'package.json',
        message:
          'ios-lint could not be started — it is not installed in this ' +
          'repo, so its checks did NOT run. Install it: install ' +
          'ios-lint-provider for swift. A missing analyzer is a failed ' +
          'gate, not a clean one.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
        stack: 'swift',
        package: 'typescript@.:package.json',
      },
    ]);
  });

  it('leaves a declared provider out of the silently skipped list', async () => {
    const { skipped } = await verify({
      staged: ['src/a.ts'],
      stacks: [WEB, { ...IOS, debugTargets: ['ios-lint-provider'] }],
    });
    expect(skipped).toEqual(['web-lint', 'web-graph', 'ios-graph']);
  });

  it('knows every pack’s analyzer names, so none reads as a typo', async () => {
    const { violations } = await verify({
      staged: ['README.md'],
      stacks,
      profile: 'stop',
      over: {
        analyzers: { 'ios-lint': 'off', 'web-graph': 'off', nonsense: 'off' },
      },
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe('guardrails/analyzer-unknown');
    expect(violations[0]?.message).toContain('"nonsense"');
    expect(violations[0]?.message).toContain(
      'Known analyzers: web-lint, web-graph, ios-lint, ios-graph.',
    );
  });

  it('asks the owning stack’s pack who owns a violation’s file', async () => {
    const { violations } = await verify({
      staged: ['ios/App/a.swift', 'src/a.ts'],
      stacks,
      profile: 'stop',
    });
    expect(violations.map((violation) => violation.package)).toEqual([
      'typescript@.:src/a.ts',
      'swift@ios:ios/App/a.swift',
    ]);
  });
});

describe('an empty stacks list', () => {
  it('selects nothing and reports nothing: no stack was named and none missed', async () => {
    const { runs, violations } = await verify({
      staged: ['src/a.ts'],
      stacks: [],
    });
    expect(runs).toEqual([]);
    expect(violations).toEqual([]);
  });
});

function failingGit(): Promise<ExecResult> {
  return Promise.resolve({ ...ok, code: 128, stderr: 'fatal: bad' });
}

describe('a change set git could not answer for', () => {
  it('hands no file to any analyzer, even one that takes every file', async () => {
    const runs: Run[] = [];
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      // The staged listing fails; no other call matters.
      exec: failingGit,
      changedScope: 'staged',
      profile: 'stop',
      readSource: nothing,
      declaredProviders: new Set<string>(),
      // An extension every path ends with: any file at all is "source".
      packs: [
        recordingPack(
          'typescript',
          '',
          [{ tool: 'web-lint', scope: 'changed-files' }],
          runs,
        ),
      ],
    });
    expect(runs).toEqual([]);
    expect(result.violations.map((violation) => violation.ruleId)).toEqual([
      'guardrails/analyzer-failed',
    ]);
  });
});

describe('isAnalyzerSelected', () => {
  const selection = {
    analyzers: {},
    analyzerRungs: {},
    analyzerCeilings: {},
    declared: new Set(['knip', 'eslint']),
    profile: 'commit' as const,
    hasChangedFiles: false,
  };

  it('counts a whole-project analyzer as selected with no changed file', () => {
    expect(isAnalyzerSelected('knip', selection)).toBe(true);
  });

  it('does not count a changed-files analyzer then', () => {
    expect(isAnalyzerSelected('eslint', selection)).toBe(false);
  });
});

describe('selectAnalyzers: why each one it skips was skipped (#284)', () => {
  const TOOLS: readonly ToolSpec[] = [
    { tool: 'lint', scope: 'changed-files' },
    { tool: 'graph', scope: 'whole-project', minRung: 'commit' },
    { tool: 'mutate', scope: 'changed-files', minRung: 'push' },
  ];
  const PACK = recordingPack('typescript', '.ts', TOOLS, []);
  const BASE: Parameters<typeof selectAnalyzers>[0] = {
    pack: PACK,
    stack: WEB,
    analyzers: {},
    analyzerRungs: {},
    analyzerCeilings: {},
    declared: new Set<string>(),
    profile: 'push',
    hasChangedFiles: true,
    runsWholeProject: true,
  };

  function selectedTools(over: Partial<typeof BASE>): string[] {
    return selectAnalyzers({ ...BASE, ...over }).selected.map(
      ({ analyzer }) => analyzer.tool,
    );
  }

  it('skips nothing when every analyzer runs, and keeps table order', () => {
    expect(selectAnalyzers(BASE).skipped).toEqual([]);
    expect(selectedTools({})).toEqual(['lint', 'graph', 'mutate']);
  });

  it('says off for an analyzer the repository turned off', () => {
    expect(selectAnalyzers({ ...BASE, analyzers: { lint: 'off' } })).toEqual({
      selected: [
        expect.objectContaining({ analyzer: PACK.analyzers[1] }),
        expect.objectContaining({ analyzer: PACK.analyzers[2] }),
      ],
      skipped: [{ tool: 'lint', provider: 'lint-provider', why: 'off' }],
    });
  });

  it('says rung for an analyzer whose floor is above this rung', () => {
    expect(selectAnalyzers({ ...BASE, profile: 'stop' }).skipped).toEqual([
      { tool: 'graph', provider: 'graph-provider', why: 'rung' },
      { tool: 'mutate', provider: 'mutate-provider', why: 'rung' },
    ]);
    expect(selectedTools({ profile: 'stop' })).toEqual(['lint']);
  });

  it('reads a rung override as the floor', () => {
    expect(
      selectAnalyzers({ ...BASE, analyzerRungs: { lint: 'ci' } }).skipped,
    ).toEqual([{ tool: 'lint', provider: 'lint-provider', why: 'rung' }]);
  });

  it('says no-files for a changed-files analyzer with no file to read', () => {
    expect(
      selectAnalyzers({ ...BASE, hasChangedFiles: false }).skipped,
    ).toEqual([
      { tool: 'lint', provider: 'lint-provider', why: 'no-files' },
      { tool: 'mutate', provider: 'mutate-provider', why: 'no-files' },
    ]);
    expect(selectedTools({ hasChangedFiles: false })).toEqual(['graph']);
  });

  it('says no-trigger for a whole-project analyzer nothing triggered', () => {
    expect(
      selectAnalyzers({ ...BASE, runsWholeProject: false }).skipped,
    ).toEqual([
      { tool: 'graph', provider: 'graph-provider', why: 'no-trigger' },
    ]);
    expect(selectedTools({ runsWholeProject: false })).toEqual([
      'lint',
      'mutate',
    ]);
  });

  /**
  The ceiling (#182). `rung` is a floor: an analyzer runs at it and every
  rung above it. `until` caps that, and is the only setting that lets a
  higher rung check less than a lower one, so both halves are pinned on
  every rung rather than one example each.
  */
  const RUNGS: readonly Rung[] = ['stop', 'commit', 'push', 'ci'];

  function rungsRunning(tool: string, over: Partial<typeof BASE> = {}): Rung[] {
    return RUNGS.filter((profile) =>
      selectedTools({ ...over, profile }).includes(tool),
    );
  }

  it('runs an uncapped analyzer at every rung from its floor up', () => {
    expect(rungsRunning('lint')).toEqual(['stop', 'commit', 'push', 'ci']);
    expect(rungsRunning('graph')).toEqual(['commit', 'push', 'ci']);
    expect(rungsRunning('mutate')).toEqual(['push', 'ci']);
    expect(
      rungsRunning('mutate', { analyzerRungs: { mutate: 'commit' } }),
    ).toEqual(['commit', 'push', 'ci']);
  });

  it('runs a capped analyzer from its floor up to its ceiling, and not above', () => {
    expect(
      rungsRunning('mutate', { analyzerCeilings: { mutate: 'push' } }),
    ).toEqual(['push']);
    expect(
      rungsRunning('lint', { analyzerCeilings: { lint: 'commit' } }),
    ).toEqual(['stop', 'commit']);
    expect(
      rungsRunning('graph', {
        analyzerRungs: { graph: 'stop' },
        analyzerCeilings: { graph: 'push' },
      }),
    ).toEqual(['stop', 'commit', 'push']);
  });

  it('caps nothing with a ceiling of ci', () => {
    expect(
      rungsRunning('mutate', { analyzerCeilings: { mutate: 'ci' } }),
    ).toEqual(['push', 'ci']);
  });

  it('says ceiling for an analyzer capped below this rung, by name', () => {
    expect(
      selectAnalyzers({
        ...BASE,
        profile: 'ci',
        analyzerCeilings: { mutate: 'push' },
      }).skipped,
    ).toEqual([
      { tool: 'mutate', provider: 'mutate-provider', why: 'ceiling' },
    ]);
  });

  it('says rung, not ceiling, below the floor of a capped analyzer', () => {
    expect(
      selectAnalyzers({
        ...BASE,
        profile: 'commit',
        analyzerCeilings: { mutate: 'push' },
      }).skipped,
    ).toEqual([{ tool: 'mutate', provider: 'mutate-provider', why: 'rung' }]);
  });

  it('caps nothing with a ceiling below the floor, which runVerify refuses', () => {
    // A cap under the floor would mean "never run it", which `off` says
    // plainly. Read as a cap it would turn a guard off without the word.
    expect(
      rungsRunning('mutate', { analyzerCeilings: { mutate: 'commit' } }),
    ).toEqual(['push', 'ci']);
    expect(
      rungsRunning('mutate', {
        analyzerRungs: { mutate: 'ci' },
        analyzerCeilings: { mutate: 'push' },
      }),
    ).toEqual(['ci']);
  });

  it('gives the first reason that holds: off, then rung, then the trigger', () => {
    expect(
      selectAnalyzers({
        ...BASE,
        analyzers: { graph: 'off' },
        profile: 'stop',
        hasChangedFiles: false,
        runsWholeProject: false,
      }).skipped,
    ).toEqual([
      { tool: 'lint', provider: 'lint-provider', why: 'no-files' },
      { tool: 'graph', provider: 'graph-provider', why: 'off' },
      { tool: 'mutate', provider: 'mutate-provider', why: 'rung' },
    ]);
  });
});

/**
A clock that answers `ticks` in turn, then NaN.
*/
function ticking(...ticks: number[]): () => number {
  let index = 0;
  return () => ticks[index++] ?? NaN;
}

describe('runVerify: what each analyzer took, and what it skipped (#284)', () => {
  it('times each analyzer it ran, in run order, on the clock it is given', async () => {
    const runs: Run[] = [];
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: gitExec(['web/a.ts', 'ios/b.swift']),
      changedScope: 'staged',
      profile: 'commit',
      readSource: nothing,
      declaredProviders: new Set<string>(),
      stacks: [WEB, IOS],
      packs: [
        recordingPack('typescript', '.ts', WEB_TOOLS, runs),
        recordingPack('swift', '.swift', IOS_TOOLS, runs),
      ],
      now: ticking(100, 130.4, 200, 260, 300, 301, 400, 1400),
    });
    expect(result.analyzers.ran).toEqual([
      { tool: 'web-lint', provider: 'web-lint-provider', ms: 30 },
      { tool: 'web-graph', provider: 'web-graph-provider', ms: 60 },
      { tool: 'ios-lint', provider: 'ios-lint-provider', ms: 1 },
      { tool: 'ios-graph', provider: 'ios-graph-provider', ms: 1000 },
    ]);
    expect(result.analyzers.skipped).toEqual([]);
  });

  it('lists what every stack skipped, with why', async () => {
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: gitExec(['web/a.ts']),
      changedScope: 'staged',
      profile: 'stop',
      readSource: nothing,
      declaredProviders: new Set<string>(),
      stacks: [WEB, IOS],
      packs: [
        recordingPack('typescript', '.ts', WEB_TOOLS, []),
        recordingPack('swift', '.swift', IOS_TOOLS, []),
      ],
      now: ticking(0, 5),
    });
    expect(result.analyzers).toEqual({
      ran: [{ tool: 'web-lint', provider: 'web-lint-provider', ms: 5 }],
      skipped: [
        { tool: 'web-graph', provider: 'web-graph-provider', why: 'rung' },
        { tool: 'ios-lint', provider: 'ios-lint-provider', why: 'no-files' },
        { tool: 'ios-graph', provider: 'ios-graph-provider', why: 'rung' },
      ],
    });
  });

  it('times on the real clock when given none', async () => {
    const result = await runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: gitExec(['a.ts']),
      changedScope: 'staged',
      profile: 'stop',
      readSource: nothing,
      declaredProviders: new Set<string>(),
      packs: [recordingPack('typescript', '.ts', WEB_TOOLS, [])],
    });
    const [lint] = result.analyzers.ran;
    expect(lint?.tool).toBe('web-lint');
    expect(lint?.ms).toBeGreaterThanOrEqual(0);
    expect(lint?.ms).toBeLessThan(60_000);
  });
});

/**
`runVerify` over the web and iOS stacks, both changed, at `profile`.
*/
async function verifiedAt(
  profile: Rung,
  over: Partial<VerifyOptions>,
): Promise<Awaited<ReturnType<typeof runVerify>>> {
  return runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec: gitExec(['web/a.ts', 'ios/b.swift']),
    changedScope: 'staged',
    profile,
    readSource: nothing,
    declaredProviders: new Set<string>(),
    stacks: [WEB, IOS],
    packs: [
      recordingPack('typescript', '.ts', WEB_TOOLS, []),
      recordingPack('swift', '.swift', IOS_TOOLS, []),
    ],
    ...over,
  });
}

/**
The messages of `result`'s below-the-floor ceilings.
*/
function ceilingProblems(
  result: Awaited<ReturnType<typeof runVerify>>,
): string[] {
  return result.violations
    .filter(
      (violation) =>
        violation.ruleId === 'guardrails/analyzer-ceiling-below-floor',
    )
    .map((violation) => violation.message);
}

describe('runVerify: a capped analyzer (#182)', () => {
  it('lists each analyzer skipped by its ceiling, by name, in every stack', async () => {
    const result = await verifiedAt('ci', {
      analyzerCeilings: { 'web-graph': 'push', 'ios-lint': 'commit' },
    });
    expect(result.cappedAnalyzers).toEqual(['web-graph', 'ios-lint']);
    expect(result.analyzers.ran.map((run) => run.tool)).toEqual([
      'web-lint',
      'ios-graph',
    ]);
    expect(ceilingProblems(result)).toEqual([]);
  });

  it('lists none on a rung at or below every ceiling', async () => {
    const result = await verifiedAt('push', {
      analyzerCeilings: { 'web-graph': 'push' },
    });
    expect(result.cappedAnalyzers).toEqual([]);
  });

  it('refuses a ceiling below the table floor, and runs the analyzer uncapped', async () => {
    const result = await verifiedAt('ci', {
      analyzerCeilings: { 'web-graph': 'stop' },
    });
    expect(ceilingProblems(result)).toEqual([
      '"web-graph" in the "analyzers" block has "until": "stop", below ' +
        '"commit", the rung it starts at, so it would run at no rung. The ' +
        'ceiling is ignored and web-graph runs at "commit" and every rung ' +
        'above it. Set "until" to "commit" or above, or remove it; to stop ' +
        'running web-graph, set it "off".',
    ]);
    expect(result.cappedAnalyzers).toEqual([]);
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        ruleId: 'guardrails/analyzer-ceiling-below-floor',
        file: 'guardrails.config.json',
        severity: 'error',
        // Config the fixer scope-lock denies: the developer's to correct.
        fixable: false,
        tool: 'guardrails',
      }),
    );
  });

  it('refuses a ceiling below the floor the repository set', async () => {
    const result = await verifiedAt('ci', {
      analyzerRungs: { 'web-graph': 'ci' },
      analyzerCeilings: { 'web-graph': 'push' },
    });
    expect(ceilingProblems(result)).toHaveLength(1);
    expect(ceilingProblems(result)[0]).toContain('below "ci"');
  });

  it('accepts a ceiling equal to the floor', async () => {
    const result = await verifiedAt('ci', {
      analyzerRungs: { 'web-graph': 'push' },
      analyzerCeilings: { 'web-graph': 'push' },
    });
    expect(ceilingProblems(result)).toEqual([]);
    expect(result.cappedAnalyzers).toEqual(['web-graph']);
  });

  it('reports nothing for a ceiling on an analyzer no pack has', async () => {
    const result = await verifiedAt('ci', {
      analyzerCeilings: { 'no-such-tool': 'stop' },
    });
    expect(ceilingProblems(result)).toEqual([]);
  });
});

describe('runVerify: an analyzer that could not be started (#284)', () => {
  const TOOLS: readonly ToolSpec[] = [
    { tool: 'lint', scope: 'changed-files', spawns: 'lint-bin' },
  ];

  async function checked(declared: readonly string[], failing: string[]) {
    return runVerify({
      repoRoot: '/repo',
      baseBranch: 'main',
      exec: gitExec(['a.ts'], failing),
      changedScope: 'staged',
      profile: 'stop',
      readSource: nothing,
      declaredProviders: new Set(declared),
      packs: [recordingPack('typescript', '.ts', TOOLS, [])],
      now: ticking(0, 4),
    });
  }

  it('is skipped as undeclared, and not ran, when nobody asked for it', async () => {
    const result = await checked([], ['lint-bin']);
    expect(result.analyzers).toEqual({
      ran: [],
      skipped: [{ tool: 'lint', provider: 'lint-provider', why: 'undeclared' }],
    });
  });

  it('ran, when its undeclared provider could be started', async () => {
    const result = await checked([], []);
    expect(result.analyzers).toEqual({
      ran: [{ tool: 'lint', provider: 'lint-provider', ms: 4 }],
      skipped: [],
    });
  });

  it('ran, and is reported missing, when its provider was declared', async () => {
    const result = await checked(['lint-provider'], ['lint-bin']);
    expect(result.analyzers).toEqual({
      ran: [{ tool: 'lint', provider: 'lint-provider', ms: 4 }],
      skipped: [],
    });
    expect(result.violations.map(({ ruleId }) => ruleId)).toContain(
      'guardrails/analyzer-missing',
    );
  });
});

describe('what an analyzer is told runs beside it (#485)', () => {
  it('is the analyzers of its own stack that this pass runs, not one that is off or above the rung', async () => {
    const told: Record<string, string[]> = {};
    await verify({
      staged: ['web.ts', 'ios/App.swift'],
      stacks: [WEB, IOS],
      over: {
        analyzers: { 'web-graph': 'off' },
        packs: tellingSelected(
          [
            recordingPack('typescript', '.ts', WEB_TOOLS, []),
            recordingPack(
              'swift',
              '.swift',
              [
                ...IOS_TOOLS,
                { tool: 'ios-app', scope: 'whole-project', minRung: 'ci' },
              ],
              [],
            ),
          ],
          told,
        ),
      },
    });
    expect(told).toStrictEqual({
      'web-lint': ['web-lint'],
      'ios-lint': ['ios-lint', 'ios-graph'],
      'ios-graph': ['ios-lint', 'ios-graph'],
    });
  });
});
