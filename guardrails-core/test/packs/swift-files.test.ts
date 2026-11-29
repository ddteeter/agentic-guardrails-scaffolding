import { describe, expect, it } from 'vitest';

import {
  isSwiftBuildInput,
  isSwiftConfigFile,
  isSwiftFile,
  isSwiftTestFile,
} from '../../src/packs/swift-files.js';

describe('isSwiftFile', () => {
  it('is a file that ends in .swift', () => {
    expect(isSwiftFile('ios/Sources/Demo/A.swift')).toBe(true);
    expect(isSwiftFile('Package.swift')).toBe(true);
  });

  it('is not another file, or one that only mentions the extension', () => {
    expect(isSwiftFile('ios/A.swift.orig')).toBe(false);
    expect(isSwiftFile('ios/A.ts')).toBe(false);
    expect(isSwiftFile('ios/Aswift')).toBe(false);
    expect(isSwiftFile('ios/.swiftformat')).toBe(false);
  });
});

describe('isSwiftTestFile', () => {
  it('is a Swift file under a directory whose name ends in Tests', () => {
    expect(isSwiftTestFile('ios/Tests/DemoTests/A.swift')).toBe(true);
    expect(isSwiftTestFile('ios/Packages/P/Tests/Helpers/B.swift')).toBe(true);
    expect(isSwiftTestFile('ios/DialedUITests/C.swift')).toBe(true);
  });

  it('is not a source file, whatever it is called', () => {
    expect(isSwiftTestFile('ios/Sources/Demo/A.swift')).toBe(false);
    expect(isSwiftTestFile('ios/Sources/Demo/ATests.swift')).toBe(false);
    expect(isSwiftTestFile('ios/Sources/TestsSupport/A.swift')).toBe(false);
  });

  it('is not a file of another language under a test directory', () => {
    expect(isSwiftTestFile('ios/Tests/DemoTests/fixture.json')).toBe(false);
  });
});

describe('isSwiftBuildInput', () => {
  it.each([
    'ios/Sources/CShim/shim.c',
    'ios/Sources/CShim/include/shim.h',
    'ios/Tests/Fixtures/data.json',
    'ios/Sources/Demo/A.swift',
  ])('is %s', (file) => {
    expect(isSwiftBuildInput(file)).toBe(true);
  });

  it.each(['README.md', 'ios/docs/GUIDE.MARKDOWN', 'ios/NOTES.txt'])(
    'is not plain documentation: %s',
    (file) => {
      expect(isSwiftBuildInput(file)).toBe(false);
    },
  );

  it.each([
    'ios/Resources/guide.mdx',
    'ios/Resources/notes.txt.in',
    'ios/Resources/page.md.tmpl',
  ])(
    'is a file that only starts with a documentation extension: %s',
    (file) => {
      expect(isSwiftBuildInput(file)).toBe(true);
    },
  );
});

describe('isSwiftConfigFile', () => {
  it.each([
    'Package.swift',
    'ios/Packages/Domain/Package.swift',
    'ios/Packages/Domain/Package.resolved',
    'ios/project.yml',
    'ios/.swiftlint.yml',
    'ios/.swiftformat',
    'ios/.periphery.yml',
    'ios/sgconfig.yml',
    'ios/guardrails-imports.json',
    'ios/.jscpd.json',
    'ios/.config/jscpd.json',
  ])('is %s', (file) => {
    expect(isSwiftConfigFile(file)).toBe(true);
  });

  it.each([
    'ios/Sources/Demo/A.swift',
    'ios/Sources/Demo/MyPackage.swift',
    'ios/other.yml',
    'ios/project.yml.bak',
    'ios/rules/no-print.yml',
    'package.json',
  ])('is not %s', (file) => {
    expect(isSwiftConfigFile(file)).toBe(false);
  });
});
