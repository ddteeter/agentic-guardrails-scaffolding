# Plan: #353: a string edit input is read as a patch, and a confined fixer's edit with no path is denied

Base: origin/main, worktree `gr-353`, branch `fix/353-string-patch-input`.
One PR. It blocks the next release (developer, 2026-12-13).

## Evidence

From docs/copilot-live-loop-verification.md §6 (VS Code row) and the comments
on #353:

- **VS Code sends a fixer's file create or edit as an `apply_patch` patch in a
  string.** In the Copilot format this is `toolName: "apply_patch"` with a
  string `toolArgs`. In the Claude format it is `tool_name: "Edit"` with a
  string `tool_input`.
- **`parseHookInput` ignores the string.** `selectArguments` keeps only an
  object input, so the input gets no `filePath`, `command`, `filePaths` or
  `edits`.
- **`scope-check` then allows the edit.** It treats an empty target list as
  "no path violates the scope", so a confined fixer's edit is never checked.

## Decisions

1. **Read a string input as patch text.** When `tool_input` or `toolArgs` is
   a string that begins with `*** Begin Patch`, `parseHookInput` treats it as
   the `apply_patch` command, whatever the tool's name. That fills `command`,
   `filePaths` (from `parseApplyPatchFilePaths`) and `edits` (from
   `parseApplyPatchEdits`). Any other string is left unparsed.
2. **Deny an edit whose path cannot be read.** Only while the caller is a
   confined fixer, `scope-check` denies an edit-class call (`Edit`, `Write`,
   `MultiEdit`, `apply_patch`, `edit`, `create`, `str_replace_editor`) that
   yields no target path. The reason says the hook could not tell which file
   the edit writes, and asks for the patch or file to be named plainly. This
   is fail-closed, and it never touches a call that is not confined.
3. **Other hooks get the parsed patch too.** `autofix` and the diff-auditor's
   edit reading already use `filePaths` and `edits`, so they work once decision
   1 lands. Add a test for each.

## Steps

Each step is TDD and one commit.

1. **`hook-io.test.ts`: a string patch is parsed.**
   - A Claude-shaped payload (`tool_name: "Edit"`, string `tool_input`
     holding an `*** Add File:` patch) gives `filePaths` naming that file, and
     `edits` that are not empty.
   - A Copilot-shaped payload (`toolName: "apply_patch"`, string `toolArgs`
     holding an `*** Update File:` patch) gives the same.
   - A string that is not a patch gives neither field.
   - Then implement decision 1 in `selectArguments` or `parseHookInput`,
     keeping cognitive complexity at 15 or below.
2. **`cli-core.test.ts` (scope-check): the string patch is checked against
   the manifest.**
   - Under an open loop, a confined fixer's string-patch edit to a file
     outside the manifest is denied with the scope reason.
   - The same edit to a manifest file is allowed.
3. **`cli-core.test.ts`: a confined fixer's edit with no readable path is
   denied.**
   - An Edit whose `tool_input` is a non-patch string, under an open loop, is
     denied with the new reason.
   - The same payload from the main thread is allowed.
   - Then implement decision 2.
4. **Autofix and auditor pins** (decision 3).
   - `autofix` receives the patch's file.
   - The auditor sees the patch's added lines.
5. **Docs.**
   - `upgrades/unreleased.md`: string patch inputs are parsed, and a confined
     fixer's edit with no path is denied.
   - In docs/copilot-live-loop-verification.md §6, point the VS Code row's
     string-input note at the fix.

**Done:** `npm run test:coverage` and `npm run check:graph` pass, and
`guardrails verify` is green. A fresh-session VS Code check is left to the
developer: delegate a fixer under an open loop and confirm its patch edit to a
file outside the manifest is denied.

## Deviations (recorded during implementation)

- **`HookInput.isPatch`, and the add-only grant reads it.** Decision 1 reads
  the patch "whatever the tool's name", but the add-only grant judged patch
  semantics (removed lines, deletes, moves) only off `toolName ===
'apply_patch'`. A VS Code `Edit` carrying a patch would have had its hunks
  judged as string replacements. `parseHookInput` now sets `isPatch` for an
  `apply_patch` call and for a string patch, and the grant reads that. One
  extra commit after step 1, with its own tests.
- **The superseded early-return pin.** `cli-core.test.ts` had a test that a
  fixer `edit` with no path is allowed ("returns early when no filePath is
  supplied"). Decision 2 reverses exactly that, so the test now asserts the
  denial.
- **Step 5's VS Code note is not edited here.** The VS Code row and its
  string-input note live in open PR #354, not on main, so editing them here
  would conflict. Whichever of the two merges second points the note
  ("fails open (#353)") at this fix.
