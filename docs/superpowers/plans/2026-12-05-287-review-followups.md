# Plan: #287 follow-ups from PR #292's review, and #293

Base: main @ 3ecd0f2. Branch `287-review-followups`. One PR.

Sources: the review comment on PR #292 (four findings), issue #293, and
`docs/superpowers/specs/2026-12-04-structural-fixer-design.md`, section
"PR 1". The design is settled; this plan changes no decision in it.

## What this PR delivers

1. A span maps to the right place when a hunk starts above it and runs into
   it.
2. "The edited copy now calls the unchanged one" is read from code, not from
   comments or strings.
3. "The edited file now imports the unchanged copy's file" resolves the
   specifier against the edited file, instead of comparing file stems.
4. At the Stop rung, findings held back behind a `clone-reshaped` escalation
   are reported on the next attempt instead of being released with it.
5. A test that CRLF checkouts (`core.autocrlf`) give the same verdicts.
6. #293: `ship` polls CI every 60 seconds.

## Rules for whoever implements this

- TDD: a failing test before each production change. Each branch below needs
  a test that fails without it (stryker is `required` here).
- `clone-evidence.ts` stays pure: no runtime imports, erasable syntax only.
  The replay eval imports it by path under Node's type stripping. So the
  comment masker and the path resolver are written in that file, not imported
  (no `node:path`).
- `judgeCloneGroup`'s signature does not change. The edited file is already
  `change.span.file`.
- Never run stryker or `guardrails gate --mode=push`. A deferral note that
  says to run the push rung is #295; do not follow it. Never push.
- House lint: boolean names start `is`/`has`, no abbreviations, low
  complexity. Split helpers rather than nesting.
- Commit after each step. Do not touch `guardrails.config.json`.

## Steps

### 0. Setup

`npm install` in the worktree (its `prepare` builds `dist/`). Commit this
plan.

Done: `npm run build` exits 0.

### 1. `mapSpan`: a hunk that starts above the span and overlaps it

File: `guardrails-core/src/clone-evidence.ts` (`replacementEffect`).

Today such a hunk contributes `shift: 0`, so the mapped start stays at the old
line. The hunk's old lines above the span are gone and the hunk's new lines
not counted as `added` sit above the span, so the start moves by
`(newCount - added) - (span.start - oldStart)`.

Tests first, in `test/clone-evidence.test.ts`:

- span 10–20, hunk `-5,10 +5,2`: expect start 6, 7 lines (today: start 10).
- span 10–20, hunk `-8,4 +8,8`: expect start 12, 13 lines.
- a hunk that starts inside the span and runs past its end still shifts
  nothing.
- `judgeCloneGroup`: a current group whose instance sits at the corrected
  place is `present`; with the old start it would not overlap.

Done: the first two tests fail before the fix and pass after; the existing
`mapSpan` tests are unchanged.

### 2. Same file: a mention counts only in code

File: `clone-evidence.ts` (`isCallingEnclosing`, new `maskNonCode`).

- `maskNonCode(text)` returns text of the same length with the same line
  breaks, where the contents of line comments, block comments, single- and
  double-quoted strings and template literal text are spaces. Code inside a
  template's `${…}` is kept, nested templates included. Regex literals are
  not recognised; that is a stated limit.
- `isCallingEnclosing` masks the whole before and after files, then takes the
  span's lines from each. Masking the file first is what handles a block
  comment that opens above the span.

Tests first:

- `maskNonCode`: each of the five kinds; an escaped quote; a quote inside a
  comment; a comment marker inside a string; `${a(`${b}`)}`; an unterminated
  string or comment at end of file does not throw; length and line count are
  preserved.
- `judgeCloneGroup`, one copy edited, same file: `// see formatFoo`,
  `'formatFoo'`, a block comment and plain template text each give
  `reshaped`; a real call and `${formatFoo(x)}` give `resolved`.

Done: the comment and string cases fail before and pass after.

### 3. Across files: resolve the import

File: `clone-evidence.ts` (`hasGainedImportFrom`, `importStatements`).

- `hasGainedImportFrom(before, after, editedFile, copyFile)`.
- Import and `require` statements are located on the masked text, so one
  inside a comment, string or template is not an import. The specifier is
  read from the original text at the same offsets.
- Only a relative specifier (`./`, `../`) can be evidence. It is joined to the
  edited file's directory and normalised by a small posix resolver in this
  file. It names the copy when, after dropping a JS/TS extension from the
  specifier (`.js .jsx .ts .tsx .mjs .cjs .mts .cts`) and the last extension
  from the copy's path, the two are equal, or the copy is an `index` file and
  the specifier names its directory.
- A bare specifier (a package, a tsconfig path alias) is never evidence.
- A side-effect import (`import './utils.js'`, no bindings) is never
  evidence. The review's own failure scenario is this statement; resolving
  the path alone would still pass it.

Tests first:

| Edited file  | Gained statement                    | Copy                 | Evidence |
| ------------ | ----------------------------------- | -------------------- | -------- |
| `src/a.ts`   | `import { f } from './utils.js'`    | `src/utils.ts`       | yes      |
| `src/x/a.ts` | `import { f } from '../utils'`      | `src/utils.ts`       | yes      |
| `src/a.ts`   | `import { f } from './utils'`       | `src/utils/index.ts` | yes      |
| `src/a.ts`   | `const { f } = require('./utils')`  | `src/utils.ts`       | yes      |
| `src/a.ts`   | `import { f } from 'lodash/utils'`  | `src/utils.ts`       | no       |
| `src/x/a.ts` | `import { f } from './utils.js'`    | `src/utils.ts`       | no       |
| `src/a.ts`   | `import { f } from '@/utils'`       | `src/utils.ts`       | no       |
| `src/a.ts`   | `import './utils.js'`               | `src/utils.ts`       | no       |
| `src/a.ts`   | `// import { f } from './utils.js'` | `src/utils.ts`       | no       |

Also: a `..` that climbs above the repository root resolves to no file, and
an import the file already had is not "gained".

Done: every "no" row above that passes today fails first, then passes.

**Replay check (run by the coordinating session; the data is private and is
never copied here).** Baseline on main: 51 of 58 reshapes flagged, 1 of 24
honest extractions, 4 of 7 one-sided reuse. Accept when reshapes flagged is
at least 51 and honest extractions flagged is at most 1. In that history all
36 gained non-package imports are relative and none uses an alias, so the
bare-specifier rule should cost nothing there. If a number moves, the spec's
table is updated in step 7.

### 4. Stop rung: held-back findings are not released

File: `guardrails-core/src/gate-decision.ts` (`cloneReshapedDecision`).

Read first: `beforeTheLadder`, `releaseDecision`, and how `stopGate`
(`gate.ts`) writes the reshaped-only manifest.

Change: `cloneReshapedDecision` returns `nextSession: session`, not
`{ ...session, escalated: true }`. The next Stop then decides on what is
actually there:

- clone resolved, other findings remain: the normal ladder (a fixer is
  named, attempt 1);
- clone still reshaped: the clone record releases it (block once, then
  release, already built), and the other findings go to the ladder;
- nothing left: clean.

It cannot loop: a group is reported once and then released by the record, so
escalations are bounded by the number of recorded groups.

Tests first:

- `test/gate-decision.test.ts`: after a clone escalation the session is not
  escalated and attempts are unchanged; a retry holding only a tsc error
  delegates to a fixer; a retry with no errors is clean. Replace the test
  that expects the retry to be released.
- `test/gate.test.ts` (Stop gate, fake verify): a turn with one reshaped
  clone and one tsc error. First Stop escalates and says one other finding
  is waiting. Second Stop with the clone resolved blocks on the tsc error.
  Second Stop with the clone untouched prints the release line and still
  blocks on the tsc error.

Update the doc comment on `cloneReshapedDecision` and the note in
`docs/live-loop-verification.md` step 9 if it describes the old release.

Done: the mixed-manifest test fails before (second Stop is released) and
passes after.

### 5. Line endings under `core.autocrlf`

Expected outcome: tests only. `before` comes from a blob that went through
git's clean filter (LF); `after` is read from disk (CRLF). The hunks come
from two blobs, so they agree.

Tests:

- `test/clone-evidence.test.ts`: for the import case and the same-file call
  case, an LF `before` with a CRLF `after` gives the same verdict as LF with
  LF.
- `test/drift/clone-evidence-runner.test.ts` (real git, real fallow, under
  `describeUnlessMutating`): a temp repo with `core.autocrlf=true` and CRLF
  files on disk. An untouched file hashes to its recorded blob; a reshape
  gives `clone-reshaped`; a one-sided fix that imports the other copy is
  resolved.

If one fails, that is a real bug: fix it where `after` is read
(`instanceChange` in `clone-check.ts`), with that test as the failing test.

Done: the tests pass, and the PR says whether any production line changed.

### 6. #293: `ship` polls CI every 60 seconds

File: `guardrails-core/src/ship.ts`.

- `watchUntilFirstFailure`: `gh pr checks <n> --watch --interval 60`, on the
  `--fail-fast` call and on its fallback.
- `rerunTargets`: `gh run watch <id> --interval 60`. Not in the issue;
  same cause. Confirm both flags with `gh pr checks --help` and
  `gh run watch --help` before writing the tests.
- One named constant for the interval.

Tests first, in the ship tests: each of the three gh argument lists carries
`--interval`, `60`.

Done: the three tests fail before and pass after.

### 7. Notes, then the full check

- `guardrails-core/upgrades/unreleased.md`: the Stop rung no longer releases
  findings held behind a `clone-reshaped` escalation; clone evidence ignores
  comments and strings and resolves imports; `ship` polls every 60 seconds.
- Spec, "Known limits": bare and aliased specifiers are not evidence; regex
  literals are not masked. Update the replay table if step 3 moved a number.
- `npm run build`; commit any regenerated output.
- `npm run test:coverage && npm run check:graph`, in the background.

Done: both commands exit 0 and the tree is clean.

## Shipping

The coordinating session negotiates a gap with the current coordinator and
runs one background `guardrails ship`. PR body: `Closes #293`, refs #287 and
PR #292. No merge without the developer's say.

## Not in this PR

`fixer-check` (PR 2), the refactorer (PR 3), live-loop step 9, and issues
#294 to #296.
