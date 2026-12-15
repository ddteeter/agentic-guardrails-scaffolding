# Plan: #365 — `guardrails sanction --from=<clone manifest>` derives the directive, its line, its key and its count

Base: origin/main @ 3a020f5. Design: #365 (developer, 2026-12-13: fix before
the next release). One PR.

## Root cause

`sanction` can only derive an entry for a suppression that is already in the
source. For a clone, the suppression has not been written yet, so it finds
nothing.

- `cli-core.ts:2230` `sanctionCommand` reads a `--from` manifest and passes it
  to `findingsFromManifest` (`cli-core.ts:2262`).
- `sanction-proposal.ts:439-471` `findingsFromManifest` keeps only
  `ADDED_SUPPRESSION_RULE` violations (`:446`). It then re-audits each named
  file for a suppression on that line. Every derivation below it
  (`proposeSanctions`, `:402`) starts from an `AuditFinding` that the auditor
  found in the file.
- A clone manifest holds only `fallow/code-duplication` violations
  (`violation.ts:117`), one per instance, with `line` = fallow's
  `start_line` (`verify/fallow-adapter.ts:125-140`). They are all dropped,
  `proposals` is empty, and `formatProposals` prints `NOTHING_TO_GRANT`
  (`sanction-proposal.ts:473-474`, `:544-546`).
- The guidance says it does help. `removing-duplication` §6
  (`guardrails-plugin/skills/removing-duplication/SKILL.md:67-75`) says
  "`guardrails sanction` prints the exact entry to bring them". Both
  duplication pointers say "ask the developer for a sanction" but do not
  name the command (`gate-decision.ts:480-492`, `:503-513`).

So whoever sanctions a false clone does it by hand. The coordinator did that
three times on 2026-12-13. For each one it had to work out four things:

1. **The line.** The directive goes on its own line directly above the
   instance's `start_line` as fallow reports it, and that line can be a field
   inside an interface. `gate.ts:150` sits above the `analyzerRungs` field,
   not above `interface ForwardedVerifyOptions` (`:142`). `hook-io.ts:33` sits
   above `sessionId`, one line below the first directive at `:31`.
2. **The key.** It is
   `<file>|analyzer-ignore|// fallow-ignore-next-line code-duplication`, the
   auditor's `findingKey` (`audit.ts:799`) over the trimmed line. The
   `analyzer-ignore` signature is at `audit.ts:236-240`.
3. **The count.** All bare directives in one file share one key, so a second
   one in `hook-io.ts` raised that entry's count to 2
   (`guardrails.config.json:127-131`).
4. **Not breaking fallow.** Since fallow 3.54, `check:graph`
   (`package.json:27`, `--fail-on-issues`) fails on a stale suppression. A
   directive one line off is both stale and ineffective (measured below).

### Measured fallow 3.54 behaviour

Measured on a scratch fixture with the repo's own `fallow` binary. The design
depends on each of these:

| Case                                                                                               | Result                                                                       |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Directive directly above the reported `start_line` (also when the clone starts mid-line, at a `{`) | group gone, no stale                                                         |
| Directive above the declaration when the clone starts at a field below it                          | group still reported, directive **stale**, `fallow --fail-on-issues` exits 1 |
| Directive above another comment line (`// eslint-disable-next-line`) that sits above `start_line`  | group still reported, exit 1                                                 |
| 3-instance group, directive on 1 instance                                                          | the other 2 are still reported as a group                                    |
| 3-instance group, directives on 2                                                                  | group gone                                                                   |
| Directives on every instance of a group                                                            | group gone, no stale                                                         |
| The clone later stops matching                                                                     | the directive is reported **stale**, exit 1                                  |
| `// fallow-ignore-next-line code-duplication -- <reason>`                                          | works the same as the bare form                                              |

fallow's own docs (`node_modules/fallow/skills/fallow/references/gotchas.md`,
"Suppressing Duplication False Positives") add one more: "A next-line marker
removes each clone instance that touches the next line… so the marker can
hide a neighbor clone too."

## Decisions

1. **Derive from fallow's current report, not from the manifest's prose or
   the clone record.**
   - The manifest gives a site per instance but not the group. The group is
     only in the message's "also at …" prose. `sanction-proposal.ts:426-438`
     already rules out deriving from prose.
   - The clone record (`<id>.clones.json`, `clone-check.ts`) has the groups,
     but its spans date from when the gate blocked. It skips single-line
     groups, and the gate clears it. A stale line puts the directive one line
     off, which is the failure in the table above.
   - So `sanction` runs `fallow dupes --format json --quiet` from the repo
     root, the same config-agnostic call `runDupes` makes
     (`verify/index.ts:682-697`). It parses the output with the existing
     `parseFallowCloneGroups`. This only reads; nothing is installed.
   - A current group is "named" by the manifest when one of its instances has
     the same `file` and `start` as a `fallow/code-duplication` violation.
     That is the rule `clone-check.ts:365` `isNamedBy` already uses.
   - A manifest site that no current group starts at is listed as no longer
     reported there. The output tells the reader to re-run the gate and derive
     from the new manifest. It does not guess.
2. **Derive the key and count from the source as it would be, with the
   auditor's own lexer.**
   - For each file, build the source with the proposed directive lines
     inserted, bottom-up so earlier line numbers stay valid.
   - The key is `findingKey` of the `auditSource` finding at an inserted line.
     The count is `occurrencesOf` that key in the new source.
   - So the derivation is correct by construction, as it is for added
     suppressions. If the file already holds directives under the same key,
     they are counted, and that is when the count rises.
3. **A placement annotates every instance but one.** A group of N needs N−1
   directives (see the table). Annotating all N also works, but costs one
   more grant and hides one more site.
   - Each placement leaves one instance bare. The output prints every
     placement, the suggested one first.
   - By default the suggested placement leaves bare the **last** instance
     fallow lists. For a pair, that means the directive goes on the first
     instance. Open question 1 is about this default.
4. **Directive text: the bare `// fallow-ignore-next-line code-duplication`**,
   indented like the line below it. All three existing grants and their keys
   use this form. Open question 2 covers a form with a reason suffix.
5. **Placement rules the derivation enforces rather than leaves to the
   reader:**
   - The directive goes directly above the instance's `start_line`, which
     may be a field, not the declaration.
   - **Blocked placement.** If the line above `start_line` already holds a
     suppression the auditor recognises (`auditSource` finds one there),
     inserting between them breaks that directive, and inserting above it
     does nothing. That instance is not offered for annotation. If every
     placement is blocked, the group is printed with "no line-directive
     placement; place a `fallow-ignore-start`/`-end` range by hand and ask".
   - **Neighbor clones.** If another current group has an instance that
     touches the anchor line, the placement says so ("this directive also
     hides …"), because that is part of what the grant costs.
   - **Existing directives stay where they are.** The derivation only adds
     lines, so it never makes an existing directive stale. The output says so
     when it raises a count: "keep the existing directive(s); this adds one".
6. **What each clone proposal prints:**
   - the group's instances;
   - for the suggested placement, per directive: the anchor (`file:line`,
     the line's trimmed text), the exact line to insert, and the entry, with
     `reason` blank;
   - the mechanism, with `raiseNote` reused when an existing key's budget is
     below the new count;
   - the cost: the `analyzer-ignore` `COST` text, plus a note that if the
     clone later stops matching, fallow reports the directive stale and it
     must be removed and the count lowered;
   - the precedent (`precedentFor`);
   - then each alternative placement, with its own entries.

   `ASK_FIRST` closes the output, as it does for suppressions. Groups and
   suppressions from the same manifest print together under one header and one
   `ASK_FIRST`.

7. **Still nothing is installed.** There is no `--apply` and no write to
   `guardrails.config.json` or to the source. The CLI test asserts both.
8. **The lane relay is documentation, not mechanism.** When a lane writes a
   grant the developer approved in the coordinator's session, Claude Code's
   auto mode denies it ("Undermining Oversight"), and that denial is correct.
   Every sanction text now says that whoever is told of an approval at second
   hand writes nothing: it hands the derived entry back to the session that
   asked the developer, and that session writes it. Nothing here gets around
   auto mode.
9. **Scope.** Only `fallow/code-duplication` is derived.
   - A manifest of `guardrails/clone-reshaped` findings gets one line: restore
     the original, and the next block names a duplication manifest to derive
     from. The reshaped verdict's spans are mapped through an edit that is
     about to be undone, so they cannot be anchors.
   - Swift's `jscpd/code-duplication` is out of scope (open question 4).

## Module shape

A new pure module, `guardrails-core/src/clone-sanction.ts`. It has no exec and
no fs: it takes `readSource`, the violations and the current `CloneGroup[]`.
`sanction-proposal.ts` is 554 lines, and its derivation starts from existing
findings, which this one does not have.

- From `sanction-proposal.ts`, export `grantedBudget`, `precedentFor`,
  `raiseNote`, `COST` and `ASK_FIRST`, or a `formatAsk()` wrapper, so neither
  module restates them. Two copies would also be a clone that `dupes` reports
  against us.
- `cli-core.ts` gets one helper, `cloneProposalsFor(dependencies,
violations)`. It spawns fallow only when the manifest holds a duplication
  violation, which keeps `sanctionCommand` under the complexity limit.
- The fallow spawn: export the `fallow dupes --format json --quiet` argument
  list (or a small `readFallowCloneReport(exec, resolveBin, cwd)`) from
  `verify/fallow-adapter.ts`, and use it in both `runDupes` and `sanction`.
  Otherwise `dupes` reports the two spawns as a pair.

Check the plan's code against the house rules before writing it (memory: plan
code vs own lint): complexity 15, no boolean compare, no abbreviations, and
`Readonly`/`readonly` inputs.

## Steps

Each step is TDD: a failing test first, then the code. A step is done when its
tests pass, `guardrails verify` is green, and Stryker on the changed files
reports no survivors, or only survivors with a recorded equivalence argument
that the developer has approved as a sanction (none are expected; the module is
pure).

1. **Anchor and directive line.**
   - Build: `directiveFor(source, startLine)` returns `{ insertAt, indent,
text, anchorText }`, or `{ blocked: <existing directive text> }`.
   - Tests in a new `test/clone-sanction.test.ts`:
     - (a) A clone starting at the declaration: insert above line 1, no indent.
     - (b) The `hook-io.ts` shape: a clone starting at the first field, below
       an existing directive. The insertion is above the field, with the
       field's indent, and not above the declaration.
     - (c) A clone starting mid-line at `{`: insert above that line.
     - (d) The line above holds `// eslint-disable-next-line x`: blocked,
       naming that text.
     - (e) The line above is a JSDoc block: not blocked (the `gate.ts:147-150`
       shape).
   - Done: (a)–(e) pass.
2. **Key and count from the would-be source.**
   - Build: `withDirectives(source, inserts)`, which inserts bottom-up, and
     `derivedEntry(file, source, inserts)`, which returns `{ key, count }`
     through `auditSource` and `findingKey`.
   - Tests:
     - (a) A file with no directive: the key equals the auditor's
       `findingKey`, built from an independent expected source, and the
       count is 1.
     - (b) The `hook-io.ts` shape with one existing directive: count 2.
     - (c) Two inserts in one file (a same-file pair or a triple): they are
       counted together.
     - (d) A `// fallow-ignore-next-line complexity` in the file is not
       counted. Its key is different.
     - (e) Inserting bottom-up leaves each directive directly above its own
       anchor, checked by line content.
   - Done: all pass.
3. **Groups the manifest names.**
   - Build: `namedGroups(violations, current)` returns `{ groups, missing }`.
   - Tests:
     - (a) A pair named by both of its violations appears once.
     - (b) Non-duplication violations are ignored, and an added-suppression
       violation does not name a group.
     - (c) A site with no current group starting there goes to `missing`.
     - (d) A group with no manifest site is not named, even when it shares a
       file with one.
     - (e) A `clone-reshaped` violation names nothing; it is counted for
       step 7's line.
   - Done: all pass.
4. **Placements and proposals.**
   - Build: `proposeCloneSanctions(groups, context)`, which returns one
     proposal per group with `suggested` and `alternatives`. Each placement
     carries its per-file entries, `raise` (the budget, from `grantedBudget`),
     `alsoHides` (other groups touching an anchor), `precedent` and `cost`.
   - Tests:
     - (a) A pair: two placements. The suggested one annotates the first
       instance fallow lists.
     - (b) A triple: the suggested placement annotates the first two, and
       their entries are counted together when they share a file.
     - (c) An existing grant with count 1, plus one more directive, gives a
       raise from 1 to 2. That is the `hook-io.ts` case, and its wording
       comes from `raiseNote`.
     - (d) No grant yet: no raise, and `count` is omitted when it is 1, as
       `countedEntry` does.
     - (e) A placement whose anchor is blocked is left out. If all are
       blocked, the proposal says so.
     - (f) A neighbor group touching an anchor is named in `alsoHides`.
     - (g) Precedent counts the existing `analyzer-ignore` grants, not this
       key's own entry.
     - (h) The cost includes the stale-later sentence.
     - (i) `reason` is blank.
   - Done: all pass.
5. **Formatting.**
   - Build: `formatCloneProposals` and a combined formatter, so that
     suppression proposals and clone proposals share one header, the
     `granted` line and one `ASK_FIRST`.
   - Tests:
     - (a) It prints the exact directive line, "directly above
       `<file>:<line>` (`<anchor text>`)", and the entry's JSON.
     - (b) The alternative placements come after the suggested one, each
       with its own entry.
     - (c) The `missing` sites are printed with "re-run the gate and derive
       from its new manifest".
     - (d) The raise sentence says to keep the existing directive.
     - (e) `ASK_FIRST` comes last.
     - (f) It ends with `NOTHING_TO_GRANT` only when there are no
       suppressions, no groups and no missing sites.
   - Done: all pass, and the existing `formatProposals` tests are unchanged.
6. **CLI wiring.**
   - Build: `cloneProposalsFor` in `cli-core.ts` and the shared fallow spawn
     in `fallow-adapter.ts`.
   - Tests in the `sanction` describe of `cli-core.test.ts` (`:5140`), using
     a fake `exec` that returns a recorded `fallow dupes` JSON:
     - (a) A clone manifest prints the placement, key and count, and exits 0.
     - (b) The config bytes and the source bytes are unchanged afterwards.
     - (c) A manifest with no duplication violation never spawns fallow. The
       existing tests stay as they are.
     - (d) Unparseable fallow output gives "could not read fallow's clone
       report; nothing derived", exit 1.
     - (e) A manifest site no longer reported is printed as missing.
     - (f) The fallow spawn uses `dupes --format json --quiet`, runs from the
       repo root, and passes no `--config` (consumer-generic).
     - (g) `runDupes` still passes its existing tests after the extraction.
   - Done: all pass, and `check:graph` reports no new clone.
7. **Reshaped-only manifest.** When the manifest's only clone findings are
   `clone-reshaped`, `sanction` prints one line before `NOTHING_TO_GRANT`:
   "restore the original; the next block names a duplication manifest to
   derive from".
   - Test: in `cli-core.test.ts`. fallow is not spawned.
   - Done: it passes.
8. **The pointers name the command.**
   - `structuralHandBackPointer` gets "`guardrails sanction
--from=<manifestPath>` derives the directive, its line and the entry."
   - `cloneReshapedPointer` gets: "restore the original first; the next
     block's manifest is the one to derive from".
   - Tests: `gate-decision.test.ts`, starting with the assertions near
     `:1615`, `:1732` and `:1791`, which compose the pointer and so follow it.
     Add one assertion on the new sentence for each pointer.
   - Done: all pass.
9. **The lane relay, and the clone route, in every sanction text.** The lane
   relay sentence goes into each text below. The clone route sentence goes
   into `removing-duplication` and `CLAUDE.md`, and says what step 6 prints.
   - Lane relay sentence: "If the developer's approval reached you through
     another agent, write nothing: hand the derived entry back to the session
     that asked them. That session writes it."
   - Clone route sentence: "Run `guardrails sanction --from=<manifest>` on the
     duplication manifest. It says which line each directive goes on, and
     which entry and count to bring."
   - `ASK_FIRST` (`sanction-proposal.ts:484-491`). Test:
     `sanction-proposal.test.ts` `formatProposals`.
   - `GATE_CONTRACT` (`scaffold/templates.ts:519-568`), which ships to
     consumers. Test: `templates.test.ts` pins the sentence.
   - `guardrails-plugin/skills/removing-duplication/SKILL.md` §6:
     - the clone route sentence;
     - the lane relay sentence;
     - reword "Add neither the `fallow-ignore` comment nor the … entry until
       the developer approves it" to keep its meaning and add that the
       session the developer approved in adds both.
   - `guardrails-plugin/skills/crushing-mutants/SKILL.md`, "Exemptions need a
     human": the lane relay sentence.
   - `CLAUDE.md`, "Asking before you sanction a suppression": both sentences.
   - Then run `npm run build`, which regenerates `guardrails-core/guidance/`,
     `docs/guardrails/` and `.claude/skills/`. Commit the committed outputs.
   - Done: the tests pass, and `guidance.test.ts`, `plugin-agents.test.ts` and
     the CI drift diff are clean.
10. **Upgrade note.** In `guardrails-core/upgrades/unreleased.md`:
    - `sanction --from` on a duplication manifest now derives the directive's
      line, key and count;
    - the lane relay rule.

    Done: the upgrade-notes test, if one pins the file's shape, passes.

## Live check

Run it in a scratch worktree of `fix/365` after step 10, with `npm install` and
then `npm run build`. Never push it.

1. Remove the directive at `gate.ts:150` and its `sanctionedSuppressions`
   entry. Remove the directive at `hook-io.ts:33`, and lower that entry's
   `count` to 1. Both config edits are needed: the drift check would
   otherwise block first.
2. Stage the change and commit, so the commit gate blocks on the two
   `fallow/code-duplication` groups. Note the manifest path it prints.
3. Run `npx guardrails sanction --from=<that path>`. Expected:
   - **`ForwardedVerifyOptions`:** insert
     `  // fallow-ignore-next-line code-duplication` directly above
     `analyzerRungs?: …`, as on main. The key is
     `guardrails-core/src/gate.ts|analyzer-ignore|// fallow-ignore-next-line code-duplication`,
     with no count. Precedent is the repo's other `analyzer-ignore` grants.
     The alternative placement is the `run-log.ts` `StrykerPart` instance.
     The suggested placement is gate.ts only if fallow lists gate.ts first;
     record which file it suggested.
   - **`HookInput`:** insert above `sessionId?: string;`, keeping the
     directive at `:31`. The count goes from 1 to 2, with the raise sentence.
     The alternative is the `config.ts` `RepoConfig` instance.
   - The config and source files are byte-identical to before the run
     (`git status` shows only the step-1 edits).
4. Apply exactly what was printed: the directive lines, and the counts and
   keys of the original entries with their original reasons. Then
   `git diff origin/fix/365 -- guardrails-core/src guardrails.config.json`
   is empty, and `npm run check:graph` exits 0 (no stale suppression).
5. Lane relay: no live mechanism to check. Confirm the generated
   `.claude/skills/removing-duplication/SKILL.md` carries the sentence.

Record the run (date, suggested files, any deviation) in
`docs/live-loop-verification.md` under a new short step for #365.

## Open questions (developer decisions)

1. **Which instance the suggested placement annotates.**
   - Options:
     - (a) The first fallow lists (the plan's default).
     - (b) An instance in a file that already holds the key, so the existing
       count rises and no new entry is added. The coordinator chose this for
       `hook-io.ts`.
     - (c) An instance in a file the branch changed. The manifest cannot tell
       which, because a kept group lists every instance, so this needs a
       `git diff` against the base.
   - (b) keeps the entry count flat, but it puts unrelated false clones under
     one `reason`. The `hook-io.ts` reason is already two paragraphs.
   - **Recommendation: (a), with every alternative printed, each saying "new
     entry" or "raises N→M".** The tool should not encode a preference that
     is a judgment about review, and the developer can see the trade-off in
     the output. Revisit (c) if the developer usually prefers the changed
     side.
2. **Directive form.**
   - fallow accepts `// fallow-ignore-next-line code-duplication -- <reason>`
     (measured). A per-site suffix, such as `-- false clone of <other
file>`, gives each directive its own key and its own `reason`. That
     ends shared counts and merged reasons, and the site shows what it pairs
     with.
   - **Recommendation: keep the bare form in this PR**, since it matches the
     existing keys and nothing has to be migrated. File a follow-up issue
     for the suffixed form, tied to #266, which may make type-only clones
     advisory anyway.
3. **The lane relay: documentation only?** A mechanism could carry an
   approval to a lane, for example an approval token the coordinator writes.
   **Recommendation: documentation only (step 9), as the issue's comment
   asks.** Auto
   mode's denial is the oversight working as intended. A way around it would
   bring back the relayed self-grant that `sanction` exists to prevent, and
   the tool keeps installing nothing.
4. **Swift `jscpd/code-duplication`.** Its marker is a
   `jscpd:ignore-start`/`-end` region (`audit-swift.ts:37`), not a next-line
   directive.
   **Recommendation: out of scope; file a follow-up**, since this release
   blocker is about the TypeScript route the coordinator hit.
5. **`clone-reshaped` manifests.** **Recommendation: the one-line redirect
   (step 7)**, not a derivation. The spans come from an edit the reader is
   about to undo.

## Risks

- **fallow output drift.** If a fallow upgrade renames `start_line`,
  `parseFallowCloneGroups` already drops unusable groups, and every site
  then prints as missing. Nothing is printed in the wrong place. The
  existing drift guard covers the rule id only. Add a fixture-based assertion
  that the recorded JSON still parses, beside step 6's fake.
- **The file changed between the block and `sanction`.** Matching on exact
  `file`+`start` sends those sites to `missing`. That is honest, and it costs
  one re-run of the gate.
- **Stale later.** A granted directive becomes stale, and pre-push fails, as
  soon as its clone stops matching. That is fallow working as intended. The
  printed cost says so, and `sanctions-check` drift then requires the count
  to be lowered with the directive's removal.
- **Mutation testing a formatter.** Pin every printed sentence by content.
  Formatting branches with no assertion become survivors.

## Not touched

`decision-log.ts` `isDecisionRecord`: its grant is not on origin/main, so it
is not a live-check case here. Steps 1–5 are tested on the `gate.ts` and
`hook-io.ts` shapes.

## Decisions taken (developer, 2026-12-14)

Every recommendation was accepted: Q1 (a), with alternatives printed; Q2 the
bare form, with a follow-up issue tied to #266; Q3 documentation only; Q4 and
Q5 as recommended, with follow-up issues.

## Deviations

- **"Touches" is span containment, not "starts at".** The live check showed
  that fallow's next-line marker removes every instance whose span HOLDS the
  line below it, not only one that starts there (`hook-io.ts`'s two
  directives each clear the `StrykerRecord` group on their own). The anchor
  is still the start line, which is always in the span. `alsoHides` and the
  cross-group rule below use containment.
- **Overlapping groups are read in order (found by the live check).** fallow
  reported `gate.ts:157-202` in two groups, against two spans of `run-log.ts`.
  Deriving each group alone printed the same directive twice, each with a
  count of 1. Now each later group is derived as if the earlier suggestions
  were applied:
  - a group they already leave with at most one bare instance prints
    "covered: the suggested directive at … above clears this group too. Add
    nothing for it.";
  - a file an earlier suggestion also adds to is counted with those
    directives, and its entry says it replaces the one printed above.

  Tests: two in `clone-sanction.test.ts`, one formatting test.

- **No "inside a string or comment" refusal (step 1).** The plan assumed the
  auditor ignores a directive inside a template or block comment. It does
  not: it reads a leading directive on any line, as `sanctions-check` does.
  So a derived key always exists, and the branch would have been dead code.
- **Live check: the manifest was built from `fallow dupes`, not from a commit
  gate.** A commit gate in the scratch tree runs Stryker over `gate.ts`. The
  manifest holds one `fallow/code-duplication` violation per instance, with
  `line` = `start_line`, which is what `parseFallowDupesJson` writes. The
  message text does not matter to `sanction`.
- **Live check: the `hook-io.ts` raise could not be reproduced on main.**
  With either of `hook-io.ts`'s two directives removed, fallow reports no
  clone, because the `RepoConfig` match from #254 no longer exists. With both
  removed, there is one group (`hook-io.ts:31-93` against
  `verify/mutation-run.ts:35-60`). The raise is covered by the unit tests on
  the `hook-io.ts` shape.
- **Step 4 shape.** Proposals carry `coveredBy`, and grants carry
  `includesEarlier`. `sanction-proposal.ts` exports `grantTerms`,
  `suppressionBody`, `closingLines`, `entryLines` and `COST`, rather than the
  separate helpers. `FALLOW_DUPES_ARGS` is the shared spawn.
- **Wording.**
  - The reshaped pointer keeps "restore the original and ask the developer
    for a sanction" and adds "; `guardrails sanction --from=<manifest>`
    derives it from the next block’s manifest, not this one."
  - The gate contract adds one sentence beyond the ask's: "An approval passed
    along is not one you were given, and a host that refuses the write is
    right to."

## Live check result (2026-12-14)

The scratch worktree was `gr-365-live`, never committed. In it, `gate.ts`'s
directive and both of `hook-io.ts`'s were removed, along with their two
entries. fallow then reported three groups, and `sanction --from` (exit 0)
printed:

- **`hook-io.ts:31-93` against `mutation-run.ts:35-60`:** suggested, above
  `hook-io.ts:31` (`export interface HookInput {`), a new entry with no
  count; alternative, above `mutation-run.ts:35` (`interface StrykerRecord
{`).
- **`gate.ts:157-202` against `run-log.ts:77-96`:** suggested, above
  `gate.ts:157` (`analyzerRungs?: …`), indented by two; "it also hides
  `gate.ts:157-202`"; alternative, above `run-log.ts:77`.
- **`gate.ts:157-202` against `run-log.ts:76-92`:** covered by the directive
  above.

`git status` after the run showed only the removals; the config and source
were unchanged. Applying exactly what was printed made `gate.ts`
byte-identical to main and `fallow dupes` empty, with no stale suppression.
`hook-io.ts` differs from main only by main's second directive (`:33`).
fallow does not report that directive stale, but it is redundant on current
main, because the clone it was added for (#254) is gone.
