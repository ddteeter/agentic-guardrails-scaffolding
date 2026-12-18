import { describe, expect, it } from 'vitest';

import {
  conventionalTests,
  ownerIn,
  packageOf,
  touchedPackages,
} from '../../src/swift-pack/packages.js';

/**
A manifest probe over a fixed set of package directories.
*/
function manifestsIn(...directories: string[]): (directory: string) => boolean {
  return (directory) => directories.includes(directory);
}

describe('packageOf', () => {
  const hasManifest = manifestsIn('ios/Packages/Domain', 'ios/Packages');

  it('is the nearest ancestor directory that holds a manifest', () => {
    expect(
      packageOf(
        'ios/Packages/Domain/Sources/Domain/A.swift',
        'ios',
        hasManifest,
      ),
    ).toBe('ios/Packages/Domain');
    expect(packageOf('ios/Packages/Other/B.swift', 'ios', hasManifest)).toBe(
      'ios/Packages',
    );
  });

  it('is the directory of the manifest itself', () => {
    expect(
      packageOf('ios/Packages/Domain/Package.swift', 'ios', hasManifest),
    ).toBe('ios/Packages/Domain');
  });

  it('is nothing for a file under no manifest', () => {
    expect(packageOf('ios/App/Main.swift', 'ios', hasManifest)).toBeUndefined();
  });

  it('does not look above the stack root', () => {
    const hasManifestAboveRoot = manifestsIn('.', 'apps');
    expect(
      packageOf('apps/ios/App/Main.swift', 'apps/ios', hasManifestAboveRoot),
    ).toBeUndefined();
  });

  it('finds a manifest at the stack root itself', () => {
    expect(packageOf('ios/Sources/A.swift', 'ios', manifestsIn('ios'))).toBe(
      'ios',
    );
  });

  it('finds a manifest at the repository root for a stack rooted there', () => {
    expect(packageOf('Sources/Demo/A.swift', '.', manifestsIn('.'))).toBe('.');
    expect(packageOf('Package.swift', '.', manifestsIn('.'))).toBe('.');
  });

  it('stops at the repository root when nothing there holds a manifest', () => {
    expect(
      packageOf('Sources/Demo/A.swift', '.', manifestsIn()),
    ).toBeUndefined();
    expect(packageOf('A.swift', '.', manifestsIn())).toBeUndefined();
  });

  it('asks about each ancestor once, nearest first, and stops at the first hit', () => {
    const asked: string[] = [];
    packageOf('ios/a/b/c/F.swift', 'ios', (directory) => {
      asked.push(directory);
      return directory === 'ios/a';
    });
    expect(asked).toStrictEqual(['ios/a/b/c', 'ios/a/b', 'ios/a']);
  });
});

describe('touchedPackages', () => {
  it('lists each package once, in the order first touched', () => {
    expect(
      touchedPackages(
        [
          'ios/Packages/B/Sources/B/One.swift',
          'ios/Packages/A/Sources/A/Two.swift',
          'ios/Packages/B/Tests/BTests/Three.swift',
          'ios/App/Main.swift',
        ],
        'ios',
        manifestsIn('ios/Packages/A', 'ios/Packages/B'),
      ),
    ).toStrictEqual(['ios/Packages/B', 'ios/Packages/A']);
  });

  it('is empty when no file is in a package', () => {
    expect(
      touchedPackages(['ios/App/Main.swift'], 'ios', manifestsIn()),
    ).toStrictEqual([]);
  });
});

describe('ownerIn', () => {
  const owner = ownerIn('ios', manifestsIn('ios/Packages/Domain', 'ios/Flat'));

  it('names the package directory and the target of a source file', () => {
    expect(owner('ios/Packages/Domain/Sources/Domain/Deep/A.swift')).toBe(
      'ios/Packages/Domain:Domain',
    );
  });

  it('names the test target of a test file', () => {
    expect(owner('ios/Packages/Domain/Tests/DomainTests/ATests.swift')).toBe(
      'ios/Packages/Domain:DomainTests',
    );
  });

  it('names only the package for a file outside Sources and Tests', () => {
    expect(owner('ios/Packages/Domain/Package.swift')).toBe(
      'ios/Packages/Domain',
    );
    expect(owner('ios/Packages/Domain/Plugins/P/main.swift')).toBe(
      'ios/Packages/Domain',
    );
  });

  it('names only the package for a file directly under Sources', () => {
    expect(owner('ios/Flat/Sources/main.swift')).toBe('ios/Flat');
  });

  it('reads Sources and Tests only as the first directory of the package', () => {
    expect(owner('ios/Flat/Other/Sources/X/A.swift')).toBe('ios/Flat');
  });

  it('has no owner for a file in no package', () => {
    expect(owner('ios/App/Main.swift')).toBeUndefined();
  });

  it('names targets of a package at the repository root', () => {
    expect(ownerIn('.', manifestsIn('.'))('Sources/Demo/A.swift')).toBe(
      '.:Demo',
    );
  });
});

describe('conventionalTests', () => {
  const listed: string[] = [];
  const tests = conventionalTests(
    'ios',
    manifestsIn('ios/Packages/Domain'),
    (directory) => {
      listed.push(directory);
      return directory === 'ios/Packages/Domain/Tests/DomainTests'
        ? [`${directory}/B.swift`, `${directory}/A.swift`]
        : [];
    },
  );

  it('lists the Swift files of the target’s test target, sorted', () => {
    expect(
      tests('ios/Packages/Domain/Sources/Domain/Deep/Verdict.swift'),
    ).toStrictEqual([
      'ios/Packages/Domain/Tests/DomainTests/A.swift',
      'ios/Packages/Domain/Tests/DomainTests/B.swift',
    ]);
    expect(listed.at(-1)).toBe('ios/Packages/Domain/Tests/DomainTests');
  });

  it('finds none for a target with no test target of its name', () => {
    expect(tests('ios/Packages/Domain/Sources/Other/A.swift')).toStrictEqual(
      [],
    );
  });

  it('is not worked out for a test file, a manifest or a file in no package', () => {
    expect(
      tests('ios/Packages/Domain/Tests/DomainTests/A.swift'),
    ).toBeUndefined();
    expect(tests('ios/Packages/Domain/Package.swift')).toBeUndefined();
    expect(tests('ios/Packages/Domain/Sources/main.swift')).toBeUndefined();
    expect(tests('ios/App/Main.swift')).toBeUndefined();
  });
});
