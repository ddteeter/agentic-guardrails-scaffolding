# Plan: #358: after a double stop, stryker's partial report is sometimes missing

Base: main @ 62333ee. One PR.

## Verdict from the code

**(a) Not a test race.** Stryker 10.0.0's source shows the test sets up the
conditions it needs:

- **Results already exist when the signal arrives.**
  `executeRunInTestRunner` records each result in `partialResults` before the
  pool recycles the runner. `untilMutating` waits for 6 test starts past the
  dry run, so at least 4 results exist by then.
- **The absorber is already installed.** It is installed in the reporter's
  constructor, before the dry run.
- **`await run` waits for stryker to exit.** It resolves on `'close'`. A
  bounded retry of the read would hide nothing, so it is rejected.

**(b) A real product race in the absorber.** In `absorbRepeatStopSignals`,
`firstStop` calls `removeAllListeners(signal)` before it calls
`on(signal, ignoreRepeatStop)`. Removing a signal's last listener closes its
wrap, and libuv restores `SIG_DFL` until a listener is registered again.

- A repeat SIGINT or SIGTERM that lands in that gap kills stryker by the
  default action. No report is written, and nothing prints "Forced exit".
- The gap exists only when two signals arrive, which fits the single-signal case
  passing in the same CI run.

The CI failure threw ENOENT before the diagnostic was written, so its exact
cause is unproven. Step 1 makes the next failure name its cause. Steps 2 and 3
close the gap regardless, because it is real and can be shown deterministically.

## Decisions

1. **The discriminator is `${lock}.holder.json`.** The plugin removes it on
   `'exit'`. A `process.exit` (a save, or stryker's "Forced exit") runs that
   handler; a default-action death does not. After a failed run:

   | Evidence                                                                        | Cause                  |
   | ------------------------------------------------------------------------------- | ---------------------- |
   | Holder file left, and no report                                                 | The gap                |
   | "Forced exit" printed                                                           | A missed repeat signal |
   | Holder file gone, no "Forced exit", and no "Saved a partial incremental report" | Nothing to save        |

2. **The fix keeps a stop listener registered at every moment.** For each
   signal, `firstStop` first adds `ignoreRepeatStop`, then calls `off` on every
   other listener. `SignalTarget` swaps `removeAllListeners` for
   `listeners(event)`. If `process` doesn't fit the new type, use a small
   adapter, never a cast.
3. **The assertion is never loosened.** No retry, no sleep, and no longer wait.
   The drift test only gains assertions.

## Steps

1. **Make the guard's failure decisive.** In
   `test/drift/stryker-partial-report.test.ts`, for both cases:
   - Record `testRuns(runLog)` just before signalling.
   - After `await run`, build the diagnostic from: the run's ending; the run
     counts at the signal and at the end; `holderLeft`; whether "Forced exit"
     was printed; whether "Saved a partial incremental report" was printed; and
     the tails of stdout and stderr.
   - Add `expect(existsSync(<report>), diagnostic).toBe(true)` before
     `cachedStatuses`.
   - Done: after `npm run build`, both cases pass locally.
2. **Pin the Node behaviour the fix relies on.** In
   `test/stryker-progress-plugin.test.ts`, add a describe that spawns
   `node -e` twice:
   - Add then remove the only SIGINT listener, then self-signal: the process is
     killed by SIGINT.
   - Add two listeners, remove one, then self-signal: the process exits 0.
   - Green on the current tree; these pin the platform.
3. **Failing test, then the fix.**
   - Extend `FakeSignals` with `listeners(event)`, and record an event under
     `unheard` whenever its listener count reaches 0.
   - New test: "never leaves a stop signal with no listener while it swaps
     them". After `emit('SIGTERM')`, expect `unheard` to equal `[]`. It is red
     today: all four signals are recorded.
   - Fix `absorbRepeatStopSignals` as in decision 2.
   - The existing absorber tests must still pass: the first stop gets through;
     later stops are absorbed; listener counts are `[1,1,1,1]` and
     `[2,2,2,2]`; it can be undone; and it installs and removes itself on a
     holder run.
   - Any surviving mutant goes to the developer as a sanction question.
4. **Re-verify the integration.** Run `npm run build`, then the drift file.
5. **Docs and follow-up.**
   - `upgrades/unreleased.md`: the absorber no longer briefly exposes the
     default kill.
   - Comment on #358 with the discriminator.
   - Keep #358 open for one CI cycle. If the guard fails again, its message now
     names the cause.

## Out of scope

- Stryker-side changes (stryker-js#6257).
- The gate's single-SIGINT `stopGroup`.
