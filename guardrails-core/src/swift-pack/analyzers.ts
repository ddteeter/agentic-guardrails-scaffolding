/**
The Swift pack's analyzers: `swift-build`, `swiftlint`, `swiftformat` and
`ast-grep` (GR-07), `swift-test` with the coverage floor (GR-09), the
manifest analyzers and Periphery (GR-08), `swift-dupes`,
`swift-app-build` (GR-10), `swift-bundle` (GR-20) and `swift-mutate`
(GR-15).

Every one runs from the stack root with no `--config`, so each tool finds
the consumer's own configuration the way it does on the command line, and
with `DEVELOPER_DIR` set to an Xcode. Before a tool is spawned its
stack's developer directory is resolved and its version is held to the
stack's pin; both are worked out once per run. `swift-dupes` is the
exception to both: see `dupesAnalyzer`.

The runners take a structural slice of the orchestrator's options rather
than importing its types: the orchestrator imports the packs.
*/

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { CONFIG_FILE_NAME } from '../config.js';
import type { Exec, ExecResult } from '../exec.js';
import { gateHoldCapReader } from '../gate-run-log.js';
import { type MutationLock, runUnderLock } from '../mutation-lock.js';
import { textIfPresent } from '../open-once.js';
import type { AppTarget, PackAnalyzer, StackConfig } from '../packs/pack.js';
import { isSwiftFile } from '../packs/swift-files.js';
import {
  analyzerFailedViolation,
  withExitCodeCheck,
} from '../verify/analyzer-failure.js';
import type { Rung } from '../verify/analyzer-policy.js';
import { changedLineRanges } from '../verify/mutate-ranges.js';
import type { Violation } from '../violation.js';
import { compiledModules, isCompiled } from './app-covered.js';
import { APP_BUILD } from './app-build-adapter.js';
import { parseAstGrepStream } from './ast-grep-adapter.js';
import {
  type CoverageReport,
  coverageFloor,
  parseCoverageExport,
} from './coverage-floor.js';
import { importRulesOf } from './import-counts.js';
import { rootForms } from './diagnostic-paths.js';
import {
  type ManifestRead,
  type PackageRun,
  spmLockOver,
  swiftImportsOver,
  swiftSettingsOver,
} from './manifest-analyzers.js';
import {
  iosPackageBuildOver,
  iosPackageDerivedData,
} from './ios-package-build.js';
import {
  isIosOnly,
  type PackageManifest,
  parseDumpPackage,
  sourcesOf,
} from './manifest.js';
import { parsePeripheryJson } from './periphery-adapter.js';
import { packageCheckFailed } from './package-failure.js';
import { isInMutationScope } from './mutation-scope.js';
import {
  dependentsOf,
  packageOf,
  sourcePackages,
  touchedPackages,
} from './packages.js';
import { sharedPackagesPath, withSharedPackages } from './shared-packages.js';
import { filesUnder } from './archived-files.js';
import {
  type AppBuildRun,
  appBuildOver,
  appDerivedData,
} from './swift-app-build-analyzer.js';
import {
  type ArchivedFile,
  bundleDerivedData,
  swiftBundleOver,
} from './swift-bundle-analyzer.js';
import { parseSwiftBuildOutput } from './swift-build-adapter.js';
import { jscpdPinMismatch, swiftDupesOver } from './swift-dupes-analyzer.js';
import {
  type RunnerCommand,
  runnerBeside,
  swiftMutateOver,
} from './swift-mutate-analyzer.js';
import { parseTestEvents, parseXctestFailures } from './swift-test-adapter.js';
import { parseSwiftformatJson } from './swiftformat-adapter.js';
import { parseSwiftlintJson } from './swiftlint-adapter.js';
import {
  type ProbedVersion,
  pinMismatch,
  probeVersion,
} from './tool-versions.js';
import { type Toolchain, resolveToolchain } from './toolchain.js';

/**
What the runners read from disk and the environment; injected in tests.
*/
export interface SwiftSeams {
  env: () => NodeJS.ProcessEnv;
  /**
  Does this absolute path exist?
  */
  exists: (file: string) => boolean;
  realpath: (directory: string) => string;
  /**
  The paths under `cwd` that match any of `patterns`, relative to it.
  */
  glob: (patterns: readonly string[], cwd: string) => string[];
  /**
  The text of a file, or `undefined` when it cannot be read.
  */
  readFile: (file: string) => string | undefined;
  /**
  Remove a file, which may not be there.
  */
  removeFile: (file: string) => void;
}

export const nodeSwiftSeams: SwiftSeams = {
  env: () => process.env,
  exists: existsSync,
  realpath: realpathSync,
  glob: (patterns, cwd) => globSync([...patterns], { cwd }),
  readFile: textIfPresent,
  removeFile: (file) => {
    rmSync(file, { force: true });
  },
};

/**
What the analyzers that write into the repository reach the machine through.
*/
export interface MutationSeams {
  /**
  Write a file, making its directory first.
  */
  writeFile: (file: string, text: string) => void;
  /**
  What the mutation runner is started with, when there is a built CLI
  beside the module at `moduleUrl`.
  */
  runner: (moduleUrl: string) => RunnerCommand | undefined;
  /**
  An id no other run has.
  */
  newId: () => string;
}

export const nodeMutationSeams: MutationSeams = {
  writeFile: (file, text) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  },
  runner: runnerBeside,
  newId: randomUUID,
};

/**
Where an analyzer that writes its report to a file is given to write it.
*/
export interface ScratchSeams {
  /**
  Run `use` with a new empty directory, which is gone when it returns.
  */
  withScratch: <Result>(
    use: (directory: string) => Promise<Result>,
  ) => Promise<Result>;
}

export const nodeScratchSeams: ScratchSeams = {
  withScratch: async (use) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-scratch-'));
    try {
      return await use(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
};

/**
What a Swift runner reads of the orchestrator's options.
*/
interface SwiftRunOptions {
  exec: Exec;
  repoRoot: string;
  profile?: Rung;
  /**
  The branch the change is measured from; absent, no diff is read.
  */
  baseBranch?: string;
  changedScope?: 'branch' | 'staged';
  /**
  The machine-wide lock a mutation run is held under; absent, it runs bare.
  */
  mutationLock?: MutationLock | undefined;
  /**
  Where the lock's own lines go. Defaults to stderr.
  */
  progress?: (line: string) => void;
  /**
  The analyzers this pass runs for the stack; absent, none is known to.
  */
  selected?: ReadonlySet<string>;
}

/**
A package `swift-build` left for the app's build to compile (#485).
*/
interface LeftToApp {
  directory: string;
  manifest: PackageManifest;
  /**
  The stack's other packages of the run.
  */
  others: readonly string[];
  /**
  Build it by itself after all.
  */
  buildAlone: () => Promise<Violation[]>;
  /**
  Say that it was not built by itself.
  */
  sayCovered: () => void;
}

export interface SwiftAnalyzer extends PackAnalyzer {
  run: (
    options: SwiftRunOptions,
    resolveBin: (tool: string) => string,
    files: string[],
    stack: StackConfig,
  ) => Promise<Violation[]>;
}

/**
What one run has worked out so far. Keyed on the run's `exec`, which the
orchestrator creates once per run, so nothing here outlives a run or
needs to be threaded through it.
*/
interface RunMemo {
  toolchains: Map<StackConfig, Promise<Toolchain>>;
  versions: Map<string, Promise<ProbedVersion>>;
  /**
  What `dump-package` answered for each package directory, absolute.
  */
  manifests: Map<string, Promise<ExecResult>>;
  /**
  The stacks whose missing Xcode has already been reported.
  */
  reported: Set<StackConfig>;
  /**
  What each stack's `swift-build` left to the app's build.
  */
  leftToApp: Map<StackConfig, LeftToApp[]>;
  /**
  The log of each stack's app build that succeeded.
  */
  appLogs: Map<StackConfig, string>;
}

/**
What a tool is run with, once its stack has an Xcode and it is at its pin.
*/
interface ToolRun {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  /**
  The stack root, absolute: every tool's working directory.
  */
  cwd: string;
  repoRoot: string;
  stack: StackConfig;
  bin: string;
  /**
  The toolchain's `swift`, which reads a manifest for any analyzer.
  */
  swiftBin: string;
  profile: Rung | undefined;
  /**
  The changed Swift files, relative to the stack root.
  */
  swiftFiles: string[];
  /**
  Every changed file of the stack, repo-relative.
  */
  files: string[];
  /**
  The run's options, for the analyzer that needs more of them than a tool.
  */
  options: SwiftRunOptions;
}

function unpinnedViolation(tool: string, stack: StackConfig): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: CONFIG_FILE_NAME,
    message:
      `${tool} is enabled for the Swift stack at "${stack.root}" but has ` +
      `no pin, so its checks did NOT run. Add its exact version to the ` +
      `stack’s "tools" in ${CONFIG_FILE_NAME} (for example "${tool}": ` +
      `"1.2.3"; \`${tool} --version\` prints the installed one): an ` +
      `unpinned tool is a gate whose rules change with whatever is ` +
      `installed.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
Where a package's Swift Testing event stream is written, under its `.build`.
*/
const EVENT_STREAM_FILE = 'guardrails-test-events.jsonl';

/**
The target types whose Swift source the coverage floor expects tests to run.
*/
const FLOOR_TARGET_TYPES: ReadonlySet<string> = new Set([
  'regular',
  'executable',
  'macro',
]);

/**
Say that an analyzer leaves a package untested, and why. The package is
named by its directory, or by its name when it is the repository's root.
*/
function sayNotTested(
  tool: ToolRun,
  analyzer: string,
  left: { directory: string; name: string; why: string },
): void {
  const shown = left.directory === '.' ? left.name : left.directory;
  (tool.options.progress ?? writeStderrLine)(
    `guardrails: ${analyzer}: ${shown} ${left.why}.`,
  );
}

/**
Does the package declare a target? One that declares none only pins its
dependencies (#433): there is nothing in it to build, so `swift build`
can fail on it and Periphery finds no index. Leaving it out is never
silent; the run's progress says so.
*/
function hasTargets(
  tool: ToolRun,
  analyzer: string,
  directory: string,
  manifest: PackageManifest,
): boolean {
  if (manifest.targets.length > 0) {
    return true;
  }
  sayNotTested(tool, analyzer, {
    directory,
    name: manifest.name,
    why: 'has no targets, so there is nothing to check (#433)',
  });
  return false;
}

/**
A package whose tests passed and whose coverage could not be read. The
floor was not applied, which must not read as the floor being met.
*/
function coverageUnread(directory: string, why: string): Violation {
  return packageCheckFailed(
    directory,
    `the tests of ${directory} passed, but their coverage could not be ` +
      `read (${why}), so the coverage floor was NOT checked. Run \`swift ` +
      `test --enable-code-coverage\` in the package to see why none was ` +
      `written. A floor that was not checked is a failed gate, not a clean ` +
      `one.`,
  );
}

function writeStderrLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

type PackageAnalyzerScope = PackAnalyzer['scope'];

/**
The provider that is the toolchain itself, and so has no pin of its own.
*/
const TOOLCHAIN = 'swift';

interface Spec {
  tool: string;
  provider: string;
  minRung: Rung;
  /**
  Absent means `changed-files`.
  */
  scope?: PackageAnalyzerScope;
  /**
  Does it only read the changed Swift files? If so, none means no run.
  */
  needsSwiftFiles: boolean;
  run: (tool: ToolRun) => Promise<Violation[]>;
}

/**
The shape the three file-scoped tools share: one spawn over the changed
Swift files, and a non-zero exit with nothing parsed is a crash.
*/
async function runOverFiles(
  tool: ToolRun,
  name: string,
  args: string[],
  parse: (stdout: string) => Violation[],
): Promise<Violation[]> {
  const result = await tool.exec(tool.bin, args, {
    cwd: tool.cwd,
    env: tool.env,
  });
  return withExitCodeCheck(name, result, parse(result.stdout));
}

/**
What every host build of a package is given: `swift-build`'s, `swift-test`'s
and Periphery's. They share the package's `.build`, and SwiftPM compiles
everything again when a flag differs from the build before (#485). Only
`swift-test` needs the coverage, and only `swift-build` the style its parser
reads.
*/
const HOST_BUILD_FLAGS = [
  '--enable-code-coverage',
  '-Xswiftc',
  '-diagnostic-style=llvm',
] as const;

const PERIPHERY_SCAN = [
  'scan',
  '--format',
  'json',
  '--retain-public',
  '--quiet',
  '--disable-update-check',
] as const;

/**
A local dependency's directory as the edges name packages: repo-relative
when it is under the repository or its real path, and the absolute path
SwiftPM resolved when it is outside, which names no configured package.
*/
function repoDirectoryOf(absolute: string, roots: readonly string[]): string {
  if (roots.includes(absolute)) {
    return '.';
  }
  const root = roots.find((form) => absolute.startsWith(`${form}/`));
  return root === undefined ? absolute : absolute.slice(root.length + 1);
}

/**
`each`, over one package after another, never two at once: SwiftPM is
CPU-heavy, and the gate shares its machine with whatever else is running.
*/
async function inTurn<Item>(
  items: readonly Item[],
  each: (item: Item) => Promise<Violation[]>,
): Promise<Violation[]> {
  const violations: Violation[] = [];
  for (const item of items) {
    violations.push(...(await each(item)));
  }
  return violations;
}

/**
Run an Xcode build whose packages are those of `directories`, sharing
what it unpacks with the machine's other build folders.
*/
function sharingPackages(
  tool: ToolRun,
  derivedData: string,
  directories: readonly string[],
  build: () => Promise<Violation[]>,
): Promise<Violation[]> {
  return withSharedPackages(
    {
      exec: tool.exec,
      store: sharedPackagesPath(tool.env),
      derivedData,
      pins: directories.map((directory) =>
        path.join(tool.repoRoot, directory, 'Package.resolved'),
      ),
      progress: tool.options.progress ?? writeStderrLine,
      now: Date.now,
    },
    build,
  );
}

/**
The Swift analyzer table. Built by a function so a test can hand it
seams, and so each table has its own per-run memory.
*/
export function swiftAnalyzers({
  seams = nodeSwiftSeams,
  mutation = nodeMutationSeams,
  scratch = nodeScratchSeams,
  archivedFiles = filesUnder,
}: {
  seams?: SwiftSeams;
  mutation?: MutationSeams;
  scratch?: ScratchSeams;
  archivedFiles?: (directory: string) => ArchivedFile[];
} = {}): SwiftAnalyzer[] {
  const memos = new WeakMap<Exec, RunMemo>();

  function memoOf(exec: Exec): RunMemo {
    let memo = memos.get(exec);
    if (memo === undefined) {
      memo = {
        toolchains: new Map(),
        versions: new Map(),
        manifests: new Map(),
        reported: new Set(),
        leftToApp: new Map(),
        appLogs: new Map(),
      };
      memos.set(exec, memo);
    }
    return memo;
  }

  function toolchainOf(memo: RunMemo, exec: Exec, stack: StackConfig) {
    let toolchain = memo.toolchains.get(stack);
    if (toolchain === undefined) {
      toolchain = resolveToolchain(stack, {
        exec,
        exists: seams.exists,
        env: seams.env(),
      });
      memo.toolchains.set(stack, toolchain);
    }
    return toolchain;
  }

  /**
  Is `provider` at its pin? Answers with the violations that say it is
  not (none when the tool could not be started: the orchestrator reports
  that), or `undefined` when it may run.
  */
  async function pinViolations(
    memo: RunMemo,
    probe: { exec: Exec; bin: string; env: NodeJS.ProcessEnv },
    provider: string,
    stack: StackConfig,
  ): Promise<Violation[] | undefined> {
    if (provider === TOOLCHAIN) {
      return undefined;
    }
    const pin = stack.tools?.[provider];
    if (pin === undefined) {
      return [unpinnedViolation(provider, stack)];
    }
    const { isStarted, version } = await versionOf(memo, probe, provider);
    if (!isStarted) {
      return [];
    }
    const mismatch = pinMismatch(provider, pin, version);
    return mismatch === undefined ? undefined : [mismatch];
  }

  function analyzer(spec: Spec): SwiftAnalyzer {
    return {
      tool: spec.tool,
      provider: spec.provider,
      minRung: spec.minRung,
      scope: spec.scope ?? 'changed-files',
      run: async (options, resolveBin, files, stack) => {
        const swiftFiles = files
          .filter((file) => isSwiftFile(file))
          .map((file) => path.posix.relative(stack.root, file));
        if (spec.needsSwiftFiles && swiftFiles.length === 0) {
          return [];
        }
        const memo = memoOf(options.exec);
        const toolchain = await toolchainOf(memo, options.exec, stack);
        if ('missing' in toolchain) {
          const isFirst = !memo.reported.has(stack);
          memo.reported.add(stack);
          return isFirst ? [toolchain.missing] : [];
        }
        const bin = resolveBin(spec.provider);
        const refused = await pinViolations(
          memo,
          { exec: options.exec, bin, env: toolchain.env },
          spec.provider,
          stack,
        );
        if (refused !== undefined) {
          return refused;
        }
        return spec.run({
          exec: options.exec,
          env: toolchain.env,
          cwd: path.join(options.repoRoot, stack.root),
          repoRoot: options.repoRoot,
          stack,
          bin,
          swiftBin: resolveBin(TOOLCHAIN),
          profile: options.profile,
          swiftFiles,
          files,
          options,
        });
      },
    };
  }

  /**
  `provider`'s version, asked for once per run however many analyzers
  and stacks are held to it.
  */
  function versionOf(
    memo: RunMemo,
    probe: { exec: Exec; bin: string; env: NodeJS.ProcessEnv },
    provider: string,
  ): Promise<ProbedVersion> {
    let probed = memo.versions.get(probe.bin);
    if (probed === undefined) {
      probed = probeVersion(probe.exec, provider, probe.bin, probe.env);
      memo.versions.set(probe.bin, probed);
    }
    return probed;
  }

  /**
  `swift-dupes`. Not built by `analyzer`, which puts a tool behind the
  stack's Xcode and its `tools` pin: jscpd reads text, runs without a
  developer directory, and is held to guardrails-core's own pin.
  */
  function dupesAnalyzer(): SwiftAnalyzer {
    return {
      tool: 'swift-dupes',
      provider: 'jscpd',
      minRung: 'commit',
      scope: 'changed-files',
      run: async (options, resolveBin, files, stack) => {
        const changed = files.filter((file) => isSwiftFile(file));
        if (changed.length === 0) {
          return [];
        }
        const { exec, repoRoot } = options;
        const tool = { exec, bin: resolveBin('jscpd'), env: seams.env() };
        const { isStarted, version } = await versionOf(
          memoOf(exec),
          tool,
          'jscpd',
        );
        if (!isStarted) {
          return [];
        }
        const mismatch = jscpdPinMismatch(version);
        if (mismatch !== undefined) {
          return [mismatch];
        }
        return scratch.withScratch((directory) =>
          swiftDupesOver({
            ...tool,
            repoRoot,
            stack,
            changed,
            roots: rootsOf(repoRoot),
            exists: seams.exists,
            readFile: seams.readFile,
            scratch: directory,
          }),
        );
      },
    };
  }

  function rootsOf(repoRoot: string): string[] {
    return rootForms(repoRoot, seams.realpath(repoRoot));
  }

  function manifestProbe(repoRoot: string): (directory: string) => boolean {
    return (directory) =>
      seams.exists(path.join(repoRoot, directory, 'Package.swift'));
  }

  /**
  One spawn of the tool per package, and what `read` makes of each
  answer. `args` and `cwd` are handed the package's absolute directory,
  and `read` the one the repository knows it by.
  */
  function overPackages(
    tool: ToolRun,
    directories: readonly string[],
    spawn: {
      args: (absolute: string) => string[];
      cwd: (absolute: string) => string;
      read: (
        result: ExecResult,
        roots: readonly string[],
        directory: string,
      ) => Violation[];
    },
  ): Promise<Violation[]> {
    const roots = rootsOf(tool.repoRoot);
    return inTurn(directories, async (directory) => {
      const absolute = path.join(tool.repoRoot, directory);
      const result = await tool.exec(tool.bin, spawn.args(absolute), {
        cwd: spawn.cwd(absolute),
        env: tool.env,
      });
      return spawn.read(result, roots, directory);
    });
  }

  /**
  The packages a build covers: those the change touched, and at ci every
  package the stack's `packages` globs name, whatever changed.
  */
  function packagesToBuild(tool: ToolRun): string[] {
    const hasManifest = manifestProbe(tool.repoRoot);
    const touched = touchedPackages(tool.files, tool.stack.root, hasManifest);
    return tool.profile === 'ci'
      ? [...new Set([...touched, ...configuredPackages(tool)])]
      : touched;
  }

  /**
  The stack's configured packages: its `packages` globs, each directory
  that holds a manifest.
  */
  function configuredPackages(tool: ToolRun): string[] {
    const patterns = tool.stack.packages ?? [];
    return patterns.length === 0
      ? []
      : seams
          .glob(patterns, tool.repoRoot)
          .filter((directory) => manifestProbe(tool.repoRoot)(directory));
  }

  /**
  The packages a build or a test run covers (GR-22): `packagesToBuild`,
  and below ci each configured package that depends, by local path and
  through any number of others, on a package whose sources or manifest
  changed. Its edges are read from every configured manifest, one dump
  at a time; a manifest that could not be read is reported, unless its
  package is built anyway and the build says why.
  */
  async function packagesWithDependents(
    tool: ToolRun,
    analyzer: string,
  ): Promise<{ packages: string[]; failures: Violation[] }> {
    const packages = packagesToBuild(tool);
    const changed = sourcePackages(
      tool.files,
      tool.stack.root,
      manifestProbe(tool.repoRoot),
    );
    if (tool.profile === 'ci' || changed.length === 0) {
      return { packages, failures: [] };
    }
    const roots = rootsOf(tool.repoRoot);
    const edges = new Map<string, string[]>();
    const failures: Violation[] = [];
    for (const directory of configuredPackages(tool)) {
      const manifest = await manifestOf(tool, analyzer, directory);
      if (Array.isArray(manifest)) {
        if (!packages.includes(directory)) {
          failures.push(...manifest);
        }
        continue;
      }
      edges.set(
        directory,
        manifest.local.map((dependency) =>
          repoDirectoryOf(dependency.path, roots),
        ),
      );
    }
    const dependents = dependentsOf(changed, edges).filter(
      (directory) => !packages.includes(directory),
    );
    return { packages: [...packages, ...dependents], failures };
  }

  /**
  The packages a manifest analyzer covers: as a build's, and every
  configured package too when the stack's import rules are in the change
  (a rule can now forbid what an untouched package already does).
  */
  function coveredPackages(tool: ToolRun): string[] {
    return packagesToBuild(
      tool.files.includes(importRulesOf(tool.stack))
        ? { ...tool, profile: 'ci' }
        : tool,
    );
  }

  /**
  One package's manifest, dumped once per run however many analyzers ask.
  A dump that did not yield a manifest is `analyzer`'s failure to report.
  */
  async function manifestOf(
    tool: ToolRun,
    analyzer: string,
    directory: string,
  ): Promise<ManifestRead> {
    const { manifests } = memoOf(tool.exec);
    const absolute = path.join(tool.repoRoot, directory);
    let dumped = manifests.get(absolute);
    if (dumped === undefined) {
      dumped = tool.exec(
        tool.swiftBin,
        ['package', 'dump-package', '--package-path', absolute],
        { cwd: tool.cwd, env: tool.env },
      );
      manifests.set(absolute, dumped);
    }
    const result = await dumped;
    return (
      parseDumpPackage(result.stdout) ?? [
        analyzerFailedViolation(analyzer, result),
      ]
    );
  }

  /**
  Is the package one the host analyzers test? One whose manifest supports
  only iOS is not (#415): SwiftPM cannot build it on the host. Leaving it
  out is never silent; the run's progress says so. A manifest that cannot
  be read keeps the package in, where the tool's own failure says why.
  */
  async function isHostTested(
    tool: ToolRun,
    analyzer: string,
    directory: string,
  ): Promise<boolean> {
    const manifest = await manifestOf(tool, analyzer, directory);
    if (Array.isArray(manifest) || !isIosOnly(manifest)) {
      return true;
    }
    sayNotTested(tool, analyzer, {
      directory,
      name: manifest.name,
      why: 'supports only iOS, and is not tested (#415)',
    });
    return false;
  }

  /**
  `directories`, without the packages the host analyzers do not test.
  */
  async function hostPackages(
    tool: ToolRun,
    analyzer: string,
    directories: readonly string[],
  ): Promise<string[]> {
    const tested: string[] = [];
    for (const directory of directories) {
      if (await isHostTested(tool, analyzer, directory)) {
        tested.push(directory);
      }
    }
    return tested;
  }

  /**
  The packages Periphery scans: the host packages that hold a target. A
  manifest that cannot be read keeps the package in, as `isHostTested` does.
  */
  async function packagesToScan(tool: ToolRun): Promise<string[]> {
    const hosted = await hostPackages(tool, 'periphery', coveredPackages(tool));
    const scanned: string[] = [];
    for (const directory of hosted) {
      const manifest = await manifestOf(tool, 'periphery', directory);
      if (
        Array.isArray(manifest) ||
        hasTargets(tool, 'periphery', directory, manifest)
      ) {
        scanned.push(directory);
      }
    }
    return scanned;
  }

  /**
  Which package's scan a finding is taken from (#438). A scan reports the
  files of every local package the scanned one depends on too, and does not
  read their `.periphery.yml`, so a finding is its own package's scan's to
  report: below ci that is left to the change that touches the package. At
  ci a file that no scan of the run owns (its package is on no `packages`
  glob, say) is taken from the first scan to find it, or nothing would ever
  report it.
  */
  function findingOwner(
    tool: ToolRun,
    scanned: readonly string[],
  ): (finding: Violation, directory: string) => boolean {
    const hasManifest = manifestProbe(tool.repoRoot);
    const taken = new Set<string>();
    // A file in no package has no owner, which no scanned package matches.
    const owners: readonly (string | undefined)[] = scanned;
    return (finding, directory) => {
      const owner = packageOf(finding.file, tool.stack.root, hasManifest);
      if (owners.includes(owner)) {
        return owner === directory;
      }
      const key = JSON.stringify(finding);
      const isTaken = taken.has(key);
      taken.add(key);
      return tool.profile === 'ci' && !isTaken;
    };
  }

  /**
  Periphery over each covered package, from the package's own directory.
  It builds the package itself (an incremental build when `swift-test`
  has just run), so what it indexes is what is on disk now; reading an
  index a past build left would be faster and could be stale.
  */
  async function runPeriphery(tool: ToolRun): Promise<Violation[]> {
    const scanned = await packagesToScan(tool);
    const isTakenFrom = findingOwner(tool, scanned);
    return overPackages(tool, scanned, {
      // What follows `--` goes to the `swift build` it runs.
      args: () => [...PERIPHERY_SCAN, '--', ...HOST_BUILD_FLAGS],
      cwd: (absolute) => absolute,
      read: (result, roots, directory) => {
        const report = parsePeripheryJson(result.stdout, roots);
        const found = report.violations.filter((finding) =>
          isTakenFrom(finding, directory),
        );
        // Periphery exits 0 with or without findings, so a scan that
        // printed no report did not run, whatever it exited with. One that
        // could not be started is the orchestrator's to report.
        const hasFailed = result.signal !== undefined || !report.isReport;
        return hasFailed && result.spawnFailed !== true
          ? [...found, analyzerFailedViolation('periphery', result)]
          : found;
      },
    });
  }

  function packageRun(tool: ToolRun, analyzer: string): PackageRun {
    return {
      repoRoot: tool.repoRoot,
      stack: tool.stack,
      packages: coveredPackages(tool),
      roots: rootsOf(tool.repoRoot),
      manifestOf: (directory) => manifestOf(tool, analyzer, directory),
      readFile: seams.readFile,
    };
  }

  /**
  Build one package on the host with SwiftPM, tests included.
  */
  function hostBuild(tool: ToolRun, directory: string): Promise<Violation[]> {
    return overPackages(tool, [directory], {
      args: (absolute) => [
        'build',
        '--build-tests',
        ...HOST_BUILD_FLAGS,
        '--package-path',
        absolute,
      ],
      cwd: () => tool.cwd,
      read: (result, roots) =>
        withExitCodeCheck(
          'swift-build',
          result,
          parseSwiftBuildOutput(result.stdout, result.stderr, roots),
        ),
    });
  }

  /**
  Build one package: with xcodebuild for iOS when it supports only iOS
  (#415), else on the host; one with no targets is not built (#433). A
  manifest that cannot be read leaves the package to SwiftPM, whose own
  failure then says why.
  */
  async function buildPackage(
    tool: ToolRun,
    directory: string,
    packages: readonly string[],
  ): Promise<Violation[]> {
    const manifest = await manifestOf(tool, 'swift-build', directory);
    if (Array.isArray(manifest)) {
      return hostBuild(tool, directory);
    }
    if (!hasTargets(tool, 'swift-build', directory, manifest)) {
      return [];
    }
    if (!isIosOnly(manifest)) {
      return hostBuild(tool, directory);
    }
    if (isLeftToApp(tool, manifest)) {
      leaveToApp(tool, { directory, manifest, packages });
      return [];
    }
    return iosBuild(tool, directory, manifest);
  }

  /**
  May the app's build stand in for building this iOS-only package by itself
  (#485)? At ci alone, where every package is built whatever changed; when
  the app's build runs in the same pass; and for a package with no tests,
  which the app's build would not compile.
  */
  function isLeftToApp(
    { profile, options }: ToolRun,
    { targets }: PackageManifest,
  ): boolean {
    return (
      profile === 'ci' &&
      options.selected?.has(APP_BUILD) === true &&
      targets.every(({ type }) => type !== 'test')
    );
  }

  function leaveToApp(
    tool: ToolRun,
    left: {
      directory: string;
      manifest: PackageManifest;
      packages: readonly string[];
    },
  ): void {
    const { directory, manifest, packages } = left;
    const { leftToApp } = memoOf(tool.exec);
    leftToApp.set(tool.stack, [
      ...(leftToApp.get(tool.stack) ?? []),
      {
        directory,
        manifest,
        others: packages.filter((other) => other !== directory),
        buildAlone: () => iosBuild(tool, directory, manifest),
        sayCovered: () => {
          sayNotTested(tool, 'swift-build', {
            directory,
            name: manifest.name,
            why: 'was compiled by the app’s build, so it was not built alone (#485)',
          });
        },
      },
    ]);
  }

  /**
  `swift-app-build`, then what `swift-build` left to it: each package the
  app's build did not compile is built by itself. However the app's build
  ended, no package it was left goes unbuilt.
  */
  function settlingPackages(appBuild: SwiftAnalyzer): SwiftAnalyzer {
    return {
      ...appBuild,
      run: async (options, resolveBin, files, stack) => {
        const found = await appBuild.run(options, resolveBin, files, stack);
        const { leftToApp, appLogs } = memoOf(options.exec);
        const compiled = compiledModules(appLogs.get(stack) ?? '');
        const alone = await inTurn(leftToApp.get(stack) ?? [], (left) => {
          if (
            isCompiled(compiled, left.directory, left.manifest, left.others)
          ) {
            left.sayCovered();
            return Promise.resolve([]);
          }
          return left.buildAlone();
        });
        return [...found, ...alone];
      },
    };
  }

  /**
  Build one iOS-only package by itself, with xcodebuild.
  */
  function iosBuild(
    tool: ToolRun,
    directory: string,
    manifest: PackageManifest,
  ): Promise<Violation[]> {
    return scratch.withScratch((into) =>
      sharingPackages(
        tool,
        iosPackageDerivedData(path.join(tool.repoRoot, directory)),
        [directory],
        () =>
          iosPackageBuildOver({
            exec: tool.exec,
            env: tool.env,
            repoRoot: tool.repoRoot,
            directory,
            manifest,
            roots: rootsOf(tool.repoRoot),
            scratch: into,
            writeFile: mutation.writeFile,
          }),
      ),
    );
  }

  async function runSwiftBuild(tool: ToolRun): Promise<Violation[]> {
    const { packages, failures } = await packagesWithDependents(
      tool,
      'swift-build',
    );
    const built = await inTurn(packages, (directory) =>
      buildPackage(tool, directory, packages),
    );
    return [...failures, ...built];
  }

  /**
  What `report` is short of the floor for the package's own files. A file
  of a package it depends on is in the report too, and is that package's
  own tests' to run (#427), so each file is held under the package that
  owns it.
  */
  function floorOver(
    tool: ToolRun,
    directory: string,
    read: { manifest: PackageManifest; report: CoverageReport },
  ): Violation[] {
    // Where each target's sources are is the manifest's to say: a target
    // with a `path:` of its own is not under `Sources/`.
    const targets = read.manifest.targets
      .filter((target) => FLOOR_TARGET_TYPES.has(target.type))
      .map((target) => ({ name: target.name, directory: sourcesOf(target) }));
    const hasManifest = manifestProbe(tool.repoRoot);
    return coverageFloor(read.report, {
      roots: rootsOf(tool.repoRoot),
      packageDirectory: directory,
      isInScope: (file) =>
        isInMutationScope(tool.stack, file) &&
        packageOf(file, tool.stack.root, hasManifest) === directory,
      targets,
      sourceFiles: seams.glob(
        targets.map((target) =>
          path.posix.join(directory, target.directory, '**', '*.swift'),
        ),
        tool.repoRoot,
      ),
    });
  }

  /**
  The coverage floor over one package whose tests passed: what is short
  of it, or the one violation that says the coverage could not be read.
  */
  async function floorOf(
    tool: ToolRun,
    directory: string,
  ): Promise<Violation[]> {
    const shown = await tool.exec(
      tool.bin,
      [
        'test',
        '--show-codecov-path',
        '--package-path',
        path.join(tool.repoRoot, directory),
      ],
      { cwd: tool.cwd, env: tool.env },
    );
    const exportPath =
      shown.signal === undefined && shown.code === 0
        ? (shown.stdout.trim().split('\n').at(-1) ?? '')
        : '';
    if (exportPath === '') {
      return [
        coverageUnread(
          directory,
          '`swift test --show-codecov-path` did not name an export',
        ),
      ];
    }
    const report = parseCoverageExport(seams.readFile(exportPath) ?? '');
    if (report === undefined) {
      return [coverageUnread(directory, `no llvm-cov export at ${exportPath}`)];
    }
    const manifest = await manifestOf(tool, 'swift-test', directory);
    return Array.isArray(manifest)
      ? manifest
      : floorOver(tool, directory, { manifest, report });
  }

  /**
  A package with no test target (#428): `swift test` fails on it, having
  found no tests, so it is not run, and the run's progress says so. A
  target of it with a file in the mutation scope is still an untested one.
  */
  function withoutTests(
    tool: ToolRun,
    directory: string,
    manifest: PackageManifest,
  ): Violation[] {
    sayNotTested(tool, 'swift-test', {
      directory,
      name: manifest.name,
      why: 'has no test target, so no tests were run (#428)',
    });
    return floorOver(tool, directory, {
      manifest,
      report: { files: [], unrun: [] },
    });
  }

  /**
  Test one package: its failures; or, when it passes and the stack has a
  mutation scope, what its coverage is short of. A manifest that cannot be
  read leaves the package to `swift test`, whose own failure says why.
  */
  async function testPackage(
    tool: ToolRun,
    directory: string,
  ): Promise<Violation[]> {
    const manifest = await manifestOf(tool, 'swift-test', directory);
    if (
      !Array.isArray(manifest) &&
      manifest.targets.every(({ type }) => type !== 'test')
    ) {
      return withoutTests(tool, directory, manifest);
    }
    const absolute = path.join(tool.repoRoot, directory);
    const events = path.join(absolute, '.build', EVENT_STREAM_FILE);
    // A stream left by an earlier run must not be read as this one's.
    seams.removeFile(events);
    const hasScope = (tool.stack.mutate ?? []).length > 0;
    const result = await tool.exec(
      tool.bin,
      [
        'test',
        ...HOST_BUILD_FLAGS,
        // A coverage counter is not atomic, so two tests running the same
        // line at once can lose a count, and a line run once then reads as
        // not run (#446). Where nothing reads the counts, they run together.
        ...(hasScope ? ['--no-parallel'] : []),
        '--package-path',
        absolute,
        '--event-stream-output-path',
        events,
      ],
      { cwd: tool.cwd, env: tool.env },
    );
    const roots = rootsOf(tool.repoRoot);
    const failures = [
      ...parseXctestFailures(result.stdout, roots),
      ...parseTestEvents(
        seams.readFile(events) ?? '',
        roots,
        path.posix.join(directory, 'Package.swift'),
      ),
    ];
    seams.removeFile(events);
    const checked = withExitCodeCheck('swift-test', result, failures);
    return !hasScope || checked.length > 0 || result.code !== 0
      ? checked
      : floorOf(tool, directory);
  }

  async function runSwiftTest(tool: ToolRun): Promise<Violation[]> {
    const { packages, failures } = await packagesWithDependents(
      tool,
      'swift-test',
    );
    const hosted = await hostPackages(tool, 'swift-test', packages);
    const tested = await inTurn(hosted, (directory) =>
      testPackage(tool, directory),
    );
    return [...failures, ...tested];
  }

  /**
  Mutate the changed lines of the stack's mutation scope: the runner is
  this Node and guardrails-core's own CLI, started from the repository
  root with the machine's lock held around it and nothing else.
  */
  function runSwiftMutate(tool: ToolRun): Promise<Violation[]> {
    const { options, repoRoot } = tool;
    const hasManifest = manifestProbe(repoRoot);
    const rung = tool.profile ?? 'stop';
    const runner = mutation.runner(import.meta.url);
    const { baseBranch } = options;
    return swiftMutateOver({
      repoRoot,
      stack: tool.stack,
      rung,
      runId: mutation.newId(),
      scope: baseBranch === undefined ? 'whole' : 'changed',
      files: tool.files,
      roots: rootsOf(repoRoot),
      developerDir: tool.env.DEVELOPER_DIR,
      packageOf: (file) => packageOf(file, tool.stack.root, hasManifest),
      isTested: (directory) => isHostTested(tool, 'swift-mutate', directory),
      manifestOf: (directory) => manifestOf(tool, 'swift-mutate', directory),
      lineRanges: () =>
        baseBranch === undefined
          ? Promise.resolve(new Map())
          : changedLineRanges(tool.exec, repoRoot, {
              baseBranch,
              changedScope: options.changedScope,
            }),
      launch:
        runner &&
        ((args) =>
          runUnderLock({
            exec: tool.exec,
            rung,
            lock: options.mutationLock,
            command: runner.command,
            args: [...runner.args, ...args],
            cwd: repoRoot,
            progress: options.progress ?? writeStderrLine,
            holdCap: gateHoldCapReader(tool.exec, repoRoot),
          })),
      readFile: seams.readFile,
      writeFile: mutation.writeFile,
      removeFile: seams.removeFile,
    });
  }

  /**
  Run a build of the stack's `app` in a directory that is gone afterwards,
  sharing the packages it unpacks under `derivedData`. The pins are those of
  every package, whatever changed: they are all the app's.
  */
  function buildingApp(
    tool: ToolRun,
    app: AppTarget,
    derivedData: string,
    build: (run: AppBuildRun) => Promise<Violation[]>,
  ): Promise<Violation[]> {
    return scratch.withScratch((directory) =>
      sharingPackages(
        tool,
        derivedData,
        packagesToBuild({ ...tool, profile: 'ci' }),
        () =>
          build({
            exec: tool.exec,
            env: tool.env,
            bin: tool.bin,
            repoRoot: tool.repoRoot,
            cwd: tool.cwd,
            app,
            roots: rootsOf(tool.repoRoot),
            scratch: directory,
            writeFile: mutation.writeFile,
          }),
      ),
    );
  }

  /**
  The stack's app, when it names one: generated, built, and the bundle
  the build writes kept in a directory that is gone afterwards.
  */
  function runAppBuild(tool: ToolRun): Promise<Violation[]> {
    const { app } = tool.stack;
    return app === undefined
      ? Promise.resolve([])
      : buildingApp(tool, app, appDerivedData(tool.cwd), (run) =>
          appBuildOver({
            ...run,
            onBuilt: (log) => {
              memoOf(tool.exec).appLogs.set(tool.stack, log);
            },
          }),
        );
  }

  /**
  The stack's app as it ships, when the stack says what that may hold:
  archived into a directory that is gone afterwards, and checked.
  */
  function runSwiftBundle(tool: ToolRun): Promise<Violation[]> {
    const { app, debugTargets } = tool.stack;
    if (app?.bundle === undefined) {
      return Promise.resolve([]);
    }
    const { bundle } = app;
    return buildingApp(tool, app, bundleDerivedData(tool.cwd), (run) =>
      swiftBundleOver({
        ...run,
        bundle,
        debugTargets,
        filesUnder: archivedFiles,
      }),
    );
  }

  return [
    analyzer({
      tool: 'swift-build',
      provider: TOOLCHAIN,
      minRung: 'stop',
      needsSwiftFiles: false,
      run: runSwiftBuild,
    }),
    analyzer({
      tool: 'swiftlint',
      provider: 'swiftlint',
      minRung: 'stop',
      needsSwiftFiles: true,
      run: (tool) =>
        runOverFiles(
          tool,
          'swiftlint',
          [
            'lint',
            '--reporter',
            'json',
            '--quiet',
            '--force-exclude',
            ...tool.swiftFiles,
          ],
          (stdout) => parseSwiftlintJson(stdout, rootsOf(tool.repoRoot)),
        ),
    }),
    analyzer({
      tool: 'swiftformat',
      provider: 'swiftformat',
      minRung: 'stop',
      needsSwiftFiles: true,
      // Paths first: SwiftFormat reads what follows `--quiet` as its value
      // in some versions (the plan's spike).
      run: (tool) =>
        runOverFiles(
          tool,
          'swiftformat',
          [...tool.swiftFiles, '--lint', '--reporter', 'json', '--quiet'],
          (stdout) => parseSwiftformatJson(stdout, rootsOf(tool.repoRoot)),
        ),
    }),
    analyzer({
      tool: 'ast-grep',
      provider: 'ast-grep',
      minRung: 'stop',
      needsSwiftFiles: true,
      run: (tool) =>
        runOverFiles(
          tool,
          'ast-grep',
          ['scan', '--json=stream', ...tool.swiftFiles],
          (stdout) => parseAstGrepStream(stdout, tool.stack.root),
        ),
    }),
    analyzer({
      tool: 'swift-test',
      provider: TOOLCHAIN,
      minRung: 'commit',
      needsSwiftFiles: false,
      run: runSwiftTest,
    }),
    analyzer({
      tool: 'swift-settings',
      provider: TOOLCHAIN,
      minRung: 'commit',
      scope: 'whole-project',
      needsSwiftFiles: false,
      run: (tool) => swiftSettingsOver(packageRun(tool, 'swift-settings')),
    }),
    analyzer({
      tool: 'spm-lock',
      provider: TOOLCHAIN,
      minRung: 'commit',
      scope: 'whole-project',
      needsSwiftFiles: false,
      run: (tool) => spmLockOver(packageRun(tool, 'spm-lock')),
    }),
    analyzer({
      tool: 'swift-imports',
      provider: TOOLCHAIN,
      minRung: 'commit',
      scope: 'whole-project',
      needsSwiftFiles: false,
      run: (tool) =>
        swiftImportsOver({
          ...packageRun(tool, 'swift-imports'),
          rulesFile: importRulesOf(tool.stack),
          configured: configuredPackages(tool),
          glob: seams.glob,
        }),
    }),
    analyzer({
      tool: 'periphery',
      provider: 'periphery',
      minRung: 'commit',
      scope: 'whole-project',
      needsSwiftFiles: false,
      run: runPeriphery,
    }),
    dupesAnalyzer(),
    // Before the mutation run, which waits for the machine's lock.
    settlingPackages(
      analyzer({
        tool: APP_BUILD,
        provider: 'xcodegen',
        minRung: 'push',
        scope: 'whole-project',
        needsSwiftFiles: false,
        run: runAppBuild,
      }),
    ),
    analyzer({
      tool: 'swift-bundle',
      provider: 'xcodegen',
      minRung: 'ci',
      scope: 'whole-project',
      needsSwiftFiles: false,
      run: runSwiftBundle,
    }),
    analyzer({
      tool: 'swift-mutate',
      provider: TOOLCHAIN,
      minRung: 'push',
      needsSwiftFiles: true,
      run: runSwiftMutate,
    }),
  ];
}
