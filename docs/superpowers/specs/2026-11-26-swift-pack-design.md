# The Swift pack, first half — design

## Problem

guardrails-core gates a TypeScript repository. The first consumer is about to
grow an iOS app in the same repository (`ios/`), and its Swift code has to be
held to the same deterministic gates as the web app: lint, types, tests, dead
code, architecture, suppression audit, mutation testing. guardrails-core is
TypeScript-specific in a handful of places (which files are source, which
analyzers exist, how a line is lexed for the auditor), so the Swift pack needs
a seam first, and the seam must change no verdict a TypeScript consumer gets
today.

This document covers the half of the pack that runs on Linux and needs no
Swift toolchain. The Swift tool adapters, the mutation runner's sandbox loop
and the app build need macOS and Xcode and are a later lane.

## Scope

In this branch, in this order:

| id    | what                                                                   |
| ----- | ---------------------------------------------------------------------- |
| GR-01 | verdict-parity goldens and `test/parity.test.ts`                       |
| GR-02 | the `StackPack` seam, the TypeScript pack behind it, `stacks` parsing  |
| GR-03 | multi-stack scoping, `--stack`, `wholeProjectTrigger`                  |
| GR-04 | the Swift lexer and the Swift auditor rows                             |
| GR-14 | the `swift-mutate` generator and operators (lexer-based, no toolchain) |

Out of scope: a release, a version bump, a tag; any edit to this repository's
own sanctions; the consumer parity run (it needs the consumer's repository);
anything that needs macOS; a Java pack; and any change to a web verdict.

Questions for the owner, and the owner's rulings, are in "Owner decisions"
at the end of this document. Where this document says "the owner decides",
the branch does the stated default meanwhile.

## What changed since the plan was written

The plan was written against guardrails-core 0.14.2. This branch starts from
0.19.0 (`53b24da`). Three consequences:

- **Release numbers.** The plan's 0.15.0 to 0.19.0 are taken. This document
  names releases by content: _the seam release_ (GR-01 to GR-03), _the Swift
  lexer release_ (GR-04), _the adapters release_ (GR-07 to GR-11), _the runner
  release_ (GR-14 to GR-16). The owner assigns numbers when cutting them.
- **The parity baseline is the branch base, 0.19.0**, not 0.14.2. The claim the
  goldens support is "no later build differs from today's", and today is
  0.19.0.
- **The TypeScript-specific surface is larger than the plan listed.** 0.15 to
  0.19 added the `complexity` and `npm-peers` analyzers, the mutation cache
  (`prepare-cache.ts`, `importing-tests.ts`, `enclosing-spans.ts`,
  `verdict-dependencies.ts`), `ship.preflight` and `guardrails lock`. The
  re-survey is in "The TypeScript-specific surface" below.

Java is already named in this repository (`audit.ts` carries Java signatures
and `.java` is auditable; `plan.md` lists a Java pack as Phase D, not built).
This branch builds no Java pack and leaves every Java row exactly as it is.
`StackPackId` is a union that a later pack extends by one member; whether to
reserve `'java'` now is a question for the owner.

## GR-01 — verdict-parity goldens

### What a golden is

A golden is the normalised output of one guardrails command run against one
fixture repository with the **real analyzers**: its exit code, stdout,
stderr, and every violations manifest it left in the state directory (the
printed lines do not carry a violation's package, related tests or guidance;
the manifest a fixer is pointed at does). Four commands are recorded per fixture, because GR-02 and GR-03 touch
all four paths (config loading, analyzer selection, the auditor, and the
`--stack` flag):

| command              | rung   | change set seen by analyzers |
| -------------------- | ------ | ---------------------------- |
| `gate --mode=commit` | commit | staged                       |
| `gate --mode=push`   | push   | branch diff                  |
| `gate --mode=ci`     | ci     | branch diff                  |
| `verify`             | ci     | branch diff, no auditor      |

Each command runs in a **fresh copy** of the fixture, so no rung reads state
another rung wrote (the push rung remembers a passing tree, and the gates
write manifests).

The commands run through `runCommand` from `cli-core.ts` with real
`spawnExec`, so the golden covers the whole path a consumer's hook takes:
config file, option mapping, git, analyzer spawn, adapter, auditor, sanction
budget, verdict and exit code.

### Fixtures

A fixture is one JSON file under `guardrails-core/test/fixtures/parity/`:

```jsonc
{
  "description": "one sentence",
  "base": { "<path>": "<content>" }, // committed on main
  "change": { "<path>": "<content>" }, // staged on a work branch, not committed
}
```

Files are stored as JSON strings rather than as files on disk, for two reasons
that both come from this repository gating itself:

- the diff auditor reads `.ts` files added in a commit, so a checked-in
  fixture that contains a real `eslint-disable` would block the commit that
  adds it, and the only way past would be a sanction this lane may not add;
- a fixture directory with its own `package.json` and configs would have to be
  excluded by hand from this repository's tsconfig, ESLint, knip and fallow
  (the four-way exclusion the knip drift fixture already needs), and would be
  copied into Stryker's sandbox.

At test time the fixture is written to a temporary directory, `git init`-ed
with `main` as the base branch, and given a `node_modules` symlink to this
repository's, which is how the drift guards already run real tools.

The fixture set:

- `clean` — a change with no violation, with ESLint, tsc, knip,
  dependency-cruiser, dupes and complexity all required (Stryker and
  npm-peers run in their own fixtures only: the first for cost, the second
  because its answer would otherwise depend on this repository's install);
- one per analyzer with exactly one violation: `eslint`, `tsc`, `knip`,
  `dependency-cruiser`, `stryker`, `dupes`, `complexity`, `npm-peers`;
- one per existing audit kind: `eslint-disable`, `ts-suppress`, `cast-any`,
  `suppress-warnings`, `disabled-test`, `skipped-test`, `mutation-suppress`,
  `analyzer-ignore`;
- `sanctioned` — a suppression covered by a `sanctionedSuppressions` entry;
- `outside-source` — a change that touches no source file (a `README.md`);
- `workspace` — a violation inside a workspace member, so the manifest
  carries the owning package.

Every fixture pins its `analyzers` block explicitly, so each golden exercises
what its name says and the suite's cost stays bounded: audit fixtures turn
every analyzer off, analyzer fixtures run only their own. Stryker runs in one
fixture only (two functions: one whose mutants are all killed and one with a
survivor), which keeps the real mutation run to four invocations.

### Normalisation

Only what cannot be stable is rewritten: the fixture's temporary path (also in
its `realpath` form) becomes `<root>`. Nothing else is touched; message
text, rule ids, ordering and counts are compared exactly. No recorded output
holds a duration, so none is masked: a mask nobody exercises is a place for a
real difference to hide.

### The rule

`test/parity.test.ts` re-runs every command and compares with the golden on
every build. **No later change may edit a golden.** A golden changes only in
its own owner-approved pull request that names the behaviour change. Goldens
are re-recorded with `PARITY_RECORD=1`; without it a missing golden fails.
A second test fails when the set of golden files and the set of
fixture-and-command pairs differ, so a fixture cannot be dropped silently.

Two limits, stated rather than hidden:

- **Goldens include tool output.** An ESLint or TypeScript upgrade that
  rewords a message changes a golden without any guardrails behaviour change.
  That is a second legitimate reason to re-record, and it is distinguishable:
  such a commit changes `package-lock.json` and nothing under `src/`. Whether
  that is acceptable or the tool text should be masked is the owner's call.
- **The suite stands down inside this repository's own mutation run**, through
  `describeUnlessMutating`, like the drift guards and for the same reason
  (nested Stryker and ESLint do not start inside Stryker's sandbox). It
  therefore kills no mutant; the unit tests of each package do that.

### Consumer parity

`guardrails-core/docs/releasing.md` gains the consumer procedure: at one
pinned commit of the consumer, run each rung with the previous tarball and the
candidate, normalise both the same way, and require an empty diff. Running it
is not this lane's.

## GR-02 — the pack seam

### The interface

```ts
// guardrails-core/src/packs/pack.ts
export type StackPackId = 'typescript' | 'swift';

export interface StackPack<Analyzer extends PackAnalyzer = PackAnalyzer> {
  id: StackPackId;
  isSourceFile(file: string): boolean;
  isTestFile(file: string): boolean;
  isConfigFile(file: string): boolean;
  analyzers: readonly Analyzer[];
  isProviderDeclared(
    stack: StackConfig,
    provider: string,
    manifest: ReadonlySet<string>,
  ): boolean;
  installHint(provider: string): string;
  autofix(run: StackRun, files: string[]): Promise<void>;
  ownerOf(context: StackContext): (file: string) => string | undefined;
  coveringTests(
    context: StackContext,
  ): (file: string) => readonly string[] | undefined;
}
```

Everything else stays generic: the `Violation` contract, the rungs,
`selectAnalyzers`, the gate, state, sanctions, hooks, the fixer ladder, `ship`.
`Violation` gains one optional field, `stack`. Recurrence keys stay
`package:ruleId`.

### Adaptations to the plan's interface

Each is forced by something in the code as it stands at 0.19.0.

1. **The pack is generic in its analyzer type.** `packs/pack.ts` declares
   only what analyzer _selection_ reads (`PackAnalyzer`: tool, provider,
   rung, scope); the orchestrator's `Analyzer` extends it with the runner.
   That keeps `pack.ts` a leaf that does not import the orchestrator, which
   imports the packs (the module graph has a no-circular rule, and type
   imports count), without moving `VerifyOptions` out of `verify/index.ts`.
2. **The TypeScript pack is built by a function that is handed its analyzer
   table**: `typescriptPack(analyzers)`. The plan has the pack own its
   analyzers. The runners (`runEslint` … `runStryker`) are about 2,000 lines
   of `verify/index.ts`; moving them would mark every line as changed, and the
   push gate mutates changed lines, so a no-behaviour move would cost a
   whole-file mutation run and risk a verdict difference for nothing. The
   table and its runners stay where they are; the orchestrator builds the pack
   from them (`stackPacks()`). A later change can move the runners in its own
   pull request.
3. **`isProviderDeclared` also takes the `package.json` names.** For
   TypeScript the answer is the repository's manifest, which `runVerify`
   already reads once (and tests inject); the Swift pack will read
   `stack.tools` instead and ignore the manifest.
4. **`ownerOf` and `coveringTests` are bound to a stack once per run and
   return a per-file function.** Both read from disk (workspace globs; up to
   800 test files and the TypeScript resolver), and today's code loads each
   once per run, lazily. A per-file method that took the context each time
   would reload on every call or hide a cache. `perStack` in
   `packs/stacks.ts` routes each file to the pack of the stack that owns it
   and binds a stack the first time one of its files is asked about.
   `coveringTests` wraps `covering-tests.ts` (now split into a per-file
   `coveringTestsFinder` under the unchanged `withCoveringTests`), and
   `ownerOf` wraps `workspaces.ts`.
5. **`lexer` and `signatures` are not pack members.** GR-04's own text puts
   both in `audit.ts`, keyed by file extension, and that is right: the
   auditor is deliberately one cross-language scan, and it reads a file that
   belongs to no stack, which a per-pack lookup could not.
6. **`detect` and `seeds` are deferred to the package that needs them**
   (GR-11, Swift `init` detection). An interface member with one
   implementation and no caller cannot be tested, only declared.
7. **The file predicates live in `packs/typescript-files.ts`**, apart from
   the pack object: `covering-tests.ts` asks `isTestFile` and the pack wraps
   `covering-tests.ts`, so one file would be a cycle.
8. **`silentlySkippedAnalyzers` stays TypeScript's question for `init`**
   (its signature and wording are unchanged); `runVerify` answers the same
   question per selected stack through the pack, so `--stack=swift` does not
   list TypeScript's undeclared tools.

### The TypeScript-specific surface (re-surveyed at `53b24da`)

| where                                                                                                                                                                          | what                                | this branch                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `verify/git.ts` `isTypeScriptFile`, `isTestFile`, `isConfigFile`                                                                                                               | file predicates                     | move to `packs/typescript.ts`                                                                         |
| `verify/index.ts` `ANALYZERS`                                                                                                                                                  | the analyzer table                  | handed to the pack; selection goes via packs                                                          |
| `verify/index.ts` `changedTypeScriptFiles`                                                                                                                                     | filters the diff to `.ts`           | returns all files; packs filter (GR-03)                                                               |
| `verify/index.ts` `missingToolViolation`                                                                                                                                       | `npm install --save-dev`            | `pack.installHint`                                                                                    |
| `verify/analyzer-policy.ts` `declaredProviders`                                                                                                                                | reads `package.json`                | behind `pack.isProviderDeclared`                                                                      |
| `autofix.ts`                                                                                                                                                                   | `eslint --fix`                      | `pack.autofix`                                                                                        |
| `workspaces.ts`                                                                                                                                                                | package attribution                 | `pack.ownerOf`                                                                                        |
| `covering-tests.ts`                                                                                                                                                            | related tests for a manifest        | `pack.coveringTests`                                                                                  |
| `audit.ts` `lexLine`, `SIGNATURES`, `AUDITABLE_EXTENSIONS`                                                                                                                     | JS lexer, signature table           | lexer table and `languages` (GR-04)                                                                   |
| `scope.ts` `DENIED_FILE_NAMES`                                                                                                                                                 | fixer denylist                      | gains the Swift tool configs (GR-04)                                                                  |
| `scaffold/detect.ts`, `seeds.ts`, `templates.ts`                                                                                                                               | `init` detection and seeds          | unchanged; pack members deferred to GR-11                                                             |
| `verify/prepare-cache.ts`, `importing-tests.ts`, `enclosing-spans.ts`, `import-graph.ts`, `typescript-loader.ts`, `verdict-dependencies.ts`, `mutate-ranges.ts` (planner half) | Stryker's cache and scope planner   | stay; they are internals of the TypeScript pack's `stryker` analyzer, reached only through its runner |
| `stryker-adapter.ts`, `mutation-lock.ts`, `mutate-ranges.ts` (range half)                                                                                                      | report schema, lock, changed ranges | already generic; reused by the Swift runner later                                                     |

### Config

```jsonc
{
  "stacks": [
    {
      "pack": "typescript",
      "root": ".",
      "exclude": ["ios/**"],
      "wholeProjectTrigger": "always",
    },
    {
      "pack": "swift",
      "root": "ios",
      "debugTargets": ["DialedDebugHooks"],
      "wholeProjectTrigger": "stack-changes",
    },
  ],
}
```

- **No `stacks` key means today's behaviour exactly**: an implicit
  `[{ "pack": "typescript", "root": ".", "exclude": [], "wholeProjectTrigger": "always" }]`.
  The same default applies when the key is not an array or yields no valid
  entry, so a broken block can never turn the TypeScript gates off.
- Parsing follows `config.ts`'s house style: key by key, anything of the wrong
  type keeps its default, and a dropped entry is named in
  `RepoConfig.stacks.warnings` (the shape `ship.warnings` uses), which
  `verify` and the gates print. An entry is dropped when it is not an object,
  when `pack` is not a known id, or when `root` is not a path inside the
  repository (blank, absolute, or climbing out with `..`).
- `root` is normalised to a repository-relative POSIX path with no leading
  `./` or trailing `/`; `"."` is the repository root.
- `wholeProjectTrigger` defaults per pack: `always` for TypeScript,
  `stack-changes` for Swift.
- Of the Swift-only keys, **only `debugTargets` is parsed in this branch**
  (the auditor reads it, GR-04). The others (`packages`, `app`,
  `developerDir`, `tools`, `allowlist`, `allowPluginsIn`, `importRules`,
  `mutate`, `mutateExclude`) are accepted and ignored. Each is parsed where
  its analyzer arrives, beside the code that gives it meaning: validation
  written before its consumer exists is a guess (what makes a tool pin or an
  allowlist entry well-formed is the adapter's to say).

## GR-03 — multi-stack scoping

1. The changed files are computed once per rung, as today (staged at commit,
   branch diff at push and ci), and **partitioned by stack**. A file belongs
   to the stack with the longest `root` that contains it and whose `exclude`
   globs do not match it. A file in no stack is ignored by stack analyzers;
   the auditor still lexes it by extension.
2. Within a stack, the files handed to analyzers are those the pack calls a
   source file or a config file. For TypeScript both predicates are subsets of
   today's `isTypeScriptFile`, so the list is identical to today's.
3. `selectAnalyzers` runs per stack, over that pack's table, in the order the
   stacks are configured. A web-only change runs no second-stack analyzer and
   the reverse.
4. `wholeProjectTrigger` decides when a stack's whole-project analyzers (knip,
   dependency-cruiser, npm-peers; later Periphery and the Swift graph checks)
   run below ci: `always` is today's behaviour; `stack-changes` runs them only
   when the stack owns a changed file of any kind. At ci they always run.
5. `verify` and `gate --mode=ci` take `--stack=<id>`: only stacks of that pack
   are selected, so a Linux job and a macOS job each run their own tools and
   neither reports the other's missing. The sanction-integrity check and the
   auditor run in both. An id that is not a known pack is a usage error
   (exit 2). An id no configured stack uses is an error-severity
   `guardrails/stack-unmatched` violation, not an empty pass: the macOS job
   of a repository whose Swift stack was deleted must not read clean for
   ever. The commit and push rungs refuse the flag (exit 2) rather than gate
   less than they were asked to.
6. A configured stack whose pack has no implementation in the running version
   (`swift`, until the adapters release) yields one **error**-severity
   `guardrails/stack-unsupported` violation against `guardrails.config.json`:
   a stack that was asked for and ran nothing must not read as a pass. (The
   owner's decision, 2026-11-27; the branch first shipped it as a warning.)
   The consequence is accepted: a Swift stack cannot be configured before the
   adapters release, so until then the auditor's `debugTargets` exemption is
   not reachable and `#if DEBUG` in a debug target needs a sanction.
7. Every violation an analyzer returns is stamped with `stack` (the pack id)
   **only when the config has a `stacks` key**, so the goldens, which have
   none, do not change. A TypeScript-only `stacks` block therefore reproduces
   the goldens in everything but that stamp, which is what its parity test
   asserts (and it counts the stamps, so a run that ignored the block cannot
   pass as one that honoured it).
8. `autofix` sends each edited file to the pack of the stack that owns it.

Analyzer names stay globally unique across packs, so one `analyzers` block
works and `analyzer-unknown` still catches typos.

Tests: fixture repositories with a dummy second pack injected through
`VerifyOptions.packs` (TypeScript only; TypeScript plus a second stack rooted
at `ios/`); a web-only diff selects no second-stack analyzer and the reverse;
a TypeScript-only `stacks` block at `always` reproduces the goldens; a config
with no Swift stack selects zero Swift analyzers at every rung.

## GR-04 — the Swift lexer and auditor rows

### The lexer

`guardrails-core/src/swift-lexer/`, imported by the auditor through a
per-extension lexer table in `audit.ts` and later by the mutation generator.
It differs from the JavaScript lexer in the ways Swift does:

- block comments nest and span lines; the lexer takes a line and a state and
  returns the next state, so a doc-comment line that mentions `try!` is a
  comment;
- `'` is not a string delimiter; backticks delimit identifiers, including raw
  identifiers with spaces;
- strings: `"…"` with `\( … )` interpolation whose contents are code,
  `"""` multi-line strings, raw strings `#"…"#` with `\#( … )` interpolation;
- regex literals: bare `/…/` by the JavaScript start heuristic, `#/…/#` by its
  own rule;
- every token records its kind, text, position, interpolation depth,
  adjacent whitespace and the previous significant token.

The existing JavaScript lexer is not touched: its `// Stryker disable all`
region is sanctioned by a `file|kind|text` key, and moving or rewording the
directive would stop the grant matching. The lexer table sits beside it in
`audit.ts`; the Swift lexer is a separate, fully mutated directory.

**Where a hunk starts.** A diff hunk can begin inside a multi-line comment or
string, and the diff alone cannot say so. The auditor takes an optional
`readSource`; when the post-change file is readable, the state at the hunk's
first line is computed by lexing the file from its first line (exact, and
cheaper to reason about than the plan's "enclosing declaration" search). When
it is not, the hunk's first line is treated as code: an over-match rather than
a miss. The limit is pinned by a test.

### Auditor rows

A `.swift` file is read by the Swift lexer against the Swift rows
(`audit-swift.ts`); a Swift tool's own config is read by the file rule
(`audit-tool-config.ts`); everything else is read as before. Which reader a
file gets is decided by the file alone, per hunk, in `audit.ts`
(`hunkAuditor`). `directive` rows are tested against the content of each
comment; `code` rows against the line's code, which includes the code of a
string interpolation and excludes string text, regex literals and backtick
identifiers; `setting` rows (the plan's "pkg") against the code and the text
of string literals, in `Package.swift` and `project.yml` only.

The rows are the plan's table: `swiftlint-disable`, `swiftformat-disable`,
`swift-format-ignore`, `periphery-ignore`, `mutation-suppress` (existing
kind), `ast-grep-ignore`, `unchecked-sendable`, `unsafe-isolation`,
`preconcurrency`, `assume-isolated`, `unsafe-expression`, `force-try`,
`force-cast`, `force-unwrap` (a token rule), `fatal-stub`, `skipped-test`
(existing kind), `test-time-limit`, `compile-escape`, `underscored-attribute`,
`unsafe-cast`, `retroactive`, `availability-hide`, `build-setting-escape`
and `tool-config-escape` (a file rule). `dupes-ignore` was left out until
a Swift duplication tool was approved, and is built with `swift-dupes`
(below).

Adaptations:

- **Dispatch by file instead of a `languages` field on one table.** The plan
  adds `languages: ['swift']` to rows of the single `SIGNATURES` table. A
  Swift line cannot be matched by that table's machinery at all: the table
  is applied to one line lexed alone, and Swift needs state carried across
  lines and a token rule. So the Swift rows are their own table, read by
  their own reader, and `audit.ts` picks the reader from the file. The
  guarantee the field was for holds by construction and is tested both ways:
  no Swift row is tested against a `.ts` or `.java` line, and no existing row
  against a `.swift` line. `.swift` is therefore not added to
  `AUDITABLE_EXTENSIONS` (that set selects the existing reader), and
  `isAuditableSourceFile`, which holds a sanctioned equivalent-mutant
  directive, is untouched.
- **Each pattern is written as small as it can be.** Where the plan's pattern
  has a fragment no input can tell from its absence (the optional
  `(?::next|:this|:previous)?` before a `\b`, `\w+` where `\w` decides the
  match), the fragment is left out: it matches the same lines and leaves no
  mutant that cannot be killed. Combined alternations are split into several
  rows of one kind where the repository's regex-complexity rule asks.
- **`.disabled(…)` and `.enabled(if:)` apply only under a test target** (a
  path segment ending in `Tests`). The plan's row is unscoped, and
  `.disabled(` is also SwiftUI's view modifier, on nearly every form: unscoped,
  it would block ordinary view code with no way past but a sanction per call.
  Kept by the owner: Owner decisions, 12.
- **`force-unwrap` also takes `>` as the previous token**, so `Set<Int>!` (an
  implicitly unwrapped generic type) is caught; the lexer ends an operator at
  a `>` that `!` follows for this purpose.
- **`compile-escape` is two rows**: `#if DEBUG` (and `#if !DEBUG`), which a
  debug target is exempt from, and the rest (`#if false`, `canImport`,
  `…TEST…`), which nothing is.
- **`swiftlint:enable` and `swiftformat:enable` are not findings**: they turn
  checking back on. (`muter:enable` is, with `muter:disable`, as the plan's
  pattern has it.)
- **`swiftlint-disable` and `swiftformat-disable` are not anchored to the
  start of the comment.** The plan's patterns begin with `^`. Both tools'
  sources were read for this branch (SwiftLint `CommandVisitor.swift` and
  `Command.swift`, SwiftFormat `Formatter.swift`, on their default branches):
  each searches the comment for its marker (`comment.range(of: "swiftlint:")`,
  `comment.range(of: "swiftformat:")`) and takes the command from there, so
  `// TODO swiftlint:disable:next force_cast` is a live suppression that an
  anchored pattern would miss. These two rows therefore match the directive
  anywhere in a comment. The cost is that prose naming the full directive in
  a comment is flagged too, which is correct: the tool honours it as well.
  SwiftLint reads line comments only; the row still matches block comments
  (an over-match, the safe direction).
- **`periphery-ignore` stays anchored**: Periphery's `CommentCommand.swift`
  only respects a command at the start of a comment, in all four comment
  kinds. The lexer strips doc-comment markers from comment content, so
  `/// periphery:ignore` matches.
- **`ast-grep-ignore` ships as the plan wrote it, unverified**: its
  documentation host is not reachable from the build environment. Since
  verified at GR-07: Owner decisions, 5.
- **`tool-config-escape` covers three files in this branch**: an added line
  under `disabled_rules` or `excluded` in `.swiftlint.yml`, an added
  `--disable` or `--exclude` in `.swiftformat`, and an added `retain_*` key in
  `.periphery.yml`. The import-rules file and the runner's `mutate`,
  `mutateExclude` and `operators` config are deferred to the packages that
  create them (GR-08, GR-15), because "any added line" in a file whose
  analyzer does not exist yet cannot be tested against a real consumer.
- **`compile-escape` and `debugTargets`.** `#if DEBUG` is exempt in a file
  under a target named in a Swift stack's `debugTargets`. Without a build
  graph, "under a target" is decided by path: a path segment equal to the
  target name (`…/Sources/DialedDebugHooks/…`, `…/DialedDebugHooks/…`).
- New `AuditKind` values join `sanctions.ts` validation automatically:
  `auditKinds()` is derived from the tables. `guardrails sanction` states
  what granting each new kind costs (`sanction-proposal.ts` holds a total
  record over the kinds, so a kind cannot be added without one).
- The gates give the auditor the post-change file and the stacks'
  `debugTargets`; `guardrails audit` and the sanction count re-derivation
  read whole files or bare diffs and need neither.
- `DENIED_FILE_NAMES` gains `.swiftlint.yml`, `.swiftformat`,
  `.periphery.yml` and `guardrails-imports.json`.

Tests are table-driven: every row has a positive case and non-matches in a
line comment, a nested block comment, a doc comment, a string, a multi-line
string, a raw string and a backtick identifier, plus a match inside an
interpolation. A separate test asserts no Swift row matches a `.ts` file and
no existing row matches a `.swift` file.

## GR-14 — the mutation generator

`guardrails-core/src/swift-mutate/` holds `generate.ts` and `operators.ts`
now, and the sandbox, runner, report and CLI later. Code under
`src/swift-mutate/` and `src/swift-lexer/` imports only Node built-ins and
each other; a dependency-cruiser rule, `swift-mutate-is-standalone`, fails any
other import, so the runner can be split into its own project if the owner's
watch items trip.

The generator lexes a file into tokens, and each operator proposes mutants
from tokens in code spans and in the code of string interpolations, never in
comments, string text, regex literals or backtick identifiers. A mutant is
kept only if its span intersects a requested line range. Each mutant records
`mutatorName`, `replacement` and a `location` (start and end, line and column,
in the mutation-testing-elements convention). A line
`// guardrails-mutate:disable-next-line <Operator> -- <reason>` directly above
a mutant marks it `Ignored`; the auditor blocks that directive unless it is
sanctioned.

The operators are the plan's seventeen: `EqualityOperator`,
`RelationalBoundary`, `RelationalNegation`, `LogicalOperator`,
`ConditionalExpression`, `BooleanLiteral`, `ArithmeticOperator`,
`UnaryOperator`, `AssignmentOperator`, `BlockStatement`, `StringLiteral`,
`IntegerLiteral`, `GuardNegation`, `NilCoalescing`, `OptionalChain`,
`IsEmptyNegation`, `MethodSwap`. Each is built on its own with tests for
placement, no placement in comments, strings and backtick identifiers,
placement inside interpolation, range intersection and the disable directive.

A lexer cannot see types. Where an operator needs to tell a binary operator
from a generic bracket or a prefix from an infix, it uses Swift's own rule,
whitespace: an operator with whitespace on both sides is infix. Formatted code
(SwiftFormat is the consumer's formatter) satisfies that; unformatted code
yields fewer mutants, never a misplaced one. Limits of this kind are listed in
the generator's tests.

## Proof that nothing changed for a TypeScript consumer

1. The goldens (GR-01) are recorded before any production change and never
   edited after.
2. In the seam commits, existing tests change only in import paths; the plan
   document lists every touched test file.
3. Swift is opt-in: a test asserts that a config with no Swift stack selects
   zero Swift analyzers at every rung and that no Swift row matches a `.ts`
   file; a second asserts that a TypeScript-only `stacks` block reproduces the
   goldens.
4. The consumer parity run before a tag (not this lane).

## Beyond the plan: one verdict change, by the owner's decision

Dogfooding this lane found that the commit rung judged the file on disk
rather than the staged content (`plan.md`, "Roadmap: fixer-loop hardening").
The owner chose to fix it here: at the commit rung, a staged file that
differs on disk is `guardrails/staged-differs`, an error, raised before the
analyzers run and checked again after. It is the only change in this branch
that alters what a TypeScript consumer sees, it changes no golden (every
fixture's working tree matches its index), and it is in the upgrade notes
with the instruction it supersedes.

## Risks

- **Mutation cost at push.** Every changed line under `guardrails-core/src/`
  is mutated at the push rung. The seam is written to move as little code as
  possible for that reason.
- **Goldens and tool upgrades**, above.
- **A lexer is harder than it looks.** The owner's watch items for the runner
  apply to the lexer too: a false kill or a false survivor caused by the lexer
  counts toward the tripwire. The lexer's documented limits are in its tests.

# The Swift pack, second half (macOS lane)

Branch `sprint/swift-pack-2`, from the first half's head (`73f56f7`). This
half needs macOS and Xcode. Every adapter is written against tool output
recorded on this machine first, and each guess is listed under its package's
open questions (and in "Owner decisions", at the end).

## The toolchain this half was recorded with

| tool        | pin    | how the version is read | note                                        |
| ----------- | ------ | ----------------------- | ------------------------------------------- |
| Xcode       | 26.6   | `swift --version`       | Swift 6.3.3; macOS 26.3, Apple M4           |
| SwiftLint   | 0.65.1 | `swiftlint version`     | the plan's pin, current                     |
| SwiftFormat | 0.64.7 | `swiftformat --version` | newest stable on 2026-11-27 (owner: latest) |
| ast-grep    | 0.51.3 | `ast-grep --version`    | newest stable on 2026-11-27 (owner: latest) |
| Periphery   | 3.8.0  | `periphery version`     | the plan's pin, current                     |
| XcodeGen    | 2.49.0 | `xcodegen --version`    | moved from the plan's 2.46.0 by the owner   |
| xcbeautify  | 3.2.1  | `xcbeautify --version`  | the plan's pin, current                     |

The active developer directory on the recording machine is the Command Line
Tools, and SwiftLint dies there (exit 133, SIGTRAP: it cannot load
`sourcekitdInProc`). Every recording and every Swift tool run passes
`DEVELOPER_DIR` explicitly.

## Recorded fixtures

`guardrails-core/test/swift-tools/scenarios.ts` describes each scenario: a
tiny package written to a temporary directory as strings (so no `.swift`
file with a finding is ever committed, which is the same reason the parity
fixtures are JSON), and the command run in it. `test/swift-tools/record.ts`
runs every scenario through the real tool and writes one JSON file per
scenario under `test/fixtures/swift-tools/`, holding the exit code, stdout and
stderr, with the temporary path (in both its `/tmp` and `/private/tmp` forms)
rewritten to `<root>`, plus `recordedWith`: the tool's own version line, the
Swift version line and the developer directory. Adapter unit tests read those
files; nothing in the default suite needs a toolchain.

Re-recording is how a tool upgrade is checked: run the recorder, and the
`git diff` of `test/fixtures/swift-tools/` is the drift. The live guards
(`npm run test:swift-live`, a separate suite, see Owner decisions, 18) run the
real binaries over the same scenarios and assert the adapter's findings, which
is the drift guard shape `CLAUDE.md` asks for. The suite **fails**, never skips,
without an Xcode developer directory or when a tool's version differs from
the pins in `test/swift-tools/pins.ts`. A tool bump and the future macOS CI
job must run it (`guardrails-core/docs/releasing.md`).

## GR-07 — the build, lint, format and ast-grep adapters

### What the tools were measured to do

- **`swift build --build-tests -Xswiftc -diagnostic-style=llvm`** prints its
  compiler diagnostics on **stdout**, one line each:
  `<absolute path>:<line>:<col>: error: <message> [#Group]`, the group
  optional. A warning in a target with `treatAllWarnings(as: .error)` comes
  out as `error:`. An error stops the build before later warnings are
  reported. A broken `Package.swift` prints on **stderr**, in the default
  style (each diagnostic twice, with a code excerpt), ending
  `error: ExitCode(rawValue: 1)`. Exit 1 on any error.
- **SwiftLint** `lint --reporter json --quiet <files>`: a JSON array of
  `{ character, file, line, reason, rule_id, severity, type }`, severity
  `Error` or `Warning`; exit 2 when an error-severity violation is reported,
  0 otherwise. `file` is absolute and may come back as `/tmp/…` when the
  argument was `/private/tmp/…`. Without an Xcode developer directory it
  exits 133 having printed a fatal error.
- **SwiftFormat** `<files> --lint --reporter json --quiet`: a JSON array of
  `{ file, line, reason, rule_id }` (no column, no severity); exit 1 with
  `Source input did not pass lint check.` on stderr when anything needs
  formatting, 0 and `[]` otherwise.
- **ast-grep** `scan --json=stream <files>`: one JSON object per line with
  `ruleId`, `severity` (`error`, `warning`, `info`, `hint`), `message`,
  `file` (relative to the working directory) and a **0-based**
  `range.start.line`; exit 1 when an error-severity finding is reported. It
  needs an `sgconfig.yml` in the working directory or above. An
  `ast-grep-ignore` that suppresses nothing is reported as `unused-suppression`
  at severity `hint`.
- **ast-grep's suppression syntax (Owner decisions, 5, now verified):** a
  comment that **starts** with `ast-grep-ignore`, optionally followed by
  `: <rule-id>, <rule-id>`, on the line above the finding or at the end of its
  line, in any comment form (`//`, `///`, `/* */`, `/** */`, with or without a
  space). A directive on line 1 followed by a blank line suppresses the
  **whole file**. A directive after other words (`// TODO ast-grep-ignore`)
  and one inside a string suppress nothing. The auditor's anchored
  `ast-grep-ignore` row matches exactly the live forms; its test is no longer
  marked unverified.

### The seam, extended

- **An analyzer's runner is handed its stack.** `Analyzer.run` gains a fourth
  argument, the `StackConfig` the pass is for; the TypeScript runners ignore
  it. A Swift tool needs its stack's root, developer directory and pins.
- **The failure helpers move** (`analyzerFailedViolation`,
  `withExitCodeCheck`, `withReportCheck` and what they use) from
  `verify/index.ts` to `verify/analyzer-failure.ts`, unchanged, so the Swift
  runners can share them without importing the orchestrator (which imports
  the packs). The goldens prove the move changed nothing.
- **`stackPacks()` returns the Swift pack too.** `guardrails/stack-unsupported`
  can no longer be reached by a known id; it stays for a version that knows
  an id it has no pack for, and its tests inject such a registry.

### Config (parsed now, beside the code that reads it)

| key            | shape                               | default                                 |
| -------------- | ----------------------------------- | --------------------------------------- |
| `developerDir` | absolute path                       | `DEVELOPER_DIR`, else `xcode-select -p` |
| `tools`        | `{ "<tool>": "<x.y.z>" }`           | `{}`                                    |
| `packages`     | repo-relative globs of package dirs | `[]`                                    |

A malformed value keeps the default and is named in `stacks.warnings`, the
config's house style. A `tools` entry whose version is not `x.y.z` is dropped
with a warning.

### The Swift pack

| member               | Swift                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isSourceFile`       | `*.swift`                                                                                                                                         |
| `isTestFile`         | a `.swift` file with a path segment ending in `Tests` (the auditor's rule; `dump-package` facts in GR-09)                                         |
| `isConfigFile`       | `Package.swift`, `Package.resolved`, `project.yml`, `.swiftlint.yml`, `.swiftformat`, `.periphery.yml`, `sgconfig.yml`, `guardrails-imports.json` |
| `isProviderDeclared` | the tool has a pin in the stack's `tools`; `swift` (the toolchain itself) always                                                                  |
| `installHint`        | `` `brew install <tool>`, at the version pinned in guardrails.config.json ``                                                                      |
| `autofix`            | `swiftformat <files>`, then `swiftlint lint --fix <files>`, in the stack root, with `DEVELOPER_DIR`                                               |
| `ownerOf`            | `<package dir>:<target>`: the nearest directory holding a `Package.swift`, and the segment after `Sources/` or `Tests/`                           |
| `coveringTests`      | none yet (GR-09)                                                                                                                                  |

### Analyzers

| tool          | provider      | rung | scope         | runs                                                                                                                                                                  |
| ------------- | ------------- | ---- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swift-build` | `swift`       | stop | changed-files | `swift build --build-tests -Xswiftc -diagnostic-style=llvm --package-path <pkg>` per touched package, and each configured package that depends on one by path (GR-22) |
| `swiftlint`   | `swiftlint`   | stop | changed-files | `swiftlint lint --reporter json --quiet --force-exclude <files>`                                                                                                      |
| `swiftformat` | `swiftformat` | stop | changed-files | `swiftformat <files> --lint --reporter json --quiet`                                                                                                                  |
| `ast-grep`    | `ast-grep`    | stop | changed-files | `ast-grep scan --json=stream <files>`                                                                                                                                 |

All run with the stack root as working directory, so each tool finds the
consumer's own config the way it does on the command line (no `--config`, the
house rule for analyzer invocations), and with `DEVELOPER_DIR` set.

- **Touched packages.** A changed file's package is the nearest ancestor
  directory, inside the stack root, that holds a `Package.swift`; the change
  set's packages are built one after another (one SwiftPM build at a time on
  a shared machine). At ci every package matched by `packages` is built too.
  A changed Swift file in no package is built by nobody (an app target's file:
  GR-10).
- **Rule ids** are `swift-build/<group>` (`swift-build/error` or
  `swift-build/warning` when the compiler gives no group), `swiftlint/<id>`,
  `swiftformat/<id>`, `ast-grep/<id>`. Severities: the compiler's `error` and
  `warning` both block (`error`), because the stack's contract is warnings as
  errors and `swift-settings` (GR-08) is what enforces the setting; SwiftLint's
  and ast-grep's own severities map to `error`/`warn`.
- **Paths** are made repository-relative against both the repository root and
  its real path; a diagnostic in a file outside the repository or under
  `.build/` (a dependency's checkout) is dropped, so a build that fails only
  there is `analyzer-failed` (non-zero exit, nothing parsed).
- **Fixable**: SwiftFormat findings are `fixable` (autofix rewrites them);
  SwiftLint findings are not (`--fix` corrects only a subset, and the JSON
  reporter does not say which).
- **SwiftFormat and ast-grep exit non-zero on findings**; each goes through
  `withExitCodeCheck`, so a non-zero exit with nothing parsed is a crash.

### Before any Swift tool runs: the developer directory and the pins

- **The developer directory** is the stack's `developerDir`, else the
  environment's `DEVELOPER_DIR`, else `xcode-select -p`. It must hold
  `usr/bin/xcodebuild` (an Xcode; the Command Line Tools have none). If it
  does not, every selected Swift analyzer reports one `guardrails/analyzer-failed`
  naming the directory it found and how to set `developerDir`, and no Swift
  tool is spawned. Without this, SwiftLint's exit 133 would be read as a kill
  by SIGTRAP.
- **Pins**: each run executes each pinned tool's version command once
  (memoised per run on the run's `exec`) and compares the first `x.y.z` in its
  output with the pin. A mismatch is `guardrails/analyzer-failed` naming both
  versions and the install hint, and that analyzer does not run. A tool with
  no pin is undeclared: `auto` skips it silently (and `verify` says so),
  `required` reports it missing if it will not start.

### Loose rules

Added to `BEHAVIOUR_CHANGING_FIX_RULE_NAMES`: `force_unwrapping`,
`force_try`, `force_cast`, `implicitly_unwrapped_optional` and
`discouraged_optional_boolean`. The obvious green fix of each (`x!` → `x ?? 0`,
`try!` → `try?`, `as!` → `as?` with a default, `T!` → `T?` with a force at
the use) changes what the code does with the value it could not get.
`ast-grep/` rules are the consumer's own bans; a consumer that wants them
loose lists them in `looseRules`.

### What changed while building GR-07

- **An unpinned tool does not run.** `swiftlint`, `swiftformat` and
  `ast-grep` default to `auto-if-declared` (the mode `complexity` already
  has): pinned in `tools`, the tool runs and its absence is an error;
  unpinned, it is off, and does not appear in the silent-skip warning.
  `"required"` with no pin is `guardrails/analyzer-failed` naming the pin to
  add. So the only way a Swift tool runs is at a version the stack agreed to
  (S-24). `swift-build` has no pin of its own: its tool is the toolchain,
  which every Swift stack declares.
- **The three file-scoped tools are diff-scoped at every rung**, ci included,
  as ESLint is. `swift-build` is the one that widens at ci (every package the
  `packages` globs name). A whole-stack lint at ci is an open question
  below.
- **A missing Xcode is reported once per stack per run**, by the first Swift
  analyzer that runs; the rest of that stack's analyzers return nothing and
  spawn nothing.
- **A tool that cannot be started is not also a pin mismatch**: the version
  probe sees the failed spawn, the runner returns nothing, and the
  orchestrator's own `guardrails/analyzer-missing` names the install command.
- **`coveringTests` answers by SwiftPM's convention** instead of waiting for
  GR-09: for a file under `Sources/<Target>/`, the Swift files under
  `Tests/<Target>Tests/`. A member that always answered "not worked out"
  could not be tested (every mutant of it is equivalent).
- **ast-grep's findings are sorted** by file, line and rule: its stream
  order differs between runs (recorded).
- **The recordings are normalised a little more than paths**: SwiftPM's
  `[n/m]` progress lines are dropped (their order and counts vary run to
  run, and no adapter reads them) and ast-grep's stream lines are stored
  sorted, so that a re-recording with nothing changed has an empty diff.
- **Existing tests changed, two, both because the pack now exists**:
  `test/verify/stacks.test.ts` (the registry holds two packs) and
  `test/commit-gate.test.ts` (a file owned by a Swift stack is now answered
  for by the Swift pack rather than reported as `stack-unsupported`).
- **A live end-to-end test** (`test/swift-live/pack.live.ts`) runs the
  registered pack's own runners and autofix over one package with the real
  tools.

### GR-07 open questions

- Dependents through local `.package(path:)` edges are **not** built at Stop
  (the plan wants them). Knowing them takes `dump-package` of every package,
  about 0.6 s each; GR-08's `swift-settings` reads the same JSON, so the
  dependents half is built there, behind one reader, and the Stop rung's cost
  is measured before it is turned on.
- `ownerOf`'s `<package dir>:<target>` form is a guess at the plan's
  `package:target`.
- `isConfigFile` cannot name ast-grep rule files without reading
  `sgconfig.yml`'s `ruleDirs`; only `sgconfig.yml` itself is listed.
- A change to a tool's own config (`.swiftlint.yml`, `.swiftformat`,
  `sgconfig.yml`, a rule file) re-checks no Swift file: the three tools are
  handed the changed `.swift` files and nothing else. ESLint behaves the same
  way for `eslint.config.*`. Whether such a change (or the ci rung) should
  lint the whole stack is open; a whole-stack run needs the consumer's config
  to exclude `.build/`, or a finding there fails the run with nothing parsed.
- `coveringTests` by convention misses a test target named anything but
  `<Target>Tests`.
- One live run of `swiftformat --lint` over seven files reported nothing for
  a file it reports on every other run (seen once, 2026-11-26, not
  reproduced in four later runs, nor by a same-length edit made to defeat
  its cache). If it recurs, `--cache ignore` is the first thing to try.
- SwiftLint's exit code is 2 only when an error-severity finding exists; a
  consumer whose `.swiftlint.yml` lacks `strict: true` gets warnings that
  advise and do not block. The seed config (GR-11) sets it.

## GR-09 — `swift-test` and the interim coverage floor

### What the tools were measured to do

- **`swift test --enable-code-coverage`** builds, then runs XCTest and Swift
  Testing in turn; exit 1 when any test fails. The build's progress goes to
  stderr, the test output to stdout.
- **An XCTest failure** is one stdout line,
  `<absolute path>:<line>: error: -[Module.Class testName] : <message>`.
- **A Swift Testing failure** on stdout names only the file's base name
  (`✘ Test bronze() recorded an issue at TierTests.swift:11:9: …`), and the
  xUnit file (`--xunit-output`) carries no location at all. The full path is
  in the event stream: `--event-stream-output-path <file>` writes one JSON
  object per line, and a failure is
  `{ "kind": "event", "payload": { "kind": "issueRecorded", "issue": { "isKnown", "sourceLocation": { "_filePath", "line" } }, "messages": [{ "text" }], "testID" } }`.
  The option is not in `swift test --help` on 6.3.3 (it is accepted, as is
  the older `--experimental-event-stream-output`), so it is a drift risk
  the live suite holds.
- **Coverage** is written only when the tests pass: after a failing run the
  `codecov` directory holds raw profiles and no JSON. After a passing run,
  `swift test --show-codecov-path` prints the path of an llvm-cov export
  (`llvm.coverage.json.export`, version 3.0.1): `data[0].files[]` with an
  absolute `filename` and a `summary` (`lines` and `regions`, each `count`
  and `covered`), and `data[0].functions[]` with `filenames` and `regions`,
  each region `[lineStart, colStart, lineEnd, colEnd, executionCount, fileId,
expandedFileId, kind]` (kind 0 is code). There is no branch data
  (`branches.count` is 0), so the floor is lines and regions.
- **A file with no executable code is not in the export at all** (a protocol,
  an enum of cases, a struct of stored properties). The export also lists
  the test files and SwiftPM's generated `runner.swift` under `.build/`.
- A cold `swift test --enable-code-coverage` of the two-file package took
  about 20 s; `--show-codecov-path` alone 0.6 s.

### The analyzer

| tool         | provider | rung   | scope         |
| ------------ | -------- | ------ | ------------- |
| `swift-test` | `swift`  | commit | changed-files |

For each touched package, and each configured package that depends on one
by path (GR-22; at ci every configured one, as `swift-build` does), one
after another:

1. `swift test --enable-code-coverage --package-path <pkg>
--event-stream-output-path <pkg>/.build/guardrails-test-events.jsonl`,
   from the stack root, with `DEVELOPER_DIR`.
2. Failures: XCTest's from stdout, Swift Testing's from the event stream
   (an issue marked `isKnown` is a `withKnownIssue`, which the auditor
   answers for, and is not a failure). Each is `swift-test/failed` at its
   file and line. The event file is read and then removed; a package with no
   Swift Testing tests writes none, which reads as no issues.
3. A non-zero exit with no failure parsed is `guardrails/analyzer-failed`
   (the tests did not build, or crashed): the tests did not run, and that is
   a failed gate whatever `swift-build` says about why.
4. When the tests pass: `swift test --show-codecov-path --package-path <pkg>`
   names the export, and the floor is applied to it.

### The floor

Config, per Swift stack: `mutate` and `mutateExclude`, repo-relative globs
(the plan's keys, parsed now because this is their first reader). The
**mutation scope** is every `.swift` file matching a `mutate` glob and no
`mutateExclude` glob. With no `mutate` key there is no scope and no floor.

Over the export of each package that was tested, for each file in scope:

- every code region whose execution count is 0 is
  `swift-test/uncovered-region` at the region's first line, naming its
  extent (`5:37 to 5:43`);
- a file whose summary is short of its count on lines or regions and has no
  such region (not seen in a recording, kept so the floor cannot pass by a
  shape this adapter does not read) is one `swift-test/uncovered-file`
  naming the two ratios;
- a target (`Sources/<Target>/` of the package) that has files in scope and
  **no file at all in the export** is `swift-test/untested-target` against
  the package's `Package.swift`: no test target links it, so its files
  would otherwise pass the floor by being absent.

The export also lists the files of every package the tested one depends on
by path. A file is held only under the package that owns it, the nearest
`Package.swift` (#427, 2026-12-21): the dependency's own tests answer for
it. The nearest manifest and not the directory prefix, because a package
can hold another below it.

A package whose manifest has no test target is not run (#428, 2026-12-21):
`swift test` exits 1 on it with `no tests found`. The run's progress says
so, and the floor is read over an empty export, so a target with files in
scope is an untested target and one with none passes.

A package whose manifest declares no targets at all, one that only pins a
build tool, is built by nothing and scanned by nothing (#433, 2026-12-22).
`swift build` refuses it when it has no dependencies either, and with some
it builds nothing, so Periphery finds no index store. `swift-build` and
`periphery` leave it out, and the run's progress says so. The manifest
analyzers still cover it: its dependencies are what it holds.

The floor is over the whole package, not the diff: deleting a test
uncovers code in files the change did not touch. It assumes a baseline at
100%, as `tsc` assumes a clean type-check.

`swift-test/` is a loose prefix: the cheapest green fix of a failing test
is to weaken it, and of an uncovered region a test that runs the code and
asserts nothing.

### What changed while building GR-09

- **The floor's scope is a predicate, and the package's own source list.**
  `coverageFloor` is handed `isInScope` (the stack's `mutate` minus
  `mutateExclude`) and the Swift files under the package's `Sources/`; an
  untested target is counted from the second, filtered by the first.
- **A region is unrun only if no instantiation ran it.** The export lists a
  generic function once per instantiation; the counts of one region are
  summed across them.
- **A compiler diagnostic is not an XCTest failure.** Both are
  `<path>:…: error: …`; XCTest's location has a line and no column, and a
  location with a column is refused (it is `swift-build`'s to report).
- **Tests that could not be started are left to the orchestrator**
  (`guardrails/analyzer-missing` for the toolchain), like every other tool.
- **Coverage that cannot be read fails the gate**: when the tests pass and
  `--show-codecov-path` names nothing, or the file it names is not an
  export, the package gets one `guardrails/analyzer-failed` saying the floor
  was not checked.
- **A stale event stream is removed before the run** as well as after it,
  so a run that writes none cannot be read as an earlier run's failures.
- **The recordings keep two files the tool writes** (the event stream and
  the coverage export) beside stdout and stderr, and normalise the times in
  them; a JSON-escaped path (`\/private\/tmp`) is normalised too.
- **Live** (`pack.live.ts`): against the real toolchain the analyzer
  reported the two unrun regions and the untested target of a passing
  package, and one failure of each test library at its own line.

### GR-09 open questions

- The floor cannot tell a file with no executable code from a file in a
  target nothing tests, one file at a time; the target-level rule above is
  the guess. A target made only of declarations would be reported as
  untested.
- Region granularity: one violation per uncovered region can be many for
  one untested function (each `if` arm is a region).
- `--event-stream-output-path` is undocumented in 6.3.3.
- `isTestFile` and `coveringTests` still go by path convention, not by
  `dump-package`; the plan's "suites that `@testable import` it" narrowing
  is not built.
- Dependents through local `.package(path:)` edges are still not tested or
  built (GR-07's open question; GR-08 reads `dump-package`).

## GR-08 — Periphery, `swift-imports`, `spm-lock`, `swift-settings`

### What the tools were measured to do

- **`swift package dump-package`** prints the manifest as JSON without
  resolving anything (no network; 0.6 s warm, 1.7 s cold). `dependencies[]`
  is `{ "fileSystem": [{ identity, path }] }` or
  `{ "sourceControl": [{ identity, location: { remote: [{ urlString }] },
requirement }] }`, the requirement one of `{ "exact": ["0.10.0"] }`,
  `{ "range": [{ lowerBound, upperBound }] }`, `{ "branch": ["main"] }`,
  `{ "revision": ["<sha>"] }`. `targets[]` has `name`, `type` (`regular`,
  `test`, `binary`, `plugin`, …), `dependencies`
  (`{ "product": [name, package, …] }`, `{ "byName": [name, …] }`,
  `{ "target": [name, …] }`), `pluginUsages` (`{ "plugin": [name, package] }`)
  and `settings`, each `{ "tool": "swift", "kind": { "<name>": { "_0": …,
"_1": … } } }`: `swiftLanguageMode` (`"6"`), `treatAllWarnings` (`"error"`),
  `treatWarning` (`"<group>"`, `"warning"`), `strictMemorySafety`,
  `defaultIsolation`, `enableUpcomingFeature`, `unsafeFlags` (a list),
  `define`. `toolsVersion._version` is `"6.2.0"`.
- **`Package.resolved`** (version 3) is
  `{ "pins": [{ identity, kind, location, state: { revision, version } }] }`.
  Recorded for an exact version pin; a branch or revision pin has no
  `version` in its `state` (SwiftPM's documented format, not recorded: a
  recording would need a live branch).
- **Periphery 3.8.0** `scan --format json --retain-public --quiet
--disable-update-check`: a JSON array of
  `{ kind, name, accessibility, hints, location: "<abs path>:<line>:<col>",
modules }`, hints such as `unused`. It exits 0 with findings (non-zero
  only with `--strict`). It builds the package first (6.7 s for a one-file
  package); with `--skip-build --index-store-path
.build/debug/index/store` it reads the index a `swift build` left (1.0 s),
  and exits 1 when that directory does not exist. An unused
  `import Foundation` is not reported.

### Shared: the manifest reader

`swift-pack/manifest.ts` parses `dump-package` into what the three
manifest-reading analyzers need: remote and local dependencies with their
requirement, and each target's type, declared dependencies, plugin usages
and settings. A run reads each package's manifest once (memoised on the
run, like the tool versions). `swift package dump-package --package-path
<pkg>` goes through the same toolchain check as every Swift tool.

### Which packages each analyzer covers

All four run at the **commit** rung, with scope `whole-project`: they run
when the stack's `wholeProjectTrigger` allows (a change in the stack, and
always at ci). Below ci each covers the packages the change touched; at ci,
and whenever the stack's import rules file is in the change, every package
the `packages` globs name. (A whole-stack run at every commit would cost a
`dump-package` and a Periphery scan per package.)

### `swift-settings`

Each target that holds Swift source (`regular`, `executable`, `test`,
`macro`) must be in Swift 6 language mode (an explicit
`swiftLanguageMode`, else the tools version's major) and carry every
required setting. The required set is the stack's `requiredSettings` (a
list in the canonical form `name(value)`), defaulting to the plan's:
`treatAllWarnings(error)`, `strictMemorySafety`, and
`enableUpcomingFeature(…)` for `ExistentialAny`, `InternalImportsByDefault`,
`MemberImportVisibility`, `NonisolatedNonsendingByDefault` and
`InferIsolatedConformances`. A `treatWarning(…, warning)` or
`treatAllWarnings(warning)` is a downgrade and is reported whatever the
required set. Rule ids: `swift-settings/language-mode`,
`swift-settings/missing`, `swift-settings/downgrade`, each against the
package's `Package.swift`, naming the target.

### `spm-lock`

Config, per Swift stack: `allowlist` (`[{ identity, version, via? }]`) and
`allowPluginsIn` (repo-relative globs of package directories). guardrails-core
ships **no** default allowlist: which packages a consumer approves is its
owner's decision.

From the manifest of each covered package:

- a remote dependency whose requirement is not `exact` is
  `spm-lock/not-exact` (a range), `spm-lock/branch-pin` or
  `spm-lock/revision-pin`;
- one that is not on the allowlist is `spm-lock/not-allowlisted`, and one
  allowlisted at another version `spm-lock/version-mismatch`;
- a `binary` target is `spm-lock/binary-target`;
- a plugin usage or a `plugin` target, in a package outside
  `allowPluginsIn`, is `spm-lock/plugin`;
- an `unsafeFlags` setting is `spm-lock/unsafe-flags`.

From its `Package.resolved`, read as a file:

- a pin with no `version` in its state is `spm-lock/unversioned-pin`;
- a pin not on the allowlist (directly, or as a `via` entry whose parent is
  itself allowlisted) is `spm-lock/not-allowlisted`; at another version,
  `spm-lock/version-mismatch`;
- a package with remote dependencies and no `Package.resolved` is
  `spm-lock/unresolved`.

`spm-lock/` is a loose prefix (the cheapest green fix is to add the package
to the allowlist, which is not the fixer's file to touch: the config is on
the fixer denylist).

### `swift-imports`

Reads the stack's `importRules` file (default `<root>/guardrails-imports.json`):
`layers` maps a layer name to target-name patterns (`*` matches any run of
characters), and `forbidden` is a list of rules. For each covered package,
each target's Swift files are lexed with the Swift lexer (so an `import` in
a comment or a string is not one) and each `import M` / `@testable import M`
is held to the rules:

- `{ "rule": "undeclared" }`: `M` is a target of a covered package, or a
  product of a declared dependency, and the importing target does not
  declare it;
- `{ "from": L, "modules": […] }`: a target in layer `L` (`!L`: not in it)
  imports one of the modules;
- `{ "from": L, "to": M }`: a target in `L` imports a target in layer `M`
  (`"rule": "different-target"` says the same, for a layer importing
  itself);
- `{ "rule": "testable-own" }`: a `@testable import` in a test target of
  anything but the target it is named for (`<Target>Tests`).

Each violation is `swift-imports/<rule name>` at the import's file and line.
A rules file that cannot be read or has an entry the analyzer does not
understand is `guardrails/analyzer-failed`: a rule that was skipped is not a
rule that passed. The plan's deferred `tool-config-escape` rule for this
file (Owner decisions, 10) is built here: an added line in
`guardrails-imports.json` is a finding, since the file only holds bans.

### `periphery`

Provider `periphery`, pinned like the other tools (default
`auto-if-declared`). Per covered package, from the package directory:
`periphery scan --format json --retain-public --quiet --disable-update-check`.
It is **not** run with `--skip-build`: Periphery's own build is incremental
when `swift-test` has just run, and reading an index a past build left
(measured: 1.0 s against 6.7 s cold) can report on code that is no longer
on disk. Output that is not a JSON list fails the gate whatever the exit
code, because Periphery exits 0 with or without findings. Each
result is `periphery/<hint>` at its location, the message naming the kind
and the declaration. A scan also reports the local packages the scanned
one depends on, without their `.periphery.yml`, so a finding is kept only
from the scan of the package that owns its file (#438, 2026-12-22). At ci a
file that no scan of the run owns is kept once, from the first scan to find
it: its package is on no `packages` glob, and nothing else would report it.
`periphery/` is a loose prefix, as `knip/` is: deleting
"unused" code that is reached through a path the indexer cannot see is green
and wrong.

### What changed while building GR-08

- **The manifest reader also reads products** (a product's name and the
  targets it vends), because `undeclared` has to know that declaring a
  product lets a target import each of that product's targets.
- **`swift-imports` reads imports with the Swift lexer and nothing else**:
  `import` is a reserved word, so any token spelt `import` outside a comment
  or a string, with a name after it on its line, is an import. An
  `@testable` belongs to an import when it precedes it in the same statement
  (after the last `;` on the line).
- **"Everything outside a layer" as a `to`** means the stack's other
  modules, not every system framework; a plain `to` layer matches by name
  alone, so a rule can name a module no covered package defines.
- **A stack with no rules file holds its imports to nothing** (the analyzer
  reads the file, finds none, and stops before any manifest is dumped). A
  rules file with any entry it cannot read fails the gate and checks
  nothing.
- **Periphery always builds** (see above), and a scan that prints no report
  is a failure whatever its exit code.
- **`spm-lock` asks for a `Package.resolved` only of a package that declares
  a remote dependency.**
- **The import rules file's `tool-config-escape` rule flags every added
  line that holds anything.** Whether a line tightens or loosens cannot be
  read off one line (adding a target to a layer does both), so the owner
  passes each change. A removed rule adds no line and is not seen by the
  diff auditor at all.
- **Default modes**: `periphery` is `auto-if-declared`, like the other
  pinned tools. `swift-settings`, `spm-lock` and `swift-imports` use the
  toolchain and are on for every Swift stack.
- **Loose prefixes added**: `spm-lock/`, `periphery/`, `swift-imports/`
  (and `swift-test/` from GR-09). `swift-settings/` is not loose: a missing
  strict setting has one fix.
- **Live** (`pack.live.ts`): against the real toolchain, `swift-settings`
  and `spm-lock` read a real `dump-package` of the recorded manifest;
  `swift-imports` found the undeclared import, the forbidden module and the
  foreign `@testable` in a real two-target package and ignored the import
  in a comment; Periphery found the three unused internals and none of the
  public API.

### GR-08 open questions

- **The allowlist's real contents are the owner's** (Owner decisions, 20):
  which packages, at which exact versions, with which `via` parents. Nothing
  is seeded.
- `requiredSettings` as a stack key, and its canonical `name(value)` form,
  are guesses; the plan names the settings and not how a consumer varies
  them. `defaultIsolation(MainActor)` is not in the default set (it is per
  target by design).
- Package identity is compared lowercased, as SwiftPM derives it from the
  URL's last component; a mirror or a fork with the same name is the same
  identity.
- `spm-lock/unresolved` assumes each package commits its own
  `Package.resolved`; packages resolved only through an Xcode workspace would
  need the workspace's file instead (GR-10).
- `swift-imports` reads target directories by convention
  (`Sources/<Target>`, `Tests/<Target>`, or the target's `path`), and knows
  what a product vends only for the packages the run covers: a product of a
  package outside the run brings nothing, so its targets read as modules the
  stack does not define (and are therefore not held to `undeclared`).
- The diff auditor cannot see a rule **removed** from the import rules
  file (it reads added lines), and flags a rule **added** to it as readily
  as a loosened one. Whether a tightening line should pass without the
  owner, and how a deletion should be caught (a count of rules held in the
  config, as sanctions are counted, is one way), is the owner's
  (Owner decisions, 10, re-opened by this).
- The rule applies to a file named `guardrails-imports.json`; a stack that
  names its rules file otherwise (`importRules`) gets no auditor rule.
- `swift-imports` reads every Swift file of every target of each covered
  package on each run; no timing was taken on a large package.
- Dependents through local path edges are still not built or tested at the
  Stop and commit rungs; the manifest reader now has the edges
  (`fileSystem` dependencies), and the cost is one `dump-package` per
  configured package, which is why it is not on yet.

## GR-11 — Swift `init` detection and seeds

`guardrails init` learns three things about Swift, and no more.

1. **Detection.** `detect` asks git for the tracked `Package.swift` files
   (`git ls-files`), and a Swift root is the top-level directory of each
   (`ios/Packages/Core/Package.swift` gives `ios`; a manifest at the top
   gives `.`). It also reads whether `guardrails.config.json` already has a
   `swift` stack.
2. **Seeds, once, per root:** `<root>/.swiftlint.yml`, with `strict: true`
   and the plan's opt-in rules that are not on by default. Seed-once, like
   the other analyzer configs: an existing file is never touched. Nothing
   else is seeded:
   - no `.swiftformat` (there is nothing every repository needs in one, and
     an `--exclude` line is itself a `tool-config-escape`);
   - no `excluded:` in the SwiftLint seed, for the same reason (the analyzer
     hands SwiftLint the changed files, so `.build` is never linted);
   - no `guardrails-imports.json` and no `sgconfig.yml` (the rules are the
     owner's), and no `allowlist`.
3. **The config.** A `guardrails.config.json` seeded for a repository with
   Swift gets a `stacks` block: a `swift` stack per root, and, when no root
   is the repository itself, a `typescript` stack at `.` that excludes them.
   An existing config is seed-once and is not edited; the plan then says
   what to add.

Either way the plan carries one note per run, because a Swift stack needs
things `init` cannot install or decide: macOS with Xcode (and `developerDir`
when the active developer directory is the Command Line Tools); a `tools`
pin for each of SwiftLint, SwiftFormat, Periphery and ast-grep before any of
them runs (an unpinned tool is off); `mutate` for the coverage floor; and a
Linux CI job that passes `--stack=typescript`.

The plan's `detect`/`seeds` pack members (deferred from GR-02) are still not
on `StackPack`: `init` is one command with one set of facts, and the two
Swift additions are a field of `RepoFacts` and one seed, which a pack method
would only wrap.

### GR-11 open questions

- A repository whose Swift code is only an Xcode project, with no
  `Package.swift`, is not detected.
- The root is the top-level directory, so `apps/ios/…` is detected as
  `apps`; the adopter narrows it.
- No `tools` pins are seeded: which versions is the adopter's decision, and
  `init` runs no tool. The cost is that a fresh Swift stack lints nothing
  until the pins are added, which the note says.

## GR-15 — the mutation runner

From a list of mutants (GR-14's generator) to a verdict. Two halves on two
sides of the boundary: the **runner**, inside `src/swift-mutate/`, which
knows nothing of guardrails and is handed a request file; and the
**analyzer**, `swift-mutate` in the Swift pack, which writes the request,
runs the runner under the machine's lock and reads its report.

### What the toolchain was measured to do

A hand spike on this machine (Xcode 26.6, Swift 6.3.3, a package `Core` with
a local dependency `../Base`), before any design; each item becomes a
recorded scenario or a live case before the code that relies on it.

- A package mirrored with `rsync -a --delete --exclude .build` builds at the
  mirror's path, and a `.package(path: "../Base")` dependency resolves when
  `Base` is mirrored beside it. Cold `swift build --build-tests` 6.6 s;
  `swift test --skip-build --filter CoreTests` 1.7 s.
- Per mutant, warm: build 1.1 to 2.7 s, test about 1.0 s. A mutant of the
  same byte length as the original, written straight after a restore, is
  rebuilt (SwiftPM does not miss it).
- A mutant the tests do not catch: build 0, test 0. One they catch: build 0,
  test 1. One that does not compile: build 1.
- `--filter` may be given more than once (a union). A filter that matches
  nothing runs no test and **exits 0**.
- A hanging mutant (`while left > 0` to `while true`): `swift test` runs the
  tests in `swiftpm-testing-helper`, **which is in its own process group**.
  SIGKILL or SIGTERM to `swift test`'s group leaves the helper spinning for
  ever. **SIGINT** to the group makes `swift test` stop its helper (closed in
  about 50 ms, nothing left). `/usr/bin/rsync` is openrsync (protocol 29).

### The boundary, as built

Inside `src/swift-mutate/`, importing only Node built-ins, the lexer and
each other:

| file         | what it is                                                                                |
| ------------ | ----------------------------------------------------------------------------------------- |
| `request.ts` | the request type, its parser (every problem named, none thrown) and its defaults          |
| `report.ts`  | mutants and outcomes to a mutation-testing-elements report; the ledger row                |
| `sandbox.ts` | where a worker's sandbox is; sync, write a mutant, restore and hash-check                 |
| `run.ts`     | the loop: generate, assign to workers, baseline, each mutant, report; and the entry point |
| `cli.ts`     | `--request <file>` to a parsed request; outcome to exit code and message                  |

**The runner does not import `node:child_process`.** This repository's
`exec-seam` rule lets only `src/exec.ts` do so, and the handoff's "spawns
through `node:child_process` behind its own injected seam" would have
needed that rule loosened. Instead the boundary declares the seam it needs
(`Spawn`: a command, its arguments, a working directory, an environment, a
time limit; back come the exit code, a signal and whether the limit was
hit) and its caller supplies it: `cli-core.ts` hands it `spawnExec`, whose
`processGroup` and `timeoutMs` options already stop a child with one SIGINT
and a SIGKILL after a grace period, which is what the helper needs. Split
out, the runner would bring its own forty lines of spawn. Neither
dependency-cruiser rule changes.

### Contract in

`guardrails swift-mutate --request <file>`; the file is JSON. Paths are
relative to the working directory (the repository root, for the analyzer).

```jsonc
{
  "packageRoot": "ios/Packages/DialedDomain",
  "localDependencies": ["ios/Packages/DialedPlatform"],
  "files": [
    { "path": "Sources/DialedDomain/Verdict.swift", "ranges": [[20, 41]] },
  ],
  "testFilter": ["DialedDomainTests"],
  "operators": "default",
  "workers": 2,
  "sandboxRoot": ".guardrails/mutation",
  "timeoutFactor": 1.5,
  "timeoutMs": 5000,
  "buildTimeoutMs": 120000,
  "developerDir": "/Applications/Xcode.app/Contents/Developer",
  "reportPath": ".guardrails/mutation/DialedDomain/report.json",
  "metricsPath": ".guardrails/mutation/ledger.jsonl",
}
```

Required: `packageRoot`, `files` (each `path` relative to the package;
`ranges` absent means the whole file), `sandboxRoot`, `reportPath`.
Defaults: `operators` `"default"`, `workers` 2, `timeoutFactor` 1.5,
`timeoutMs` 5000, `buildTimeoutMs` 120000, no `testFilter` (every test of
the package), no `localDependencies`, no `developerDir` (the environment's),
no `metricsPath` (no row). A request that does not parse is exit 3 with
every problem listed.

Two fields are **not in the plan's contract**:

- `localDependencies`. The plan's sandbox mirrors one package, and a package
  with a `.package(path: "../X")` dependency does not build alone. The
  runner cannot read a manifest (that is `swift-pack/manifest.ts`, outside
  the boundary), so its caller names the directories to mirror with it.
- `testFilter`. The plan's baseline is `swift test --skip-build --filter
<targets>` and does not say where the targets come from; the caller knows
  the manifest, so it names them.

### The sandbox

Per package and worker, at `<sandboxRoot>/<package>/<worker>/`, where
`<package>` is the last segment of `packageRoot` and `<worker>` counts from 0. **Inside it the package sits at its own request-relative path**
(`…/0/ios/Packages/DialedDomain/`), and each local dependency at its, so
the relative paths between them are the repository's. The plan put the
package at the sandbox's top; this is the one change, and it is what makes
local dependencies resolve. The path is stable from run to run, so each
sandbox keeps its warm `.build` (the spike: a warm `.build` cannot be
copied to another path).

Sync is `rsync -a --delete --exclude .build <dir>/ <mirror>/` for the
package and each local dependency, before every run.

### The loop

1. **Generate.** Each file is read from the package (not the sandbox) and
   handed to `generateMutants` with its ranges and the request's operators.
   A file that cannot be read is exit 3. With no mutant to run (none
   generated, or every one `Ignored`), the report is written and nothing is
   built.
2. **Assign by file.** Files with mutants to run are sorted by mutant count,
   largest first (ties by path), and each goes to the worker with the
   fewest mutants so far. No more workers are started than there are such
   files. A file's mutants run in generation order.
3. **Baseline, per worker**, after its sync: `swift build --build-tests`
   (limit `buildTimeoutMs`), then `swift test --skip-build` with a
   `--filter` per `testFilter` entry (limit `buildTimeoutMs` as well: the
   plan gives the baseline test no limit, and a run with none can hang for
   ever). Either failing, or hitting its limit, is **exit 2** for the whole
   run, with the tail of what the tool printed. The test's wall time is
   that worker's `baselineMs`.
4. **Each mutant:** write the mutated file into the sandbox; build (the same
   command and limit); test, limit `baselineMs × timeoutFactor +
timeoutMs`; restore the original text and check the file's SHA-256
   against the original's.

   | what happened                          | status          |
   | -------------------------------------- | --------------- |
   | the build exits non-zero               | `CompileError`  |
   | the build hits `buildTimeoutMs`        | built again (8) |
   | the test exits 0                       | `Survived`      |
   | the test exits non-zero, or by signal  | `Killed`        |
   | the test hits its limit                | `Timeout`       |
   | a disable directive names the operator | `Ignored`       |

   A build that hits its limit is `CompileError` with a `statusReason`
   saying so, not `Timeout`: `Timeout` counts as killed, and a compiler
   that hangs has shown nothing about the tests. Nor is it left a compile
   error: it is built again alone (step 8), and fails the gate if that
   build runs out of time too. A restore whose hash does not match is
   exit 3: every later verdict from that sandbox would be about some
   other source.

5. **After a `Timeout`**, anything still running from that sandbox is
   killed (`pkill -KILL -f` on the worker's sandbox path), in case the
   SIGINT was not enough. Measured: it is enough on 6.3.3.
6. **Workers run at once**; a worker's mutants one after another.
7. **Each timed-out mutant is run once more, alone** (the owner's decision:
   Owner decisions, 22): after every worker has finished, a worker at a
   time, in the sandbox it ran in and under the same limit. It stays
   `Timeout` only if it times out again; otherwise its second verdict
   stands, with the reason the TypeScript gate gives for its own re-test
   (#202). A timeout counts as a kill, and one caused by the machine's load
   would be a mutant the tests miss passing the gate.
8. **Each mutant whose build ran out of time is built once more, alone**
   (the owner's decision: Owner decisions, 23), in the same pass as
   step 7 and under the same limits. A build that finishes is tested, and
   that verdict stands, with the same reason as in step 7. A build that
   runs out of time again leaves the mutant **unbuilt**: `CompileError` by
   status, the nearest the schema has, with the reason
   `swift build --build-tests did not finish in <limit> ms, even when built alone`
   (`unbuiltReason`; `isUnbuilt` knows it). A mutant of step 7 whose build
   runs out of time when re-tested alone gets the same. An unbuilt mutant
   is neither a kill nor a compile error: no test ran against it, and
   dropped from the verdict it would be a green gate over a mutant nobody
   tested. The analyzer fails the gate on it.

### Contract out

- **The report**, at `reportPath`, in the mutation-testing-elements schema:
  `schemaVersion: "1"`, `thresholds: { high: 100, low: 100 }`, and per
  file, keyed `packageRoot/path` (repository-relative, as Stryker's keys
  are): `language: "swift"`, `source`, and `mutants`, each with `id`
  (unique in the report, counting across files), `mutatorName`,
  `replacement`, `location`, `status`, and where there is one
  `statusReason` and `duration` (milliseconds of build and test).
  `NoCoverage` is never written: the runner has no coverage data, so a
  mutant on a line no test runs is `Survived`.
- **The ledger row**, one JSON line appended to `metricsPath`: when, the
  package, files, mutants by status, workers, baseline build and test
  times, total time; the timed-out mutants re-tested (`retested`,
  `rescored`) and those whose build ran out of time built again
  (`rebuilt`, and `rebuiltAgain`, those that ran out of time again). An
  unbuilt mutant is counted as `buildTimeout`, not in `compileError`: the
  compile-error share measures the operators, and it says nothing of
  them. It is what GR-16's tripwires will read (push time; compile-error
  share). A row that cannot be written is said on stderr and fails
  nothing.
- **Exit codes:** 0 a report was written (whatever is in it); 2 a baseline
  failed; 3 anything else (a request that does not parse, a file that
  cannot be read, a sync that failed, a restore that did not verify).

### The analyzer

`swift-mutate` in `swiftAnalyzers`: provider the toolchain, rung `push`,
scope `changed-files`. **Off unless the repository turns it on**
(`DEFAULT_MODES`): when it gates a stack, and whether the coverage floor
then comes off, are the owner's to decide with real timings, so nothing
changes for a stack that says nothing. The floor is untouched here.

For each package a change touches, with a changed Swift file in the stack's
mutation scope:

1. The changed line ranges come from `changedLineRanges` (the diff the
   changed-file list comes from). A file with no entry (new, untracked) is
   mutated whole. Ranges are not widened to enclosing declarations: the
   generator keeps any mutant whose span **intersects** a range, so a
   block mutant around a changed line is already in.
2. The manifest (the run's memoised `dump-package`) gives the package's
   local dependencies, followed through their own manifests, and the test
   targets whose dependencies name a mutated file's target (`testFilter`).
   No such test target means no filter and every test runs.
3. The request is written to
   `<repo>/.guardrails/mutation/<package>/request.json`, the old report
   removed, and `node <cli> swift-mutate --request <file>` run through
   `runUnderLock` at the run's rung with `VerifyOptions.mutationLock`: the
   lock is held around the runner call and nothing else. Packages go one
   after another.
4. Deferred or timed out on the lock: the same two violations Stryker's
   analyzer gives (their builders move out of `verify/index.ts` to a module
   both can import). Exit 0 and a readable report: `parseStrykerJson` over
   it, re-labelled `swift-mutate/survived`, tool `swift-mutate`. No ranges
   are handed to `parseStrykerJson`: its filter is containment (Stryker's
   rule), the generator's is intersection, and this report has no cached
   verdicts to filter out. Each unbuilt mutant of the report (step 8 of the
   loop) is `swift-mutate/build-timeout`, an error at its line, after the
   survivors (decided, Owner decisions, 23): the message quotes the
   runner's reason, names `mutation.buildTimeoutMs`, and names the one way
   past, `// guardrails-mutate:disable-next-line <operator> -- <why>` on
   the line above the mutant, which the diff auditor reports as a
   `mutation-suppress` for the owner to sanction. With it the generator
   marks the mutant `Ignored`, and it is never built. Exit 2:
   `swift-mutate/baseline-failed`, with what the runner said. Anything
   else: `guardrails/analyzer-failed`.

`swift-mutate/` joins the loose prefixes (a surviving mutant is the case
`loose-rules.ts` names first).

### Config

Runner settings are a stack key, `mutation`, parsed in
`packs/swift-stack-keys.ts`:

```jsonc
"mutation": { "operators": "default", "workers": 2, "timeoutFactor": 1.5,
              "timeoutMs": 5000, "buildTimeoutMs": 120000 }
```

The plan had `workers` and the timeouts on the `analyzers` entry. That
block is read as a mode and a rung and reaches no analyzer; every other
Swift setting is on the stack, and two Swift stacks may want different
values. `operators` is `"default"` or a list of operator names; a name
that is not an operator is dropped with a warning.

### `tool-config-escape` for the runner's config (Owner decisions, 10)

In `guardrails.config.json`, an added line under a `mutate`,
`mutateExclude` or `operators` key is a `tool-config-escape`, read the way
the YAML configs are (the last key seen owns the lines after it). Like the
import rules, one line does not say which way it moves the scope, so each
is the owner's to pass. The file was already on the fixer denylist.

### The import counts (Owner decisions, 10 and 21)

A Swift stack declares what its import rules file holds:

```jsonc
"importCounts": { "rules": 6, "names": 19 }
```

`rules` is the number of entries in the file's `forbidden` list. `names` is
every layer's members, plus every name of every rule: one for each of a
rule's keys (`name`, `rule`, `from`, `to`) and one for each of its
`modules`. Both are counted from the raw JSON (a rule the rules parser
rejects is still a rule someone wrote). They are checked beside the
sanction counts (`runVerify`, every rung; and `sanctions-check`), by
reading two files and nothing else:

- a declared count and the file differ, in either direction:
  `guardrails/import-count-drift`, an error filed against
  `guardrails.config.json`, which the fixer scope-lock denies;
- the file holds rules or names and the stack declares no count of them:
  the same error (a count nobody wrote protects nothing);
- no rules file and no count: nothing.

A deleted rule, layer member, module or rule key therefore fails every rung until the
count is lowered, and lowering it is an edit to `guardrails.config.json`,
which is where a sanction is granted and where the developer is asked
first. There is no structural diff: an addition has to raise the count too.

### What `sanctions-check` prints (entry 21)

After the new grants, and like them printed for the reviewer and never
failed on, from the stacks of the config at the merge base and at the head:

- each import count that went **down** (to a lower number, or to not set);
- each change, either way, to what Swift mutation testing covers: a
  stack's `mutate`, `mutateExclude`, or `mutation.operators`.

Stacks are matched by `root`. A repository with no Swift stack prints
nothing more than it did.

### GR-15 open questions

Guesses, each for the owner or the next lane to confirm or change:

1. The package sits at its request-relative path inside the sandbox, and
   local dependencies are mirrored beside it (the plan's sandbox was the
   package alone).
2. `localDependencies` and `testFilter` are request fields the caller
   fills.
3. The baseline test's limit is `buildTimeoutMs`.
4. (Decided, entry 23: a build that hits its limit is built again alone,
   and a mutant whose build hits it twice fails the gate.) A build that
   hits its limit is `CompileError` until it has been built again.
5. Two packages with the same directory name in one repository would share
   a sandbox; nothing prevents it.
6. The test targets of a file are those whose manifest dependencies name
   its target; none means every test.
7. Runner settings live in the stack's `mutation` key, not on the
   `analyzers` entry.
8. Rule ids `swift-mutate/survived` and `swift-mutate/baseline-failed`
   (and, since entry 23, `swift-mutate/build-timeout`); the
   surviving-mutant message is Stryker's ("a test executes this line"),
   which is true while the coverage floor holds and may not be after.
9. `swift-mutate` is off by default, and the coverage floor stays on
   whether or not it runs.
10. The ledger is `<repo>/.guardrails/mutation/ledger.jsonl`, per
    repository; the run is not added to the machine-wide run log.
11. At ci the analyzer mutates the branch's changed lines, as at push;
    whole-scope runs are GR-19's.
12. A count the stack does not declare is held to zero, so a rules file
    with content and no `importCounts` is an error rather than unchecked.
13. `names` counts one for each key of a rule whatever its value, and one
    for each entry of a key that holds a list, so a key this version does
    not know is counted too.
14. In `guardrails.config.json`, a line under an unknown key (the file
    above the hunk could not be read) is **not** flagged, unlike in the
    Swift tools' own configs: it is every repository's config, and most
    have no Swift stack.
15. The runner's directory is kept out of git by a `.gitignore` of its own
    (`*`), written by the analyzer, rather than by a new line in the
    seeded `.gitignore` block.
16. A changed file in the mutation scope but in no package is an error.
17. (Decided, entry 22: a timed-out mutant is re-tested alone.) The re-test
    uses the limit the first baseline set and runs once; a mutant that
    times out twice is killed without a third look.

## Closing silent passes (after GR-15)

A read-only review of the pack at `98c275e` listed inputs that passed a
rung without being checked. Each entry here is one that is now caught, in
the order it was closed, with what was decided on the way. Where an earlier
section says otherwise, this one is the later word.

### Files that skipped every check

- **A file renamed and edited in one change.** The changed-file lists asked
  git for added, copied and modified files; rename detection gives such a
  file the status `R`. The lists, and the line-range diff, now ask for
  renamed files too (`ACMR`). The file's mutation ranges are the lines
  edited since its old name; a file renamed with no edit has no hunk and is
  mutated whole, as any file with no ranges is. This is shared code: a
  renamed TypeScript file was skipped the same way and is now checked.
- **A `stacks` entry the config parser dropped.** One wrong character in
  `pack` or `root` dropped the entry with a line on stderr, and the
  TypeScript stack beside it excludes the Swift root, so no stack gated
  those files. Everything in `RepoConfig.stacks.warnings` (a dropped entry,
  or a dropped key of a kept one: a pin that is not a version turns its
  tool off) is now a `guardrails/stack-malformed` error against
  `guardrails.config.json` at every rung, Stop included, and is no longer
  printed as a warning. **Guess 39:** every such line is an error, including
  the ones whose default is the stricter reading (an `allowlist` entry with
  no version); one rule is easier to hold than a list of which drops matter.

- **A file whose name git prints quoted.** git writes a name with a byte
  above 0x7f (under `core.quotePath`, its default), a quote, a backslash or
  a control character inside double quotes, C-style:
  `"Sources/Core/Caf\303\251.swift"`. Read literally that ends in a quote,
  so no pack called it source and the auditor had no reader for it.
  `unquoteGitPath` (`src/git-path.ts`) reads such a name back, in the
  changed-file lists, in the auditor's `+++` headers and in the line-range
  diff. Shared code again: the same holds for a TypeScript file.

- **A file the mutant generator cannot read.** A source whose brackets do
  not balance gets no mutants, and a file with none was a file with nothing
  to catch. The runner now ends before it builds anything (exit 3, which
  the analyzer reports as `guardrails/analyzer-failed`), naming every such
  file of the request and the two ways past: rewrite the code, or have the
  owner take the file out of the scope. **Guess 40:** the whole package's
  run ends, not that file's share of it; the report's schema has no place
  for "this file was not mutated", and a second channel for one case is
  not worth it.

### The lexer's regex literals

A regex literal the lexer read as code could open a string that was not
there: three double quotes inside one swallowed every directive and escape
below it in the file until the next three, and a `(` inside one unbalanced
the file for the mutant generator. Two shapes were read as code: a bare
`/…/` after any keyword but `return`, and the body of a multi-line
`#/ … /#`. Both are now read as Swift 6.3.3 was measured to read them
(`swiftc -frontend -dump-parse -swift-version 6` over one-line probes):

- **Where a bare regex starts** is a matter of position alone. The `/` is
  not bound on its left (whitespace, the start of the line or one of
  `( [ { , ; :` is before it, or before the run of operator characters
  that is: `!/x/` is a prefix operator and a regex), the literal closes on
  its line, does not start or end in a space or tab, and no `)` in it
  closes a parenthesis opened before it (escapes and `[…]` classes aside).
  The token before it does not matter: after `in`, `case`, `try`, `await`
  it is a regex, and after an operand and a space it is one too, in code
  that then does not compile. A `/` directly after its operand
  (`x!/2/y`, `a/b/c`) is an operator, which the old heuristic read as a
  regex.
- **A multi-line extended regex** opens with `#/` (any number of hashes)
  and nothing but whitespace after it on the line. Every line of its body
  is one `regex` token, to the first `/` followed by the same hashes.
  Swift wants that delimiter at the start of a line and reports any other
  as an error, but ends the literal there all the same, so the lexer does.

**Guess 41:** a target built in the Swift 5 language mode, where a bare
`/…/` is two operators, is read by the Swift 6 rule. A Swift stack
requires mode 6 (`swift-settings`), so such a target is already a finding.

### Loosening keys in a tool's own config

`tool-config-escape` listed the keys that weaken a check, file by file, and
each list was short of what the tool reads. The rule for each file is now
stated the other way round wherever the safe lines are fewer than the
unsafe ones.

- **`.swiftlint.yml`: every added line, but a rule turned on and
  `strict: true`.** A line is left alone only when it is rule names and
  list punctuation under `opt_in_rules` or `analyzer_rules`, or exactly
  `strict: true`. So `strict: false` (every finding a warning, and only an
  error blocks), `only_rules`, `included`, a `child_config` or
  `parent_config`, `lenient`, a baseline and a rule's own settings
  (`force_cast: warning`, whose key is any rule's name and cannot be
  listed) are findings, with `disabled_rules` and `excluded` as before. A
  key in quotes is read as the key it is. Under a rule list, a line that
  holds a quote, a colon, a brace or a tag is a finding: it may say more
  than a rule's name. **Guess 42:** a tightening line outside those two
  lists (a lower `line_length`, a new `custom_rules` entry) is flagged
  like a loosening one and needs the owner's approval, the cost the owner
  accepted for the import rules file (Owner decisions, 10); the seed
  `init` writes holds only lines that pass.
- **`.periphery.yml`: every added line.** Its keys retain declarations,
  exclude files and targets from the index or the report, name the targets
  scanned, or filter results through a baseline; none tightens, and the
  gate passes the flags it needs itself. `report_exclude`,
  `index_exclude`, `exclude_targets` and a key in quotes were unseen while
  only `retain_*` was listed.
- **`.swiftformat`: `--rules` joins `--disable` and `--exclude`.**
  Measured with SwiftFormat 0.64.7 over a one-line file: `--rules indent`
  in a config file keeps only that rule and `--lint` reports nothing. The
  options that would silence a run outright (`--lenient`, `--report`,
  `--reporter`, `--quiet`) are refused in a config file with exit 70,
  which the analyzer reports as a failure. An option is matched up to any
  character that cannot continue its name, so `--disable=all` counts.
- **ast-grep's own files: every added line.** They had no rule at all.
  `sgconfig.yml` (by name, in any directory) says where rules are loaded
  from, and is now on the fixer denylist. A rule file is found by what it
  holds, since where it lives is in `ruleDirs`: a `.yml` or `.yaml` file
  whose post-change text has `id`, `language` and `rule` as top-level keys.
  Its `severity` (the adapter blocks on `error` alone), its `ignores` and
  `files`, and the pattern itself can each turn the rule off. **Guess 43:**
  every added line of a rule file is a finding, so a new rule needs the
  owner's approval line by line, as a new import rule does. A rule file
  that cannot be read at audit time is not known for one. A deleted rule
  file, like any deleted line, adds nothing to see.
- **`guardrails.config.json`: every added line inside `stacks`.** The rule
  held three keys (`mutate`, `mutateExclude`, `operators`), by the owner's
  decision on entry 10. A stack's other keys loosen as surely: `exclude`
  and `debugTargets` take files out of a check, `requiredSettings: []`
  requires nothing, `allowPluginsIn` and `allowlist` approve what
  `spm-lock` refuses, `importRules` points at another file, the runner's
  `buildTimeoutMs` set low makes every mutant one that did not build, a
  `tools` pin that is not a version turns its tool off. The block is now
  followed by its brackets (strings aside, however it is laid out) and
  every added line in it is a finding; the three keys are still flagged
  wherever they stand. With the lines above a hunk unreadable, a hunk that
  does not name `stacks` flags nothing, as before. **Guess 44:** this
  holds a TypeScript stack's entry too (its `exclude` takes files out of
  every TypeScript check). **One exemption, by the owner's decision
  (Owner decisions, 24, 2026-11-29):** a tool pin moved to an exact
  version under a Swift stack's `tools` is not a finding. The line must be
  that one pin and nothing else, `"<tool>": "<major>.<minor>.<patch>"`
  (ASCII digits, no space or escape inside the quotes) with at most a
  comma after it. It must stand directly inside the `tools` of a stack of
  the top-level `stacks`, with that stack's own `"pack": "swift"` above
  it. Such a line says all it does: the tool runs at that version, or the
  run fails on the pin. A range, a tag, `latest`, an empty or non-string
  value, a padded or escaped name or version, a second key on the line,
  the lines that open or close `tools`, and a pin whose stack is of
  another pack or names its pack below `tools` are still findings. A pin
  taken out adds no line, and is the next item's to print.
- **`sanctions-check` prints every changed setting of a Swift stack**,
  under a third heading, beside the lowered counts and the mutation scope:
  a deleted line is invisible to the auditor, and a `tools` pin or a
  `packages` glob taken out loosens by deletion. A stack that is gone, or
  new, is one line (`pack "swift" → not set`).
- **An import rules file under another name.** The rule for the rules
  file went by the name `guardrails-imports.json`, so a stack whose
  `importRules` pointed anywhere else had rules no auditor rule held
  (guess 19, now closed). The gate tells the auditor each stack's
  `importRules` path, and that file is read by the same rule. Not on the
  fixer denylist, which goes by name: no analyzer files a finding against
  the rules file, so no manifest makes it editable.
- **Xcode build settings, however they are written.** `project.yml` was
  held to `SWIFT_TREAT_WARNINGS_AS_ERRORS: NO` in that one spelling. The
  setting is now a finding unless its value is plainly `YES` or `true`
  (so `false`, `no`, `off`, a quoted `"NO"`, a quoted key and a value on
  the next line all count), with `GCC_TREAT_WARNINGS_AS_ERRORS` beside it;
  `SWIFT_SUPPRESS_WARNINGS` and `GCC_WARN_INHIBIT_ALL_WARNINGS` are
  findings unless plainly off; and `SWIFT_VERSION` below 6 is one. An
  `.xcconfig` file had no rule and is read by the same rows (`KEY = value`,
  `//` comments). Not closed: a spec that XcodeGen `include`s under another
  name, and the semantic half (what the generated project's settings come
  to), which belongs with the app-target build adapter.

### The rest

- **`unsafeFlags` of the linker and the C compilers.** The manifest reader
  kept a target's Swift settings and dropped the rest, so
  `linkerSettings: [.unsafeFlags(…)]` and `cSettings: [.unsafeFlags(["-w"])]`
  reached no rule. `dump-package` (6.3.3, recorded) writes them as the
  same kind under the tool `linker`, `c` or `cxx`; each is now kept under
  its tool's name (`linker.unsafeFlags(-Xlinker …)`) and is
  `spm-lock/unsafe-flags` like Swift's own. The other settings of those
  tools are still left out: they are not Swift's to judge.
- **The package's own language modes.** `swiftLanguageModes: [.v5]` on
  the `Package(…)` call drops every target that names no mode to Swift 5,
  and `swift-settings` went on reading the tools version and reported 6.
  `dump-package` (recorded) writes the list as `swiftLanguageVersions`,
  strings, `null` when unset. A target's mode is now its own setting, else
  the newest of the package's list (the one SwiftPM builds in), else the
  tools version's default. The auditor's manifest row flags an added
  `swiftLanguageModes:` or `swiftLanguageVersions:` line too, whatever it
  lists: one line may not hold the whole list.
- **Conditional compilation, read by its whole condition.** The row
  matched `false`, `canImport` and a `…TEST` flag directly after `#if`.
  `#elseif false`, `#if !true`, `#if (false)` and a flag nobody sets
  (`#if NEVER`) compile a block out as surely and passed. An `#if` or
  `#elseif` is now a `compile-escape` when anything is left of its
  condition once its platform checks (`os`, `arch`, `targetEnvironment`,
  `swift`, `compiler`, `hasFeature`, `hasAttribute`) and `DEBUG` are
  taken out: a literal, any flag, `canImport`. `DEBUG` keeps its own row,
  now wherever it stands in the condition and in `#elseif`, with the
  debug-target exemption. **Not closed, by choice:** a platform check is
  taken at its word. `#if os(Windows)` in an iOS target is dead code too,
  and the auditor does not know what platforms a target is built for.
- **A runner command that could not be started.** A `swift test` that
  never started (no process to be had) came back as an exit of 1, which
  is what a test run that caught the mutant looks like: `Killed`. A build
  that never started was `CompileError`. The runner's spawn result now
  carries `spawnFailed`, and the one function every `swift` command goes
  through throws on it, so the run ends with exit 3 and no report.
- **The coverage floor, for a target outside `Sources/`.** The floor
  looked for a package's files under `Sources/` and named a file's target
  by its directory there, so `.target(name: "Core", path: "Lib/Core")`
  had no files and was never missed from a coverage report: a whole
  target in the mutation scope with no tests passed. The floor now takes
  each target's directory from the manifest (`sourcesOf`: its `path`, else
  SwiftPM's default), looks for files there, and names a file's target by
  the directory that holds it. Held to it: `regular`, `executable` and
  `macro` targets. It costs the `swift-test` analyzer one `dump-package`
  per package, shared with the other analyzers of the run.
- **Tests switched off in other ways.** Four shapes passed. A test
  directory not named `…Tests`: a file of tests is now one under a
  segment that ends in `Tests`, `Test`, `Specs` or `Spec` (a capital
  starts the word, so `Contest` is not one) or is one of those words in
  lowercase. `.disabled(…)` or `.enabled(if:)` on the line of its `@Test`
  or `@Suite` is a `skipped-test` wherever the file is (entry 12's scope
  still holds for the trait on a line of its own, where it may be
  SwiftUI's). In a file of tests, an XCTest method renamed out of the
  `test` prefix (`xtestLogin`, `_testLogin`, `disabled_test…`, `skipTest…`)
  and an override of `invokeTest`, `defaultTestSuite` or `testInvocations`
  are `skipped-test`. `@available(<platform>, unavailable)` is an
  `availability-hide`, as `@available(*, unavailable)` was. **Not closed,
  by choice:** `@available(macOS 99, *)` skips a test too, and a version
  says nothing without the target's deployment version; and a test
  target under a directory of any other name is still read as app code
  (entry 12: the real test targets, from `dump-package`, are the answer).
- **A registry dependency.** `.package(id: "acme.blob", from: "1.0.0")`
  is written by `dump-package` (recorded) under `registry`, in the shape
  of a source-control one with no location, and the manifest reader took
  only `sourceControl`. With no `Package.resolved` committed the package
  then had no remote dependency at all: no `not-exact`, no
  `not-allowlisted`, no `unresolved`. It is now read as a remote
  dependency with an empty location. The review held this one uncertain,
  since a build writes a `Package.resolved` that the rule then reads; the
  manifest half is closed either way. Not run: a resolution against a
  real registry.
- **Arguments the generator never mutated.** Every token inside the
  parentheses of any `@name(…)` or `#name(…)` was passed over, on the
  ground that a change there does not compile or tests nothing. That
  holds for the compiler's own (`@available`, `@objc`, `#available`,
  `#selector`) and not for a property wrapper or a macro, whose arguments
  are bounds, defaults and expressions: `@Clamped(0...100) var volume`
  had no mutant, and a changed line made only of such arguments passed.
  Passed over now: after `@`, a lowercase or underscored name; after `#`,
  a listed directive; and `Preview`, `Test` and `Suite` by name.
  **Guess 45:** the lowercase rule for `@`. A capitalised attribute whose
  arguments are not behaviour (`@Environment(\.dismiss)`) is mutated
  where an operator applies; such a mutant that does not compile costs a
  build, and one that survives is a finding to answer.
- **A change to a package file that is not Swift.** A stack's analyzers
  were handed the changed files its pack calls source or config, which
  for Swift is `.swift` and the named configs. A change to a C shim, a
  header or a resource alone was therefore an empty change set: no build
  and no test at any rung, ci included. A pack may now name build inputs
  (`isBuildInput`), and the Swift pack names every file of the stack but
  plain documentation (`.md`, `.markdown`, `.txt`). The linters still get
  only the `.swift` files, autofix still goes by `isSourceFile`, and a
  file in no package builds nothing. **Guess 46:** by extension rather
  than by the manifest's target directories, so a stray non-Swift file
  under a package costs that package a build and a test run.
- **A local path dependency.** `spm-lock` and `swift-settings` read the
  packages a change touched (and at ci the configured ones). A package
  reached only by `.package(path:)`, unchanged or outside the stack's
  root, was built into the product and read by neither: its binary
  target, plugin or loosened settings passed. Both now follow each
  covered package's local dependencies, theirs included, each read once.
  One outside the repository is `spm-lock/outside-repository`, an error:
  no gate here can read it.

### Left open, and why

- **A mutant whose build runs out of time was `CompileError`, with no
  second look: since closed** (Owner decisions, 23, the owner,
  2026-11-29). Under load, a slow build of a mutant in a widely imported
  file was dropped from the verdict the way a mutant that does not compile
  is. The config half was closed first (a lowered `buildTimeoutMs` is a
  finding and is printed by `sanctions-check`). The rest is now built: the
  mutant is built again alone, and a second timeout is
  `swift-mutate/build-timeout`, a failed gate, rather than dropped (the
  loop's step 8).
- **`#if os(Windows)` and `@available(macOS 99, *)`**: named above, each
  under its own entry. Both need what the auditor does not have, a
  target's platforms and deployment versions.
- **A deleted rule file, config line or stack** adds no line. The stack
  half is printed by `sanctions-check`; a deleted ast-grep rule file or
  SwiftLint `opt_in_rules` entry is not seen anywhere.

## `swift-dupes` — the Swift duplication analyzer

Owner decisions, 6, decided by the owner on 2026-11-27: the tool is
jscpd; it is an exact-pinned npm peer that runs outside the
developer-directory check; its four config locations are watched by the
diff auditor and the gate passes no `--config`.

### What jscpd 5.4.3 was measured to do

Every line here was run on this machine against the pinned version before
the rule that depends on it was written, and `test/drift/swift-dupes-runner.test.ts`
runs each again through the real tool on every `npm test`.

- **The report is a file.** `-r json -o <dir> --report-name dupes` writes
  `<dir>/dupes.json`: `{ duplicates: [{ kind, lines, firstFile: { name,
start, end }, secondFile: { … }, … }] }`. What it prints is a banner and
  a timing, and is not read. With no `--exit-code` it exits 0 with or
  without clones. A path that does not exist exits 1 and writes no report.
- **It reports pairs, not groups.** Four copies of one function come back
  as three pairs off the first, and a pair the others imply is left out
  (the copy and the renamed copy of one original are each paired with the
  original, not with each other). The adapter joins pairs that share a
  fragment into one group so every member is named.
- **`-a` gives each file's canonical absolute path**, however the file was
  named on the command line. Without it a file argument comes back as its
  bare name, and two `View.swift` files read the same.
- **Only `--similarity` finds a renamed copy** (reported as `similar`,
  with the share of structure the two have in common). It compares whole
  functions and leaves out a file whose name ends in `Tests`; an exact
  copy in a test file is still found by the token pass.
- **The token pass can be blinded.** It reads the body of a multi-line
  string as code, so a `/*` in one opens a comment and hides what follows;
  `--similarity`, which parses the file, still finds the copy. In the
  default mode a few comment lines put into a copy hide it; `--mode weak`
  drops comments first.
- **A file named on the command line is scanned whatever an ignore file
  says** (`.ignore`, `.gitignore`), where a directory argument is walked
  through them.
- **The marker is a substring of the line.** A line that contains
  `jscpd:ignore-start` opens a region no clone is reported in, to the line
  that contains `jscpd:ignore-end` or the end of the file. It is honoured
  in a comment of any kind, after other words, inside another word, in a
  string literal, in the body of a multi-line string, and as compiled
  code: `mark(jscpd:ignore-start)` is a call with a labelled argument that
  subtracts two names. `JSCPD:IGNORE-START`, `jscpd: ignore-start`,
  `jscpd:ignore`, `cpd-disable` and `CPD-OFF` do nothing.
- **Config is read from the working directory only**, the first found of
  `.jscpd.json`, `.config/jscpd.json`, `.config/.jscpd.json` and the
  `jscpd` key of `package.json`. A file of another name, one in a
  directory below or above, and one that does not parse are not read. A
  flag on the command line wins over the same key in a config; `ignore`,
  `maxSize`, `maxLines`, `pattern`, `formatsExts` and `kind` have no flag
  in the gate's command and each emptied the report from a config.
  `exitCode` and `threshold` in a config make a run with clones exit
  non-zero, which the gate reads as a failed run.

### The run

`swift-dupes` is a commit-rung analyzer over the changed Swift files, as
the TypeScript `dupes` is. It needs a changed `.swift` file to run. From
the stack root:

```
jscpd --no-tips --format swift --mode weak --min-tokens 70 --min-lines 5
      --similarity=0.85 --no-gitignore -a -r json -o <temporary directory>
      --report-name dupes <every Swift file of the stack>
```

- **The files are named one by one**: what `git ls-files --cached --others
--exclude-standard -- <stack root>/*.swift` lists (asked from the
  repository root, as every git command here is: inside a hook git is told
  where its directory is and takes the working directory for the top of
  the work tree), is still on disk (a deleted file is listed until its deletion is staged,
  and one missing path costs the whole report), is the stack's own (not
  under its `exclude`), is not a package manifest (`Package.swift`, or a
  version-specific `Package@swift-6.0.swift`: two manifests are near
  copies of each other by nature), and matches none of the stack's
  `dupesExclude` globs. Naming files is what keeps `.ignore`,
  `.gitignore` and `.git/info/exclude` from taking one out of the scan.
- **The whole stack is scanned and the change decides what is reported**:
  a group is kept when one of its members is a changed file, and then
  every member is a violation that names the others, as `fallow-adapter`
  does and for its reasons. jscpd's own `--changed` reads git itself and
  writes a baseline into the repository.
- **The report is the verdict, whatever the exit code.** A scan that was
  killed, or left no report that reads as one, is
  `guardrails/analyzer-failed`, at exit 0 too. A scan that exits non-zero
  and leaves a report is judged by the report: a `threshold` or `exitCode`
  in the repository's own jscpd config does that, and the report is as
  complete as any other. The report is written to a temporary directory
  made for the run and removed after it, so one from an earlier run is
  never read.
- The rule id is `jscpd/code-duplication`, never fixable, and loose (the
  `jscpd/` family in `loose-rules.ts`): the cheapest green edit to a clone
  is rarely the right one.
- `--ignore-literals` is never passed: with it a table of rows is a clone
  of itself. `--semantic` is never passed: it downloads a model.

### The pin, and why it is not a `tools` pin

jscpd is the one Swift-pack tool that is an npm package, so it is declared
the way the TypeScript pack's tools are: the repository's `package.json`
names it. guardrails-core names it as an optional peer at **one exact
version**, and the analyzer holds what `jscpd --version` prints to that
same version (`JSCPD_VERSION`; a test holds the two and this repository's
own `devDependencies` together). Any other version is
`guardrails/analyzer-failed`.

The pin is guardrails-core's and not the stack's, unlike SwiftLint's,
because the auditor's rule is the tool's behaviour: which spellings of the
marker suppress, and which files are config, were measured at this
version, and the 5.x line has changed how markers are found. A stack that
moved the pin on its own would be gated by a tool whose escapes the
auditor had not been shown.

It runs **without the developer-directory check**: it reads text and needs
no Xcode, so a Linux machine, or a Mac whose Xcode is missing, still gets
the check. Every other Swift tool stays behind that check.

**Guess 47:** the default is `off`, like `dupes` and `swift-mutate`, and
not `auto-if-declared`. jscpd reads 224 languages, so a repository that
installed it for its JavaScript has not asked for a Swift gate, and one at
another version would be blocked by the pin. `"swift-dupes": "auto"` or
`"required"` in `analyzers` turns it on.

**Guess 48:** `dupesExclude` is a new stack key, a list of repo-relative
globs taken out of the scan, for generated Swift that is checked in. The
stack's `exclude` would also do it, and takes the file out of every other
check too.

**Guess 49:** the thresholds (70 tokens, 5 lines, 0.85) are not
configurable. They were chosen on a made-up corpus; a real app's SwiftUI
views are the first real measurement, and a key to move them would be one
more thing to audit.

### What the auditor holds

- **`dupes-ignore`**, a Swift row of a new class, `raw`: the pattern is
  tested against the whole added line, not against its comments or its
  code, because the tool honours the marker in a string and as code. Both
  `jscpd:ignore-start` and `jscpd:ignore-end` are findings (the second
  hides its own line).
- **`tool-config-escape`** for the four config locations, every added
  line: `.jscpd.json`, `.config/jscpd.json`, `.config/.jscpd.json`, and
  in `package.json` the lines of its top-level `jscpd` value (followed
  bracket by bracket from the top of the file, so a key of that name
  deeper in it is another thing). `"jscpd": "5.4.3"` under
  `devDependencies` is a version, not a config, and is not flagged.
  Nothing in a jscpd config can make the gate's run stricter, since the
  flags it passes win.
- **The gate holds those four only under a Swift stack's root**, which is
  where the scan is run and so the only place jscpd reads them from: the
  gate tells the auditor the stacks (`jscpdConfigFilesOf`). A repository
  with no Swift stack has none, so a TypeScript repository that uses jscpd
  for itself sees no change. **Guess 50:** a caller that does not know the
  stacks (`guardrails audit`, `guardrails sanction`, and the re-derived
  count of a sanction) goes by name instead and over-matches: `audit` can
  print a line of a jscpd config the gate would pass. Those callers do not
  know a stack's `debugTargets` or `importRules` either.
- The two file names are on the fixer denylist; `package.json` already is.
- `dupesExclude` is inside `stacks`, where every added line is already a
  finding, and `sanctions-check` prints a change to it.

### Not covered

- A real app's noise rate at these settings is unknown until there is an
  app. A renamed copy inside a test file is not found (the tool skips test
  files in that pass), and neither is a copied part of a function body
  that is shorter than the token floor.
- The command line names every Swift file of the stack. A stack with
  enough files to pass the operating system's limit on arguments fails the
  run as a tool that could not start; it does not pass.
- A config in the user's home directory, and the global git excludes
  file, were not tried.

### What was run, and what was not

- Each commit's own suites, lint, typecheck, format, knip and
  dependency-cruiser. The live guard: 35 cases against the real jscpd
  5.4.3 on macOS, 5 seconds.
- By hand, through the built CLI in a scratch repository: `verify` with
  no jscpd installed (`guardrails/analyzer-missing`, with the npm
  command), with it (both sides of a copy), and the commit gate over a
  staged marker and a staged `jscpd` value in `package.json` (both
  flagged).
- **Not run:** the whole suite, the parity goldens, and mutation testing
  over any of these commits (every commit gate deferred it). The Linux
  binary of jscpd has not run: the live guard is in the default suite, so
  CI's first run of it is that. `check:graph` has not run; `fallow
dead-code` by hand reports one finding that is not this work's, the
  export name `RETESTED_REASON` in two files.

## GR-10 — `swift-app-build`, the app-target build

The Swift pack builds packages (`swift-build`). An app target is not in a
package: its files are built by nobody until this analyzer, and code under
`#if os(iOS)` in a package is compiled for the first time here. The stack
names an XcodeGen spec and a scheme; the gate generates the project and
builds the scheme for a generic iOS device, with no simulator and no
signing.

### What the tools were measured to do

Measured on this machine with Xcode 26.6 (17F113), XcodeGen 2.49.0 and
xcbeautify 3.2.1, over a one-file SwiftUI app, alone and with a local
package. This is the first project XcodeGen 2.49.0 has generated here.

XcodeGen:

- `xcodegen generate --spec <file>` writes `<name>.xcodeproj` beside the
  spec, in about 20 ms, and prints `Created project at <path>` as its last
  line. With `--quiet` it prints nothing.
- **A generated project is a list of files.** A source file added after the
  last generation is not in it: the stale project built clean, exit 0, with
  a type error sitting in the new file. A project that is on disk is
  therefore never trusted.
- `--project <dir>` writes the project elsewhere, and `<dir>` must exist
  (a Cocoa "file doesn't exist" error otherwise). Source groups are then
  written relative (`../../ios/App`), but a local package's
  `XCLocalSwiftPackageReference` keeps `relativePath = Packages/Core`,
  which is wrong from there; the build found the package only through its
  folder reference. `SRCROOT` and `PROJECT_DIR` move with the project too.
- A YAML `false` for a build setting is written `NO`
  (`SWIFT_TREAT_WARNINGS_AS_ERRORS: false` becomes `= NO;`): what the
  auditor's rule for `project.yml` assumed from the documentation holds.
- A spec it refuses exits 1 with one message: `Parsing project spec
failed: …` (an unknown target type; a YAML error, with its excerpt),
  `Spec validation error: …` (a source directory that is not there), `No
project spec found at …`.

`xcodebuild build -project … -scheme … -destination generic/platform=iOS
CODE_SIGNING_ALLOWED=NO`:

- Clean, cold, the one-file app: 5.8 s and 74 MB of derived data. Exit 0;
  exit 65 for a failed build and for a scheme the project does not have.
- A compiler diagnostic is on stdout as `<path>:<line>:<col>: error: …`
  among some 350 lines of command lines; `** BUILD FAILED **` and the
  failed commands are on stderr. An error stops the build before later
  warnings are printed, as with SwiftPM.
- **A clean build prints warnings that are in no file**: the app-intents
  metadata processor's, and for a minimal app two about orientations and a
  launch screen. A failed link adds the linker's own.
- A link failure has no located line at all: `Undefined symbols for
architecture arm64:` and the symbol on the lines after it.
- A scheme that is not there is `xcodebuild: error: The project named …
does not contain a scheme named …` on stderr, and nothing is built.
- With a local package, Xcode writes `.swiftpm/xcode/` inside the
  package's directory.
- Without `-derivedDataPath`, derived data goes to
  `~/Library/Developer/Xcode/DerivedData/<name>-<hash of the project's
path>`: one directory per checkout, shared with the Xcode a developer has
  open, and left behind when the checkout is deleted.

The result bundle (`-resultBundlePath <new path>`, then `xcrun
xcresulttool get build-results --path <bundle>`):

- One JSON document, whose schema `--schema` prints: `status`, and
  `errors`, `warnings` and `analyzerWarnings`, each a list of issues with
  an `issueType`, a `message` and, when the issue is somewhere, a
  `sourceURL`.
- `status` is `succeeded` or `failed`; `notRequested` when nothing was
  built (the missing scheme), with one error, `xcodebuild encountered an
error (65)`, that says less than stderr does.
- A located issue's `sourceURL` is
  `file://<path>#…&StartingLineNumber=<n>&…`, and **`n` counts from zero**
  (line 3 is `StartingLineNumber=2`). The fragment also holds a timestamp.
- A link failure is one error, `Undefined symbol: _name`, whose
  `sourceURL` is the generated project, with no line.
- The warnings that are in no file have no `sourceURL`.
- A warning under warnings-as-errors is in `errors`, with its group as the
  `issueType` (`No-usage`); a compiler error's is `Swift Compiler Error`.
- A bundle that is not there: exit 64 and a usage message.

xcbeautify reads the build log from a pipe and exits 0 whatever
`xcodebuild` exited with. It prints the located diagnostics and nothing the
bundle lacks.

### Config

One key, on a Swift stack:

```jsonc
"app": { "xcodegen": "ios/project.yml", "scheme": "DemoApp" }
```

`xcodegen` is the spec, repo-relative; `scheme` is what is built. Both are
needed: an `app` with either missing or blank is dropped and named, like
any other stack key of the wrong shape. A stack has one app.

`swift-app-build`'s provider is `xcodegen`, and a stack declares it by
setting `app`, pin or no pin. So an `app` whose stack does not pin
`xcodegen` in `tools` is told so (the unpinned-tool error) instead of
building nothing in silence. A stack that pins `xcodegen` and has no `app`
builds nothing and says nothing.

A change to `app` is printed by `sanctions-check` with the stack's other
settings, and any added line inside `stacks` is already a finding.

### The run

| analyzer          | provider   | rung | scope         |
| ----------------- | ---------- | ---- | ------------- |
| `swift-app-build` | `xcodegen` | push | whole-project |

Whole-project with the Swift stack's default trigger is the programme's
rule: at push when a build input of the stack changed, at ci always. It is
inside `analyzer(…)`, so it is behind the stack's Xcode and held to the
`xcodegen` pin. Three spawns, each from the stack root with `DEVELOPER_DIR`
set:

1. `xcodegen generate --spec <spec, absolute>`. Every run, in place:
   the project lands where a developer's own `xcodegen generate` puts it,
   so `SRCROOT`, the package references and every path in a script phase
   are the ones the developer builds with. Where it landed is read from
   `Created project at`.
2. `xcodebuild build -project <that> -scheme <scheme> -destination
generic/platform=iOS -derivedDataPath <stack
root>/.build/guardrails-app-build/DerivedData -resultBundlePath
<scratch>/build.xcresult CODE_SIGNING_ALLOWED=NO`. The bundle is written
   to a directory lent by the scratch seam, which is gone afterwards.
3. `xcrun xcresulttool get build-results --path <scratch>/build.xcresult
--compact`.

The derived data is kept between runs, so a second push is an incremental
build. It is under a `.build` directory because every reader of this pack
already takes `.build` as not the consumer's: a diagnostic inside it is
dropped, and the duplication scan leaves it out, which matters because
Xcode checks remote packages out under the derived data. A `.gitignore`
holding `*` is written beside it, as the mutation runner writes its own.

### Reading the verdict

`parseBuildResults(json, roots, spec)` answers the violations of a report,
or nothing when the text is not the report of a build that ran to a
verdict (not JSON, a list that is not issues, a `status` that is neither
`succeeded` nor `failed`):

- An issue is **located** when its `sourceURL` is a `file:` URL inside
  the repository, not under `.build`, and not at or inside a `.xcodeproj`
  or `.xcworkspace` (a link failure is reported against the generated
  project). Its line is `StartingLineNumber` plus one, when that is a
  whole number.
- Every entry of `errors` is a violation: at its file when located, at the
  spec otherwise (the link failure, a duplicate output, anything Xcode
  reports against the project).
- A located entry of `warnings` or `analyzerWarnings` is a violation and
  blocks, as a compiler warning does in `swift-build`. One that is in no
  file is dropped.
- The rule id is `swift-app-build/` and the issue type in lower case with
  each run of other characters a hyphen: `swift-app-build/swift-compiler-error`,
  `swift-app-build/no-usage`, `swift-app-build/error`.
- An issue the build raises twice (the same place and message) is
  reported once.

What a run comes to:

| what happened                                               | reported                                                                         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| a tool cannot be started                                    | nothing here: the orchestrator reports it missing                                |
| XcodeGen exits non-zero                                     | `swift-app-build/project-spec` at the spec, with what XcodeGen said              |
| XcodeGen exits 0 and names no project                       | `guardrails/analyzer-failed` at the spec                                         |
| XcodeGen or `xcodebuild` is killed                          | `guardrails/analyzer-failed` (killed); nothing after it is run                   |
| the report gives no verdict, after a build that exited 0    | `guardrails/analyzer-failed`, with what `xcresulttool` said or how it was killed |
| the report gives no verdict, after a build that exited else | `guardrails/analyzer-failed`, with what `xcodebuild` said (the missing scheme)   |
| the report gives a verdict                                  | its violations                                                                   |
| `xcodebuild` non-zero and a verdict with no violation       | `guardrails/analyzer-failed`, with what `xcodebuild` said                        |

A `notRequested` report's own error is not taken: stderr names the scheme,
the report does not.

### As built

- `swift-pack/app-build-adapter.ts` reads XcodeGen's line and the report;
  `swift-pack/swift-app-build-analyzer.ts` is the three spawns;
  `runAppBuild` in `analyzers.ts` is the table's entry, placed before
  `swift-mutate` so the build is not behind the machine's lock.
- The `.gitignore` is written through the seam the mutation analyzer
  writes its request through (`MutationSeams.writeFile`), which is now
  what any analyzer that writes into the repository uses.
- The recording harness runs a scenario's `setup` commands before the one
  it records and keeps how each exited (`setupExitCodes`, one string): an
  `app-build-*` scenario generates and builds, and records what
  `xcresulttool` printed. A build log is not recorded; nothing reads one.
- Ten recordings: `xcodegen-generate`, `xcodegen-unknown-target-type`,
  `xcodegen-missing-sources`, `xcodebuild-no-scheme`, and `app-build-`
  `clean`, `type-error`, `warning`, `package-error`, `link-error` and
  `no-scheme`.

### Not covered

- **The generated project's settings.** The auditor reads `project.yml`
  and `.xcconfig` text for a loosened setting. What the project's settings
  come to (`xcodebuild -showBuildSettings -json`), held to
  `requiredSettings` as `swift-settings` holds a package's, is not built:
  `requiredSettings` is spelt in SwiftPM's terms and each needs a mapping
  to a build setting. A spec that `include`s another under a name the
  auditor does not know is not followed either.
- **Which versions Xcode resolves.** The project is not committed, so
  neither is its `Package.resolved`; a remote package of the app target
  resolves inside its manifest's range on every cold build. `spm-lock`
  holds each package's own manifest to exact pins, which is what stands
  between that and a moving version.
- Macro and plugin validation: neither `-skipMacroValidation` nor
  `-skipPackagePluginValidation` is passed, so a project that needs one
  fails with Xcode's own message. Not measured.
- The Release configuration, archives, and anything about the built
  bundle (GR-20).

### What was run, and what was not

- **Run:** every suite a commit touched. The parity goldens with the
  upgrade-notes, gate, auditor and scaffold suites (19 files, 1,452
  tests): no golden changed. The live suite, whole, against Xcode 26.6
  and the pinned tools at `6f96b0e`: **84 passed, 154 s** (71 before, ten
  new scenarios, three cases of the analyzer through the registered
  pack). Lint, typecheck, format, knip, dependency-cruiser and the
  duplication scan over the whole repository.
- **Mutation testing:** the commit gate of the analyzer's commit
  (`6f96b0e`) ran it over that commit's lines, found three survivors and
  one over-complex function, and passed once they were fixed (two
  timed-out mutants re-tested alone, both re-scored). The gate of the
  `app` key's commit (`1edaa04`) deferred it: the lock was busy.
- **Not run:** the whole suite, and the push rung over these commits.
  The Linux half of CI has not seen the new recordings; they are read
  with no toolchain, like the others. `check:graph` has not run.
- **Never run over a real app.** The fixture is one SwiftUI file, alone
  and with a one-file local package. No timing from a real app exists, no
  remote package has been resolved through it, and no macro or plugin has
  met it.

### GR-10 open questions

Guesses, numbered on from the handoff's list:

51. The verdict is read from the result bundle, not the build log. The
    bundle has a schema and holds the errors the log has no located line
    for.
52. xcbeautify is on nobody's path. Its pin stays in the live suite and no
    analyzer reads it; a stack need not pin it.
53. The project is generated in place on every run, over whatever is
    there. A repository that commits its generated project will see it
    rewritten when it is stale.
54. Derived data lives under `<stack root>/.build/guardrails-app-build/`
    and the gate never deletes it. It is the size of a build, per checkout.
55. `CODE_SIGNING_ALLOWED=NO` is the only build setting passed, and the
    scheme's own configuration is built (Debug, for a scheme XcodeGen
    makes).
56. A warning located in the repository blocks; one in no file is dropped.
57. An error in no file is filed against the spec.
58. The rule ids above; none is loose.
59. Setting `app` declares the analyzer, so `app` without an `xcodegen`
    pin is an error.
60. One app per stack.
61. No lock and no time limit: the build is one process, and the push
    rung's mutation run takes the lock after it.

## Handoff from the macOS lane (branch `sprint/swift-pack-2`)

### After GR-10: read this first

Written by the sixth session on the branch, which built GR-10 ("GR-10 —
`swift-app-build`, the app-target build", above) and stopped there.
**Every package the lane was given is built.** Nothing is pushed.

**Where it stands.** Four commits after `7700ef8`: the design
(`6efb398`), the `app` stack key (`1edaa04`), the analyzer with its
adapter, recordings and live cases (`6f96b0e`), and this handoff. What was
and was not run is in the GR-10 section; in short, the live suite is
green at 84, no parity golden changed, and neither the whole suite nor
the push rung has run over these four.

**What is left, none of it this lane's to start:**

- The push rung and the whole suite over steps 1 to 4, from a clean
  clone, which the coordinator runs.
- The owner's release-call items: Owner decisions, 23 and 24, and
  the numbered guesses (39 to 61).
- The app's settings held to `requiredSettings`, and a spec that
  `include`s another: "Not covered" in the GR-10 section, with what a
  design would need.
- A `--stack=swift` gate job in CI, and the first run of `swift-live` on
  a real runner. The CI installer (`scripts/ci-swift-tools.sh`) already
  installs XcodeGen at its pin. **The live suite now needs an iOS SDK on
  the runner** (the app scenarios build for a generic iOS device), and
  whether the hosted `macos-26` image's Xcode has one was not checked.

**What the next change will meet:**

- A recorded scenario may have `setup` commands. A scenario that needs a
  project generated or built first uses them, and records the command
  whose output an adapter reads.
- `MutationSeams.writeFile` is what any analyzer writes into the
  repository through; the app build writes its `.gitignore` with it.
- An analyzer that is whole-project and not at the commit rung is in the
  list of `test/swift-pack/manifest-analyzers.test.ts`.
- A stack declares `xcodegen` by naming an `app` (`packs/swift.ts`).

**Traps met here:**

- **Prettier re-wraps a recording's JSON list**, and a re-recording then
  differs for no reason. Keep a recorded list as one string
  (`setupExitCodes`, as `command` already was).
- **The same seven-line opening in two functions is a duplication
  finding** once what precedes it also matches. The fix that held was a
  helper that takes the rest of the function (`fromObject` in
  `swift-stack-keys.ts`).
- **A `catch` that returns what the code after it would return anyway is
  an equivalent mutant.** Use `parseJsonText`, whose own tests kill it.
- **XcodeGen prints a path without `/private`** whatever form it was
  given, as SwiftLint does; `rootForms` already covers it.
- The live suite's last `mutate` case starts the built CLI: `npm run
build` before it, as before.

### For the session that takes GR-10: the handoff before it

Written by the fifth session on the branch, which built `swift-dupes`
("`swift-dupes` — the Swift duplication analyzer", above) and stopped
there. **GR-10 is not started.** Its starting point is unchanged: "Where
GR-15 stands, and where GR-10 starts", below, and the earlier handoffs
that follow this one.

**Where it stands.** Eight commits after `8593af7`: the design, the
adapter, the auditor's `dupes-ignore` row, the config rule, the
`dupesExclude` key, the analyzer with its pin and live guard, the config
rule scoped to Swift stack roots, and this handoff. Nothing is pushed.

**Not proven:** see "What was run, and what was not", above. The push
rung over these commits has not run, and neither has the whole suite.
The previous session's rung (`--base=97b424a`) is the coordinator's to
run; these commits sit on top of it and can be one more rung
(`--base=8593af7`) or part of the same one.

**What the next package will meet:**

- `swiftAnalyzers(seams, mutation, scratch)` takes a third argument: where
  an analyzer that writes its report to a file is lent a directory.
  GR-10's build log or result bundle can use it.
- An analyzer that needs no Xcode is built outside `analyzer(…)`
  (`dupesAnalyzer`). GR-10's is a toolchain tool and belongs inside it.
- `toolConfigAuditor(file, above, source, known)` takes a fourth
  argument, what the caller knows of the stacks; a rule that should hold
  only under a Swift stack's root is told through it, as jscpd's is.
- A test that runs every analyzer of the table for a stack with no Xcode
  leaves `swift-dupes` out, by name.
- jscpd is a root `devDependency` at the exact pin, an optional peer of
  `guardrails-core` at the same version, and `JSCPD_VERSION` in
  `swift-pack/tool-versions.ts`: three places, held together by
  `test/peer-dependencies.test.ts`. A bump re-runs the live guard, which
  is the point of it.

**Traps met here:**

- **A scratch repository's git commands need a literal path**: the
  commit hook refuses a `cd "$VAR" && git …` it cannot place.
- **A fallback to an empty list fed to a loop is an equivalent mutant**
  (`for (… of before ?? [])`): guard the loop instead.
- **A rule that goes by file name reaches every repository.** Ask whether
  a TypeScript consumer has a file of that name before writing one; the
  first version of the jscpd config rule flagged a TypeScript repository's
  own jscpd config.
- The built CLI refuses to run from outside the repository it gates: copy
  `dist` and `package.json` into the scratch repository's
  `node_modules/guardrails-core`.

### The handoff after the silent passes (the fourth session)

Written by the fourth session on the branch, which closed the silent passes
a read-only review found ("Closing silent passes", above) and stopped
there. The Swift duplication analyzer and GR-10 are not started.

**Where it stands.** The last code is `34e1390`: 24 commits after
`97b424a`, one per thing now caught, each with its test, and one for the
live suite's fixture. Lint, typecheck,
format, dependency-cruiser and knip are clean over the whole repository at
that commit, and every suite a commit touched passed when it was made.
The live suite passes against Xcode 26.6 and the pinned tools at that
commit: 71 passed, 144 s. Its first run failed two cases, truthfully:
`swift-settings` and `spm-lock` now follow a local dependency, and the
live fixture had none on disk to read.

**Not proven, and the first thing to do:**

1. **None of the 24 commits has met mutation testing.** Every commit gate
   deferred it (the machine's lock was busy all session). The push rung
   over them (`gate --mode=push --base=97b424a`) has not run. Expect
   survivors: the lexer's regex rules, the config auditor's `stacks`
   tracker and the generator's attribute rule were written with their
   mutants in mind, and nothing has checked.
2. **The whole suite has not run since `97b424a`**, so neither have the
   parity goldens. Three changes are in shared code and change what a
   TypeScript consumer's gate sees, each a file it skipped before: a
   renamed-and-edited file, a file whose name git quotes, and added lines
   inside `stacks`. No golden is expected to change; none has been
   checked.
3. Both runs are one lock command from a clean clone, as before
   (`npm test`, then the push rung). **Ask the coordinator for a slot
   before queueing it**: the lock's queue is handed out in order now, and
   a run queued without one was asked to stop.

**What changed that the next packages will meet:**

- `toolConfigAuditor(file, above, source)` takes a third argument, the
  whole post-change file, and `everyLineAuditor` is the rule for a config
  in which no line tightens. A new tool's config (jscpd's) is one more
  name there, and one more name on the fixer denylist in `scope.ts`.
- An added line anywhere inside `stacks` is a finding, except a Swift
  stack's tool pin moved to an exact version (entry 24). The pin's name is
  held by the parse instead: a key under `tools` outside `PINNED_TOOLS`
  (`packs/swift-stack-keys.ts`) is a `stacks` warning, so every rung fails
  on it. A new pinned tool is one more name there, and the compiler then
  asks for its `VERSION_ARGS` entry. A new stack key
  needs no auditor rule of its own; it does need a line in
  `stack-changes.ts`'s `SETTINGS` to be printed by `sanctions-check`.
- A pack may name build inputs (`isBuildInput`): the Swift pack hands its
  analyzers every changed file of the stack but documentation. A new
  analyzer that takes `tool.files` sees non-Swift files; `tool.swiftFiles`
  is the Swift ones.
- `spm-lock` and `swift-settings` follow local dependencies, so a test
  that replays the recorded rich manifest must answer the dump of its
  local dependency (`/repo/ios/Core`) too.
- The auditor reads `project.yml` and any `.xcconfig` for build settings
  in every spelling. That XcodeGen writes a YAML `false` as `NO` is from
  its documentation; GR-10's first recording can confirm it. The semantic
  half (what the generated project's settings come to) and a spec that
  `include`s another are GR-10's.

**Traps met here:**

- The fixer cannot run anything. Compile and test what it hands back, and
  stage its edit yourself, before committing again.
- A table of near-identical rows is a duplication finding (write it as
  data that is mapped), and a type exported for one file is a knip
  finding.
- ESLint rules that cost a round each: a helper declared inside a test
  that captures nothing (`consistent-function-scoping`), a spread of an
  iterator (`prefer-iterator-to-array`), an unanchored `x+$` or a `.*`
  before an alternation in a regex (`sonarjs/super-linear-regex`), and a
  default parameter of `() => undefined`.
- Measure before writing a rule: every rule here that names a tool's
  behaviour was run against the pinned tool first (`swiftc -frontend
-dump-parse` for the lexer, `swift package dump-package` for the
  manifest, `swiftformat --lint` over a one-line file for its options).

### For the session that takes GR-10: the earlier handoff

The branch was green at `fcbee4d` (code) and nothing on it is pushed. GR-10
is not started; it was held back for a fresh session.

**Proven:**

- The whole suite from a clean clone: 161 files, 6,790 tests.
- The push rung over the whole second half (`--base=73f56f7`, both
  sessions' commits): 4,571 mutants, none survived. **There is no survivor
  list to start with.** The push rung found 18 and then 1 on the way; all
  are dead.
- The live suite against Xcode 26.6 and the pinned tools: 71 passed,
  including the mutation runner over a package with a local dependency and
  the analyzer through the built CLI.
- No parity golden changed. No suppression or sanction was added.

**Not proven, in the order it matters:**

1. **The `swift-live` CI job has never run on a real runner.** The first
   push is its first run. Expect to read its log: the image's README does
   not give a Swift version, and the tool installer has run only on this
   machine.
2. **`test:coverage` and `check:graph` have never run on this branch.**
   They are the rest of the pre-push hook, so the first push runs them.
3. **The mutation runner has only ever run over a nine-mutant fixture.**
   No timing from a real package exists, and `swift-mutate` is off unless
   a repository turns it on.
4. **XcodeGen 2.49.0 has generated no project.** GR-10's first recording
   is its first real use.
5. **No `--stack=swift` gate job in CI.** The `swift-live` job runs the
   live suite; nothing in CI runs `gate --mode=ci --stack=swift`.
6. In the last green run of this session's own lines, 37 timed-out
   TypeScript mutants were counted killed without a second look (the gate
   re-tests at most ten).

**Two things that are easy to break:**

- **The tool pins are written in two places**:
  `guardrails-core/test/swift-tools/pins.ts`, and with each archive's
  checksum in `guardrails-plugin/templates/github/guardrails/swift-ci-setup.sh`
  (`scripts/ci-swift-tools.sh` until #393). Move both or the CI job fails
  the suite's pin check; the default suite also holds the two equal
  (`test/scaffold/swift-init.test.ts`).
- **Anything that starts `swift test` with a time limit must interrupt it
  first** (see Traps): its test helper is in a process group of its own.

GR-10 itself: "Where GR-15 stands, and where GR-10 starts", below.

### What this lane built

| package | what                                                                                         | state |
| ------- | -------------------------------------------------------------------------------------------- | ----- |
| GR-07   | `swift-build`, `swiftlint`, `swiftformat`, `ast-grep`; autofix; `tools` pins; `developerDir` | done  |
| GR-09   | `swift-test` and the interim coverage floor                                                  | done  |
| GR-08   | `swift-settings`, `spm-lock`, `swift-imports`, `periphery`                                   | done  |
| GR-11   | `init` detection, the SwiftLint seed, the seeded `stacks` block                              | done  |
| GR-15   | the mutation runner, its report, lock, ledger and analyzer                                   | done  |
| -       | the import counts and the `sanctions-check` report (Owner decisions, 10 and 21)              | done  |
| GR-10   | `swift-app-build`, the app-target build (a sixth session)                                    | done  |

GR-15 and the two owner decisions were built by a second session on the
same branch (commits `2d9d7a9` to the head), after the first had finished.

Nothing was pushed, released, tagged or versioned. No sanction was added and
no suppression of any kind. No parity golden changed.

### Where things are

- `guardrails-core/src/swift-pack/`: every adapter, rule and runner.
  `analyzers.ts` is the table and the shared machinery (the toolchain check,
  the pin check, the per-run memo, which packages a run covers);
  `manifest-analyzers.ts` holds the three manifest-reading analyzers.
- `guardrails-core/src/packs/swift.ts`, `swift-files.ts`,
  `swift-stack-keys.ts`: the pack object, its file predicates and its config
  keys.
- `guardrails-core/test/swift-tools/scenarios.ts`: every scenario that is
  recorded from a real tool; `test/fixtures/swift-tools/` holds the
  recordings; `test/swift-live/` is the live suite.
- `guardrails-core/src/swift-mutate/`: the mutation runner, inside its
  boundary. `request.ts` and `run.ts` are the only files the rest may
  import; `worker.ts` is the loop, `sandbox.ts` the mirror, `plan.ts` what
  runs where, `report.ts` what is written.
- `guardrails-core/src/swift-pack/swift-mutate-analyzer.ts` and
  `mutation-request.ts`: the analyzer and the request it writes;
  `import-counts.ts` and `stack-changes.ts`: the held counts and what
  `sanctions-check` prints.
- `guardrails-core/test/swift-tools/mutation-fixture.ts`: the two packages
  the runner is run over for real; `test/swift-live/mutate.live.ts` runs it.
- `guardrails-core/upgrades/unreleased.md`: what an adopter is told.

### How to work on it

- `npm test` needs no toolchain. `npm run test:swift-live` needs macOS, Xcode
  at `/Applications/Xcode.app` and the pinned tools; it fails without them.
  `SWIFT_RECORD=1 npm run test:swift-live` re-records; with nothing changed
  the diff is empty (checked at the end of this lane).
- A new adapter: add a scenario, record it, write the parser against the
  recording, then the runner against a fake `exec` that replays it, then a
  case in `pack.live.ts`.
- `mutate.live.ts`'s last case starts the **built** CLI
  (`guardrails-core/dist/cli.mjs`): `npm run build` first, or it fails and
  says so.
- A new analyzer is one `analyzer({ … })` entry in `swiftAnalyzers`. A
  pinned tool also needs its name in `DEFAULT_MODES`
  (`verify/analyzer-policy.ts`) as `auto-if-declared`, and its version
  command in `VERSION_ARGS` (`swift-pack/tool-versions.ts`).

### Traps

- **Never call the code under test while a test file is being collected**
  (at module scope or directly in a `describe` body). A mutant that throws
  there fails the whole file's collection, which Stryker reads as "no test
  failed": the mutant survives and every other mutant of that code looks
  uncovered. It cost three rounds here.
- **`?? []` (and any fallback to an empty value) is an equivalent mutant
  waiting to happen** when what follows ignores the default. Restructure it
  away (a function that returns the empty list itself, a type that has no
  absent case) rather than write a test that cannot fail.
- **A commit-gate block runs none of a compound command's steps.**
  `git add … ; git commit …` in one command is judged against the index
  from before the `add`. Stage and commit as separate commands.
- **A fresh worktree or clone has no `node_modules/.bin/guardrails-core`**
  until `npm install` has run a second time, so `npx guardrails-core …`
  resolves to another checkout and is refused.
- **Take the machine's gate lock only through `npx guardrails-core lock --
<cmd>`**, never a bare `lockf`: `lockf` without `-k` unlinks the lock file
  when it exits and splits every waiter onto different files.
- **SwiftLint dies by SIGTRAP without an Xcode developer directory**, which
  reads as a kill, not a failure; the toolchain check runs before any tool
  for that reason. Keep new Swift tools behind it.
- **Tool output order is not stable**: ast-grep's stream, Periphery's JSON
  keys, SwiftPM's progress lines and anything with a timestamp. The recorder
  normalises each; a new tool will need its own line there or its recording
  will differ on every run.
- **`swift test` runs its tests in a helper that is in a process group of
  its own.** Killing `swift test`, or its group, with SIGKILL or SIGTERM
  leaves `swiftpm-testing-helper` running for ever on a hanging mutant.
  Only an **interrupt** makes `swift test` stop it. `spawnExec` with
  `processGroup` and `timeoutMs` sends SIGINT first, which is why the
  runner's every command goes through it that way; anything that starts
  `swift test` with a time limit must do the same.
- **A timed-out Swift mutant is believed only the second time.** It is run
  again alone after the workers finish (Owner decisions, 22, the
  owner's decision), as the TypeScript gate re-tests its own. The reason
  written for a re-scored mutant must stay word for word the TypeScript
  gate's (`RETESTED_REASON`): the report's reader matches on it, and a test
  holds the two together.
- **A mutant whose build runs out of time twice is known by its reason.**
  It is `CompileError` by status, and the analyzer tells it from a real
  compile error only by `unbuiltReason`'s words, through `isUnbuilt`; the
  report is all that crosses from the runner's process. Change the words
  in `report.ts` alone, where the two are written side by side.
- **The runner may not import `node:child_process`** (`exec-seam`), nor
  anything outside its boundary. It declares the spawn it needs and
  `cli-core.ts` supplies it. Do not loosen either rule to save a seam.
- **Nothing in a Swift report is filtered by line range.** The Stryker
  adapter's range filter is containment and the Swift generator's is
  intersection; handing it ranges would drop a block mutant around a
  changed line.
- **A commit that adds a module before its caller is blocked for unused
  exports**, and one with a new interface of `readonly` fields may be
  paired with an unrelated one as a duplicate. Commit a module with what
  uses it.
- **PostToolUse autofix can break the build**: it rewrote a `.some(…)` over
  a tuple into `.includes(unknown)`, a type error. Run `tsc` after an edit
  the formatter touched.
- **The diff auditor reads this repository's own files.** A committed
  `.swift` fixture with a force cast, or a seed with an `excluded:` line,
  blocks the commit that adds it. Fixtures are strings in TypeScript for
  that reason.

### The pins, and how they are checked

| tool        | pin                                                                 |
| ----------- | ------------------------------------------------------------------- |
| Xcode       | 26.6 (Swift 6.3.3), at `/Applications/Xcode.app/Contents/Developer` |
| SwiftLint   | 0.65.1                                                              |
| SwiftFormat | 0.64.7                                                              |
| ast-grep    | 0.51.3                                                              |
| Periphery   | 3.8.0                                                               |
| XcodeGen    | 2.49.0 (moved from 2.46.0 by the owner; Owner decisions, 19)        |
| xcbeautify  | 3.2.1                                                               |

They are written once, in `guardrails-core/test/swift-tools/pins.ts`
(`XCODE_DEVELOPER_DIR`, `SWIFT_VERSION`, `TOOL_PINS`). Two things hold a
machine to them:

- **The live suite**, before any scenario: `usr/bin/xcodebuild` exists under
  the developer directory; `swift --version` names Swift 6.3.3; and each
  tool's own version command (`VERSION_ARGS` in
  `swift-pack/tool-versions.ts`) prints exactly its pin. Any mismatch is a
  failed test, never a skip. Each tool's version output is also a recorded
  scenario (`*-version.json`), so a changed version line shows in a
  re-record.
- **Every run of a Swift stack**, in a consumer: the stack's `tools` block is
  the consumer's own copy of the pins, and a tool whose installed version
  differs does not run and reports `guardrails/analyzer-failed`. XcodeGen is
  `swift-app-build`'s provider (GR-10). xcbeautify is pinned and no
  analyzer runs it: it exits 0 whatever `xcodebuild` did.

Moving a pin: change `pins.ts` (and the same pin, with its archive's
checksum, in `scripts/ci-swift-tools.sh`, which installs the tools on the
CI runner), `SWIFT_RECORD=1 npm run test:swift-live`,
read the diff of `test/fixtures/swift-tools/`, and do the upgrade review
`CLAUDE.md` asks for (the loose SwiftLint rules are held by the
`swiftlint-rule-*` scenarios; the auditor's suppression rows by
`test/audit-swift.test.ts`).

### Facts the plan did not have (all measured on this machine)

Toolchain and runs:

- SwiftLint without an Xcode developer directory dies by SIGTRAP: the exit
  code reads 0 with a signal (133 through a shell), which the generic failure
  path would call "killed".
- SwiftLint reports `/tmp/…` for a file passed as `/private/tmp/…`.
- A broken `Package.swift` is reported on stderr, in the default diagnostic
  style, twice, whatever `-diagnostic-style` says; compile errors are on
  stdout, one line each.
- An error stops a build before later warnings are printed.
- SwiftPM's `[n/m]` progress lines come out in a different order each run.
- `swift package dump-package` resolves nothing and needs no network.

Tests and coverage:

- Swift Testing's stdout names only a file's base name, and its xUnit file
  no location at all; the full path is only in the event stream
  (`--event-stream-output-path`, accepted and undocumented in 6.3.3).
- No coverage export is written when a test fails.
- A file with no executable code, and every file of a target no test target
  links, are absent from the coverage export.
- A known issue (`withKnownIssue`) is in the event stream with
  `isKnown: true`.
- An event stream is written even when the package has no Swift Testing
  test.

Lint, format, structure:

- ast-grep supports Swift. A suppression is a comment that starts with
  `ast-grep-ignore`, in any comment form, optionally with rule ids; on line 1
  followed by a blank line it suppresses the whole file. It exits 3 with no
  `sgconfig.yml`, and its stream order differs between runs.
- Five of the plan's ten SwiftLint "opt-in" rules are on by default in
  0.65.1.
- SwiftFormat's reporter gives no column and no severity, and exits 1 on
  findings.
- Periphery exits 0 with or without findings; its JSON key order differs
  between runs; `--skip-build` reads whatever index a past build left and
  exits 1 when there is none.

Mutation (GR-15):

- A package mirrored with `rsync -a --delete --exclude .build` builds at
  the mirror's path; a `.package(path: "../X")` dependency resolves only
  when `X` is mirrored at the same relative place. `/usr/bin/rsync` is
  openrsync.
- Per mutant, warm, on a tiny package: build 1.1 to 2.7 s, test about 1 s.
  A same-length mutant written straight after a restore is rebuilt.
- `swift test --filter` given twice is a union; a filter that matches
  nothing runs no test and exits 0.
- With warnings as errors, a condition made constant (`if true`, `while
false`) still compiles: no unreachable-code warning is raised, so such a
  mutant is an ordinary one, not a compile error.
- `swift test`'s helper and its process group: see Traps.

The machine and the repository:

- A fresh `npm install` or `npm ci` leaves no
  `node_modules/.bin/guardrails-core` (the build runs after bins are linked).
- `lockf` without `-k` unlinks the lock file on exit. Another repository's
  lanes did this twice during this lane and split the machine's gate lock
  across three files; this branch's lock code always passes `-k` and is
  identical to `main`'s.

### Every guess this lane made

Each is also under its package's open questions. None is the owner's
decision recorded as made; all are for the next lane or the owner to
confirm or change.

Scope and coverage of a run:

1. Dependents through local `.package(path:)` edges are built at Stop and
   tested at commit, when the stack's `packages` globs name them (Owner
   decisions, 25). Before GR-22 only ci did.
2. SwiftLint, SwiftFormat and ast-grep are handed the changed `.swift`
   files at every rung, ci included; a change to a tool's own config
   re-checks nothing.
3. The whole-project analyzers cover touched packages below ci, and every
   configured package at ci or when the import rules file changes.
4. Periphery always builds rather than read an existing index.

Shapes and names:

5. A violation's owner is `<package dir>:<target>`.
6. `requiredSettings` is a stack key, its entries spelt `name(value)`; the
   default set leaves out `defaultIsolation(MainActor)`.
7. Rule ids: `swift-build/<group>`, `swiftlint/<id>`, `swiftformat/<id>`,
   `ast-grep/<id>`, `swift-test/failed`, `swift-test/uncovered-region`,
   `swift-test/uncovered-file`, `swift-test/untested-target`,
   `swift-settings/…`, `spm-lock/…`, `swift-imports/<rule name>`,
   `periphery/<hint>`.
8. A compiler warning blocks like an error; SwiftLint's and ast-grep's own
   severities are kept.
9. An unpinned Swift tool is off by default, and `"required"` with no pin is
   an error.

Conventions read from the layout instead of the build graph:

10. A test file is a Swift file under a directory whose name ends in
    `Tests`.
11. The tests that cover a file are the Swift files of `Tests/<Target>Tests`.
12. A target's sources are `Sources/<Target>` or `Tests/<Target>` unless its
    manifest names a `path`.
13. A test target is named for the target it tests (`CoreTests` tests
    `Core`), for `testable-own`.
14. A Swift root, for `init`, is the top-level directory of a tracked
    `Package.swift`.

Rules whose edges are judgment:

15. The coverage floor reports a target with files in scope and nothing in
    the export as untested; a target made only of declarations would be
    reported too.
16. `spm-lock` expects each package to commit its own `Package.resolved`,
    and compares package identities without regard to case.
17. In `swift-imports`, "everything outside a layer" as a `to` means the
    stack's other modules, not system frameworks.
18. A stack with no import rules file is held to nothing by
    `swift-imports`.
19. Every added line of `guardrails-imports.json` is a `tool-config-escape`;
    a rules file under another name gets no auditor rule.
20. Which rules are loose: five SwiftLint rules, and the prefixes
    `swift-test/`, `spm-lock/`, `periphery/`, `swift-imports/`;
    `swift-settings/` and `ast-grep/` are not.
21. `init` seeds only `.swiftlint.yml` and the `stacks` block, and no pins.

22 to 38. GR-15's and the counts': the seventeen under "GR-15 open
questions", among them the three places the runner departs from the
programme's paragraph (the package at its repo-relative path inside the
sandbox with its local dependencies beside it; `localDependencies` and
`testFilter` as request fields; no `child_process` inside the boundary).

39 to 46. The fourth session's, each beside the fix it belongs to in
"Closing silent passes": every dropped `stacks` line is an error (39); an
unbalanced file ends the whole package's mutation run (40); a Swift 5
target is lexed by the Swift 6 regex rule (41); the `.swiftlint.yml`
allowlist (42); every line of an ast-grep rule file (43); every line
inside `stacks` (44); the lowercase rule for an attribute's arguments (45);
build inputs by extension (46).

51 to 61. GR-10's, under "GR-10 open questions": the verdict is read
from the result bundle (51); xcbeautify is on nobody's path (52); the
project is generated in place on every run (53); where the derived data
is kept (54); the one build setting passed (55); which warnings block
(56); an error in no file goes to the spec (57); the rule ids (58); an
`app` declares the analyzer (59); one app per stack (60); no lock and no
time limit (61).

### Dogfooding findings (in `plan.md`, "Roadmap: fixer-loop hardening")

1. The fixer's scope-lock refused a new file, so a duplication fix put the
   shared helper inside one of the two files that needed it; and with no
   shell the fixer could not check its own rewrite.
2. A blocked commit counted seven advisory `mutation-deferred` warnings in
   its "9 violation(s)".
3. `guardrails/staged-differs` was routed to a fixer, which cannot touch the
   index.
4. An ESLint autofix turned one error into another
   (`unicorn/no-useless-undefined` into `no-empty-function`).
5. A fresh install has no `node_modules/.bin/guardrails-core`.

6. An autofix turned working code into a type error
   (`unicorn/prefer-includes` over a tuple).
7. Findings 1 and 2 recurred on every commit of the second session, with
   the counts; and the duplication check again paired two unrelated
   interfaces.
8. Committing a module before its caller is blocked for unused exports.
9. A fixer read a current duplication finding as stale and edited
   nothing: fallow's clone starts mid-function, and a fixer has no shell
   to re-run the scan (GR-10).
10. With the lock free, one commit gate's fixer run killed two survivors,
    removed an equivalent mutant and split a function, all correctly
    (GR-10).

### What was and was not re-run at the end

The last change to code is `c438b5d`; every commit after it is documents.

| check                                                                                  | when                                             | result                                          |
| -------------------------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------- |
| the whole suite, under the gate lock, from a clean clone                               | at `6b07950`, after GR-07                        | 137 files, 6,271 tests passed                   |
| the whole suite again, under the gate lock, from a clean clone                         | at `eae1d6a`, the handoff (code as at `c438b5d`) | 147 files, 6,471 tests passed                   |
| the parity goldens, with the Swift, scaffold, config, auditor and gate suites          | at `c438b5d`'s code                              | 73 files, 3,434 tests passed; no golden changed |
| the live suite, and a full re-record                                                   | at `c438b5d`                                     | 60 passed; every fixture unchanged              |
| lint, typecheck, format check, knip, dependency-cruiser, duplication, generated agents | at `830ac04`                                     | clean                                           |
| Stryker                                                                                | scoped runs per file as each was written         | every mutant killed                             |

The second session, after GR-15 (`2d9d7a9` to the head):

| check                                                                                          | when                                         | result                                                                                                   |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| the whole suite, under the gate lock, from a clean clone                                       | at `ffd6e21`                                 | 161 files, 6,766 tests passed; 81 s                                                                      |
| the push rung over the session's own lines (`--base=7ddc535`), locked                          | at `ffd6e21`                                 | failed: 2,132 mutants, 1,618 killed, 18 survived, 496 ignored; 10 timeouts, all re-scored; 4 min         |
| the parity goldens                                                                             | after each code commit, to `d6d868e`         | no golden changed                                                                                        |
| the live suite, whole                                                                          | at `ffd6e21`, and at the XcodeGen 2.49.0 pin | 71 passed both times (112 s, 124 s)                                                                      |
| the live suite on tools installed by `scripts/ci-swift-tools.sh`                               | before `c2c9c96`                             | 71 passed                                                                                                |
| the whole suite, locked, from a clean clone                                                    | at `fcbee4d`, the last code                  | 161 files, 6,790 tests passed; 90 s                                                                      |
| the push rung over the session's own lines, locked                                             | at `d6d868e`, then `fcbee4d`                 | 1 survivor of 2,126, then **none of 2,210** (1,668 killed, 37 timed out and counted killed, 505 ignored) |
| the push rung over the whole second half (`--base=73f56f7`, both sessions' 28 commits), locked | at `fcbee4d`                                 | **green: none survived of 4,571** (3,493 killed, 3 timed out, 1,075 ignored); 7 min 16 s of lock         |

The 18 survivors were killed in `d6d868e` and the last one in `fcbee4d`;
every run is in the plan's verification log. In the green run 47 mutants
timed out, the gate re-tested ten alone (its limit) and re-scored all ten,
and 37 are counted killed on a timeout nobody looked at twice.

Still not done: `test:coverage` and `check:graph` (the rest of the pre-push
hook) have never run on this branch. Nothing was pushed, so the
`swift-live` CI job has never run.

### Where GR-15 stands, and where GR-10 starts

GR-15 is built as its design section says. What it does **not** do, each
for the owner or a later package:

- **It gates nothing until a repository turns it on**
  (`"swift-mutate": "required"`), and the coverage floor is untouched
  whether or not it runs. That swap is the owner's, with timings from a
  real package: the only timings here are a nine-mutant fixture's.
- **Tripwires (GR-16):** the ledger row is written
  (`.guardrails/mutation/ledger.jsonl`), nothing reads it.
- **Whole-scope runs at ci (GR-19):** at ci the analyzer mutates the
  branch's changed lines, as at push. Since #395 (GR-25) a command of its
  own, `swift-mutate --all`, hands the same analyzer every tracked file in
  scope and no base branch; the gate is unchanged. A CI recipe for it is in
  `guardrails-plugin/templates/workflows/`. Sharding is still GR-19's.
- **No incremental cache**, no entry in the machine-wide run log, and no holder file while it holds the lock (a
  waiting run sees "another checkout holds it", not a progress line).
- **It has never run over a real package**, only the fixture. The first
  run over one needs the machine's lock and the coordinator's go.

GR-10 is built: "GR-10 — `swift-app-build`, the app-target build", above,
and the handoff's first subsection. XcodeGen 2.49.0 has now generated
projects here (the fixture app, alone and with a local package), and what
it was measured to do is in that section.

### Open questions for the owner

Every question this branch put to the owner, and the ruling on each, is in
"Owner decisions", next. Two are still open: 14 (what the later lanes need
from the owner) and the rest of 6 (the owner-only items from the plan).
The CI half of 18 is decided and written but has never run on a real
runner. Also still to be settled at the runner's release, with real
timings: when `swift-mutate` gates a stack, and when the coverage floor
comes off.

# Owner decisions

Each question this branch put to the owner, numbered as it was asked, with
the ruling and what was built. Rulings are the owner's, from 2026-11-27
unless dated otherwise; those dated 2026-11-29 were relayed by the sprint
coordinator. Where this document says "the owner decides", the branch does
the stated default until a ruling is recorded here.

## 1. Release numbering for the pack: decided

Names only for now. The plan's 0.15.0 to 0.19.0 are taken, so the documents
name releases by content (the seam release, the Swift lexer release, the
adapters release, the runner release) and the owner assigns numbers when
cutting each, which also settles whether the branch ships as one release or
several. No version is bumped and no tag is cut on the branch.

## 2. Whether `StackPackId` reserves `'java'`: decided

No. The id stays `'typescript' | 'swift'`: a member is a one-line change
later, and a reserved id would parse and then block every rung as an
unsupported stack. Java rows in the auditor apply as before.

## 3. GR-01's baseline version: decided, and compared with 0.14.2

The 0.19.0 goldens stand, and 0.14.2 was compared once, as information. The
0.14.2 tree (tag `v0.14.2`, `65a4570`), built from its tag with today's build
tools and run with today's analyzer versions, gave results identical to the
goldens on all 80 (20 fixtures, four commands, each compared on exit code,
stdout, stderr and manifest). The comparison was a one-off script, not part
of the suite.

## 4. A real Stryker run in the goldens: decided

The parity suite stays in `npm test`. Measured on a four-core cloud machine:
the parity file takes about 67 s on its own (two passes over the 20
fixtures, four commands each, Stryker included), and the full suite went
from about 80 s to about 130 s.

## 5. ast-grep's Swift support and suppression syntax: verified (GR-07)

Against the real ast-grep 0.51.3: Swift is supported, and a suppression is
a comment that **starts** with `ast-grep-ignore`, optionally
`: <rule-id>, …`, on the line above a finding or at the end of its line, in
every comment form. A directive on line 1 followed by a blank line covers
the file. A directive after other words, or inside a string, suppresses
nothing. The auditor's anchored row matches exactly these forms, and the
live suite runs the real binary over a suppressed finding.

## 6. Owner-only items from the plan: the duplication gate decided, the rest open

**Decided:** the Swift duplication gate is jscpd, as the analyzer
`swift-dupes`, an exact-pinned npm peer (as fallow is) that runs outside the
developer-directory check, since it needs no Xcode. That is a stated
exception to keeping Swift tools behind the toolchain check. All four of
jscpd's config locations are watched by the diff auditor, and the gate
passes no `--config`. **Built** as "`swift-dupes`" above, with four guesses
(47 to 50) for the owner to keep or change.

**Open, untouched here:** swift-openapi-generator's supporting packages on
the allowlist; the exact pins of the approved third-party packages; macOS
runner usage in CI; the tripwire ceilings, shown again with real timings
before the runner's release.

## 7. The suite assumed a non-root user and no global `NODE_PATH`: decided, and fixed

Fix the tests on the branch. Seven tests that relied on `chmod` refusing a
write now set up a failure that holds for root too (a directory where the
run log should be; a self-referential symlink and a path through a file).
Four that expected no resolvable `typescript` now take `NODE_PATH` out of
module resolution for their file (`test/without-global-modules.ts`). No test
was removed or skipped. Not covered: the production loader still resolves a
`typescript` reachable only through `NODE_PATH`.

## 8. Goldens contain tool output: decided

A narrow exception: a golden may change in a commit that changes
`package-lock.json` and nothing under `guardrails-core/src/` (a tool upgrade
rewording an analyzer's message). Any other golden change needs its own
owner-approved pull request naming the behaviour change.
`guardrails-core/docs/releasing.md` states the rule.

## 9. A configured stack whose pack is not implemented: decided

Error. Until the adapters release, `"pack": "swift"` was one error-severity
`guardrails/stack-unsupported` that blocked every rung (first shipped as a
warning). The branch now has the pack, so a Swift stack runs instead.

## 10. `tool-config-escape` for the import rules file and the runner's config: decided, and built

At GR-08, an added line in `guardrails-imports.json` became a
`tool-config-escape` finding. For what that cannot see, count the rules: a
count of the rules in the file is held where sanctions are counted, so a
deleted rule fails a check and needs approval like any other loosening. A
tightening line flagged like a loosening one is accepted (there is no
structural diff). Built with GR-15, with the runner-config half (`mutate`,
`mutateExclude`, `operators`); see 21.

## 11. `swiftlint:disable` and `swiftformat:disable` anywhere in a comment: decided

Keep the un-anchored match: both tools search the whole comment for their
marker, so a directive after other words is a live suppression and is
flagged. `periphery:ignore` stays anchored, as its parser is.

## 12. `.disabled(…)` and `.enabled(if:)` audited under test targets only: decided

Keep the scope: the two trait rows apply only to a file with a path segment
ending in `Tests`, so SwiftUI's `.disabled(…)` in app code is never
flagged. Replace the path rule with real test targets once
`swift package dump-package` is read for it.

## 13. Where the Swift rows live: decided

Keep the split: the Swift rows stay in `audit-swift.ts` with their own
reader, and `audit.ts` picks a reader per file. Accepted costs: two places
to read what the auditor flags, and two matchers a later fix must reach.

## 14. What the later lanes need from the owner: open

- A macOS machine with Xcode for GR-07 onward (since provided: the second
  half was recorded on one).
- The tool pins (since set: "The pins, and how they are checked").
- A macOS CI runner decision (usage and cost): the job is decided and
  written, unproven (18).
- The consumer's Swift package layout, to replace the auditor's two path
  rules (test targets, debug targets) with `dump-package` facts.
- The parity run on the consumer before the seam release is tagged
  (`guardrails-core/docs/releasing.md`).

## 15. A rule table reads as duplicated code: decided, no ignore needed

An ignore was offered for the mutant generator's tables. Written as data
(17), one small function per table in `src/swift-mutate/swap-tables.ts`,
they report no clone, so `.fallowrc.jsonc` is unchanged. The auditor's
Swift rows are one row per kind for the same reason; a later run of
same-shaped rows that brings a finding back is the owner's choice again.

## 16. The commit rung passed what the PreToolUse rung refused: decided, and fixed

Cause: the commit rung takes its files from the index and every analyzer
reads the disk, and the staged file had been edited while the gate ran.
Ruling: block when they differ. A staged file whose working copy differs
from the index is an error-severity `guardrails/staged-differs` at the
commit rung, checked before the analyzers and again after. The one verdict
change on the branch for a TypeScript consumer; in the upgrade notes.

## 17. The generator's operator tables were strings: decided, and changed

Write them as data. The six infix swap tables are lists of `[from, to]`
directions in `src/swift-mutate/swap-tables.ts`, each its own array
literal, so Stryker empties them one at a time (29 array and 6 block
mutants in that file, all killed).

## 18. Where the live Swift guards run: decided, and running

A separate suite: `npm run test:swift-live` runs
`guardrails-core/test/swift-live/` with its own vitest config, outside
`npm test`, with no suppression or sanction and no Swift builds inside the
push gates. It **fails**, never skips, without an Xcode developer directory
or with a tool off its pin; a tool bump and the macOS CI job must run it;
each run's output is recorded in the plan's verification log.

The CI half: add the job. `swift-live` in `.github/workflows/ci.yml` runs the
suite on every pull request on the standard hosted `macos-26` runner (never
a larger one), with Xcode 26.6 chosen by its versioned path;
the setup script `init` seeds for a Swift adopter
(`guardrails-plugin/templates/github/guardrails/swift-ci-setup.sh`, #393;
`scripts/ci-swift-tools.sh` before it) installs each pinned tool the image
lacks
against a recorded checksum. It has run on every pull request since the
pack landed (#258), green on `main` (checked 2026-12-20, #393).

## 19. XcodeGen 2.49.0: decided

The pin moves to 2.49.0. Since GR-10 it has generated the fixture app's
project, alone and with a local package.

## 20. The Swift dependency allowlist's contents: decided

At GR-13: each entry is decided with the consumer's lane that first adds the
package, which records the version it resolved for the owner to approve.
Nothing is seeded, here or in the consumer. guardrails-core ships no default
allowlist, so a Swift stack with none allows no remote package.

## 21. What the rule count does not see, and the runner's config gap: decided, and built

Both checks, built with GR-15. (a) A second held number, a count of the
names in the import rules file, checked like the rule count: `names` counts
the layer members and every name of a rule (each of its `name`, `rule`,
`from`, `to` keys and each module), so a key deleted on its own changes it.
(b) `sanctions-check` prints any stack whose `mutate`, `mutateExclude` or
`operators` differ from the merge base's, under its own heading, as it
prints a new grant. Built as `importCounts: { rules, names }` on the stack
and the `sanctions-check` report.

## 22. A timed-out Swift mutant counted as killed with no re-test: decided, and built

Re-test it. After the workers finish, each timed-out mutant is run once
more, alone, in its own sandbox under the limit its baseline set. It stays
`Timeout` (killed) only if it times out again; any other second verdict
replaces the first, with the reason the TypeScript gate gives for its own
re-test (#202). The ledger row counts `retested` and `rescored`.

## 23. A mutant whose build runs out of time was dropped: decided (2026-11-29), and built

Build it once more, alone, after the workers finish, in the same pass as
22; if it runs out of time again, the gate fails on it. A mutant timed out
in its tests whose re-test build runs out of time gets the same (confirmed
the same day). The runner leaves it `CompileError` by status with the reason
`swift build --build-tests did not finish in <limit> ms, even when built
alone`, and the analyzer reports it as `swift-mutate/build-timeout`, an
error at the mutant's line naming `mutation.buildTimeoutMs` and the one way
past: `// guardrails-mutate:disable-next-line <operator> -- <why>`, which
the auditor reports as a `mutation-suppress` for the owner to sanction. The
ledger counts `rebuilt`, `rebuiltAgain` and `buildTimeout`.

## 24. The config rules flag more than loosenings: decided (2026-11-29), and built

Keep the strict rules, with one exemption: in `guardrails.config.json`, an
added line under a Swift stack's `tools` that is one exact-version pin and
nothing else (`"<tool>": "<major>.<minor>.<patch>"`, at most a trailing
comma) passes unflagged. Everything else stays a finding (a range, prefix,
tag or pre-release, another value type, a padded or escaped key, a second
key on the line, a pin in another pack's stack). And an unknown tool key
fails: the config parse refuses a key under a Swift stack's `tools` that is
not one of `PINNED_TOOLS` (`packs/swift-stack-keys.ts`), and every rung
reports it as `guardrails/stack-malformed`, so a renamed or misspelled pin
(`swiftLint`) cannot turn its tool off.

## 25. Local path dependents at Stop and commit: decided (2026-12-20), and built

GR-22 (#394). A change to a package's sources or manifest also builds at
Stop (`swift-build`) and tests at commit (`swift-test`, and so the coverage
floor) every package that depends on it through local `.package(path:)`
edges, directly or through others.

- **Edges** come from `swift package dump-package` of each package the
  stack's `packages` globs name, memoised per run, the dump the manifest
  analyzers already read; `local[].path` is absolute, under the repository
  or its real path. A stack with no `packages` key widens nothing.
- **Only a change outside the package's `Tests/` widens**: a test-only
  change cannot break a dependent, and reads no manifest.
- **Order:** the touched packages, then dependents nearest layer first,
  each once; one SwiftPM process at a time.
- **Not widened:** Periphery, the manifest analyzers and mutation. A
  dependency's change does not change what they judge in the dependent.
- **A manifest that cannot be dumped** is reported as a failed analyzer,
  unless its package is built anyway, when the build says why.
- **Cost, measured** (live suite, two packages, warm, Xcode 26.6 on Apple
  silicon): the Stop `swift-build` took ~470 ms for the changed package
  alone and ~990 ms with its one dependent: two manifest dumps and one
  incremental build.

## 26. An iOS-only package: built for iOS, not tested: decided (2026-12-20)

#415 step 1a. The pack's host analyzers run SwiftPM on the macOS host, so a
package whose manifest supports only iOS could not be in a stack: `swift
build` gives it the default macOS deployment target, and an `import UIKit`
does not resolve. A consumer worked around it by declaring `.macOS(...)` too,
which fails at the first iOS-only import.

- **iOS-only** is read from the `platforms` of the package's `dump-package`
  (the memoised dump of §25): `ios` is among them and `macos` is not. A
  package that declares no platforms, or declares macOS, is unchanged, and
  so is any other set without macOS (watchOS-only, say).
- **`swift-build` builds it for iOS**, at Stop, push and ci:
  `xcodebuild build-for-testing -scheme <scheme> -destination
generic/platform=iOS -derivedDataPath <package>/.build/guardrails-ios
-resultBundlePath <scratch>/build.xcresult CODE_SIGNING_ALLOWED=NO`, in
  the package's directory and under the stack's `DEVELOPER_DIR`, with a
  scratch directory of its own per package. Its result is read from `xcrun
xcresulttool get build-results`, with the reader that `swift-app-build`
  uses, parameterised by tool; the build and the reading are one function
  (`device-build.ts`) that both analyzers call. The findings are
  `swift-build`'s: `swift-build/<issue type>`, filed against the package's
  `Package.swift` when an issue is in no file.
- **The scheme** is read off the manifest (#419, 2026-12-21; at first it
  came from `xcodebuild -list -json`). It is the package's name when the
  package has exactly one product, whatever that is called, and otherwise
  `<name>-Package`. Measured on Xcode 26.6 over 16 packages: a plugin does
  not count as a product, and an executable target that no product names
  counts as one. A plain target with a `main.swift` counts too, and the
  manifest does not show it; so when xcodebuild says that the first scheme
  does not exist, the other is built. With neither,
  `swift-build/no-scheme`, because a build that did not happen is a failed
  gate. Each attempt has its own result bundle: a build with no scheme
  leaves one, and xcodebuild refuses a path that is taken.
- **Not tested, by the owner's ruling.** `swift-test` (and so the coverage
  floor), Periphery and `swift-mutate` leave an iOS-only package out at every
  rung, ci included. Each prints one line per package: `guardrails:
<analyzer>: <package> supports only iOS, and is not tested (#415).`, where
  `<package>` is the package's directory, or its name when it is the
  repository's root (`.` names nothing). The exclusion is never silent.
  Step 1b (a simulator destination, with failures and coverage from the
  `.xcresult`) waits for a later decision.
- **Prototype** (Xcode 26.6 on Apple silicon): a one-target package that
  imports UIKit, with a Swift Testing target. The host build failed with
  `no such module 'UIKit'`. The xcodebuild build took 1.8 s cold and 0.8 s
  warm, and the test bundle was built. A type error came back with its file,
  line and column. A warning in an unchanged file was not re-emitted on the
  warm build.
- **`SWIFT_SUPPRESS_WARNINGS=NO`** follows the scheme (#426, 2026-12-21).
  xcodebuild compiles a package's dependencies with `-suppress-warnings`,
  which the compiler refuses beside the `-warnings-as-errors` of a
  dependency whose manifest sets `treatAllWarnings(as: .error)`: exit 65,
  with the error in no file. Measured on Xcode 26.6: with the setting that
  build succeeds, a package with no dependency gives the same result with
  and without it, and a warning in a local dependency is reported in its
  own file, where it was suppressed. `swift-app-build` does not pass it:
  an app's project build of the same dependency succeeds without it.
- **Built** (2026-12-20). `PackageManifest.platforms` is absent when the
  manifest declares none, as `languageModes` is, rather than `[]`: so no
  existing reading of a manifest changed. Measured through the pack's own
  runner (`swift-live/pack.live.ts`, Xcode 26.6 on Apple silicon), the
  Stop `swift-build` of the prototype's package took 7.4–8.7 s cold and
  1.9–2.4 s warm over three runs. Warm, that is the manifest dump (~0.6 s),
  `xcodebuild -list -json` (~0.8 s), the incremental build (~1.3 s) and
  reading the bundle (~30 ms). #419 has since dropped the listing. A host package's Stop
  now reads its manifest too, even with no `packages` configured: §25's
  `Base` alone measured ~605 ms in one run after the change, against
  ~470 ms before it.

## 27. The built product: `swift-bundle` (GR-20): designed and built (2026-12-23)

`swift-app-build` says the app compiles in Debug. Nothing reads what a
Release archive holds. `swift-bundle` archives the app at ci and checks the
`.app`: what it links, whether debug code is in it, its privacy manifest,
the entitlements it asks for, and its size.

### What the tools were measured to do

Xcode 26.6 on Apple silicon, over a small app with two static packages, an
empty-in-Release package and an embedded framework:

- `xcodebuild archive … CODE_SIGNING_ALLOWED=NO` works: 15 s cold. The app
  is under `Products/Applications/`, with a dSYM for each binary.
- **An unsigned archive carries no entitlements.** `codesign -d` says "code
  object is not signed at all". Ad hoc signing is refused for iOS ("requires
  a provisioning profile"), also with `PROVISIONING_PROFILE_REQUIRED=NO`,
  and `ENTITLEMENTS_DESTINATION=__entitlements` writes no section when
  signing is off.
- `xcodebuild archive -showBuildSettings -json` names the entitlements file
  (`CODE_SIGN_ENTITLEMENTS`) in about 5 s.
- The app's binary is stripped, so its own symbols name no module. The
  dSYM's do. A package whose files are all `#if DEBUG` leaves none there in
  Release; one with code does.
- **Mangled names abbreviate.** An extension that `DialedDebugHooks` makes
  of a `DialedCore` type is `$s10DialedCore0A5ThingV0A10DebugHooksE…`, so
  the module's name is not in the text. `swift-demangle` prints it whole.
- `otool -L` lists some fifteen `/usr/lib/swift/` libraries for a one-file
  SwiftUI app, most of them weak: the compiler links them, nobody asks.

### Config

One key inside a Swift stack's `app`:

```jsonc
"app": {
  "xcodegen": "ios/project.yml",
  "scheme": "App",
  "bundle": {
    "libraries": ["SwiftUI", "UIKit", "libsqlite3"],
    "entitlements": { "com.apple.developer.healthkit": true },
    "maxMegabytes": 20
  }
}
```

It is in the stack entry, so it is already protected: every added line in
`stacks` is a `tool-config-escape` finding, the file is on the fixer
denylist, and `sanctions-check` prints a change to it, a deleted line
included. No list ships with guardrails.

A part that is missing or malformed is the strictest one: no library, no
entitlement, no budget. So `"bundle": {}` fails with the values to write.
It is inside `app` because there is nothing to archive without one. An
`app` with no `bundle` is not archived.

### The run

| analyzer       | provider   | rung | scope         |
| -------------- | ---------- | ---- | ------------- |
| `swift-bundle` | `xcodegen` | ci   | whole-project |

It generates the project and archives the scheme, as `swift-app-build`
does, into derived data of its own
(`<stack root>/.build/guardrails-bundle/`), because two xcodebuilds cannot
share one. The archive goes to a scratch directory. Every finding is filed
against the spec, since a built file is in no source file.

| rule                               | when                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `swift-bundle/<issue type>`        | the Release build failed or warned                                                       |
| `swift-bundle/unexpected-library`  | a library is linked or embedded and not in `libraries`                                   |
| `swift-bundle/stale-library`       | `libraries` names one that is neither                                                    |
| `swift-bundle/debug-module`        | a symbol belongs to one of the stack's `debugTargets`                                    |
| `swift-bundle/no-symbols`          | the stack has `debugTargets` and the app or an extension in it has no dSYM to look in    |
| `swift-bundle/no-privacy-manifest` | the app has no `PrivacyInfo.xcprivacy` at its top level, or it is not a plist dictionary |
| `swift-bundle/entitlements`        | an entitlement is not expected, is missing, or has another value                         |
| `swift-bundle/size`                | the app's files add up to more than `maxMegabytes`, or there is no budget                |

- A library is named by its file, without `.dylib` and version:
  `SwiftUI`, `libsqlite3`. `/usr/lib/swift/`, `libSystem` and `libobjc` are
  the runtime and are not listed.
- Test code is caught by what it links: `XCTest` and `Testing` are
  libraries like any other. A test-support package that links neither is
  caught only when `debugTargets` names it.
- A debug target is looked for by its module name (`debug-menu` is
  `debug_menu`), as SwiftPM gives it.
- A megabyte is 1,000,000 bytes, and size is the sum of the files in the
  unsigned `.app`. It is a trend line, not the App Store's download size.

### Not covered

- **The entitlements in a signature.** This compares the file that signing
  will read, with its `$(…)` variables unexpanded. What a signed archive
  carries needs the paid account and is a later check.
- App extensions' own entitlements: only the app's are read. Their
  libraries, debug modules and size are checked with the app's.
- A framework that comes prebuilt with no dSYM is searched by its exported
  symbols only.
- What the privacy manifest declares, and an SDK's own manifest.
- A library linked statically: `otool -L` does not list it.
- Debug code in C or Objective-C, which has no module in its symbols.
- Debug code the compiler inlined whole into another module from a static
  library: it leaves no symbol (measured with `swiftc` and a `.a`; linked
  from a `.o`, the symbol stays).
- A name in `debugTargets` that is no module of the app: nothing says so.
- A second app in the archive: the first is checked.

### As built

- `swift-pack/bundle-adapter.ts` reads the tools' text,
  `swift-pack/swift-bundle-analyzer.ts` is the run and its five checks, and
  `swift-pack/archived-files.ts` walks the archive. XcodeGen's step moved to
  `swift-pack/app-project.ts`, which `swift-app-build` shares.
- `bundle` was first a key of the stack. It moved into `app`, which made "a
  bundle with no app" impossible to write.
- A privacy manifest `plutil` cannot read is `guardrails/analyzer-failed` with
  what `plutil` said. One it reads and that is no dictionary is
  `swift-bundle/no-privacy-manifest`.
- **`debugStubs`** came from the first real app (dialed.run, 2026-12-23): its
  one debug package has an inert `#else` that the app calls in Release too,
  so 42 of its symbols are there by design. The stub's declarations are
  listed; an extension by the module, or any other declaration, still fails.
  Code added inside a listed declaration is not seen.
- No recordings were added. `swift-live/pack.live.ts` runs the analyzer over
  two real archives instead: an app that passes, and one that fails every
  check, its debug package holding only an extension of another module's
  type. The two take about 25 s.

## 28. Unpacked packages: one copy for the machine (2026-12-23)

Xcode unpacks every binary artifact of a package again for each derived data
folder, whether or not a target uses it. Sentry's package brings 3.4 GB, so
each worktree of an app that has it paid that twice: once for the iOS-only
package that declares it (`swift-build`), once for the app (`swift-app-build`).
`swift-bundle`'s archive (§27) would be a third.

**What is built.** `shared-packages.ts` wraps all three builds. After a build that
unpacked something, its `SourcePackages` is cloned (`cp -Rc`, copy-on-write)
to `~/.guardrails-swift-packages/<hash of the Package.resolved files>`.
Before a build, a folder that lacks one of that copy's artifacts, by
checksum, is replaced with a clone of it.

- **By checksum, not by whether the folder is there:** a worktree that built
  before the package was added has a `SourcePackages` with no artifacts.
- **The recorded artifact paths are rewritten to the clone's own.** They are
  absolute, and SwiftPM keeps a path that no longer exists (measured), so an
  unwritten one would name a worktree that may be gone.
- **It never fails a build.** A clone that fails is said in the progress, and
  the build unpacks as before. SwiftPM still holds the clone to the pins.
- **A damaged copy is not started from, and is made again.** One whose state
  cannot be read, or that lost an artifact it names, is replaced after the
  next build that unpacked a whole set. SwiftPM does not notice the loss
  (measured): it unpacks nothing that the state it was handed says is
  unpacked. A build started from such a copy would have the same damage, and
  could never replace it.
- **No config key.** The place is a fact about the machine, like the lock's:
  `GUARDRAILS_SWIFT_PACKAGES`.
- **Removed after 14 days** without a build that started from it, when
  another copy is made. No clone depends on it. Only a directory that this
  made is ever removed: it must be a real directory, have a copy's name, and
  hold the marker file (`.made-by-guardrails`) written when it was made.

**Not covered.**

- Two first builds at once each unpack, and the one that loses keeps its own.
- A build folder that had the artifacts already keeps its own blocks.
- The host builds (`swift build`, `swift test`, Periphery, and
  `swift-mutate`'s sandboxes) still unpack a **host** package's artifacts per
  folder. An iOS-only package is in none of them (#415), so Sentry's is not.
- `xcodebuild` still downloads through SwiftPM's own cache
  (`~/Library/Caches/org.swift.swiftpm`), which keeps the archives.
