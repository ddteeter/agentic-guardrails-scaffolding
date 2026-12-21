/**
What the `swift-mutate` analyzer works out before it starts the runner
(GR-15): the test targets that test the mutated files, the local packages
to mirror beside the package, and the request itself.
*/

import { describe, expect, it } from 'vitest';

import type {
  ManifestTarget,
  PackageManifest,
} from '../../src/swift-pack/manifest.js';
import {
  localDependenciesOf,
  mutationRequest,
  testTargetsOf,
} from '../../src/swift-pack/mutation-request.js';
import type { Violation } from '../../src/violation.js';

function target(
  name: string,
  type: string,
  dependencies: string[] = [],
  path?: string,
): ManifestTarget {
  return {
    name,
    type,
    dependencies,
    plugins: [],
    settings: [],
    ...(path !== undefined && { path }),
  };
}

function manifest(keys: Partial<PackageManifest> = {}): PackageManifest {
  return {
    name: 'Core',
    toolsMajor: 6,
    remote: [],
    local: [],
    products: [],
    targets: [],
    ...keys,
  };
}

describe('testTargetsOf', () => {
  const core = manifest({
    products: [
      { name: 'CoreKit', targets: ['Core', 'Extras'] },
      { name: 'Other', targets: ['Unrelated'] },
    ],
    targets: [
      target('Core', 'regular'),
      target('Extras', 'regular'),
      target('Unrelated', 'regular'),
      target('Custom', 'regular', [], 'Code/Custom'),
      target('ZTests', 'test', ['Core']),
      target('CoreTests', 'test', ['Core', 'Testing']),
      target('ExtrasTests', 'test', ['Extras']),
      target('KitTests', 'test', ['CoreKit']),
      target('OtherTests', 'test', ['Other']),
      target('CustomTests', 'test', ['Custom']),
      target('Helper', 'regular', ['Core']),
    ],
  });

  it('is the test targets that depend on a mutated file’s target, by name or through a product, in the manifest’s order', () => {
    expect(testTargetsOf(core, ['Sources/Core/Tier.swift'])).toStrictEqual([
      'ZTests',
      'CoreTests',
      'KitTests',
    ]);
  });

  it('covers every mutated target once', () => {
    expect(
      testTargetsOf(core, [
        'Sources/Extras/A.swift',
        'Sources/Core/Tier.swift',
        'Sources/Core/Verdict.swift',
      ]),
    ).toStrictEqual(['ZTests', 'CoreTests', 'ExtrasTests', 'KitTests']);
  });

  it('finds a target by the path its manifest names', () => {
    expect(testTargetsOf(core, ['Code/Custom/Deep/A.swift'])).toStrictEqual([
      'CustomTests',
    ]);
  });

  it('does not take a directory that merely starts with a target’s name', () => {
    expect(testTargetsOf(core, ['Sources/CoreMore/A.swift'])).toStrictEqual([]);
  });

  it('never counts a test target as the one under mutation', () => {
    const selfTesting = manifest({
      targets: [
        target('CoreTests', 'test', ['Core']),
        target('MetaTests', 'test', ['CoreTests']),
      ],
    });

    expect(
      testTargetsOf(selfTesting, ['Tests/CoreTests/TierTests.swift']),
    ).toStrictEqual([]);
  });

  it('is empty for a file in no target, and for no files', () => {
    expect(testTargetsOf(core, ['Package.swift'])).toStrictEqual([]);
    expect(testTargetsOf(core, [])).toStrictEqual([]);
  });
});

function reader(manifests: Record<string, PackageManifest | Violation[]>) {
  const asked: string[] = [];
  return {
    asked,
    manifestOf: (directory: string) => {
      asked.push(directory);
      return Promise.resolve(manifests[directory] ?? manifest());
    },
  };
}

function local(directory: string) {
  return { identity: directory, path: directory };
}

describe('localDependenciesOf', () => {
  const ROOTS = ['/private/repo', '/repo'];

  it('is none for a package with no local dependency', async () => {
    const { manifestOf, asked } = reader({});

    const found = await localDependenciesOf(manifest(), {
      directory: 'ios/Core',
      roots: ROOTS,
      manifestOf,
    });

    expect(found).toStrictEqual({ directories: [] });
    expect(asked).toStrictEqual([]);
  });

  it('follows each dependency’s own, once, as paths in the repository', async () => {
    const { manifestOf, asked } = reader({
      'ios/Base': manifest({ local: [local('/private/repo/ios/Deep')] }),
      'ios/Platform': manifest({
        local: [local('/repo/ios/Deep'), local('/repo/ios/Base')],
      }),
      'ios/Deep': manifest({ local: [local('/repo/ios/Core')] }),
    });

    const found = await localDependenciesOf(
      manifest({
        local: [local('/repo/ios/Base'), local('/repo/ios/Platform')],
      }),
      { directory: 'ios/Core', roots: ROOTS, manifestOf },
    );

    expect(found).toStrictEqual({
      directories: ['ios/Base', 'ios/Deep', 'ios/Platform'],
    });
    expect(asked).toStrictEqual(['ios/Base', 'ios/Deep', 'ios/Platform']);
  });

  it('answers a dependency’s unreadable manifest with what its read said', async () => {
    const unread: Violation[] = [
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'package.json',
        message: 'swift-mutate exited 1',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ];
    const { manifestOf } = reader({ 'ios/Base': unread });

    const found = await localDependenciesOf(
      manifest({ local: [local('/repo/ios/Base')] }),
      { directory: 'ios/Core', roots: ROOTS, manifestOf },
    );

    expect(found).toStrictEqual({ violations: unread });
  });

  it('refuses a dependency outside the repository: it cannot be mirrored', async () => {
    const { manifestOf } = reader({});

    const found = await localDependenciesOf(
      manifest({ local: [local('/elsewhere/Shared')] }),
      { directory: 'ios/Core', roots: ROOTS, manifestOf },
    );

    expect(found).toStrictEqual({
      violations: [
        {
          ruleId: 'guardrails/analyzer-failed',
          file: 'ios/Core/Package.swift',
          message:
            'swift-mutate could not run for ios/Core: its local ' +
            'dependency /elsewhere/Shared is outside the repository, so ' +
            'the package cannot be mirrored into a sandbox with it. NO ' +
            'mutant of this package was tested. A mutation run that did ' +
            'not happen is a failed gate, not a clean one.',
          severity: 'error',
          fixable: false,
          tool: 'guardrails',
        },
      ],
    });
  });
});

describe('mutationRequest', () => {
  it('is the runner’s request for one package, with the stack’s settings', () => {
    const request = mutationRequest({
      directory: 'ios/Packages/Core',
      files: [
        {
          path: 'Sources/Core/Tier.swift',
          ranges: [
            { start: 20, end: 41 },
            { start: 50, end: 50 },
          ],
        },
        { path: 'Sources/Core/Verdict.swift' },
      ],
      localDependencies: ['ios/Packages/Base'],
      testFilter: ['CoreTests'],
      settings: {
        operators: ['EqualityOperator'],
        workers: 3,
        timeoutFactor: 2,
        timeoutMs: 100,
        buildTimeoutMs: 60_000,
      },
      developerDir: '/Applications/Xcode.app/Contents/Developer',
      run: { id: 'r1', rung: 'ci', scope: 'whole' },
    });

    expect(request).toStrictEqual({
      path: '.guardrails/mutation/ios__Packages__Core/request.json',
      input: {
        packageRoot: 'ios/Packages/Core',
        localDependencies: ['ios/Packages/Base'],
        files: [
          {
            path: 'Sources/Core/Tier.swift',
            ranges: [
              [20, 41],
              [50, 50],
            ],
          },
          { path: 'Sources/Core/Verdict.swift' },
        ],
        testFilter: ['CoreTests'],
        operators: ['EqualityOperator'],
        workers: 3,
        timeoutFactor: 2,
        timeoutMs: 100,
        buildTimeoutMs: 60_000,
        sandboxRoot: '.guardrails/mutation',
        run: { id: 'r1', rung: 'ci', scope: 'whole' },
        developerDir: '/Applications/Xcode.app/Contents/Developer',
        reportPath: '.guardrails/mutation/ios__Packages__Core/report.json',
        metricsPath: '.guardrails/mutation/ledger.jsonl',
      },
    });
  });

  it('leaves every setting the stack does not make to the runner’s defaults', () => {
    const request = mutationRequest({
      directory: 'Core',
      files: [{ path: 'Sources/Core/Tier.swift' }],
      localDependencies: [],
      testFilter: [],
      settings: undefined,
      developerDir: undefined,
    });

    expect(request).toStrictEqual({
      path: '.guardrails/mutation/Core/request.json',
      input: {
        packageRoot: 'Core',
        localDependencies: [],
        files: [{ path: 'Sources/Core/Tier.swift' }],
        testFilter: [],
        sandboxRoot: '.guardrails/mutation',
        reportPath: '.guardrails/mutation/Core/report.json',
        metricsPath: '.guardrails/mutation/ledger.jsonl',
      },
    });
  });

  it('keeps two packages with one directory name apart (#395)', () => {
    const paths = ['ios/Packages/Core', 'tools/Core'].map(
      (directory) =>
        mutationRequest({
          directory,
          files: [{ path: 'Sources/Core/Tier.swift' }],
          localDependencies: [],
          testFilter: [],
          settings: undefined,
          developerDir: undefined,
        }).input.reportPath,
    );
    expect(paths).toStrictEqual([
      '.guardrails/mutation/ios__Packages__Core/report.json',
      '.guardrails/mutation/tools__Core/report.json',
    ]);
  });

  it('names a package at the repository’s root `root`', () => {
    const request = mutationRequest({
      directory: '.',
      files: [{ path: 'Sources/Core/Tier.swift' }],
      localDependencies: [],
      testFilter: [],
      settings: {},
      developerDir: undefined,
    });

    expect(request.path).toBe('.guardrails/mutation/root/request.json');
    expect(request.input.reportPath).toBe(
      '.guardrails/mutation/root/report.json',
    );
  });
});
