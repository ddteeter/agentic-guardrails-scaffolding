---
version: unreleased
---

# unreleased — what changed for an agent

## Behaviour that changed

- **The commit gate refuses a staged file that differs on disk.** The commit
  rung chooses its files from the index, and every analyzer reads the file
  from disk; a staged file with unstaged changes (partial staging with
  `git add -p`, or an edit made while the gate was running) was therefore
  judged on content the commit did not hold, and could pass. It is now an
  error-severity `guardrails/staged-differs` violation naming the file,
  raised before any analyzer runs and checked again after they finish.
  Resolve it by staging the rest (`git add <file>`) or setting it aside
  (`git stash --keep-index`). The push and ci rungs are unchanged. No fixer
  can resolve this one: it is about the index, which a fixer cannot touch.
  A block for it alone says so and names no fixer, at the git hook and at
  the PreToolUse hook alike. The PreToolUse hook runs before the command, so a
  combined `git add <file> && git commit` or a `git commit -a` of a partly
  staged file is refused there before its add runs: run `git add` as its own
  command, then commit.
- **A file renamed and edited in one change is now checked.** With git's
  rename detection on (its default) such a file has the status `R`, and the
  changed-file lists asked only for added, copied and modified files, so no
  linter, test run, mutation run or per-file check was handed it, at any
  rung. The lists now take renamed files, and a renamed file's line ranges
  are the lines edited since its old name. Expect findings on files a
  rename used to hide.
- **A file whose name git prints quoted is now read.** Under
  `core.quotePath` (git's default) a name with a byte above 0x7f (an accent,
  CJK), a quote, a backslash or a control character is printed in double
  quotes with octal escapes. Read literally, it matched no pack's source
  files and the diff auditor had no reader for it, so it was checked by
  nothing. The changed-file lists, the auditor's file headers and the
  line-range diff now unquote it. Expect findings on such files for the
  first time.
- **Otherwise nothing changes for a repository with no `stacks` key.** guardrails
  now reaches everything TypeScript-specific through a language **pack**
  (which files are source, which analyzers gate them, how a tool is
  installed, who owns a file, which tests cover it). A repository that
  configures no stacks has one implicit TypeScript stack at its root, which
  is the behaviour from before. That is held by recorded goldens: twenty
  fixture repositories run through `gate --mode=commit`, `push`, `ci` and
  `verify` with the real analyzers, compared on every build
  (`docs/releasing.md`).
- **`stacks` in `guardrails.config.json` (optional).** A list of
  `{ "pack", "root", "exclude", "wholeProjectTrigger" }` entries says which
  directory is gated by which pack. A changed file belongs to the stack with
  the longest `root` that contains it and whose `exclude` globs do not match
  it; each stack's analyzers see only that stack's files. `wholeProjectTrigger`
  is `always` (the TypeScript default: knip and dependency-cruiser run on
  every commit, as they do today) or `stack-changes` (run the stack's
  whole-project analyzers only when the stack owns a changed file; at ci
  they always run). An entry that cannot be used is dropped, and a block
  with no usable entry falls back to the implicit TypeScript stack, so a
  broken block never turns the TypeScript gates off. Whatever was dropped,
  a whole entry or one key of one, is a `guardrails/stack-malformed` error
  against `guardrails.config.json` at every rung: what the gate cannot read
  in `stacks` is checked by nothing, so it does not pass.
- **A Swift stack runs.** `"pack": "swift"` no longer reports
  `guardrails/stack-unsupported`: this version has the pack. It needs macOS
  with Xcode. A Swift stack's entry takes three keys of its own:
  - `developerDir`: the Xcode developer directory every Swift tool is run
    with (as `DEVELOPER_DIR`). Absent, the environment's `DEVELOPER_DIR`,
    then `xcode-select -p`. If the result holds no `usr/bin/xcodebuild` (the
    Command Line Tools do not), the stack reports one
    `guardrails/analyzer-failed` and runs nothing.
  - `tools`: the exact version (`x.y.z`) of each tool the stack is gated
    with. **A tool runs only if it is pinned here**, and only at that
    version: any other installed version is `guardrails/analyzer-failed`
    naming both. An unpinned tool defaults to off; `"required"` with no pin
    is an error. Move a pin in a change of its own. A key that is not one
    of the tools a Swift stack pins (`ast-grep`, `periphery`,
    `swiftformat`, `swiftlint`, `xcbeautify`, `xcodegen`) is refused, and
    every rung fails on it as `guardrails/stack-malformed`: a renamed or
    misspelled pin (`swiftLint`) would otherwise leave its tool unpinned.
  - `packages`: repo-relative globs of the directories that hold a
    `Package.swift`; the ci rung builds all of them.
- **Swift analyzers, all at the Stop rung, on the stack's changed files:**
  `swift-build` (`swift build --build-tests` of each package a changed file
  is in; compiler warnings block as errors do), `swiftlint`, `swiftformat`
  (`--lint`) and `ast-grep` (`scan`, needs an `sgconfig.yml`). Each runs from
  the stack root with the repository's own tool config. Rule ids are
  `swift-build/<group>`, `swiftlint/<rule>`, `swiftformat/<rule>` and
  `ast-grep/<rule>`. Install the tools with Homebrew; none is an npm package.
- **`swift-test`, at the commit rung, with a coverage floor.** For each
  package a changed file is in (every configured package at ci), it runs
  `swift test --enable-code-coverage`. A failing test of either library
  (XCTest, Swift Testing) is `swift-test/failed` at its file and line; tests
  that do not build or crash are `guardrails/analyzer-failed`. When the tests
  pass and the stack sets `mutate` (repo-relative globs, with
  `mutateExclude` to take files back out), every Swift file in that scope is
  held to 100% line and region coverage until the Swift mutation runner
  gates the stack: `swift-test/uncovered-region` for each region no test
  ran, and `swift-test/untested-target` for a target with files in scope
  that no test target links. The floor is over the whole package, not the
  diff, so it assumes a baseline at 100%. All `swift-test/` rules route to
  the thorough fixer from the first attempt. A package's `.build/` gains and
  loses a `guardrails-test-events.jsonl` during the run.
- **`swift-settings` and `spm-lock`, at the commit rung**, read each
  covered package's manifest through `swift package dump-package` (the
  packages a change touched; every package the stack's `packages` globs name
  at ci, or when the import rules file changed). They run when the Swift
  stack has a changed file (its `wholeProjectTrigger`), and always at ci.
  - `swift-settings`: every Swift target builds in Swift 6 language mode and
    carries the stack's `requiredSettings` (default: warnings as errors,
    strict memory safety, and the upcoming features `ExistentialAny`,
    `InternalImportsByDefault`, `MemberImportVisibility`,
    `NonisolatedNonsendingByDefault`, `InferIsolatedConformances`), written
    as `name` or `name(value)`. A `treatWarning(…, as: .warning)` is a
    finding. Rules: `swift-settings/language-mode`, `/missing`, `/downgrade`.
  - `spm-lock`: every remote package is required with `exact:` and is on
    the stack's `allowlist` (`[{ identity, version, via? }]`) at that
    version, in `Package.swift` and in `Package.resolved`; no branch or
    revision pins, no binary targets, no `unsafeFlags`, and plugins only in
    the package directories `allowPluginsIn` names. **There is no default
    allowlist**: with none configured, every remote package is a finding.
    The allowlist is the owner's decision; an agent asks, and does not add
    an entry. All `spm-lock/` rules route to the thorough fixer.
- **`swift-imports`, at the commit rung**: the Swift stack's architecture
  gate. It reads the import rules file (`importRules` on the stack; by
  default `guardrails-imports.json` at the stack root) and every `import` of
  every Swift target in the covered packages, and reports
  `swift-imports/<rule name>` at the import's file and line. The file is
  `{ "layers": { "<layer>": ["<target or pattern with *>"] }, "forbidden": [...] }`,
  each forbidden entry one of `{ "name", "rule": "undeclared" }` (a module
  of the stack the target does not declare), `{ "name", "from": "<layer>",
"modules": [...] }`, `{ "name", "from": "<layer>", "to": "<layer>" }`
  (`!layer` means everything outside it), or
  `{ "name", "rule": "testable-own" }`. A stack with no rules file holds
  nothing; a rules file with an entry that cannot be read fails the gate
  rather than skip the entry. `swift-imports/` rules route to the thorough
  fixer.
- **An added line in `guardrails-imports.json` is a `tool-config-escape`**
  for the diff auditor: the file holds only the stack's boundaries, and an
  agent does not move them. (The file was already on the fixer denylist.)
- **A Swift stack declares what its import rules hold:**
  `"importCounts": { "rules": 6, "names": 19 }` on the stack. `rules` is the
  entries of the file's `forbidden`. `names` is every layer's members, plus
  for every rule one for each of its keys (`name`, `rule`, `from`, `to`)
  and one for each of its `modules`. Every rung and `sanctions-check` compare them with
  the file, and a difference is `guardrails/import-count-drift`, an error
  on `guardrails.config.json`. This is what catches a rule or a name
  **deleted** from the rules file, which adds no line for the diff auditor
  to flag. A rules file with content and no `importCounts` is the same
  error. Changing a count is the developer's to approve: ask, as for a
  sanction.
- **An added line anywhere inside `stacks` in `guardrails.config.json` is
  a `tool-config-escape`**, whichever pack the entry names: one line does
  not say whether it loosens (`exclude`, `debugTargets`, an emptied
  `requiredSettings`, an approval in `allowlist`, a time limit no mutant's
  build can meet), so each is the developer's to approve. A
  line under `mutate`, `mutateExclude` or `operators` is one wherever it
  stands.
- **A tool pin moved to an exact version is not one.** Under a Swift
  stack's `tools`, an added line that is one pin and nothing else,
  `"swiftlint": "0.66.0",` (`x.y.z` in plain digits, at most a comma after
  it, the stack's `"pack": "swift"` above it), passes the diff auditor.
  Any other value (a range, a tag, `latest`, empty, not a string), the
  lines that open or close `tools`, and a pin in a stack of another pack
  are still findings. A pin taken out adds no line and is printed by
  `sanctions-check`, as before.
- **`sanctions-check` prints what a branch changed in a Swift stack since
  the merge base**, after the new grants and under their own headings: an
  import count that went down, any change to `mutate`, `mutateExclude` or
  `mutation.operators`, and any change to another setting of the stack (a
  deleted line adds nothing for the auditor to see). A stack that is gone
  or new is one line. Printed, not failed on. A repository with no Swift
  stack sees the same output as before.
- **`periphery`, at the commit rung** (pinned in `tools`, like the other
  Swift tools; unpinned it is off). For each covered package it runs
  `periphery scan --format json --retain-public` from the package directory
  and reports each result as `periphery/<hint>` (`periphery/unused`, …) at
  its file and line. Public API is retained; an unused `import` is not
  something Periphery reports. `periphery/` rules route to the thorough
  fixer: removing code that is reached in a way the index cannot see is
  green and wrong.
- **`guardrails init` knows about Swift.** It finds the repository's Swift
  roots (the top-level directory of each tracked `Package.swift`), seeds a
  strict `.swiftlint.yml` under each root once (an existing one is never
  touched), and gives a freshly seeded `guardrails.config.json` a `stacks`
  block with a `swift` stack per root. An existing config is not edited:
  when it has no `swift` stack, `init --plan` says what to add. The seeded
  stack has no `tools` pins, so its lint, format and dead-code tools are off
  until you pin them; `init` installs and pins nothing.
- **Autofix covers Swift.** After an edit to a `.swift` file in a Swift
  stack, `guardrails autofix` runs `swiftformat` and then
  `swiftlint lint --fix` on it.
- **Five SwiftLint rules route to the thorough fixer from the first
  attempt** (`force_unwrapping`, `force_try`, `force_cast`,
  `implicitly_unwrapped_optional`, `discouraged_optional_boolean`): the
  cheapest green fix of each changes what the code does.
- **`--stack=<id>`** on `verify` and `gate --mode=ci` runs only the stacks of
  that pack, so two CI jobs can each run their own tools. An id that is not
  a pack exits 2; one no configured stack uses is an error-severity
  `guardrails/stack-unmatched` violation, because a job that selected nothing
  must not read clean. The commit and push rungs refuse the flag.
- **A violation carries `stack`** (the pack id) in a repository that
  configures `stacks`, in the manifest a fixer reads. It is absent everywhere
  else.

- **The diff auditor reads Swift.** A `.swift` file added or changed on a
  branch is now audited, with a lexer that follows Swift's nested block
  comments, multi-line and raw strings and string interpolation across
  lines. New finding kinds: `swiftlint-disable`, `swiftformat-disable`,
  `swift-format-ignore`, `periphery-ignore`, `ast-grep-ignore`,
  `unchecked-sendable`, `unsafe-isolation`, `preconcurrency`,
  `assume-isolated`, `unsafe-expression`, `force-try`, `force-cast`,
  `force-unwrap`, `fatal-stub`, `test-time-limit`, `compile-escape`,
  `underscored-attribute`, `unsafe-cast`, `retroactive`,
  `availability-hide`, `build-setting-escape` (in `Package.swift`,
  `project.yml` and any `.xcconfig` file) and `tool-config-escape` (in `.swiftlint.yml`, every added
  line but a rule turned on under `opt_in_rules` or `analyzer_rules` and
  `strict: true`: a rule's own settings, `disabled_rules`, `only_rules`,
  `excluded`, `included`, a child or parent config and `strict: false` all
  need the owner's approval, since one line does not say whether it
  loosens; `--disable`, `--exclude` or `--rules` in `.swiftformat`; every
  added line of `.periphery.yml`, where no key tightens the scan; every
  added line of ast-grep's `sgconfig.yml` and of an ast-grep rule file,
  which is known by its `id`, `language` and `rule` keys wherever it
  lives). Swift
  Testing's skips and `guardrails-mutate:disable` report under the existing
  `skipped-test` and `mutation-suppress` kinds. Each can be named in
  `sanctionedSuppressions`, and `guardrails sanction` says what granting it
  costs. **A repository with no Swift files sees no change**: no Swift row is
  ever tested against a `.ts`, `.js` or `.java` line.
- **`debugTargets`** on a `stacks` entry names Swift targets whose files may
  hold `#if DEBUG`; the `compile-escape` finding is not raised there.
- **The fixer may never edit a Swift tool's config.** `.swiftlint.yml`,
  `.swiftformat`, `.periphery.yml`, `sgconfig.yml` and
  `guardrails-imports.json` join
  `package.json` and `guardrails.config.json` on the scope-lock denylist.

- **`swift-mutate`, at the push rung: Swift mutation testing, off until
  you turn it on** (`"analyzers": { "swift-mutate": "required" }`). For each
  package with a changed file in the stack's `mutate` scope, guardrails
  generates mutants of the changed lines itself (seventeen operators, from
  its own Swift lexer), and for each one builds and tests the package in a
  sandbox under `.guardrails/mutation/` (which ignores itself in git). A
  mutant the tests do not catch is `swift-mutate/survived`, at its file and
  line, with what the code was replaced by; a package whose own build or
  tests fail first is `swift-mutate/baseline-failed`. Both go to the
  thorough fixer. It holds the same machine-wide lock a Stryker run does,
  and defers or times out on it in the same words. Runs cost seconds per
  mutant: turn it on with the stack's own timings in hand. A mutant whose
  tests time out is run once more, alone, before it counts as killed, as
  the TypeScript gate does. **A mutant whose build does not finish in
  `buildTimeoutMs` is built once more, alone, too, and if it runs out of
  time again the gate fails on it**: `swift-mutate/build-timeout`, an
  error at the mutant's line that names the limit. No test ran against
  such a mutant, so it is neither a kill nor a compile error, and it is no
  longer dropped from the verdict. If the machine was busy, run the gate
  again. If the compiler cannot build that mutant in time, the one way
  past is `// guardrails-mutate:disable-next-line <operator> -- <why>` on
  the line above it, which the diff auditor reports as a
  `mutation-suppress` for the owner to sanction; the mutant is then
  `Ignored` and never built. The runner's counts show it: in the report
  the mutant is a `CompileError` whose reason ends
  `even when built alone`; the ledger row adds `rebuilt`, `rebuiltAgain`
  and `buildTimeout` (such a mutant is no longer counted in
  `compileError`); the summary
  line adds `N did not build in time`, and a line before it says what
  building again came to. The coverage floor is unchanged by it. A file
  whose brackets do not balance as the runner reads it (code that does not
  compile, or Swift its lexer misreads) ends the package's run as a failed
  gate, naming the file: no mutant can be placed in it, and that is not a
  pass.
- **`mutation` on a Swift stack** sets how that runs: `operators`
  (`"default"` or a list of operator names), `workers` (sandboxes at once,
  default 2), `timeoutFactor` and `timeoutMs` (a mutant's tests may take the
  unmutated run's time, times the factor, plus the allowance; defaults 1.5
  and 5000) and `buildTimeoutMs` (default 120000). A value of the wrong
  shape is a `guardrails/stack-malformed` error.
- **`guardrails swift-mutate --request <file>`** is the runner on its own:
  a JSON request in, a report in Stryker's JSON schema out. Exit 0 means a
  report was written, 2 that the package's baseline failed, 3 anything
  else. The analyzer is what normally calls it.

- **`swift-dupes`, at the commit rung: the Swift duplication check, off
  until you turn it on.** It runs [jscpd](https://jscpd.dev), which is an
  npm package and needs no Xcode. To turn it on: `npm install --save-dev
--save-exact jscpd@5.4.3`, and `"analyzers": { "swift-dupes": "required" }`.
  **5.4.3 is the only version it runs with**; any other is
  `guardrails/analyzer-failed`, because the auditor's rules below were
  measured against that one. It scans every Swift file of the stack that
  git knows (not package manifests, not `.build`) and reports each clone
  group the change touches as `jscpd/code-duplication`, at every member,
  each naming the others, a renamed or reordered copy included.
  `jscpd/` rules route to the thorough fixer. The thresholds are fixed (70
  tokens, 5 lines, similarity 0.85).
- **`dupesExclude`** on a Swift stack is a list of repo-relative globs
  the scan leaves out, for generated Swift that is checked in.
- **The diff auditor holds jscpd's escapes.** A new finding kind,
  `dupes-ignore`: `jscpd:ignore-start` or `jscpd:ignore-end` anywhere on
  an added line of a Swift file, in a comment, a string or code, since
  jscpd honours it in all three. And `tool-config-escape` for every added
  line of jscpd's own config where a Swift stack's scan reads it: under
  the stack's root, `.jscpd.json`, `.config/jscpd.json`,
  `.config/.jscpd.json` and the top-level `jscpd` value of `package.json`.
  **A repository with no Swift stack sees no change at the gate**; its own
  jscpd config is not held. `guardrails audit` and `guardrails sanction`
  do not know the stacks and go by file name, so they can print such a
  line where the gate would pass it. `.jscpd.json` and `jscpd.json` join
  the fixer's denylist.

- **`swift-app-build`, at the push rung: the app target is built.** A
  Swift stack names its app with `"app": { "xcodegen": "ios/project.yml",
"scheme": "DemoApp" }` (the XcodeGen spec, repo-relative, and the scheme
  to build), and pins `xcodegen` in `tools`. At push, when a file of the
  stack changed, and always at ci, the gate runs `xcodegen generate` and
  then `xcodebuild build` of that scheme for a generic iOS device, with
  no simulator and `CODE_SIGNING_ALLOWED=NO`. An `app` whose stack does
  not pin `xcodegen` is `guardrails/analyzer-failed`, not a skipped build.
- **The project is generated on every run, in place**, beside the spec,
  over whatever project is there. A generated project lists files, so a
  stale one builds clean without a file added since. Keep the generated
  `.xcodeproj` out of git; a repository that commits it will see it
  rewritten.
- **What it reports.** An error is `swift-app-build/<issue type>` at its
  file and line (`swift-app-build/swift-compiler-error`), or at the spec
  when it is in no file (a link failure is `swift-app-build/error`). A
  warning in a file of the repository blocks like an error; the warnings
  a build raises that are in no file are not reported. A spec XcodeGen
  refuses is `swift-app-build/project-spec`, with what XcodeGen said. A
  scheme the project does not have, a killed build and an unreadable
  result are `guardrails/analyzer-failed`.
- **What it leaves on disk:** the derived data, under `<stack
root>/.build/guardrails-app-build/`, with a `.gitignore` of its own, so
  the next build is incremental. It is the size of a build and is never
  deleted by the gate. Xcode also writes `.swiftpm/xcode/` inside each
  local package the app depends on; ignore `.swiftpm/`.
- xcbeautify is not used by any analyzer, and a stack need not pin it.

## Instructions this supersedes

- **Any instruction to commit part of a file** (`git add -p`, "stage only
  the hunks that belong to this change") in a repository whose commit gate
  is guardrails: the gate now refuses the commit while the rest of that file
  is unstaged. Stash the rest with `git stash --keep-index`, commit, then
  `git stash pop`.

## What to wire

- Nothing. Add a `stacks` block only when a second language arrives in the
  repository.
