import { describe, expect, it } from 'vitest';

import type { StackConfig } from '../../src/packs/pack.js';
import { isInMutationScope } from '../../src/swift-pack/mutation-scope.js';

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

describe('isInMutationScope', () => {
  const scoped = stack({
    mutate: ['ios/Packages/*/Sources/**', 'ios/Extra/*.swift'],
    mutateExclude: ['ios/Packages/UI/**', 'ios/Packages/**/Generated/**'],
  });

  it('holds a Swift file that matches a mutate glob', () => {
    expect(
      isInMutationScope(scoped, 'ios/Packages/Domain/Sources/Domain/A.swift'),
    ).toBe(true);
    expect(isInMutationScope(scoped, 'ios/Extra/B.swift')).toBe(true);
  });

  it('does not hold a file no mutate glob matches', () => {
    expect(
      isInMutationScope(
        scoped,
        'ios/Packages/Domain/Tests/DomainTests/A.swift',
      ),
    ).toBe(false);
    expect(isInMutationScope(scoped, 'ios/App/Main.swift')).toBe(false);
  });

  it('does not hold a file a mutateExclude glob takes back out', () => {
    expect(
      isInMutationScope(scoped, 'ios/Packages/UI/Sources/UI/View.swift'),
    ).toBe(false);
    expect(
      isInMutationScope(
        scoped,
        'ios/Packages/Domain/Sources/Domain/Generated/Api.swift',
      ),
    ).toBe(false);
  });

  it('holds only Swift files', () => {
    expect(
      isInMutationScope(scoped, 'ios/Packages/Domain/Sources/Domain/data.json'),
    ).toBe(false);
  });

  it('holds nothing for a stack with no mutate key', () => {
    expect(
      isInMutationScope(
        stack({ mutateExclude: ['ios/Other/**'] }),
        'ios/Packages/Domain/Sources/Domain/A.swift',
      ),
    ).toBe(false);
  });

  it('holds everything mutate names when nothing is excluded', () => {
    expect(
      isInMutationScope(
        stack({ mutate: ['ios/**'] }),
        'ios/Packages/UI/Sources/UI/View.swift',
      ),
    ).toBe(true);
  });
});
