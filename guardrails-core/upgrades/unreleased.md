---
version: unreleased
supersedes:
  - search: '`guardrails '
    because: "an agent told to run `guardrails verify` types `npx guardrails verify`, which is someone else's package. Where your own instructions tell it to run a command, write `npx --no-install guardrails-core <command>`; a line that only names a command can stay"
---

# Unreleased — what changed for an agent

## New

- **`swift-bundle` checks the app as it ships.** At ci it archives the app,
  unsigned, and holds it to `app.bundle` in the Swift stack: the libraries it
  links or embeds, the entitlements its file asks for, and its size. It also
  fails an app with no `PrivacyInfo.xcprivacy`, and one that holds code of
  the stack's `debugTargets`. A stack with no `app.bundle` is not archived.
  To turn it on, start from `"bundle": {}`: the findings name each value to
  write, and **each one is the developer's decision**. What a signature
  carries is not checked. See "The app as it ships" in the adoption guide.

## Behaviour that changed

- **`npx guardrails` is refused (#468).** The npm package `guardrails` is
  someone else's, so that command ran a stranger's code and not the check. The
  PreToolUse hook now denies it, on every host and in the background too, and
  the same through `npm exec`, `pnpm dlx`, `pnpx`, `yarn dlx`, `bunx` and
  `bun x`. The denial gives the right command. A command that only quotes the
  name, such as a grep pattern or a commit message, passes. No setting turns
  this off.
- **Installed guidance and messages give a command as it should be typed:**
  `npx --no-install guardrails-core <command>`. The guidance, the git hooks and
  the blocks in `AGENTS.md` and `.github/copilot-instructions.md` change, so
  `init --plan` shows an update for them. A file you edited yourself, even to
  this same wording, still shows as `drift`, because `init` compares the whole
  file. If that wording was your only edit, delete the file and run
  `init --apply` to get the new copy. Then remove any note of your own that
  lists the file as expected drift.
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
