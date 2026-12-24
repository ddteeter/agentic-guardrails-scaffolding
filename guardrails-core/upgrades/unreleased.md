---
version: unreleased
---

# Unreleased — what changed for an agent

## Behaviour that changed

- **Xcode builds share one unpacked copy of their packages.** `swift-build`
  (for an iOS-only package) and `swift-app-build` each unpacked every binary
  artifact of the packages they build, again in every worktree: 3.9 GB a
  folder for Sentry's. **The gate now writes a directory in your home
  folder, `~/.guardrails-swift-packages`.** It holds one unpacked copy for
  each set of `Package.resolved` files, and a build folder starts from a
  copy-on-write clone of it. **The gate deletes its own copies there** once
  no build has started from one for 14 days, when it next makes another. It
  deletes nothing it did not make. You can delete the directory at any time.
  A copy that is damaged is not used, and is replaced after a later build.
  `GUARDRAILS_SWIFT_PACKAGES` names another place, best on the same volume
  as the worktrees. There is no config key.

## What to wire

- Commit the `Package.resolved` of a package that Xcode builds and that has
  remote dependencies. A build with no pins shares nothing.
- Build folders that already unpacked their own artifacts keep them. To get
  the space back, delete `.build/guardrails-ios` in the package and
  `.build/guardrails-app-build` in the stack root; the next build makes them
  again.
