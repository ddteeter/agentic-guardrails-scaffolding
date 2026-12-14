# Plan: #334: the Stop gate also checks the linked worktrees the main thread edited

Base: origin/main @ f516f01, worktree `gr-334`, branch
`fix/334-stop-edited-worktrees`. One PR. It blocks the next release (developer,
2026-12-11).

## What this PR delivers

A Claude Code root session's Stop gate checks the session root and every
linked worktree the main thread edited this session with Edit or Write. A root
session that only `cd`'d into a lane worktree still leaves that lane alone,
which is the protection #175 added. The test block
`session-scoped rungs anchor on the session root (CLAUDE_PROJECT_DIR)` in
`test/cli-core.test.ts` stays unchanged and green.

## Decisions

Decisions marked (dev) are the developer's. The rest are the planner's, and the
developer can veto them.

1. **The gate follows an edit record, not the cwd** (dev). The Stop gate checks
   the session root plus each worktree the main thread itself edited. Bash-only
   edits are not seen, which is a documented gap. These cases are unchanged:
   a subagent (`agent_id` present), a root session at the project root, and
   Codex and Copilot, which keep the payload cwd.
2. **The PostToolUse `autofix` hook records edits; PreToolUse `scope-check` does
   not.**
   - PostToolUse fires only after an edit has landed. PreToolUse also fires for
     edits that were refused, and for Read, Grep, Glob and Bash.
   - `scopeCheckCommand` is already at the complexity limit.
   - `autofix` is wired on Edit|Write in `.claude/settings.json` and in
     `templates/claude/settings.hooks.json`, so consumers get the recording
     without a template change.
   - A call that carries `agentId` records nothing, so fixers and lanes never
     add to the record.
   - Recording also needs a `CLAUDE_PROJECT_DIR` that resolves to a git root.
     Codex and Copilot set none.
3. **The record:** `<sessionRoot>/.guardrails/state/<sessionId>.worktrees.json`.
   - It holds a sorted array of absolute worktree roots.
   - It is written only when it changes.
   - Its suffix joins `NOT_A_SESSION`, so `sweepStale` removes a stale record
     without reporting it as a session.
4. **What counts as a worktree.** The candidate is `findGitRoot(<edited file>)`.
   It counts when all of these hold:
   - it is not the session root (compared as real paths);
   - its `.git` is a file whose `gitdir:` exists;
   - that gitdir's `commondir` resolves to the session root's shared git
     directory.

   Where the worktree sits does not matter: nested `.claude/worktrees/*` and
   sibling `../gr-x` both count. The check reads the filesystem only and spawns
   no git.

   These are not counted: submodules, worktrees of other repositories, and the
   main checkout when the session itself runs in a `--worktree` session. The
   last one is a documented gap.

5. **A Stop over several checkouts blocks on one at a time.**
   - `runStopGate` runs once per checkout: the session root first, then the
     recorded worktrees, sorted.
   - The loop stops at the first checkout that blocks or returns `wait`.
   - Each checkout writes its own decisions row, run-log row, session file,
     leases and snapshot.
   - `stopHookActive` is shared across checkouts. Escalation is tracked per
     checkout.
   - Known inaccuracy, documented: on a retry Stop, a worktree's first block
     does not bump recurrence.
6. **A worktree's manifest is named by its absolute path.** A new option,
   `StopGateOptions.isPointerAbsolute` (optional, `false` by default), makes the
   pointer and its `fixer-check` line absolute. `fixer-check` already delegates
   an absolute manifest to the checkout it names. `missingFixerNote` reads agent
   definitions from the session root.
7. **Each worktree runs in-process, with its own config and bins.** If an edited
   worktree has a `guardrails.config.json` but no install, the Stop blocks once
   with an `npm ci` remedy. A worktree with neither is skipped.
8. **Deadline.** The session root's `hookDeadlineSeconds` bounds the whole Stop.
   A worktree's own value is ignored.
9. **Cleanup.**
   - At Stop, `liveEditedWorktrees` drops entries that are no longer linked
     worktrees of this repository.
   - At `session-end`, `deleteSession` runs in each live recorded worktree, then
     in the root. The root's run also removes the record.
10. **Scope-check and leases.**
    - A fixer reading or editing in the worktree is already in scope: see
      `targetRoots` and `collectSessionScope`.
    - The absolute `fixer-check` line, run from the session root, is already
      allowed for a nested worktree. For a sibling worktree it is denied today.
      The fix: `namedWorktrees` also nominates the session's recorded
      worktrees. A nominated worktree must still hold the matching open loop,
      so the record nominates candidates and grants nothing.
    - Leases land in the worktree's `leases.json`. That is where its commit gate
      looks for them.
    - The fixer prompts gain a paragraph: an absolute manifest names its
      checkout.
11. **Consequence (documented):** a coordinator whose main thread edits a lane
    itself gets that lane gated at its Stop.

## Steps

Every step is TDD: the failing test first, then the code. Each step is done when
its tests pass and `npx --no-install guardrails-core verify` is green on the
touched files.

0. **Setup.** Run `npm ci`. Done when `npm run build` passes and the anchor
   block is green.
1. **The record store** (`src/state-store.ts`).
   - Adds `EDITED_WORKTREES_SUFFIX`, `loadEditedWorktrees` and
     `saveEditedWorktrees`. Saving an empty list removes the file.
   - `deleteSession` also removes the record, and the suffix joins
     `NOT_A_SESSION`.
   - Tests: a save then load returns the same list; a corrupt record reads as
     `[]`; saving `[]` removes the file; `deleteSession` removes the record;
     `sweepStale` removes the record without listing it as a session.
2. **Recognising and recording worktrees** (new `src/session-worktrees.ts`).
   - Exports `recordEditedWorktrees` and `liveEditedWorktrees`. Private helpers:
     `linkedGitDirectory`, `sharedGitDirectory`, `isOtherWorktree`.
   - Tests:
     - records a nested worktree and a sibling worktree, each once;
     - records nothing for an edit in the session root;
     - ignores another repository's worktree, a submodule, and a `.git` file
       with no `gitdir` line;
     - records a sibling of a session root that is itself a linked worktree,
       and never records the root itself;
     - `liveEditedWorktrees` drops a removed worktree and rewrites the record.
3. **Split `sessionCwd`.** Extract `claudeSessionRoot`. This is a refactor under
   green tests, guarded by the anchor block and the deadline block.
4. **`autofix` records the main thread's edits.** `recordSessionEdits` is called
   before `runAutofix`. Tests:
   - it records a worktree that a root session edited;
   - it records nothing for a subagent's edit;
   - it records nothing when `CLAUDE_PROJECT_DIR` is unset;
   - a Read alone leaves no record.

   **4b.** Recording also runs under an untrusted (ancestor) install, and no
   eslint is spawned then.

5. **`runStopGate` can name its manifest absolutely** (`src/gate.ts`). Tests:
   - with `isPointerAbsolute`, the message names the absolute manifest path and
     an absolute `fixer-check` line;
   - without the option, the output is unchanged (a pin).
6. **The Stop gate covers every recorded checkout, one block at a time.** Adds
   `stopCheckouts`, `gateCheckout` and `isStopDecided`. Tests:
   - it gates an edited nested worktree, and an edited sibling worktree;
   - it hands over the worktree's manifest by its absolute path;
   - when the root and a worktree both fail, it blocks on the root first, and
     the worktree gets no decision yet;
   - a worktree the shell only wandered into is still left alone;
   - a subagent's Stop still covers one checkout;
   - the record is ignored on Codex;
   - a removed worktree is dropped from the record.
7. **An edited worktree with no install.** Tests:
   - it blocks once, and the message carries the `npm ci` remedy;
   - it releases on retry;
   - a worktree with no config is skipped.
8. **Deadline pin.** A worktree's `hookDeadlineSeconds` does not extend the
   Stop's deadline. Update the docstring to match.
9. **Scope-check allows the absolute line for a recorded sibling.** Tests:
   - it is allowed when the sibling is recorded;
   - it is still denied, with a `capability` row, when the sibling is not
     recorded.
10. **`session-end` cleans up.** Tests:
    - the session file in each edited worktree is removed;
    - the record is removed.
11. **Fixer prompts.** Add an absolute-manifest paragraph to
    `guardrails-plugin/agents/guardrail-fixer.md` and `-thorough.md`, under
    `<!-- hosts: claude -->`, with a test in `plugin-agents.test.ts`. Then
    rebuild and commit the regenerated `.github/agents/` and templates.
12. **Docs.**
    - `sessionCwd` and the new docstrings;
    - `docs/adoption.md`: a Claude bullet on what the Stop gate checks, and its
      gaps;
    - `docs/live-loop-verification.md` §8: three new live bullets (an edited
      worktree is gated, the fixer finishes it, a Bash-only edit is a known
      gap);
    - `guardrails-core/upgrades/unreleased.md`;
    - a one-line `plan.md` note beside #175.
13. **Live check** (developer, in a fresh session). Run the new §8 bullets and
    record the result in #334.

**Done (PR):** `npm run test:coverage` and `npm run check:graph` are green; the
mutation gate passes with no new sanction; the anchor block is unchanged; the
live §8 probe blocks.
