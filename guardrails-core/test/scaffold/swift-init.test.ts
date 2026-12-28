/**
What `guardrails init` does for a repository that holds Swift (GR-11):
the SwiftLint seed under each Swift root, the `stacks` block of a freshly
seeded config, and the note the plan carries.
*/

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { RepoFacts } from '../../src/scaffold/detect.js';
import {
  type ScaffoldDecisions,
  classifyFile,
  planScaffold,
} from '../../src/scaffold/plan.js';
import { SWIFTLINT_SEED } from '../../src/scaffold/seeds.js';
import { MUTATION_DIRECTORY } from '../../src/swift-pack/mutation-request.js';
import { TOOL_PINS } from '../swift-tools/pins.js';
import {
  buildDesiredFiles,
  templatesRoot,
} from '../../src/scaffold/templates.js';

const DECISIONS: ScaffoldDecisions = {
  analyzers: {},
  enforcement: 'block',
  distribution: 'solo',
  shouldForce: false,
};

/**
Every provider declared, so no test here meets the silent-skip warning.
*/
const PROVIDERS = new Set([
  'eslint',
  'typescript',
  'knip',
  'dependency-cruiser',
  '@stryker-mutator/core',
  'fallow',
]);

function facts(swift: RepoFacts['swift']): RepoFacts {
  return {
    repoRoot: '/repo',
    baseBranch: 'main',
    declaredProviders: PROVIDERS,
    hasDependencyCruiserConfig: true,
    hasStrykerConfig: true,
    hasKnipConfig: true,
    hasFallowConfig: true,
    existingAnalyzers: undefined,
    manifest: undefined,
    hooksPath: undefined,
    swift,
    fixerTools: [],
  };
}

function desiredFor(roots: readonly string[]): Record<string, string> {
  return buildDesiredFiles(
    facts({ roots, hasStack: false, hasConfig: false }),
    DECISIONS,
  );
}

function configOf(roots: readonly string[]): unknown {
  return JSON.parse(desiredFor(roots)['guardrails.config.json'] ?? 'null');
}

describe('the SwiftLint seed', () => {
  it('is strict, with the plan’s opt-in rules and nothing that switches a check off', () => {
    expect(SWIFTLINT_SEED).toBe(
      [
        '# Seeded once by `guardrails init`; yours to edit from here.',
        '# Every finding is an error: the gate blocks on SwiftLint’s exit.',
        'strict: true',
        'opt_in_rules:',
        '  - force_unwrapping',
        '  - implicitly_unwrapped_optional',
        '  - fatal_error_message',
        '  - discouraged_optional_boolean',
        '  - unowned_variable_capture',
        '',
      ].join('\n'),
    );
  });

  it('is seeded under each Swift root, and at the top for a root that is the repository', () => {
    expect(desiredFor(['ios', 'mac'])['ios/.swiftlint.yml']).toBe(
      SWIFTLINT_SEED,
    );
    expect(desiredFor(['ios', 'mac'])['mac/.swiftlint.yml']).toBe(
      SWIFTLINT_SEED,
    );
    expect(desiredFor(['.'])['.swiftlint.yml']).toBe(SWIFTLINT_SEED);
  });

  it('is not seeded in a repository with no Swift', () => {
    expect(
      Object.keys(desiredFor([])).filter((file) =>
        file.endsWith('.swiftlint.yml'),
      ),
    ).toStrictEqual([]);
  });

  it('is seed-once wherever it sits, and only by its exact name', () => {
    expect(classifyFile('ios/.swiftlint.yml')).toBe('seed-once');
    expect(classifyFile('.swiftlint.yml')).toBe('seed-once');
    expect(classifyFile('ios/Packages/Core/.swiftlint.yml')).toBe('seed-once');
    expect(classifyFile('ios/my.swiftlint.yml')).toBe('owned');
    expect(classifyFile('ios/.swiftlint.yml.bak')).toBe('owned');
  });
});

describe('the seeded config of a repository with Swift', () => {
  it('has no stacks key when there is no Swift', () => {
    expect(configOf([])).not.toHaveProperty('stacks');
  });

  it('gets a TypeScript stack that excludes each Swift root, and a Swift stack per root', () => {
    expect(configOf(['ios', 'mac'])).toMatchObject({
      baseBranch: 'main',
      stacks: [
        { pack: 'typescript', root: '.', exclude: ['ios/**', 'mac/**'] },
        { pack: 'swift', root: 'ios' },
        { pack: 'swift', root: 'mac' },
      ],
    });
  });

  it('gets only the Swift stack when the repository itself is the Swift root', () => {
    expect(configOf(['.'])).toMatchObject({
      stacks: [{ pack: 'swift', root: '.' }],
    });
    expect(configOf(['.', 'Tools'])).toMatchObject({
      stacks: [
        { pack: 'swift', root: '.' },
        { pack: 'swift', root: 'Tools' },
      ],
    });
  });

  it('seeds no pins, no allowlist and no scope: those are the adopter’s', () => {
    const [, swift] = (configOf(['ios']) as { stacks: object[] }).stacks;
    expect(swift).toStrictEqual({ pack: 'swift', root: 'ios' });
  });
});

function notes(
  swift: RepoFacts['swift'],
  current: Record<string, string> = {},
): readonly string[] {
  return planScaffold({
    facts: facts(swift),
    decisions: DECISIONS,
    desired: {},
    current,
  }).warnings;
}

const NEEDS =
  'A Swift stack needs macOS with Xcode ("developerDir" on the stack when ' +
  '`xcode-select -p` is the Command Line Tools). SwiftLint, SwiftFormat, ' +
  'Periphery and ast-grep each run only once the stack’s "tools" pins its ' +
  'exact version, so until then the stack builds and tests and lints ' +
  'nothing. Set "mutate" to hold code to the coverage floor. With the ' +
  'stack in the config, init writes a CI workflow with a Linux job ' +
  '(`--stack=typescript`) and a macOS job (`--stack=swift`), and seeds ' +
  '.github/guardrails/swift-ci-setup.sh: keep its Xcode version and tool ' +
  'pins in step with "tools".';

describe('the plan’s note about Swift', () => {
  it('says nothing for a repository with no Swift, or one that already has the stack', () => {
    expect(
      notes({ roots: [], hasStack: false, hasConfig: false }),
    ).toStrictEqual([]);
    expect(
      notes({ roots: ['ios'], hasStack: true, hasConfig: true }),
    ).toStrictEqual([]);
    expect(notes({ roots: [], hasStack: true, hasConfig: true })).toStrictEqual(
      [],
    );
  });

  it('says the seeded config has the stack, when init is about to write the config', () => {
    expect(
      notes({ roots: ['ios', 'mac'], hasStack: false, hasConfig: false }),
    ).toStrictEqual([
      'Swift packages were found under ios, mac, and the guardrails.config.json ' +
        `this seeds has a "swift" stack for each. ${NEEDS}`,
    ]);
  });

  it('says what to add, when the config is already there and init will not touch it', () => {
    expect(
      notes(
        { roots: ['ios'], hasStack: false, hasConfig: false },
        { 'guardrails.config.json': '{}' },
      ),
    ).toStrictEqual([
      'Swift packages were found under ios, and guardrails.config.json has ' +
        'no "swift" stack, so nothing gates them. init never edits an ' +
        'existing config: add a "stacks" entry { "pack": "swift", "root": ' +
        '"<root>" } for each, and exclude "<root>/**" from the typescript ' +
        `stack. ${NEEDS}`,
    ]);
  });
});

const WORKFLOW = '.github/workflows/guardrails.yml';
const SETUP = '.github/guardrails/swift-ci-setup.sh';

function template(relative: string): string {
  return readFileSync(path.join(templatesRoot(), relative), 'utf8');
}

function desiredWith(swift: RepoFacts['swift']): Record<string, string> {
  return buildDesiredFiles(facts(swift), DECISIONS);
}

/**
The `run` lines of the workflow job `job`, in order.
*/
function runsOf(workflow: string, job: string): string[] {
  const [, body = ''] = workflow.split(`\n  ${job}:\n`);
  const [steps = ''] = body.split(/\n {2}\S/u, 1);
  return steps
    .split('\n')
    .map((line) => line.trim().replace(/^- /u, ''))
    .filter((line) => line.startsWith('run: '))
    .map((line) => line.slice('run: '.length));
}

/**
A workflow's text from its name to its jobs: triggers and permissions.
*/
function headOf(workflow: string): string {
  return workflow.slice(workflow.indexOf('name:'), workflow.indexOf('jobs:'));
}

describe('the CI workflow of a repository with Swift (#393)', () => {
  const twoStacks = template('workflows/guardrails-two-stacks.yml');

  it('is the one Linux job for a repository with no Swift', () => {
    expect(
      desiredWith({ roots: [], hasStack: false, hasConfig: false })[WORKFLOW],
    ).toBe(template('workflows/guardrails.yml'));
  });

  it('has a job per stack when the config init seeds will have a Swift stack', () => {
    expect(
      desiredWith({ roots: ['ios'], hasStack: false, hasConfig: false })[
        WORKFLOW
      ],
    ).toBe(twoStacks);
  });

  it('has a job per stack when the existing config has a Swift stack', () => {
    expect(
      desiredWith({ roots: ['ios'], hasStack: true, hasConfig: true })[
        WORKFLOW
      ],
    ).toBe(twoStacks);
  });

  it('stays the one job for an existing config with no Swift stack: nothing gates the Swift yet', () => {
    expect(
      desiredWith({ roots: ['ios'], hasStack: false, hasConfig: true })[
        WORKFLOW
      ],
    ).toBe(template('workflows/guardrails.yml'));
  });

  it('runs the TypeScript stacks on Linux, and the sanction check there once', () => {
    expect(twoStacks).toMatch(
      /\n {2}guardrails:\n {4}runs-on: ubuntu-latest\n/u,
    );
    expect(runsOf(twoStacks, 'guardrails')).toStrictEqual([
      'npm ci',
      'node ./node_modules/guardrails-core/dist/cli.mjs gate --mode=ci --stack=typescript',
      'node ./node_modules/guardrails-core/dist/cli.mjs sanctions-check',
    ]);
  });

  it('runs the Swift stacks on a standard hosted macOS runner, after the seeded setup', () => {
    expect(twoStacks).toMatch(
      /\n {2}guardrails-swift:\n {4}runs-on: macos-26\n/u,
    );
    expect(runsOf(twoStacks, 'guardrails-swift')).toStrictEqual([
      'npm ci',
      `bash ${SETUP} "$RUNNER_TEMP/swift-tools"`,
      'node ./node_modules/guardrails-core/dist/cli.mjs gate --mode=ci --stack=swift',
    ]);
  });

  it('keeps the rest of the one-job workflow: its triggers, permissions and checkout', () => {
    const single = template('workflows/guardrails.yml');
    expect(headOf(twoStacks)).toBe(headOf(single));
    expect(twoStacks.match(/fetch-depth: 0/gu)).toHaveLength(2);
  });
});

describe('the Swift CI setup script (#393)', () => {
  it('is seeded once, beside the workflow, when the Swift is gated', () => {
    expect(
      desiredWith({ roots: ['ios'], hasStack: false, hasConfig: false })[SETUP],
    ).toBe(template('github/guardrails/swift-ci-setup.sh'));
    expect(
      desiredWith({ roots: ['ios'], hasStack: true, hasConfig: true })[SETUP],
    ).toBe(template('github/guardrails/swift-ci-setup.sh'));
    expect(classifyFile(SETUP)).toBe('seed-once');
  });

  it('is not seeded when nothing gates Swift', () => {
    expect(
      desiredWith({ roots: [], hasStack: false, hasConfig: false })[SETUP],
    ).toBeUndefined();
    expect(
      desiredWith({ roots: ['ios'], hasStack: false, hasConfig: true })[SETUP],
    ).toBeUndefined();
  });

  it('writes the same files when the Swift is gated, plus the setup script', () => {
    const ungated = desiredWith({
      roots: ['ios'],
      hasStack: false,
      hasConfig: true,
    });
    const gated = desiredWith({
      roots: ['ios'],
      hasStack: true,
      hasConfig: true,
    });
    expect(new Set(Object.keys(gated))).toStrictEqual(
      new Set([...Object.keys(ungated), SETUP]),
    );
  });

  it('swaps only the workflow for the two-job one, leaving every other template alone', () => {
    const ungated = desiredWith({
      roots: ['ios'],
      hasStack: false,
      hasConfig: true,
    });
    const gated = desiredWith({
      roots: ['ios'],
      hasStack: true,
      hasConfig: true,
    });
    for (const key of [
      '.claude/agents/guardrail-fixer.md',
      '.githooks/pre-commit',
      '.githooks/pre-push',
      '.codex/hooks.json',
    ]) {
      expect(gated[key]).toBe(ungated[key]);
    }
    expect(gated[WORKFLOW]).not.toBe(ungated[WORKFLOW]);
  });

  it('pins each tool where guardrails-core’s recordings were made', () => {
    const script = template('github/guardrails/swift-ci-setup.sh');
    const table = new Map(
      script
        .matchAll(/^([a-z-]+)\|([0-9.]+)\|/gmu)
        .map(([, tool = '', pin = '']) => [tool, pin] as const),
    );
    expect(Object.fromEntries(table)).toStrictEqual(TOOL_PINS);
  });

  it('reads each version whole, so a tool still writing after its version line passes', () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'guardrails-ci-setup-'));
    try {
      const bin = path.join(sandbox, 'bin');
      const xcodeHome = path.join(sandbox, 'Applications');
      mkdirSync(bin);
      mkdirSync(path.join(xcodeHome, 'Xcode_26.6.app/Contents/Developer'), {
        recursive: true,
      });
      // Each prints its version, then more once a reader could have stopped:
      // xcodebuild -version aborted on that broken pipe on a hosted runner.
      const fake = (name: string, version: string): void => {
        writeFileSync(
          path.join(bin, name),
          `#!/bin/sh\necho '${version}'\nsleep 0.2\necho 'Build version 17F42'\n`,
          { mode: 0o755 },
        );
      };
      fake('xcodebuild', 'Xcode 26.6');
      for (const [tool, pin] of Object.entries(TOOL_PINS)) {
        fake(tool, pin);
      }
      writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nexit 1\n', {
        mode: 0o755,
      });
      const run = spawnSync(
        'bash',
        [
          path.join(templatesRoot(), 'github/guardrails/swift-ci-setup.sh'),
          path.join(sandbox, 'tools'),
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            XCODE_APPLICATIONS: xcodeHome,
          },
        },
      );
      expect(run.stderr).toBe('');
      expect(run.stdout.split('\n').filter(Boolean)).toStrictEqual([
        `Xcode 26.6: ${xcodeHome}/Xcode_26.6.app/Contents/Developer`,
        ...Object.entries(TOOL_PINS).map(
          ([tool, pin]) => `${tool} ${pin}: already on PATH`,
        ),
      ]);
      expect(run.status).toBe(0);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
    // It starts a dozen scripts it has just written, and macOS checks each new
    // executable before its first run: 3 s to 10 s in all.
  }, 60_000);
});

describe('the whole-scope Swift mutation workflow (#395)', () => {
  const mutation = template('workflows/guardrails-swift-mutation.yml');

  it('is written by no init: the owner copies it in', () => {
    const desired = desiredWith({
      roots: ['ios'],
      hasStack: true,
      hasConfig: true,
    });

    expect(
      Object.entries(desired).filter(
        ([file, text]) => file.includes('mutation') || text === mutation,
      ),
    ).toStrictEqual([]);
  });

  it('runs on main and by hand, never on a pull request, and can only read', () => {
    const head = headOf(mutation);

    expect(head).toContain(
      'on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n',
    );
    expect(head).toContain('permissions:\n  contents: read\n');
    expect(head).not.toContain('pull_request');
  });

  it('sets the runner up as the gate’s Swift job does, then mutates everything', () => {
    const gate = runsOf(
      template('workflows/guardrails-two-stacks.yml'),
      'guardrails-swift',
    );

    expect(runsOf(mutation, 'swift-mutation')).toStrictEqual([
      ...gate.slice(0, -1),
      'node ./node_modules/guardrails-core/dist/cli.mjs swift-mutate --all',
    ]);
    expect(mutation).toContain('runs-on: macos-26\n');
  });

  it('uploads what the run wrote, when it failed too, from a hidden directory', () => {
    const upload = mutation.slice(mutation.indexOf('actions/upload-artifact'));

    expect(upload).toContain('if: always()');
    expect(upload).toContain('include-hidden-files: true');
    for (const kept of [`*/report.json`, 'ledger.jsonl', '.run/']) {
      expect(upload).toContain(`${MUTATION_DIRECTORY}/${kept}\n`);
    }
  });
});
