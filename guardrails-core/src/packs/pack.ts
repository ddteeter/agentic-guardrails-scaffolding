/**
The pack seam (GR-02). A **stack** is one language's corner of a
repository (`guardrails.config.json` `stacks`); a **pack** is what
guardrails knows about that language: which files are its source, which
analyzers gate it, how its tools are installed, who owns a file and which
tests cover it.

Everything else stays generic and is not in this file on purpose: the
`Violation` contract, the rungs, analyzer selection, the gate, state,
sanctions, hooks, the fixer ladder and `ship`.

Types only, and a leaf: `verify/index.ts` builds the registry, so nothing
here may import it (the module graph has a no-circular rule, and type
imports count).
*/

import type { Exec } from '../exec.js';
import type { RunnerSettings } from '../swift-mutate/request.js';
import type { Rung } from '../verify/analyzer-policy.js';

/**
A language guardrails has a pack for. A later pack adds one member.
*/
export type StackPackId = 'typescript' | 'swift';

/**
When a stack's whole-project analyzers run below the ci rung. `always` is
how knip and dependency-cruiser have always run; `stack-changes` runs them
only when the stack owns a changed file. At ci both always run.
*/
export type WholeProjectTrigger = 'always' | 'stack-changes';

/**
One approved Swift package: its identity and the exact version approved.
*/
export interface Allowance {
  identity: string;
  version: string;
  /**
  For a package that arrives through another: the identity of the
  allowlisted package that brings it. The entry stands only while that
  parent is itself on the list.
  */
  via?: string;
}

/**
The keys only a Swift stack has. Each is absent when the entry does not
set it (and always absent for another pack), so its reader supplies the
default.
*/
/**
How many rules and names a stack's import rules file holds, declared so
that a deletion from the file fails a check (`swift-pack/import-counts.ts`).
*/
export interface ImportCounts {
  /**
  The entries of the file's `forbidden`.
  */
  rules?: number;
  /**
  Every layer's members, and every rule's names (one for each of its
  keys, and one for each module), added up.
  */
  names?: number;
}

/**
What the app a Swift stack ships may hold (`swift-bundle`). A part that is
absent is the strictest one: no library, no entitlement, no budget.
*/
export interface BundleContract {
  /**
  Every library the app links or embeds, by its file's name with no
  `.dylib` (`SwiftUI`, `libsqlite3`).
  */
  libraries?: readonly string[];
  /**
  The entitlements the app asks for, each with its value as the
  entitlements file has it.
  */
  entitlements?: Readonly<Record<string, unknown>>;
  /**
  The most the app's files may add up to, in millions of bytes.
  */
  maxMegabytes?: number;
  /**
  The declarations of a debug module that Release keeps on purpose, each as
  `Module.Name`: the inert half of an `#if DEBUG … #else`.
  */
  debugStubs?: readonly string[];
}

/**
The app a Swift stack builds: an XcodeGen spec, and the scheme of it to build.
*/
export interface AppTarget {
  /**
  The XcodeGen spec (`project.yml`), repo-relative.
  */
  xcodegen: string;
  scheme: string;
  /**
  What `swift-bundle` holds the archived app to. Absent means the archive
  is not built or checked.
  */
  bundle?: BundleContract;
}

export interface SwiftStackKeys {
  /**
  The Xcode developer directory every Swift tool runs with, as
  `DEVELOPER_DIR`. Absent means the environment's own.
  */
  developerDir?: string;
  /**
  The exact version of each tool the stack is gated with. A tool pinned
  here is one the repository asked for.
  */
  tools?: Readonly<Record<string, string>>;
  /**
  Repo-relative globs of the directories that hold a `Package.swift`.
  */
  packages?: readonly string[];
  /**
  Repo-relative globs of the Swift files held to the mutation bar, and
  until the mutation runner gates the stack, to the coverage floor.
  Absent means no file is.
  */
  mutate?: readonly string[];
  /**
  Repo-relative globs taken back out of `mutate`.
  */
  mutateExclude?: readonly string[];
  /**
  Repo-relative globs of the Swift files the duplication scan
  (`swift-dupes`) leaves out: generated code that is checked in.
  */
  dupesExclude?: readonly string[];
  /**
  How the mutation runner is run for the stack (`swift-mutate`): its
  operators, workers and time limits. Each key left out is the runner's
  own default.
  */
  mutation?: RunnerSettings;
  /**
  The third-party Swift packages the stack may use, each at one exact
  version. Absent means none: guardrails ships no list of its own.
  */
  allowlist?: readonly Allowance[];
  /**
  Repo-relative globs of the package directories that may hold or use plugins.
  */
  allowPluginsIn?: readonly string[];
  /**
  The settings every Swift target must carry, each as `name` or
  `name(value)`. Absent means the default strict set.
  */
  requiredSettings?: readonly string[];
  /**
  The import rules file, repo-relative. Absent means the one at the stack root.
  */
  importRules?: string;
  /**
  What the import rules file is held to hold.
  */
  importCounts?: ImportCounts;
  /**
  The app target `swift-app-build` generates and builds. Absent means the
  stack has none.
  */
  app?: AppTarget;
}

/**
One entry of `stacks`, after parsing: every common key present with its
default applied, and the Swift keys the entry set.
*/
export interface StackConfig extends SwiftStackKeys {
  pack: StackPackId;
  /**
  Repo-relative POSIX directory with no trailing slash; `.` is the root.
  */
  root: string;
  /**
  Repo-relative globs the stack does not own, though they are under `root`.
  */
  exclude: readonly string[];
  wholeProjectTrigger: WholeProjectTrigger;
  /**
  Swift targets whose files may hold `#if DEBUG` (the auditor's
  `compile-escape` row exempts them). Empty for every other pack.
  */
  debugTargets: readonly string[];
}

/**
Where a stack lives. Enough to answer a question about one of its files.
*/
export interface StackContext {
  repoRoot: string;
  stack: StackConfig;
}

/**
One failing test, or a test file that failed before any of its tests ran
(#338).
*/
export interface TestFailure {
  /**
  The test file, repo-relative.
  */
  file: string;
  /**
  The test's titles, outermost first, `›`-joined. Absent for a file failure.
  */
  name?: string;
  /**
  The first line of what the failure said.
  */
  message: string;
}

/**
What a test run said: how many test files it ran, and what failed.
*/
export interface TestVerdict {
  files: number;
  failures: TestFailure[];
}

/**
What came of asking a pack to run tests: a verdict, and the tool that gave
it; a reason they did not
run (nothing to run them with, or nothing to run), which is no failure;
or a run that gave no verdict, which is one (decision 19), with what an
`analyzer-failed` finding would say of it. A message rather than the
finding: `violation.ts` imports this file.
*/
export type TestRun =
  | ({ outcome: 'ran'; tool: string } & TestVerdict)
  | { outcome: 'not-run'; reason: string }
  | { outcome: 'no-verdict'; message: string };

/**
A stack, plus what it takes to run one of its tools.
*/
export interface StackRun extends StackContext {
  exec: Exec;
  resolveBin: (tool: string) => string;
}

/**
What analyzer SELECTION reads of an analyzer. The orchestrator's own
analyzer type adds the runner; a pack is generic in it so this file need
not know what a runner takes.
*/
export interface PackAnalyzer {
  /**
  The name a consumer configures. Unique across every pack.
  */
  tool: string;
  /**
  What provides the binary: an npm package, a brew formula, `npm` itself.
  */
  provider: string;
  /**
  The lowest rung it runs at; a consumer's override replaces it.
  */
  minRung: Rung;
  /**
  `changed-files` runs only when the stack has a changed source or config
  file; `whole-project` runs whenever the rung and the stack's
  `wholeProjectTrigger` allow.
  */
  scope: 'whole-project' | 'changed-files';
}

export interface StackPack<Analyzer extends PackAnalyzer = PackAnalyzer> {
  id: StackPackId;
  /**
  A file this pack's analyzers lint, type-check and mutate.
  */
  isSourceFile(file: string): boolean;
  /**
  Test material: a spec, or a helper under a test directory.
  */
  isTestFile(file: string): boolean;
  /**
  A tool config written in the pack's own files.
  */
  isConfigFile(file: string): boolean;
  /**
  A file that is neither of those and whose change still has to reach
  the pack's analyzers, because something they build or test reads it.
  A pack whose source and config files are all its analyzers read
  leaves this out.
  */
  isBuildInput?(file: string): boolean;
  /**
  The pack's analyzer table, in the order its violations are reported.
  */
  analyzers: readonly Analyzer[];
  /**
  Has the repository asked for `provider`? A declared provider whose
  binary does not start is a broken install, not an opt-out. `manifest` is
  every package name the root `package.json` declares; a pack whose tools
  are not npm packages reads its own stack config instead.
  */
  isProviderDeclared(
    stack: StackConfig,
    provider: string,
    manifest: ReadonlySet<string>,
  ): boolean;
  /**
  The command that installs `provider`, as it is shown in a violation.
  */
  installHint(provider: string): string;
  /**
  The silent mechanical fix for `files`, all of them this pack's source.
  */
  autofix(run: StackRun, files: string[]): Promise<void>;
  /**
  Who owns a file: a workspace member, a Swift package target. Bound to
  the stack once per run because the answer is read from disk; the
  function it returns is pure.
  */
  ownerOf(context: StackContext): (file: string) => string | undefined;
  /**
  Run `testFiles` (repo-relative, the stack's own) for at most `budgetMs`
  and say what they did (#338): what `fixer-check` runs after a fixer's
  edit. A pack with no test runner the guardrails can drive leaves it out.
  */
  runTests?(
    run: StackRun,
    testFiles: readonly string[],
    budgetMs: number,
  ): Promise<TestRun>;
  /**
  The tests that exercise a file. `undefined` means "not worked out" (a
  test file, or no way to ask); an empty list means none were found. Bound
  once per run for the same reason as `ownerOf`, and lazy: nothing is read
  until the first file is asked about.
  */
  coveringTests(
    context: StackContext,
  ): (file: string) => readonly string[] | undefined;
}
