---
version: unreleased
---

# Unreleased — what changed for an agent

## Behaviour that changed

- **An iOS-only Swift package can depend on a local package that treats
  warnings as errors (#426).** `swift-build` failed such a package with
  `Conflicting options '-warnings-as-errors' and '-suppress-warnings'`,
  filed against its `Package.swift`: xcodebuild suppresses a dependency's
  warnings, and the compiler refuses both flags together. The build now
  passes `SWIFT_SUPPRESS_WARNINGS=NO`.
- **A warning in a local dependency of an iOS-only package is now a
  `swift-build` finding**, at its file and line in the dependency, when
  that package is built. It was suppressed before. Fix it in the
  dependency.
- **The coverage floor holds a package only to its own files (#427).**
  Testing a package used to report `swift-test/uncovered-region` and
  `swift-test/uncovered-file` in the packages it depends on by path, for
  code its own tests had no reason to run. Each file is now held under the
  package that owns it (the nearest `Package.swift`), by that package's
  tests.
- **A package with no test target no longer fails as
  `guardrails/analyzer-failed` (#428).** `swift test` exits 1 on it with
  `no tests found`, so it is not run, and stderr says
  `guardrails: swift-test: <package> has no test target, so no tests were run (#428).`
  A target of it with a file in `mutate` is `swift-test/untested-target`.
  A stack with no `mutate` has no floor, so there that line is all it says.

- **An ast-grep rule file's lines can be sanctioned (#429).** The commit
  gate reported them as `tool-config-escape`, but `guardrails sanction` left
  the file out, and `sanctions-check` counted none of them, so an exact
  grant failed as count drift. `sanction`, `audit` and the recount now
  recognise the file as the gate does. If a rule file was left out of a list
  the developer has approved, derive it again and ask for the rest.

## What to wire

- A package that only re-exports others has nothing to test. Leave its
  files out of `mutate`, or it is an untested target. Narrowing `mutate` is
  the owner's decision.

- Drop the `.macOS(...)` workaround from an iOS-only package's
  `platforms`, if you kept it because of this failure. Nothing else.
