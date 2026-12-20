---
version: unreleased
---

**A Swift package's dependents are built at Stop and tested at commit
(#394).** A change to a package's sources or manifest now also builds
(`swift-build`, Stop) and tests (`swift-test` and its coverage floor,
commit) every package that depends on it through local `.package(path:)`
edges, directly or through others. Before, only ci did. The dependents are
found among the packages the stack's `packages` globs name, from each one's
`swift package dump-package`. A change to a package's `Tests/` alone widens
nothing. Periphery, the manifest analyzers and mutation still cover only the
touched packages.

## Behaviour that changed

- **A Stop or commit gate can now fail in a package you did not touch**,
  when your change broke a package that uses yours by path. The violation
  sits in the dependent's file.
- **Stop takes longer by each dependent's build, plus one
  `dump-package` per configured package.** Measured warm on two packages:
  ~470 ms alone, ~990 ms with one dependent.

## What to wire

- A Swift stack gets this only with a `packages` key naming its packages
  (the same globs ci builds). Without one, nothing changes.
