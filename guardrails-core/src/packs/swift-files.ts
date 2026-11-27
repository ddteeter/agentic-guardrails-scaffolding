/**
 * Which files are Swift's (GR-07): the predicates the Swift pack answers
 * `isSourceFile`, `isTestFile` and `isConfigFile` with. A leaf module, like
 * `typescript-files.ts`, so the analyzers can ask without importing the
 * pack object.
 */

import path from 'node:path';

export function isSwiftFile(file: string): boolean {
  return file.endsWith('.swift');
}

/**
 * Test material: a Swift file under a directory whose name ends in `Tests`
 * (`Tests/`, `DemoTests/`, `DialedUITests/`). The diff auditor decides its
 * test-target scope by the same path rule. SwiftPM lets a manifest put a
 * test target anywhere; a stack that does is read from `dump-package` when
 * the test analyzer arrives (GR-09).
 */
export function isSwiftTestFile(file: string): boolean {
  return (
    isSwiftFile(file) &&
    // The file's own name ends in `.swift`, so only a directory can match.
    file.split('/').some((segment) => segment.endsWith('Tests'))
  );
}

/**
 * The files a Swift stack's tools are configured in, by name: the package
 * manifest and its lockfile, the XcodeGen project, each tool's own config
 * and the import rules. ast-grep's rule files are not listed: where they
 * live is in `sgconfig.yml`'s `ruleDirs`, which this does not read.
 */
const CONFIG_FILE_NAMES: ReadonlySet<string> = new Set([
  'Package.swift',
  'Package.resolved',
  'project.yml',
  '.swiftlint.yml',
  '.swiftformat',
  '.periphery.yml',
  'sgconfig.yml',
  'guardrails-imports.json',
]);

export function isSwiftConfigFile(file: string): boolean {
  return CONFIG_FILE_NAMES.has(path.posix.basename(file));
}
