# Plan: #379 — a cold push re-tests every timeout

Base: origin/main @ 4c441f7. Design: #379, developer decision of 2026-12-14
(fixed): "re-test when cold". When a push, ci or verify run reused (almost)
nothing from the cache, it re-tests every timeout alone, and
`mutationTimeouts.retestLimit` does not apply. Warm runs keep the cap, which
is what the cap was meant to bound. `stryker/timeout-unexamined` stays an
error at push, ci and verify. One PR, before the release that ships #254.

## Evidence

The #379 runs, from `~/.guardrails-gate.lock.runs.jsonl` (repo `gr-317`, push
rung, load average ~18):

| run | `cache.local` | timeouts | re-tested / unexamined | lock held | its `--retest-all` run            |
| --- | ------------- | -------- | ---------------------- | --------- | --------------------------------- |
| 1   | `none`        | 20       | 10 / 10                | 461 s     | 9 re-tested in 197 s, lock 313 s  |
| 2   | `discarded`   | 39       | 10 / 29                | 638 s     | 29 re-tested in 412 s, lock 559 s |
| 3   | `kept`        | 17       | 10 / 7                 | 490 s     | 17 re-tested in 259 s, lock 466 s |

- In every `--retest-all` run, every timeout came back without timing out
  (`retestTimedOut: 0`).
- A re-test costs 14–22 s per mutant here at concurrency 1, plus one dry run
  (~60 s).
- Run 3's cache was `kept`, but it was gutted. The plugin counted 347 early
  results, against 253–255 for runs 1 and 2 with no cache over the same 1485
  mutants. So about 92 mutants (~6%) came from the cache.

## Decisions

1. **Cold means the run reused fewer verdicts from the cache than it
   measured.**
   - **The tested mutants** are the first report's mutants in scope, inside
     the planned line ranges, with a status that a test run decides:
     `Killed`, `Survived` or `Timeout`.
   - **`fromCache`** is how many of those have a stryker key that the
     incremental cache held as stryker started. That is the cache after
     `prepareIncrementalCache` and the #317 scrub, which `runStryker`
     already reads for `cachedTimeouts` (`index.ts:2350`). A seeded cache
     counts as a cache.
   - **The rule:** the run is cold when `2 × fromCache < tested`.
   - The three candidates in the brief, measured against the code:
     - **"No cache file"** (`CacheOutcome.local`) catches run 1 only, or
       runs 1 and 2 if `discarded` counts too. A rebase or a test edit
       leaves the cache `kept` but gutted. `dropUntrusted`
       (`incremental-cache.ts:385`) drops every kill vouched for by a
       changed test file, and `newerThanCache` (`prepare-cache.ts:370`)
       counts every test file that a rebase touched as changed. That is
       run 3.
     - **"Reused zero mutants"** cannot use the count we already have. The
       plugin's `reused` (`stryker-progress-plugin.ts:64`) counts every
       `EarlyResult` plan, NoCoverage and ignored mutants included. Run 1
       recorded 255 with no cache at all, and `w29-lazy-schemas` recorded
       3757 of 4360 with no cache. That count is also absent for a run
       without the lock or the built plugin. So any rule needs a count by
       key, and at zero, run 3 (~92 reused) stays capped.
     - **"A fraction of the timeouts that came from fresh measurement"**
       comes out at about 100% on every run, warm or cold:
       - every candidate is fresh by construction, because `isCandidate`
         (`timeout-retest.ts:215`) excludes `cachedTimeouts`;
       - the cache barely holds a Timeout. #254 drops the unexamined
         timeouts, #317 scrubs the unsettled ones, and a re-scored timeout
         is cached under its new verdict;
       - that leaves only mutants that timed out twice, and
         `retestTimedOut` is 0 in nearly every logged re-test.

       It would remove the cap at push altogether.
   - **The share** catches all three runs (0, 0 and ~6% reused). A warm
     push, where the cache supplied most verdicts and only the change was
     measured, stays capped.
   - **Either answer is sound.** A cold run re-tests more; a warm run
     reports the unexamined timeouts as #254 does. The rule moves cost and
     never a verdict.
   - A key that the cache held but stryker measured again anyway counts as
     reused. That errs toward warm, which is the #254 behaviour.
2. **Only push, ci and verify lift the cap.**
   - The test is `rung === 'push' || rung === 'ci'`. `verify` runs as `ci`
     (`cli-core.ts:587`).
   - At commit and stop the cap stays even when the run is cold. They run
     under a hook deadline, and there `stryker/timeout-unexamined` is only a
     warning.
   - `fromCache` is still computed and logged on every rung.
3. **Cold lifts the cap and changes nothing else.**
   - `planRetest` gets `limit: Infinity`. Its "no limit" case is already
     tested at `timeout-retest.test.ts:220`, so `planRetest` itself does
     not change.
   - Unlike `--retest-all`, a cold run does not re-test the Timeouts that
     the cache held. Those are mutants that timed out again when re-tested
     alone, and re-testing them on every cold run would re-pay a real hang.
     Hit-limit and attributed timeouts stay excluded.
   - `--retest-all` is unchanged and takes precedence.
   - The decision is one pure function in `timeout-retest.ts`:
     `retestCap({ retestAll, rung, reuse }): 'all' | 'cold' | 'limit'`.
4. **#317's budget is a separate thing.**
   - Only the PreToolUse commit rung has a budget
     (`mutationBudgetEnd`, `cli-core.ts:1829`), and there the cap stays.
   - At push and ci there is no budget, so `cutRetest` cannot fire, and
     the cold decision never reads the budget.
   - A library caller that passes `mutationBudgetEnd` at push gets today's
     path. The uncapped re-test is cut by the budget, and `cutRetest`
     defers the re-tested files. No new code path.
5. **What the run says.**
   - **The progress line,** when cold lifted a cap that would have bitten
     (candidates > limit):
     `guardrails: re-testing all 29 timed-out mutants alone, in one more
stryker run, before counting them killed: this run reused 92 of 1485
verdicts from the cache, so mutationTimeouts.retestLimit (10) does not
apply.` When the candidates fit under the limit, the line is today's.
   - **The run log** gains two fields, and stays at version 1:
     - `fromCache`, a number, on every run that read a report;
     - `retestCap` (`limit`, `cold` or `all`), on every row that has a
       re-test plan or unexamined timeouts.
   - In `run-log.ts`, `fromCache` joins `STRYKER_COUNTS`. `retestCap` gets
     a parser shaped like `overBudgetOf`.
   - **The finding's text does not change.** `stryker/timeout-unexamined`'s
     message, and `unexaminedReason`, are still true on the warm run where
     the finding now arises.
   - **`--retest-all` stops being the routine after a cold push.** Its docs
     say it is for a warm run past the limit, for a release run, and for
     flushing timeouts that an older version cached unexamined. A cold run
     does not re-test those. The usage text does not change.

## Worst case

A cold run's re-test costs one dry run plus about T × the per-mutant cost.
The capped run already pays the dry run and 10 mutants, so moving to cold
adds about (T − 10) × the per-mutant cost.

| repo (from the run log)                                   | per mutant, alone | T           | extra on a cold push | its first run's mutating time |
| --------------------------------------------------------- | ----------------- | ----------- | -------------------- | ----------------------------- |
| this repo, #379 runs                                      | 14–22 s           | 9 / 29 / 17 | ~0 / ~7 / ~2 min     | 4–10 min                      |
| this repo, worst T in the log (`clone-b4-2`)              | ~9 s              | 133         | ~19 min              | 12 min                        |
| this repo, projected                                      | 14–22 s           | 50          | 9–15 min             | —                             |
| slow consumer suite (`w30-product-links`, 13-min dry run) | 280–480 s         | 15          | 25–40 min            | 2.2 h                         |

- **A mutant that really hangs** costs its whole timeout budget at
  concurrency 1. Here that is 5 s + 1.5 × the per-test time, measured at
  60 s once. In `w30` it was 1016 s once. Hit-limit timeouts, which are the
  usual real infinite loops, are already excluded. A hang that times out
  again is cached as a Timeout, so it is not re-tested on the next run.
- **Today, a cold push costs more than this.** The way out today is a block,
  then a second whole push with `--retest-all`: another queue, dry run and
  mutation phase, and then the same re-test of every timeout. In the
  #379 runs that second run held the lock for 313, 559 and 466 s, against
  the ~0–7 min that cold re-testing adds. Cold re-testing is never slower
  than the remedy it replaces.
- **No time bound is needed** (Open question 3):
  - push and ci have no deadline by design: push waits up to 3 h for the
    lock;
  - a bound would leave timeouts unexamined again, which is the chore #379
    removes;
  - the new `retestCap` and the existing `retestMutatingMs` make a slow
    cold re-test visible in the log.

## Steps

Every step is TDD: a failing test first, then the code. A step is done when
its tests pass and verify is green.

1. **Warm caches for the tests that pin the cap (test only, green before and
   after).**
   - Today every #254 cap test at push runs with no cache, so it is cold.
     After this change those tests would pass for the wrong reason, or
     fail. Give them a warm cache first, while the code still caps every
     run, so that the change in step 4 cannot quietly change what they
     prove.
   - In `timeout-retest-wiring.test.ts`, `gate()` gains `warm: true`. It
     seeds the cache with five `Killed` mutants on lines 20–24 and appends
     them to every scripted report, so the cache supplies most verdicts.
     The tests to convert:
     - `:523`, `:531`, `:558`, `:572`, `:600`, `:616` and `:755`;
     - the first gate in `:634`;
     - `:653`, so it still proves the flag;
     - the push and ci cases in the "by rung" describe (`:1165`).
   - In `test/timeout-retest-fixture.ts`, `writeTimeoutFixture(root, {
warm })` writes the same kind of cache, with a sidecar that matches the
     checkout. Move `gate()`'s `sidecar()` there to share it.
     `timeoutFixtureExec` writes the killed mutants into its report too.
   - In `cli-core.test.ts`, use the warm fixture for:
     - the push and verify rows of the limit-0 table (`:10309`);
     - `--retest-all` (`:10373`).
   - Done: the whole suite passes on unchanged `src/`.
2. **Counting reuse** (`timeout-retest.test.ts`).
   - `mutantKeys(cacheJson): Set<string>` gives every key in the cache.
     `timeoutKeys` becomes a filter over the same parse.
   - `cacheReuse(reportJson, scope, cachedKeys): { fromCache; tested }`.
   - Tests:
     - a key that the cache held counts;
     - one that moved lines does not;
     - `NoCoverage` and `Ignored` are in neither number;
     - out-of-scope and out-of-range mutants are excluded;
     - an unreadable report gives `{ 0, 0 }`;
     - with no cache, `fromCache` is 0.
3. **The decision** (`timeout-retest.test.ts`). `retestCap` takes
   `{ retestAll, rung, reuse }`. A parameterized test covers:
   - `all` whenever `retestAll` is set;
   - `cold` at push and ci when `2 × fromCache < tested`;
   - `limit` at exactly half;
   - `limit` at commit and stop even when `fromCache` is 0;
   - `limit` for `{ 0, 0 }`.
4. **Wiring** (`index.ts`, `timeout-retest-wiring.test.ts`).
   - `runStryker` reads the pre-run cache text once and derives both key
     sets from it. The plan, the cap and the effective limit move into one
     helper, so that `runStryker` stays under complexity 15.
   - `RetestContext` gains `cap` and `reuse` for the announcement.
   - Tests:
     - A cold push at `retestLimit: 1` with two timeouts re-tests both. It
       reports no `stryker/timeout-unexamined`, and its progress line is
       decision 5's text.
     - A cold push at `retestLimit: 0` launches the re-test.
     - A cold ci run lifts the cap, and a warm push keeps it. The step 1
       tests still pass unchanged.
     - A cold commit and a cold stop run keep the cap: the unexamined
       timeout is a warning there, as today.
     - A Timeout that the cache held is not re-tested on a cold run.
     - A seeded cache counts as reuse.
     - Under the cold rule, if a library caller's budget is already spent,
       `cutRetest` defers the re-tested files (`:953`'s shape).
   - In `cli-core.test.ts`, the cold-fixture rows of the limit-0 table
     expect 2 stryker runs at push and verify, and 1 at commit and stop.
     This is the intended behaviour change. Every other assertion in it
     stays.
5. **The run record** (`mutation-run.test.ts`, `run-log.test.ts`,
   `gate-run-log.test.ts`).
   - `fromCache` and `retestCap` reach the row, and they round-trip
     through `run-log.ts`.
   - A `retestCap` value the parser does not know reads as absent.
6. **Live drift** (`test/drift/stryker-timeout.test.ts`), so a key format
   that stopped matching real stryker output cannot fail silently. Over
   real stryker:
   - the cold push at `mutationTimeoutRetestLimit: 0` re-tests the real
     hang, reports nothing, and records `retestCap: 'cold'` and
     `fromCache: 0`;
   - the seeded push records `fromCache > 0`.
7. **Docs and upgrade notes.**
   - Update the doc comments: `config.ts` (`MutationTimeoutsConfig`, and
     the `mutationTimeouts` comment at `:400`), and
     `VerifyOptions.mutationTimeoutRetestLimit` and `…RetestAll` in
     `index.ts`.
   - `docs/adoption.md` `:587–606`:
     - what cold means;
     - that a cold push, ci or verify run re-tests every timeout;
     - that the limit, and `0`, apply to warm runs;
     - what `--retest-all` is now for;
     - the two new run-log fields.
   - The three crushing-mutants copies (`guardrails-core/guidance/`,
     `docs/guardrails/`, and `guardrails-plugin/skills/crushing-mutants/`):
     - the section's opening says the limit applies to a warm run;
     - "Measure it" says a cold push re-tests them all;
     - `--retest-all` stays as the one-run way out.
   - `guardrails-core/upgrades/unreleased.md`. #254 is unreleased, so amend
     its notes rather than adding "changed again":
     - **Headline (#254 paragraph):** add "A push, ci or verify run that
       reused fewer verdicts from the cache than it measured re-tests every
       timeout, so the finding arises only on a warm run (#379)."
     - **"New rule id" bullet:** "a push or ci run with more timeouts than
       `retestLimit` now blocks" becomes "a warm push or ci run …".
     - **"Breaking for `retestLimit: 0`":** "On a warm run it now re-tests
       none and reports every unattributed timeout it measured, which
       blocks at push and ci. On a cold push, ci or verify run the limit
       does not apply, `0` included: every timeout is re-tested."
     - **New bullet, "A cold run re-tests every timeout (#379)":** the
       definition, the progress line, and `fromCache` and `retestCap`.
     - **"What to wire":** the `retestLimit: 0` bullet follows the
       breaking note. The "`--retest-all` once after upgrading" bullet
       stays, because a cold run does not re-test cached timeouts.
   - Done: `documentation-invocation.test.ts`, `plugin-skills.test.ts` and
     `guidance.test.ts` pass.
8. **Live check** (the developer, or this lane's own push).
   - In a worktree with a branch that mutates ~10+ files, remove
     `reports/stryker-incremental.json` and its fingerprint sidecar. Run
     `guardrails gate --mode=push` on a loaded machine.
   - Expect:
     - no `stryker/timeout-unexamined`;
     - when there are more than 10 timeouts, the "re-testing all N …
       does not apply" line;
     - a row with `retestCap: "cold"`, `fromCache` at or near 0, and
       `unexamined: 0`.
   - Push again with no change. Expect a remembered pass, or a warm run
     whose row says `retestCap: "limit"`.
   - Record it in the PR body.

## Risks

- **A cold push holds the machine lock longer** in one go, by (T − 10) ×
  the per-mutant cost. That is less than today's second whole run, but it
  falls on one push instead of two.
- **A cold change full of real hangs** pays the timeout budget per mutant.
  Today it pays the same through `--retest-all`. Hit-limit timeouts are
  excluded.
- **A borderline run** (around half reused) can flip between cold and warm
  from one push to the next. Both sides are sound, and the log's
  `fromCache` shows which side a run fell on.

## Open questions

1. **The threshold.** I recommend "fewer reused than measured", the
   majority rule above, which catches all three #379 runs.
   - The literal "reused zero" fixes runs 1 and 2 but leaves run 3, a
     rebase or test edit over a kept cache, blocked.
   - A config key would add another knob that nobody has data to set.
2. **`retestLimit: 0` on a cold run.** I recommend that the limit does not
   apply, `0` included, as the design says. The other way would make `0`
   an opt-out from the cold re-test, and a `0` user would then be blocked
   on every cold push, which is the chore again.
3. **A time bound on the cold re-test.** I recommend none, for the reasons
   in "Worst case". Open a follow-up if a logged cold re-test's
   `retestMutatingMs` ever exceeds its first run's `mutatingMs`.
4. **The run-log fields.** I recommend `fromCache` plus `retestCap`.
   Without them a cold re-test of 29 under a limit of 10 looks like a bug
   in the log. `guardrails stats` is left alone.

Decided (developer, 2026-12-14): every recommendation above, with a
follow-up issue for the time bound.

## Deviations

- **Step 1, the warm fixtures.**
  - In `gate()`, the warm kills sit in a second changed file,
    `src/warm.ts`, not on lines 20–24 of `src/foo.ts`. That keeps every
    `mutantsAt` assertion on `src/foo.ts` exact.
  - The real-filesystem fixture also writes `stryker.conf.json`
    (`{"testRunner":"vitest"}`). Without a config that reports per-test
    coverage, `admissible` discards the cache, and the "warm" run was cold.
    This came out in step 4, when the warm cli-core rows failed.
  - In the "by rung" describe, the commit case stays cold, so it now also
    pins that the limit applies at commit however cold the run. Only push
    and ci are warm.
- **Step 4.**
  - A cold re-test of one mutant says "re-testing 1 timed-out mutant …
    counting it killed: …", without "all".
  - The seeded-cache case moved to step 6. Its replacement there is a
    second push over the cache that real stryker wrote, not a seed: that
    pins the same key match, and needs no seed command.
  - `orchestrator.test.ts`'s exact run-record assertion (#176) gains
    `fromCache: 0`, which is the decided new field.
- **Step 5.** `retestCap` is added in `recordOf`, beside `retested`, from the
  plan. It is not threaded through the four places that build
  `RetestCounts`.
- **Step 6.** The drift case is in the #202 wall-clock describe, over
  `settle.ts`. Its "warm" half asserts `cache.local: 'kept'` and
  `fromCache > 0`.
- **Step 7.** The crushing-mutants copies in `guardrails-core/guidance/` and
  `docs/guardrails/` are generated from the plugin's `SKILL.md` by
  `npm run build`. Only the `SKILL.md` was edited by hand.
- **Push gate, first ship.** Six survivors.
  - `recordOf`'s `planned` was optional, but its one caller always passes
    it, so it is now required. That removes the two survivors on that
    branch.
  - Two new wiring tests pin the cold line's one-mutant wording ("it", no
    "all") and the `>` against the limit: timeouts that exactly fill the
    limit get the usual line.
  - The "no re-test" record test also pins that a row without reuse
    information has no `fromCache` key.
