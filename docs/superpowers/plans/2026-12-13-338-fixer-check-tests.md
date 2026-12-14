# Plan: #338 — `fixer-check` runs the tests covering what the fixer changed

Base: origin/main @ 62333ee. Design: #338, developer decision 2026-12-13
(fixed): "`fixer-check` runs the tests covering the files the fixer changed, as
the commit rung's covering-tests already does". One PR. `fixer-check` is
unreleased, so its output format can still change.

## Decisions

1. **"The files the fixer changed" means the files the check already judges.**
   That is the manifest's files plus the open loop's `created` and `addedTo`
   files (`loopAddedFiles`).
   - No diff is used. There is no pre-fix snapshot of content: `.pre-fix.json`
     holds the suppression baseline, which is `[]` at commit. At Stop,
     `git diff` cannot tell the fixer's edits from the main agent's.
   - The superset costs only the tests of a manifest file the fixer didn't
     touch.
2. **Which tests run:**
   - every test file among the changed files;
   - for each non-test changed file, its covering tests, recomputed now so that
     test files the loop created are found. The lookup is the commit rung's
     `pack.coveringTests` through `perPack`, as `forTheFixer` (`gate.ts:893`)
     computes `relatedTests`: the import graph, plus one hop when a file has no
     direct importer, within the 800-file corpus cap.
3. **The runner is a pack seam:** `StackPack.runTests?(run, testFiles,
budgetMs)`. Only the TypeScript pack implements it, with vitest. The Swift
   pack omits it.
4. **The vitest call:** `<resolveBin('vitest')> run --reporter=json
--outputFile.json=<temp file> --coverage.enabled=false --passWithNoTests
<files…>`.
   - It runs with cwd set to `repoRoot` and a timeout.
   - Coverage is off so that a consumer's coverage thresholds can't fail a
     partial run.
   - JSON is written to a temp file, because test output would corrupt stdout.
     The file is removed afterwards.
5. **The tests run alongside `runVerify`, with a fixed 75 s budget**
   (`TEST_RUN_BUDGET_MS`), so the line finishes in about the time of the slower
   of the two. That keeps it under Claude Code's 120 s Bash default on an
   unloaded machine. Under load #343 still applies.
6. **Report and exit:**

   | Case                                                                            | Report line                                                                                                            | Check fails?                                           |
   | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
   | A test fails                                                                    | `tests failing (n):` lists `<file> › <name>: <first message line>`, plus each file that failed to load, up to 15 lines | Yes, exit 1 (`isPassed` requires the list to be empty) |
   | No verdict: vitest is killed by the budget, crashes, or writes no readable JSON | `analyzer failed: vitest …`                                                                                            | Yes, as for any analyzer (decision 19)                 |
   | vitest isn't installed                                                          | `tests not run: <why>`                                                                                                 | No                                                     |
   | There is no TS resolver                                                         | `tests not run: <why>`                                                                                                 | No                                                     |
   | No covering tests are found                                                     | `tests not run: <why>`                                                                                                 | No                                                     |
   | More than 40 test files would run (`MAX_TEST_FILES_RUN`)                        | `tests not run: <why>`                                                                                                 | No                                                     |
   | vitest's config includes none of the files                                      | `tests not run: <why>`                                                                                                 | No                                                     |

   The header gains `vitest (k test files)` when tests ran.

7. **No "new" against "already red" split.** A baseline run would double the
   cost. The prompts tell the fixer what to do with a red test it didn't cause.

## Steps

TDD throughout: a failing test first, then the code.

1. **`src/vitest-run.ts` `parseVitestReport`.** Fixtures for:
   - all tests passing;
   - one failing assertion;
   - a file that failed to load;
   - zero suites;
   - non-JSON input, which returns undefined.
2. **`runVitest(run, files, budgetMs)`** on a fake `Exec`:
   - the arguments exactly as in decision 4;
   - timed out → no verdict;
   - spawn failure, or a bare `vitest` from the resolver → not run;
   - no JSON → no verdict;
   - zero suites → not run, "vitest's config includes none of them".
3. **The pack seam.** The TypeScript pack has `runTests` and delegates to
   `runVitest`; the Swift pack has none. Done when knip and fallow see every new
   export used.
4. **`runFixerCheck` runs the tests.** New describe "the covering tests (#338)",
   using a stub pack. The existing tests use packs with no `runTests`, so their
   assertions don't change.
   - A failing covering test → `tests failing (1)`, `isPassed: false`.
   - A created test file runs directly, and a created source file's importer
     test runs.
   - A test file in the manifest runs itself.
   - Passing tests → the header shows `vitest (2 test files)`.
   - A budget kill → `analyzer failed`, and the check fails.
   - No resolver → `tests not run`, and the check passes.
   - 41 files → `tests not run`.
   - The tests start before `runVerify` resolves.

   Keep the work in helpers (`coveringTestRun`, `testLines`) to stay under the
   complexity limit. The `cli-core` fixer-check exit codes stay 0, 1 and 2.

5. **Fixer prompts** (`guardrails-plugin/agents/*.md`, then `npm run build`,
   then commit `.github/agents/` and `templates/*/agents/`). Each agent's
   check-line section says:
   - the line also runs the covering tests;
   - `tests failing` fails the check, and the fixer fixes what its own edit
     broke;
   - a failing test it may not edit (outside the manifest, or a config the
     add-only grant denies) is a hand-back that names the test;
   - `tests not run` goes in the report;
   - `analyzer failed: vitest` means no verdict.

   The refactorer's "not a build or a test run" rule stays: the check runs the
   tests, the fixer doesn't. Test: `plugin-agents.test.ts`.

6. **Docs.**
   - `upgrades/unreleased.md`, in the `fixer-check` bullet.
   - `docs/adoption.md`.
   - The README.
   - A new live-loop sub-step: a rename breaks an importing test outside the
     manifest, and the check prints `tests failing (1)`.

## Developer decision: `fixerCheck.alwaysRun` (2026-12-13)

#338's own failures came from **architecture tests**. One requires every new
source file to be registered in the mutation config; another failed on a new
export. These tests may read the filesystem instead of importing the changed
module, and then the import graph can't find them.

So the plan adds a config key, `fixerCheck.alwaysRun: string[]`. It lists test
globs that run on every check, merged into the covering set.

- It counts toward `MAX_TEST_FILES_RUN` and the 75 s budget.
- Validate it in `config.ts`.
- Document it in `docs/adoption.md`, and add it to the `init` config reference
  if one exists.

**Step 4b** comes after step 4:

- An `alwaysRun` glob matching a test outside the import graph runs on every
  check.
- A test it fails gives `tests failing`.
- A glob that matches nothing is ignored, with a note in the `tests not run`
  reason.
- A malformed config value is rejected, as other config keys are.

## Risks

- **The corpus cap.** The 800-file cap narrows the lookup without saying so.
  The `tests not run` reason could say so.
- **Already-red tests are reported as the fixer's.** The prompts cover this.
- **A workspace repo with no root vitest config** gets the "config includes none
  of them" line rather than a false pass.

## Deviations

- **A run with no verdict carries a message, not a `Violation`.** `TestRun`
  lives in `packs/pack.ts`, and `violation.ts` imports that file, so a
  `Violation` there would be an import cycle. `runVitest` takes the message
  from `analyzerFailedViolation`, and `fixer-check` prints it on its
  `analyzer failed:` line.
- **The existing `fixer-check` tests did not all use packs with no
  `runTests`.** Those that pass no packs got `runVerify`'s default,
  `stackPacks()`, whose TypeScript pack now has one. The test helper
  defaults to `stackPacks()` with `runTests` removed, so their assertions
  stay as they were; the covering tests have their own describe on a stub
  pack.
- **The helpers live in `src/fixer-check-tests.ts`** (`runCoveringTests`,
  with the 75 s budget and the 40-file cap), and `fixer-check.ts` keeps the
  text (`testLines`). A `ran` outcome names its tool, so the header says
  `vitest (k test files)` without `fixer-check` knowing the runner.
- **`alwaysRun` globs are matched against `git ls-files`** (tracked, and
  untracked but not ignored), listed only when a glob is configured.
- **Step 4b landed as two commits**, the config key and the wiring, because
  the commit gate's 240 s deadline denied the combined one under load.
