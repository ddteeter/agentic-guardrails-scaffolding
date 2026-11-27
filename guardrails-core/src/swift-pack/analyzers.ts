/**
 * The Swift pack's analyzers (GR-07): `swift-build`, `swiftlint`,
 * `swiftformat` and `ast-grep`.
 *
 * Every one runs from the stack root with no `--config`, so each tool finds
 * the consumer's own configuration the way it does on the command line, and
 * with `DEVELOPER_DIR` set to an Xcode. Before a tool is spawned its
 * stack's developer directory is resolved and its version is held to the
 * stack's pin; both are worked out once per run.
 *
 * The runners take a structural slice of the orchestrator's options rather
 * than importing its types: the orchestrator imports the packs.
 */

import { existsSync, globSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { CONFIG_FILE_NAME } from '../config.js';
import type { Exec } from '../exec.js';
import type { PackAnalyzer, StackConfig } from '../packs/pack.js';
import { isSwiftFile } from '../packs/swift-files.js';
import { withExitCodeCheck } from '../verify/analyzer-failure.js';
import type { Rung } from '../verify/analyzer-policy.js';
import type { Violation } from '../violation.js';
import { parseAstGrepStream } from './ast-grep-adapter.js';
import { rootForms } from './diagnostic-paths.js';
import { touchedPackages } from './packages.js';
import { parseSwiftBuildOutput } from './swift-build-adapter.js';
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
}

export const nodeSwiftSeams: SwiftSeams = {
  env: () => process.env,
  exists: existsSync,
  realpath: realpathSync,
  glob: (patterns, cwd) => globSync([...patterns], { cwd }),
};

/**
What a Swift runner reads of the orchestrator's options.
*/
interface SwiftRunOptions {
  exec: Exec;
  repoRoot: string;
  profile?: Rung;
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
 * What one run has worked out so far. Keyed on the run's `exec`, which the
 * orchestrator creates once per run, so nothing here outlives a run or
 * needs to be threaded through it.
 */
interface RunMemo {
  toolchains: Map<StackConfig, Promise<Toolchain>>;
  versions: Map<string, Promise<ProbedVersion>>;
  /**
  The stacks whose missing Xcode has already been reported.
  */
  reported: Set<StackConfig>;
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
  profile: Rung | undefined;
  /**
  The changed Swift files, relative to the stack root.
  */
  swiftFiles: string[];
  /**
  Every changed file of the stack, repo-relative.
  */
  files: string[];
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
The provider that is the toolchain itself, and so has no pin of its own.
*/
const TOOLCHAIN = 'swift';

interface Spec {
  tool: string;
  provider: string;
  /**
  Does it only read the changed Swift files? If so, none means no run.
  */
  needsSwiftFiles: boolean;
  run: (tool: ToolRun) => Promise<Violation[]>;
}

/**
 * The shape the three file-scoped tools share: one spawn over the changed
 * Swift files, and a non-zero exit with nothing parsed is a crash.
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
 * The Swift analyzer table. Built by a function so a test can hand it
 * seams, and so each table has its own per-run memory.
 */
export function swiftAnalyzers(
  seams: SwiftSeams = nodeSwiftSeams,
): SwiftAnalyzer[] {
  const memos = new WeakMap<Exec, RunMemo>();

  function memoOf(exec: Exec): RunMemo {
    let memo = memos.get(exec);
    if (memo === undefined) {
      memo = {
        toolchains: new Map(),
        versions: new Map(),
        reported: new Set(),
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
   * Is `provider` at its pin? Answers with the violations that say it is
   * not (none when the tool could not be started: the orchestrator reports
   * that), or `undefined` when it may run.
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
    let probed = memo.versions.get(probe.bin);
    if (probed === undefined) {
      probed = probeVersion(probe.exec, provider, probe.bin, probe.env);
      memo.versions.set(probe.bin, probed);
    }
    const { isStarted, version } = await probed;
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
      minRung: 'stop',
      scope: 'changed-files',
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
          profile: options.profile,
          swiftFiles,
          files,
        });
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
   * The packages a build covers: those the change touched, and at ci every
   * package the stack's `packages` globs name, whatever changed.
   */
  function packagesToBuild(tool: ToolRun): string[] {
    const hasManifest = manifestProbe(tool.repoRoot);
    const touched = touchedPackages(tool.files, tool.stack.root, hasManifest);
    if (tool.profile !== 'ci') {
      return touched;
    }
    const configured = seams
      .glob(tool.stack.packages ?? [], tool.repoRoot)
      .filter((directory) => hasManifest(directory));
    return [...new Set([...touched, ...configured])];
  }

  async function runSwiftBuild(tool: ToolRun): Promise<Violation[]> {
    const roots = rootsOf(tool.repoRoot);
    const violations: Violation[] = [];
    // One build at a time: SwiftPM is CPU-heavy, and the gate shares its
    // machine with whatever else is running.
    for (const directory of packagesToBuild(tool)) {
      const result = await tool.exec(
        tool.bin,
        [
          'build',
          '--build-tests',
          '-Xswiftc',
          '-diagnostic-style=llvm',
          '--package-path',
          path.join(tool.repoRoot, directory),
        ],
        { cwd: tool.cwd, env: tool.env },
      );
      violations.push(
        ...withExitCodeCheck(
          'swift-build',
          result,
          parseSwiftBuildOutput(result.stdout, result.stderr, roots),
        ),
      );
    }
    return violations;
  }

  return [
    analyzer({
      tool: 'swift-build',
      provider: TOOLCHAIN,
      needsSwiftFiles: false,
      run: runSwiftBuild,
    }),
    analyzer({
      tool: 'swiftlint',
      provider: 'swiftlint',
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
      needsSwiftFiles: true,
      run: (tool) =>
        runOverFiles(
          tool,
          'ast-grep',
          ['scan', '--json=stream', ...tool.swiftFiles],
          (stdout) => parseAstGrepStream(stdout, tool.stack.root),
        ),
    }),
  ];
}
