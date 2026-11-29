/**
 * The import-count check on every rung (the Swift pack design, Owner
 * decisions 10 and 21):
 * like the sanction counts it is file reads, so `runVerify` carries it
 * whatever changed, and a rule deleted from a Swift stack's import rules
 * blocks where it was deleted instead of in review.
 */

import { describe, expect, it } from 'vitest';

import type { Exec } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import { runVerify } from '../../src/verify/index.js';

const nothingChanged: Exec = () =>
  Promise.resolve({ stdout: '', stderr: '', code: 0 });

const IOS: StackConfig = {
  pack: 'swift',
  root: 'ios',
  exclude: [],
  wholeProjectTrigger: 'stack-changes',
  debugTargets: [],
  importCounts: { rules: 2, names: 7 },
};

const TYPESCRIPT: StackConfig = {
  pack: 'typescript',
  root: '.',
  exclude: ['ios/**'],
  wholeProjectTrigger: 'always',
  debugTargets: [],
};

const TWO_RULES = JSON.stringify({
  layers: { domain: ['Core'] },
  forbidden: [
    { name: 'no-ui', from: 'domain', modules: ['SwiftUI', 'UIKit'] },
    { name: 'undeclared', rule: 'undeclared' },
  ],
});

const ONE_RULE = JSON.stringify({
  layers: { domain: ['Core'] },
  forbidden: [{ name: 'no-ui', from: 'domain', modules: ['SwiftUI', 'UIKit'] }],
});

async function drifts(
  stacks: StackConfig[] | undefined,
  rules: string | undefined,
  changedScope?: 'staged',
): Promise<string[]> {
  const { violations } = await runVerify({
    repoRoot: '/repo',
    baseBranch: 'main',
    exec: nothingChanged,
    ...(stacks !== undefined && { stacks }),
    ...(changedScope !== undefined && { changedScope }),
    readSource: (file) =>
      file === 'ios/guardrails-imports.json' ? rules : undefined,
  });
  return violations
    .filter(({ ruleId }) => ruleId === 'guardrails/import-count-drift')
    .map(({ file, message }) => `${file}: ${message.split('.', 1)[0] ?? ''}`);
}

describe('runVerify and the import counts', () => {
  it('is silent when the rules file holds what the stack declares', async () => {
    expect(await drifts([TYPESCRIPT, IOS], TWO_RULES)).toStrictEqual([]);
  });

  it('reports a rule deleted from the file, against the config, though nothing changed', async () => {
    // The rule is gone, and its two names with it.
    expect(await drifts([TYPESCRIPT, IOS], ONE_RULE)).toStrictEqual([
      'guardrails.config.json: The Swift stack at "ios" declares 2 import ' +
        'rule(s) (importCounts',
      'guardrails.config.json: The Swift stack at "ios" declares 7 import ' +
        'name(s) (importCounts',
    ]);
  });

  it('reports it at the staged scope too, where the commit rung reads it', async () => {
    expect(await drifts([IOS], ONE_RULE, 'staged')).toHaveLength(2);
  });

  it('asks nothing of a repository with no stacks', async () => {
    expect(await drifts(undefined, TWO_RULES)).toStrictEqual([]);
  });
});
