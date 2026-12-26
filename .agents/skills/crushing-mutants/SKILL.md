---
name: crushing-mutants
description: Use when verify reports `stryker/survived`, `stryker/no-coverage` or any `swift-mutate/` violation, or when working through mutants from a mutation-testing run. Covers triaging the list, writing tests that actually kill mutants, recognising vacuous assertions, proving a mutant equivalent, and the approval flow for the rare exemption.
---

# Crushing mutants

A surviving mutant means **a test executes that line but does not assert its
behaviour**. Every other check in the pack inspects your _code_; this one
inspects your _tests_. Coverage cannot find these — the line ran. `expect-expect`
cannot — there was an assertion. It was just the wrong one.

Your job is to make the test observe the behaviour, not to make the report empty.

For a Swift package the rule ids start `swift-mutate/`: read
[Swift packages](#swift-packages-swift-mutate) first. The rest of this guide is
written for Stryker, and its advice on triage, hollow assertions and
equivalence holds for Swift too.

## Two rule ids, two different remedies

| Rule id               | What it means                                          | What to do                                                                                  |
| --------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `stryker/survived`    | A test **runs** the line but asserts nothing about it. | Strengthen an existing test so it observes the behaviour.                                   |
| `stryker/no-coverage` | **No test runs the line at all.**                      | Write a test that exercises it — then re-run, because survivors hide inside uncovered code. |

`no-coverage` is the **stricter** failure of the two, not the milder one. Stryker
does not execute these mutants (no covering test could fail them), so it reports
them by status rather than by outcome.

Do not treat a `no-coverage` mutant as equivalent. Equivalence is an argument
about behaviour under a test that _runs_ the code; you cannot make it about code
nothing has ever executed. Cover it first, then classify whatever survives.

Expect that to surface new work: covering a `no-coverage` region routinely turns
up genuine survivors that were invisible while the region was uncovered. That is
the point, not a setback.

**A file the project never declared in scope does not reach you as a mutant at
all.** The gate intersects the changed files with the positive globs in
`stryker.conf.json`'s `mutate` array, so a file outside every one of them is
reported once as `guardrails/stryker-out-of-scope` — a warning that does not
block — instead of as a wall of `no-coverage` mutants. If you are looking at
`no-coverage` violations, the project has claimed that file. Cover it; do not
reach for a negation to make it stop.

**A file whose mutation run was deferred is not a mutant either.** Stryker runs
under one machine-wide lock. When another checkout holds it, the stop and
commit rungs report `guardrails/mutation-deferred` — a warning naming who holds
the lock — and the file is mutation-tested at the next rung. There is nothing to
fix: do not retry the commit to force a run, and do not wait for the lock. Only
the push rung waits, and it blocks with `gave up waiting for the gate lock` if
the wait runs out; re-run the push to re-queue, and never use `--no-verify`.

The commit rung in an agent's hook also defers when **the hook runs out of
time**: its stryker run gets what is left of the hook deadline, and a run (or a
timeout re-test) that does not finish inside it is stopped, keeps what it
tested, and is reported as `guardrails/mutation-deferred` with `the hook ran out
of time`. This is not a mutant and not a fault in your tests. Do not retry the
commit to force it: git's own pre-commit hook, run from a terminal, has no
deadline and finishes the run, and the push rung measures it in any case. Do not
report the work done before that push has passed.

**A `Timeout` that is still in the report is a kill, at every rung.** Stryker
counts a mutant that hangs as detected, and the gate reports only `Survived`
and `NoCoverage`. Before it counts one, though, the gate re-tests it: each
`Timeout` the run just measured that no test is named as killing is run once
more, alone, in one extra stryker run. One that times out again stays killed.
One that finishes is scored as it finished, so a mutant that only timed out
because the machine was busy can come back as `stryker/survived`. Its message
then says it timed out in the full run but not alone: that is a real survivor,
and the fix is the usual one, a test that asserts what it changed. Do not
harden a loop because it timed out.

Three kinds of `Timeout` are not re-tested and stay kills: one a test is named
as killing, one stryker cut off at its hit limit (`statusReason: "Hit limit
reached …"` — load cannot cause that), and one reused from the cache or a
seed. If a re-test cannot run (the lock was busy, stryker crashed), the
timeouts stay kills and the progress line says so.

## `stryker/timeout-unexamined`: a timeout nobody measured

On a warm run, at most `mutationTimeouts.retestLimit` (default 10) timeouts
are re-tested. Every other one that would have been is **not** a kill: it is
reported as `stryker/timeout-unexamined` at the mutant's line, and its message
names the limit. Nobody has measured whether that mutant hangs or the machine
was slow, so it counts as not killed until someone does. It blocks at the push
and ci rungs; at commit and stop it is a warning.

A cold push, ci or verify run (one that reused fewer verdicts from the cache
than it measured, as after a rebase, a dependency bump or a test edit)
re-tests every timeout, and the limit does not apply. So at push this finding
comes from a warm run, where the limit bounds the cost of a re-test.

There are two honest ways out:

- **Kill it with a test**, as you would a survivor: a test that asserts what
  the mutant changed fails on it, quickly, instead of waiting for it to hang.
  This is the only way out a fixer has.
- **Measure it.** Re-run the push rung: the gate keeps no unexamined timeout in
  its cache, so each run measures them again and re-tests up to the limit more.
  Or raise `mutationTimeouts.retestLimit`, or run
  `npx --no-install guardrails-core gate --mode=push --retest-all` once,
  which re-tests every one, the cache's own timeouts included.

Never harden a loop just because it timed out, and never reshape code until
stryker stops timing out on it: the finding goes away and nothing about the
tests has changed. It is not an equivalent mutant either; it is unmeasured, so
there is no argument for a sanction to rest on.

## When stryker will not start at all

`guardrails/stryker-dry-run-failed` is not a mutation finding and not a
misconfiguration. It means one or more tests failed in stryker's **initial**
run, before a single mutant was tested — so the suite is red on its own terms
and there is no mutation verdict to act on.

Run the suite directly; it reproduces the failure far faster than stryker will.
The violation names the failing tests. Re-running is also a legitimate first
response here, and only here: a dry run is the one analyzer failure where a
flaky test, rather than a defect, is a common cause.

## The loop

1. **Clear the last report, then scope the run to the files you are working on.**
   A whole-repo run is minutes; a few files is seconds.

   ```sh
   rm -rf reports/mutation
   node ./node_modules/guardrails-core/dist/cli.mjs lock -- \
     npx stryker run --mutate "src/a.ts,src/b.ts" --reporters json
   ```

   then read `reports/mutation/mutation.json`.

   **`npx --no-install guardrails-core lock -- <command>` runs a command under
   the machine-wide gate lock**, the one every gate's stryker run takes, so
   your run and theirs take turns instead of thrashing the machine together. A
   gate queued behind it names your run, and it is logged to the run log. Do
   not take the lock with `lockf` or `flock` yourself: that holder reads to
   every gate as "another checkout".
   It waits for the lock as long as a push does (`--timeout=<seconds>` to
   change that, `0` to try once) and exits 75 if the wait runs out. Run a
   wait that long in the background.

   **Once it holds the lock, the run is capped**: at three times the median
   of the same command's last successful holds, never under 20 minutes, and
   at 60 minutes for a command with fewer than three. A run past its cap is
   stopped and exits 124. A whole-repo run that is legitimately longer than
   that needs `--max-hold=<seconds>` (or `mutationLock.maxHoldSeconds`); a
   scoped run like the one above never comes near it.

   **`--mutate` takes a comma-separated file list**, not just one path. On a
   real paydown that is the difference between ~30 seconds and 20-odd minutes,
   and it is not obvious from the flag's name.

   **The `rm -rf` is not housekeeping — do it first, every time.** Stryker's
   report path is fixed, gitignored and persists across runs, and a hand-rolled
   `npx stryker run` does not clear it. The gate's own invocation deletes the
   report before it runs for exactly this reason; your invocation has no such
   protection. So if your scoped run crashes, is killed, or never reaches its
   reporter, `reports/mutation/mutation.json` still holds **the previous run's**
   results — a wider file set, quoting source you have since edited — and
   nothing marks it as stale. An hour spent killing mutants that no longer
   exist is the normal outcome.

   A second, quieter version of the same trap: the gate passes `--incremental`
   on every run, so `reports/stryker-incremental.json` exists even in a repo
   that never set `incremental` itself. If your `stryker.conf.json` _does_ set
   `incremental: true`, your hand-rolled run will read that cache and merge
   verdicts from a different file set into your report. Delete it too when a
   scoped run's results look wider than the scope you asked for.

2. **Classify every survivor** as killable or equivalent (below). Most are
   killable. Expect roughly **1 in 5** to be equivalent — if you are proving
   equivalence far more often than that, you are giving up too early.
3. **Kill the killable ones**, re-run, repeat until zero.
4. **Only then** consider an exemption for what is left.

Delete `reports/` and `.stryker-tmp/` when you are done, too — but the run that
matters is the one you cleared _before_.

## Is it killable or equivalent?

**Killable**: some input distinguishes the mutant from the original. Find that
input; write the test.

**Equivalent**: _no possible input_ distinguishes them, so no test can exist. The
bar is a proof, not a failure to think of one. If you cannot state the argument
in one or two sentences, it is not equivalent — you have not found the input yet.

Families that recur (all genuinely equivalent):

- **A redundant guard half.** `typeof x === 'object' &&` in front of a check that
  already rejects primitives; `typeof x === 'number' &&` in front of
  `Number.isFinite` (which does not coerce). The second half does the work.
- **A catch that falls through to the same result.** Emptying `catch { return [] }`
  leaves the variable undefined, which the next guard rejects, returning `[]`
  anyway.
- **State reset immediately after.** Skipping a branch that adjusts a counter,
  when the next iteration unconditionally reassigns it.
- **Optional chaining behind a type guard.** `re.test(s)` on the line above
  guarantees `re.exec(s)` is non-null, so `?.` can never short-circuit — and it
  usually cannot be deleted either, because the type is `T | null`.
- **A placeholder in a container that is only probed by exact key.** Replacing
  `[]` with junk changes nothing if every lookup uses a real key.

## The trap: assertions that pass for the wrong reason

This is the most common reason a mutant survives a test that _looks_ thorough.

**Work done at describe level.** A value computed in a `describe` body runs
while the file is collected, not inside a test. If the mutant makes it throw,
vitest reports a file error, and stryker's runner counts no failed test: the
mutant survives though the suite is red. Compute it inside each `it`, or in a
`beforeEach`, so the throw fails a test.

**Guards that fail open.** If a parser returns `[]` for malformed input, then
`expect(parse(garbage)).toEqual([])` passes even when the guard is entirely
broken — because the _happy path also produces `[]`_ for that input. The mutant
survives because your assertion cannot tell the two apart.

> **Pair the bad input with a good one.** Put a valid item alongside the malformed
> one and assert `[]`. Now a wrongly-_accepting_ guard emits the valid item and
> the assertion fails. That single change killed 37 survivors in one adapter.

**Filters that swallow the evidence.** `expect(result.filter(r => r.tool === 'x'))
.toEqual([])` passes when a mutant returns junk that has no `.tool` — the filter
drops it. Assert the shape too: `expect(result.every(r => Object.hasOwn(r, 'ruleId')))`.

**Fixtures too fresh, too small, too tidy.** A TTL test whose "recent" fixture is
milliseconds old passes under a mutant that shrinks the TTL to milliseconds. Give
fixtures a realistic magnitude: a day old, two spaces, a multi-digit number, a
path with an interior segment that looks like the prefix you strip.

**Always include a positive control.** For every "this must NOT be flagged" test,
add a sibling "this MUST be flagged". A whole suite of negative assertions passes
trivially if the code under test never fires at all.

## Writing the killing test

Read the mutant's `replacement` — it tells you exactly what to defeat.

- **Anchors (`^`, `$`) removed** → an input that matches in the middle but not at
  the end: `a.ts.bak` for `/\.tsx?$/`, `run-bash` for `/^bash$/`.
- **`\s+` → `\s`** → two spaces. `foo as  any`.
- **`&&` → `||`, or a clause → `true`** → an input that violates _exactly one_
  clause, so the guard's verdict hinges on the mutated one.
- **A method call dropped** (`.trim()`, `.filter(...)`) → input where that call
  matters: trailing whitespace, a mixed-type array.
- **An argv or options object emptied** → assert the exact argv and `cwd`.
- **A `return []` replaced with junk** → assert the elements' shape, not just
  emptiness.

## First: can the equivalence be removed instead of suppressed?

**Before proving a mutant equivalent, try to delete it.** An equivalent mutant
is usually not a fact about the logic — it is a fact about the code's SHAPE, and
a shape can be changed. A mutant that no longer exists costs nothing; a mutant
suppressed costs a directive, a `sanctionedSuppressions` entry, and a reviewer's
attention for as long as the line lives.

This is for the **main agent**. A fixer subagent cannot do it: the restructure is
outside the scope-lock, and is often in a different file from the manifest's.
When a fixer escalates an equivalence claim, this is the first thing to try —
three such escalations in one milestone were all dissolved this way rather than
granted.

Three shapes that recur, all observed in this repo:

- **A redundant guard the COMPILER wanted, not the runtime.**
  `typeof value === 'string' && NAMES.has(value)` where `NAMES` is a
  `ReadonlySet<string>`: `Set.prototype.has` compares with SameValueZero and
  never coerces, so the `typeof` half can never change an answer, and nothing
  distinguishes it from `true &&`. Widening the set to `ReadonlySet<unknown>`
  lets the guard go, and the mutant with it.
- **A conditional spread whose absent case is indistinguishable.**
  `...(options.x && { x: options.x })` is equivalent whenever the reader treats
  a missing key and an `undefined` value the same (`options.x ?? {}` does).
  Declare the field `x?: T | undefined` and pass `x: options.x` straight
  through.
- **A control-flow statement that is already the default.** `continue` as the
  last statement of a loop body, `return undefined` at the end of a function:
  an emptied block behaves identically. Restructure so the statement does
  something — move a `return` out of the `try` so `continue` skips a real
  statement — and the mutant becomes killable by a test worth having.

If none of these apply and the equivalence is genuinely in the logic, continue
below.

## When it really is equivalent

1. **Write the argument down at the site**, as a comment, in terms of what makes
   the two indistinguishable. The next reader must be able to check your proof.
2. **Use a mutator-scoped directive**, never a blanket one:
   `// Stryker disable next-line ConditionalExpression` — not `disable next-line`.
   A blanket disable silently discards the real coverage on that line.

   But scoped is **not** precise. Directives match by **mutator name and line**,
   not by sub-expression, so on a compound condition every clause shares a start
   line with the whole chain and one directive silences all of them. Measured on
   a real file: suppressing 4 equivalent mutants silenced 19, taking 15
   genuinely-killed ones as collateral. **The remedy is to reorder the `&&`/`||`
   chain so the equivalent clause is not leftmost**, putting it on its own line.
   Check the reorder preserves short-circuit safety — it does when the null check
   still precedes every property access, since `typeof` never dereferences.

3. **Placement is fussy.** `disable next-line` only attaches to a comment that
   leads a statement. It will not attach from the end of a previous block (above
   a `} else if`, or above a `} catch {`). Use a
   `// Stryker disable X` … `// Stryker restore X` range there, or restructure so
   the directive has a statement to lead.

   A **`restore` only binds if a statement follows it.** One placed after a
   `return` never attaches, and its `disable` then silently runs to **end of
   file**. That exact bug hid 21 mutants across four functions in one file while
   the report read zero survivors. Prefer `disable next-line` over a range; where
   a range is unavoidable, put the `restore` before a real statement. Prettier
   also collapses a `}` / `catch {` pair and relocates a comment placed there,
   defeating the directive — such sites need `// prettier-ignore`.

   Both halves of this are now **mechanically checked**: `sanctions-check` fails
   when a granted region `disable` has no `restore` covering it (reporting the
   range it really covers, to end of file), and when a `restore` is followed by
   `}` / `else` / `catch` / end-of-file rather than a statement. The check exists
   because the site is correct when written and wrong later — the formatter moves
   the comment, or an edit moves the statement — so review is not the moment that
   catches it.

4. **Verify the directive took effect, and measure its collateral.** Re-run and
   confirm the mutant moved to `Ignored` rather than staying `Survived` — a
   directive that silently failed to attach is easy to miss. Then check what
   _else_ moved: record per-file `Ignored` and `Killed` before and after.
   `Ignored` must rise by exactly the number you intended, and `Killed` must not
   drop. Losing real coverage to silence an equivalent mutant is a worse trade
   than leaving the mutant.

## Swift packages: `swift-mutate`

The Swift pack has a runner of its own, not Stryker. It builds and tests the
package once per mutant.

| Rule id                        | What it means                                                      | What to do                                                                                   |
| ------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `swift-mutate/survived`        | Every test passed with the mutant in place.                        | Write or strengthen a test. First check that one runs the line at all.                       |
| `swift-mutate/baseline-failed` | The package did not build, or its tests failed, before any mutant. | Fix the build or the tests: run `swift build --build-tests`, then `swift test`. No verdicts. |
| `swift-mutate/build-timeout`   | The mutant's build ran out of time twice, so no test ran on it.    | If the machine was busy, run the gate again. Otherwise it is the owner's to decide (below).  |

**There is no `no-coverage` for Swift.** The runner has no coverage data, so a
mutant on a line no test runs is reported as `swift-mutate/survived`, and its
message still says a test executes the line. Do not take that as given: find
the test that calls the code. If there is none, write one before you think
about equivalence.

A mutant that does not compile is dropped, and one that times out is run again
alone and counts as killed only if it times out again.

### The operators

The finding names the operator. What each one does, and what kills it:

| Operator                | The mutant                                                                      | A test that kills it                                                      |
| ----------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `RelationalBoundary`    | `<` ↔ `<=`, `>` ↔ `>=`                                                          | The value **exactly on** the boundary.                                    |
| `RelationalNegation`    | `<` ↔ `>=`, `>` ↔ `<=`                                                          | A value on either side.                                                   |
| `EqualityOperator`      | `==` ↔ `!=`, `===` ↔ `!==`                                                      | One equal pair and one unequal pair.                                      |
| `LogicalOperator`       | `&&` ↔ `\|\|`                                                                   | An input where exactly one side is true.                                  |
| `ConditionalExpression` | An `if`, `while` or ternary condition becomes `true`, then `false`              | An input for each branch, with results that differ.                       |
| `GuardNegation`         | A `guard` condition is negated                                                  | One input that passes the guard and one that leaves by it.                |
| `BooleanLiteral`        | `true` ↔ `false`; a prefix `!` removed                                          | An assertion on what the flag changes.                                    |
| `IntegerLiteral`        | A number one higher (`1` becomes `0`)                                           | The exact result, or the inputs either side of a limit.                   |
| `StringLiteral`         | A string emptied; an empty one filled                                           | The exact text.                                                           |
| `ArithmeticOperator`    | `+` ↔ `-`, `*` ↔ `/`, `%` to `*`                                                | Operands other than 0 and 1, and the exact result.                        |
| `AssignmentOperator`    | `+=` ↔ `-=`, `*=` ↔ `/=`                                                        | The same.                                                                 |
| `UnaryOperator`         | A prefix `-` removed                                                            | A non-zero value, with its sign asserted.                                 |
| `BlockStatement`        | A function's body emptied, or made to return `0`, `""`, `false`, `nil`…         | The effect it has, or a result that is not that plain value.              |
| `NilCoalescing`         | `a ?? b` becomes `b`                                                            | A non-`nil` `a` that differs from `b`.                                    |
| `OptionalChain`         | `a?.b` becomes `a!.b`                                                           | A `nil` `a`: the mutant crashes, which is a kill.                         |
| `IsEmptyNegation`       | `x.isEmpty` becomes `!x.isEmpty`                                                | One empty and one non-empty collection.                                   |
| `MethodSwap`            | `min` ↔ `max`, `first` ↔ `last`, `prefix` ↔ `suffix`, `allSatisfy` ↔ `contains` | Two or more **different** elements; for the predicates, a mix of matches. |

### Swift Testing idioms

**A boundary: one case per side, and the value itself.** Arguments keep it to
one test. `zip` pairs them; two bare collections would run every combination.

```swift
@Test(arguments: zip([999, 1000, 1001], ["bronze", "gold", "gold"]))
func tierAtTheBoundary(spend: Int, expected: String) {
    #expect(tier(spend) == expected)
}
```

`zip` stops at the shorter list without a word, so a missing expectation is a
missing case. An array of tuples cannot lose one.

**A constant: write the number in the test.** `#expect(retryLimit == 3)` or,
better, a test of the third and fourth attempt. An expectation computed from
the constant under test moves with the mutant and never fails.

**An error: name it.** `#expect(throws: ParseError.empty) { try parse("") }`
fails when another case is thrown. `#expect(throws: (any Error).self)` does
not, so the mutant that takes the wrong path survives.

**An optional: unwrap with `#require`.** `let first = try #require(rows.first)`
fails the test on `nil`. An `if let` around the assertions skips them.

**A call that must happen: `confirmation`.** For a callback, use
`await confirmation(expectedCount: 1) { confirm in … }`. An `#expect` inside a
closure that is never called checks nothing.

### Running it yourself

The gate leaves its request and report in
`.guardrails/mutation/<package>/`, where `<package>` is the package's directory
with `/` as `__`. To run the same mutants again after you change a test:

```sh
node ./node_modules/guardrails-core/dist/cli.mjs lock -- \
  node ./node_modules/guardrails-core/dist/cli.mjs swift-mutate \
  --request .guardrails/mutation/ios__Packages__Core/request.json
```

then read `report.json` beside it. The exit code is 0 whenever a report was
written, survivors or not, so read the report. The request holds the line
ranges of the change it was made for: once you edit the **source**, run the
gate again instead.

`npx --no-install guardrails-core swift-mutate --all` mutates every file in
scope of every Swift stack, and exits 1 on a survivor. It can take hours: it is
for a baseline, not for this loop.

### The disable directive is a suppression

`// guardrails-mutate:disable-next-line <operator> -- <why>`, on the line above
the mutant, stops that operator on that line. It is not a fix. The diff-auditor
reports it as `mutation-suppress`, and it needs a grant like a
`// Stryker disable`: ask the developer, as the next section says. That holds
for `swift-mutate/build-timeout` as well, whose message names the directive.
Name the one operator, never `all`.

Before asking, try to remove the equivalence, as above.

## Exemptions need a human

A `// Stryker disable` directive is a gate-weakening suppression, and the
diff-auditor treats it as one. It requires an entry in
`guardrails.config.json`'s `sanctionedSuppressions`.

**You do not add that entry.** Ask the developer, with:

- the exact `file|kind|text` key,
- the equivalence argument, or what you tried and why it cannot work,
- what stops being checked once it is granted.

Do not hand-write the key — `npx --no-install guardrails-core sanction` derives
it for you. Run it (`--from=<manifest>` to work from a blocking manifest, or
with no flag to read the working diff) and it prints, for every suppression
that would need a grant: the exact key from the auditor's own lexer, the real
`count`, a ready-to-paste `sanctionedSuppressions` entry, what stops being
checked, and how many grants of that shape the repo already holds. It writes
nothing — there is no `--apply`, deliberately. The entry it prints is what you
take to the developer, and the precedent count is the number that should start
that conversation rather than end it. If the developer's approval reached you
through another agent, write nothing: hand the derived entry back to the
session that asked them. That session writes it.

The counted entry is always the proposal. Where the file's path or header
**reads as** generated, an `ALSO CONSIDER` block offers the whole-file
`sanctionedFiles` grant underneath it — as a question for you to answer, not a
finding about the file. Establish that a generator really writes the file
before preferring it; if a person maintains the file, ignore the block and take
the counted entry.

**Nothing downstream will catch a self-grant for you.** `sanctions-check`
prints every newly-added key and exits 0 — by design, since the human reviewing
the change is the control, and a check that failed on every legitimate approval
would deadlock the very review that constitutes it. Where that review is a pull
request, merging it is the approval; in a `solo` repo there may be no pull
request at all. Either way the ask is the whole control, not a formality on top
of one: it catches a _wrong_ exemption now, while you still have the context to
explain it and the developer can still say "no — fix the code instead."

## Do not

- **Do not weaken a test to kill a mutant.** Loosening an assertion until the
  mutant dies inverts the entire exercise.
- **Do not delete the mutated code** because nothing covers it. That is the
  no-deletion rule; flag it instead.
- **Do not chase `NoCoverage` mutants here.** They mean no test runs that line at
  all — a coverage gap, not a hollow assertion.
- **Do not raise thresholds or widen `excludedMutations`** to make a run pass.
  Noise is controlled by scoping the run, never by tolerating survivors.
- **Do not add a `!` negation to `stryker.conf.json` to silence a file the gate
  is asking you to cover.** That array is the project's ratchet — a negation
  removes the file from `npm run mutate` and from CI too, and says "this cannot
  be tested" where you meant "this was blocking me". Negate a file only when
  the first claim is the true one, and say why where a reviewer will read it.
