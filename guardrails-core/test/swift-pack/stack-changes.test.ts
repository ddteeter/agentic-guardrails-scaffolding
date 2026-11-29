/**
 * What `sanctions-check` says about a Swift stack's loosenings since the
 * merge base (the Swift pack design, Owner decisions 10 and 21): an import count that went
 * down, and any change to what mutation testing covers. Printed for the
 * reviewer, as a new grant is; never a failure.
 */

import { describe, expect, it } from 'vitest';

import type { StackConfig } from '../../src/packs/pack.js';
import { stackChangeReport } from '../../src/swift-pack/stack-changes.js';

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

const TYPESCRIPT: StackConfig = {
  pack: 'typescript',
  root: '.',
  exclude: [],
  wholeProjectTrigger: 'always',
  debugTargets: [],
  mutate: ['src/**'],
};

describe('stackChangeReport', () => {
  it('says nothing when nothing it watches changed', () => {
    const same = stack({
      mutate: ['ios/**'],
      mutateExclude: ['ios/UI/**'],
      mutation: { operators: ['MethodSwap'], workers: 2 },
      importCounts: { rules: 6, names: 19 },
    });

    expect(
      stackChangeReport(
        [same],
        [{ ...same, importCounts: { rules: 7, names: 19 } }],
      ),
    ).toStrictEqual([]);
    expect(stackChangeReport([], [])).toStrictEqual([]);
  });

  it('says nothing of a stack that is not Swift', () => {
    expect(
      stackChangeReport([TYPESCRIPT], [{ ...TYPESCRIPT, mutate: [] }]),
    ).toStrictEqual([]);
  });

  it('lists each import count that went down, under its own heading', () => {
    expect(
      stackChangeReport(
        [stack({ importCounts: { rules: 6, names: 19 } })],
        [stack({ importCounts: { rules: 5, names: 17 } })],
      ),
    ).toStrictEqual([
      'guardrails: 2 import count(s) LOWERED on this branch: a rule or a ' +
        'name was removed from a Swift stack’s import rules (reviewed by ' +
        'merging this pull request):',
      '  - ios: importCounts.rules 6 → 5',
      '  - ios: importCounts.names 19 → 17',
    ]);
  });

  it('counts a count that is no longer declared as lowered to nothing', () => {
    expect(
      stackChangeReport(
        [stack({ importCounts: { rules: 6, names: 19 } })],
        [stack({ importCounts: { names: 19 } })],
      ),
    ).toStrictEqual([
      'guardrails: 1 import count(s) LOWERED on this branch: a rule or a ' +
        'name was removed from a Swift stack’s import rules (reviewed by ' +
        'merging this pull request):',
      '  - ios: importCounts.rules 6 → not set',
    ]);
  });

  it('does not list a count that went up, stayed, or is new', () => {
    expect(
      stackChangeReport(
        [stack({ importCounts: { rules: 6 } })],
        [stack({ importCounts: { rules: 7, names: 3 } })],
      ),
    ).toStrictEqual([]);
    expect(
      stackChangeReport(
        [stack({ importCounts: { rules: 0 } })],
        [stack({ importCounts: {} })],
      ),
    ).toStrictEqual([]);
  });

  it('lists every change to what mutation testing covers, whichever way it goes', () => {
    expect(
      stackChangeReport(
        [
          stack({
            mutate: ['ios/Packages/*/Sources/**', 'ios/Extra/**'],
            mutateExclude: ['ios/Packages/UI/**'],
            mutation: { operators: 'default' },
          }),
        ],
        [
          stack({
            mutate: ['ios/Packages/*/Sources/**'],
            mutateExclude: ['ios/Packages/UI/**', 'ios/Packages/Gen/**'],
            mutation: { operators: ['EqualityOperator'] },
          }),
        ],
      ),
    ).toStrictEqual([
      'guardrails: 3 change(s) on this branch to what Swift mutation ' +
        'testing covers (reviewed by merging this pull request):',
      '  - ios: mutate ["ios/Packages/*/Sources/**","ios/Extra/**"] → ' +
        '["ios/Packages/*/Sources/**"]',
      '  - ios: mutateExclude ["ios/Packages/UI/**"] → ' +
        '["ios/Packages/UI/**","ios/Packages/Gen/**"]',
      '  - ios: mutation.operators "default" → ["EqualityOperator"]',
    ]);
  });

  it('lists every other setting of a stack that changed, under a heading of its own', () => {
    const base = stack({
      exclude: ['ios/Gen/**'],
      debugTargets: ['Hooks'],
      developerDir: '/Applications/Xcode.app/Contents/Developer',
      tools: { swiftlint: '0.65.1', periphery: '3.8.0' },
      packages: ['ios/Packages/*', 'ios/App'],
      allowlist: [{ identity: 'a', version: '1.0.0' }],
      allowPluginsIn: [],
      importRules: 'ios/guardrails-imports.json',
      mutation: {
        operators: 'default',
        workers: 2,
        timeoutFactor: 1.5,
        timeoutMs: 5000,
        buildTimeoutMs: 120_000,
      },
    });
    const head = stack({
      exclude: ['ios/Gen/**', 'ios/Sources/Core/**'],
      wholeProjectTrigger: 'always',
      debugTargets: ['Hooks', 'Sources'],
      developerDir: '/Applications/Xcode-beta.app/Contents/Developer',
      tools: { swiftlint: '0.65.1' },
      packages: ['ios/App'],
      allowlist: [
        { identity: 'a', version: '1.0.0' },
        { identity: 'b', version: '2.0.0' },
      ],
      allowPluginsIn: ['**'],
      requiredSettings: [],
      importRules: 'Tools/loose.json',
      dupesExclude: ['ios/**/Views/**'],
      app: { xcodegen: 'ios/project.yml', scheme: 'Other' },
      mutation: {
        operators: 'default',
        workers: 8,
        timeoutFactor: 9,
        timeoutMs: 1,
        buildTimeoutMs: 4000,
      },
    });

    expect(stackChangeReport([base], [head])).toStrictEqual([
      'guardrails: 16 other change(s) on this branch to a Swift stack’s ' +
        'settings (reviewed by merging this pull request):',
      '  - ios: exclude ["ios/Gen/**"] → ["ios/Gen/**","ios/Sources/Core/**"]',
      '  - ios: wholeProjectTrigger "stack-changes" → "always"',
      '  - ios: debugTargets ["Hooks"] → ["Hooks","Sources"]',
      '  - ios: developerDir "/Applications/Xcode.app/Contents/Developer" → ' +
        '"/Applications/Xcode-beta.app/Contents/Developer"',
      '  - ios: tools {"swiftlint":"0.65.1","periphery":"3.8.0"} → ' +
        '{"swiftlint":"0.65.1"}',
      '  - ios: packages ["ios/Packages/*","ios/App"] → ["ios/App"]',
      '  - ios: allowlist [{"identity":"a","version":"1.0.0"}] → ' +
        '[{"identity":"a","version":"1.0.0"},' +
        '{"identity":"b","version":"2.0.0"}]',
      '  - ios: allowPluginsIn [] → ["**"]',
      '  - ios: requiredSettings not set → []',
      '  - ios: importRules "ios/guardrails-imports.json" → "Tools/loose.json"',
      '  - ios: dupesExclude not set → ["ios/**/Views/**"]',
      '  - ios: app not set → ' +
        '{"xcodegen":"ios/project.yml","scheme":"Other"}',
      '  - ios: mutation.workers 2 → 8',
      '  - ios: mutation.timeoutFactor 1.5 → 9',
      '  - ios: mutation.timeoutMs 5000 → 1',
      '  - ios: mutation.buildTimeoutMs 120000 → 4000',
    ]);
  });

  it('says a Swift stack is gone, or new, by its pack', () => {
    const heading =
      'guardrails: 1 other change(s) on this branch to a Swift stack’s ' +
      'settings (reviewed by merging this pull request):';
    expect(
      stackChangeReport([stack({ root: 'gone', exclude: ['a'] })], []),
    ).toStrictEqual([heading, '  - gone: pack "swift" → not set']);
    expect(
      stackChangeReport([], [stack({ root: 'new', exclude: ['a'] })]),
    ).toStrictEqual([heading, '  - new: pack not set → "swift"']);
  });

  it('reads a key that was or is not set as not set', () => {
    expect(
      stackChangeReport(
        [stack({ mutate: ['ios/**'] })],
        [stack({ mutation: { operators: ['MethodSwap'] } })],
      ),
    ).toStrictEqual([
      'guardrails: 2 change(s) on this branch to what Swift mutation ' +
        'testing covers (reviewed by merging this pull request):',
      '  - ios: mutate ["ios/**"] → not set',
      '  - ios: mutation.operators not set → ["MethodSwap"]',
    ]);
  });

  it('matches stacks by root: a stack that is new or gone is measured against nothing', () => {
    expect(
      stackChangeReport(
        [
          stack({
            root: 'gone',
            mutate: ['gone/**'],
            importCounts: { rules: 2 },
          }),
          stack({ root: 'ios', mutate: ['ios/**'] }),
        ],
        [
          stack({ root: 'ios', mutate: ['ios/**'] }),
          stack({ root: 'new', mutateExclude: ['new/x/**'] }),
        ],
      ),
    ).toStrictEqual([
      'guardrails: 1 import count(s) LOWERED on this branch: a rule or a ' +
        'name was removed from a Swift stack’s import rules (reviewed by ' +
        'merging this pull request):',
      '  - gone: importCounts.rules 2 → not set',
      'guardrails: 2 change(s) on this branch to what Swift mutation ' +
        'testing covers (reviewed by merging this pull request):',
      '  - new: mutateExclude not set → ["new/x/**"]',
      '  - gone: mutate ["gone/**"] → not set',
      'guardrails: 2 other change(s) on this branch to a Swift stack’s ' +
        'settings (reviewed by merging this pull request):',
      '  - new: pack not set → "swift"',
      '  - gone: pack "swift" → not set',
    ]);
  });
});
