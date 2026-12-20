# Plan: #393 (GR-21) and #394 (GR-22) — Swift adoption, and local dependents

Base: origin/main @ 171d53e (0.25.0). Branch `feat/w32-swift-gr`. Two PRs,
#394 first (it is code, and a consumer wants it before their first Swift
stack merges); #393 second (docs and the CI recipe, which then describe the
dependents behaviour too).

## #394 (GR-22): local path dependents built at Stop and tested at commit

Today `packagesToBuild` (`guardrails-core/src/swift-pack/analyzers.ts`) is
the touched packages below ci, and every configured package at ci. A change
to package A whose dependent B uses it through `.package(path:)` is not
rebuilt or retested until ci.

### Decisions

1. **Dependents come from the manifests**, through the memoised
   `manifestOf` (`swift package dump-package`), whose `local` list already
   carries each `.package(path:)` edge as an absolute path. No text parsing
   of `Package.swift`.
2. **Candidates are the stack's configured `packages`** (the globs ci
   already uses). With no `packages` key there is nothing to search, and
   the set stays the touched packages, as today.
3. **Transitive.** B depends on A, C on B: a change to A builds A, B, C.
4. **Only a change outside the package's `Tests/` widens.** A test-only
   change cannot break a dependent; it costs no dumps and no extra builds.
5. **Order and the lock:** the touched packages first, then dependents
   breadth-first; still one SwiftPM process at a time (`inTurn`).
6. **Which analyzers widen:** `swift-build` (Stop) and `swift-test` (commit,
   which carries the coverage floor). Not the manifest analyzers, Periphery
   or mutation: a dependency's change does not change what those judge in
   the dependent. `coveredPackages` keeps its current set.
7. **A dependent whose manifest cannot be dumped** does not widen
   silently: its dump failure is the analyzer's violation, as for a touched
   package today.

### Steps (TDD, each a commit)

1. `packages.ts`: a pure `dependentsOf(touched, edges)` — the transitive,
   breadth-first closure over a map of package → local dependency
   directories. Unit tests: none, one layer, two layers, a cycle (no loop),
   a diamond (each once).
2. `analyzers.ts`: `packagesToBuild` below ci adds dependents of the
   packages touched outside `Tests/`, reading edges for the configured
   packages through `manifestOf`; absolute `local[].path` mapped back to
   repo-relative. Recorded-exec tests in the existing analyzer test file:
   B depends on A; a change in `A/Sources` builds A then B at Stop and
   tests A then B at commit; a change in `A/Tests` builds A only; no
   `packages` key builds A only; a dump failure surfaces.
3. Live case (`test/swift-live/pack.live.ts`): two packages on disk, B
   depending on A by path. A change to A that breaks B's build blocks
   `swift-build` at the Stop profile; one that breaks only B's test blocks
   `swift-test` at commit. It also times the Stop run with and without the
   dependent, and prints both, for the PR body.
4. Docs: the Swift pack design gets a short section on the dependents rule
   and the measured cost.

**Done when:** the unit, recorded and live tests pass locally (Xcode 26.6
here), CI's `swift-live` job is green, the PR body has the timing.

## #393 (GR-21): Swift adoption docs and a two-stack CI recipe

### Decisions (the owner's, 2026-12-20)

- **`init` writes the two-job workflow when the repository has a `swift`
  stack** (configured, or being seeded): an ubuntu job with
  `--stack=typescript`, and a `macos-26` job with `--stack=swift`. Today
  `init` writes the one ubuntu job and its plan note tells the adopter to
  add `--stack=typescript` by hand, which edits an owned file and is then
  reported as drift on every `init`; a swift-stack consumer on the default
  template gets a red ubuntu job.
- **The macOS job's Xcode and tools come from a seed-once script**,
  `.github/guardrails/swift-ci-setup.sh`, adopter-owned like
  `.swiftlint.yml`: an Xcode version line (sets `DEVELOPER_DIR` to the
  hosted image's `/Applications/Xcode_<v>.app` through `$GITHUB_ENV`) and a
  table of pins, release archives and checksums, generalized from this
  repo's `scripts/ci-swift-tools.sh` and seeded at guardrails-core's
  recorded pins. The owned workflow calls it. The pins are written twice
  (config and script); a mismatch fails the job, never skips.

### Steps

1. Correct the docs that say the macOS job never ran
   (`guardrails-core/docs/releasing.md` "once there is one … Until then
   nothing runs it", the Swift pack design §18 "It has not run on a real
   runner"). It has run green on every PR since it landed (latest: main
   171d53e).
2. Swift adoption text, a "Swift stacks" section of
   `guardrails-core/guidance/adopting-guardrails.md` (so it reaches the
   skill and `docs/guardrails/` the usual way): the stack block and its
   keys, the `tools` pins, `importCounts`, `sgconfig.yml`, `.gitignore` of
   `.swiftpm/` and the generated project, which keys need an owner
   sanction, the dependents rule from #394, and that the coverage floor
   assumes a 100% baseline.
3. The two-stack workflow variant and the seeded setup script, TDD in
   `scaffold/` (`templates.ts` picks the variant from the facts; the
   script joins the seed-once entries for a repository with Swift roots),
   both template copies kept identical, the tarball smoke test's list
   updated.
4. Verification: a live case that applies the recipe's macOS job command
   (`gate --mode=ci --stack=swift`, the built CLI) to a temporary git repo
   holding a swift stack and a clean package, and expects exit 0. It runs
   in the existing `swift-live` job on the hosted `macos-26` runner, so
   the recipe stays proven on every PR.

**Done when:** CI green including `swift-live`; then released (the owner's
cut).

## Process

- Nothing heavy under the machine-wide gate lock (push, Stryker, the full
  suite) until the coordinator calls the slot. The live Swift cases run
  locally one file at a time.
- Each PR: ask the owner when green; tell the coordinator in one line, and
  as soon as each merges.
