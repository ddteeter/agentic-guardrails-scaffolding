---
version: unreleased
---

## Behaviour that changed

- **At ci, an iOS-only package that the app's build compiles is no longer
  built a second time by itself** (#485). It applies to a stack with an
  `app`, and to a package with no test target. The run prints one line for
  each such package. A package the app does not compile, one with tests, and
  every package when `swift-app-build` fails or is off, are built by
  themselves as before. Nothing changes below ci. To keep ci's proof that
  a package declares what it imports, use `swift-imports`.
