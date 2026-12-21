---
version: unreleased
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

## What to wire

- Drop the `.macOS(...)` workaround from an iOS-only package's
  `platforms`, if you added one so the host could build it. Nothing else.
