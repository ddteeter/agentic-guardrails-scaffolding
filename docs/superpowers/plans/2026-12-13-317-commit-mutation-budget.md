# Plan: #317: a commit's stryker run gets a time budget at the PreToolUse rung, and a gate that runs out of time says where it was

Base: origin/main @ f516f01, worktree `gr-317`, branch
`fix/317-commit-mutation-budget`. One PR. It blocks the next release (developer,
2026-12-11).

## Goal

When a hook-run commit gate's own stryker run cannot finish before
`hookDeadlineSeconds`, the gate does three things:

- stops stryker, and only stryker;
- decides on the other analyzers;
- defers mutation to a rung that has no deadline.

A gate that still reaches its deadline names the phase it was in. Two kinds of
run each leave a row in `~/.guardrails-gate.lock.runs.jsonl`:

- an abandoned gate;
- a run deferred because it was out of time.

The Stop rung, git's own pre-commit hook and the push rung keep running stryker
with no limit.

## Where this starts (from reading origin/main)

- **The deadline is measured from too late.** `decidingHook`
  (`src/cli-core.ts`) starts its timer only after `readStdin` and `loadConfig`.
  The capability check, `writeRepoRoot`, `resolveBase` (which can call `gh`) and
  the stand-down check all run before `loggedGateRun` starts its run.
- **A delegated run gets a deadline of its own.** `delegateToTarget` starts a
  fresh deadline, so the outer one fires first and the delegate's work is lost.
  This fits the issue's comment 4.
- **The deny text has one cause.** `abandonGate` chooses its text from
  `lockWaitInProgress()` alone, so every other phase is reported as "machine
  load". It writes no row.
- **Stryker can already be stopped on a timeout.** The locked stryker spawn is a
  process group. `Exec` already supports `timeoutMs`: when it expires, it stops
  the group the way `terminateChildren` does and sets `timedOut: true`. A
  WeakSet guarantees each group gets one signal.
- **How deferral works today.** `WAIT_POLICY.commit` produces a deferral, which
  becomes a `guardrails/mutation-deferred` warning and the #229 note. That note
  is hard-coded to "lock busy". On an allow, `allowCommit` passes only the
  release line, so the agent never sees the deferral.
- **A killed run poisons the cache through its timeouts.** A SIGINT leaves a
  partial incremental cache, and that cache is reused. Kills in it are safe:
  survivors, NoCoverage and Pending are always dropped. But Timeout results are
  kept and never re-tested. So a run killed before its #202 re-test leaves
  untested Timeouts, and every later rung counts them as kills. That is how
  finding 6's survivor would get past every rung. It already happens today on
  every abandon.
- **The push rung re-runs once the timeouts are dealt with.** Its memo is saved
  only by a push pass, and its wait policy is `block`.
- **The row would mislabel a never-launched run.** `outcomeOf` would report it
  as `lock-timeout`. `logLockRun` is the precedent for writing a row
  synchronously on the way out. `run-stats` tallies outcomes with no fixed list,
  so new outcomes appear on their own.
- **An agent's commit runs two commit gates.** The PreToolUse gate runs first.
  Git's own pre-commit hook then runs `gate --mode=commit` with no deadline, in
  this repo and in the scaffold. That is the first rung to pick up a budget
  deferral.

## Decisions

1. **The budget is an absolute instant.**
   - `hookDeadline = startedAt + hookDeadlineSeconds·1000`, where `startedAt` is
     the hook process's start (`performance.timeOrigin`, with a seam
     `CliDependencies.startedAt`).
   - A delegated run inherits its parent's deadline through
     `GUARDRAILS_HOOK_DEADLINE` (epoch ms) and uses
     `min(own, parent − 2s)`, so its own deny arrives first.
   - `mutationBudgetEnd = hookDeadline − (stopGraceSeconds + 20s)·1000`.
2. **The margin is derived; there is no new config key.**
   - `stopGraceSeconds` bounds how long a stopped stryker takes to exit.
   - The 20s covers everything after stryker: dupes, complexity, the audit,
     clone evidence and the row. The issue measured about 7s for all of them.
   - With the defaults, stryker must stop 190s after the hook starts.
3. **Only the PreToolUse rung gets a budget.** `gate --mode=commit`, `push` and
   `ci`, and the Stop rung, are unchanged.
4. **`LockedRun` keeps its shape.**
   - The budget reaches `runUnderLock` as `timeoutMs`. A killed run comes back
     as `ran` with `result.timedOut`, so the Swift analyzer is untouched.
   - The commit-rung lock wait is capped at the budget that is left.
5. **One rule id, two messages.** Both causes use `guardrails/mutation-deferred`.
   The over-budget message starts with an exported `OVER_BUDGET_MARKER`, which
   `deferredMutationNote` reads, as `ship` reads `LOCK_TIMEOUT_MARKER`.
6. **If the first run finished but the #202 re-test was cut:**
   - the first report stands, so a survivor it found still blocks;
   - the re-tested files get the over-budget deferral;
   - their keys are already out of the cache, so the push rung measures them
     again.
7. **Poisoned timeouts are scrubbed.** One mechanism covers every kind of kill.
   - Before launching, `runStryker` writes
     `reports/mutation/guardrails-unsettled.json` (already gitignored). It lists
     the Timeout keys the cache held when stryker started.
   - The marker is removed only after a run that was neither signalled nor timed
     out.
   - If the next run finds the marker, it drops every Timeout not listed in it
     before preparing the cache. This covers a budget kill, an abandon, SIGTERM
     and Ctrl-C.
8. **The row.**
   - `outcome: 'over-budget'` when the run was cut or never started and the gate
     did not block. A blocked gate's row stays `block`.
   - The stryker part gains `budgetMs` and `overBudget: 'run' | 'retest'`.
   - An abandoned gate writes `outcome: 'abandoned'` with a `phase`.
9. **Phases live in module state.** A new `src/gate-phase.ts` follows the
   `pendingWait` precedent. `decidingHook` clears the phase on entry.

## Developer answers (2026-12-13)

- **Deferral wording.** "A rung with no deadline runs it: git's own pre-commit
  hook if it runs the gate, and the push rung in any case."
- **No config advice in the deadline deny.** When a phase is named, the deny
  advises smaller commits or a terminal commit. It does not suggest raising
  `hookDeadlineSeconds`.
- **The 20s allowance** stays as planned. The live check confirms it.

## Steps

Each step is TDD (the failing test first), passes the repo's own gates, and is
one commit.

1. **The deadline arithmetic** (new `src/hook-deadline.ts`).
   - Builds `hookDeadline`, `mutationBudgetEnd` and `HOOK_DEADLINE_VARIABLE`.
   - Tests:
     - the deadline counts from the process start and is an integer;
     - a delegated run decides 2s before its parent;
     - a parent deadline later than the run's own is ignored;
     - an unreadable parent deadline is ignored;
     - the mutation budget ends grace plus 20s before the deadline.
2. **`decidingHook` counts from the process start and honours its parent.**
   - `CliDependencies.startedAt`. The delegate's env carries the deadline.
   - First, add `startedAt: Date.now()` to every test helper that runs a hook
     gate mode. Otherwise stryker's long-lived vitest workers abandon every
     hook test.
   - Tests:
     - an old process start abandons at once;
     - a delegated run abandons at its parent's deadline;
     - the delegate is told the deadline;
     - with no seam, the deadline counts from `performance.timeOrigin`.
3. **`runUnderLock` takes `timeoutMs`.** Tests:
   - a budgeted spawn carries the timeout, and the probe does not;
   - the commit wait is cut to the budget;
   - a bare run carries the timeout too;
   - with no budget there is no `timeoutMs` key.
4. **The record and the row say "over budget."** `budgetMs`, `overBudget` and
   `outcomeOf`. Tests:
   - the fields pass through;
   - they round-trip;
   - a bad value is dropped;
   - an old row still parses;
   - a cut run is `over-budget`, not `defer` or `lock-timeout`;
   - a blocked gate whose run was cut is `block`.
5. **`runStryker` honours a budget.** Tests:
   - stryker is spawned with the budget that is left;
   - a run stopped by its budget defers every file with `OVER_BUDGET_MARKER`,
     and nothing is reported as an analyzer failure;
   - a spent budget launches nothing and defers;
   - a run that wrote its report as time ran out is judged on that report;
   - a cut re-test keeps the first report's survivor and defers the re-tested
     files;
   - with no budget there is no timeout.
6. **A killed run's timeouts are not reused.** `withoutUnsettledTimeouts` and
   the marker. Tests:
   - the pure helper;
   - the next run starts without the killed run's timeouts and re-tests them;
   - a finished run leaves no marker;
   - a marker left by an abandoned gate is honoured.
7. **The commit gate passes the budget and says why it deferred.** On Claude,
   `allowCommit` carries the deferral note as context. Tests:
   - the PreToolUse gate gives stryker the deadline less its margin;
   - `gate --mode=commit` gives stryker no budget;
   - an allowed commit says mutation was deferred for its budget;
   - a lock-busy deferral still says the lock is busy.
8. **Phases, and a deadline deny that names one.**
   - Phases are set in `runStack`, in `runStryker` (preparing its cache,
     mutating N files, re-testing N timeouts) and in the audit.
     `deadlineReason` builds the deny text.
   - Tests:
     - the deny names the phase and does not blame the machine;
     - with no phase, the deny keeps today's machine-load text;
     - a lock wait still takes precedence;
     - the stryker phases are set at their spawns.
9. **An abandoned gate writes its row.** `loggedGateRun` registers the pending
   run when it starts, and `logAbandonedGate` writes `outcome: 'abandoned'` with
   the phase. Tests:
   - the writer;
   - `phase` round-trips;
   - an abandoned commit gate and an abandoned stop gate each leave a row.
10. **`guardrails stats`.** Adds a per-rung line,
    `stryker over its hook budget: N run(s) (M at the re-test)`, also in
    `--json`.
11. **Docs.**
    - `docs/adoption.md`: the hook deadline, the mutation lock, stopped runs,
      and the run log and stats.
    - `config.ts` doc comments.
    - The crushing-mutants guidance and its skill.
    - The fixer prompt's deferral line. Rebuild, then commit the regenerated
      `.github/agents/`.
    - `upgrades/unreleased.md`.
    - `plan.md`: delegated runs now share the outer deadline.

**Done (PR):** `npm run test:coverage` and `npm run check:graph` are green, and
the mutation gate passes with no new sanction. A live check shows a stopped
commit decides within 240s.

## Deviations (recorded while implementing)

- **The abandoned row has no `project`, `branch` or `head`.** It is written
  synchronously on the way out, and those fields come from git spawns that
  cannot run there. It carries `repo` (the folder name), `rung`, `ship`, the
  times, `outcome: 'abandoned'`, `phase` and the machine part.
- **`endPendingGate` takes the gate it ends.** It clears the pending gate only
  when it is the same one, so a late `finally` from an earlier gate cannot
  clear a later gate's record.
- **The unsettled-timeouts marker and the cache scrub are best effort.** A
  write that fails (a read-only `reports/`, or a test seam with no
  `writeFile`) is ignored rather than failing the gate. Missing the marker
  only means the next run reuses Timeouts it would otherwise re-test.
- **`withoutUnsettledTimeouts` returns the text unchanged** when the cache is
  not JSON it can read, so a damaged cache is left for stryker to reject as
  it does today.
- **`RetestPlan` gained `files`**, the picked files without duplicates, so a
  re-test the budget cuts can name them in its warning.
- **The row writers share `machineSpan` and `writeRow`.** Adding
  `logAbandonedGate` duplicated the machine part and the append of the
  existing writers; the commit gate's duplication check sent it to the
  refactorer, which extracted them.
- **`guardrails stats` leaves `overBudget` out** of a rung no budget stopped,
  in the text and in `--json`, as it does for the other optional parts.

## Risks

- **The Bash tool's timeout.** After a budget deferral, git's pre-commit gate
  runs the remaining mutation inside the agent's Bash call, which is capped at
  2 minutes by default and 10 at most. If it is cut off, the partial cache it
  leaves is free of Timeouts, so a retry is shorter.
- **Test helpers that omit `startedAt`.** They pass locally but abandon under
  stryker. Step 2 greps for every caller.
- **Coupling on a message prefix.** Telling the two deferrals apart by prefix is
  the same coupling as `LOCK_TIMEOUT_MARKER`, and step 7's tests pin it.

## Follow-up issue (not in this change)

"#317 follow-ups: lock hold accounting, stryker sandboxes, uncovered rungs":

1. **Finding 4.** `lock.heldMs` omits the hold of the #202 re-test.
2. **Finding 5.** A killed stryker leaves `.stryker-tmp/sandbox-*` behind.
3. **The Swift mutation runner** gets no budget at the PreToolUse rung.
4. **A gate abandoned before `loggedGateRun` starts** writes no row.
5. **Comment 3.** Why a passing run's verdicts are not reused by an identical
   run straight after it.
