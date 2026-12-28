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
