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

## What to wire

- Drop the `.macOS(...)` workaround from an iOS-only package's
  `platforms`, if you kept it because of this failure. Nothing else.
