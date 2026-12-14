# Plan: #364 — the capability lock allows a fixer's absolute line for a sibling worktree

Base: origin/main @ 3a020f5 (after #349 merged as #376). Issue: #364 (developer,
2026-12-13: release blocker, fix before the next release). One PR.

## Root cause

A lane is a subagent. The session's root launched it in the main checkout, and
it works in a **sibling** linked worktree (`../gr-<n>`). Claude Code resets a
subagent's cwd to the session's directory on every call, so every hook payload
from the lane, and from the fixer it spawns, has `cwd` = the main checkout.
The lane commits with `cd ../gr-<n> && git commit`. The commit gate correctly
gates the worktree (`writeRepoRoot`), writes `<sid>-commit.last.json` and a
lease into the worktree's `.guardrails/state/`, and blocks with a pointer.

The fixer then runs the pointer's `fixer-check` line. Both hooks that see a
Claude `Bash` call ask `capabilityDenial` (`cli-core.ts:2765`). That function is
called from scope-check (`cli-core.ts:2928`) and from the commit gate's
PreToolUse hook (`didDenyLockedCapability`, `cli-core.ts:1487`). Both build
their scope with `callScope` (`cli-core.ts:2840`):

1. The roots are `[findGitRoot(payload cwd)]`, which is the main checkout. A
   `Bash` call names no file, so `targetRoots` adds nothing.
2. `collectSessionScope` (`scope.ts:399`) finds no open loop of the session in
   the main checkout. `checkLines` and `absoluteCheckLines` (`scope.ts:421`,
   `:426`) are therefore empty, and `isCheckLineCall` (`cli-core.ts:2819`) is
   false.
3. `isUnallowedCheckLine` (`cli-core.ts:2863`) is true, so `callScope` widens
   through `namedWorktrees` (`cli-core.ts:2879`). That function admits only two
   kinds of candidate:
   - worktrees **nested** in the main checkout, from `git worktree list`.
     `parseNestedWorktrees` drops every worktree outside `${root}/`
     (`verify/git.ts:344`), so a sibling never appears;
   - the session's **edited-worktrees record** (#334). Only a Claude Code
     _main thread's_ Edit/Write writes that record: `recordSessionEdits`
     (`cli-core.ts:642`) goes through `claudeSessionRoot`, which is
     `undefined` whenever `agent_id` is present (`cli-core.ts:694`). A lane is
     a subagent, so its worktree is never recorded.
4. No candidate survives, so the line is denied with `Fixer capability-lock…`.
   The denial names no allowed line, because `capabilityReason` lists only
   `scope.checkLines` (`cli-core.ts:2913`), and those are empty.

The behaviour is pinned today: `cli-core.test.ts:13514`, "denies it, and
records a capability refusal, when it is not [recorded]", runs a real linked
sibling worktree with an open loop of the session. It passes on this base.

**Why the commit then says "still working".** The fixer's Edit calls name files
in the sibling, so `targetRoots` brings the sibling into scope. On those calls
`isConfinedCaller` (`cli-core.ts:2700`) stamps `lastSeenAt` on the sibling's
lease (`recordFixerHeartbeat`, `cli-core.ts:2674`). The report would come from
the same function, called with `isReport = isCheckLineCall(...)`, but only on a
call the lock allowed. On the denied line call, `scope.active` is false
(`cli-core.ts:2953`), so nothing is stamped: there is neither a heartbeat nor a
report. The lease reads as working (`isFixerSeenWorking`, `state.ts:506`) for
`FIXER_IDLE_MS` (5 min) after the fixer's last edit. The lane's retry then
gets `stillWorkingPointer` (`cli-core.ts:956`).

### Does #349 (#376) change the failure?

It changes which line the fixer is given. It does not change whether that line
is allowed.

- **Before #349**, a line-level fixer got the relative line
  `… fixer-check .guardrails/state/<sid>-commit.last.json`. Run from the main
  checkout, that line was wrong twice. The lock compared it against the main
  checkout's lines, of which there were none. And, had it been allowed, it
  would have checked the main checkout's stale manifest or a missing one.
  `namedWorktrees` compares only absolute lines, so the widening could never
  rescue a relative line. This was the #353 lane's diagnosis, and it was right
  for that lane.
- **After #349**, `isTargetElsewhere` (`cli-core.ts:1832`) compares the lane's
  payload `cwd` (the main checkout) with the gated worktree. They differ, so
  the pointer names the manifest by its absolute path and passes on the
  absolute line. That line is correct, but for a **sibling** worktree it is
  denied for the same reason the refactorer's absolute line already was. The
  #317 and #279 lanes saw this: their worktrees `gr-317` and `gr-dep-279` are
  siblings. #349's own test of this case, "lets %s allow the line-level
  fixer's absolute line from the parent", covers only a **nested** worktree,
  which `git worktree list` admits.

So after #349 the two reports are one bug. Every lane in a sibling worktree has
its fixer's line denied, whichever fixer it is. A lane in a nested worktree
(`.claude/worktrees/*`, `isolation: "worktree"`) is unaffected.

## Decisions

1. **The line nominates its own checkout.** `namedWorktrees` gains a third
   candidate: the checkout that holds the manifest the line names. All three
   of these must hold:
   - the line parses as `fixer-check <absolute path>` (`parseFixerCommand`);
   - the path is `<checkout>/.guardrails/state/<id>.last.json`. This is read
     by inverting `manifestFile(stateDirectory(root), id)`, not with
     `findGitRoot`, so it names exactly one checkout;
   - that checkout is a linked worktree of **the caller's repository**: its
     `.git` file names a gitdir whose `commondir` is the caller's shared git
     directory, and it is not the caller's own checkout. This is the same
     filesystem-only test #334 uses (`otherWorktree`, `session-worktrees.ts`),
     and it spawns no git.

   The existing filter still applies to the candidate, unchanged: it must hold
   an open loop **of this session** whose absolute line is **strictly equal**
   to the command. So the nomination grants nothing by itself.

2. **What a confined fixer may run does not widen.** It is still one exact
   `fixer-check` line, for an open manifest of its own session. The only change
   is which checkouts can hold that manifest: a same-repository linked worktree
   now counts wherever it sits, not only when nested or recorded. The other
   limits stay closed: a line for another repository's checkout, for another
   session's manifest, for a closed loop, or with any other spelling is still
   denied.
3. **The candidate is used as the line spells it.** The scope root for the
   nominated checkout is the path as the line wrote it, not its realpath.
   `absoluteCheckLines` is built from `path.resolve(root)`, so a realpath root
   would turn the strict-equality check into a denial whenever the printed path
   goes through a symlink (on macOS, `/var` is `/private/var`). The realpath is
   used only for the same-repository comparison.
4. **The report follows without a change of its own.** `scopeCheckCommand`
   already passes `callScope`'s widened roots to `isConfinedCaller`, so an
   allowed line marks the sibling's lease `isReported`. Step 3 tests this
   explicitly, because it is the consequence the lanes reported.
5. **#334's pin is rewritten, not deleted.** The test "denied when not
   recorded" becomes "allowed when not recorded, because the line names a
   same-repository worktree". New tests pin the cases that must still be
   denied. #334 required the record to act as a nominator. This plan makes the
   line itself the nominator, and the open-loop check is the grant in both
   cases. See Open question 1.
6. **No prompt, template or agent change.** The fixer prompts already say an
   absolute manifest path names its checkout (#334, #349). `.github/agents/`
   and `.codex/agents/` do not change.

### Alternatives considered

- **B. Have the commit gate record the worktree.** When the gate prints an
  absolute pointer, it would record "session S has a loop in worktree W" at
  the payload cwd's checkout, and `namedWorktrees` would read that record. The
  nomination would then come only from guardrails' own write. The cost is a
  new state file in another checkout, written from a tool-scoped rung, with
  its own cleanup. It also fails for the delegated run: that run's payload
  `cwd` has been rewritten to the target, so the gate never learns the
  original cwd. And it adds no safety over decision 1, because the open loop
  of this session can only exist because this session's gate wrote it.
  Rejected.
- **C. Let subagent edits write #334's record.** That record also decides which
  checkouts the root's Stop gate checks (`stopCheckouts`). Lanes' worktrees
  would then be gated at the root's Stop, which is the dialed.run
  orchestrator problem #175 fixed. The record would also still miss Bash-only
  edits. Rejected.
- **D. Admit any absolute line whose manifest is an open loop of the session,
  wherever it is.** This is simpler, but a call with no session id selects
  "the one open manifest" (`selectManifests`, `scope.ts:189`), so any checkout
  on disk could qualify. The same-repository test costs nothing and closes
  that gap. Rejected.
- **E. Run the line from the worktree** (`cd <wt> && …`). The fixer-command
  lexer denies `&&` by design (#319), and a subagent's cwd does not persist
  anyway. Rejected.

## Steps

Each step is TDD: write the failing test first, then the code. A step is done
when its tests pass and `guardrails verify` is green.

1. **`isLinkedWorktreeOf(candidate, root)` in `session-worktrees.ts`.** It is
   exported and filesystem-only, built from the existing `sharedGitDirectory`
   and `otherWorktree`. Tests go in `test/session-worktrees.test.ts` and use
   `linkWorktree`. It returns true for:
   - a sibling linked worktree of `root`;
   - a nested one;
   - a sibling when `root` is itself a linked worktree.

   It returns false for:
   - `root` itself, including `root` reached through a symlink;
   - a checkout with its own `.git` directory (another repository);
   - a linked worktree of another repository;
   - a `.git` file whose `gitdir:` is missing;
   - a path that does not exist.

   **Done:** those tests pass. `recordEditedWorktrees` and
   `liveEditedWorktrees` are untouched, and their tests stay green.

2. **`manifestCheckout(manifestPath)` in `state-store.ts`.** It is the inverse
   of `manifestFile(stateDirectory(root), id)`: it returns the checkout for
   `<root>/.guardrails/state/<id>.last.json` and `undefined` otherwise. Tests
   go in `test/state-store.test.ts`:
   - it round-trips `manifestFile(stateDirectory(root), 'sid-commit')`;
   - it returns `undefined` for a relative path;
   - it returns `undefined` for `/x/y.last.json` (not in a state directory);
   - it returns `undefined` for `<root>/.guardrails/other/sid.last.json`;
   - it returns `undefined` for a non-manifest suffix.

   **Done:** those tests pass.

3. **`namedWorktrees` nominates the line's checkout.** This is the fix.
   Write every test below first. Each one is red on this base. Add the tests
   in `cli-core.test.ts`, in the describe at `:13481`, renamed to "a fixer
   runs the absolute check line of a sibling worktree (#334, #364)". The
   sibling is a real linked worktree (`adoptedWorktree`), and the hooks run
   with `cwd: root` and a fixer identity, through `HOOKS` (scope-check and the
   commit gate's hook).
   - **The reproduction (the issue, end to end).** A lane commits into the
     sibling from the root: subagent identity, `cwd: root`, command
     `cd <sibling> && git commit -m x`, with `eslintOnly(sibling)` and the
     sibling's install as `selfPath`, modelled on `nestedCommitReason`. Assert:
     - the pointer names the sibling's manifest absolutely, and passes the
       absolute line on (this is #349's behaviour, pinned for a sibling);
     - both hooks allow that line for the `guardrail-fixer` identity;
     - the sibling's lease is then `isReported: true`, and `isWaitHonoured`
       is false for it.
   - **The same, for the refactorer**, which is the #279 and #317 shape:
     `fallow/code-duplication`, `REFACTORER` identity.
   - **The rewritten #334 pin:** the unrecorded sibling's line is allowed.
     The recorded-sibling test stays as it is.
   - **Spelling:** a line that reaches the sibling through a symlink is
     allowed as printed. This catches an implementation that roots the
     nomination at the realpath (decision 3).
   - **Only the named worktree joins:** with two sibling lanes of the session,
     each with a lease, the line for one marks only that one reported. This
     mirrors the nested test at `:13690`.

   The following cases are denied today and must stay denied. Add them in the
   same red phase. Each one asserts `isLockDenial` and a `capability` row:
   - another session's manifest (`other-commit`) in the sibling;
   - the sibling's loop closed (no `.pre-fix.json`);
   - a checkout of **another repository** (its own `.git` directory) holding
     an open `sid-commit` loop, named by an absolute line;
   - the relative line, run from the root;
   - the absolute line with anything appended, such as ` && echo hi`.

   Then implement it. In `namedWorktrees`, add the line's checkout as a
   candidate when `manifestCheckout(arguments[0])` is defined and
   `isLinkedWorktreeOf(checkout, repoRoot)` holds, then let the existing
   `absoluteCheckLines` filter decide. Update the docstrings of
   `namedWorktrees`, `callScope` and `SessionScope.absoluteCheckLines` (which
   still says nested only), and add `#364` beside decision 11.

   **Done:**
   - every test above passes;
   - the nested-worktree tests (`:13524` onward) and the #349 tests
     (`:13898` onward) are unchanged and green;
   - no new git spawn: a sibling line triggers the same single
     `git worktree list` call it does today, and nothing else.

4. **Docs.**
   - `guardrails-core/upgrades/unreleased.md`, under "Behaviour that changed":
     a fixer's absolute `fixer-check` line for a linked worktree of the same
     repository is allowed wherever that worktree sits. A lane working in a
     sibling worktree now gets its check run, its lease reported, and no
     5-minute "still working" refusal (#364).
   - `docs/live-loop-verification.md` §8: add the live check below as a bullet,
     "A lane's fixer reports from a sibling worktree (#364)".
   - `plan.md` → "Roadmap: fixer-loop hardening": one line recording the
     finding. A nominator built only from main-thread edits missed subagent
     lanes, and the test that pinned the denial was itself the reproduction.

   **Done:** the docs build/lint is green, and `git diff -- .github/agents`
   is empty after `npm run build`.

## Live check (developer, after merge or from this branch)

Hooks load at session start, and the hook that decides is the one installed
in the **session's** checkout. Run this in a fresh session whose root checkout
has the fix built: either `gr-364` before merge, or the main checkout after
merge, where husky's post-merge rebuilds `dist/`.

1. From that root, create a sibling worktree, then install it:
   `git worktree add ../gr-364-live -b live/364 origin/main`, then
   `cd ../gr-364-live && npm install`.
2. In the session, spawn a lane subagent. Do **not** use
   `isolation: "worktree"`, because that makes a nested worktree. Tell it to
   work only in `../gr-364-live` by absolute path, to add
   `export const oops = (value: any): unknown => value;` to a file under
   `guardrails-core/src/`, and to commit with `cd <abs>/gr-364-live && git add
-A && git commit -m live`.
3. **Expected:** the commit is denied with a pointer that says `Written to
<abs>/gr-364-live/.guardrails/state/<sid>-commit.last.json`, and the
   passed line is absolute.
4. The lane spawns the named fixer with that path and line. **Expected:**
   - the fixer's line runs and prints `guardrails fixer-check: ran …`;
   - the session root's `.guardrails/state/refusals.jsonl` gains **no**
     `capability` row for it;
   - `../gr-364-live/.guardrails/state/leases.json` shows `"isReported": true`
     on the lease.
5. The lane commits again straight after the fixer reports. **Expected:** the
   commit is gated normally, and is **not** refused with "… is still working
   on it".
6. Control: the fixer also tries `ls`, which is still denied with
   `Fixer capability-lock…`.

Then record the run in `docs/live-loop-verification.md` and remove the
worktree.

## Open questions

1. **Is a same-repository worktree plus an open loop of this session enough of
   a grant, with no record nominating the worktree?** This flips #334's step-9
   pin. **Recommendation: yes.** The record never granted anything: #334
   itself says "the record nominates candidates and grants nothing", and the
   open-loop-of-this-session check is what grants. The record only limited
   which same-repository worktrees could be considered, and it misses exactly
   the subagent lanes the release depends on. Alternative B is the fallback if
   you want nomination to come only from a guardrails write.
2. **Should the other two nominators go?** Once the line nominates, a real
   linked worktree no longer needs `git worktree list` or the edited-worktrees
   lookup in `namedWorktrees`. Removing them would drop a git spawn from the
   hook. **Recommendation: keep both in this PR and file a follow-up.** This
   is a release blocker, so the smallest diff wins. The nested-worktree tests
   also use a fake `.git` file (`gitdir: elsewhere`) that the filesystem test
   rejects, so removing them means rewriting those fixtures as well.
3. **The main checkout as the target.** A fixer whose cwd is a linked worktree,
   running a line for the **main** checkout's manifest, stays denied, because
   the main checkout's `.git` is a directory, not a link. This is the same gap
   #334 documented. **Recommendation: leave it.** No lane has hit it.

## Risks

- **The denial still names no line from a checkout with no loop.**
  `capabilityReason` lists only `roots[0]`'s lines. A fixer that mistypes its
  absolute line is still told "no command available". Out of scope: listing
  other checkouts' lines in a denial would print other loops' paths, and the
  correct line is now allowed.
- **Version skew in a live run.** The deciding hook is the session checkout's
  install, not the lane's. Until the main checkout is rebuilt on a release
  with this fix, lanes keep seeing the denial. The live check has to run from
  a built checkout.
- **An absolute path containing a space or `:`** gets no line. This is
  existing behaviour (`SAFE_ABSOLUTE_PATH`).

## Resolution of the open questions

The developer took every recommendation on 2026-12-14. Question 1: yes, the
line itself nominates the worktree. Question 2: both nominators stay, and
#381 tracks collapsing them. Question 3: the main-checkout gap stays.

## Deviations

- **Step 2: the helper is named `checkoutOfManifest`.** `cli-core.ts` already
  has a local `manifestCheckout(cwdRoot, rest)`, the checkout `fixer-check`
  runs in. Importing a second function with that name shadowed the local
  one and broke 20 `fixer-check` tests.
- **Step 1 gained one case.** When neither side shares a git directory, the
  answer is false. Without this case, the `shared !== undefined` guard is a
  mutant no test kills: without the guard, a submodule-like candidate
  compares `undefined === undefined`.
- **Step 3: the reproduction runs the lane's commit in the delegated shape.**
  The main checkout's hook hands a write in another checkout to that
  checkout's install (#123). In-process, the trust check refuses a CLI that
  belongs to another checkout. So the test runs the delegated run with the
  sibling's install, the payload `cwd` set to the sibling, and the
  `GUARDRAILS_PRETOOLUSE_TARGET` marker. That is what a real lane's commit
  does. The fixer's own calls run with `cwd` = the main checkout, as
  planned. Before the fix, the reproduction failed exactly at the fixer's
  line, with the capability-lock denial.
- **Step 3: the test helpers moved to file scope.** They are
  `openSessionLoop`, `seenLease`, `hookFromRoot`, `BASH_HOOKS` and
  `isOneCapabilityRow`, moved to satisfy
  `unicorn/consistent-function-scoping` and `sonarjs/no-identical-functions`.
  The nested describe's `openLoop` now calls `openSessionLoop`.
- **Step 3: the "only the named worktree" test** asserts that the other
  sibling's `isReported` is still `undefined`, meaning never set, rather than
  `false`.
- **Live check:** the lane commits with `git commit -am live`, since it edits
  an existing file.
