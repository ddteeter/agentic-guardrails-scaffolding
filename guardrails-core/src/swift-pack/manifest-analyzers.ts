/**
 * The analyzers that judge a package by its manifest (GR-08):
 * `swift-settings`, `spm-lock` and `swift-imports`. Each is handed the
 * packages the run covers and a way to read a manifest, and returns what it
 * found; how a manifest is dumped, memoised and failed is the caller's.
 */

import path from 'node:path';

import type { StackConfig } from '../packs/pack.js';
import type { Violation } from '../violation.js';
import type { ManifestTarget, PackageManifest } from './manifest.js';
import { manifestLockViolations, resolvedLockViolations } from './spm-lock.js';
import {
  type TargetImports,
  importViolations,
  importsIn,
  parseImportRules,
} from './swift-imports.js';
import {
  DEFAULT_REQUIRED_SETTINGS,
  settingsViolations,
} from './swift-settings.js';

/**
A manifest, or the violations that say why it could not be read.
*/
export type ManifestRead = PackageManifest | Violation[];

export interface PackageRun {
  repoRoot: string;
  stack: StackConfig;
  /**
  The package directories this run covers, repo-relative.
  */
  packages: readonly string[];
  manifestOf: (directory: string) => Promise<ManifestRead>;
  /**
  The text of an absolute file, or `undefined` when there is none.
  */
  readFile: (file: string) => string | undefined;
}

/**
 * `judge`, over each covered package's manifest in turn. A manifest that
 * could not be read contributes the violations that say so.
 */
async function overManifests(
  run: PackageRun,
  judge: (manifest: PackageManifest, directory: string) => Violation[],
): Promise<Violation[]> {
  const violations: Violation[] = [];
  for (const directory of run.packages) {
    const read = await run.manifestOf(directory);
    violations.push(...(Array.isArray(read) ? read : judge(read, directory)));
  }
  return violations;
}

function manifestFileOf(directory: string): string {
  return path.posix.join(directory, 'Package.swift');
}

export function swiftSettingsOver(run: PackageRun): Promise<Violation[]> {
  const required = run.stack.requiredSettings ?? DEFAULT_REQUIRED_SETTINGS;
  return overManifests(run, (manifest, directory) =>
    settingsViolations(manifest, manifestFileOf(directory), required),
  );
}

export function spmLockOver(run: PackageRun): Promise<Violation[]> {
  const allowlist = run.stack.allowlist ?? [];
  return overManifests(run, (manifest, directory) => {
    const manifestFile = manifestFileOf(directory);
    const resolvedFile = path.posix.join(directory, 'Package.resolved');
    return [
      ...manifestLockViolations(manifest, {
        manifestFile,
        allowlist,
        arePluginsAllowed:
          run.stack.allowPluginsIn?.some((glob) =>
            path.posix.matchesGlob(directory, glob),
          ) === true,
      }),
      ...resolvedLockViolations(
        run.readFile(path.join(run.repoRoot, resolvedFile)),
        {
          resolvedFile,
          manifestFile,
          allowlist,
          hasRemoteDependencies: manifest.remote.length > 0,
        },
      ),
    ];
  });
}

export interface ImportsRun extends PackageRun {
  /**
  The stack's import rules file, repo-relative.
  */
  rulesFile: string;
  /**
  The paths under `cwd` that match any of `patterns`, relative to it.
  */
  glob: (patterns: readonly string[], cwd: string) => string[];
}

/**
The target types that hold Swift source: the ones whose imports are read.
*/
const SWIFT_TARGET_TYPES: ReadonlySet<string> = new Set([
  'regular',
  'executable',
  'test',
  'macro',
]);

/**
 * Where a target's sources are, relative to its package: where the
 * manifest says, else SwiftPM's default for its type.
 */
function sourcesOf(target: ManifestTarget): string {
  return (
    target.path ??
    path.posix.join(target.type === 'test' ? 'Tests' : 'Sources', target.name)
  );
}

function rulesUnread(file: string, problems: readonly string[]): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file,
    message:
      `the import rules in ${file} could not be read, so NO import rule ` +
      `was checked: ${problems.join('; ')}. A rule that was skipped is not ` +
      `a rule that passed.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
 * One target's imports, read from its sources, with the modules its
 * manifest lets it import: each dependency it declares, and the targets of
 * every product it declares.
 */
function importsOfTarget(
  run: ImportsRun,
  directory: string,
  target: ManifestTarget,
  products: readonly PackageManifest['products'][number][],
): TargetImports {
  const sources = path.posix.join(directory, sourcesOf(target));
  const files = run
    .glob([`${sources}/**/*.swift`], run.repoRoot)
    .toSorted((left, right) => left.localeCompare(right));
  const vended = products
    .filter(({ name }) => target.dependencies.includes(name))
    .flatMap((product) => product.targets);
  return {
    name: target.name,
    isTest: target.type === 'test',
    declared: [...target.dependencies, ...vended],
    imports: files.flatMap((file) => {
      const source = run.readFile(path.join(run.repoRoot, file)) ?? '';
      return importsIn(source).map((found) => ({ ...found, file }));
    }),
  };
}

/**
 * `swift-imports` over the covered packages. A stack with no rules file
 * holds its imports to nothing; one whose rules cannot be read fails.
 */
export async function swiftImportsOver(run: ImportsRun): Promise<Violation[]> {
  const text = run.readFile(path.join(run.repoRoot, run.rulesFile));
  if (text === undefined) {
    return [];
  }
  const parsed = parseImportRules(text);
  if ('problems' in parsed) {
    return [rulesUnread(run.rulesFile, parsed.problems)];
  }
  const unread: Violation[] = [];
  const manifests: [string, PackageManifest][] = [];
  for (const directory of run.packages) {
    const read = await run.manifestOf(directory);
    if (Array.isArray(read)) {
      unread.push(...read);
    } else {
      manifests.push([directory, read]);
    }
  }
  const products = manifests.flatMap(([, manifest]) => manifest.products);
  const targets = manifests.flatMap(([directory, manifest]) =>
    manifest.targets
      .filter((target) => SWIFT_TARGET_TYPES.has(target.type))
      .map((target) => importsOfTarget(run, directory, target, products)),
  );
  const modules = manifests.flatMap(([, manifest]) =>
    manifest.targets.map(({ name }) => name),
  );
  return [...unread, ...importViolations(targets, parsed.rules, modules)];
}
