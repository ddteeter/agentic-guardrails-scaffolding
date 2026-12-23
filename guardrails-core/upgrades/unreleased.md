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
- **`guardrails swift-mutate --all` mutates a whole Swift stack (#395).** It
  runs every file in each stack's `mutate` minus `mutateExclude`, whole
  files, whatever `analyzers["swift-mutate"]` says. It exits 1 on a
  surviving mutant, and when it would have tested nothing. No gate runs it,
  and what a gate mutates has not changed.
- **A Swift package's mutation report moved (#395).** It is under the
  package's whole directory with `/` as `__`
  (`.guardrails/mutation/ios__Packages__Core/report.json`), no longer the
  last part alone, which two packages could share. A row in
  `.guardrails/mutation/ledger.jsonl` now has a `run`: the gate run's id, its
  rung, and whether it mutated `changed` lines or `whole` files.
- **The mutant-crushing guide covers Swift (#396).** `crushing-mutants` has a
  section on the three `swift-mutate/` rule ids, what each operator changes
  and what kills it, and Swift Testing idioms. It says what the finding does
  not: a Swift line no test runs is reported as a survivor.

- **Unused code in a Swift dependency is reported once (#438).** Periphery
  also reports the local packages that the scanned one depends on, and the
  gate blocked every dependent on them, whatever the dependency's own
  `.periphery.yml` said. A finding now comes from its own package's scan.
  Below ci that is a change that touches the dependency. At ci, a package
  that no `packages` glob names is still reported, from a dependent's scan.
- **The Swift tools no longer inherit a hook's git variables (#439).** In a
  linked worktree git gives a hook `GIT_DIR`, which sent SwiftPM's own git
  commands to the repository being committed to. A package's dependencies
  could not be fetched, and the commit failed as `guardrails/analyzer-failed`.
- **A Swift package with no targets passes (#433).** A package that only
  pins a build tool failed `periphery`, and `swift-build` when it had no
  dependencies, as `guardrails/analyzer-failed`. Both now leave it out and
  say so in the run's progress. The checks on its manifest still run.

## What to wire

- Anything that reads ship's output as exactly one line should read the first
  line, or the status file.
- On `gate-blocked`, follow `pointer` when it is there, commit the fix, and
  ship again.
- A `.periphery.yml` that a package holds only to leave out a dependency's
  files can go, and its `sanctionedFiles` grant with it.
- If a stack's `exclude` names a package only because it has no targets,
  take that entry out: it also turns off the checks on the manifest.
- To mutate a whole Swift stack in CI, copy
  `node_modules/guardrails-core/templates/workflows/guardrails-swift-mutation.yml`
  into `.github/workflows/`. It runs on `main` and by hand, never on a pull
  request. Ask the owner first: a run can hold a macOS runner for hours, and
  `init` does not write the file for that reason.
