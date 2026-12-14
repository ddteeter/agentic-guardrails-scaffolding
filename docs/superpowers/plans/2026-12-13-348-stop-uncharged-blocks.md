# Plan: #348: the Stop gate charges turn-ends where no fixer ran

Base: main @ 62333ee. Evidence: #348, and the 11b run of 2026-12-13 in
`docs/live-loop-verification.md` (sub-step 1, deviation 1; sub-step 5,
deviation 3). Related: #340, #347. One PR.

## What the code does today

- **The stand-down.** `gate.ts` `waitForFixer` stands down only while
  `background_tasks` lists a fixer. With `listed: []` it marks the session's
  leases reported (`withReport`), then falls through to `stopGate`.
- **The charge.** `gate-decision.ts` `ladderDecision` charges an attempt on
  every blocking Stop (`incrementAttempt`).
  - On a retry whose digest is unchanged it prints `unchangedPointer`: "…you
    already spawned is most likely still running".
  - Past `maxAttempts` it escalates, adding the `inFlightFixer` caveat when the
    loop is stalled.
- **The deferral.** A lease overlap prints `leasedPointer` ("do NOT spawn a
  fixer yet"). It still has `outcome: 'delegate'`, still charges an attempt and
  still sets `lastViolationDigest`, so the next Stop reads it as a stall (run
  B). The rule is pinned by the test at `gate-decision.test.ts:977`.
- **What a fixer leaves behind.**
  - Every delegate rewrites the Stop rung's own lease (`stop:<session>`) with
    no `lastSeenAt`.
  - Each fixer tool call stamps `lastSeenAt` on every lease the session owns
    (`recordFixerHeartbeat`).
  - So `ownLease.lastSeenAt !== undefined` means a fixer made a call since the
    last block.

## Decisions

1. **`GateInput.isFixerSeen?: boolean | undefined`.** It is set only when
   Claude Code sent a `background_tasks` array (`fixersInFlight.listed !==
undefined`).
   - `true` when the Stop rung's own lease has `lastSeenAt`. `false` otherwise,
     including when there is no lease.
   - `undefined` on Codex, on Copilot, and on Claude with no array. Those keep
     today's behaviour exactly.
   - Why this is sound: a fixer running in the background is listed, so the
     gate has already stood down. A foreground fixer blocks the turn until it
     finishes, and its calls stamp the heartbeat. Put this reasoning in a
     comment beside the #347 probe note.
2. **Re-issue when no fixer ran.** This applies when `isFixerSeen === false` and
   `attempts > 0`.
   - The block re-issues the spawn pointer and charges nothing.
   - The text is `reissuedPointer`: "No <fixer> has run since the last
     block." + `tersePointer` + `fixerCheckNote`. It never says "still
     running".
   - It keeps the tier the last charged attempt reached. The outcome is
     `delegate`, and the lease is re-granted.
   - It updates the digest and the keys. It forces `regression` to undefined,
     so there is no forgiveness and no regression text.
   - The log row carries the standing `attempt` and `reissued: true`.
3. **A deferral becomes its own outcome, `defer`.**
   - It charges no attempt, and the attempt count, digest and keys are left
     untouched.
   - Its row is `outcome: 'defer'`, `attempt: 0`, with `fixer` set to the
     overlap's agent.
   - Its other side effects are unchanged: the `withDeferral` charge on the
     lease, and the snapshot if one is absent.
   - This applies on every host.
4. **One cap for both uncharged kinds.** `SessionState.unchargedBlocks` is
   capped at `MAX_UNCHARGED_BLOCKS = 2` per fix loop and cleared by
   `resetAttempts`.
   - Past the cap the block is charged as today, but with honest text: never
     "still running" when `isFixerSeen === false`.
   - A session that never spawns therefore escalates within 8 Stops at the
     defaults, against 5 today.
   - The same cap bounds a busy-loop of deferrals on Codex.
5. **Order inside the ladder.** Write it as helpers, to keep `ladderDecision`'s
   cognitive complexity at 15 or less.
   1. An attempt is due unless there is no fixer run and the session is under
      the cap. If it is due and over `maxAttempts`, hand back or escalate as
      today. The `inFlightFixer` caveat applies only when
      `isFixerSeen !== false`.
   2. An overlap under the cap is a `defer`.
   3. No fixer run under the cap is a re-issue.
   4. Anything else is a charged delegate.
6. **Two assertions change, and neither is loosened.**
   - `gate-decision.test.ts:923` and `gate.test.ts:1677` change from
     `'delegate'` to `'defer'`.
   - `gate-decision.test.ts:977` ("charges the attempt…") is replaced by the
     cap test. That inverts a deliberate #76 rule, so the PR body puts it to the
     developer.

## Steps

Each step is TDD: write the failing test first, then the code. A step is done
when its tests pass and `npx --no-install guardrails-core verify` is green.

1. **State: `unchargedBlocks`.**
   - In `state.test.ts`: `resetAttempts` clears it, and `createSession` starts
     it at 0.
   - In the state-store round trip: the field survives, and a missing or bad
     value reads as 0.
2. **Re-issue in the decision engine.** A new describe in
   `gate-decision.test.ts`: "no fixer ran since the last block (#348)".
   - An unchanged retry with `isFixerSeen: false` and `attempts: 1` re-issues
     with no "still running". `attempts` stays at 1, `unchargedBlocks` becomes
     1, and the row has `reissued: true`.
   - On the final attempt it re-issues the thorough fixer.
   - A changed manifest gives no regression text.
   - At the cap the block is charged, with the re-issue text.
   - At the cap on the last attempt it escalates without the "may still be
     running" caveat.
   - `isFixerSeen` of `true` or `undefined` behaves as today.
   - With `attempts: 0` it is the ordinary first delegate.
3. **Deferral as `defer`.**
   - In the #76 describe: change `:923` to expect `'defer'`.
   - "charges no attempt, and leaves the stall digest alone".
   - "is bounded past the cap" replaces `:977`.
   - Run B: a deferral followed by a Stop with no overlap delegates at attempt
     1 with the terse pointer.
   - Add `defer` to `GateOutcome`, to `decision-log.ts` `OUTCOMES`, to the
     report (`deferLines`), and to the `reissued` validator. Add parse and count
     tests; a `defer` row stays out of `delegationShare`.
4. **Wire it into the Stop gate (`gate.ts`).**
   - Add `isFixerSeenSinceBlock(fixersInFlight, cycle)`. A `defer` also keeps
     the snapshot and counts as blocked in the run log.
   - Tests on real state:
     - a re-issue with `[]` and an unstamped lease;
     - today's charged path when the lease is stamped;
     - today's path when `listed` is undefined (Codex and Copilot);
     - run A end to end: 8 Stops to release, and "still running" never
       appears;
     - run B's rows: `defer`, then `delegate` attempt 1.
   - `cli-core.test.ts`: a Claude payload with `background_tasks: []` after a
     block prints the re-issue, and `--dialect=codex` prints today's pointer.
5. **Docs.**
   - `upgrades/unreleased.md`.
   - The expected rows for 11b sub-steps 1 and 5.
   - The `GateLogEntry.attempt` docstring.
6. **Live re-run (developer, or #361's harness).** Run 11b sub-steps 1 and 5
   again, logging `background_tasks`.

## Tests that must still pass unchanged

- `gate-decision.test.ts`: `:416`, `:439`, `:459`, `:490`, `:556`, `:647`, the
  #81 block (`:735–:787`, `:860`), `:953`, `:985`, `:1001`, the check-line tests
  (`:1161–:1182`), and the structural block (`:1245–:1514`).
- `gate.test.ts`: `:1236–:1262`, `:1699`, "does not claim the files it just
  declined to spawn a fixer into", and the decision 29 describe (`:2904–:3035`).
- `cli-core.test.ts`: the Stop stand-down describe (`:6124+`), `:6386`, and the
  heartbeat tests (`:2590–:2706`).
- `state.test.ts`: the `findLeaseOverlap`, `withHeartbeat`, `withReport` and
  `forgiveAttempt` blocks.

## Risks

- **An old Claude Code with no `background_tasks`** keeps today's behaviour, by
  design.
- **A fixer whose only call was its check line reads as "not seen"**, because
  `withReport` stamps no heartbeat. The cap bounds this.
- **Another rung's fixer heartbeat counts as "seen"**, so the block is charged.
  That is the safe direction.

## Deviations

- **Steps 2 and 3 are one commit.** One helper (`chargeBlock`) decides all
  three kinds of block (charged, re-issue, defer), so the re-issue could not
  land without the `defer` outcome, and `defer` does not typecheck without
  `decision-log.ts`'s `RungSummary` counting it.
- **No regression where no fixer ran, past the cap too.** Decision 2 forces
  `regression` to undefined on a re-issue. It is also forced on a charged
  block past the cap when no fixer ran: "The last fixer resolved … its own
  regression" is not honest text when no fixer ran, which decision 4 asks for.
- **A shared optional-field guard.** Adding `reissued` to `isDecisionRecord`
  made the duplication detector match its optional-field chain with
  `isFixerLease`'s. Both now call `isAbsentOr` in `is-record.ts`, the module
  both already import, where `isRecord` was shared for the same reason.
- **Run A releases on the 7th Stop, not the 8th.** At the defaults the
  Stops go: attempt 1, two re-issues, attempts 2 and 3, the escalation
  (attempt 4), then the release. That is today's 5 plus the cap of 2.
- **The "why it is sound" comment sits on `isFixerSeenSinceBlock`.** The
  code has no #347 probe note to put it beside.
- **One more `gate.test.ts` fixture moved, with its assertion unchanged.**
  The decision-29 case "gates as today on a lease of another session" held a
  working lease on the very file the block names. That is now a `defer`. The
  lease now names a file of its own, so the case still tests what it is for:
  another session's fixer does not make this Stop stand down.
