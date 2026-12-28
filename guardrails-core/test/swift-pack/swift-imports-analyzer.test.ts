/**
The `swift-imports` analyzer's runner (GR-08): the rules file it reads,
the manifests and sources it reads for each covered package, and what it
reports.
*/

import { describe, expect, it } from 'vitest';

import type { Exec } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import type { Violation } from '../../src/violation.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE,
    ...keys,
  };
}

/**
A `dump-package` answer for a manifest of these targets and products.
*/
function manifest(
  name: string,
  targets: {
    name: string;
    type?: string;
    needs?: string[];
    path?: string;
  }[],
  products: Record<string, string[]> = {},
): string {
  return JSON.stringify({
    name,
    dependencies: [],
    products: Object.entries(products).map(([product, vended]) => ({
      name: product,
      targets: vended,
    })),
    targets: targets.map((target) => ({
      name: target.name,
      type: target.type ?? 'regular',
      dependencies: (target.needs ?? []).map((needed) => ({
        byName: [needed, null],
      })),
      ...(target.path !== undefined && { path: target.path }),
    })),
  });
}

const RULES = JSON.stringify({
  layers: { domain: ['Domain'], ui: ['*UI'] },
  forbidden: [
    { name: 'declare-it', rule: 'undeclared' },
    { name: 'domain-has-no-ui', from: 'domain', modules: ['SwiftUI'] },
    { name: 'own-only', rule: 'testable-own' },
  ],
});

interface World {
  /**
  Absolute path to content: the rules file and the Swift sources.
  */
  disk: Record<string, string>;
  /**
  Package directory (absolute) to its `dump-package` output.
  */
  manifests: Record<string, string>;
  /**
  What the `packages` globs match, for a wide run.
  */
  configured?: string[];
}

function world(given: World) {
  const log: string[] = [];
  const exec: Exec = (command, args) => {
    log.push([command, ...args].join(' '));
    const stdout = given.manifests[args.at(-1) ?? ''];
    return Promise.resolve(
      stdout === undefined
        ? { code: 1, stdout: '', stderr: 'error: no such package' }
        : { code: 0, stdout, stderr: '' },
    );
  };
  const seams: SwiftSeams = {
    env: () => ({}),
    exists: (file) =>
      file === `${XCODE}/usr/bin/xcodebuild` ||
      Object.keys(given.manifests).some(
        (directory) => file === `${directory}/Package.swift`,
      ),
    realpath: (directory) => directory,
    glob: (patterns, cwd) => {
      const [pattern = ''] = patterns;
      if (!pattern.endsWith('/**/*.swift')) {
        return given.configured ?? [];
      }
      log.push(`glob ${pattern}`);
      const directory = `${cwd}/${pattern.slice(0, -'/**/*.swift'.length)}/`;
      return Object.keys(given.disk)
        .filter((file) => file.startsWith(directory))
        .map((file) => file.slice(cwd.length + 1));
    },
    readFile: (file) => {
      log.push(`read ${file}`);
      return given.disk[file];
    },
    removeFile: () => {
      throw new Error('swift-imports removes no file');
    },
  };
  return { exec, seams, log };
}

async function check(
  given: World,
  over: { stack?: StackConfig; files?: string[]; profile?: Rung } = {},
): Promise<{ violations: Violation[]; log: string[] }> {
  const made = world(given);
  const analyzer = swiftAnalyzers({ seams: made.seams }).find(
    ({ tool }) => tool === 'swift-imports',
  );
  if (analyzer === undefined) {
    throw new Error('the Swift pack has no swift-imports analyzer');
  }
  const violations = await analyzer.run(
    {
      exec: made.exec,
      repoRoot: '/repo',
      ...(over.profile !== undefined && { profile: over.profile }),
    },
    (name) => name,
    over.files ?? ['ios/Sources/Domain/Model.swift'],
    over.stack ?? stack(),
  );
  return { violations, log: made.log };
}

function at(violations: readonly Violation[]): string[] {
  return violations.map(
    ({ ruleId, file, line }) => `${ruleId} ${file}:${String(line)}`,
  );
}

const APP: World = {
  disk: {
    '/repo/ios/guardrails-imports.json': RULES,
    '/repo/ios/Sources/Domain/Model.swift':
      'import Foundation\nimport SwiftUI\n',
    '/repo/ios/Sources/Domain/Deep/Other.swift': 'import Hidden\n',
    // Testable, in a target that is not a test target: not `own-only`'s.
    '/repo/ios/Sources/Hidden/Hidden.swift': '@testable import Domain\n',
    '/repo/ios/Tests/DomainTests/ModelTests.swift':
      '@testable import Domain\n@testable import Hidden\n',
  },
  manifests: {
    '/repo/ios': manifest('App', [
      { name: 'Domain' },
      { name: 'Hidden', needs: ['Domain'] },
      { name: 'DomainTests', type: 'test', needs: ['Domain', 'Hidden'] },
      { name: 'Blob', type: 'binary' },
      { name: 'Gen', type: 'plugin' },
    ]),
  },
};

describe('the swift-imports analyzer', () => {
  it('is a whole-project analyzer of the toolchain, at the commit rung', () => {
    const found = swiftAnalyzers({ seams: world(APP).seams }).find(
      ({ tool }) => tool === 'swift-imports',
    );
    expect([found?.provider, found?.minRung, found?.scope]).toStrictEqual([
      'swift',
      'commit',
      'whole-project',
    ]);
  });

  it('reads the rules, the manifest and each Swift target’s sources, and reports by file', async () => {
    const { violations, log } = await check(APP);
    expect(log).toStrictEqual([
      'read /repo/ios/guardrails-imports.json',
      'swift package dump-package --package-path /repo/ios',
      'glob ios/Sources/Domain/**/*.swift',
      'read /repo/ios/Sources/Domain/Deep/Other.swift',
      'read /repo/ios/Sources/Domain/Model.swift',
      'glob ios/Sources/Hidden/**/*.swift',
      'read /repo/ios/Sources/Hidden/Hidden.swift',
      'glob ios/Tests/DomainTests/**/*.swift',
      'read /repo/ios/Tests/DomainTests/ModelTests.swift',
    ]);
    expect(at(violations)).toStrictEqual([
      'swift-imports/declare-it ios/Sources/Domain/Deep/Other.swift:1',
      'swift-imports/domain-has-no-ui ios/Sources/Domain/Model.swift:2',
      'swift-imports/own-only ios/Tests/DomainTests/ModelTests.swift:2',
    ]);
  });

  it('holds nothing when the stack has no rules file', async () => {
    const { violations, log } = await check({ ...APP, disk: {} });
    expect(violations).toStrictEqual([]);
    expect(log).toStrictEqual(['read /repo/ios/guardrails-imports.json']);
  });

  it('reads the rules file the stack names', async () => {
    const { violations, log } = await check(
      {
        ...APP,
        disk: { ...APP.disk, '/repo/config/imports.json': '{}' },
      },
      { stack: stack({ importRules: 'config/imports.json' }) },
    );
    expect(log[0]).toBe('read /repo/config/imports.json');
    expect(violations).toStrictEqual([]);
  });

  it('fails when the rules cannot be read, and checks nothing', async () => {
    const { violations, log } = await check({
      ...APP,
      disk: {
        ...APP.disk,
        '/repo/ios/guardrails-imports.json': JSON.stringify({
          layers: { a: 'A' },
          forbidden: [{ rule: 'undeclared' }],
        }),
      },
    });
    expect(violations).toStrictEqual([
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'ios/guardrails-imports.json',
        message:
          'the import rules in ios/guardrails-imports.json could not be ' +
          'read, so NO import rule was checked: layers.a is not a list of ' +
          'target names; forbidden entry 1 has no name. A rule that was ' +
          'skipped is not a rule that passed.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
    expect(log).toStrictEqual(['read /repo/ios/guardrails-imports.json']);
  });

  it('reports a manifest it could not read, and still checks the other packages', async () => {
    const { violations } = await check(
      {
        disk: {
          '/repo/ios/guardrails-imports.json': RULES,
          '/repo/ios/Packages/Kit/Sources/Domain/M.swift': 'import SwiftUI\n',
        },
        manifests: {
          '/repo/ios/Packages/Kit': manifest('Kit', [{ name: 'Domain' }]),
          '/repo/ios/Packages/Broken': '',
        },
      },
      {
        files: [
          'ios/Packages/Broken/Sources/B/B.swift',
          'ios/Packages/Kit/Sources/Domain/M.swift',
        ],
      },
    );
    expect(at(violations)).toStrictEqual([
      'guardrails/analyzer-failed package.json:undefined',
      'swift-imports/domain-has-no-ui ios/Packages/Kit/Sources/Domain/M.swift:1',
    ]);
    expect(violations[0]?.message).toContain(
      'swift-imports exited with code 0',
    );
  });

  it('knows the modules of every covered package, and what a product brings', async () => {
    const world_: World = {
      disk: {
        '/repo/ios/guardrails-imports.json': JSON.stringify({
          forbidden: [{ name: 'declare-it', rule: 'undeclared' }],
        }),
        '/repo/ios/Packages/App/Sources/App/A.swift':
          'import KitCore\nimport KitExtras\nimport Loose\nimport Foundation\n',
      },
      manifests: {
        '/repo/ios/Packages/App': manifest('App', [
          { name: 'App', needs: ['Kit'] },
        ]),
        '/repo/ios/Packages/Kit': manifest(
          'Kit',
          [{ name: 'KitCore' }, { name: 'KitExtras' }, { name: 'Loose' }],
          { Kit: ['KitCore', 'KitExtras'], Extras: ['Loose'] },
        ),
      },
    };
    const { violations } = await check(world_, {
      files: [
        'ios/Packages/App/Sources/App/A.swift',
        'ios/Packages/Kit/Package.swift',
      ],
    });
    // KitCore and KitExtras arrive with the product App declares; Loose is
    // vended by a product App does not declare.
    expect(at(violations)).toStrictEqual([
      'swift-imports/declare-it ios/Packages/App/Sources/App/A.swift:3',
    ]);
  });

  describe('when a covered package imports one that is not', () => {
    const PACKAGES = '/repo/ios/Packages';
    const APP_FILE = 'ios/Packages/App/Sources/App/A.swift';

    function appImporting(module: string, rules: object[]): World {
      return {
        disk: {
          '/repo/ios/guardrails-imports.json': JSON.stringify({
            layers: { app: ['App'] },
            forbidden: rules,
          }),
          [`/repo/${APP_FILE}`]: `import ${module}\n`,
          // Undeclared too, in a package this run does not cover.
          [`${PACKAGES}/Kit/Sources/KitCore/K.swift`]: 'import Loose\n',
        },
        manifests: {
          [`${PACKAGES}/App`]: manifest('App', [
            { name: 'App', needs: ['Kit'] },
          ]),
          [`${PACKAGES}/Kit`]: manifest('Kit', [{ name: 'KitCore' }], {
            Kit: ['KitCore'],
          }),
          [`${PACKAGES}/Loose`]: manifest('Loose', [{ name: 'Loose' }]),
        },
        configured: [
          'ios/Packages/App',
          'ios/Packages/Kit',
          'ios/Packages/Loose',
        ],
      };
    }

    const UNDECLARED = [{ name: 'declare-it', rule: 'undeclared' }];
    const over = {
      files: [APP_FILE],
      stack: stack({ packages: ['ios/Packages/*'] }),
    };

    it('reports a module it does not declare, and nothing of the other package', async () => {
      const given = appImporting('Loose', UNDECLARED);
      const { violations, log } = await check(given, over);
      expect(at(violations)).toStrictEqual([
        `swift-imports/declare-it ${APP_FILE}:1`,
      ]);
      expect(log.filter((line) => line.startsWith('glob'))).toStrictEqual([
        'glob ios/Packages/App/Sources/App/**/*.swift',
      ]);
    });

    it('allows a module that a product it declares brings', async () => {
      const given = appImporting('KitCore', UNDECLARED);
      const { violations } = await check(given, over);
      expect(violations).toStrictEqual([]);
    });

    it('holds it to a rule on everything outside a layer', async () => {
      const given = appImporting('KitCore', [
        { name: 'app-only', from: 'app', to: '!app' },
      ]);
      const { violations } = await check(given, over);
      expect(at(violations)).toStrictEqual([
        `swift-imports/app-only ${APP_FILE}:1`,
      ]);
    });

    it('reports a manifest it could not read, once', async () => {
      const given = appImporting('KitCore', UNDECLARED);
      given.manifests[`${PACKAGES}/Loose`] = '';
      const { violations } = await check(given, over);
      expect(at(violations)).toStrictEqual([
        'guardrails/analyzer-failed package.json:undefined',
      ]);
    });

    it('reads no manifest when the change is in no package', async () => {
      const given = appImporting('Loose', UNDECLARED);
      const { violations, log } = await check(given, {
        ...over,
        files: ['docs/notes.md'],
      });
      expect(violations).toStrictEqual([]);
      expect(log.filter((line) => line.startsWith('swift'))).toStrictEqual([]);
    });
  });

  it('reads a target from the directory its manifest names', async () => {
    const { violations, log } = await check({
      disk: {
        '/repo/ios/guardrails-imports.json': RULES,
        '/repo/ios/Elsewhere/Core/M.swift': 'import SwiftUI\n',
      },
      manifests: {
        '/repo/ios': manifest('App', [
          { name: 'Domain', path: 'Elsewhere/Core' },
        ]),
      },
    });
    expect(log).toContain('glob ios/Elsewhere/Core/**/*.swift');
    expect(at(violations)).toStrictEqual([
      'swift-imports/domain-has-no-ui ios/Elsewhere/Core/M.swift:1',
    ]);
  });

  it('covers every configured package when the rules file is in the change', async () => {
    const { log } = await check(
      {
        disk: { '/repo/ios/guardrails-imports.json': '{}' },
        manifests: {
          '/repo/ios/Packages/Kit': manifest('Kit', []),
          '/repo/ios/Packages/App': manifest('App', []),
        },
        configured: ['ios/Packages/Kit', 'ios/Packages/App'],
      },
      {
        files: ['ios/guardrails-imports.json'],
        stack: stack({ packages: ['ios/Packages/*'] }),
      },
    );
    expect(log.filter((line) => line.startsWith('swift'))).toStrictEqual([
      'swift package dump-package --package-path /repo/ios/Packages/Kit',
      'swift package dump-package --package-path /repo/ios/Packages/App',
    ]);
  });
});
