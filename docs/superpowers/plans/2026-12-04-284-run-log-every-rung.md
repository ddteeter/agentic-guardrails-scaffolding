# #284: every rung's row in the run log says what it checked

**Goal.** The machine-wide run log (`~/.guardrails-gate.lock.runs.jsonl`)
gets a row for every stop turn. Every gate row, at every rung, says whether
it was cached, which analyzers ran and for how long, which were skipped and
why, the commit it ran on, and how big its change set was. `guardrails stats`
reports all of this.

## Where this starts

- **The issue's premise, corrected.** A stop turn already writes a run-log
  row when Stryker had something in scope (`gate-run-log.ts:132-136`). One
  with nothing to mutate writes nothing. Most stop turns are the second kind,
  cached turns included, so they are the rows that are missing.
- **One writer.** `logGateRun` (`gate-run-log.ts:130-163`) is called only
  from `loggedGateRun` (`gate.ts:757-784`). The stop, commit, push and ci
  rungs all reach it through that function, so the new fields need one
  builder and one set of tests.
- **Cache hits.** The stop gate knows when it is cached (`isUnchanged`,
  `gate.ts:856-870`) and so does the push memo (`cached`,
  `gate.ts:1093-1101`). Neither reaches the run log.
- **Analyzers.** `selectAnalyzers` (`verify/index.ts:2606-2645`) skips each
  analyzer with a bare `continue`, so the reason is lost. `runStack` runs
  each analyzer with no timing. `VerifyResult.skippedAnalyzers` keeps only
  the "provider not declared" skips, and the stop gate drops even those.
- **Change set.** No `--numstat` is run anywhere, and no gate reads `HEAD`.
- **`decisions.jsonl` is not touched.** It stays the stop rung's
  checkout-local fix-loop log (`COVERAGE_CAVEAT`).

## The row's new fields

All of them are optional on `GateRow`, so `v` stays 1 and old rows still
parse. The reader drops a malformed part and keeps the rest of the row, as
it does for `lock` and `stryker`.

```ts
cached?: boolean; // stop: clean-tree fingerprint hit; push: remembered pass
head?: string | null; // `git rev-parse HEAD`; null on an unborn branch
diff?: { files: number; tsFiles: number; added: number; removed: number };
analyzers?: {
  ran: { tool: string; provider: string; ms: number }[];
  skipped: { tool: string; provider: string; why: SkipReason }[];
};
type SkipReason = "off" | "rung" | "no-files" | "no-trigger" | "undeclared";
```

`off`, `rung`, `no-files` and `no-trigger` come from `selectAnalyzers`.
`undeclared` comes from `runStack` (owner, 2026-12-04): an analyzer that was
selected, whose provider is not declared, and that could not be started ran
nothing and said nothing, so it is skipped, not ran. One whose undeclared
provider resolved is in `ran`; one whose declared provider could not be
started is in `ran` too, beside its `analyzer-missing` violation. Each tool
appears once.

Each rung measures its own change set:

| rung     | diff measured                                             |
| -------- | --------------------------------------------------------- |
| stop     | working tree against the merge base, plus untracked files |
| commit   | staged (`--cached`)                                       |
| push, ci | working tree against the merge base                       |

These are the same scopes `changedFiles` already gives its analyzers.
Untracked files count their lines as added. A binary file (`-` in numstat)
counts as a file with no lines. `tsFiles` uses `isTypeScriptFile`.

A cached row has `cached: true`, `head` and `diff`, and has no
`analyzers`, because none ran. A stop row whose diff could not be read
(`noVerdictLogEntry`) is still written, without `diff`.

## Steps

Each step is TDD (a failing test first), passes the repo's own gates, and
is one commit.

1. **The row's fields and their reader** (`run-log.ts`). Add the types,
   extend `gateOf` with a checker per part, and cover them in
   `test/run-log.test.ts`: a round trip with every part, a malformed `diff`
   or `analyzers` dropped while the row survives, and an old row with none
   of them still parsing. _Done:_ the round trip passes and the build is
   green.
2. **Skip reasons out of `selectAnalyzers`** (`verify/index.ts`,
   `analyzer-policy.ts`). It returns the skipped analyzers with a
   `SkipReason` beside the selected ones. `isAnalyzerSelected` and the
   existing `skippedAnalyzers` keep their meaning. (`undeclared` is decided
   in `runStack`, at step 3's level: see the note on `SkipReason`.) _Test:_
   one case per reason. _Done:_ every
   existing verify test passes unchanged.
3. **Timed analyzer runs** (`runStack`, `runVerify`). `VerifyOptions` takes
   an injectable `now()`, defaulting to `performance.now`, and `runStack`
   records `{tool, provider, ms}` around each `analyzer.run`.
   `VerifyResult.analyzers` returns `{ran, skipped}` across stacks. _Test:_
   a fake clock gives exact durations, in run order. _Done:_ the verify
   tests are green.
4. **Diff stat and head** (new `src/diff-stat.ts`). `diffStat(exec,
repoRoot, scope)` runs `git diff --numstat` with the rung's scope and
   adds untracked files for the branch scope. `headOf(exec)` returns `null`
   on an unborn branch. _Test:_ a fake exec, as `gate.test.ts` uses, covers
   each scope, a binary line, a rename, untracked files, an empty change
   set and an unborn branch. _Done:_ the new tests are green.
5. **`logGateRun` writes every rung, always** (`gate-run-log.ts`).
   `GateRunInput` takes `checked: {cached?, analyzers?, diff?}` and reads
   `head`. The "stryker had something in scope" condition goes. _Test:_ the
   two stop tests at `gate-run-log.test.ts:194-202` change to "writes a
   stop turn with nothing to mutate", and a new test writes a cached stop
   row. _Done:_ the gate-run-log tests are green, and the file header says
   the new rule.
6. **The gates pass what they know** (`gate.ts`). `runStopGate` passes
   `cached`, verify's `analyzers` and the stop diff, including on the
   no-verdict path. `runCommitGate` passes its analyzers and diff, and on a
   push-memo hit passes `cached: true`. _Test:_ in
   `mutation-cache-wiring.test.ts`'s "the gates' rows in the run log", "is
   not written by a stop gate with nothing to mutate" becomes "is written
   …", and new tests cover a cached stop, a commit row with its analyzers,
   and a remembered push. _Done:_ the whole suite is green.
7. **`guardrails stats`** (`run-stats.ts`, `cli-core.ts`). `RungSummary`
   gains the share of runs that were cached, the share whose diff was empty,
   and the median and p90 duration per analyzer. `formatStats` prints a line
   for each, and `--json` carries them. Rows without the fields count as
   unknown, not as zero. _Test:_ `run-stats.test.ts` factories gain the
   fields, and the `cli-core` stats tests check the printed lines. _Done:_
   the text and JSON outputs are pinned.
8. **Docs.** `docs/adoption.md` (the run-log section at about line 1256,
   its "each stop turn that mutated something" line, and the stats output),
   `plan.md:377-379` (the push memo is now logged, in the run log), the
   header comments in `gate-run-log.ts` and `gate.ts:735-738`, and
   `README.md:146` if its wording changes. _Done:_ a reader of
   `adoption.md` can tell what a stop row holds.

## Not in this change

- **Rotation or a size cap.** Writing a row every stop turn makes the log
  grow faster, perhaps by a few MB a week on a busy machine. Rotation
  interacts with `ship`'s offset reads (`readRunLogFrom`), so it belongs
  with #252, which raises the same concern for the test run log. It goes in
  as a comment on #252.
- **`guardrails verify`** stays rowless. It is not a gate.
- **The version bump.** Versioning follows the release branch's process;
  this PR does not bump `package.json`.

## Risks

- **Per-turn cost.** The stop rung gains `git rev-parse HEAD` and one
  `git diff --numstat` (plus the untracked list `changedFiles` already
  reads) on every turn, cached turns included: tens of milliseconds. Step 6
  reuses the untracked list rather than reading it twice.
- **A slow or failing write.** `appendRun` never throws today; that stays.
  A failed `diffStat` or `headOf` leaves its field out and does not fail
  the gate.
