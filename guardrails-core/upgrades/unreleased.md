---
version: unreleased
---

# Unreleased — what changed for an agent

## Behaviour that changed

- **A `gate-blocked` ship names the fixer (#422).** Run from a Claude Code
  session, `guardrails ship` now ends on the pointer a commit block gives:
  the fixer to spawn, the manifest by its absolute path, and the
  `fixer-check` line that fixer may run. It is on a second line of ship's
  output, and in the status file as `pointer` (`null` in every other state).
  The manifest is `<session>-push.last.json`, no longer
  `nosession-push.last.json`, and the block opens the session's fix loop, so
  the capability lock allows that check line. The next ship that passes
  closes the loop. A ship from a terminal, Codex or Copilot is unchanged.
- **A repository root from git is used only when it is one (#425).** When no
  `.git` is found by walking up, the CLI asks `git rev-parse
--show-toplevel`. An answer that is not an absolute path to an existing
  directory is now ignored, and the working directory is used, as when git
  fails. The CLI used to write its caches under whatever git printed.
- **`swift-build` no longer runs `xcodebuild -list` (#419).** It reads an
  iOS-only package's scheme off the manifest, which saves about a second
  for each such package. `swift-build/no-scheme` stays, for a package with
  neither scheme.

## What to wire

- Anything that reads ship's output as exactly one line should read the first
  line, or the status file.
- On `gate-blocked`, follow `pointer` when it is there, commit the fix, and
  ship again.
