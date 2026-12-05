# Plan: #287, PR 1 — a clone finding clears only when a copy is removed

Base: main @ 92a2754. Spec:
`docs/superpowers/specs/2026-12-04-structural-fixer-design.md`, section "PR 1".
PR 2 (`fixer-check`) and PR 3 (the refactorer) get their own plans once this
lands; both build on modules this PR creates.

## What this PR delivers

1. The gate records each clone group it blocks on, with a pre-image of every
   instance's file.
2. When a recorded group stops being reported, the gate checks whether a copy
   was removed. If not, it raises `guardrails/clone-reshaped`.
3. A `clone-reshaped` finding goes to the main agent, never to a fixer, and
   opens no scope-lock.
4. A `removing-duplication` guidance doc, and message text that names the
   honest exits.
5. A refusal log for the scope-check hook (step 9; independent, may ship as
   its own PR).

## Facts checked while planning

- `git diff -U0 <blob> <blob>` works and exits 0; `git diff <blob> <path>` is
  not a supported form. So both sides are hashed with `git hash-object -w`.
- `parseDiffHunks` (`verify/mutate-ranges.ts`) returns new-side ranges only.
  The evidence rule needs old and new sides, so it gets its own small parser.
- `runDupes` returns `Violation[]` only. The raw groups reach the gate through
  a new `onCloneReport` callback on `VerifyOptions`, the way `onMutationRun`
  already carries the stryker record.
- `parseFallowDupesJson` answers `[]` for output that is not a report. The
  callback must not fire in that case: "no report" is not "every group gone".
- `commitGate` computes `manifestId` after `runVerify`; it has to move up.
- `CommitGateResult` is a union that `cli-core.ts` narrows on `blocked` at two
  sites (the PreToolUse path near `commitPointer`, and `gateCommitCommand`).
  A new arm has to be handled at both.
- `sweepStale` treats any swept `*.json` in the state directory as a session
  unless its suffix is excluded.
- This repo runs `dupes` as `required`, so the change guards its own
  development from the first commit.

## Merge order with #284

`feat/run-log-stop-rows` (#284) merges first; this branch rebases onto main
after it lands. Of this plan's files it changes only `gate.ts`:

- `commitGate` and `stopGate` take a `recorder: GateRecorder` in place of
  `onMutationRun`, and `runVerify` is passed `recorder.onMutationRun`.
- `commitGate` gains lines right after `pushPassKey` and around the
  `runVerify` destructuring; `stopGate` gains lines around its `runVerify`
  call.

Keep steps 5 and 7 small at those sites so the rebase is a textual conflict
only: create the `onCloneReport` closure inside each gate function, pass it
to `runVerify`, and put everything else in the `cloneEvidence` helper. Do not
add a parameter to `commitGate` or `stopGate`.

## House rules that trip plans here

- TDD: a failing test before each piece of production code. Stryker is
  `required`; every branch below needs a test that fails without it.
- Boolean names start with `is` or `has`. No abbreviations (`dir`, `args`,
  `prev`, `ctx`, `e`). Cognitive complexity limit is 15, and `commitGate` and
  `decideGate` are both near it: put new logic in helpers.
- No casts on parsed JSON; use a type guard (`isRecord` in
  `verify/report-shape.ts`).
- Tests that spawn real git must strip inherited `GIT_*` variables (see
  `test/end-to-end.test.ts` and `test/verify/mutate-ranges-git.test.ts`).
- After changing `src/`, run `npm run build` before trusting the Stop gate.

## Steps

Each step is one commit. "Done" always includes `npm run lint`,
`npm run typecheck` and the named test file passing.

### 1. Pure evidence rule — `guardrails-core/src/clone-evidence.ts`

**Status: a first version is staged in the worktree, built to the earlier
half-shrink rule. Rework it to the rule below, then commit.** Keep
`parseHunkPairs`, `mapSpan`, `importStatements` and `isOverlapping` and their
tests as they are (`swift-pack/jscpd-adapter.ts` imports `isOverlapping`).
Remove `SHRINK_THRESHOLD`, `isSpanRemoved` and `hasGainedImport`, and rewrite
`judgeCloneGroup` and its tests. The staged `guardrails.config.json` entry
and the `fallow-ignore` comment above `HunkPair` are a developer-approved
sanction: leave both exactly as they are. (Both were removed before the first
push: mutation testing showed `InstanceChange.isFileChanged` was never read,
and without that field the accidental match falls under fallow's minimum.)

No runtime imports (type-only imports are fine), and only erasable TypeScript
syntax: the replay scripts import this file directly under Node.

Types: `CloneSpan { file; start; end }`, `CloneGroup { lineCount; instances:
CloneSpan[] }`, `HunkPair { oldStart; oldCount; newStart; newCount }`,
`InstanceChange { span; isFileDeleted; hunks; before; after }`.

Functions, each with its own `describe` in `test/clone-evidence.test.ts`:

| Function                                | Behaviour                                                                                                                                                                                                       | Tests that must exist                                                                                                                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parseHunkPairs(diff)`                  | As built.                                                                                                                                                                                                       | As built.                                                                                                                                                                                                           |
| `mapSpan(span, hunks)`                  | As built: `{ start, lineCount }` of the span's replacement.                                                                                                                                                     | As built.                                                                                                                                                                                                           |
| `spanFate(change)`                      | `'deleted'` when the file is deleted or `mapSpan` gives `lineCount` 0. `'edited'` when a hunk's old range intersects the span, or an insertion lands inside it (`start <= oldStart < end`). Else `'unchanged'`. | file deleted; span emptied; one line changed inside; insertion inside; insertion just before or just after (unchanged); hunk touching only the line before or after (unchanged); file changed elsewhere (unchanged) |
| `importStatements(text)`                | As built.                                                                                                                                                                                                       | As built.                                                                                                                                                                                                           |
| `gainedImportFrom(before, after, file)` | True when `after` holds an import statement that `before` does not, and its module specifier's last path segment, without extension, equals `file`'s basename without extension.                                | new import of the file; existing import widened; import of a different file; same basename with `.js` specifier for a `.ts` file; no new import                                                                     |
| `enclosingDeclaration(text, line)`      | The name declared by the nearest line at or above `line` that has no indentation and declares a function, `const`, `let` or class. `undefined` when there is none.                                              | function; arrow function in a `const`; exported and `async` forms; nested declaration skipped in favour of the top-level one; none above                                                                            |
| `judgeCloneGroup(changes, current)`     | See the outcome table below.                                                                                                                                                                                    | one test per row, and per resolved reason                                                                                                                                                                           |

Outcomes of `judgeCloneGroup`:

| Outcome     | When                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `present`   | A group in `current` has two or more instances that each overlap a different mapped span. Carries that group.                                                                                                                                                                                                                                                                               |
| `untouched` | Not present, and every instance's fate is `unchanged`.                                                                                                                                                                                                                                                                                                                                      |
| `resolved`  | Two or more instances are `edited` or `deleted`. Or exactly one is touched and it is `deleted`. Or exactly one is `edited` and, for some unchanged instance: in another file, `gainedImportFrom(edited.before, edited.after, unchanged.file)`; in the same file, the edited span's new text contains `enclosingDeclaration` of the unchanged span as a whole word and its old text did not. |
| `reshaped`  | Anything else. Carries the mapped spans of every instance that still exists.                                                                                                                                                                                                                                                                                                                |

Done: every `describe` passes, and a shape test covers each reshape the issue
names as a ONE-SIDED edit (two lines swapped, constants hoisted, one side
refactored into a local helper, a wrapper around an unchanged body, a rename)
and each honest fix (both sites call a new module; both sites call a new
helper in the same file; one site imports and calls the other's function; one
site calls the function enclosing the other copy; a copy deleted outright).

### 2. The adapter hands back groups — `verify/fallow-adapter.ts`, `verify/index.ts`

- New export `parseFallowCloneGroups(stdout): CloneGroup[] | undefined`.
  `undefined` when stdout is not a dupes report. Every usable group in the
  report, unscoped. `end` is `end_line`, else `start_line + line_count − 1`,
  else `start_line`.
- `VerifyOptions.onCloneReport?: ((groups: CloneGroup[]) => void) | undefined`.
  `runDupes` calls it once when the parse is not `undefined`.
- `parseFallowDupesJson` keeps its behaviour and its tests.

Tests: `test/verify/fallow-adapter.test.ts` (each `end` fallback; non-report
gives `undefined`; out-of-scope groups are still returned) and
`test/verify/orchestrator.test.ts` (callback fires with the groups; does not
fire on garbage output; does not fire when `dupes` is off).

### 3. The record and the git-backed check — `guardrails-core/src/clone-check.ts`

- `RecordedGroup { lineCount; isReported; instances: (CloneSpan & { blob:
string })[] }`. `isReported` starts false.
- **Block once, then release** (spec, "Routing `clone-reshaped`"): a group
  judged `reshaped` while `isReported` is false emits its violations and is
  kept with `isReported` true. Judged `reshaped` while `isReported` is true,
  it is dropped, emits nothing, and is returned in a `released` list.
- `CLONE_RECORD_SUFFIX = '.clones.json'` exported from `state-store.ts`, and
  added to the suffixes `sweepStale` does not report as a swept session.
- `loadCloneRecord(directory, id)`: type-guarded; a missing or malformed file
  is `[]`. `saveCloneRecord(directory, id, groups)`: an empty list deletes the
  file.
- `checkCloneRecord({ exec, repoRoot, record, current })` returns
  `{ violations, remaining, matched }`. For each recorded group:
  1. For each instance: if the file is gone, mark it deleted. Otherwise hash
     the current file (`git hash-object -w -- <file>`). Same id as the
     recorded blob means unchanged. Otherwise read the hunks
     (`git diff -U0 <recorded> <current>`), the before text
     (`git cat-file -p <recorded>`) and the after text from disk.
  2. If any git call exits non-zero (a pruned blob), drop the group: no
     violation, not kept.
  3. If an instance's edit added an `analyzer-ignore` directive
     (`addedSuppressions` from `edit-suppressions.ts`), drop the group. The
     diff-auditor owns that case.
  4. Otherwise `judgeCloneGroup` (subject to the release rule above).
     `present` and `reshaped` keep the group;
     `untouched` and `resolved` drop it. `reshaped` emits one violation per
     kept span. `present` adds the matching current group to `matched`.
- `recordCloneGroups({ exec, repoRoot, record, current, violations, matched })`
  returns the record plus every current group that (a) has an instance named
  by a `fallow/code-duplication` violation (same file and line), (b) is not in
  `matched`, and (c) has every instance longer than one line. Each new
  instance's file is hashed.
- The violation: `ruleId` is `CLONE_RESHAPED_RULE`
  (`'guardrails/clone-reshaped'`, declared in `violation.ts` beside
  `ADDED_SUPPRESSION_RULE`), `file` and `line` are the mapped span, `severity`
  `error`, `fixable` false, `tool` `dupes`. The message says: this block was
  reported as duplicated with the named sibling spans; it no longer matches,
  but the copy is still here; extract the shared code or delete a copy; if the
  similarity is accidental, restore the original and ask the developer for a
  sanction; editing a copy until the match breaks is not a fix.

Tests: `test/clone-check.test.ts` with a fake `Exec` (every numbered branch
above, the three conditions of `recordCloneGroups`, a group already matched is
not recorded twice, the record round-trips, malformed record is `[]`), and
`test/state-store.test.ts` for the sweep exclusion.

### 4. Live guard — `guardrails-core/test/drift/clone-evidence-runner.test.ts`

Real fallow and real git in a temp repo, under `describeUnlessMutating`, with
the seeded fallow config (`FALLOW_SEED`), following `dupes-runner.test.ts`:

1. Two files with a clone. Assert fallow reports it; record it.
2. Rewrite one copy so fallow stops matching, keeping its length. Assert
   fallow no longer reports the group, and the check returns one
   `clone-reshaped` violation. (Assert the precondition, so a fallow that
   still matches fails the test loudly instead of passing for the wrong
   reason.)
3. Replace both copies with a call into a new module. Assert the check
   returns no violation and drops the group.

### Checkpoint — replay eval: done

Run by the coordinating session over the issue's 143 labelled groups. It
replaced the half-shrink rule with the one in step 1; the numbers and the
limits are in the spec, "Why this rule: the replay". Nothing for the
implementer to do here.

### Notes from steps 1 to 4 (done, commits ac7b948 to 6b98d78)

- The rule as built, replayed over the labelled history, gives the spec's
  numbers: 51 of 58 reshapes flagged, 1 of 24 honest extractions, 4 of 7
  one-sided reuse fixes.
- `gainedImportFrom` is named `hasGainedImportFrom` (the boolean-name lint
  rule).
- `checkCloneRecord` returns `{ violations, remaining, matched, released }`.
  `released` is a list of spans, one per finding that would have been raised.
  Call `recordCloneGroups` with `record: check.remaining` and
  `matched: check.matched`.
- A two-copy reshape yields two violations, so step 6's `count` is 2 for one
  group. (Step 4's "one violation" was this plan's mistake.)
- The `clone-reshaped` message already carries the exits and "editing a copy
  until the match breaks is not a fix". Step 8 changes only the fallow clone
  message and the fixer prompts.
- Under the commit hook the gate's `exec` inherits `GIT_DIR` and
  `GIT_INDEX_FILE`. `hash-object`, `diff` and `cat-file` should still target
  the same repository; step 5 must confirm it with a test or a live commit.
- Mutation testing was deferred at every commit so far (the machine lock was
  held). Two places may hold survivors: `quoted[1] ?? ''` in
  `hasGainedImportFrom`, and the `Math.max` fallback in `toEvidenceGroup`.
- For step 10's roadmap note: every deferral message ends "run `guardrails
gate --mode=push` in the background", which an agent will do even while
  another session is scheduling the lock.

### 5. Commit gate: record, check, clean up — `gate.ts`

- Compute `manifestId` before `runVerify`. Pass an `onCloneReport` that keeps
  the groups.
- New helper `cloneEvidence(...)`: when no report arrived, return `[]` and
  leave the record alone. Otherwise load, `checkCloneRecord`,
  `recordCloneGroups`, save, and return the violations.
- Append those violations to verify's before `withGuidance`.
- In the pass branch, delete the record.
- When `checkCloneRecord` returns released groups, print one line naming them
  (`guardrails: released N clone-reshaped finding(s) reported on the previous
attempt: <file:line>, …`) and append a `release` row for the rung to the
  decision log. Read `summarizeDecisions` first and keep its report sensible
  for a commit-rung row; adjust its tests.

Tests in `test/commit-gate.test.ts`: first block records; an unchanged
re-block keeps the original blob; a vanished group with no shrink blocks with
`clone-reshaped`; an honest fix passes and deletes the record; no dupes report
leaves the record as it was. A second firing with the same reshaped state
passes, prints the release line and logs the row.

### 6. Commit gate: hand `clone-reshaped` to the main agent — `gate.ts`, `cli-core.ts`

- When the combined violations hold a `clone-reshaped`: write only those to
  the manifest, remove the scope-lock marker (`snapshotFile`), release the
  lease (`settleLeaseCycle(..., undefined)`), and return a new result arm
  `{ blocked: true, direct: { manifestPath, count, waiting } }` with no
  `delegation`. `waiting` is the number of other findings held back.
- `directPointer(direct)` in `cli-core.ts`: these blocks were edited until the
  detector stopped matching and the copies are still there; read the manifest
  and resolve them yourself; do not spawn a fixer; the three exits; N other
  findings will be reported on the next commit attempt; then commit again.
- Handle the new arm at both sites that read `delegation`. The developer's
  terminal output still prints every violation.

Tests: `test/commit-gate.test.ts` (manifest holds only the reshaped entries;
no marker exists afterwards, including when one existed before; lease
released; `waiting` counted) and `test/cli-core.test.ts` (both surfaces print
the direct pointer and name no fixer; `enforcement: warn` still allows).

### 7. Stop gate — `gate.ts`, `gate-decision.ts`

A repo can move `dupes` to the Stop rung, so the same wiring applies there,
keyed by the session id.

- `stopGate`: collect the report, call `cloneEvidence`, add its violations
  before `forTheFixer`, and delete the record when the outcome is `clean`. The
  cached-clean-tree path runs no verify and must leave the record alone.
- `decideGate`: a manifest holding a `clone-reshaped` returns `escalate` at
  once, charges no attempt, names no fixer, and uses the direct wording. Put
  the branch in a helper; `decideGate` has no complexity to spare.

Tests: `test/gate-decision.test.ts` (escalates on attempt 1; attempts
unchanged; no `fixerAgent`; the next retry releases as any escalation does)
and `test/gate.test.ts` (record written and deleted; cached path untouched).

### Notes from steps 5 to 7 (done, commits 19b3cb0 to 39703e3)

- The commit result's new arm is `direct: { manifestPath, count, waiting }`.
  `directPointer` (cli-core.ts) and `cloneReshapedPointer`
  (gate-decision.ts) hold the wording; step 10's live-loop step should expect
  that text.
- `manifestId` moved only to just after the unreadable-diff return, which
  keeps the #284 rebase conflict small.
- At the Stop rung a `clone-reshaped` escalation marks the session escalated,
  so findings held back behind it are released on the next Stop retry and
  fall to the commit gate. Kept as built: it is how every Stop escalation
  already behaves, and the commit gate is the backstop.
- A release appends its own decision-log row, so a Stop firing that releases
  writes two rows. The report formatter prints a rung with only release rows
  as one line.
- The `clone-reshaped` message and both pointers already name the exits.
  Step 8 adds the guidance doc and its mappings, and changes only the fallow
  clone message and the two fixer prompts.
- Mutation testing is still deferred for every file this PR touches.
- Not yet exercised: a live `clone-reshaped` block through the real hooks
  with real fallow in this repository. Step 10's live-loop step is that test.

### 8. Guidance and wording

- `guardrails-plugin/skills/removing-duplication/SKILL.md`. Frontmatter
  `name` and a `description` that triggers on `fallow/code-duplication` and
  `guardrails/clone-reshaped`. Body, in this order:
  1. Decide first: should these copies change together? If not, the
     similarity is accidental; stop and use the sanction route.
  2. Find a home before making one: a module both sites already import, then
     a module one site owns that the other may depend on, then a new module.
  3. Keep the dependency direction legal; do not create a cycle.
  4. Move or add tests with the code; the new module is mutation-tested.
  5. What is not a fix: reordering, renaming, hoisting constants, wrapping an
     unchanged body, or moving each copy into its own helper. The gate checks
     that a copy was removed.
  6. The sanction route: restore the original, then ask the developer
     (`guardrails sanction`), as CLAUDE.md describes.
- `guidance.ts`: map `fallow/code-duplication` and `guardrails/clone-reshaped`
  to `docs/guardrails/removing-duplication.md`. Use the full rule ids, so the
  fallow complexity rules do not pick it up.
- `fallow-adapter.ts`: the clone message gains one sentence saying that
  editing a copy until the match breaks is not a fix.
- `guardrails-plugin/agents/guardrail-fixer.md` and
  `guardrail-fixer-thorough.md`: the "clone you cannot extract" bullet says
  the same, and that the gate checks for a removed copy.
- `npm run build`, then commit the regenerated `docs/guardrails/`,
  `guardrails-core/guidance/` (with `index.json`), `.github/agents/` and
  `.github/copilot-instructions.md`. Never hand-edit those.

Tests: `test/guidance.test.ts` for the two mappings and the complexity rules'
absence. Then run the whole suite and update any test that enumerates skills
or installed docs (`plugin-skills`, `templates`, `scaffold/`).

### 9. Refusal log — `refusal-log.ts`, `scope.ts`, `cli-core.ts`

- `ManifestScope` and `SessionScope` gain `ruleIds`, collected in the same
  loop that collects files.
- `appendRefusal(directory, row)` writes `refusals.jsonl` in the state
  directory. Row: `at`, `session`, `kind` (`capability`, `read`, `scope`,
  `suppression`), `path` when there is one, `agentType` when reported, and
  `rules` (sorted rule ids).
- The four denials in `scopeCheckCommand` and `refuseAddedSuppressions` each
  append a row before denying.
- `refusal-log.ts` mirrors `decision-log.ts`: a type guard, a summary (counts
  by kind and by rule id), and a formatter. `reportCommand` prints it after
  the decision report, and prints nothing extra when the log is empty.

Tests: `test/scope.test.ts` (rule ids), `test/refusal-log.test.ts`,
`test/cli-core.test.ts` (one row per denial kind; no row on an allowed call;
report output with and without rows).

### 10. Notes, then the full gate

- `guardrails-core/upgrades/unreleased.md`: the new rule id and what an agent
  should do with it, the new guidance doc, and `refusals.jsonl`.
- `plan.md`, "Roadmap: fixer-loop hardening": the issue's finding and what
  this PR changed, in a few lines.
- `docs/live-loop-verification.md`: a step that makes a clone, reshapes it,
  and expects the direct pointer.
- `npm run test:coverage && npm run check:graph`.

## After merge

Tell the developer to start a fresh Claude Code session: the fixer prompts and
skills load at session start. Then run the new live-loop step once.

## Not in this PR

`fixer-check`, the refactorer, the add-only grant, sequencing of mixed
manifests, and the Copilot identity change. A `fallow/code-duplication`
finding still goes to `guardrail-fixer-thorough` after this PR; what changes
is that reshaping it no longer passes.
