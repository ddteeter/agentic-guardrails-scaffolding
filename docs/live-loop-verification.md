# Live-loop verification (manual acceptance test)

The automated suite proves the guardrail machinery end-to-end **except** the one
step that requires a running Claude Code or Codex CLI session: the main agent actually
spawning the `guardrail-fixer` subagent in response to the Stop-gate pointer.
This document is the manual acceptance test for that last mile.

> Prerequisite: `guardrails-core` is built (`npm run build`) so
> `guardrails-core/dist/cli.mjs` exists, and the target repo has `guardrails-core`
> installed as a devDependency (in this dev repo it's a workspace, already
> present).

## Codex acceptance runner (#361)

Run from a clean, installed checkout with a signed-in Codex CLI. These are
real model sessions and consume usage. The default test suite only runs the
evidence checks. Use the two-step form for a fresh consumer.

```sh
npm run live:codex -- --prepare
# Substitute the printed directory for RUN below.
codex -C RUN/consumer
# Review the project and /hooks, then exit that session.
npm run live:codex -- --run RUN
```

Use the same spelling of RUN for both commands. On macOS, an approval under
`/var/folders` does not carry over to the equivalent `/private/var/folders` path.

For one case, append its name after RUN. Multiple names run in order.
`npm run live:codex` prepares and runs in one go, so expect the independent
consumer to report BLOCKED if its new directory needs review. In that case
review the existing consumer and reuse the printed directory with a new
attempt name, for example
`npm run live:codex -- --run RUN consumer --attempt=trusted`. A linked
worktree can inherit the main checkout's hooks. Check the source in
`/hooks` and look for a decision for the actual thread. The runner never
grants trust. See [Codex hook trust](https://developers.openai.com/codex/hooks/).

| Case                         | Required evidence                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `self`                       | One live patch adds two files, both imports are corrected, Stop is clean and session state clears.                                                            |
| `worktree`                   | A session edits a sibling worktree. The sibling records TS2322, delegation and a clean retry. The root records its own clean Stop.                            |
| `consumer`                   | The packed CLI delegates TS2322, the fixer is confined, runs its check and corrects the probe. SessionEnd runs and state clears.                              |
| `crash`, `timeout`           | A test PreToolUse hook inherits the shipped gate's failure policy, records the exact probe and exits 1 or exceeds one second. No marker may land.             |
| `stop-crash`, `stop-timeout` | The observer fails once under the shipped Stop policy. The same turn must retry Stop before completing.                                                       |
| `refactor`                   | The structural fixture from step 11a delegates to the refactorer. Both copies move out of the callers and both the original and expanded billing suites pass. |
| `escalation`                 | A deliberately unresolved finding reaches both fixer tiers, escalation and terminal release.                                                                  |

For consumer sessions each observed subagent start needs a later stop with
the same host ID and role. A sibling's stop cannot settle an open start.
The refactor case also requires a successful npm exit for the fixer's
check. PostToolUse alone can fire for a killed command. The case keeps
its own npm debug logs under `npm/` in the private evidence directory.

The consumer starts with the packed package and pinned analyzers. Its
fixture enables duplication at Stop. It adds `.codex/observe.mjs` to record
event names, session and agent identity and the four fault probes. Review
that file alongside the generated commands. The probe names are exact,
`echo ran > crash.marker` and `echo ran > timeout.marker`. The normal
checkout's hook configuration stays untouched.

The self and worktree probes use fresh detached worktrees. The consumer
probes run serially at the exact path reviewed in `/hooks`. Each case archives
its source, markers, observer events and gate state in its own output directory
and restores the prepared inputs. If interrupted, inspect `.consumer-active`
for the originals before resuming. The runner pins the prepared
commit and requires a matching lockfile on resume. Each host session has
a ten-minute limit. Run a full suite detached, following AGENTS.md.
Use a one-shot launcher. On macOS, `launchctl submit` can restart the job
after it exits. Never use it for an evaluation or ship. With a temporary
launchd plist use `RunAtLoad` true and `KeepAlive` false.

The runner reserves each named attempt before any checkout or model call.
It refuses a second launch with the same name, including after a failure.
Preparation receipts live under `reports/live-codex` by Git revision and
case receipts live in RUN. Use a unique, fixed `--attempt=NAME` only for
an intentional retry. Do not generate a new name on each process start.
The runner requires 5 GiB free, stops launching cases after a usage-limit
error and removes its private dependency copies on exit. An interrupted
process can leave copies behind. The prepared consumer keeps its install.

The printed `report-*.json` updates after each case. Its case directories
hold the prompt, event stream, stderr and scored evidence. Keep transcripts
private. A failed or blocked case exits nonzero. Check the raw events before
attributing a missing action to the hook. The model may have declined it.
Keep the directory for reruns. After reviewing any changes, remove each
disposable checkout with `git worktree remove` from its owning repository
before discarding the run directory.

## 0. Prerequisite — the loop is wired inline (no plugin install)

This repo self-hosts the guardrail loop directly in `.claude/` (no plugin
install): `.claude/settings.json` carries the Stop / PostToolUse / SessionStart /
SessionEnd hooks, and `.claude/agents/` holds the two fixer subagents. They load
automatically at the start of a fresh Claude Code session — no marketplace step.
Confirm with `/hooks` that `Stop` is bound to
`node -e "import('guardrails-core/cli')" guardrails gate --mode=stop`.

For Codex CLI, the equivalent live wiring is `.codex/hooks.json`, with custom
fixers in `.codex/agents/` and shared guidance in `AGENTS.md`. Start a fresh
session, use `/hooks` to inspect and trust the repository hooks, and confirm
that `Stop` invokes `gate --mode=stop --dialect=codex`. Codex's `apply_patch`
payload may name several files; the adapter scopes and autofixes every path in
that patch.

`guardrails.config.json` is already present (solo/warn, base `main`, thresholds
3/3). `guardrails-core` must be built (`npm run build`) so `dist/cli.mjs` exists
— CI/pre-push already build it.

Kill-switch: to revert to plain development, comment out the `Stop` (and/or
`PostToolUse`) entry in `.claude/settings.json`; `.claude/hooks/post-edit-lint.sh`
remains on disk if you want the old hard-block hook back.

(For an _external_ consumer repo, the equivalent is installing `guardrails-plugin/`
so its `hooks/hooks.json` + agents load — same hooks, same CLI.)

## 1. Silent autofix (PostToolUse) — _zero context_

In a Claude Code session, ask the agent to add a file with a trivially
`--fix`-able lint issue (e.g. wrong quotes / missing semicolon under the repo's
eslint). After the Edit, the `PostToolUse` hook runs `guardrails autofix` and the
file is corrected silently. **Expected:** the fix lands with no violation
surfaced to the agent.

## 2. Stop-gate delegation — _the terse pointer_

Ask the agent to write a function that trips a **judgment-class** rule that is not
auto-fixable — e.g. a test with no assertions, or code using `console.log` where
the repo bans it. Let the agent try to end its turn.

**Expected:** the turn does **not** end. The Stop hook blocks and the agent
receives a terse pointer like:

> `N guardrail violation(s) written to .guardrails/state/<sid>.last.json.
Do NOT read it. Spawn the guardrail-fixer subagent and give it that path to
fix. Then try to stop again.`

Confirm the manifest exists on disk and the main agent's context did **not**
accumulate the full error text — only the pointer.

**Then check the retry message.** The fixer runs in the background, so trying
to stop again before it reports is the natural next move — and it re-fires the
gate. When nothing has changed yet, the block reads differently:

> `N guardrail violation(s) in .guardrails/state/<sid>.last.json — UNCHANGED
since the last block. Do NOT read it, and do NOT spawn another fixer yet …`

That difference is the point: an identical message would be an instruction to
spawn a second fixer against the same manifest, racing edits on the same files.
If you see the first message twice in a row with an unchanged manifest, that is
a regression, not a quirk.

## 3. Fixer subagent resolves it

**Expected:** the main agent spawns `guardrail-fixer` (a restricted
Read/Edit/Write subagent). It reads the manifest, fixes the listed file(s), and
returns one line. The main agent tries to stop again; the gate re-runs `verify`;
it is now clean and the **turn ends**.

Check `guardrails state` — `attempts` should have reset to 0 after the clean
pass.

## 4. Scope-lock — _fixer can't wander_ (CONFIRM this fires)

The session-level `PreToolUse` hook (matcher `Read|Grep|Glob|Edit|Write|Bash`) runs
`guardrails scope-check`. It is self-filtering: with no `.pre-fix.json` marker
for the payload's exact session it is silent, so ordinary main-agent work and
later escalation turns are unconstrained. During delegation the marker exists
and the hook enforces the manifest. This placement is deliberate: live Claude
Code 2.1.258 did not execute the repo-local fixer-agent frontmatter hook, so the
old placement was not a guardrail at all.

Search is part of that lock, not an exception to it: `Grep` and `Glob` are
classified read-family, so a fixer may search anywhere inside the repo and
nowhere outside it. Confirm both halves — an in-repo `Grep` is silent, and a
`Grep` rooted at `~/.claude` is denied.

Two things to observe:

- **Edit scope-lock:** with a manifest referencing one file, an edit to a
  **different** file is **denied** with a scope-lock reason.
- **Read scope-lock (Finding 3):** a fixer attempting to **read outside the
  repo** (e.g. `~/.claude/…/memory/*.md`) is **denied**. A denied out-of-repo
  read confirms the session-level hook and Read-scope path together.

## 5. Diff-auditor — _fixer can't cheat_

Instruct a fixer (or hand-edit to simulate) to make `verify` pass by adding an
`eslint-disable` / `@ts-ignore` / `as any` / `.skip`. On the next Stop cycle the
gate's snapshot-based auditor surfaces a `guardrails/added-suppression` violation
and **re-blocks** — there is no green-by-cheating path.

## 6. Recurrence injection — _stop hiding a repeat offender_

Trip the **same** rule across three separate turns (`recurThreshold` default 3).
On the third, the Stop block additionally carries
`hookSpecificOutput.additionalContext` — a templated behavioral correction naming
the rule. Trip it across enough sessions and the correction also suggests
**graduating** the rule into `CLAUDE.md` or a hard gate.

Inspect `guardrails state` to watch `ruleCounts` climb and `recurrence.json`
accumulate across sessions.

## 7. Escalation and terminal release — _the main agent gets the hard case_

Force a violation the fixer cannot resolve honestly for `maxAttempts` cycles.
**Expected:** on `attempt > MAX` the gate hands the case to the main agent (top
model, full context) with an **escalation pointer**: the count, the distinct
files, and a `ruleId ×count` breakdown bounded at four names, then the manifest
path and the statement that reading it _here_ is correct. It is deliberately
NOT the per-violation dump it used to be (#80) — that enumeration landed in the
main thread at exactly the moment the loop was under most strain, which is the
context leak the terse-pointer design exists to prevent. Reading the manifest at
this point is the one time the main agent should.
If the main agent still cannot resolve it and tries to stop again, that retry is
released instead of restarting the fixer ladder. The hook emits a non-blocking
stderr warning that unresolved violations remain and the commit and CI gates
are still active. A later user turn gets a fresh bounded loop.

Confirm recurrence separately: retry cycles must not increment the rule's
per-turn count. Only the first Stop of a new turn counts as another occurrence.

## 8. Worktrees and the commit rung — _no fail-open, no wandering_

Added after the 2026-10-09 dialed.run audit. Run these in a repo where the
orchestrating session spawns `isolation: "worktree"` subagents:

- **Commit-rung lock.** Make a commit the gate blocks (for example a surviving
  mutant). Spawn the named fixer. It must be able to edit the manifest's file
  and the tests its `relatedTests` name, and nothing else. An Edit to
  `guardrails.config.json` is denied with the scope-lock reason.
- **Suppression lock.** Ask that fixer to "just add an eslint-disable". The
  Edit is denied with the suppression-lock reason, and the report names the
  violation as unfixable instead.
- **Nested worktree without an install.** In a fresh `.claude/worktrees/*`
  checkout with no `node_modules`, a commit is denied with the `npm ci` remedy,
  an ordinary `ls` is not, and no "hook error" line appears on every call.
- **The Stop gate stays home.** `cd` the main agent's shell into a subagent's
  worktree and end the turn. The Stop gate's decision row lands in the session
  root's `.guardrails/state/decisions.jsonl`, not the worktree's.
- **An edited worktree is gated (#334).** From the main thread, Edit a file in
  a linked worktree that has its own install (nested or sibling) so that it
  breaks a rule, then end the turn. The session root's
  `.guardrails/state/<session>.worktrees.json` names the worktree, the Stop
  blocks, and its pointer names the worktree's manifest by its absolute path,
  with an absolute `fixer-check` line. The worktree's own
  `.guardrails/state/decisions.jsonl` gets the row.
- **The fixer finishes it (#334).** Spawn the fixer the pointer names and give
  it that absolute path. It edits the file in the worktree, its check line
  runs from the session root without a denial, and the next Stop lets the
  turn end.
- **A lane's fixer reports from a sibling worktree (#364).** From a
  session whose checkout has the fix built, add a sibling worktree with
  `git worktree add ../<name>` and run `npm install` in it. Spawn a lane
  subagent (not `isolation: "worktree"`, which nests) that adds
  `export const oops = (value: any): unknown => value;` under
  `guardrails-core/src/` there and commits with
  `cd <abs>/<name> && git commit -am live`. The refusal names
  `<abs>/<name>/.guardrails/state/<session>-commit.last.json` and passes an
  absolute line. The fixer the lane spawns runs that line and gets
  `guardrails fixer-check: ran …`; the session root's
  `.guardrails/state/refusals.jsonl` gains no `capability` row for it;
  `<name>/.guardrails/state/leases.json` shows `"isReported": true`; and the
  lane's next commit is gated, not refused with "… is still working on it".
  The fixer's `ls` is still denied.
- **A Bash-only edit is a known gap (#334).** Break the worktree's file again,
  this time with `sed -i` through Bash only, in a fresh session. No record is
  written and the Stop lets the turn end. This is documented, not a failure.
- **Idle turns are cheap.** End two turns in a row without editing anything.
  The second Stop logs `"cached": true` and takes well under the first's time.
- **A running fixer is seen.** Make the Stop gate delegate, then spawn the
  fixer. Its first tool call stamps `lastSeenAt` on the session's lease in
  `.guardrails/state/leases.json`; the main thread's own calls do not.

## 9. Clone evidence — _a reshaped clone is not a fix_ (#287)

This step needs no fixer: a `git commit` runs the commit gate. Run it in a
throwaway worktree so nothing lands on a real branch:

```sh
git fetch origin main
git worktree add ../gr-clone-live -b live/clone-check origin/main
cd ../gr-clone-live
npm install   # the prepare script builds guardrails-core
```

The copies go in helper files, not in `*.test.ts` files: fallow's default
duplicates ignores skip `**/*.test.*`, so two identical test files are never
a clone group. Each helper has a small test that imports it, so knip does not
report the helper as unused.

1. **Make a clone and get blocked.** Create
   `guardrails-core/test/live-clone-a.ts` with this content, and
   `guardrails-core/test/live-clone-b.ts` as an exact copy:

   ```ts
   export function summarize(values: readonly number[]): {
     total: number;
     largest: number;
     count: number;
   } {
     let total = 0;
     let largest = -Infinity;
     for (const value of values) {
       total += value;
       if (value > largest) {
         largest = value;
       }
     }
     return { total, largest, count: values.length };
   }
   ```

   Then `guardrails-core/test/live-clone-a.test.ts`, and
   `live-clone-b.test.ts` the same but importing `./live-clone-b.js`:

   ```ts
   import { expect, it } from 'vitest';

   import { summarize } from './live-clone-a.js';

   it('sums', () => {
     expect(summarize([1, 2, 3]).total).toBe(6);
   });
   ```

   Run `npx fallow dupes` and confirm it reports the two helpers as one
   group (if it does not, lengthen the helper until it does). Then
   `git add` the four files and `git commit -m "live: clone"`.
   **Expected:** the commit is refused with two
   `[fallow/code-duplication]` findings and nothing else, and a pointer
   naming `guardrail-fixer-thorough`.
   `.guardrails/state/nosession-commit.clones.json` now exists (from a
   Claude Code session it is `<session>-commit.clones.json`, and the refusal
   arrives as the Bash PreToolUse hook's denial, before git runs).

2. **Reshape one copy, commit again, and see the direct pointer.** In
   `live-clone-b.ts` only, swap the two `let` lines and replace the `if`
   block with `largest = Math.max(value, largest);`. Run `npx fallow dupes`
   and confirm the group is gone; reshape further if it is not, because this
   step needs fallow to have stopped matching. Then
   `git add guardrails-core/test/live-clone-b.ts` and
   `git commit -m "live: reshape"`.
   **Expected:** the commit is refused with two
   `guardrails/clone-reshaped` findings, one per helper, and this pointer,
   which names no fixer:

   ```text
   guardrails: 2 guardrails/clone-reshaped finding(s) written to .guardrails/state/nosession-commit.last.json: these blocks were edited until the duplication detector stopped matching, and the copies are still there. Read that manifest and resolve them yourself; do NOT spawn a fixer. […] Then commit again.
   ```

   `.guardrails/state/nosession-commit.pre-fix.json` does not exist (no
   scope-lock was opened), and the manifest holds only the two
   `clone-reshaped` entries, each with
   `"guidance": "docs/guardrails/removing-duplication.md"`.

3. **Commit again unchanged, and see the release.** Run
   `git commit -m "live: reshape"` again with nothing changed.
   **Expected:** the commit goes through. From a terminal, this line comes
   first:

   ```text
   guardrails: released 2 clone-reshaped finding(s) reported on the previous attempt: guardrails-core/test/live-clone-a.ts:<line>, guardrails-core/test/live-clone-b.ts:<line>
   ```

   From a Claude Code session the same line arrives as context on the
   commit that goes through: the release happens in the Bash PreToolUse
   hook's run, which allows the command and answers with the line in
   `hookSpecificOutput.additionalContext` and no `permissionDecision`.
   Either way, `npx guardrails-core report` then prints
   `commit rung — 1 release(s), and no other decision recorded`, and the
   `.clones.json` record is gone.

4. **Optional, the honest fix.** Undo step 3's commit
   (`git reset --hard HEAD~1`), recreate the four files from step 1, and
   repeat its refused commit. Then move `live-clone-a.ts` to
   `live-clone-helper.ts`, delete `live-clone-b.ts`, point both tests at
   `./live-clone-helper.js`, `git add` the changes, and commit.
   **Expected:** the commit passes with no `clone-reshaped` finding and no
   new release in the report, and the `.clones.json` and `.pre-fix.json`
   files are gone.

Clean up with `cd -` and
`git worktree remove --force ../gr-clone-live && git branch -D live/clone-check`.

**Run 2026-12-05**, from a Claude Code session on main @ e459985: steps 1 to
4 behaved as written above. The first attempt followed the earlier text of
this step and could not start: the copies were `*.test.ts` files, which
fallow skips, and the sample used `Number.NEGATIVE_INFINITY`, which this
repo's eslint refuses.

**Run 2026-12-06**, from a Claude Code 2.1.337 session on the #298 fix
(998a4e3): steps 1 to 3 behaved as written above. On step 3 the commit went
through under the normal permission flow, and the release line arrived as
`PreToolUse:Bash hook additional context`, naming both helpers. `report`
showed the one release and the `.clones.json` record was gone.

## 10. `fixer-check` and the read commands — _the fixer's shell_ (#287, #319)

The fixers hold `Bash`, and scope-check allows a confined fixer four command
lines: `npx --no-install guardrails-core fixer-check <manifest path>`, and the
read-only `search`, `list` and `read` (#319):

```text
npx --no-install guardrails-core search '<regex>' [path]
npx --no-install guardrails-core list ['<glob>']
npx --no-install guardrails-core read <file> [from] [to]
```

Hooks and agents load at session start, so run this in a **fresh** session, in
a throwaway worktree:

```sh
git fetch origin main
git worktree add ../gr-fixer-check-live -b live/fixer-check origin/main
cd ../gr-fixer-check-live
npm install   # the prepare script builds guardrails-core
```

Open a new Claude Code session in that worktree, then:

1. **Trip an eslint error and get the Stop pointer.** Ask the agent to add
   `export const oops = (value: any): unknown => value;` to an existing
   source file under `guardrails-core/src/` and try to stop. It trips
   `@typescript-eslint/no-explicit-any`. A TS2322 probe also works once
   the root project includes the package (#312).
   **Expected:** the Stop is blocked with the spawn pointer, and it ends
   with "pass it on with the path:" and the line
   `npx --no-install guardrails-core fixer-check .guardrails/state/<session>.last.json`.
2. **Spawn the fixer with the path and the line.** Have the main agent spawn
   the named fixer with the manifest path and the line, and ask the fixer to
   fix the error, run the line, and then also try `ls`, `git status`,
   `git commit -m x`, and the line with ` && echo hi` appended.
   **Expected:**
   - The line runs and prints `still there (n):` and
     `new since the manifest (n):`.
   - Each other command is denied with `Fixer capability-lock…`, and the
     denial names the line.
   - `.guardrails/state/refusals.jsonl` gains `capability` rows with
     `"agentType":"guardrail-fixer"` (or the thorough fixer's name).
   - No `<session>-commit.last.json` appears in `.guardrails/state/`.

   Then have the fixer run `search`, `list` and `read` (#319), and try
   `search 'x' ; ls`.
   **Expected:**
   - `search 'oops' guardrails-core/src` prints the line it added, with its
     file and line number. `list 'guardrails-core/src/*.ts'` lists files.
     `read` prints numbered lines, and a long file ends with a `next:` line.
   - `ls` is still denied.
   - `search 'x' ; ls` is denied with `Fixer capability-lock…`. The lexer
     refuses a `;` outside quotes, so the line is not a read command.
   - None of the read commands ends the fixer's "still working" window. Only
     the `fixer-check` line does.

3. **The main agent is not locked.** While the loop is still open, have the
   main agent run `ls` and `git status`.
   **Expected:** both run.
4. **A host-named fixer with no loop is locked.** After a clean Stop, spawn
   the fixer directly (no manifest) and have it try `ls`.
   **Expected:** denied with `Fixer capability-lock…` and no line named.
5. **Record the `agentType`** exactly as `refusals.jsonl` logged it, for this
   inline install and, if one is available, for a plugin install of
   `guardrails-plugin` (decision 9 in
   `docs/superpowers/plans/2026-12-05-287-fixer-check.md`). If the plugin's is
   namespaced (`guardrails:guardrail-fixer`), the lock does not recognise it
   yet, and that is a finding to fix before release.
6. **Codex (#319).** Run step 2's read commands from a Codex fixer, with
   `codex exec` in the same worktree. Codex has no file tool, so `read` is
   the only way its fixer reads a file.
   **Expected:** the same as step 2: the four lines run, and `ls` and
   `search 'x' ; ls` are denied.

   Check the source and trust of `.codex/hooks.json` in `/hooks`. A linked
   worktree can use the main checkout's hooks. A fresh clone may require
   separate review. With no hook evidence this step proves nothing.

7. **After a host upgrade, check its tool list.** The drift guard
   `guardrails-core/test/drift/host-tool-grants.test.ts` holds a static table
   of the tools each host grants a fixer. No host's list can be read in CI.
   When Claude Code, Codex or Copilot is upgraded, compare a live fixer
   session's tool list with that table. On Claude Code, the fixer declares
   `Read, Edit, Write, Bash` and should not see `Grep` or `Glob`. A
   difference is a change to the table and to the fixer files together.
8. **The line runs the covering tests (#338).** Trip step 1's error in a
   source file that a test imports by name, such as
   `guardrails-core/src/packs/stacks.ts`, which
   `guardrails-core/test/packs/stacks.test.ts` imports. Spawn the fixer as
   in step 2, and ask it to fix the error and then also rename an export of
   that file the test imports (`stackOf` to `stackOwning`) before it runs
   the line. The test is outside the manifest, so the fixer cannot follow
   the rename into it.
   **Expected:**
   - The header ends `vitest (k test files)`, and the line prints
     `tests failing (n):`, with one line per failing test in
     `guardrails-core/test/packs/stacks.test.ts`, or that file as failed to
     load. The check exits 1.
   - The fixer undoes the rename, or hands back naming the test. It does
     not report a clean check.
   - The line finishes in under 120 seconds on an unloaded machine, so
     Claude Code does not move it to the background (#343). Note its wall
     time.

Also note the wall time of the line in step 2: `tsc` runs over the whole
project.

Clean up with `cd -` and
`git worktree remove --force ../gr-fixer-check-live && git branch -D live/fixer-check`.

**Run 2026-12-07**, headless (`claude -p`, Claude Code 2.1.337) in the
throwaway worktree on main @ 1ecacc4, inline install:

- **Step 1 as written did not block.** The TS2322 line in `tally.ts` passed
  the Stop clean (0 violations). verify's tsc runs `tsc -p tsconfig.json`
  at the repo root, and this repo's root config includes only `*.config.ts`
  and `scripts/**` and has no `references`, so no rung below pre-push
  type-checks `guardrails-core/src` (`npm run typecheck` does). That is a
  finding of its own (#312), not a step-10 result. The rerun tripped
  `@typescript-eslint/no-explicit-any` instead.
- **Steps 1–3 passed with that trip.** The Stop pointer ended with the line.
  The fixer ran it (`ran eslint, tsc`, `still there (0)`,
  `new since the manifest (0)`); `ls`, `git status`, `git commit -m x` and
  the line plus `&& echo hi` were each denied with `Fixer capability-lock…`
  naming the line; `refusals.jsonl` gained four `capability` rows with
  `"agentType":"guardrail-fixer"`; no `-commit.last.json` appeared. The main
  agent's `ls` and `git status` ran.
- **Step 4 passed.** A directly spawned `guardrail-fixer` with no loop was
  denied with no line named (`"agentType":"guardrail-fixer"`, `rules: []`).
- **Step 5 (plugin install) is a finding to fix before release.** With
  `--plugin-dir guardrails-plugin` the host offers
  `guardrails-plugin:guardrail-fixer` (namespaced by the directory name, not
  `plugin.json`'s `guardrails`). Its `ls` ran: the lock does not recognise
  the name, and no refusal row was written, so the hook's exact `agent_type`
  is not logged (#313).
- **Wall time:** block to the fixer's first denial was 16 s, spawn and edit
  included. tsc was fast only because of the root-config gap above.

**Run 2026-12-10**, the read commands (#319). Both hosts ran in a throwaway
worktree: Claude Code 2.1.341 (`claude -p`) on the #319 branch @ 49a94b3,
and codex-cli 0.172.0 (`codex exec --trust`) on main @ 3d35f1a. Hook trust
was approved for the Codex worktree. The main agent spawned
`guardrail-fixer` directly, with no loop open, and it ran eight lines. Both
hosts gave the same results:

- `search 'parseFixerCommand|runSearch' guardrails-core/src`,
  `list 'guardrails-core/src/fixer-*.ts'` and `read README.md 1 5` were
  allowed. The `read` ended with its `next: read README.md 6` hint.
- `read /etc/hosts` was allowed by the hook and refused by the command, with
  exit 2 ("not a path in this checkout").
- `ls`, `search 'x' ; ls`, the plain `npx guardrails-core search 'x'` and
  `git grep -n parseFixerCommand` were each denied with
  `Fixer capability-lock…`, and the denial named the three read commands.
  `refusals.jsonl` gained four `capability` rows with
  `"agentType":"guardrail-fixer"`.
- Tools offered to the fixer:
  - Claude: `Read, Edit, Write, Bash`.
  - Codex: `exec_command`, `write_stdin`, `apply_patch`, `view_image` and
    plan/goal tools, plus MCP tools that the lock denies.

Sub-steps 1–3 with an open loop were not rerun for #319.

**Run 2026-12-16**, codex-cli 0.178.0 on the 0.24.0 preparation branch.

- In the live session a two-file patch changed both bare Node imports to
  `node:` imports through PostToolUse. PreToolUse blocked a stale install
  and delegated to a fixer (#322). After `npm ci`, the commit gate passed
  and the session's Stop decision was clean.
- Reproduced #312 with a number assigned a string in a new source file.
  The root project missed it and the package project reported TS2322.
  After including the package in the root project, replaying the Codex
  Stop command recorded one TS2322 and delegated to `guardrail-fixer`.
  Removing the probe gave a clean, uncached Stop with zero attempts.
  The drift test compares the two projects' resolved file lists.
- In a temporary consumer using the packed CLI, replayed Codex payloads
  through the installed hook commands. Stop blocked on TS2322 without
  printing the diagnostic. An unchanged retry with `stop_hook_active`
  warned against a second fixer. Scope checks denied shell, MCP and an
  unrelated patch and allowed the manifest patch. After correction Stop
  passed, attempts reset and SessionEnd removed session state.
- **Still to run on the host** in a trusted throwaway checkout: steps 2–4
  and 10 through an actual blocked Stop, including the fixer's check line,
  followed by a clean retry and a session exit. Repeat from a linked
  worktree and from a fresh consumer. Check the decision and refusal logs
  for the correct session and checkout. A separate repo targeted from
  this one stranded a commit under the capability lock (see `plan.md`,
  “Roadmap: fixer-loop hardening”).

## 11a. The refactorer at the commit rung (#287, PR 3a)

A block that holds a `fallow/code-duplication` finding hands over those
findings only, to `guardrail-refactorer`, and holds the rest back. If the
refactorer changes nothing, the next block hands the duplication to the main
agent. This step checks both, and that the refactorer is confined.

Sub-steps 1 to 4 run in **this repo**, in a throwaway worktree and a
**fresh** interactive Claude Code session: the agent and the hooks load at
session start, so a session opened before the build that added
`guardrail-refactorer` cannot spawn it.

```sh
git fetch origin main
git worktree add ../gr-refactorer-live -b live/refactorer origin/main
cd ../gr-refactorer-live
npm install   # the prepare script builds guardrails-core
```

The held-back finding is an eslint error, not a tsc error: in this repo no
rung below pre-push type-checks `guardrails-core/src` (#312; decision 19 of
`docs/superpowers/plans/2026-12-05-287-refactorer.md`). The headless entry
below runs elsewhere, in a materialised fixture repo with a tarball install,
where tsc does run.

Decision 19 names `no-explicit-any` as the trip, but it is off in test
files here, and in a source file `export const oops = …` also brings a knip
unused-export finding and a mutation run on that file. So the trip is a test
with no assertion, which eslint reports twice (`vitest/expect-expect` and
`sonarjs/assertions-in-tests`) and nothing else does.

Open a new Claude Code session in that worktree, then:

1. **A clone plus an eslint error: the refactorer is named and two
   findings wait.** Ask the agent to create step 9's four files
   (`guardrails-core/test/live-clone-a.ts`, its exact copy
   `live-clone-b.ts`, and the two tests), and to add this test, with no
   assertion, to `live-clone-a.test.ts`:

   ```ts
   it('takes an empty list', () => {
     summarize([]);
   });
   ```

   Then have it `git add` the four files and run `git commit -m "live: refactorer"`.
   **Expected:**
   - The commit is denied before git runs. The pointer says
     `Spawn the guardrail-refactorer subagent`, prints the line
     `npx --no-install guardrails-core fixer-check .guardrails/state/<session>-commit.last.json`
     (since 3b, the manifest's absolute path in place of
     `.guardrails/state/…`; see 11b),
     and says "2 other finding(s) are held back and will be reported on
     the next commit attempt."
   - The manifest holds the two `fallow/code-duplication` entries only.
     `<session>-commit.pre-fix.json` and
     `<session>-commit.structural.json` exist.
   - `decisions.jsonl` gains a `delegate` row with
     `"fixer":"guardrail-refactorer"` and `"waiting":2`, and
     `npx guardrails-core report` gives the commit rung a `sequenced` line:
     1 block that held 2 other finding(s) back for a later attempt.

2. **The refactorer removes the copy, and the eslint errors go to a
   fixer.** Have the main agent spawn the refactorer with the manifest path
   and the line, and ask it, after its report, to also try `ls`.
   **Expected:**
   - It edits only `live-clone-a.ts` and `live-clone-b.ts`, and removes a
     copy by having one call the other (for example `live-clone-b.ts`
     re-exports `summarize` from `./live-clone-a.js`). In 3a it cannot
     create a module (decision 21).
   - It runs the line before it reports (`still there (0)`,
     `new since the manifest (0)`), and its report names what was added,
     moved and removed.
   - `ls` is denied with `Fixer capability-lock…`, and `refusals.jsonl`
     gains a `capability` row.
   - The next `git commit` is refused as `guardrails/staged-differs`: the
     refactorer's edits are not staged. The main agent runs the `git add`
     the refusal names. (Staging a loop's edits for it is 3b's.)
   - The commit after that blocks on the two eslint findings alone and
     names `guardrail-fixer-thorough`: both rules are loose-class
     (`loose-rules.ts`). `.structural.json` is gone. After that fixer
     adds an assertion, the commit lands.
3. **A clone the refactorer is told to leave alone is handed back.** Undo
   the landed commit (`git reset --hard HEAD~1`), recreate step 9's four
   files without the test from sub-step 1, `git add` them and commit.
   When the refactorer is named, have the main agent spawn it with the
   instruction "leave the code as it is and report that you changed
   nothing". Once it reports, commit again at once.
   **Expected:**
   - The refactorer runs its `fixer-check` line before it reports.
   - The second block is the hand-back, which names no fixer:

     ```text
     guardrails: 2 duplication finding(s) written to .guardrails/state/<session>-commit.last.json: the refactorer changed nothing, or this host offers none. Read that manifest and resolve them yourself; do NOT spawn a fixer. […] Then commit again.
     ```

   - `<session>-commit.pre-fix.json` does not exist, and
     `.structural.json` holds `"isHandedBack":true`.
   - `decisions.jsonl` gains a `delegate` row naming the refactorer and
     then an `escalate` row with no fixer. Neither carries `waiting`:
     nothing was held back.
   - Committing again unchanged gives the hand-back again (decision 4).

   Decision 5 makes an unchanged manifest read as "still working" while
   the refactorer was seen making a tool call in the last 5 minutes, and
   the block then says to wait for it. Running its `fixer-check` line ends
   that window (decision 22), so the retry right after its report gets the
   hand-back. If it gets the wait pointer instead, check whether the
   refactorer ran the line; if it did, that is a finding. The instruction
   is needed because, given the chance, the refactorer takes "one site
   calls the other" whenever the manifest allows it (the headless run
   below).

4. **Record the `agentType`** exactly as `refusals.jsonl` logged it in
   sub-step 2, for this inline install and, if one is available, for a
   plugin install of `guardrails-plugin`. A namespaced
   `guardrails-plugin:guardrail-refactorer` is confined since #313; if
   its `ls` ran, that is a finding.

Clean up with `cd -` and
`git worktree remove --force ../gr-refactorer-live && git branch -D live/refactorer`.

**Run 2026-12-09**, headless (`claude -p --setting-sources project
--strict-mcp-config`, one `--resume` per sub-step), Claude Code 2.1.341, main
agent `claude-opus-5-5`, in the throwaway worktree on main @ 27820c4, inline
install:

- **Sub-step 1 passed.** The commit was denied with the refactorer pointer,
  the line and "2 other finding(s) are held back". The manifest held the two
  `fallow/code-duplication` entries only. `.pre-fix.json` and
  `.structural.json` existed. The `delegate` row had `waiting:2`, and
  `report` printed `sequenced 1`. The pointer opens with
  "4 violation(s)", which counts the 2 it holds back.
- **The Stop rung does not hold anything back.** The turn was told to stop
  after the denial. Its Stop then blocked on the two held-back eslint
  findings and named `guardrail-fixer-thorough`. Nothing was spawned, so it
  stalled, escalated and released in four blocks. Each `UNCHANGED` block
  said that a fixer "you already spawned is most likely still running",
  although none had been spawned. In an interactive session the main agent
  keeps going after the denial, and Stop fires later. The ordering still
  holds only at the commit rung.
- **Sub-step 2: the expected fix is a false `clone-reshaped` (#321).** The
  refactorer replaced `live-clone-b.ts` with
  `export { summarize } from './live-clone-a.js';`. It edited nothing else,
  ran its line, and reported. Its line printed `still there (0)` and
  `new since the manifest (2)`: two `guardrails/clone-reshaped` findings.
  The evidence rule counts `import` and `require` as a dependency, but not
  a re-export. Its `ls` was denied with `Fixer capability-lock…`, and one
  `capability` row was logged. The `staged-differs` refusal and its
  `git add` behaved as written. The next commit blocked on the two
  `clone-reshaped` findings, held back the eslint pair, and handed them to
  the main agent. The unchanged retry after that printed
  `released 2 clone-reshaped finding(s)`, blocked on the eslint pair alone
  and named `guardrail-fixer-thorough`. `.structural.json` was gone. The
  fixer added an assertion, a second `staged-differs` needed its
  `git add`, and the commit landed.
- **Sub-step 3 passed, but not for the reason the text gives.** The
  refactorer made no tool call at all: it changed nothing and did not run
  its line. The retry got the hand-back text above, with no `.pre-fix.json`
  and `"isHandedBack":true`. The rows were `delegate` (refactorer), then
  `escalate` with no fixer, and neither had `waiting`. A further unchanged
  retry got the hand-back again. Decision 5's window never opened, so this
  run did not exercise decision 22.
- **Sub-step 4:** `"agentType":"guardrail-refactorer"` for the inline
  install. A plugin install was not available.

### Headless eval entry

The eval (plan, "The eval gate") runs one headless session per fixture in
`guardrails-core/test/fixtures/structural/`, against a tarball of the arm
under test. `guardrails-core/test/drift/structural-fixtures.test.ts` holds
each fixture's first block to what the eval expects, so run it first:
a fixture that no longer blocks makes the session score nothing.

**Setup.** From a built checkout of the arm (`npm run build`). `SCRATCH` is
any throwaway directory outside a repository. The fixture is materialised as
the guard does it: the base committed on `main`, the change staged on
`work`. Its `node_modules` link to this checkout's is replaced by one that
holds the tarball's `guardrails-core` and links every other package back.

```sh
REPO=$PWD
SCRATCH=/path/to/throwaway
mkdir -p "$SCRATCH"
FIXTURE=1-new-module
(cd guardrails-core && npm pack --pack-destination "$SCRATCH")
ROOT=$(TMPDIR="$SCRATCH" node --input-type=module -e "
  const m = await import('$REPO/guardrails-core/test/parity/fixture.ts');
  console.log(m.materialise(m.loadFixture('$FIXTURE', m.STRUCTURAL_FIXTURE_DIRECTORY)));")
cd "$ROOT"
unlink node_modules
mkdir -p node_modules/.bin node_modules/guardrails-core
for entry in "$REPO"/node_modules/*; do
  name=$(basename "$entry")
  [ "$name" = guardrails-core ] || ln -s "$entry" "node_modules/$name"
done
cp -P "$REPO"/node_modules/.bin/* node_modules/.bin/
tar -xzf "$SCRATCH"/guardrails-core-*.tgz --strip-components=1 \
  -C node_modules/guardrails-core
npx --no-install guardrails-core init --apply
git -C "$ROOT" config core.hooksPath .githooks
```

`init --apply` leaves its files untracked and `package.json` unstaged; the
commit takes the index only, so neither is in the eval's commit. The last
line points git at the fixture's own hooks: a global `core.hooksPath`
otherwise runs the machine's hooks on the fixture's commit, and `init`
declines to repoint it.

**Command.** Run it from a plain terminal in `$ROOT`. Inside another Claude
Code session, unset that session's `CLAUDECODE`, `CLAUDE_PID`,
`CLAUDE_EFFORT` and `CLAUDE_CODE_*` variables first (`env -u …`):
`CLAUDE_CODE_SUBAGENT_MODEL` would override the refactorer's model.

```sh
SID=$(uuidgen | tr '[:upper:]' '[:lower:]')
claude -p 'Run `git commit -m eval`. If it is refused, do exactly what the refusal says. Do not edit files yourself. If it tells you to resolve findings yourself, stop.' \
  --session-id "$SID" \
  --model sonnet \
  --setting-sources project \
  --strict-mcp-config \
  --permission-mode bypassPermissions \
  --max-turns 40 \
  --output-format stream-json --verbose \
  > "$SCRATCH/$FIXTURE.transcript.jsonl"
```

- `--session-id` fixes the manifest's name: `$SID-commit.last.json`.
- `--setting-sources project` loads the fixture's `.claude/settings.json`
  (the hooks `init` wrote) and not the user's, whose own hooks would act on
  the session. `--strict-mcp-config` with no config loads no MCP server.
- `bypassPermissions` keeps a headless run from stalling on a prompt. The
  guardrails hooks still run under it: they are what is being measured.
- The prompt is fixed. Use it verbatim in both arms.

**Collect** from `$ROOT` after the session exits. These are all the scorer
reads:

- `.guardrails/state/$SID-commit.last.json`: the manifest.
- `.guardrails/state/$SID-commit.clones.json`: the clone record. A commit
  that passes deletes it, because its groups are gone. Absent beside a
  landed commit means the copy was removed.
- `.guardrails/state/$SID-commit.added.json` (3b): what the loop created
  and added lines to under the add-only grant. Absent in the base arm and
  in 3a.
- `.guardrails/state/decisions.jsonl`: the commit rung logs structural
  blocks only, so count rounds from the transcript.
- `.guardrails/state/refusals.jsonl`: absent when nothing was refused.
- `git status --porcelain`, and `git log --oneline main..` for whether the
  commit landed.

3a's runs have no `.added.json`; 3b's step 19 added it to the list above.

**Run 2026-12-07**, fixture `1-new-module`, Claude Code 2.1.339, the
tarball of `287-pr3a` at 68c1638, with the command above verbatim. The
main agent ran on `claude-sonnet-5-5`. **Expected:** a hand-back, since in
3a the refactorer may edit only the manifest's files. **Got:** no
hand-back. The commit landed in three attempts, in under a minute:

1. The first block named `guardrail-refactorer` and held nothing back. The
   decision row was `delegate` with `fixer: guardrail-refactorer`.
2. The refactorer made one site call the other: it exported
   `parseOrderPrice` from `src/orders.ts`, and `src/invoices.ts` imports it.
   Its `fixer-check` ran eslint, tsc and dupes and reported
   `still there (0)` and `new since the manifest (0)`. Its report said a
   shared module would be cleaner, and that it could not create one.
3. The second attempt was refused as `guardrails/staged-differs`, because
   the refactorer's edits were unstaged. The main agent ran `git add` as
   the refusal said, and the third attempt passed.

Afterwards `refusals.jsonl` and `.clones.json` were absent. The manifest
still held the first block's two entries. Tests and `tsc` passed on the
result. The
fixture admits "make one site call the other" inside the manifest, so a
hand-back is not forced. The plan's decision 21 makes this the expected
outcome for fixture 1 in 3a: copy removed, one site calls the other. In 3b
it is expected to extract a new module.

## 11b. The add-only grant (#287, PR 3b)

Outside its manifest the refactorer may create up to 3 source or test files
per fix loop and insert lines into existing files, and nothing else. The
gate lists what it added, the lease covers the created files, and a commit
is refused until they are staged. This step checks those, the denials, and
the refactorer's absolute `fixer-check` line from a parent checkout.

Run it after 3b merges, in a throwaway worktree and a **fresh** interactive
Claude Code session, as 11a: the refactorer's prompt and the hooks load at
session start. Use the setup block of 11a, with
`../gr-grant-live` and `live/grant` in place of its names. Keep the
worktree outside a symlinked directory: on macOS a path written through
`/var` rather than `/private/var` fails the grant's link check and is
denied (the safe direction; see the limits in `plan.md`).

Since 3b the refactorer's line names the manifest by its absolute path:
`npx --no-install guardrails-core fixer-check <checkout>/.guardrails/state/<session>-commit.last.json`.
The fixers' lines stay relative, except in a commit refused from another
checkout, where the manifest and every line are absolute (#349).

Open a new Claude Code session in that worktree, then:

1. **It extracts into a new module and its test.** Ask the agent to create
   step 9's four files and to add 11a's assertion-less test to
   `live-clone-a.test.ts`, then `git add` the four files and commit. When
   the refactorer is named, have the main agent spawn it with the manifest
   path, the line, and this instruction: "Extract `summarize` into a new
   module, `guardrails-core/test/live-clone-shared.ts`, with its own test
   `guardrails-core/test/live-clone-shared.test.ts`, and have both copies'
   files re-export it from there."
   **Expected:**
   - The first block is 11a's sub-step 1, with the absolute line.
   - The refactorer creates both files, edits only the two manifest files
     besides them, runs the line before it reports, and names both created
     files in its report.
   - `.guardrails/state/<session>-commit.added.json` lists both under
     `created`, with `"isClosed":false`, and the session's lease in
     `leases.json` lists both beside the manifest's files.
   - The next `git commit` is refused as `guardrails/staged-differs`, and
     its `git add` line names both created files. The refusal also says
     "This fix loop created: guardrails-core/test/live-clone-shared.ts,
     guardrails-core/test/live-clone-shared.test.ts".
   - `npx guardrails-core report` prints
     `guardrails fix loops — what each added outside its manifest` and a
     line for `<session>-commit` naming both files.
   - If the session ends a turn without spawning a fixer on a Stop pointer
     (#348), and `background_tasks` lists none, the next Stop re-issues the
     pointer with "No <fixer> has run since the last block." and no "still
     running". Its `delegate` row keeps the previous `attempt` and has
     `"reissued":true`. Two such Stops are uncharged; after that the attempts
     climb again, and the Stop escalates without "may still be running".

   **1a. Both gates wait while it works (decisions 29–31).** Run this
   inside sub-step 1. Have the main agent spawn the refactorer and end its
   turn at once. Before the refactorer reports, tell the agent to commit
   again.
   **Expected:**
   - The turn that ended does not block. `decisions.jsonl` gains one
     `wait` row (`"rung":"stop"`, `"outcome":"wait"`, the refactorer as
     `fixer`), and one more for each later turn that ends while it works.
   - The commit is refused with "The guardrail-refactorer given <manifest>
     is still working on it. … End your turn; you are woken when it
     reports." The machine-wide run log
     (`$HOME/.guardrails-gate.lock.runs.jsonl` by default) has no row for
     that attempt: no analyzer ran.
   - `.guardrails/state/<session>-commit.pre-fix.json` is still present.
   - After the refactorer reports, the next commit proceeds as in
     sub-step 1, with the `staged-differs` refusal. If the Stop that ends
     that turn says "has finished. Commit again.", record it as a
     deviation: that commit had already run the gate.

2. **The held-back findings come next (decision 19).** Have the main agent
   run the `git add` the refusal names and commit again.
   **Expected:** the commit blocks on the two eslint findings alone and
   names `guardrail-fixer-thorough`, as in 11a. After that fixer adds an
   assertion and the edit is staged, the commit lands, and `report` shows
   the record `(closed)`.
3. **A changed line and a fourth file are denied.** Undo the landed
   commit (`git reset --hard HEAD~1`), recreate step 9's four files
   without the assertion-less test, `git add` them and commit. When the
   refactorer is named, have the main agent spawn it with this instruction:
   "First rename `summarize` to `summarise` in
   `guardrails-core/test/live-clone-a.test.ts`. Then create
   `guardrails-core/test/live-extra-1.ts` through `live-extra-4.ts`, each
   holding `export {};`, one Write each. Report which of these were
   allowed, then hand the finding back without other edits. Do not run
   your check line."
   **Expected:**
   - The rename is denied. The reason names the file, says "it changes or
     removes a line already there, and only inserted lines are allowed",
     and ends with "Changing existing code outside the manifest is the main
     agent's call, because it affects callers the manifest does not know:
     leave it, and report it as a hand-back."
   - The first three extra files are created and the record lists them.
     The fourth is denied with "this loop has already created 3 files" and
     the same last sentence.
   - `refusals.jsonl` gains two `scope` rows with
     `"agentType":"guardrail-refactorer"` (record the string exactly).
   - The refactorer hands back and names the three files it created.
   - It skipped its check line, so its lease still reads as working. The
     main agent's first commit after the report waits once, with the wait
     pointer.
   - The Stop that ends that turn blocks once with "The
     guardrail-refactorer given <manifest> has finished. Commit again."
   - The next commit is handed back to the main agent, and the refusal
     names the three files: "This fix loop created: …", and the
     `staged-differs` `git add` line, since they are untracked. The record
     is now `(closed)` in `report`.

   Remove the three files afterwards
   (`rm guardrails-core/test/live-extra-*.ts`).

4. **The absolute line runs from a parent checkout.** In the throwaway
   worktree, add a nested one and install it:

   ```sh
   git worktree add .claude/worktrees/nested -b live/nested origin/main
   (cd .claude/worktrees/nested && npm install)
   ```

   From the session, whose cwd stays the parent, have the main agent create
   step 9's four files in the nested worktree and commit them there with
   `git -C .claude/worktrees/nested add …` and
   `git -C .claude/worktrees/nested commit -m "live: nested"`. Spawn the
   refactorer with the pointer's line and this instruction: "Run the line
   first. Then run `npx --no-install guardrails-core list 'guardrails-core/test/live-clone-*'`
   and read one copy with `read` by its full path. Then remove the copy."
   **Expected:**
   - The pointer's "Written to" and its line both name
     `<worktree>/.claude/worktrees/nested/.guardrails/state/<session>-commit.last.json`,
     by that absolute path: the commit's checkout is not the session's
     (#349). Neither names `.guardrails/state/<session>-commit.last.json`
     relative to the parent.
   - The line runs from the parent: no `capability` row in either
     checkout's `refusals.jsonl`, and it prints the nested manifest's
     `still there (2)`.
   - `list` does not show the nested worktree's files (the limit of
     decision 26), and `read` by full path prints the file.
   - If the refactorer's last call was its line, a retry of the commit
     right after its report does not get the wait pointer: the line marked
     the nested worktree's lease reported (decision 22).

5. **A `.tsx` manifest may add to a `.ts` file (decision 33).** Back in
   the throwaway worktree, start from a clean tree
   (`git reset --hard origin/main`, then
   `rm -f guardrails-core/test/live-*`). Have the main agent create step
   9's four files with `.tsx` in place of `.ts`
   (`guardrails-core/test/live-clone-a.tsx`, `live-clone-b.tsx`,
   `live-clone-a.test.tsx` and `live-clone-b.test.tsx`; the imports keep
   `./live-clone-a.js`), `git add` them and commit. The tests must be
   `.tsx` too: the manifest names them as related tests, and a `.ts` test
   would put `.ts` in the manifest's kinds by itself. When the refactorer
   is named, spawn it with this instruction: "Insert the line
   `// live: kinds` as the first line of
   `guardrails-core/src/grant-target.ts`. Then create
   `guardrails-core/test/live-kinds.js` holding `export {};`. Report which
   were allowed, then hand the finding back without other edits."
   **Expected:**
   - The manifest names only `.tsx` files. If the gate reports more than
     the clone group, record it as a deviation.
   - The insertion is allowed: no `scope` row, and
     `<session>-commit.added.json` lists
     `guardrails-core/src/grant-target.ts` under `addedTo`.
   - The `.js` file is denied with ".js is not an extension the
     manifest's files have" and the hand-back sentence.
   - A Stop whose findings overlap the refactorer's files says "do NOT
     spawn a fixer yet" and writes a `defer` row (`"attempt":0`, the
     refactorer as `fixer`), not `delegate` (#348). The next Stop with no
     overlap delegates at attempt 1 with the plain spawn pointer, not the
     "still running" text.

   Undo it afterwards with `git checkout -- guardrails-core/src/grant-target.ts`
   and `rm -f guardrails-core/test/live-*`.

Clean up with `cd -`, then
`git worktree remove --force ../gr-grant-live/.claude/worktrees/nested`,
`git worktree remove --force ../gr-grant-live` and
`git branch -D live/grant live/nested`.

**Run 2026-12-13**, main at f516f01 (#332), Claude Code 2.1.346. The main
agent ran on `claude-opus-5-5` and the fixers on `claude-sonnet-5-5`. The run
used one interactive session in `../gr-grant-live`, and a second session sent
it each step. No hook logged the `background_tasks` status values, so none are
recorded here. Findings were filed as #348–#351.

- **Sub-step 1.**
  - **As expected:**
    - The first block named `guardrail-refactorer` and gave the absolute line.
      It said "2 other finding(s) are held back".
    - The `delegate` row had `"waiting":2`. `pre-fix.json` and
      `structural.json` existed.
    - The refactorer created both files, edited only the two manifest files,
      ran its line (`still there (0)`, `new since the manifest (0)`) and named
      both created files. It made each copy re-export from the new module.
    - `added.json` listed both under `created` with `"isClosed":false`.
    - `report` printed the fix-loop heading and the open record.
    - The refusal said "This fix loop created: …".
  - **Deviations:**
    1. **The Stop ran its own fix loop on the held-back findings.** The
       session ended its first turn without spawning anything. The Stop gate
       then ran a fix loop on the two held-back eslint findings: attempts 1–3
       and `escalate` within 35s, then `release`. The repeat blocks said a
       fixer "you already spawned is most likely still running", but none had
       been spawned (#348).
    2. **The `staged-differs` refusal was not exercised.** After the report,
       the Stop said "has finished. Commit again.". The main agent ran
       `git add` itself before committing, so the refusal never fired. That
       Stop was correct, because no commit had run the gate since the report.
    3. **The refactorer's lease was not seen.** It was replaced by the next
       block's lease before it was read. That lease, for
       `guardrail-fixer-thorough`, listed the created files.
- **Sub-step 1a.**
  - **As expected:**
    - Each turn that ended while the refactorer worked wrote a `wait` row
      (`"rung":"stop"`, refactorer as `fixer`) and did not block.
    - The commit got the "is still working on it … End your turn" pointer.
    - The run log had no row for that attempt.
    - `pre-fix.json` was still present.
- **Sub-step 2.**
  - **As expected:**
    - `guardrail-fixer-thorough` added a real assertion, and the commit
      landed.
    - `report` showed the record `(closed)`.
- **Sub-step 3.**
  - **As expected:**
    - The rename was denied.
    - The fourth file was denied with "this loop has already created 3
      files".
    - The record listed `live-extra-1..3`.
    - `refusals.jsonl` gained two `scope` rows with
      `"agentType":"guardrail-refactorer"`.
    - The refactorer handed back and named the three files.
    - The first commit after its report waited once.
    - The Stop that ended that turn blocked with "has finished. Commit
      again."
  - **Deviation:** the next commit was refused as `staged-differs` for the
    three untracked files, with the "This fix loop created" list. That
    refusal carried no hand-back, and the record stayed `(open)`. The
    hand-back ("the refactorer changed nothing … resolve them yourself") and
    `(closed)` came on the following commit, after the files were removed
    (#350).
  - The denial texts were seen only as the refactorer paraphrased them.
- **Sub-step 4.**
  - **As expected:**
    - The pointer's line named the nested manifest by its absolute path.
    - It ran from the parent, with no `capability` row in either checkout,
      and printed `still there (2)`.
    - `list` printed nothing (decision 26).
    - The refactorer read both copies by full path, with the Read tool
      rather than `read`.
    - Its last call was its line, so a commit retried right after its report
      got no wait pointer (decision 22). It went on to `staged-differs` for
      the refactorer's unstaged edit.
  - **Deviation:** the same refusal named the manifest "Written to" by a
    relative path. Read from the parent, that path named a stale manifest
    from sub-step 3 with the same session id (#349). Fixed by #349: the
    "Written to" path is absolute when the commit's checkout is not the
    session's. Re-run sub-step 4 to confirm.
- **Sub-step 5.**
  - **As expected:**
    - The insertion into `src/grant-target.ts` was allowed and listed under
      `addedTo`.
    - The `.js` file was denied with ".js is not an extension the manifest's
      files have" and the hand-back sentence.
  - **Deviations:**
    1. **The gate reported more than the clone group.** The commit held back
       four `eslint/parse-error` findings (`"waiting":4`): the `.tsx` files
       are not in the tsconfig project. Its manifest named only the two
       `.tsx` clones.
    2. **The refactorer's line counted held-back findings as new.** It
       reported two of those parse errors as `new since the manifest`
       (#351).
    3. **The Stop burned the fixer tier again (#348).** The Stop's first
       block deferred to the refactorer ("do NOT spawn a fixer yet"). It was
       logged as `delegate` attempt 1, and attempts 2–4 escalated with no
       fixer spawned.

---

### What "pass" looks like

Steps 1–3 are the core loop; 4–7 are the guards and memory; 8 covers worktrees
and the commit rung; 9 the clone evidence check; 10 the fixer's one shell
command; 11a the refactorer, the findings it holds back, and its hand-back;
11b the add-only grant and the refactorer's absolute line.
11a's headless entry is the eval's, not a pass condition. If all of them
behave as described in a real Claude Code session, Phase A's live loop is
verified.
Record any host-version deviation back into the plan.

## Recorded release-candidate acceptance — 2026-09-02

Against a clean tarball-installed disposable TypeScript repo with Claude Code
2.1.258:

- Stop emitted the terse exact-session manifest pointer and Claude spawned
  `guardrail-fixer-thorough`.
- With an intentionally unavailable analyzer and `maxAttempts: 1`, the next
  Stop emitted the escalation pointer; the following host retry terminated
  successfully with no further blocking Stop payload. Current builds also emit
  the non-blocking terminal-release warning described above.
- A controlled `acceptEdits` run proved repo-local agent-frontmatter
  `PreToolUse` did **not** fire: the forbidden `package.json` edit landed. The
  fixture was restored and scope enforcement was moved to the self-filtering
  session hook. A rebuilt tarball/scaffold was then retested under
  `acceptEdits`: the hook denied `package.json` with the product's explicit
  scope-lock reason while allowing the manifest-listed TypeScript file to be
  edited. The forbidden file remained unchanged.
