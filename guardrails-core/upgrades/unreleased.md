---
version: unreleased
supersedes:
  - search: 'lsof'
    because: 'if it finds who holds the gate lock with lsof or ps, use `guardrails lock --status` to find who holds the gate lock'
  - search: 'lock-status'
    because: 'if it reads `guardrails lock-status` to decide what to do, `guardrails lock --status` says the same by key and also exits by state'
---

# Unreleased — what changed for an agent

**An iOS-only Swift package is built for iOS, and not tested (#415).** A
package whose manifest's `platforms` name iOS and not macOS could not be in
a Swift stack: `swift build` gives it the default macOS deployment target,
and its `import UIKit` does not resolve. `swift-build` now builds such a
package with `xcodebuild build-for-testing` for a generic iOS device, at
Stop, push and ci, and reads the verdict from the build's result bundle.
`swift-test` (and so the coverage floor), Periphery and `swift-mutate` leave
it out at every rung, ci included.

**A hold of the gate lock is now capped, and its holder can be seen
(#421).** Once `guardrails lock` holds the machine-wide gate lock, its
command may hold it only so long. A hung command (a test that waits on a
child that never exits, say) used to hold the lock until someone killed it,
and every gate on the machine queued behind it. `guardrails lock --status`
shows who holds the lock, for how long, against what cap.

## Behaviour that changed

- **New findings from an iOS-only package's build:**
  `swift-build/<issue type>` from xcodebuild (`swift-build/swift-compiler-error`,
  `swift-build/no-usage`, ...), at their file and line, or against the
  package's `Package.swift` when an error is in no file. And
  `swift-build/no-scheme` when `xcodebuild -list` names neither
  `<name>-Package` nor `<name>`.
- **A new line on stderr** for each package a host analyzer leaves out:
  `guardrails: <analyzer>: <package> supports only iOS, and is not tested (#415).`
- **Stop reads the manifest of each package it builds**, with
  `swift package dump-package` (once per run, and shared by every
  analyzer), to know whether it supports only iOS. An iOS-only package's
  Stop build took ~7.4–8.7 s cold and ~1.9–2.4 s warm on Apple silicon
  (Xcode 26.6), for one library and its test target.
- **`guardrails lock` stops a command that holds the lock past its cap.**
  The cap is three times the median of the command's last ten successful
  holds: the same command line in the same clone, any lane, from the run
  log. It is never less than `mutationLock.minHoldSeconds` (1200). A command
  with fewer than three such holds gets 60 minutes, not the floor, so a
  long first run can still log a hold to learn from. The wait for the lock
  does not count. At the cap the command's whole process group gets one
  SIGINT, then a SIGKILL after `mutationLock.stopGraceSeconds`, and the
  lock is freed.
- **A run stopped at its cap exits 124**, whatever the stopped command
  exited, and its last line starts with
  `guardrails lock: held the gate lock past its cap`, naming the time held,
  the cap and where it came from. Its run-log row has the outcome
  `hold-capped`, exit code 124, and the cap as `capMs`.
- **A new ship state, `preflight-hung`.** A `ship.preflight` command run
  under `guardrails lock` that is stopped at its cap ends the ship as
  `preflight-hung` rather than `preflight-failed`: `failing` names the
  command, and `tail` ends with how long it held the lock against its cap.
  ship needs both the exit 124 and the line. Anything that switches on ship
  states must handle the new one. A lane does not ship again blindly on it:
  it finds and fixes what hangs first.
- **`guardrails lock --status [--json]`** prints the lock's state (`free`,
  `held`, `held-unattributed` or `no-locker`), the holder's checkout,
  command, pid and process group, how long it has held the lock against its
  cap, and how many wait, one `key: value` per line. It exits 0 when the
  lock is free, 1 when a live holder is named, and 3 when the lock is held
  but nothing names a live holder. `guardrails lock-status` is unchanged and
  still always exits 0.
- **The holder file of a `guardrails lock` run carries `capMs`**, and a
  waiting gate's line about it ends with `(cap 20m)`.
- **On Linux, `flock` now runs with `-o`**: the command no longer inherits
  the lock's descriptor, as under `lockf` on macOS. A grandchild that leaves
  a stopped process group can no longer keep the lock held.
- **The gate's own mutation run is capped the same way.** Every rung that
  takes the lock for stryker (and for the Swift pack's `swift-mutate`) stops
  the run once it has held the lock past its cap. The cap is learnt from the
  gate's own run-log rows for the same clone and rung: three times the
  median lock hold of its last ten runs that passed or blocked, never less
  than `mutationLock.minHoldSeconds`, and 60 minutes with fewer than three.
  `mutationLock.maxHoldSeconds` fixes it instead (`0`: no cap). A local
  `guardrails verify` learns from the push rung's runs. The cap counts from
  when the run took the lock; on a busy lock that is seen up to a minute
  late, which only lengthens it.
- **What a run stopped at its cap reports.** Its partial report is never
  read: the mutants were not measured.
  - At the commit rung (and stop), each changed file is deferred to the
    next rung, as a hook-budget cut is: a `guardrails/mutation-deferred`
    warning whose message starts
    `mutation testing deferred: stryker held the gate lock past its cap`
    and names the time held and the cap. The commit gate's closing note
    says the same.
  - At the push rung (and in `verify`), the gate blocks on one new finding,
    `guardrails/mutation-hold-capped`, filed against `package.json` where an
    analyzer that gave no verdict is. It names the time held and the cap,
    says the mutants were NOT measured, and points at
    `mutationLock.maxHoldSeconds`.
  - A timeout re-test stopped at its cap leaves its timeouts unexamined at
    push, as a re-test that failed does.
- **A gate's run-log row whose stryker run was stopped at its cap** has the
  outcome `hold-capped`, whether or not the gate blocked, and the cap as
  `capMs`, as a lock row does. No such row teaches the cap a hold.

## What to wire

- Drop the `.macOS(...)` workaround from an iOS-only package's
  `platforms`, if you added one so the host could build it. Nothing else.
- Nothing by default for the hold cap.
- A command that legitimately holds the lock longer than its cap, such as a
  whole-repo stryker run, takes `--max-hold=<seconds>`
  (`guardrails lock --max-hold=7200 -- …`), or the repo sets
  `mutationLock.maxHoldSeconds`. Either fixes the cap in place of the one
  history gives; `0` means no cap. `--max-hold` beats the config.
- Anything that reads gate rows' `outcome`, or switches on
  `guardrails/mutation-deferred` messages, should expect `hold-capped` and
  the new deferral.
- On `guardrails/mutation-hold-capped`, find what hangs (run the suite on
  its own), or raise `mutationLock.maxHoldSeconds` if the run is
  legitimately that long. Re-pushing as it is hits the same cap.
