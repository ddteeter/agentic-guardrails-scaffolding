/**
 * What `guardrails init` does for a repository that holds Swift (GR-11):
 * the SwiftLint seed under each Swift root, the `stacks` block of a freshly
 * seeded config, and the note the plan carries.
 */

import { describe, expect, it } from 'vitest';

import type { RepoFacts } from '../../src/scaffold/detect.js';
import {
  type ScaffoldDecisions,
  classifyFile,
  planScaffold,
} from '../../src/scaffold/plan.js';
import { SWIFTLINT_SEED } from '../../src/scaffold/seeds.js';
import { buildDesiredFiles } from '../../src/scaffold/templates.js';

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
  return buildDesiredFiles(facts({ roots, hasStack: false }), DECISIONS);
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
  'nothing. Set "mutate" to hold code to the coverage floor, and give a ' +
  'Linux CI job `--stack=typescript`.';

describe('the plan’s note about Swift', () => {
  it('says nothing for a repository with no Swift, or one that already has the stack', () => {
    expect(notes({ roots: [], hasStack: false })).toStrictEqual([]);
    expect(notes({ roots: ['ios'], hasStack: true })).toStrictEqual([]);
    expect(notes({ roots: [], hasStack: true })).toStrictEqual([]);
  });

  it('says the seeded config has the stack, when init is about to write the config', () => {
    expect(notes({ roots: ['ios', 'mac'], hasStack: false })).toStrictEqual([
      'Swift packages were found under ios, mac, and the guardrails.config.json ' +
        `this seeds has a "swift" stack for each. ${NEEDS}`,
    ]);
  });

  it('says what to add, when the config is already there and init will not touch it', () => {
    expect(
      notes(
        { roots: ['ios'], hasStack: false },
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
