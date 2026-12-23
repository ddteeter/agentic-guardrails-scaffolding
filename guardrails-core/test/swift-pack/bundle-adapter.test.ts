/**
`swift-bundle`'s readers (GR-20), over text of the shape the tools print.
*/

import { describe, expect, it } from 'vitest';

import {
  entitlementDifferences,
  entitlementsFileOf,
  librariesIn,
  modulesNamed,
  swiftSymbolsIn,
} from '../../src/swift-pack/bundle-adapter.js';

const VERSIONS = '(compatibility version 1.0.0, current version 7.5.3, weak)';

function otool(...libraries: string[]): string {
  return [
    '/scratch/App.app/App:',
    ...libraries.map((library) => `\t${library} ${VERSIONS}`),
    '',
  ].join('\n');
}

describe('librariesIn', () => {
  it('names each framework and library once, in order, without its version', () => {
    expect(
      librariesIn(
        otool(
          '/System/Library/Frameworks/UIKit.framework/UIKit',
          '@rpath/Kit.framework/Kit',
          '/usr/lib/libsqlite3.dylib',
          '/usr/lib/libz.1.dylib',
          '/usr/lib/libc++.1.dylib',
          '/usr/lib/libThing.A.dylib',
          '/usr/lib/libicu.2.10.dylib',
        ) + otool('/System/Library/Frameworks/UIKit.framework/UIKit'),
      ),
    ).toStrictEqual([
      'Kit',
      'libc++',
      'libicu',
      'libsqlite3',
      'libThing',
      'libz',
      'UIKit',
    ]);
  });

  it('leaves out the runtime every Swift app links, and nothing named like it', () => {
    expect(
      librariesIn(
        otool(
          '/usr/lib/swift/libswiftCore.dylib',
          '/usr/lib/libSystem.B.dylib',
          '/usr/lib/libobjc.A.dylib',
          '/usr/lib/libSystemExtra.dylib',
          '@rpath/usr/lib/swift/libswiftCore.dylib',
        ),
      ),
    ).toStrictEqual(['libswiftCore', 'libSystemExtra']);
  });

  it('reads no library from a line that is not one', () => {
    expect(
      librariesIn(`/a/App.app/App (architecture arm64):\nx\t/b/C ${VERSIONS}`),
    ).toStrictEqual([]);
  });

  it('keeps a library whose path has a space in it whole', () => {
    expect(librariesIn(otool('@rpath/My Kit.framework/My Kit'))).toStrictEqual([
      'My Kit',
    ]);
  });
});

describe('swiftSymbolsIn', () => {
  it('keeps the Swift symbols, one a line, and nothing else', () => {
    expect(
      swiftSymbolsIn(
        '\n/a/App:\n_$s4Core1aSiyF\n__mh_execute_header\nl_$s4Core1bHc\n_$s4Core1cSiyF\n',
      ),
    ).toBe('_$s4Core1aSiyF\n_$s4Core1cSiyF');
  });
});

describe('modulesNamed', () => {
  it('finds a module by its own code, and by an extension of another’s type', () => {
    expect(
      modulesNamed(
        [
          'Core.greeting() -> Swift.String',
          '(extension in Hooks):Core.Thing.probe() -> Swift.Int',
          'Hooks.second() -> Swift.Int',
          'Leak.leak() -> Swift.String',
        ].join('\n'),
        ['Hooks', 'Leak', 'Absent'],
      ),
    ).toStrictEqual(
      new Map([
        ['Hooks', '(extension in Hooks):Core.Thing.probe() -> Swift.Int'],
        ['Leak', 'Leak.leak() -> Swift.String'],
      ]),
    );
  });

  it('does not take a longer name for the module', () => {
    expect(
      modulesNamed(
        'DebugHooks.a() -> ()\nHooksUI.b() -> ()\nCore.$Hooks.getter\nCore.Hooks_1.c',
        ['Hooks'],
      ),
    ).toStrictEqual(new Map());
  });
});

const settings = (...targets: unknown[]): string =>
  JSON.stringify(targets.map((buildSettings) => ({ buildSettings })));

describe('entitlementsFileOf', () => {
  it('resolves the file of the target that builds the app', () => {
    expect(
      entitlementsFileOf(
        settings(
          {
            WRAPPER_NAME: 'W.appex',
            SRCROOT: '/x',
            CODE_SIGN_ENTITLEMENTS: 'w',
          },
          {
            WRAPPER_NAME: 'App.app',
            SRCROOT: '/repo/ios',
            CODE_SIGN_ENTITLEMENTS: 'App/Base.entitlements',
          },
        ),
        'App.app',
      ),
    ).toBe('/repo/ios/App/Base.entitlements');
  });

  it('answers an empty path for a target that names no file', () => {
    for (const file of [undefined, '']) {
      expect(
        entitlementsFileOf(
          settings({
            WRAPPER_NAME: 'App.app',
            SRCROOT: '/repo',
            CODE_SIGN_ENTITLEMENTS: file,
          }),
          'App.app',
        ),
      ).toBe('');
    }
  });

  it.each([
    ['not JSON', 'error: no project'],
    ['not a list', '{"buildSettings":{"WRAPPER_NAME":"App.app"}}'],
    ['no such target', settings({ WRAPPER_NAME: 'B.app', SRCROOT: '/r' })],
    ['no source root', settings({ WRAPPER_NAME: 'App.app' })],
    ['a target that is no object', '[null, 3, {"buildSettings": null}]'],
  ])('answers nothing for %s', (_name, text) => {
    expect(entitlementsFileOf(text, 'App.app')).toBeUndefined();
  });
});

describe('entitlementDifferences', () => {
  it('is empty when both say the same, whatever the order of their keys', () => {
    expect(
      entitlementDifferences(
        { a: true, b: { x: 1, y: ['g'] } },
        { b: { y: ['g'], x: 1 }, a: true },
      ),
    ).toStrictEqual([]);
  });

  it('says which are extra, missing and changed, with their values', () => {
    expect(
      entitlementDifferences(
        { gone: true, groups: ['one'], same: 1 },
        { extra: ['z'], groups: ['one', 'two'], same: 1 },
      ),
    ).toStrictEqual([
      'extra is ["z"], and is not expected',
      'gone is expected, and the app does not ask for it',
      'groups is ["one","two"], and ["one"] is expected',
    ]);
  });
});
