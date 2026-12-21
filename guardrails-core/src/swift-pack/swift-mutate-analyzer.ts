/**
The `swift-mutate` analyzer (GR-15): the Swift pack's side of the
mutation runner. For each package with a changed file in the stack's
mutation scope it writes the runner a request, starts the runner as a
process of its own (so the machine's lock can be held around it and
nothing else), and reads the report back.

The report is in the schema Stryker writes, so the Stryker adapter reads
it; what it finds is re-labelled as this analyzer's. No line ranges are
handed to the adapter: its range filter is containment (Stryker's rule,
for verdicts folded back from a cache), the Swift generator's is
intersection, and this report holds nothing the run did not ask for.
*/

import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import type { ExecResult } from '../exec.js';
import type { LockedRun } from '../mutation-lock.js';
import type { StackConfig } from '../packs/pack.js';
import { EXIT_BASELINE_FAILED, isUnbuilt } from '../swift-mutate/run.js';
import { analyzerFailedViolation } from '../verify/analyzer-failure.js';
import type { Rung } from '../verify/analyzer-policy.js';
import type { LineRange } from '../verify/line-range.js';
import {
  holdCappedViolations,
  mutationDeferredViolation,
  mutationLockTimeoutViolation,
} from '../verify/lock-violations.js';
import {
  type StrykerMutant,
  isStrykerReportJson,
  mutationDetail,
  parseStrykerJson,
  reportedMutants,
} from '../verify/stryker-adapter.js';
import type { Violation } from '../violation.js';
import type { PackageManifest } from './manifest.js';
import {
  MUTATION_DIRECTORY,
  localDependenciesOf,
  mutationRequest,
  testTargetsOf,
} from './mutation-request.js';
import { isInMutationScope } from './mutation-scope.js';

/**
What one run of the analyzer is handed.
*/
export interface MutateRun {
  repoRoot: string;
  stack: StackConfig;
  rung: Rung;
  /**
  One id for the whole run, which every package's ledger row carries.
  */
  runId: string;
  /**
  Whether `files` are changed files, or every file there is.
  */
  scope: 'changed' | 'whole';
  /**
  Every changed file of the stack, repo-relative.
  */
  files: readonly string[];
  /**
  Every absolute form of the repository root (`rootForms`).
  */
  roots: readonly string[];
  /**
  The Xcode the stack's tools run with, when one was resolved.
  */
  developerDir: string | undefined;
  /**
  The package directory that owns a file, repo-relative.
  */
  packageOf: (file: string) => string | undefined;
  /**
  Is the package mutated at all? One that supports only iOS is not (#415),
  and the answer says so where it is printed.
  */
  isTested: (directory: string) => Promise<boolean>;
  manifestOf: (directory: string) => Promise<PackageManifest | Violation[]>;
  /**
  The changed lines of each tracked file; a file with no entry is new.
  */
  lineRanges: () => Promise<ReadonlyMap<string, readonly LineRange[]>>;
  /**
  Start the CLI with `args` under the machine's lock, from the
  repository root; `undefined` when there is no built CLI to start.
  */
  launch: ((args: string[]) => Promise<LockedRun>) | undefined;
  readFile: (file: string) => string | undefined;
  /**
  Write a file, making its directory first.
  */
  writeFile: (file: string, text: string) => void;
  removeFile: (file: string) => void;
}

function failed(file: string, message: string): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file,
    message,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

function inNoPackage(file: string): Violation {
  return failed(
    file,
    `swift-mutate could not mutate ${file}: it is in the stack’s mutation ` +
      `scope ("mutate") but in no Swift package, and the runner builds and ` +
      `tests a package. Move it into a package, or take it out of the ` +
      `scope with "mutateExclude" (which is the owner’s to approve). A file ` +
      `that was not mutated is a failed gate, not a clean one.`,
  );
}

function noRunner(): Violation {
  return failed(
    'package.json',
    'swift-mutate could not start: guardrails-core’s built CLI ' +
      '(dist/cli.mjs) is not beside the code that is running, so there is ' +
      'no runner to start. Reinstall guardrails-core, or build it (`npm ' +
      'run build`) in a checkout. NO mutant was tested. A mutation run ' +
      'that did not happen is a failed gate, not a clean one.',
  );
}

/**
How much of what the runner said about a failed baseline reaches the message.
*/
const DETAIL_CHARS = 600;

function baselineFailed(directory: string, said: string): Violation {
  const flat = said
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(' / ');
  const detail =
    flat.length > DETAIL_CHARS ? `${flat.slice(0, DETAIL_CHARS)}…` : flat;
  return {
    ruleId: 'swift-mutate/baseline-failed',
    file: path.posix.join(directory, 'Package.swift'),
    message:
      `NO mutant of ${directory} was tested: ${detail}. Fix the package’s ` +
      `build and tests first; a mutation run that did not happen is a ` +
      `failed gate, not a clean one.`,
    severity: 'error',
    fixable: false,
    tool: 'swift-mutate',
  };
}

/**
A surviving mutant, as this analyzer's finding rather than Stryker's.
*/
function relabelled(violation: Violation): Violation {
  return {
    ...violation,
    ruleId: violation.ruleId.replace('stryker/', 'swift-mutate/'),
    tool: 'swift-mutate',
  };
}

/**
A mutant whose build ran out of time even when built alone. Dropped, it
would be a green gate over a mutant nobody tested (the Swift pack design,
Owner decisions 23); counted killed, a kill nothing made. The owner's ruling is that it
fails the gate, and that the one way past is a disable directive, which
the diff auditor reports as a `mutation-suppress` for the owner to
approve: with it on the line above, the generator marks the mutant
`Ignored` and it is never built.
*/
function unbuilt(file: string, mutant: StrykerMutant): Violation {
  const name = mutant.mutatorName;
  const { line } = mutant.location.start;
  const detail = mutationDetail(mutant.replacement);
  return {
    ruleId: 'swift-mutate/build-timeout',
    file,
    line,
    message:
      `${name} mutant was never tested: ${String(mutant.statusReason)} ` +
      `(the stack’s \`mutation.buildTimeoutMs\`), so no test ran against ` +
      `it${detail === '' ? '.' : detail} A mutant nobody tested is a ` +
      `failed gate, not a clean one. If the machine was busy, run the gate ` +
      `again. If the compiler cannot build this mutant in time, the way ` +
      `past is \`// guardrails-mutate:disable-next-line ${name} -- <why>\` ` +
      `on the line above line ${String(line)} (or ${name} added to the one ` +
      `there), which is a suppression for the owner to approve.`,
    severity: 'error',
    fixable: false,
    tool: 'swift-mutate',
  };
}

/**
What a report the runner wrote finds: the survivors, then the unbuilt.
*/
function findingsIn(report: string, files: readonly string[]): Violation[] {
  return [
    ...parseStrykerJson(report, files).map((violation) =>
      relabelled(violation),
    ),
    ...reportedMutants(report, files)
      .filter(({ mutant }) => isUnbuilt(mutant))
      .map(({ file, mutant }) => unbuilt(file, mutant)),
  ];
}

interface PackageRun {
  directory: string;
  /**
  The package's files to mutate, repo-relative; never empty.
  */
  files: readonly string[];
  reportFile: string;
}

/**
What a runner that ran amounts to. A kill outranks everything, a report
counts only from an exit of 0, and an exit of 0 with no report is a
failure: the report is the one thing a clean run always leaves.
*/
function verdictOf(
  run: MutateRun,
  packageRun: PackageRun,
  result: ExecResult,
): Violation[] {
  if (result.spawnFailed === true) {
    // Reported as `guardrails/analyzer-missing` by the orchestrator.
    return [];
  }
  const hasExited = result.signal === undefined;
  const report = run.readFile(packageRun.reportFile) ?? '';
  if (hasExited && result.code === 0 && isStrykerReportJson(report)) {
    return findingsIn(report, packageRun.files);
  }
  return [
    hasExited && result.code === EXIT_BASELINE_FAILED
      ? baselineFailed(packageRun.directory, result.stderr)
      : analyzerFailedViolation('swift-mutate', result),
  ];
}

async function mutatePackage(
  run: MutateRun,
  launch: NonNullable<MutateRun['launch']>,
  {
    directory,
    files,
    ranges,
  }: {
    directory: string;
    files: readonly [string, ...string[]];
    ranges: ReadonlyMap<string, readonly LineRange[]>;
  },
): Promise<Violation[]> {
  const manifest = await run.manifestOf(directory);
  if (Array.isArray(manifest)) {
    return manifest;
  }
  const local = await localDependenciesOf(manifest, {
    directory,
    roots: run.roots,
    manifestOf: run.manifestOf,
  });
  if ('violations' in local) {
    return local.violations;
  }
  const mutated = files.map((file) => ({
    path: path.posix.relative(directory, file),
    changed: ranges.get(file),
  }));
  const request = mutationRequest({
    directory,
    files: mutated.map(({ path: file, changed }) => ({
      path: file,
      ranges: changed,
    })),
    localDependencies: local.directories,
    testFilter: testTargetsOf(
      manifest,
      mutated.map((file) => file.path),
    ),
    settings: run.stack.mutation,
    developerDir: run.developerDir,
    run: { id: run.runId, rung: run.rung, scope: run.scope },
  });
  const at = (file: string): string => path.join(run.repoRoot, file);
  // The runner's directory ignores itself: sandboxes are copies of the
  // repository's own packages, and nothing in them is for git to see.
  run.writeFile(at(path.posix.join(MUTATION_DIRECTORY, '.gitignore')), '*\n');
  run.writeFile(
    at(request.path),
    `${JSON.stringify(request.input, undefined, 2)}\n`,
  );
  const reportFile = at(request.input.reportPath);
  // A report an earlier run left must not be read as this one's.
  run.removeFile(reportFile);
  const locked = await launch(['swift-mutate', '--request', request.path]);
  if (locked.kind === 'deferred') {
    return files.map((file) =>
      mutationDeferredViolation(file, run.rung, locked.holding),
    );
  }
  if (locked.kind === 'timed-out') {
    return [
      mutationLockTimeoutViolation(files[0], locked.lock, locked.holding),
    ];
  }
  if (locked.kind === 'hold-capped') {
    // Its report, if the stop left one, is partial: it is not read (#421).
    return holdCappedViolations(locked, {
      files,
      blockOn: files[0],
      rung: run.rung,
    });
  }
  return verdictOf(run, { directory, files, reportFile }, locked.result);
}

/**
The files of `inScope`, grouped by the package that owns each, in the order
each package is first touched; a file in no package is under `undefined`.
*/
function byPackage(
  run: MutateRun,
  inScope: readonly string[],
): Map<string | undefined, [string, ...string[]]> {
  const groups = new Map<string | undefined, [string, ...string[]]>();
  for (const file of inScope) {
    const owner = run.packageOf(file);
    const group = groups.get(owner);
    if (group === undefined) {
      groups.set(owner, [file]);
    } else {
      group.push(file);
    }
  }
  return groups;
}

/**
Mutate the changed lines of every changed file in the stack's mutation
scope, a package at a time: SwiftPM is CPU-heavy, and each run holds the
machine's lock.
*/
export async function swiftMutateOver(run: MutateRun): Promise<Violation[]> {
  const inScope = run.files.filter((file) =>
    isInMutationScope(run.stack, file),
  );
  if (inScope.length === 0) {
    return [];
  }
  const { launch } = run;
  if (launch === undefined) {
    return [noRunner()];
  }
  const ranges = await run.lineRanges();
  const violations: Violation[] = [];
  for (const [directory, files] of byPackage(run, inScope)) {
    violations.push(
      ...(directory === undefined
        ? files.map((file) => inNoPackage(file))
        : await mutateIfTested(run, launch, { directory, files, ranges })),
    );
  }
  return violations;
}

/**
`mutatePackage`, unless the run leaves the package out: then nothing.
*/
async function mutateIfTested(
  run: MutateRun,
  launch: NonNullable<MutateRun['launch']>,
  group: Parameters<typeof mutatePackage>[2],
): Promise<Violation[]> {
  return (await run.isTested(group.directory))
    ? mutatePackage(run, launch, group)
    : [];
}

/**
What the runner is started with: this Node, and guardrails-core's own CLI.
*/
export interface RunnerCommand {
  command: string;
  args: string[];
}

/**
The runner's command, when the built CLI is beside `moduleUrl`. From
`dist/` it is a sibling of the bundle running this; from `src/` (tests, a
checkout before its build) there is none.
*/
export function runnerBeside(
  moduleUrl: string,
  isFile: (file: string) => boolean = existsSync,
): RunnerCommand | undefined {
  const cli = fileURLToPath(new URL('cli.mjs', moduleUrl));
  return isFile(cli) ? { command: process.execPath, args: [cli] } : undefined;
}
