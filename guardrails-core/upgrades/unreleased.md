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

**A repository with a Swift stack gets a two-job CI workflow from `init`
(#393).** `.github/workflows/guardrails.yml` then runs
`gate --mode=ci --stack=typescript` and `sanctions-check` on `ubuntu-latest`,
and `gate --mode=ci --stack=swift` on `macos-26`, after
`.github/guardrails/swift-ci-setup.sh`. `init` seeds that script once, and it
is yours: it selects Xcode by version and installs each Swift tool at its
pin, checked against a recorded checksum. The adoption guide has a new
"A Swift stack" section: the stack block, the files beside it, what needs the
developer's sanction, and this CI recipe.

## Behaviour that changed

- **A Stop or commit gate can now fail in a package you did not touch**,
  when your change broke a package that uses yours by path. The violation
  sits in the dependent's file.
- **Stop takes longer by each dependent's build, plus one
  `dump-package` per configured package.** Measured warm on two packages:
  ~470 ms alone, ~990 ms with one dependent.

- **`init` rewrites the workflow of a repository with a Swift stack** to the
  two-job form. If you had hand-edited the one-job workflow to add
  `--stack=typescript` and a macOS job, `init` reports it as drift and leaves
  it alone. Take the generated form with `init --force` once you have moved
  any steps of your own out of it.

## What to wire

- A Swift stack gets this only with a `packages` key naming its packages
  (the same globs ci builds). Without one, nothing changes.
- A Swift stack's repository: run `guardrails init --apply` to get the
  two-job workflow and the seeded `swift-ci-setup.sh`. Keep the script's
  `XCODE_VERSION` and tool table in step with the stack's `tools`; a
  mismatch fails the macOS job and never skips.
