# Plan: #349 — a nested-worktree commit refusal names its manifest by absolute path

Base: origin/main @ 62333ee. Design: #349 (developer, 2026-12-13: fix before
the next release). One PR.

## Decisions

1. **The path is absolute only when the target checkout differs from the
   session's.**
   - Making it absolute always would rewrite about 80 assertions that pin
     `.guardrails/state/sid-commit.last.json`. It would also change the stderr
     of the git hook, and lengthen every pointer in the common case, where the
     relative path is already right.
   - #334 uses the same condition at Stop (`isPointerAbsolute`), so both rungs
     share one rule.
2. **How "differs" is decided.** `gatePreToolUseCommand` computes
   `isPointerAbsolute = marked || !sameCheckout(root(sessionCwd(...)), repoRoot)`.
   It does this in a helper `isTargetElsewhere`, to stay under the complexity
   limit.
   - `marked` means `GUARDRAILS_PRETOOLUSE_TARGET` is set. A delegated run's
     payload `cwd` has been rewritten, so the marker is the only trace that the
     commit came from elsewhere.
   - The two roots are compared by realpath, because macOS shows the same
     folder as both `/var` and `/private/var`.
   - `sessionCwd` is used here only to choose the pointer's form. It never
     chooses which repo is gated.
3. **One shared helper.** `printedManifestPath(repoRoot, id, { isAbsolute })`
   goes in `state-store.ts`. #334's `stopManifestPath` becomes a call to it, in
   whichever PR lands second.
4. **The line-level fixer's check line follows the manifest path.**
   `delegatedBlock` already sets `checkPath = manifestPath` for non-refactorers.
   - This deviates from the issue's "the fixers' own lines can stay relative".
     A relative line run from the parent checkout checks the parent's stale
     manifest, which is this same bug.
   - `scope.ts` already allows `absoluteCheckLines`.
5. **The lease stores the printed path, as it does today.**
6. **The git-hook surface (`gateCommitCommand`) is unchanged.** Git runs the
   hook at the target's root, and the hook knows no session.

## Steps

Each step is TDD: a failing test first, then the code. A step is done when its
tests pass and verify is green.

1. **The helper.** Test in `test/state-store.test.ts`: the relative form when
   `isAbsolute` is false, and `path.join(stateDirectory(root), …)` when it is
   true.
2. **`CommitGateOptions.isPointerAbsolute`.** Tests with
   `runCommitGate({…, isPointerAbsolute: true})`:
   - a line-level block: both `manifestPath` and `checkPath` are absolute;
   - a refactorer block: `manifestPath` is absolute;
   - a direct block (clone-reshaped, or a structural hand-back): absolute;
   - the lease's path equals the printed one.

   Existing tests that pass no flag keep pinning the relative path.

3. **The PreToolUse rung sets the flag.** Tests in `cli-core.test.ts`, in the
   nested-worktree describe near `:12665`:
   - (a) The delegated shape, with the marker set: `Written to <nested
absolute>`, and the passed line is absolute.
   - (b) In-process, with `CLAUDE_PROJECT_DIR` set to the root and the payload
     `cwd` nested: the path is absolute.
   - (c) The same-checkout assertions (`:5743`, `:7895`) are unchanged.
   - (d) With a stale parent manifest under the same session id, the reason
     never names the parent's relative path.
   - (e) The absolute line passes `SCOPE_CHECK` and `COMMIT_HOOK` from the
     parent.
4. **Fixer prompts.** In `guardrails-plugin/agents/` only: a manifest path that
   starts with `/` names the checkout that manifest is in. Its files are
   relative to that checkout, so the fixer reads and edits them by full path.
   The paragraph is host-agnostic. If #334 has landed, merge it with #334's
   Claude-only paragraph.
   - Run `npm run build`, then commit `.github/agents/` and
     `guardrails-core/templates/*/agents/`.
   - Test: `plugin-agents.test.ts`. Done: the drift diff is clean.
5. **Docs.**
   - `upgrades/unreleased.md`: amend the "fixers keep the relative line" bullet.
   - `docs/live-loop-verification.md`, step 11b sub-step 4: update "Expected",
     and mark the deviation fixed by #349.
6. **Live check** (developer, or #361's harness): re-run 11b sub-step 4. Both
   "Written to" and the check line name the nested manifest absolutely.

## Risks

- **A session that commits the same nested target from both checkouts.** The
  printed form flips between the two, so `waitPointer` shows the "another
  manifest" wording for its own lease. If that happens, compare
  `waitFor.owner` instead of the path.
- **An absolute path containing a space or `:`** gets no check line. This is
  existing behaviour (`SAFE_ABSOLUTE_PATH`).

## Deviations

- **Decision 2, a session cwd in no checkout.** `isTargetElsewhere` takes the
  session's root as `findGitRoot(sessionCwd(…) ?? cwd) ?? <that cwd>`, and
  resolves a real path only for a directory that exists. A test fixture's
  root has no `.git`, so treating "no root" as elsewhere would have flipped
  every pinned relative path; a cwd that no longer exists compares unequal
  and prints the absolute path.
- **Step 4, merged with #334 on rebase.** The opening sentence ("A manifest
  path that starts at `/` names the checkout the manifest is in") is now on
  every host. #334's Claude-only paragraph keeps only what is Claude's: that
  the Stop gate names a manifest this way. Its "keeps it out of Codex and
  Copilot" tests now pin that Stop sentence. The `read`/`search`/`list`
  note moved to the shell hosts (Claude and Codex). #334's
  `stopManifestPath` now calls `printedManifestPath`. The build also
  regenerates the committed `.codex/agents/`, which went in with step 4.
