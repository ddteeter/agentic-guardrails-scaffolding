# Plan: #254 — a timeout past `retestLimit` counts as not killed

Base: origin/main @ 62333ee. Design: #254, developer decision of 2026-12-13
(fixed): option 2, plus a `--retest-all` flag. One PR.

## Decisions

1. **The new rule is `stryker/timeout-unexamined`.**
   - It is filed at the mutant's line. Its message names the limit and gives
     three ways out: kill the mutant with a test as for a survivor, re-run the
     push rung (each run re-tests the next `limit`), or run `guardrails gate
--mode=push --retest-all`. It ends with `mutationDetail`.
   - It is **loose**. It falls under the `stryker/` prefix in `loose-rules.ts`,
     and by CLAUDE.md's test the obvious green fix can be wrong: a vacuous test,
     or a loop reshaped until it stops timing out. A test pins this.
   - Its guidance is `crushing-mutants`, through the prefix.
   - The drift guard is unaffected.
2. **Severity by rung.**
   - `error` at push, ci and verify.
   - `warn` at commit and stop. The finding asks for a measurement, not an
     edit. The commit rung runs under the hook deadline (#317). Push measures
     these again every time (decision 4). This follows
     `guardrails/mutation-deferred`.
3. **Scope is "past the limit" only.** A planned re-test that didn't finish
   (lock busy, crash, missing from the report) still counts as killed, as it
   does today. That is noted as a follow-up.
4. **The cache never holds an unexamined Timeout.**
   - The unexamined keys are dropped from `reports/stryker-incremental.json` in
     the rewrite that `retestTimeouts` already does (`dropMutants`), before the
     re-test launches.
   - When nothing is planned (limit 0, or every timeout is past the limit), the
     same drop happens.
   - The next run measures them again. If they time out again they become
     candidates, so repeated pushes converge, `limit` mutants at a time.
   - A sidecar list was rejected: losing it, or a seed, would turn them back
     into kills.
   - **Composes with #317:** its marker lists the cache's timeouts at launch,
     and the unexamined ones are already gone by then. Both PRs edit
     `runStryker`, so whichever lands second rebases.
5. **The planner adds span-mates.** `planRetest` takes the first `limit`
   candidates, plus any candidate on a span it already picked, since the re-test
   measures those anyway. The count can exceed the limit only by mutants on
   lines that are already re-tested.
6. **`--retest-all`.**
   - It applies to `gate --mode=push`, `--mode=ci` and `verify`. Under
     `--mode=commit` or `--mode=stop` it exits 2 with a message.
   - It removes the cap, and timeouts reused from the cache count as candidates
     too. That flushes timeouts an older version cached without examining them.
   - Hit-limit timeouts, and timeouts a test is named as killing, stay
     excluded.
   - It bypasses the remembered push pass, which is still recorded.
7. **`retestLimit: 0` now means "re-test none, and report them all".** This is
   breaking for that setting, and the upgrade note says so.

## Steps

TDD throughout: a failing test first, then the code. A step is done when its
tests pass and verify is green.

1. **`timeout-retest.ts`: the plan knows what it left out.** `RetestPlan`
   gains `unexamined: ReadonlySet<string>`. Tests:
   - with 5 candidates and limit 2, keys 3–5 are unexamined;
   - a span-mate joins `keys`;
   - limit 0 → all unexamined;
   - limit `Infinity` → none;
   - with retest-all, a reused Timeout is a candidate.
2. **Marking the report.** `markUnexamined(reportJson, keys, limit)` sets
   `statusReason` to `unexaminedReason(limit)` on exactly those mutants and
   keeps the status `Timeout`. `isUnexaminedReason` recognises any limit. An
   unreadable report is returned unchanged.
3. **The adapter** (`stryker-adapter.test.ts`):
   - a `Timeout` with the unexamined reason becomes `stryker/timeout-unexamined`
     at `location.start.line`, with the limit and the replacement in the
     message;
   - a plain `Timeout` stays silent;
   - severity comes from a new `parseStrykerJson` option, `error` by default;
   - the existing tests are unchanged.
4. **Wiring** (`verify/index.ts`, `timeout-retest-wiring.test.ts`), done in a
   helper to keep `runStryker` under complexity 15.
   - `:448` ("says how many it left counted as killed") now expects `…; 1 is not
counted as killed: reported as stryker/timeout-unexamined.` and a finding
     at line 2. This is the decided behaviour change, and the rest of the test
     is untouched.
   - The cache at the re-test launch holds neither planned nor unexamined keys.
   - `retestLimit: 0` runs stryker once, reports the finding, and leaves the key
     out of the cache.
   - A re-test that doesn't finish keeps the planned mutants as kills and still
     reports the unexamined ones.
   - Convergence: a second run over the first run's cache measures the
     unexamined mutant again and re-tests it.
5. **Rung severity** (`orchestrator.test.ts`, `commit-gate.test.ts`). At push
   and ci the finding blocks and is in the manifest. At commit it is advisory:
   not in the manifest, not counted, but printed. Thread `options.profile`
   through to `strykerRunVerdict`.
6. **`--retest-all`** (`cli-core.test.ts`, plus a wiring test):
   - the flag reaches `runVerify` as `mutationTimeoutRetestAll`;
   - `--mode=commit --retest-all` exits 2;
   - a remembered push pass isn't reused;
   - 12 candidates are all re-tested, with no "of N" announcement;
   - a cached Timeout is re-tested;
   - the usage text is updated.
7. **Run record.** `RetestCounts.unexamined` reaches the run-log row
   (`mutation-run.test.ts`, `gate-run-log.test.ts`).
8. **Classification pins.** `isBuiltinLoose('stryker/timeout-unexamined')`, and
   its guidance is `docs/guardrails/crushing-mutants.md`.
9. **Docs and upgrade notes.**
   - The `config.ts` doc comment on `retestLimit`.
   - `docs/adoption.md` (`:575–593`).
   - A `stryker/timeout-unexamined` section in all three crushing-mutants copies
     (`guardrails-core/guidance/`, `docs/guardrails/`,
     `guardrails-plugin/skills/crushing-mutants/SKILL.md`): kill it like a
     survivor, or measure it (re-run push, raise the limit, `--retest-all`), and
     never harden a loop just because it timed out.
   - `upgrades/unreleased.md`, "Behaviour that changed":
     - a push or ci run with more timeouts than `retestLimit` now blocks;
     - `retestLimit: 0` blocks every unattributed measured timeout at push;
     - run `guardrails gate --mode=push --retest-all` once after upgrading;
     - the new id is loose and goes to the thorough fixer.

   Done: `documentation-invocation.test.ts` and `plugin-skills.test.ts` pass.

## Risks

- **Re-test cost.** Each push re-measures the unexamined timeouts. That is the
  price of a cache that fails safe, and `--retest-all` is the one-run
  alternative.
- **The commit-rung warning is one line per mutant.** If 36 lines is too many
  for the PreToolUse reason, a count-only note is a follow-up.

## Deviations

- **Step 1.** `retestAll` is a field of `RetestScope`. When it is set,
  `planRetest` lifts the cap and ignores `cachedTimeouts`.
- **Step 4.**
  - The plan put the finding at line 2 in the `:448` test. Line 2 is the
    mutant the re-test picks (first by file and line), so the finding is at
    line 3.
  - The `"stay" when the cap leaves two out` test (`:534`) expected the old
    announcement text, so it changed the same way as `:448`. It is still an
    exact-match assertion.
  - With nothing planned (limit 0), the gate prints a progress line saying so:
    `mutationTimeouts.retestLimit is 0, so N timed-out mutant(s) … not re-tested
alone. N … not counted as killed: reported as stryker/timeout-unexamined.`
  - The convergence test runs a limit-0 gate and then a default gate over its
    cache. The fake stryker writes its report as the cache, so a capped re-test
    could not show the dropped key.
- **Step 5.** The rung tests are in `timeout-retest-wiring.test.ts`, through
  `runCommitGate` (commit, push, ci) and `runStopGate`, not in
  `orchestrator.test.ts` or `commit-gate.test.ts`. Stryker is the only
  analyzer on, so a block is the finding's.
- **Step 6.**
  - `--mode=pretooluse --retest-all` also exits 2.
  - `mutationTimeoutRetestAll` stays in `ForwardedVerifyOptions` under a
    clone sanction the developer approved. The new field made the interface's
    run of documented optional fields a false clone of `StrykerPart` in
    `run-log.ts`, of the #266 class. The directive sits above
    `analyzerRungs`, and the `sanctionedSuppressions` entry gives the reason.
    Moving the field to `CommitGateOptions` instead was reported as
    `guardrails/clone-reshaped`.
- **Step 7.** When nothing is planned but some timeouts are unexamined, the
  re-test record is `{ retested: 0, rescored: 0, unexamined: N }`, so the row
  still says how many were left unexamined.
- **Step 8.** The guidance pin joined the existing `stryker/survived` and
  `stryker/timeout` cases in one parameterized test, as
  `sonarjs/parameterized-tests` requires.
