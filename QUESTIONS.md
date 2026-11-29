# Questions — the Swift pack, first half

Branch `sprint/swift-pack`. Each entry: what was asked, what it costs, a
recommendation, and what the branch does. The design is
`docs/superpowers/specs/2026-11-26-swift-pack-design.md`.

Entries marked DECIDED were answered by the owner on 2026-11-27 (23 and 24
on 2026-11-29) and the branch reflects the answer. **Still open:** 14 and the
rest of 6 (owner-only items for the later lanes). Entry 5 is verified
(GR-07); entries 10, 20, 21, 22, 23 and 24 are decided, and 10, 21, 22 and 23
are built with GR-15, and 24 with the pin-bump exemption. Entry 6's
duplication gate is decided (jscpd) and is built as
`swift-dupes`.

## 1. Release numbering for the pack — DECIDED

**Decision (the owner, 2026-11-27): names only for now.** The plan's 0.15.0
to 0.19.0 are taken. The documents keep naming releases by content (the seam
release, the Swift lexer release, the adapters release, the runner release),
and the owner assigns numbers when cutting each, which also settles whether
this branch ships as one release or several. No version is bumped and no tag
cut on this branch.

## 2. Should `StackPackId` reserve `'java'` now? — DECIDED

**Decision (the owner, 2026-11-27): no.** The id stays
`'typescript' | 'swift'`. Adding a member later is a one-line change, and a
reserved id would parse and then block every rung as an unsupported stack.
Java rows in the auditor apply exactly as before.

## 3. GR-01's baseline version — DECIDED, and compared with 0.14.2

**Decision (the owner, 2026-11-27): the 0.19.0 goldens stand, and 0.14.2 is
compared once, as information.**

**Result: no difference.** The 0.14.2 tree (tag `v0.14.2`, `65a4570`) was
built in a scratch directory and its CLI run against all 20 fixtures, four
commands each, installed inside each fixture as a consumer would have it.
All 80 results (exit code, stdout, stderr and violations manifest) are
identical to the goldens recorded at 0.19.0.

**What that does and does not show.** It shows that, for these fixtures, a
consumer's verdicts did not change between 0.14.2 and 0.19.0, so the plan's
baseline and this branch's are the same in effect. It was run with today's
analyzer versions (this repository's current lockfile), not 0.14.2's, and
`guardrails-core` is not on the npm registry, so the old version was built
from its tag with today's build tools rather than installed as published.
The comparison is a one-off script and is not part of the suite.

## 4. A real Stryker run in the goldens, and what the suite costs — DECIDED

**Decision (the owner, 2026-11-27): the parity suite stays in `npm test`.**

For the record, measured on the cloud machine (four cores): the parity file
takes about 67 s of wall-clock time on its own. That is two passes over the
20 fixtures (the goldens, and the same fixtures with an explicit
TypeScript-only `stacks` block), four commands each, the real Stryker run
included, two fixtures at a time. The full suite's wall-clock time on that
machine went from about 80 s on `main` to about 130 s.

## 5. ast-grep's Swift support and suppression syntax — VERIFIED (GR-07)

**Result, against the real ast-grep 0.51.3 on macOS:** Swift is supported.
A suppression is a comment that **starts** with `ast-grep-ignore`, optionally
`: <rule-id>, <rule-id>`, on the line above a finding or at the end of its
line, in `//`, `///`, `/* */` and `/** */` forms, with or without a space. A
directive on line 1 followed by a blank line suppresses the whole file. A
directive after other words (`// TODO ast-grep-ignore`) and one inside a
string suppress nothing. The anchored row GR-04 shipped matches exactly the
live forms; its test no longer says unverified, and a live guard
(`npm run test:swift-live`) runs the real binary over a suppressed finding.

The original entry follows.

**What.** The plan marks ast-grep's Swift support unverified. It is still
unverified: its documentation host could not be reached from the build
environment. GR-04 ships the `ast-grep-ignore` row as the plan wrote it
(a comment that starts with `ast-grep-ignore`).

**Cost.** If the real syntax differs, the row under-matches until GR-07
corrects it. Nothing uses ast-grep before GR-07.

**Recommendation.** Verify at GR-07 with the tool installed: a fixture with a
known finding, suppressed, run through the real binary (the live-guard shape
`CLAUDE.md` asks for).

**Meanwhile.** The row ships as written and is marked unverified in its test.

## 6. Owner-only items from the plan — the duplication gate is DECIDED; the rest stay with the owner

**Decision (the owner, 2026-11-27), the Swift duplication gate:**

- The tool is **jscpd**, as the analyzer `swift-dupes`.
- It is an **exact-pinned npm peer**, as fallow is, and it runs **outside
  the developer-directory check**: it needs no Xcode, so a machine without
  one still gets the check. This is a stated exception to "keep new Swift
  tools behind the toolchain check"; the design records it.
- jscpd reads its settings from four places (`.jscpd.json`,
  `.config/jscpd.json`, `.config/.jscpd.json`, and the `jscpd` key of
  `package.json`). All four are **watched by the diff auditor**, and the
  gate does **not** pass `--config`.

**Built.** The analyzer, the `dupes-ignore` row and the config rule are on
the branch; the design is "`swift-dupes`" in
`docs/superpowers/specs/2026-11-26-swift-pack-design.md`. It made four
guesses, each the owner's to keep or change (47 to 50 there): the analyzer
is off until a repository turns it on; a new stack key, `dupesExclude`,
names generated Swift the scan leaves out; the thresholds are fixed; and
the gate holds jscpd's config only under a Swift stack's root, so a
TypeScript repository's own jscpd config is left alone.

**Still the owner's, untouched here:**

- swift-openapi-generator's supporting packages on the allowlist.
- The exact pins of the approved third-party packages.
- macOS runner usage in CI.
- The tripwire ceilings, shown again with real timings before the runner's
  release.

## 7. The suite assumed a non-root user and no global `NODE_PATH` — DECIDED, and fixed

**Decision (the owner, 2026-11-27): fix the tests on this branch.**

On a clean `main`, run as root with a global `NODE_PATH` that holds
`typescript` (a cloud agent's container; many CI images run as root), 11
tests failed. (An earlier version of this entry split them 8 and 3; the
split is 7 and 4.)

- **Seven expected a write or a read to be refused** after `chmod`, which
  root ignores. Each now sets up a failure that holds for every user: a
  directory where the run log should be (five tests in
  `gate-run-log.test.ts`, `run-log.test.ts` and `ship.test.ts`; two of them
  asserted `EACCES` by name and now assert `EISDIR`), and in
  `repo-source.test.ts` a symbolic link to itself and a path through a file
  in place of the two `chmod 000` cases.
- **Four expected no `typescript` to be resolvable** from an empty temporary
  repository (`typescript-loader.test.ts`, two in `import-graph.test.ts`, one
  in `gate.test.ts`). `test/without-global-modules.ts` takes `NODE_PATH` out
  of module resolution for those files and restores it afterwards.

No test was removed and none is skipped: the suite is 128 files and 6,061
tests either way, and passes both as root with `NODE_PATH` set and as an
ordinary user.

**What the fix does not cover.** The production loader still resolves a
`typescript` that is only reachable through `NODE_PATH`, for a consumer that
installed none. Whether the gate should refuse a globally installed
TypeScript is a behaviour question for TypeScript consumers and was left
alone.

## 8. Goldens contain tool output — DECIDED

**Decision (the owner, 2026-11-27): a narrow exception.** A golden may change
in a commit that changes `package-lock.json` and nothing under
`guardrails-core/src/` (a tool upgrade that rewords an analyzer's own
message). Every other golden change still needs its own owner-approved pull
request naming the behaviour change. `guardrails-core/docs/releasing.md`
states this as the rule.

## 9. A configured stack whose pack is not implemented yet — DECIDED

**Decision (the owner, 2026-11-27): error.** Until the adapters release,
`"pack": "swift"` yields one error-severity `guardrails/stack-unsupported`
violation and blocks at every rung. The branch first shipped it as a warning.

**What follows from it.** A Swift stack cannot be configured early, so the
auditor's `debugTargets` exemption is not reachable until `packs/swift.ts`
exists; `#if DEBUG` in a debug target needs a sanction meanwhile. Once every
known id has a pack, the path can be deleted.

## 10. `tool-config-escape`: the import-rules file and the runner's config — DECIDED

**Decision (Owner, 2026-11-27), on what GR-08 re-opened: count the rules.**
A count of the rules in `guardrails-imports.json` is held where sanctions
are counted, so a deleted rule fails a check and needs approval like any
other loosening. A tightening line being flagged like a loosening one is
accepted: there is no structural diff. Not built yet: it is built by the
lane that takes GR-15, with the runner-config half of the same rule
(`mutate`, `mutateExclude`, `operators`). Until then the rule stands as
GR-08 left it, described next.

**Built at GR-08, with what it showed.** An added line in
`guardrails-imports.json` that holds anything is now a `tool-config-escape`
finding. Two things the owner should decide, since the rule cannot:

- **A removed rule is invisible.** The diff auditor reads added lines;
  deleting a ban adds none. The file is on the fixer denylist, so a fixer
  cannot do it, but the main agent can. One way to catch it would be a count
  of the rules, held where sanctions are counted.
- **A tightening line is flagged like a loosening one.** Adding a ban needs
  the same sanction as weakening one, because one line does not say which it
  is (a target added to a layer loosens one rule and tightens another).

The runner-config half (`mutate`, `mutateExclude`, `operators`) is still
deferred to GR-15.

The original entry follows.

**Decision (the owner, 2026-11-27): defer.** The rule for
`guardrails-imports.json` is built with GR-08 and the rule for the runner's
`mutate`, `mutateExclude` and `operators` config with GR-15, each where it
can be tested against the real format, and where it can be decided whether a
line that tightens a rule is exempt. Meanwhile `tool-config-escape` covers
`.swiftlint.yml`, `.swiftformat` and `.periphery.yml`, and
`guardrails-imports.json` is on the fixer denylist.

## 11. `swiftlint:disable` and `swiftformat:disable` anywhere in a comment — DECIDED

**Decision (the owner, 2026-11-27): keep the un-anchored match.** Both tools'
sources search the comment for their marker, so a directive after other
words in a comment is a live suppression and is flagged.
`periphery:ignore` stays anchored, as its parser is.

## 12. `.disabled(…)` and `.enabled(if:)` are audited under test targets only — DECIDED

**Decision (the owner, 2026-11-27): keep the scope.** The two trait rows
apply only to a file with a path segment ending in `Tests`; SwiftUI's
`.disabled(…)` in app code is never flagged. When the adapters lane has
`swift package dump-package`, replace the path rule with the real test
targets.

## 13. Where the Swift rows live — DECIDED

**Decision (the owner, 2026-11-27): keep the split.** The Swift rows stay in
`audit-swift.ts` with their own reader, and `audit.ts` picks a reader per
file. The costs were named and accepted: two places to read what the auditor
flags, and two matchers that a later fix has to be applied to separately.

## 14. What the later lanes need from the owner (this lane stopped at the Linux boundary)

- **A macOS machine with Xcode** for GR-07 onward: the adapters are written
  against real tool output, and the plan asks for the tools' outputs to be
  re-recorded as fixtures first (SwiftLint, SwiftFormat, `swift build`
  diagnostics, Periphery, `dump-package`).
- **The tool pins** for `swiftformat` and `ast-grep` (the plan has
  `<pinned>`), and confirmation of SwiftLint 0.65.1, Periphery 3.8.0,
  XcodeGen 2.46.0 and xcbeautify 3.2.1.
- **A macOS CI runner decision** (usage and cost), since `--stack=swift`
  exists so that job can run only its own tools.
- **The consumer's Swift package layout**, to replace the two path rules in
  the auditor (test targets, debug targets) with `dump-package` facts.
- **The parity run on the consumer** before the seam release is tagged
  (`guardrails-core/docs/releasing.md`).

## 15. A rule table reads as duplicated code — DECIDED, and no ignore was needed

**Decision (the owner, 2026-11-27):** an ignore was offered for the mutant
generator's tables so they could be written as data (entry 17). It turned
out not to be needed: as data, one small function per table in
`src/swift-mutate/swap-tables.ts`, they report no clone, so
`.fallowrc.jsonc` is unchanged and nothing is exempt from the check.

**Still true.** The auditor's Swift rows (`audit-swift.ts`) are one row per
kind for the same reason, and report no clone. A long run of same-shaped rows
added later could bring a finding back; if it does, the choice is the
owner's again.

## 16. The commit rung passed what the PreToolUse rung refused — DECIDED, diagnosed and fixed

**Cause.** The commit rung takes its file list from the index and every
analyzer reads the file from disk. The staged file had been edited on disk
while the gate ran, so the gate judged content the commit did not hold. The
PreToolUse rung had run earlier, on the unedited file, and was right.

**Decision (the owner, 2026-11-27): block when they differ.** At the commit
rung a staged file whose working copy differs from the index is an
error-severity `guardrails/staged-differs` violation naming the file,
checked before the analyzers (which are then not spawned) and again after
them. No golden changed. This is the one change on the branch that alters a
verdict for a TypeScript consumer: a partially staged file (`git add -p`)
is refused until the rest is staged or stashed. It is in the upgrade notes.

## 17. The generator's operator tables were strings — DECIDED, and changed

**Decision (the owner, 2026-11-27): write them as data.** The six infix swap
tables are now lists of `[from, to]` directions in
`src/swift-mutate/swap-tables.ts`. Each direction is its own array literal,
so Stryker empties them one at a time: 29 array mutants and 6 block mutants
in that file, all killed. (The operator strings themselves are still
`StringLiteral`s, which this repository's Stryker config excludes
everywhere.)

## 18. Where the live Swift guards run — DECIDED (the suite); the CI half is open

**What.** `CLAUDE.md` asks every analyzer that depends on a tool to have a
live guard: a fixture with a known finding, run through the real binary. The
Ubuntu CI job has no Swift toolchain.

**Decision (the owner, through the coordinator, 2026-11-27): a separate
suite.** `npm run test:swift-live` runs `guardrails-core/test/swift-live/`
with its own vitest config, outside the default `npm test` include. No
suppression or sanction, and no Swift builds inside this machine's push
gates. Conditions:

1. It **fails**, never skips, when run without an Xcode developer directory
   or with a tool whose version differs from the pins.
2. A tool bump and the future macOS CI job must run it
   (`guardrails-core/docs/releasing.md`, and the design doc).
3. Each run's output (versions, pass) is recorded in the plan's verification
   log.

**The CI half, decided (Owner, 2026-11-27): add the job.** `swift-live` in
`.github/workflows/ci.yml` runs the suite on every pull request, on the
standard hosted `macos-26` runner (free for a public repository, never a
larger runner; at most five macOS jobs run at once on the plan). Xcode 26.6
is chosen by its versioned path, and `scripts/ci-swift-tools.sh` puts each
pinned tool the image lacks on PATH from its own release, checked against a
recorded checksum. **Unproven on a real runner**: the branch is not pushed.
The image's README lists Xcode 26.6 (build 17F113, the one recorded here)
but no Swift version; the suite's own pin check is what will say.

## 19. XcodeGen 2.49.0 exists — DECIDED: the pin moves to 2.49.0

**Decision (Owner, 2026-11-27): move to 2.49.0.** The pin, the installed
tool on the recording machine and the recorded version line are 2.49.0.
Nothing but `xcodegen --version` has run at it: the plan's spikes measured
2.46.0, and no project has been generated with 2.49.0 yet. GR-10's first
recording will be its first real use.

**Since (GR-10):** 2.49.0 has generated the fixture app's project, alone
and with a local package, and `swift-app-build` is recorded against it.
What it was measured to do is in the design, "GR-10 — `swift-app-build`".
A YAML `false` for a build setting is written `NO`, as the auditor's rule
for `project.yml` assumed.

The original entry follows.

XcodeGen 2.49.0 was released on 2026-11-25. The plan's spikes measured
2.46.0, and the brief keeps the four measured pins (SwiftLint 0.65.1,
Periphery 3.8.0, XcodeGen 2.46.0, xcbeautify 3.2.1) unless the owner moves
them. The other three are each the newest release. SwiftFormat (0.64.7) and
ast-grep (0.51.3) were moved to the newest releases, as the owner asked for
the two open pins.

## 20. What is on the Swift dependency allowlist — DECIDED

**Decision (Owner, 2026-11-27): at GR-13.** Each entry is decided with the
consumer's lane that first adds the package: that lane records the version
it resolved, and the owner approves it then. Nothing is seeded now, in this
repository or the consumer's.

The original entry follows.

**What.** `spm-lock` (GR-08) holds every Swift package under a stack to an
allowlist: `allowlist: [{ identity, version, via? }]` in the stack's config,
each entry an exact version, `via` naming the allowlisted parent of a
transitive pin. The mechanism is built and tested with made-up identities.
Its real contents are not a technical question: the plan's decisions E-06
and E-06a name swift-openapi-generator with its runtime and URLSession
transport, Sentry Cocoa, and GoogleSignIn-iOS with its supporting packages,
and leave the exact versions, and which supporting packages count, to the
owner (entry 6 lists the same items).

**Cost of not answering.** None for guardrails-core: it ships no default
allowlist, so a Swift stack with no `allowlist` allows no remote package,
and says so per dependency. The consumer cannot add its first third-party
Swift package until the list exists.

**Recommendation.** Decide it with the consumer's first lane that adds each
package (GR-13), recording the exact version that lane resolved and the
owner approved, rather than in advance.

**Meanwhile.** Nothing is seeded, in the code or in `init`'s seeds.

## 21. What the rule count does not see, and the runner's config has the same gap — DECIDED

**Decision (Owner, 2026-11-27): both checks,** built in the lane that builds
GR-15, after the runner is green. (a) A second held number, the count of
names in the import rules file (layer members plus every rule's modules),
checked the same way as the rule count, with no structural diff. (b)
`sanctions-check` prints any stack whose `mutate`, `mutateExclude` or
`operators` differ from the merge base's, under its own heading, the way it
prints a new grant.

**Built** (GR-15's lane): `importCounts: { rules, names }` on the stack, and
the `sanctions-check` report.

**The one gap that was left, decided too (Owner, 2026-11-27): build it.**
`names` first counted layer members and rule modules only, so a rule's
`from`, `to` or `rule` deleted as a line of its own changed neither count.
`names` now counts every name of a rule: one for each of its keys (`name`,
`rule`, `from`, `to`) and one for each module, plus the layer members as
before. A key deleted on its own therefore changes the count. Built.

The original entry follows.

**What.** Entry 10's decision is a count of the rules in
`guardrails-imports.json`, built at GR-15 as `importRuleCount` on the
stack: the length of the file's `forbidden` list. Two loosenings still add
no line and change no count:

- **Inside the import rules file:** a target taken out of a layer, or a
  module taken out of a rule's `modules`, when the list is written one name
  per line. (Written on one line, the edit is an added line and is
  flagged.)
- **In the runner's config:** a glob deleted from `mutate`, or an operator
  name deleted from a `mutation.operators` list, narrows what is mutated.
  The `tool-config-escape` rule for those keys reads added lines, as every
  such rule does.

**Cost.** Either is an edit only the main agent can make (both files are on
the fixer denylist), and a pull request shows it. Nothing at a local rung
or in CI names it.

**Recommendation.** Count names as well as rules: a second number on the
stack (`importNameCount`: every layer member and every rule's modules,
added up) closes the first, by the same mechanism and with no structural
diff. For the second, have `sanctions-check` print a stack whose `mutate`,
`mutateExclude` or `operators` differ from the merge base's, under its own
heading, as it prints a new grant: both versions of the config are already
parsed there.

**Meanwhile.** The branch counts `forbidden` only, as decided, and flags
added lines under the three runner keys.

## 22. A timed-out Swift mutant counts as killed, with no re-test — DECIDED, and built

**Decision (Owner, 2026-11-27): build the re-test now.** Each timed-out
Swift mutant is built and tested once more, alone, after the workers
finish. It is killed only if it times out again; otherwise its second
verdict stands, as the TypeScript gate has done since 0.18.

**Built.** After every worker has finished, the runner goes through them
one at a time and runs each timed-out mutant again in its own sandbox,
under the limit its baseline set. A second timeout stays `Timeout`; any
other second verdict replaces the first, with the reason the TypeScript
gate gives for its own re-test, so the report's reader says the same words
of both. The ledger row counts `retested` and `rescored`. Live: the
fixture's loop that never ends times out twice and stays killed.

The original entry follows.

**What.** The mutation runner (GR-15) gives a mutant whose tests run past
their limit the status `Timeout`, and the report's reader counts `Timeout`
as killed. The limit is the unmutated run's time, times 1.5, plus five
seconds. On a loaded machine a slow run that is not a hang would read as a
kill: a mutant the tests do not catch would pass the gate. The TypeScript
gate has the same status and, since 0.18, re-tests each timed-out mutant
alone before counting it killed (#202). The Swift runner does not.

**Why it is this way.** It was not chosen against the TypeScript gate. The
programme's paragraph for the loop says a test over time is `Timeout`, and
names no re-test; the runner was built to that paragraph.

**Cost of leaving it.** A false kill, which is the one outcome the plan's
tripwire treats as a defect on its first occurrence in a merged report.
How often depends on load; the lock keeps other mutation runs out but not
other builds. Not measured: the only runs so far are a nine-mutant fixture.

**Recommendation.** Re-test once, alone, as the TypeScript gate does: after
the workers finish, each `Timeout` is built and tested again with nothing
else running in the runner, and is killed only if it times out again;
otherwise its second verdict stands. Cost: about half a day; one more build
and test per timed-out mutant, up to the limit each (6.5 s on the fixture).

**Meanwhile.** A timed-out mutant counts as killed, and `swift-mutate` is
off unless a repository turns it on. **This is the first thing for the
owner to rule on before the runner gates a stack.**

## 23. A mutant whose build runs out of time is dropped, not failed — DECIDED, and built

**Decided (owner, 2026-11-29, relayed by the sprint coordinator): build it.**
A mutant whose build times out is built once more, alone, after the
workers finish, as a timed-out test run already is. If it times out again,
the gate fails on it, with a finding at the mutant's line that names the
limit. The only way past is a disable directive the owner approves.

**Built.** The runner's re-test pass (entry 22) now takes a mutant whose
build did not finish in `buildTimeoutMs` too, and builds and tests it again
in its own sandbox under the same limits. A build that finishes is scored
by its tests, with the re-test's reason; one that runs out of time again is
left `CompileError` by status (the nearest the schema has) with the reason
`swift build --build-tests did not finish in <limit> ms, even when built
alone`. A timed-out mutant whose build runs out of time when re-tested alone
gets the same: the ruling named only a build that timed out in the full run,
and this case was added on the lane rather than dropped silently, which is
the gap the entry closes. **Confirmed (owner, 2026-11-29, relayed by the
sprint coordinator):** it fails too. The analyzer knows that reason and reports
`swift-mutate/build-timeout`, an error at the mutant's line, quoting it,
naming `mutation.buildTimeoutMs`, and naming the directive
(`// guardrails-mutate:disable-next-line <operator> -- <why>` on the line
above), which the diff auditor reports as a `mutation-suppress` for the
owner to sanction; with it, the generator marks the mutant `Ignored` and it
is never built. The ledger row counts `rebuilt`, `rebuiltAgain` and
`buildTimeout` (no longer inside `compileError`); the summary line adds
"did not build in time", and a line says what building again came to.

The original entry follows.

**What.** The Swift mutation runner gives a mutant whose build does not
finish in `mutation.buildTimeoutMs` (default 120 s) the status
`CompileError`, the status of a mutant that does not compile, and such a
mutant is no part of the verdict. A build that is slow because the machine
is busy, or because the mutant is in a file everything imports, is dropped
the same way: never tested, never reported. A timed-out test run is run
again alone before it counts (entry 22); a timed-out build is not.

**Why it is this way.** GR-15's design chose it: a compiler that hangs has
shown nothing about the tests, so it must not count as a kill.

**Cost of leaving it.** A green gate over mutants nobody ran. How often
depends on load and on the package; the only runs so far are a nine-mutant
fixture. The other way in is closed: a lowered `buildTimeoutMs` is now a
`tool-config-escape`, and `sanctions-check` prints the change.

**Recommendation.** Build such a mutant once more, alone, after the
workers finish, as a timed-out test run is. If it runs out of time again,
fail the gate on it (a finding at the mutant's line that names the limit)
rather than drop it; a mutant that sends the type checker into the weeds is
then answered with a disable directive, which the owner approves. About
half a day; it changes the report's counts, the ledger's and the summary
line.

**Meanwhile (until the ruling).** Unchanged: `CompileError`, with the
reason saying the build did not finish.

## 24. The config rules now flag more than loosenings — DECIDED, and built

**Decided (owner, 2026-11-29, relayed by the sprint coordinator): keep
the strict rules, with one exemption.** In `guardrails.config.json`, an
added line under a Swift stack's `tools` whose value is an exact version
(a pin bump) passes unflagged. Everything else stays strict.

**Built.** The auditor leaves alone a line that is one pin and nothing
else, `"<tool>": "<major>.<minor>.<patch>"` with at most a comma after it,
standing directly inside the `tools` of a stack in the top-level `stacks`
whose `"pack": "swift"` is above it. An exact version is the shape the
config keeps as a pin and every pinned tool prints: three runs of ASCII
digits joined by dots. It must be written with no space or escape inside
the quotes, so the line means what it shows. Still findings: a range, a prefix, a
tag or a pre-release (`^0.66.0`, `0.66`, `v0.66.0`, `0.66.0-beta.1`),
`latest`, an empty string, a number, `null` or `false`, a padded or
escaped name or version, a second key on the line, the lines that open
or close `tools`, a pin in a stack of another pack or one whose `pack`
comes after its `tools`, and `mutate` as a tool's name. A pin taken out
adds no line: `sanctions-check` prints it as before. A pin moved to a
version that is not installed is not a loosening, since the run then
fails on the pin.

**What the line alone cannot show, and the ruling on it.** The auditor does
not check the tool's name: a pin renamed in one change (`swiftlint` deleted,
`swiftLint` added) would turn SwiftLint off with its added line passing.
**Decided (owner, 2026-11-29, relayed by the sprint coordinator): an
unknown tool key fails.** Built: the config parse refuses a key under a
Swift stack's `tools` that is not a tool a Swift stack pins (`PINNED_TOOLS`
in `packs/swift-stack-keys.ts`: ast-grep, periphery, swiftformat,
swiftlint, xcbeautify, xcodegen; the compiler holds `VERSION_ARGS` to the
same names). The refusal is a `stacks` warning, which every rung reports as
a `guardrails/stack-malformed` error, so a renamed or misspelled pin fails
loudly before any analyzer runs. Tested: a misspelling, `swiftLint`, a tool
the pack does not run, `jscpd` and `swift` (neither is a stack's pin), and
every known name still passing.

The original entry follows.

**What.** Closing the review's gaps, four `tool-config-escape` rules were
turned round: instead of a list of keys that loosen, every added line is a
finding unless it is one that can only tighten. A line that tightens is
then flagged like one that loosens, the cost accepted for the import rules
file in entry 10, now paid in more places:

- `.swiftlint.yml`: every added line but a rule name under `opt_in_rules`
  or `analyzer_rules`, and `strict: true`. A lower `line_length` or a new
  `custom_rules` entry needs approval.
- `.periphery.yml`, `sgconfig.yml` and every ast-grep rule file: every
  added line. A new ast-grep rule is approved line by line.
- `guardrails.config.json`: every added line inside `stacks`, a TypeScript
  stack's entry included. Moving a tool pin to a new version needs
  approval.

**Why.** Each list was short of what its tool reads (`strict: false`,
`only_rules`, `report_exclude`, a rule's `severity`, `requiredSettings: []`,
a time limit no mutant's build can meet), and a rule's own settings are
keyed by any rule's name, so the loosening keys cannot be listed.

**Cost.** More sanctions to ask for, each a config line the owner reads
once. `init`'s seed passes unflagged.

**Recommendation.** Keep them. If the pin bump proves too noisy, exempt a
line under `tools` whose value is an exact version: it is the one case
where the line alone says what it does.

**Meanwhile.** Built as described; the design doc's "Closing silent
passes" has each rule and its guess (39 to 46).
