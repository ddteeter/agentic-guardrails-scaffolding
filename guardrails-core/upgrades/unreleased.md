---
version: unreleased
---

# Unreleased — what changed for an agent

## Behaviour that changed

- **`ship` says `wait` for a label-gated check that fails while it reads CI
  (#459).** It could see the failed run before the failed check, and then
  advised a re-run. It now looks once more before it gives advice.
- **The learned lock cap reads 16 MiB of the run log, not 1 (#453).** On a
  busy machine 1 MiB held less than a day, so a long push fell back to the
  60-minute cap and was stopped there. A `mutationLock.maxHoldSeconds` set to
  work around it can go once your own push gates are in the log.
- **A pass that is not remembered names a missing Xcode.** With a Swift stack
  and no Xcode for the session, no commit pass is ever remembered; the line
  that says so now says to set `DEVELOPER_DIR`.
