/**
The manifest reader (GR-08), held to `swift package dump-package` as
recorded from the real tool, the package placed at `/repo/ios`.
*/

import { describe, expect, it } from 'vitest';

import {
  type RemoteDependency,
  isIosOnly,
  parseDumpPackage,
} from '../../src/swift-pack/manifest.js';
import { readRecording } from '../swift-tools/recording.js';

function recorded(name: string): string {
  return readRecording(name, '/repo/ios').stdout;
}

const STRICT = [
  'swiftLanguageMode(6)',
  'treatAllWarnings(error)',
  'strictMemorySafety',
  'defaultIsolation(MainActor)',
  'enableUpcomingFeature(ExistentialAny)',
  'enableUpcomingFeature(InternalImportsByDefault)',
  'enableUpcomingFeature(MemberImportVisibility)',
  'enableUpcomingFeature(NonisolatedNonsendingByDefault)',
  'enableUpcomingFeature(InferIsolatedConformances)',
];

function manifestOf(over: Record<string, unknown>): string {
  return JSON.stringify({ name: 'A', targets: [], dependencies: [], ...over });
}

function modes(swiftLanguageVersions: unknown): number[] | undefined {
  return parseDumpPackage(manifestOf({ swiftLanguageVersions }))?.languageModes;
}

/**
A registry dependency, as `dump-package` writes one.
*/
function registry(requirement: unknown): { registry: unknown[] } {
  return {
    registry: [{ identity: 'acme.blob', productFilter: null, requirement }],
  };
}

function source(entry: unknown): { sourceControl: unknown[] } {
  return { sourceControl: [entry] };
}

function remote(over: Record<string, unknown>): RemoteDependency | undefined {
  return parseDumpPackage(
    manifestOf({
      dependencies: [{ sourceControl: [{ identity: 'a', ...over }] }],
    }),
  )?.remote[0];
}

describe('parseDumpPackage', () => {
  it('reads the package’s name and tools version', () => {
    const manifest = parseDumpPackage(recorded('dump-package-rich'));
    expect(manifest?.name).toBe('App');
    expect(manifest?.toolsMajor).toBe(6);
  });

  it('reads each remote dependency with its requirement', () => {
    expect(
      parseDumpPackage(recorded('dump-package-rich'))?.remote,
    ).toStrictEqual([
      {
        identity: 'swift-tagged',
        url: 'https://github.com/pointfreeco/swift-tagged',
        requirement: { kind: 'exact', text: '0.10.0' },
      },
      {
        identity: 'swift-numerics',
        url: 'https://github.com/apple/swift-numerics',
        requirement: { kind: 'range', text: '1.0.0 ..< 2.0.0' },
      },
      {
        identity: 'swift-atomics',
        url: 'https://github.com/apple/swift-atomics',
        requirement: { kind: 'branch', text: 'main' },
      },
      {
        identity: 'swift-log',
        url: 'https://github.com/apple/swift-log',
        requirement: {
          kind: 'revision',
          text: '0123456789abcdef0123456789abcdef01234567',
        },
      },
    ]);
  });

  it('reads a registry dependency as a remote one, with no location', () => {
    // As Swift 6.3.3's dump-package writes `.package(id:from:)` and
    // `.package(id:exact:)`.
    expect(
      parseDumpPackage(
        manifestOf({
          dependencies: [
            registry({
              range: [{ lowerBound: '1.0.0', upperBound: '2.0.0' }],
            }),
            registry({ exact: ['2.0.0'] }),
          ],
        }),
      )?.remote,
    ).toStrictEqual([
      {
        identity: 'acme.blob',
        url: '',
        requirement: { kind: 'range', text: '1.0.0 ..< 2.0.0' },
      },
      {
        identity: 'acme.blob',
        url: '',
        requirement: { kind: 'exact', text: '2.0.0' },
      },
    ]);
  });

  it('reads each local dependency with its directory', () => {
    expect(
      parseDumpPackage(recorded('dump-package-rich'))?.local,
    ).toStrictEqual([{ identity: 'core', path: '/repo/ios/Core' }]);
  });

  it('reads each target’s type, declared modules, plugins, settings and path', () => {
    expect(
      parseDumpPackage(recorded('dump-package-rich'))?.targets,
    ).toStrictEqual([
      {
        name: 'App',
        type: 'regular',
        dependencies: ['Core', 'Tagged', 'Loose'],
        plugins: ['Gen'],
        settings: STRICT,
      },
      {
        name: 'Loose',
        type: 'regular',
        dependencies: [],
        plugins: [],
        settings: [
          'swiftLanguageMode(5)',
          'unsafeFlags(-suppress-warnings)',
          'treatWarning(DeprecatedDeclaration, warning)',
          'define(DEBUG_MENU)',
        ],
      },
      {
        name: 'Plain',
        type: 'regular',
        dependencies: [],
        plugins: [],
        settings: [],
        path: 'Elsewhere/Plain',
      },
      {
        name: 'Blob',
        type: 'binary',
        dependencies: [],
        plugins: [],
        settings: [],
      },
      {
        name: 'Gen',
        type: 'plugin',
        dependencies: [],
        plugins: [],
        settings: [],
      },
      {
        name: 'AppTests',
        type: 'test',
        dependencies: ['App'],
        plugins: [],
        settings: STRICT,
      },
    ]);
  });

  it('reads each product with the targets it vends, and skips one it cannot read', () => {
    expect(
      parseDumpPackage(recorded('dump-package-rich'))?.products,
    ).toStrictEqual([{ name: 'App', targets: ['App'] }]);
    expect(
      parseDumpPackage(
        manifestOf({
          products: [
            3,
            { targets: ['A'] },
            { name: 'Kit', targets: ['A', 3, 'B'] },
            { name: 'Bare' },
            { name: 'Odd', targets: 'A' },
          ],
        }),
      )?.products,
    ).toStrictEqual([
      { name: 'Kit', targets: ['A', 'B'] },
      { name: 'Bare', targets: [] },
      { name: 'Odd', targets: [] },
    ]);
    expect(
      parseDumpPackage(manifestOf({ products: 3 }))?.products,
    ).toStrictEqual([]);
  });

  it('reads a manifest with no dependencies', () => {
    const manifest = parseDumpPackage(recorded('dump-package-minimal'));
    expect(manifest).toStrictEqual({
      name: 'Demo',
      toolsMajor: 6,
      remote: [],
      local: [],
      products: [{ name: 'Demo', targets: ['Demo'] }],
      targets: [
        {
          name: 'Demo',
          type: 'regular',
          dependencies: [],
          plugins: [],
          settings: ['treatAllWarnings(error)'],
        },
        {
          name: 'DemoTests',
          type: 'test',
          dependencies: ['Demo'],
          plugins: [],
          settings: [],
        },
      ],
    });
  });

  it('is nothing for output that is not a manifest', () => {
    expect(parseDumpPackage(recorded('dump-package-broken'))).toBeUndefined();
    for (const text of [
      '',
      '[]',
      '{}',
      '{"name":"A"}',
      '{"name":"A","targets":3,"dependencies":[]}',
      '{"name":"A","targets":[],"dependencies":3}',
      '{"name":3,"targets":[],"dependencies":[]}',
    ]) {
      expect(parseDumpPackage(text)).toBeUndefined();
    }
  });

  it('has no tools major when the manifest gives none it can read', () => {
    expect(parseDumpPackage(manifestOf({}))).toStrictEqual({
      name: 'A',
      toolsMajor: undefined,
      remote: [],
      local: [],
      products: [],
      targets: [],
    });
    for (const toolsVersion of [
      3,
      {},
      { _version: 6 },
      { _version: 'six.0' },
      { _version: '6x.0' },
      { _version: 'x6.0' },
      { _version: '' },
    ]) {
      expect(
        parseDumpPackage(manifestOf({ toolsVersion }))?.toolsMajor,
      ).toBeUndefined();
    }
    expect(
      parseDumpPackage(manifestOf({ toolsVersion: { _version: '5.10.1' } }))
        ?.toolsMajor,
    ).toBe(5);
    expect(
      parseDumpPackage(manifestOf({ toolsVersion: { _version: '10.0.0' } }))
        ?.toolsMajor,
    ).toBe(10);
  });

  it('reads the language modes the package declares for every target', () => {
    // `swiftLanguageModes: [.v5]` in Package.swift; Swift 6.3.3's
    // dump-package writes it under the older name, as strings.
    expect(modes(['5'])).toStrictEqual([5]);
    expect(modes(['4.2', '6'])).toStrictEqual([4, 6]);
    expect(modes(['next', 5])).toStrictEqual([NaN, NaN]);
  });

  it.each([[null], [undefined], [[]], ['5']])(
    'declares no language modes for %j',
    (swiftLanguageVersions) => {
      const manifest = parseDumpPackage(manifestOf({ swiftLanguageVersions }));
      expect(manifest).toBeDefined();
      expect(manifest).not.toHaveProperty('languageModes');
    },
  );

  it('skips a dependency or a target it cannot read, and keeps the rest', () => {
    const good = {
      identity: 'a',
      location: { remote: [{ urlString: 'https://x/a' }] },
      requirement: { exact: ['1.0.0'] },
    };
    const manifest = parseDumpPackage(
      manifestOf({
        dependencies: [
          3,
          {},
          { sourceControl: 3 },
          { sourceControl: [] },
          source(3),
          source({ ...good, identity: 3 }),
          { fileSystem: [{ identity: 'l' }] },
          { fileSystem: [{ identity: 3, path: '/p' }] },
          { fileSystem: 3 },
          source(good),
          { fileSystem: [{ identity: 'l', path: '/p' }] },
        ],
        targets: [
          3,
          { name: 3, type: 'regular' },
          { name: 'NoType' },
          { name: 'T', type: 'regular' },
        ],
      }),
    );
    expect(manifest?.remote.map(({ identity }) => identity)).toStrictEqual([
      'a',
    ]);
    expect(manifest?.local).toStrictEqual([{ identity: 'l', path: '/p' }]);
    expect(manifest?.targets).toStrictEqual([
      {
        name: 'T',
        type: 'regular',
        dependencies: [],
        plugins: [],
        settings: [],
      },
    ]);
  });

  it('reads a remote dependency with no readable location or requirement as such', () => {
    expect(remote({})).toStrictEqual({
      identity: 'a',
      url: '',
      requirement: { kind: 'unknown', text: '' },
    });
    expect(
      remote({ location: { remote: [{ urlString: 4 }] }, requirement: 3 }),
    ).toStrictEqual({
      identity: 'a',
      url: '',
      requirement: { kind: 'unknown', text: '' },
    });
    expect(remote({ location: { remote: 3 } })?.url).toBe('');
    expect(remote({ location: 3 })?.url).toBe('');
    expect(remote({ requirement: { exact: [] } })?.requirement).toStrictEqual({
      kind: 'unknown',
      text: '',
    });
    expect(remote({ requirement: { exact: [3] } })?.requirement.kind).toBe(
      'unknown',
    );
    expect(remote({ requirement: { branch: 'main' } })?.requirement.kind).toBe(
      'unknown',
    );
    expect(
      remote({ requirement: { range: [{ lowerBound: '1.0.0' }] } })?.requirement
        .kind,
    ).toBe('unknown');
    expect(
      remote({
        requirement: { range: [{ lowerBound: 3, upperBound: '2.0.0' }] },
      })?.requirement.kind,
    ).toBe('unknown');
    expect(remote({ requirement: { range: [3] } })?.requirement.kind).toBe(
      'unknown',
    );
    expect(
      remote({ requirement: { somethingNew: ['x'] } })?.requirement,
    ).toStrictEqual({ kind: 'unknown', text: '' });
  });

  it('reads each way a target names a dependency, and skips one it cannot', () => {
    const [target] =
      parseDumpPackage(
        manifestOf({
          targets: [
            {
              name: 'T',
              type: 'regular',
              dependencies: [
                { product: ['P', 'pkg', null, null] },
                { byName: ['B', null] },
                { target: ['Sibling', null] },
                { product: [3] },
                { product: 'P' },
                { odd: ['X'] },
                3,
              ],
              pluginUsages: [{ plugin: ['Gen', null] }, { plugin: [3] }, 3, {}],
              settings: [
                { tool: 'swift', kind: { strictMemorySafety: {} } },
                { tool: 'c', kind: { define: { _0: 'X' } } },
                { tool: 'swift', kind: { define: { _0: 'A', _1: 'B' } } },
                { tool: 'swift', kind: { unsafeFlags: { _0: ['-a', '-b'] } } },
                // As Swift 6.3.3's dump-package writes a linker's and a C
                // compiler's: the same kind, under another tool.
                {
                  tool: 'linker',
                  kind: { unsafeFlags: { _0: ['-Xlinker', '-undefined'] } },
                },
                { tool: 'c', kind: { unsafeFlags: { _0: ['-w'] } } },
                { tool: 'cxx', kind: { unsafeFlags: { _0: ['-fno-rtti'] } } },
                { tool: 'linker', kind: { linkedLibrary: { _0: 'z' } } },
                { tool: 3, kind: { unsafeFlags: { _0: ['-x'] } } },
                { kind: { unsafeFlags: { _0: ['-y'] } } },
                { tool: 'swift', kind: { odd: { _0: 3, _1: [4, 'x'] } } },
                { tool: 'swift', kind: { bare: 3 } },
                { tool: 'swift', kind: {} },
                { tool: 'swift', kind: 3 },
                { tool: 'swift' },
                // Another tool's setting with no kind to read: nothing to
                // keep, and nothing to read the name of.
                { tool: 'c', kind: {} },
                { tool: 'linker', kind: 3 },
                3,
                null,
              ],
              path: 3,
            },
          ],
        }),
      )?.targets ?? [];
    expect(target).toStrictEqual({
      name: 'T',
      type: 'regular',
      dependencies: ['P', 'B', 'Sibling'],
      plugins: ['Gen'],
      settings: [
        'strictMemorySafety',
        'define(A, B)',
        'unsafeFlags(-a -b)',
        'linker.unsafeFlags(-Xlinker -undefined)',
        'c.unsafeFlags(-w)',
        'cxx.unsafeFlags(-fno-rtti)',
        'odd(x)',
        'bare',
      ],
    });
  });
});

/**
A manifest that declares `platforms`, as `dump-package` writes each one.
*/
function declaringPlatforms(...names: string[]): string {
  return manifestOf({
    platforms: names.map((platformName) => ({
      platformName,
      version: '26.0',
      options: [],
    })),
  });
}

describe('the platforms a manifest declares (#415)', () => {
  it('reads none when the manifest declares none', () => {
    for (const text of [
      manifestOf({}),
      manifestOf({ platforms: [] }),
      manifestOf({ platforms: null }),
      recorded('dump-package-minimal'),
    ]) {
      const manifest = parseDumpPackage(text);
      expect(manifest?.platforms).toBeUndefined();
      expect(manifest !== undefined && isIosOnly(manifest)).toBe(false);
    }
  });

  it('reads each platform by its lower-cased name, in the manifest’s order', () => {
    expect(
      parseDumpPackage(recorded('dump-package-rich'))?.platforms,
    ).toStrictEqual(['macos', 'ios']);
    expect(
      parseDumpPackage(declaringPlatforms('iOS', 'watchOS'))?.platforms,
    ).toStrictEqual(['ios', 'watchos']);
  });

  it.each([
    { names: ['ios'], isOnlyIos: true },
    { names: ['ios', 'watchos'], isOnlyIos: true },
    { names: ['macos', 'ios'], isOnlyIos: false },
    { names: ['ios', 'maccatalyst', 'macos'], isOnlyIos: false },
    { names: ['macos'], isOnlyIos: false },
    { names: ['watchos'], isOnlyIos: false },
  ])('takes $names as iOS-only: $isOnlyIos', ({ names, isOnlyIos }) => {
    const manifest = parseDumpPackage(declaringPlatforms(...names));
    expect(manifest !== undefined && isIosOnly(manifest)).toBe(isOnlyIos);
  });

  it('skips a platform it cannot read', () => {
    const manifest = parseDumpPackage(
      manifestOf({
        platforms: [3, null, {}, { platformName: 4 }, { platformName: 'iOS' }],
      }),
    );
    expect(manifest?.platforms).toStrictEqual(['ios']);
    expect(manifest !== undefined && isIosOnly(manifest)).toBe(true);
  });
});
