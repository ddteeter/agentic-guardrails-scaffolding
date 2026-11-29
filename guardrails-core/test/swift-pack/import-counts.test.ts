/**
 * The held counts of a Swift stack's import rules (the Swift pack design,
 * Owner decisions 10 and 21): how many rules the file has, and how many names. The diff
 * auditor reads added lines, so a deleted rule, layer member or module is
 * invisible to it; a count that no longer matches is not.
 */

import { describe, expect, it } from 'vitest';

import type { StackConfig } from '../../src/packs/pack.js';
import {
  countImportRules,
  importCountDrift,
  toImportCountViolations,
} from '../../src/swift-pack/import-counts.js';

const RULES = JSON.stringify({
  layers: {
    domain: ['DialedDomain', 'DialedPlatform', '*Feature'],
    adapters: ['DialedAdapters'],
    broken: 'NotAList',
  },
  forbidden: [
    { name: 'no-undeclared-import', rule: 'undeclared' },
    { name: 'domain-has-no-ui', from: 'domain', modules: ['SwiftUI', 'UIKit'] },
    { name: 'frameworks', from: '!adapters', modules: ['HealthKit'] },
    { name: 'odd', modules: 'NotAList' },
    'not a rule',
  ],
});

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

function reader(files: Record<string, string>) {
  return (file: string) => files[file];
}

/**
The names a file holding only `rule` is counted to hold.
*/
function namesOfRule(rule: unknown): number {
  return countImportRules(JSON.stringify({ forbidden: [rule] })).names;
}

describe('countImportRules', () => {
  it('counts the entries of forbidden, and the names in the layers and in each rule', () => {
    // Rules: all five entries, read or not. Names: 3 + 1 layer members (a
    // layer that is not a list holds none); then per rule one for each key
    // and one for each module: 2, 2 + 2, 2 + 1, 2 (a `modules` that is not
    // a list is one value), and none for an entry that is not an object.
    expect(countImportRules(RULES)).toStrictEqual({ rules: 5, names: 15 });
  });

  it('counts a rule’s every key, so a key deleted on its own changes the count', () => {
    const rule = { name: 'only-debug', from: '!debug', to: 'debug' };
    const without = { name: 'only-debug', from: '!debug' };
    expect([namesOfRule(rule), namesOfRule(without)]).toStrictEqual([3, 2]);
  });

  it('counts a key that holds an empty list as holding nothing', () => {
    expect(
      countImportRules('{"forbidden": [{"name": "a", "modules": []}]}'),
    ).toStrictEqual({ rules: 1, names: 1 });
  });

  it.each([
    ['an empty object', '{}'],
    ['no layers and no rules', '{"layers": {}, "forbidden": []}'],
    [
      'layers and forbidden of the wrong shape',
      '{"layers": [1], "forbidden": {"a": 1}}',
    ],
    ['a list', '[{"forbidden": [1]}]'],
    ['text that is not JSON', 'forbidden: ['],
    ['nothing', ''],
  ])('counts none in %s', (_name, text) => {
    expect(countImportRules(text)).toStrictEqual({ rules: 0, names: 0 });
  });

  it('counts a layer’s members whatever they are', () => {
    expect(
      countImportRules('{"layers": {"a": ["x", 3, null]}, "forbidden": []}'),
    ).toStrictEqual({ rules: 0, names: 3 });
  });
});

describe('importCountDrift', () => {
  const FILE = 'ios/guardrails-imports.json';

  it('is none when each declared count is the file’s', () => {
    expect(
      importCountDrift(
        [stack({ importCounts: { rules: 5, names: 15 } })],
        reader({ [FILE]: RULES }),
      ),
    ).toStrictEqual([]);
  });

  it('names each count that differs, in either direction', () => {
    expect(
      importCountDrift(
        [stack({ importCounts: { rules: 6, names: 5 } })],
        reader({ [FILE]: RULES }),
      ),
    ).toStrictEqual([
      { root: 'ios', file: FILE, what: 'rules', declared: 6, found: 5 },
      { root: 'ios', file: FILE, what: 'names', declared: 5, found: 15 },
    ]);
  });

  it('holds a file with rules to a count even when the stack declares none', () => {
    expect(
      importCountDrift([stack()], reader({ [FILE]: RULES })),
    ).toStrictEqual([
      { root: 'ios', file: FILE, what: 'rules', declared: undefined, found: 5 },
      {
        root: 'ios',
        file: FILE,
        what: 'names',
        declared: undefined,
        found: 15,
      },
    ]);
  });

  it('holds a stack that declares one count to the other too', () => {
    expect(
      importCountDrift(
        [stack({ importCounts: { rules: 5 } })],
        reader({ [FILE]: RULES }),
      ),
    ).toStrictEqual([
      {
        root: 'ios',
        file: FILE,
        what: 'names',
        declared: undefined,
        found: 15,
      },
    ]);
  });

  it('asks nothing of a stack with no rules file and no count', () => {
    expect(importCountDrift([stack()], reader({}))).toStrictEqual([]);
  });

  it('asks nothing of a stack whose file holds nothing and which declares nothing, or zero', () => {
    const empty = reader({ [FILE]: '{"layers": {}, "forbidden": []}' });

    expect(importCountDrift([stack()], empty)).toStrictEqual([]);
    expect(
      importCountDrift(
        [stack({ importCounts: { rules: 0, names: 0 } })],
        empty,
      ),
    ).toStrictEqual([]);
  });

  it('reads a deleted file as every rule gone', () => {
    expect(
      importCountDrift(
        [stack({ importCounts: { rules: 5, names: 15 } })],
        reader({}),
      ),
    ).toStrictEqual([
      { root: 'ios', file: FILE, what: 'rules', declared: 5, found: 0 },
      { root: 'ios', file: FILE, what: 'names', declared: 15, found: 0 },
    ]);
  });

  it('reads the file the stack names, and only Swift stacks', () => {
    const asked: string[] = [];
    const drift = importCountDrift(
      [
        {
          pack: 'typescript',
          root: '.',
          exclude: [],
          wholeProjectTrigger: 'always',
          debugTargets: [],
        },
        stack({ importRules: 'config/imports.json' }),
        stack({ root: 'mac' }),
      ],
      (file) => {
        asked.push(file);
        return file === 'config/imports.json' ? RULES : undefined;
      },
    );

    expect(asked).toStrictEqual([
      'config/imports.json',
      'mac/guardrails-imports.json',
    ]);
    expect(drift.map(({ root, file }) => [root, file])).toStrictEqual([
      ['ios', 'config/imports.json'],
      ['ios', 'config/imports.json'],
    ]);
  });
});

describe('toImportCountViolations', () => {
  it('files each against the config, where a count is changed and approved', () => {
    expect(
      toImportCountViolations(
        [
          {
            root: 'ios',
            file: 'ios/guardrails-imports.json',
            what: 'rules',
            declared: 6,
            found: 5,
          },
          {
            root: 'ios',
            file: 'ios/guardrails-imports.json',
            what: 'names',
            declared: undefined,
            found: 15,
          },
        ],
        'guardrails.config.json',
      ),
    ).toStrictEqual([
      {
        ruleId: 'guardrails/import-count-drift',
        file: 'guardrails.config.json',
        message:
          'The Swift stack at "ios" declares 6 import rule(s) ' +
          '(importCounts.rules) and ios/guardrails-imports.json has 5. A ' +
          'rule was removed or added without the count being changed with ' +
          'it. Removing one loosens a boundary, and the count is where ' +
          'that is approved: ask the developer before changing it, as for ' +
          'a sanction.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
      {
        ruleId: 'guardrails/import-count-drift',
        file: 'guardrails.config.json',
        message:
          'The Swift stack at "ios" declares no count of import name(s) ' +
          '(importCounts.names) and ios/guardrails-imports.json has 15 ' +
          '(layer members, and each rule’s keys and modules). A count ' +
          'nobody wrote protects nothing: a name deleted from the file ' +
          'would loosen a boundary with no line added for the diff ' +
          'auditor to see. Ask the developer before adding it, as for a ' +
          'sanction.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
  });

  it('says what a name is when the names differ', () => {
    const [violation] = toImportCountViolations(
      [
        {
          root: 'ios',
          file: 'ios/guardrails-imports.json',
          what: 'names',
          declared: 9,
          found: 15,
        },
      ],
      'guardrails.config.json',
    );

    expect(violation?.message).toBe(
      'The Swift stack at "ios" declares 9 import name(s) ' +
        '(importCounts.names) and ios/guardrails-imports.json has 15. A ' +
        'layer member, or a key or a module of a rule, was removed or ' +
        'added without the count being changed with it. Removing one ' +
        'loosens a boundary, and the count is where that is approved: ask ' +
        'the developer before changing it, as for a sanction.',
    );
  });
});
