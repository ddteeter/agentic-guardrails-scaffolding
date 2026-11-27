/**
 * What `sanctions-check` says about a Swift stack's loosenings since the
 * merge base (`QUESTIONS.md` entries 10 and 21): an import count that went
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
        [{ ...same, mutation: { operators: ['MethodSwap'], workers: 8 } }],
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
    ]);
  });
});
