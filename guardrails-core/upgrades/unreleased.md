---
version: unreleased
---

## Behaviour that changed

- **A push after merging the base branch asks for the mutation seed.** A
  merge brings changed tests, which outdate results in the checkout's own
  mutation cache. The gate tested those again even when CI had measured them.
  With `mutationCache.seedFrom` set it now fetches the seed then, and for each
  file uses whichever cache has more to reuse. One line on stderr says how
  many results were dropped and how many files the seed was used for. Nothing
  to do.
- **`swift-imports` knows every package of the stack at every rung.** Below
  ci it knew only the modules of the packages the change touched, so an
  undeclared import of any other package passed locally and failed in CI. A
  push may now report one that is already there in a package it touches: add
  the module to the target's dependencies in `Package.swift`, or drop the
  import.
- **A flag `gate`, `verify`, `ship` or `stats` does not take is refused**, with
  exit 1 and nothing run. It was ignored, so a mistyped `gate --mode=…` ran the
  stop rung in place of the one asked for, and `gate` with no mode did too.
  Every hook guardrails installs names its mode; check any command line of your
  own, above all a hook's: Claude Code goes on when a hook exits 1, so a
  refused line there prints its reason and enforces nothing. `--help` prints
  the usage and exits 0 on every command but `search`, whose arguments are
  what it looks for.
- **`swift-test` runs a package's tests one at a time where it checks their
  coverage**, that is, where the stack sets `mutate`. Swift's coverage counters
  can lose a count when two tests run the same line at once, and
  `swift-test/uncovered-region` could then name a line the tests do run (#446).
  A package whose tests spend their time waiting takes longer. Nothing to do.
- **Imports are read from the parsed file.** The scan used before lost its
  place after a backtick in a regular expression (``/`/``). It then took
  sample code in a template string for an import, which could throw away every
  mutation result, or missed a real import, which could keep a result a
  changed test helper had outdated. It also decides which tests a fixer is
  pointed to. Nothing to do.
- **`swift-build`, `swift-test` and `periphery` build a package with the same
  flags**, so each goes on from the last one's build. Their flags differed, and
  SwiftPM compiled the package and all it depends on again for each (#485).
  All three now pass `--enable-code-coverage -Xswiftc -diagnostic-style=llvm`.
  A script of yours that runs `swift build` or `swift test` in the same folder
  should pass them too, or it starts over. Periphery takes its build arguments
  from the command line first, so `build_arguments` in a package's
  `.periphery.yml` no longer has an effect.
