/**
 * `swift-imports` (GR-08): reading the imports of a Swift file, reading the
 * import rules file, and holding one to the other.
 */

import { describe, expect, it } from 'vitest';

import {
  type ImportRules,
  type TargetImports,
  importViolations,
  importsIn,
  parseImportRules,
} from '../../src/swift-pack/swift-imports.js';

describe('importsIn', () => {
  it('reads each import with its line, and whether it is testable', () => {
    expect(
      importsIn(
        [
          'import Foundation',
          '@testable import Demo',
          'public import Core',
          '@_exported @preconcurrency import Kit',
          '    import Indented',
        ].join('\n'),
      ),
    ).toStrictEqual([
      { module: 'Foundation', line: 1, isTestable: false },
      { module: 'Demo', line: 2, isTestable: true },
      { module: 'Core', line: 3, isTestable: false },
      { module: 'Kit', line: 4, isTestable: false },
      { module: 'Indented', line: 5, isTestable: false },
    ]);
  });

  it('reads the module of a submodule or a single-declaration import', () => {
    expect(
      importsIn(
        [
          'import Foo.Bar',
          'import struct Kit.Thing',
          'import class Kit.Other',
          'import enum A.B',
          'import protocol C.D',
          'import typealias E.F',
          'import func G.h',
          'import let I.j',
          'import var K.l',
        ].join('\n'),
      ).map(({ module }) => module),
    ).toStrictEqual(['Foo', 'Kit', 'Kit', 'A', 'C', 'E', 'G', 'I', 'K']);
  });

  it('reads a module that is itself named like a declaration kind', () => {
    expect(
      importsIn('import struct\nimport let').map(({ module }) => module),
    ).toStrictEqual(['struct', 'let']);
  });

  it('reads two imports on one line, and one inside a conditional block', () => {
    expect(
      importsIn(
        'import A; @testable import B\n#if canImport(UIKit)\nimport UIKit\n#endif',
      ),
    ).toStrictEqual([
      { module: 'A', line: 1, isTestable: false },
      { module: 'B', line: 1, isTestable: true },
      { module: 'UIKit', line: 3, isTestable: false },
    ]);
  });

  it('does not take the testable of an earlier statement on the line', () => {
    expect(importsIn('@testable import A; import B')[1]).toStrictEqual({
      module: 'B',
      line: 1,
      isTestable: false,
    });
  });

  it('reads past a comment between the import and its module', () => {
    expect(
      importsIn('import /* the kit */ Kit\n@testable /* why */ import Demo'),
    ).toStrictEqual([
      { module: 'Kit', line: 1, isTestable: false },
      { module: 'Demo', line: 2, isTestable: true },
    ]);
  });

  it('reads testable among other attributes and modifiers, in either order', () => {
    expect(
      importsIn(
        [
          '@testable public import A',
          '@_exported @testable import B',
          '@testable @preconcurrency import C',
          'testable import D',
          '@ testable import E',
          '@testableish import F',
        ].join('\n'),
      ).map(({ module, isTestable }) => [module, isTestable]),
    ).toStrictEqual([
      ['A', true],
      ['B', true],
      ['C', true],
      ['D', false],
      ['E', true],
      ['F', false],
    ]);
  });

  it('reads only the name on the import’s own line', () => {
    expect(importsIn('import struct\nKit')).toStrictEqual([
      { module: 'struct', line: 1, isTestable: false },
    ]);
    expect(importsIn('import struct Kit\nimport Kit Other')).toStrictEqual([
      { module: 'Kit', line: 1, isTestable: false },
      { module: 'Kit', line: 2, isTestable: false },
    ]);
  });

  it('reads no import from a comment, a string, a member or a longer word', () => {
    expect(
      importsIn(
        [
          '// import Commented',
          '/* import Blocked */',
          '/*',
          'import InBlock',
          '*/',
          'let text = "import Quoted"',
          'let more = """',
          'import InString',
          '"""',
          'important()',
          'value.import',
          String.raw`let x = "\(importer)"`,
        ].join('\n'),
      ),
    ).toStrictEqual([]);
  });

  it('reads nothing after an import with no module on its line', () => {
    expect(importsIn('import\nFoundation')).toStrictEqual([]);
    expect(importsIn('import 3')).toStrictEqual([]);
    expect(importsIn('import struct\n')).toStrictEqual([
      { module: 'struct', line: 1, isTestable: false },
    ]);
  });
});

const RULES_FILE = {
  layers: {
    domain: ['DialedDomain', '*Feature'],
    adapters: ['DialedAdapters'],
    featureUI: ['*UI'],
    debug: ['DialedDebugHooks'],
  },
  forbidden: [
    { name: 'no-undeclared-import', rule: 'undeclared' },
    { name: 'domain-has-no-ui', from: 'domain', modules: ['SwiftUI', 'UIKit'] },
    {
      name: 'frameworks-only-in-adapters',
      from: '!adapters',
      modules: ['HealthKit'],
    },
    {
      name: 'no-feature-to-feature',
      from: 'featureUI',
      to: 'featureUI',
      rule: 'different-target',
    },
    { name: 'only-debug-imports-debug', from: '!debug', to: 'debug' },
    { name: 'tests-only-testable-import-own-target', rule: 'testable-own' },
  ],
};

function rulesOf(file: unknown = RULES_FILE): ImportRules {
  const parsed = parseImportRules(JSON.stringify(file));
  if (!('rules' in parsed)) {
    throw new Error(`the rules did not parse: ${parsed.problems.join('; ')}`);
  }
  return parsed.rules;
}

function problemsOf(file: unknown): string[] {
  const parsed = parseImportRules(
    typeof file === 'string' ? file : JSON.stringify(file),
  );
  return 'problems' in parsed ? parsed.problems : [];
}

describe('parseImportRules', () => {
  it('reads the consumer’s file: its layers and each kind of rule', () => {
    expect(rulesOf()).toStrictEqual({
      layers: RULES_FILE.layers,
      forbidden: [
        { name: 'no-undeclared-import', kind: 'undeclared' },
        {
          name: 'domain-has-no-ui',
          kind: 'modules',
          from: { layer: 'domain', isNegated: false },
          modules: ['SwiftUI', 'UIKit'],
        },
        {
          name: 'frameworks-only-in-adapters',
          kind: 'modules',
          from: { layer: 'adapters', isNegated: true },
          modules: ['HealthKit'],
        },
        {
          name: 'no-feature-to-feature',
          kind: 'layer',
          from: { layer: 'featureUI', isNegated: false },
          to: { layer: 'featureUI', isNegated: false },
        },
        {
          name: 'only-debug-imports-debug',
          kind: 'layer',
          from: { layer: 'debug', isNegated: true },
          to: { layer: 'debug', isNegated: false },
        },
        { name: 'tests-only-testable-import-own-target', kind: 'testable-own' },
      ],
    });
  });

  it('reads a file with no layers and no rules as one that forbids nothing', () => {
    expect(rulesOf({})).toStrictEqual({ layers: {}, forbidden: [] });
  });

  it('refuses text that is not a JSON object', () => {
    for (const text of ['', 'nope', '[]', '3']) {
      expect(problemsOf(text)).toStrictEqual(['the file is not a JSON object']);
    }
  });

  it('names every entry it does not understand, and reads none of the file', () => {
    expect(
      problemsOf({
        layers: { good: ['A'], bad: 'A', mixed: ['A', 3] },
        forbidden: [
          3,
          { rule: 'undeclared' },
          { name: 'x', rule: 'no-such-rule' },
          { name: 'y', from: 'nowhere', modules: ['A'] },
          { name: 'z', from: 'good', to: '!elsewhere' },
          { name: 'w', from: 'good', modules: 'SwiftUI' },
          { name: 'v', from: 'good', modules: ['SwiftUI', 3] },
          { name: 'u', from: 'good' },
          { name: 't' },
          { name: 's', from: 3, to: 'good' },
          { name: 'ok', from: 'good', to: 'good' },
        ],
      }),
    ).toStrictEqual([
      'layers.bad is not a list of target names',
      'layers.mixed is not a list of target names',
      'forbidden entry 1 is not an object',
      'forbidden entry 2 has no name',
      'forbidden entry 3 (x) has a rule this version does not know: "no-such-rule"',
      'forbidden entry 4 (y) names a layer that is not defined: nowhere',
      'forbidden entry 5 (z) names a layer that is not defined: elsewhere',
      'forbidden entry 6 (w) has modules that are not a list of names',
      'forbidden entry 7 (v) has modules that are not a list of names',
      'forbidden entry 8 (u) is none of the forms: a rule, from with modules, or from with to',
      'forbidden entry 9 (t) is none of the forms: a rule, from with modules, or from with to',
      'forbidden entry 10 (s) is none of the forms: a rule, from with modules, or from with to',
    ]);
  });

  it('refuses layers or forbidden of the wrong shape', () => {
    expect(problemsOf({ layers: ['A'] })).toStrictEqual([
      'layers is not an object of layer to target names',
    ]);
    expect(problemsOf({ forbidden: { a: 1 } })).toStrictEqual([
      'forbidden is not a list of rules',
    ]);
  });

  it('refuses a rule key with from and to that is not different-target', () => {
    expect(
      problemsOf({
        layers: { a: ['A'] },
        forbidden: [{ name: 'n', from: 'a', to: 'a', rule: 'undeclared' }],
      }),
    ).toStrictEqual([]);
    expect(
      problemsOf({
        layers: { a: ['A'] },
        forbidden: [{ name: 'n', from: 'a', to: 'a', rule: 'odd' }],
      }),
    ).toStrictEqual([
      'forbidden entry 1 (n) has a rule this version does not know: "odd"',
    ]);
  });
});

function target(
  over: Partial<TargetImports> & { name: string },
): TargetImports {
  return {
    isTest: false,
    declared: [],
    imports: [],
    ...over,
  };
}

function importing(
  file: string,
  ...modules: (string | [string, 'testable'])[]
): TargetImports['imports'] {
  return modules.map((entry, index) => ({
    file,
    line: index + 1,
    module: typeof entry === 'string' ? entry : entry[0],
    isTestable: typeof entry !== 'string',
  }));
}

function found(
  targets: TargetImports[],
  rules: ImportRules = rulesOf(),
  modules: string[] = targets.map(({ name }) => name),
): string[] {
  return importViolations(targets, rules, modules).map(
    ({ ruleId, file, line, message }) =>
      `${ruleId} ${file}:${String(line)} ${message}`,
  );
}

/**
Rules that name a layer nothing defines, as only a hand-built value can.
*/
function ghost(isNegated: boolean): ImportRules {
  return {
    layers: {},
    forbidden: [
      {
        name: 'ghost',
        kind: 'modules',
        from: { layer: 'nowhere', isNegated },
        modules: ['Kit'],
      },
    ],
  };
}

describe('importViolations', () => {
  it('reports an import of a known module the target does not declare', () => {
    expect(
      found(
        [
          target({
            name: 'App',
            declared: ['Core'],
            imports: importing(
              'App/A.swift',
              'Core',
              'Hidden',
              'Foundation',
              'App',
            ),
          }),
          target({ name: 'Core' }),
          target({ name: 'Hidden' }),
        ],
        rulesOf({ forbidden: [{ name: 'declare-it', rule: 'undeclared' }] }),
      ),
    ).toStrictEqual([
      'swift-imports/declare-it App/A.swift:2 target App imports Hidden, ' +
        'which it does not declare as a dependency: it builds only because ' +
        'another dependency happens to bring Hidden along. Add Hidden to ' +
        'the target’s dependencies in Package.swift, or drop the import.',
    ]);
  });

  it('reports a forbidden module, for a layer and for everything outside one', () => {
    expect(
      found([
        target({
          name: 'DialedDomain',
          imports: importing('D.swift', 'SwiftUI', 'Foundation', 'HealthKit'),
        }),
        target({
          name: 'DialedAdapters',
          imports: importing('A.swift', 'HealthKit', 'UIKit'),
        }),
        target({
          name: 'ProfileFeature',
          imports: importing('F.swift', 'UIKit'),
        }),
      ]),
    ).toStrictEqual([
      'swift-imports/domain-has-no-ui D.swift:1 target DialedDomain imports ' +
        'SwiftUI, which the stack’s import rules forbid it ' +
        '(domain-has-no-ui). Move the code that needs SwiftUI to a target ' +
        'that may use it; the rules are the owner’s, in the import rules ' +
        'file.',
      'swift-imports/frameworks-only-in-adapters D.swift:3 target ' +
        'DialedDomain imports HealthKit, which the stack’s import rules ' +
        'forbid it (frameworks-only-in-adapters). Move the code that needs ' +
        'HealthKit to a target that may use it; the rules are the owner’s, ' +
        'in the import rules file.',
      'swift-imports/domain-has-no-ui F.swift:1 target ProfileFeature ' +
        'imports UIKit, which the stack’s import rules forbid it ' +
        '(domain-has-no-ui). Move the code that needs UIKit to a target ' +
        'that may use it; the rules are the owner’s, in the import rules ' +
        'file.',
    ]);
  });

  it('reports an import from one layer into another, and not a target’s own name', () => {
    expect(
      found([
        target({
          name: 'ProfileUI',
          declared: ['SettingsUI', 'DialedDebugHooks'],
          imports: importing(
            'P.swift',
            'SettingsUI',
            'ProfileUI',
            'DialedDebugHooks',
          ),
        }),
        target({ name: 'SettingsUI' }),
        target({
          name: 'DialedDebugHooks',
          declared: ['ProfileUI'],
          imports: importing('H.swift', 'ProfileUI', 'DialedDebugHooks'),
        }),
      ]),
    ).toStrictEqual([
      'swift-imports/no-feature-to-feature P.swift:1 target ProfileUI ' +
        'imports SettingsUI, which the stack’s import rules forbid it ' +
        '(no-feature-to-feature). Move the code that needs SettingsUI to a ' +
        'target that may use it; the rules are the owner’s, in the import ' +
        'rules file.',
      'swift-imports/only-debug-imports-debug P.swift:3 target ProfileUI ' +
        'imports DialedDebugHooks, which the stack’s import rules forbid ' +
        'it (only-debug-imports-debug). Move the code that needs ' +
        'DialedDebugHooks to a target that may use it; the rules are the ' +
        'owner’s, in the import rules file.',
    ]);
  });

  it('reports a testable import, in a test target, of anything but its own target', () => {
    expect(
      found(
        [
          target({
            name: 'CoreTests',
            isTest: true,
            declared: ['Core', 'Other'],
            imports: importing(
              'T.swift',
              ['Core', 'testable'],
              ['Other', 'testable'],
              'Other',
            ),
          }),
          target({
            name: 'Core',
            declared: ['Other'],
            imports: importing('C.swift', ['Other', 'testable']),
          }),
          target({ name: 'Other' }),
          target({
            name: 'Odd',
            isTest: true,
            declared: ['Other'],
            imports: importing('O.swift', ['Other', 'testable']),
          }),
        ],
        rulesOf({ forbidden: [{ name: 'own-only', rule: 'testable-own' }] }),
      ),
    ).toStrictEqual([
      'swift-imports/own-only T.swift:2 test target CoreTests has a ' +
        '@testable import of Other. A test target may reach inside only ' +
        'the target it is named for (Core); test Other through its ' +
        'public API, or in its own test target.',
      'swift-imports/own-only O.swift:1 test target Odd has a @testable ' +
        'import of Other. A test target may reach inside only the target ' +
        'it is named for (Odd); test Other through its public API, or in ' +
        'its own test target.',
    ]);
  });

  it('reads "outside a layer" as the stack’s other modules, not every framework', () => {
    const rules = rulesOf({
      layers: { core: ['Core'], app: ['App'] },
      forbidden: [{ name: 'app-uses-core-only', from: 'app', to: '!core' }],
    });
    expect(
      found(
        [
          target({
            name: 'App',
            imports: importing('A.swift', 'Core', 'Extras', 'Foundation'),
          }),
        ],
        rules,
        ['App', 'Core', 'Extras'],
      ).map((line) => line.split(' ', 2).join(' ')),
    ).toStrictEqual(['swift-imports/app-uses-core-only A.swift:2']);
  });

  it('matches a layer by name alone, for a module no covered package defines', () => {
    expect(
      found(
        [
          target({
            name: 'ProfileUI',
            imports: importing('P.swift', 'VendorUI'),
          }),
        ],
        rulesOf(),
        ['ProfileUI'],
      ).map((line) => line.split(' ', 2).join(' ')),
    ).toStrictEqual(['swift-imports/no-feature-to-feature P.swift:1']);
  });

  it('puts every target outside a layer the rules do not define', () => {
    const targets = [
      target({ name: 'A', imports: importing('A.swift', 'Kit') }),
    ];
    expect(importViolations(targets, ghost(false), [])).toStrictEqual([]);
    expect(importViolations(targets, ghost(true), [])).toHaveLength(1);
  });

  it('matches a layer pattern against the whole name, wildcards anywhere', () => {
    const rules = rulesOf({
      layers: { ui: ['*UI', 'Design*', 'A*Z', 'Exact', 'a.b'] },
      forbidden: [{ name: 'no-kit', from: 'ui', modules: ['Kit'] }],
    });
    const names = [
      'ProfileUI',
      'UI',
      'UIKitBridge',
      'DesignSystem',
      'MyDesign',
      'AtoZ',
      'AZ',
      'AtoZed',
      'Exact',
      'Exactly',
      'NotExact',
      'a.b',
      'axb',
    ];
    expect(
      importViolations(
        names.map((name) =>
          target({ name, imports: importing(`${name}.swift`, 'Kit') }),
        ),
        rules,
        [],
      ).map(({ file }) => file),
    ).toStrictEqual([
      'ProfileUI.swift',
      'UI.swift',
      'DesignSystem.swift',
      'AtoZ.swift',
      'AZ.swift',
      'Exact.swift',
      'a.b.swift',
    ]);
  });

  it('reports nothing when the rules forbid nothing', () => {
    expect(
      found(
        [
          target({ name: 'A', imports: importing('A.swift', 'B', 'SwiftUI') }),
          target({ name: 'B' }),
        ],
        rulesOf({}),
      ),
    ).toStrictEqual([]);
  });

  it('files every finding as an error of the swift-imports tool', () => {
    const [violation] = importViolations(
      [
        target({
          name: 'DialedDomain',
          imports: importing('D.swift', 'UIKit'),
        }),
      ],
      rulesOf(),
      [],
    );
    expect(violation).toMatchObject({
      severity: 'error',
      fixable: false,
      tool: 'swift-imports',
    });
  });
});
