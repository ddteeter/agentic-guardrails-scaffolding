/**
What the `swift-mutate` analyzer works out from a package's manifest
before it starts the runner (GR-15), and the request it then writes. The
runner is on the other side of a boundary and cannot read a manifest, so
the two things it needs from one are worked out here: which test targets
test the files under mutation, and which local packages have to be
mirrored beside the package for it to build at all.
*/

import path from 'node:path';

import type {
  GateRun,
  RequestInput,
  RunnerSettings,
} from '../swift-mutate/request.js';
import type { LineRange } from '../verify/line-range.js';
import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';
import { type PackageManifest, sourcesOf } from './manifest.js';
import { packageCheckFailed } from './package-failure.js';

/**
Where the runner's files are kept, repo-relative: each package's request
and report, the workers' sandboxes, and the ledger.
*/
export const MUTATION_DIRECTORY = '.guardrails/mutation';

/**
Where every run adds a row for each package it mutated.
*/
export const LEDGER = `${MUTATION_DIRECTORY}/ledger.jsonl`;

/**
The test targets that test `files` (each relative to the package): those
whose manifest dependencies name the target a file is in, or a product
of this package that holds it. In the manifest's order; empty when none
does, and then every test of the package is run.
*/
export function testTargetsOf(
  manifest: PackageManifest,
  files: readonly string[],
): string[] {
  const mutated = manifest.targets
    .filter(
      (target) =>
        target.type !== 'test' &&
        files.some((file) => file.startsWith(`${sourcesOf(target)}/`)),
    )
    .map((target) => target.name);
  const names = new Set([
    ...mutated,
    ...manifest.products
      .filter((product) =>
        product.targets.some((target) => mutated.includes(target)),
      )
      .map((product) => product.name),
  ]);
  return manifest.targets
    .filter(
      (target) =>
        target.type === 'test' &&
        target.dependencies.some((dependency) => names.has(dependency)),
    )
    .map((target) => target.name);
}

function outsideRepo(directory: string, dependency: string): Violation {
  return packageCheckFailed(
    directory,
    `swift-mutate could not run for ${directory}: its local dependency ` +
      `${dependency} is outside the repository, so the package cannot be ` +
      `mirrored into a sandbox with it. NO mutant of this package was ` +
      `tested. A mutation run that did not happen is a failed gate, not a ` +
      `clean one.`,
  );
}

interface DependencyWalk {
  /**
  The package under mutation, repo-relative: never one of its own dependencies.
  */
  directory: string;
  /**
  Every absolute form of the repository root (`rootForms`).
  */
  roots: readonly string[];
  manifestOf: (directory: string) => Promise<PackageManifest | Violation[]>;
}

/**
Add the local package at `dependency` to `found`, and its own local
dependencies after it. Answers the violations that stop the walk.
*/
async function follow(
  dependency: string,
  walk: DependencyWalk,
  found: Set<string>,
): Promise<Violation[] | undefined> {
  const directory = repoPathOf(dependency, walk.roots);
  if (directory === undefined) {
    return [outsideRepo(walk.directory, dependency)];
  }
  if (directory === walk.directory || found.has(directory)) {
    return undefined;
  }
  found.add(directory);
  const read = await walk.manifestOf(directory);
  return Array.isArray(read) ? read : followAll(read, walk, found);
}

async function followAll(
  manifest: PackageManifest,
  walk: DependencyWalk,
  found: Set<string>,
): Promise<Violation[] | undefined> {
  for (const dependency of manifest.local) {
    const violations = await follow(dependency.path, walk, found);
    if (violations !== undefined) {
      return violations;
    }
  }
  return undefined;
}

/**
The directories of every local package `manifest`'s package depends on,
its dependencies' own included, repo-relative and each once; or the
violations that say why they could not be worked out.
*/
export async function localDependenciesOf(
  manifest: PackageManifest,
  walk: DependencyWalk,
): Promise<{ directories: string[] } | { violations: Violation[] }> {
  const found = new Set<string>();
  const violations = await followAll(manifest, walk, found);
  return violations === undefined
    ? { directories: [...found] }
    : { violations };
}

/**
One file of a request, as the analyzer has it.
*/
export interface FileToMutate {
  /**
  Relative to the package.
  */
  path: string;
  /**
  The changed lines; absent means the whole file.
  */
  ranges?: readonly LineRange[] | undefined;
}

/**
The request for one package, and where it is written. The runner's files
for a package are kept under its whole directory, `/` written as `__`
(`root` for a package at the repository's own root): two packages can
share a last name, and a run that keeps its reports needs both (#395).
*/
export function mutationRequest(given: {
  /**
  The package, repo-relative.
  */
  directory: string;
  files: readonly FileToMutate[];
  localDependencies: readonly string[];
  testFilter: readonly string[];
  settings: RunnerSettings | undefined;
  developerDir: string | undefined;
  run?: GateRun;
}): { path: string; input: RequestInput } {
  const name =
    given.directory === '.' ? 'root' : given.directory.replaceAll('/', '__');
  const home = path.posix.join(MUTATION_DIRECTORY, name);
  return {
    path: path.posix.join(home, 'request.json'),
    input: {
      packageRoot: given.directory,
      localDependencies: given.localDependencies,
      files: given.files.map((file) => ({
        path: file.path,
        ...(file.ranges !== undefined && {
          ranges: file.ranges.map((range): [number, number] => [
            range.start,
            range.end,
          ]),
        }),
      })),
      testFilter: given.testFilter,
      ...given.settings,
      sandboxRoot: MUTATION_DIRECTORY,
      ...(given.developerDir !== undefined && {
        developerDir: given.developerDir,
      }),
      reportPath: path.posix.join(home, 'report.json'),
      metricsPath: LEDGER,
      ...(given.run !== undefined && { run: given.run }),
    },
  };
}
