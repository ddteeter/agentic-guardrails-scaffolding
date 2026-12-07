# Six small fixes for the next release (#295, #296, #297, #298, #299, #300)

One PR on branch `wave28-toolkit-fixes`, from `origin/main` @ 7195b54. Each
step is test-first and is one commit. #216 was in the first list; it was
already fixed by #255 (v0.20.0) and is closed.

## Rules for whoever implements a step

- Read the issue named in the step (`gh issue view <n>`) and this step. Do
  not read the other steps.
- A failing test first, then the change. `npm run typecheck`, `npm run lint`
  and the touched test files must pass before the commit.
- Never run stryker or `guardrails gate --mode=push`. The commit rung may wait
  up to 60 s on the mutation lock and then defer; that is expected.
- No suppressions, no `sanctionedSuppressions` entry, no `--no-verify`. If a
  check cannot be satisfied, stop and report it.
- Text an agent reads (notes, advice lines, denials) is plain, complete
  sentences. Follow the wording given in the step.

## Step 1. #297: a help call is not a foreground wait

**Where:** `guardrails-core/src/foreground-wait.ts`, `test/foreground-wait.test.ts`.

**Change:** `gh pr checks … --watch` and `gh run watch` are waits only when
the command does not ask for help. Use the rule `guardrails ship` already
has (`HELP_ARGUMENT`, `hasRealShip`): `--help` or `-h` as a whole argument
of that one command, and every occurrence in the command line must ask for
help for the line to pass. For `gh pr checks`, the help argument may come
before or after `--watch`.

**Tests:**

- Allowed: `gh run watch --help`, `gh run watch -h`,
  `gh pr checks --watch --help`, `gh pr checks 12 -h --watch`.
- Still denied: `gh run watch 123`, `gh run watch --helpful`,
  `gh run watch --help && gh run watch 123`,
  `gh pr checks 12 --watch; gh pr checks --watch --help`.
- The wait loop and `sleep` patterns have no help form; leave them.

**Done:** those tests pass beside the existing ones.

## Step 2. #299: `sanction` does not list what is already granted

**Where:** `guardrails-core/src/sanction-proposal.ts`, the `sanction` command
in `src/cli-core.ts`, `test/sanction-proposal.test.ts`.

**Change:**

- A finding is not proposed when the config already grants it with enough
  budget: a keyed grant for the same key whose count (1 when absent) is at
  least the number of occurrences in the file, or a whole-file grant for
  that path and kind.
- A key that is granted with too small a count is still proposed, with the
  full count. Its lines say that it raises an existing grant, from which
  count to which. Its precedent number does not count its own entry.
- The output says how many suppressions in scope were already granted. When
  every one was, it ends with the existing "Nothing to derive" line.

**Tests:**

- The issue's check: derive an entry, add it to the grants, derive again,
  and get no proposal and "Nothing to derive".
- A whole-file grant covers its path and kind, and not another kind.
- Two occurrences against a grant of one: one proposal with count 2, the
  "raises" line, and a precedent that leaves the existing entry out.
- A file that cannot be read still falls back to count 1.

**Done:** those pass; `guardrails sanction` on this branch's own tree prints
"Nothing to derive".

## Step 3. #295: the deferred-mutation note names no command

**Where:** `deferredMutationNote` in `guardrails-core/src/cli-core.ts`,
`test/cli-core.test.ts`.

**Change:** the note becomes (decided 2026-12-06):

> mutation testing was deferred for N file(s) because the mutation lock is
> busy, so this rung did not measure them. The push rung measures them when
> you ship (`guardrails ship`): do not report the work done before that
> push has passed, and do not start a push-rung run only for this.

Then search for the old instruction elsewhere and bring it into line:
`git grep -n "gate --mode=push" -- guardrails-plugin docs guardrails-core/src guardrails-core/upgrades`.
Change only text that tells an agent to run the push rung because mutation
was deferred. Rebuild if `guardrails-plugin/agents/` changes, and commit the
regenerated `.github/agents/`.

**Tests:** the note for a deferred commit holds no `gate --mode=push`, names
`guardrails ship`, and still gives the file count. Both pointers that carry
it (the fixer pointer and the wait pointer) are covered.

**Done:** tests pass; the grep finds no remaining instruction of that kind.

## Step 4. #300: a red run after the base moved can be re-run

**Where:** `adviceOf` and `rerunPlan` in `guardrails-core/src/ship.ts`,
`test/ship.test.ts`, ship's help text in `src/cli-core.ts`.

**Why it is safe:** `baseCheck` refuses to push a branch that is behind its
base. So when the base has moved by the time CI is red, the red run did not
test the base's new commits, and they did not cause the failure.

**Change (decided 2026-12-06):**

- `adviceOf`, base moved, at least one run re-runnable: advice is
  `rerun-failed`, with this line (the base's name filled in):

  > origin/main moved after this commit was tested, so its new commits did
  > not cause this. Re-run the failed jobs with guardrails ship
  > --rerun-failed; if they fail again, rebase onto origin/main and ship
  > again. A ruleset that requires an up-to-date branch still needs the
  > rebase before merge.

- Base moved and nothing re-runnable: `rebase`, as today. Human gates:
  `wait`, as today.
- `rerunPlan` no longer stops with `behind` when the base moved. It goes on,
  and the outcome carries a warning: the base moved after the commit was
  tested, the re-run tests the same merge as before, and a ruleset that
  requires an up-to-date branch still needs a rebase before merge.
- The `behind` state stays for `baseCheck`.

**Tests:** the advice and line for moved-and-re-runnable; moved with only a
`startup_failure` run stays `rebase`; `--rerun-failed` with a moved base
re-runs, watches, and reports its result with the warning; the existing
tests that expect `behind` from `--rerun-failed` are changed to match.

**Done:** tests pass; help text and any doc that says a moved base refuses a
re-run are corrected.

## Step 5. #296: the run-log row counts clone verdicts

**Where:** `guardrails-core/src/clone-check.ts`, `src/gate.ts`
(`cloneEvidence`, the recorder), `src/gate-run-log.ts`, `src/run-log.ts`
(`GateRow`), the stats modules (`src/run-stats.ts`, `src/checked-stats.ts`),
and their tests.

**Change:**

- `GateRow` gains `clones?: { judged: number; reshaped: number; released: number }`.
  - `judged`: recorded groups that are no longer reported and were given a
    verdict at this run.
  - `reshaped`: `clone-reshaped` findings raised at this run.
  - `released`: `clone-reshaped` findings released at this run.
- The field is present only when the gate had a clone record with at least
  one group to check. It is absent on a cached row and on a run with no
  duplication report.
- Rows written before this change still read.
- `guardrails stats` reports, per rung, the totals of the three counts and
  how many runs carried the field. It prints nothing for a rung with none.

**Tests:** a run that raises, a run that releases, a run with an empty
record (no field), a cached row (no field), an old row without the field
(still read), and the stats line.

**Done:** tests pass; the upgrade note (step 7) names the field.

## Step 6. #298: the release line reaches the agent

**Where:** `reportReleases` and the commit gate's result in
`guardrails-core/src/gate.ts`, `gatePreToolUseCommand` in `src/cli-core.ts`,
`src/hook-io.ts`, and their tests.

**Change (decided 2026-12-06):**

- The commit gate's result carries the release line when it released
  findings. The line is still written to stderr, for a commit from a
  terminal.
- PreToolUse, Claude dialect, gate passed, line present: write

  ```json
  {
    "hookSpecificOutput": {
      "hookEventName": "PreToolUse",
      "additionalContext": "<the line>"
    }
  }
  ```

  with no `permissionDecision`, so the normal permission flow is untouched.
  With no line, the hook stays silent, as today.

- PreToolUse, gate blocked on something else in the same run: the line is
  added to the denial's reason, in every dialect.
- Copilot and Codex have no channel on a passing hook. Nothing changes for
  them; step 7 records the limit.

**Tests:** the JSON above for a Claude pass with a release; silence for a
pass without one; silence for Copilot and Codex on a pass; the line inside
a deny reason; no `permissionDecision` key on the pass output.

**Done:** tests pass. Whether Claude Code delivers the context is settled by
step 8, not by these tests.

## Step 7. Docs

- `guardrails-core/upgrades/unreleased.md`: the six changes, each as what an
  agent now sees or does differently. Name the `clones` row field, the
  changed `rerun-failed` advice, and the changed deferred-mutation note.
- `docs/live-loop-verification.md`, step 9: the release line now arrives as
  hook context in a Claude Code session.
- `docs/superpowers/specs/2026-12-04-structural-fixer-design.md`, "Known
  limits": Copilot and Codex agents still do not see the release line.

## Step 8. Live check (run by the coordinating session, not an agent)

Run live-loop step 9.3 from a throwaway worktree built from this branch. The
third commit must go through and the release line must appear in what the
agent sees. Record the run in the step's dated section.

If the line does not arrive, stop and ask the developer before trying the
git-hook route. Step 6's code is then either reverted or kept dark,
whichever they choose.

## Step 9. Ship

- Rebase onto `origin/main`; `npm install`, typecheck, lint, tests.
- Ask the wave's coordinator (coordinator-28) for a push gap. In that gap,
  one background `guardrails ship --body-file=<f>`.
- A gate block or red CI is handed to a fresh small agent with the failure
  output and the diff. A surviving mutant that is equivalent comes back to
  the developer as a sanction question.
- No merge without the developer's say.

## Who does what

Steps 1 to 7 run one after another in the worktree
`.claude/worktrees/wave28-fixes`, each by a fresh Opus agent given this
file's path and its step number. Steps 1 and 2 go to one agent, steps 3 and
4 to a second, steps 5 and 6 to a third, and step 7 to a fourth.

## Not in this PR

- The Stop rung writes the same release line to stderr, which a passing
  Stop hook does not show the agent either. To be filed.
- Under `enforcement: warn` the PreToolUse gate reports on stderr, and the
  hooks reference says an agent never sees the stderr of a hook that exits 0. To be checked in step 8 and filed if so.
- #229's remaining idea (re-test only the survivors) and #294.
