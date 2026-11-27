/**
 * The analyzers that judge a package by its manifest (GR-08):
 * `swift-settings` and `spm-lock`. Each is handed the packages the run
 * covers and a way to read a manifest, and returns what it found; how a
 * manifest is dumped, memoised and failed is the caller's.
 */

import path from 'node:path';

import type { StackConfig } from '../packs/pack.js';
import type { Violation } from '../violation.js';
import type { PackageManifest } from './manifest.js';
import { manifestLockViolations, resolvedLockViolations } from './spm-lock.js';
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
