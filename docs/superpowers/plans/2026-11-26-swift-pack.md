# Plan — the Swift pack, first half (GR-01, GR-02, GR-03, GR-04, GR-14)

Design: `docs/superpowers/specs/2026-11-26-swift-pack-design.md`. The
owner's questions and rulings: that design's "Owner decisions". Branch: `sprint/swift-pack`, from `53b24da`
(guardrails-core 0.19.0).

Every step is test-first and green on its own. After a change under
`guardrails-core/src/`, `npm run build` before trusting a gate. No
suppression, no sanction, no golden edit after step 1.

## Environment notes for whoever runs this

- Node 24 is required (`engines`, `engine-strict`).
- The suite used to assume an ordinary developer machine: run as root, seven
  permission tests could not fail closed (`chmod` is ignored), and a global
  `NODE_PATH` that provides `typescript` broke four "no typescript installed"
  tests. Fixed on this branch on the owner's decision (see the verification
  log and the design's Owner decisions, 7); the suite now passes in both environments.

## 0. Documents

- [x] The design and this plan, committed first.
- [x] A questions file at the repository root, started with the brief's six
      questions, appended to as the work raised more. Retired at the end:
      its entries and rulings are the design's "Owner decisions".

## 1. GR-01 — parity goldens

1. `test/parity/fixture.ts`: materialise a fixture descriptor into a temporary
   git repository (`main` with the base files committed; a `work` branch with
   the change staged), with `GIT_*` stripped from the environment and a
   `node_modules` symlink. Unit-tested without any analyzer.
2. `test/parity/normalise.ts`: the fixture path (and its realpath) to
   `<root>`, and nothing else. Unit-tested on literal strings.
3. `test/parity/run.ts`: run one command through `runCommand` with real
   `spawnExec`, capture exit code, stdout, stderr.
4. The fixtures (`test/fixtures/parity/*.json`): `clean`, one per analyzer,
   one per audit kind, `sanctioned`, `outside-source`.
5. `test/parity.test.ts`: every fixture and command against its golden;
   `PARITY_RECORD=1` records; a missing golden fails; the golden set equals
   the fixture-and-command set. Stands down under mutation.
6. Record the goldens at the branch base, before any change under `src/`.
7. Verification, done by hand and recorded here: change one adapter's message,
   see the suite fail, revert.
8. `guardrails-core/docs/releasing.md`: the consumer parity procedure.

## 2. GR-02 — the pack seam

1. `packs/pack.ts`: `StackPack` (generic in its analyzer type, so no type
   has to move out of the orchestrator), `StackConfig`, `StackContext`.
2. `packs/stacks.ts`: the implicit stack, `stackOf`, `perStack`, `packOf`.
3. `packs/typescript-files.ts`: the three file predicates move here from
   `verify/git.ts`; tests change import paths only (list below).
4. `typescriptPack(analyzers)` and the registry; `selectAnalyzers` reads the
   pack's table; `missingToolViolation` takes `pack.installHint`;
   `runAutofix` goes through `pack.autofix`; package attribution through
   `pack.ownerOf`; related tests through `pack.coveringTests`.
5. `config.ts`: `pickStacks` with the implicit default, per-entry warnings,
   root normalisation, per-pack `wholeProjectTrigger` default, the Swift keys.
6. `upgrades/unreleased.md`: "no action".
7. Verification: the full suite, the goldens, Stryker on the changed lines.

Test files touched by the seam (import paths only):

- `guardrails-core/test/verify/git.test.ts`: `isConfigFile`, `isTestFile`
  and `isTypeScriptFile` are imported from `src/packs/typescript-files.js`
  instead of `src/verify/git.js`. Nothing else in the file changed.

No other existing test was edited for the seam. Four files gained tests and
changed no existing one: `test/config.test.ts` (`stacks` parsing),
`test/covering-tests.test.ts` (`coveringTestsFinder`, `withRelatedTests`),
`test/autofix.test.ts` (routing across stacks) and `test/parity.test.ts`
(the explicit-stack run). New files: `test/packs/stacks.test.ts`,
`test/packs/typescript.test.ts`, `test/verify/stacks.test.ts`,
`test/cli-stacks.test.ts`.

## 3. GR-03 — multi-stack scoping

1. `packs/stacks.ts`: `stackOf(file, stacks)` (longest root, `exclude`),
   `partitionByStack`.
2. `changedFiles` returns every changed file; each stack filters with its
   pack. TypeScript's list is unchanged (test).
3. `selectAnalyzers` per stack; `wholeProjectTrigger`; ci always runs
   whole-project analyzers.
4. `VerifyOptions.stacks`, `.packs`, `.stack`; `guardrails/stack-unsupported`.
5. `Violation.stack`, stamped only when `stacks` is configured.
6. `--stack=<id>` on `verify` and `gate --mode=ci`; unknown id exits 2.
7. Tests: a dummy second pack; web-only and second-stack-only diffs; a
   TypeScript-only `stacks` block reproduces the goldens; no Swift stack
   selects zero Swift analyzers.

## 4. GR-04 — the Swift lexer and auditor rows

1. `src/swift-lexer/`: the lexer, test-first, 100% mutation score, no
   suppression (`test/swift-lexer.test.ts`).
2. `audit.ts`: the per-extension lexer table beside the JavaScript lexer
   (whose sanctioned region is not moved or reworded); `languages` on
   `Signature`; `.swift` auditable; lexer state carried across the lines of a
   hunk; optional `readSource` for the state at a hunk's first line.
3. The rows, one at a time (`test/audit-swift.test.ts`), each with a positive
   case, the non-match contexts and the interpolation match.
4. `force-unwrap` as a token rule.
5. `pkg` rows for `Package.swift` and `project.yml`.
6. `tool-config-escape` for `.swiftlint.yml`, `.swiftformat`,
   `.periphery.yml`.
7. `debugTargets` exemption for `compile-escape`.
8. `DENIED_FILE_NAMES`.
9. Opt-in tests: no Swift row matches a `.ts` file; no existing row matches a
   `.swift` file; goldens unchanged.

## 5. GR-14 — the mutation generator

1. `.dependency-cruiser.cjs`: `swift-mutate-is-standalone`, with a test that
   a forbidden import is reported.
2. `src/swift-mutate/generate.ts`: tokens in, mutants out; range
   intersection; the disable directive; locations.
3. `src/swift-mutate/operators.ts`: the seventeen operators, one at a time.
4. Stryker at 100% on `src/swift-mutate/**`.

## Not this lane

GR-05 to GR-13 and GR-15 to GR-20: the releases, the consumer's bumps, the
Swift tool adapters, the runner's sandbox loop, the app build, `init`
detection for Swift, the tripwires. What they need from the owner is listed
in the design's "Owner decisions" (14, and the rest of 6).

## Verification log

### GR-01

- Environment check on a clean `main` (`53b24da`), Node 24: `npm ci`,
  `npm run build`, `npm run typecheck`, `npm run lint` exit 0; `npm test`
  115 files, 4,264 tests passed (with the two environment conditions in
  the design's Owner decisions, 7, removed).
- Goldens recorded at `53b24da` with no change under `src/`: 20 fixtures,
  four commands each. Replayed twice with identical results.
- Cost: the parity suite takes about 23 s of wall-clock time on the cloud
  machine (about 60 s of CPU), real Stryker run included, with fixtures run
  five at a time.
- Step 7, by hand: `'Unused file'` changed to `'Unused file!'` in
  `verify/knip-adapter.ts`; `parity.test.ts` failed on the `knip` fixture,
  naming the changed message in both the printed line and the manifest;
  reverted.

### GR-02 and GR-03 (commit `de1e2f7`)

- One commit for both: their hunks interleave in `verify/index.ts`
  (`selectAnalyzers` and `runVerify` are where the seam and the scoping
  meet), and splitting them would have left an intermediate commit whose
  `runVerify` was neither.
- Full suite: 123 files, 4,470 tests. `tsc`, ESLint, knip, dependency-cruiser
  clean.
- Parity: all 20 goldens unchanged, and unchanged again with an explicit
  TypeScript-only `stacks` block (the `stack` stamp aside; the test counts
  the stamps).
- Commit gate, first attempt: blocked. 15 surviving mutants out of 1,374 on
  the changed lines, and four duplication findings. Fixed in code and tests,
  none suppressed:
  - `perPack` in `packs/stacks.ts` replaced three `packOf(…)?.method` call
    sites whose optional chain no test distinguished;
  - `noFiles()` replaced seven `{ files: [], … }` returns in `changedFiles`,
    which had been killable only while the list was filtered at source;
  - `repoRelative` was a copy of `timeout-meter.ts`'s: one shared module now;
  - `verifySettingsOf` and `stackAwareContext` in `cli-core.ts` replaced
    three field-by-field config mappings and two preambles;
  - tests added for the default `resolveBin`, a missing pack in `autofix`,
    package attribution of an audit finding through the gate, an empty
    `stacks` list, a failed git listing, and a whole-project analyzer in
    `isAnalyzerSelected`.
- Commit gate, second attempt: passed (1,494 mutants in scope, none
  surviving).
- Two dogfooding findings recorded in `plan.md` ("Roadmap: fixer-loop
  hardening"): the fixer agents are not loadable in a session that starts
  before the first build, and `dupes` paired two unrelated interfaces.

### GR-04

- The lexer (`src/swift-lexer/`, eight files, about 740 lines) was built
  test-first by a delegated agent in its own worktree against a written
  contract, then reviewed and copied in: 312 tests, including a seeded
  robustness run (3,000 pseudo-random lines threaded through the state,
  asserting termination and that every character lands in exactly one
  token). Its Stryker run over `src/swift-lexer/**`: 331 mutants, 262 killed,
  19 timeouts (infinite-loop mutants of the main loop), 0 survived, 0
  without coverage, 50 ignored (the repository's `StringLiteral` exclusion).
  No suppression. Its documented limits are in `swift-lexer/index.ts` and
  pinned by tests.
- The rows: `test/audit-swift.test.ts` holds every code row to the matrix
  (code and interpolation are findings; line comment, doc comment, nested and
  multi-line block comment, string, multi-line string, raw string and
  backtick identifier are not) and every directive row to its own; plus the
  precision cases, the test-target and debug-target scopes, the settings
  rows, the hunk-state cases and the two opt-in guarantees.
- `audit-swift.ts`, `audit-tool-config.ts` and `audit.ts` under Stryker:
  first run 37 survivors (whitespace variants of the patterns, and seven
  structural mutants no input could tell apart). Samples added for the
  first kind; the second kind redesigned away (rows carry a scope instead of
  being spread conditionally; the readers take one argument, not a line and
  an `isAdded` flag whose answer the caller discarded; the tool-config
  lookup has no default branch to empty). Second run: 416 killed, 0
  survived, 390 ignored (`StringLiteral`, and the JavaScript lexer's
  sanctioned region, which was not moved or reworded).
- Full suite: 126 files, 5,416 tests. Goldens unchanged.
- `swift-mutate-is-standalone` and `swift-mutate-entry-points` added to
  `.dependency-cruiser.cjs` with the lexer, since the lexer is inside the
  boundary. By hand: a probe file in `src/swift-lexer/` importing `../exec.js`
  made `npm run depcruise` fail with
  `error swift-mutate-is-standalone: …/zz-probe.ts → …/exec.ts`; removed.

### GR-14

- Built by the same delegated agent on its lexer, against a written brief
  (the API, the seventeen operators, the rules that keep a mutant
  well-formed, the test matrix), then copied in and checked here: `tsc`,
  ESLint, knip, dependency-cruiser (both boundary rules) and `fallow dupes`
  clean; 645 tests in `test/swift-mutate.test.ts` and
  `test/swift-mutate-structure.test.ts`.
- Its Stryker run over `src/swift-mutate/**`: 1,026 mutants, 824 killed, 1
  timeout, 0 survived, 0 without coverage, 201 ignored (`StringLiteral`). No
  suppression. The lexer was not changed.
- Spot check by hand: a 19-line Swift file through `generateMutants`, each
  mutant applied and read. 35 mutants; none in the doc comment or in string
  text; the interpolation mutated; `Array<Int>` untouched; the
  comma-separated `guard` left alone by `GuardNegation`; the
  `disable-next-line` directive marking exactly its operator `Ignored`.
- Rules the agent added beyond the brief, each tested: `==` between two
  capitalised names is a generic constraint and is skipped; an infix swap
  directly after `func` or `operator` is a declaration and is skipped; `+`
  and `+=` with a string literal or `[` operand are concatenation and are
  skipped; `repeat … while` is skipped; macro lines and macro arguments are
  excluded with compiler directives. `.first(where:)` ↔ `.last(where:)` is
  not built (`last(where:)` needs a bidirectional collection).
- Known limits, in `swift-mutate/index.ts` and the tests: with no types, `a +
b` over two string variables still becomes `a - b`, and `.first` on a
  `Set` still becomes `.last`; both fail to compile and would count toward
  the compile-error tripwire.
- The six infix swap tables were first written as strings, which this
  repository's Stryker config does not mutate. On the owner's decision they
  are now data (`swap-tables.ts`, one `[from, to]` direction per entry): 29
  array mutants and 6 block mutants there, all killed, and no clone reported,
  so no `duplicates.ignore` entry was added.

### The branch as a whole (head of the lane)

- `npm run typecheck`, `npm run lint`, knip, `npm run depcruise`: clean.
- The pre-push hook's three steps, run by hand because the remote refused
  the push itself (see the hand-off):
  - `gate --mode=push`: passed. 3,294 mutants on the branch's changed lines,
    none surviving; a handful of timeouts, each re-tested alone and kept as
    killed, as the gate does.
  - `npm run test:coverage`: 128 files, 6,061 tests, 99.7% of statements and
    lines.
  - `npm run check:graph`: 0 above threshold.
- One flake seen, twice in four full-suite runs:
  `drift/stryker-timeout.test.ts` ("blocks nothing, cold or seeded") asserts
  that no mutant of its fixture needs a timeout retest, with a one-second
  `timeoutMS`. With five parity fixtures running real tools at once on a
  four-core machine, one did. It passes alone and in a quiet full run. The
  parity suite now runs two fixtures at a time (`FIXTURES_AT_ONCE`).
- Parity suite cost after that change: recorded in the design's Owner decisions, 4.

### Decisions taken with the owner after the first hand-off (2026-11-27)

- `guardrails/stack-unsupported` is an error, not a warning (`41300b9`).
- The Swift Testing trait rows stay scoped to test-target paths.
- The parity suite stays in `npm test`.
- A golden may change with `package-lock.json` alone
  (`docs/releasing.md`).
- The generator's swap tables are data, with no duplication ignore.
- The 11 environment-dependent tests are fixed on this branch (entry 7).
  Existing test files changed for that, and for nothing else:
  `test/gate-run-log.test.ts`, `test/run-log.test.ts`, `test/ship.test.ts`,
  `test/repo-source.test.ts`, `test/typescript-loader.test.ts`,
  `test/import-graph.test.ts`, `test/gate.test.ts`. Verified by running the
  whole suite twice, as root with `NODE_PATH` set and through the
  ordinary-user wrapper: 128 files, 6,061 tests, both green.
- `'java'` is not reserved as a pack id; the un-anchored SwiftLint and
  SwiftFormat rows, the split of the Swift rows into their own file, and the
  deferral of the import-rules and runner-config escape rules all stand.
- `guardrails/staged-differs` (the design's Owner decisions, 16): the commit rung
  refuses a staged file that differs on disk. Reproduced first with the
  `dupes` fixture (staged clone pair blocks; with one working copy edited,
  the gate exited 0), then built test-first:
  `test/verify/staged-differs.test.ts` and a real-git case in
  `test/parity.test.ts`. The diff of `test/parity/goldens/` is empty.
- Baseline (the design's Owner decisions, 3): the 0.14.2 CLI, built from tag
  `v0.14.2` in a scratch directory, was run over all 20 fixtures and four
  commands. 80 of 80 results are identical to the 0.19.0 goldens.

## The second half (macOS lane, branch `sprint/swift-pack-2`)

Design: the same document, "The Swift pack, second half". Order: GR-07,
GR-09, GR-08, GR-11, then GR-15 and GR-10 if time allows. Every step is
test-first; each adapter is written against output recorded from the real
tool first.

### Verification log, second half

#### Live suite runs (`npm run test:swift-live`)

| when (local)     | head                                    | versions                                                                                                                           | result                                                                                                               |
| ---------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 2026-11-26 21:28 | `fa13278`                               | Xcode 26.6, Swift 6.3.3, SwiftLint 0.65.1, SwiftFormat 0.64.7, ast-grep 0.51.3, Periphery 3.8.0, XcodeGen 2.46.0, xcbeautify 3.2.1 | 29 passed (first recording, then a replay)                                                                           |
| 2026-11-26 22:16 | `45a9127`                               | the same                                                                                                                           | 40 passed, three runs in a row (34 scenarios and pins, 6 end-to-end). One earlier run failed once: see GR-07 below   |
| 2026-11-26 22:47 | `cc0eb65` + GR-09 in the tree           | the same                                                                                                                           | 47 passed, twice (39 scenarios and pins, 8 end-to-end, two of them `swift-test`); 84 s                               |
| 2026-11-26 23:42 | `286de30` + `swift-imports` in the tree | the same                                                                                                                           | 59 passed (45 scenarios and pins, 14 end-to-end); 106 s                                                              |
| 2026-11-26 23:55 | `c438b5d`                               | the same                                                                                                                           | 60 passed (45 scenarios and pins, 15 end-to-end); 85 s. A full re-record straight after left every fixture unchanged |

#### GR-07

- Recorded first: 21 scenarios (`test/swift-tools/scenarios.ts`), each run
  through the real tool into `test/fixtures/swift-tools/`.
- What the recordings showed that the plan did not say: SwiftLint without an
  Xcode developer directory dies by SIGTRAP (the exit code reads 0 with a
  signal, or 133 through a shell); SwiftLint reports `/tmp/…` for a file
  passed as `/private/tmp/…`; a broken `Package.swift` is reported on stderr
  in the default diagnostic style, twice, whatever `-diagnostic-style` says;
  an error stops the build before later warnings are printed; ast-grep's
  stream order differs between runs; ast-grep exits 3 with no `sgconfig.yml`.
- The four parsers and the version reader (`src/swift-pack/`): 57 tests,
  Stryker over `src/swift-pack/**` 255 killed, 0 survived, 0 without
  coverage (`StringLiteral` excluded, as everywhere).
- The runners, the toolchain check, the pin check and the pack
  (`analyzers.ts`, `toolchain.ts`, `packs/swift.ts`, `packs/swift-files.ts`,
  `packs/swift-stack-keys.ts`): Stryker over `src/swift-pack/*.ts` and the
  two pack files, 507 killed, 3 timeouts, 0 survived, 0 without coverage.
  First run 13 survivors and 2 without coverage: four redundant conditions
  removed (a `slice`, a `spawnFailed` check the exit code already covers, an
  empty-patterns shortcut, an optional field that a union replaced), a stub
  `coveringTests` replaced by a real one, and tests added for the rest.
- The commit gate's own Stryker run on `45a9127` passed (the lock was free
  for that commit; on the two before it the lock was busy and mutation was
  deferred to the push rung).
- Parity: `test/parity.test.ts`, 43 passed, no golden changed, after the
  failure helpers moved to `verify/analyzer-failure.ts` and the Swift pack
  joined the registry (76 s on this machine).
- Targeted suites after registration: `test/verify`, `test/packs`,
  `test/swift-pack`, `cli-stacks`, `commit-gate`, `gate`, `autofix`,
  `config`, `cli-core`, `peer-dependencies`, `scaffold`: 58 files, 2,456
  tests, 2 failing as expected (the two existing tests named in the design),
  then green. The whole suite has not been run on this machine in this lane
  (it is queued behind the machine's push gates, by the coordinator's rule).
- Live, end to end (`pack.live.ts`): the registered pack found the type
  error (`swift-build/error` at `Broken.swift:2`), the force cast and force
  unwrap, the six ast-grep findings with every suppression form honoured,
  refused SwiftLint at a wrong pin and a Command Line Tools developer
  directory, and autofix reformatted the unformatted file so the next
  `swiftformat --lint` was clean for it.
- One live run failed once and did not reproduce: `swiftformat --lint` over
  the package's seven Swift files returned no finding for `Shout.swift`.
  Alone and in three further full runs it returned the `indent` finding.
  Listed under GR-07's open questions.
- Dogfooding findings from this half are in `plan.md` ("Roadmap: fixer-loop
  hardening"): the scope-lock and shared code, advisory deferrals counted as
  violations, `staged-differs` routed to a fixer, an autofix that converts
  one lint error into another.

#### The whole suite, once, at `6b07950` (GR-07 complete)

- `npx guardrails-core lock --timeout=14400 -- npm test`, from a clean clone
  at `6b07950` (so that work in the tree could not race it): **137 files,
  6,271 tests passed**, rc 0, 106 s. The lock queued it 390 s and it held
  the lock 107 s.
- Two earlier attempts ran nothing. The first resolved `npx guardrails-core`
  to another checkout's build and was refused (a fresh `npm install` or
  `npm ci` does not create `node_modules/.bin/guardrails-core`, because
  `dist/` is built after the bin-link step; a second
  `npm install --ignore-scripts` creates it). The second was stopped while
  queued, at the coordinator's request, during an unrelated lock incident on
  the machine. Recorded in `plan.md`.

#### GR-09

- Recorded first: five `swift test` scenarios (a failure of each library
  with a known issue; passing with unrun code, a code-free file and a
  target nothing tests; XCTest only; tests that do not build;
  `--show-codecov-path`), each keeping the event stream and the coverage
  export the tool wrote.
- What the recordings showed: Swift Testing's stdout and xUnit output carry
  no file path, and the event stream does; no coverage export is written
  when a test fails; a file with no executable code is absent from the
  export, as is a whole target no test links; an event stream is written
  even with no Swift Testing test.
- `swift-test-adapter.ts`, `coverage-floor.ts`, `mutation-scope.ts` and the
  runner in `analyzers.ts`: 181 tests in `test/swift-pack`. Stryker over
  `src/swift-pack/*.ts` and the Swift files of `src/packs/`: every mutant
  killed (first run of the two new adapters 26 survivors, most of them
  because a `describe` parsed a recording while the suite was being
  collected; that call moved into the tests, redundant conditions were
  removed and inputs added for the rest).
- Targeted suites: `test/swift-pack`, `test/verify`, `test/packs`,
  `loose-rules`, `config`: 1,609 tests green. The whole suite and the parity
  goldens have not been re-run since `6b07950`; `verify/index.ts` is
  unchanged since then.
- One existing test changed: `test/verify/stacks.test.ts` lists the Swift
  table's fifth analyzer.

#### GR-08

- Recorded first: `swift package dump-package` of a manifest with one of
  everything (strict and loose settings, a local dependency, a remote one
  under each requirement kind, a binary target, a plugin and its use), of a
  minimal one and of a broken one; Periphery over dead code, over clean
  code, and with a missing index store. `Package.resolved` was recorded once
  by hand from `swift package resolve` (it needs the network, which the
  live suite must not) and is kept as text.
- What the recordings showed: `dump-package` resolves nothing and needs no
  network; Periphery exits 0 with or without findings, and its JSON key
  order differs between runs (the recorder now canonicalises it);
  `--skip-build` with no index store exits 1.
- `manifest.ts`, `swift-settings.ts`, `spm-lock.ts`, `swift-imports.ts`,
  `periphery-adapter.ts`, `manifest-analyzers.ts`, `list-of.ts` and the
  table in `analyzers.ts`: 288 tests in `test/swift-pack`; Stryker over each
  file with every mutant killed. The usual first-run survivors were `?? []`
  fallbacks no input can tell from a non-empty default; each was removed by
  restructuring rather than tested around.
- A bug the tests found before any tool did: `@testableish import X` read
  as testable (a substring match), fixed to match whole words.
- Config keys `allowlist`, `allowPluginsIn`, `requiredSettings` and
  `importRules`: `test/config.test.ts`, every mutant of
  `packs/swift-stack-keys.ts` killed.
- The auditor's rule for `guardrails-imports.json`:
  `test/audit-tool-config.test.ts`, every mutant of `audit-tool-config.ts`
  killed.
- Parity: 43 passed, no golden changed, after the loose-rule, default-mode
  and auditor changes (`883d8ee` + the tree).
- Targeted suites: 60 files, 2,632 tests green (parity included). The whole
  suite has not been re-run since `6b07950`.
- Existing tests changed: `test/verify/stacks.test.ts` (the Swift table's
  list) and `test/verify/analyzer-policy.test.ts` (one more pinned tool in a
  table of them). Nothing else.

#### GR-11

- `swiftlint rules`, on this machine, showed that five of the plan's ten
  opt-in rules are on by default in 0.65.1 (`force_cast`, `force_try`,
  `blanket_disable_command`, `superfluous_disable_command`,
  `duplicate_conditions`); the seed lists the five that are opt-in.
- Detection, the seed, the seeded `stacks` block and the plan's note:
  `test/scaffold/detect.test.ts` and `test/scaffold/swift-init.test.ts`;
  390 scaffold tests green; every mutant of the changed lines of
  `scaffold/detect.ts`, `plan.ts`, `seeds.ts` and `templates.ts` killed.
- Live: the seeded `.swiftlint.yml` is accepted by the real SwiftLint as
  written, and both findings on the fixture come out as errors.
- Existing tests changed: `test/scaffold/detect.test.ts` (the list of git
  commands `detect` runs gained `ls-files`), and the three `RepoFacts`
  literals in `templates.test.ts`, `plan.test.ts` and `apply.test.ts` (one
  new field).

#### The whole suite, at the end (`eae1d6a`: GR-07, GR-09, GR-08 and GR-11)

- `npx guardrails-core lock --timeout=14400 -- npm test`, from a clean clone
  at `eae1d6a` (the handoff commit; its code is `c438b5d`'s): **147 files,
  6,471 tests passed**, rc 0, 87 s. The lock was free: queued 11 ms, held
  88 s. That is ten files and 200 tests more than at `6b07950`, all of them
  this lane's.
- Just before it, at the same code: the parity goldens with the Swift,
  scaffold, config, auditor and gate suites, 73 files, 3,434 tests, no
  golden changed; and the live suite, 60 passed, with a full re-record
  leaving every fixture unchanged.
- Never run on this branch: the push gate (`gate --mode=push`,
  `test:coverage`, `check:graph`). Nothing was pushed.

## GR-15 (macOS lane, continued by a second session on `sprint/swift-pack-2`)

Design: the same document, "GR-15 — the mutation runner". Order: measure by
hand, design, then the report (against the reader that consumes it), the
request, the sandbox, the worker loop, the plan, the entry point, the CLI
command, the live case; then the analyzer; then the owner's two decisions
(the design's Owner decisions, 10 and 21).

### Verification log, GR-15

#### Measured by hand, before the design (Xcode 26.6, Swift 6.3.3)

A package `Core` with a local dependency `../Base`, in a scratch directory:

- mirrored with `rsync -a --delete --exclude .build` (openrsync, protocol
  29), it builds at the mirror's path, and `../Base` resolves only when
  `Base` is mirrored beside it;
- cold `swift build --build-tests` 6.6 s; `swift test --skip-build --filter
CoreTests` 1.7 s; per mutant, warm, build 1.1 to 2.7 s and test 1.0 s;
- a mutant of the original's byte length, written straight after a restore,
  is rebuilt;
- `--filter` twice is a union; a filter that matches nothing runs no test
  and exits 0;
- an anchored `--exclude /.guardrails/mutation` keeps a sandbox store out
  of a mirror of the directory that holds it, and a nested directory of the
  same name is still copied;
- **`swift test` runs its tests in `swiftpm-testing-helper`, which is in a
  process group of its own.** After SIGKILL or SIGTERM to `swift test`'s
  group the helper is still running (reparented to launchd, spinning on the
  hanging mutant). After SIGINT to the group, `swift test` stops it: closed
  in about 50 ms, nothing left.

#### The runner (`fdbbd9d`)

- `test/swift-mutate-{report,request,sandbox,worker,plan,run}.test.ts` and
  `test/cli-swift-mutate.test.ts`: the toolchain is a script of results.
  The report is held against `isStrykerReportJson` and `parseStrykerJson`,
  the reader that consumes it.
- Live, `test/swift-live/mutate.live.ts`, through `runCommand` and
  `spawnExec`: nine mutants of two files over a package with a local
  dependency, two workers. Six killed, one survived (`>=` to `>`, the
  boundary the tests miss), one timed out (`while left > 0` to `while
true`) with nothing left running out of the sandboxes afterwards, one
  compile error (`first + second` over two strings to `-`, with the
  compiler's own words as its reason). The package itself is untouched and
  has no `.build`; each sandbox ends holding the original sources. A second
  run from the warm sandboxes, after a change to the package, gives the
  same verdicts. A package whose tests fail exits 2 with what they said.
- **A fact the design had guessed wrong:** with warnings as errors on the
  target, a condition made constant (`if true`, `while false`) still
  compiles. The compiler does not warn of the branch it makes unreachable,
  so those mutants are killed or survive on the tests, and do not count
  toward the compile-error share.
- Both boundary rules hold (`npm run depcruise`); the runner imports no
  `child_process`.

#### The analyzer (`086dc97`)

- `test/swift-pack/{mutation-request,swift-mutate-analyzer,swift-mutate-wiring}.test.ts`.
- Live: the registered analyzer, started through the **built** CLI as a
  process of its own, over the same fixture: the request it wrote names
  `Packages/Base` as a local dependency and `CoreTests` as the filter, both
  read from the real `swift package dump-package`; one violation,
  `swift-mutate/survived` at `Tier.swift:4`.
- Existing tests changed: `test/verify/stacks.test.ts` (the Swift table's
  list gained `swift-mutate`). The lock's two violation builders moved from
  `verify/index.ts` to `verify/lock-violations.ts` unchanged;
  `test/verify/stryker-lock.test.ts` passes as it was.

#### The live suite, whole, at `ffd6e21`

- `npm run test:swift-live`, 2026-11-27 10:19, the same pinned versions as
  the table above: **71 passed** (45 scenarios and pins, 15 end-to-end, 11
  mutation), 112 s. The mutation fixture's baseline build was 4.8 s cold
  and 0.6 s from a warm sandbox. Not re-recorded: this session added no
  recorded scenario.

#### The counts and the report (entries 10 and 21)

- `test/swift-pack/{import-counts,stack-changes}.test.ts`,
  `test/verify/import-counts.test.ts`, `test/cli-swift-approvals.test.ts`,
  and new cases in `test/audit-tool-config.test.ts` and
  `test/config.test.ts`.
- Existing tests changed: `test/audit-tool-config.test.ts`
  (`guardrails.config.json` moved from the files with no rule to the files
  with one).
- Parity: `test/parity.test.ts` passed after each of the three code
  commits' changes; `git status` shows no golden changed.

#### The whole suite and the push rung, locked, at `ffd6e21`

- One lock command from a clean clone (`npx guardrails-core lock
--timeout=14400 -- sh -c 'npm test && npx guardrails-core gate
--mode=push --base=7ddc535'`), cleared by both coordinators. Queued 52 min
  8 s behind other lanes' gates; held 5 min 29 s.
- `npm test`: rc 0, **161 files, 6,766 tests passed**, 81 s.
- `gate --mode=push --base=7ddc535` (this session's changed lines): rc 1,
  4 min 7 s. **2,132 mutants over 23 files: 1,618 killed, 18 survived, 496
  ignored** (`StringLiteral`), none without coverage. Ten timed out in the
  full run and all ten were re-scored when re-tested alone. No other
  push-rung analyzer reported anything.
- The 18, killed in `d6d868e`: thirteen were guards that only satisfied
  the compiler or fallbacks nothing could observe (a `typeof` beside a
  `Number.isFinite`, a filter used only once every result had passed, an
  optional chain on an index that is always there, an empty-array default
  that reads as nothing either way) and were restructured away; five were
  behaviour no test looked at, and got tests. One exposed a real miss: the
  rule for `guardrails.config.json` read a key only at the start of a line,
  so a stack written on one line that set `mutate` was not flagged.

#### The push rung again, locked, at `d6d868e`

- `gate --mode=push --base=7ddc535` from a clean clone: queued 18 min 43 s,
  held 3 min 46 s, rc 1. **2,126 mutants: 1,631 killed, 1 survived, 494
  ignored**; two timed out and both were re-scored. The one survivor: in
  the rule for `guardrails.config.json`, a scope key that is not the last
  key on its line was flagged by code no test reached. A test now holds it.

#### The owner's four rulings of 2026-11-27, built after GR-15

- **Entry 22, the re-test** (`273c4b4`): a timed-out mutant is run once
  more, alone, after the workers finish. `test/swift-mutate-worker.test.ts`
  and `-run.test.ts`; live, the fixture's endless loop times out twice and
  stays killed, and the ledger row says `retested: 1, rescored: 0`.
- **Entry 21's gap** (`ab63947`): `names` counts every key and module of a
  rule.
- **Entry 19, XcodeGen 2.49.0** (`98c275e`): `brew upgrade xcodegen`, the
  pin, the re-recorded version line. Live suite at the new pin: 71 passed,
  124 s. No project has been generated with 2.49.0.
- **Entries 14 and 18, the macOS CI job** (`c2c9c96`): written, and never
  run on a real runner. The runner-images README for `macos-26` (image 20261117) was read for what the image carries; the installer was run on
  this machine as it is (all six tools left alone) and forced (all six
  installed from their releases, checksums matching, each reporting its
  pin); and the whole live suite passed, 71, with `PATH` led by those
  installed copies and the developer directory named through
  `SWIFT_LIVE_DEVELOPER_DIR`.

#### The whole suite and the push rung, locked, at `fcbee4d` (green)

- One lock command from a clean clone: `npm test`, then `gate --mode=push
--base=7ddc535`. Queued 27 min 55 s; held 7 min 7 s; rc 0.
- `npm test`: rc 0, **161 files, 6,790 tests passed**, 90 s. The parity
  goldens are in it.
- The push rung over everything this session added: rc 0, 5 min 36 s.
  **2,210 mutants over 24 files: 1,668 killed, 37 timed out, 505 ignored,
  none survived, none without coverage.** 47 timed out in the full run; the
  gate re-tests at most ten alone (`mutationTimeouts.retestLimit`), all ten
  were re-scored and none survived, and the other 37 stay counted as killed
  without a second look. The two runs before this one had 10 and 2
  timeouts: the machine was busier for this one.

#### The push rung over the whole second half, locked, at `fcbee4d` (green)

- `gate --mode=push --base=73f56f7` from a clean clone: the 28 commits of
  both sessions on `sprint/swift-pack-2`, so the first session's 17 commits
  met the push rung for the first time. Queued 4 min 6 s; held 7 min 16 s;
  rc 0.
- **4,571 mutants over 48 files: 3,493 killed, 3 timed out, 1,075 ignored,
  none survived, none without coverage.** Seven timed out in the full run
  and were re-tested alone; all seven were re-scored.
- Every other push-rung analyzer was clean. `test:coverage` and
  `check:graph`, the rest of the pre-push hook, were not part of this run.

## GR-10 (a sixth session on `sprint/swift-pack-2`)

Design: "GR-10 — `swift-app-build`, the app-target build" in the design
doc. Built in three commits after it: the `app` key, the analyzer, the
documents.

### Verification log, GR-10

#### Measured by hand, before the design (Xcode 26.6, XcodeGen 2.49.0, xcbeautify 3.2.1)

- A one-file SwiftUI app, generated and built for `generic/platform=iOS`
  with `CODE_SIGNING_ALLOWED=NO`: 5.8 s cold, 74 MB of derived data.
- A project generated before a file was added built clean, exit 0, with a
  type error in that file. Generated again, the same build failed, exit 65.
- `--project <dir>` generation left a local package's `relativePath`
  wrong for the new place.
- The result bundle, through `xcresulttool get build-results`: a compiler
  error, a warning under warnings-as-errors, a plain warning, an error in
  a local package, a link failure and a missing scheme, each read. Lines
  count from zero.
- xcbeautify over the failed build's log: exit 0.

#### The analyzer (`6f96b0e`)

- Ten scenarios recorded through the real tools; a second recording of
  each left every file as it was.
- The adapter and the analyzer against the recordings, with the pack,
  policy and stack-table suites: 62 files, 1,931 tests passed.
- The parity goldens with the upgrade-notes, gate, auditor and scaffold
  suites: 19 files, 1,452 tests passed; no golden changed.
- The commit gate ran mutation testing over the commit: three survivors
  (a scratch directory already removed, the analyzer run with no changed
  Swift file, an empty `catch`) and one function over the complexity
  limit; all fixed, and the gate then passed.
- The live suite, whole: 84 passed, 154 s.
- Not run: the whole suite, the push rung, `check:graph`.
