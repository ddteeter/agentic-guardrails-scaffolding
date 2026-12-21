# #415 step 1a: build an iOS-only Swift package for iOS — implementation plan

Design: `docs/superpowers/specs/2026-11-26-swift-pack-design.md` §26.
Ruling and prototype: gr #415's comment of 2026-12-20. TDD throughout. No
suppressions. Keep to the house lint (see `guardrails-core/eslint.config.*`).

## Step 1: `platforms` in the manifest reader

- `src/swift-pack/manifest.ts`: `PackageManifest.platforms: string[]`, each
  platform's `platformName` lower-cased; `[]` when the dump has none.
  Export `isIosOnly(manifest)`: `ios` is in the list and `macos` is not.
- Tests (`test/swift-pack/manifest.test.ts`) cover: no platforms; iOS only;
  iOS and macOS; macOS only; watchOS only; and a malformed entry, which is
  skipped.
- Done: the tests pass and no existing test changes.

## Step 2: the build-results reader takes its tool

- `src/swift-pack/app-build-adapter.ts`: `parseBuildResults(text, roots,
fallbackFile, tool = APP_BUILD)`. `ruleOf` and `violationOf` use `tool`.
  `swift-app-build` behaves as before.
- Tests: the existing app-build tests pass unchanged, and a new test reads a
  recording with `tool: 'swift-build'` and gets `swift-build/...` ids.

## Step 3: recordings

- `test/swift-tools/scenarios.ts`: an iOS-only package fixture (one library
  that imports UIKit, plus a Swift Testing target), with scenarios for:
  - `xcodebuild -list -json`, for a single-product package and a
    multi-product one;
  - `build-results` after `build-for-testing` for a clean build, a type
    error and a warning.
- Record them with the existing recorder (`test/swift-live/scenarios.live.ts`,
  Xcode 26.6). The recordings go in `test/fixtures/swift-tools/`.

## Step 4: `swift-build` routes iOS-only packages

- `src/swift-pack/analyzers.ts` `runSwiftBuild`: for each package from
  `packagesWithDependents`, read its manifest (`manifestOf`, memoised).
  - An iOS-only package goes to a new `src/swift-pack/ios-package-build.ts`
    (`iosPackageBuildOver`). It picks the scheme from `-list -json`, then
    runs `build-for-testing` with the destination, the derived data under
    `<package>/.build/guardrails-ios` (with a `.gitignore` of `*`) and the
    result bundle in a scratch directory (`scratch.withScratch`, as
    `runAppBuild`). It then reads `build-results` with
    `parseBuildResults(…, 'swift-build')`.
  - A killed build or an unreadable bundle is `analyzerFailedViolation`,
    with `withExitCodeCheck` as in `swift-app-build-analyzer.ts`.
  - With no usable scheme, `swift-build/no-scheme` is filed against
    `<package>/Package.swift`.
  - Every other package keeps `swift build`. A manifest that cannot be read
    leaves its package on `swift build`, whose own failure explains it.
- Tests (`test/swift-pack/analyzers.test.ts` and
  `test/swift-pack/ios-package-build.test.ts`, over recordings):
  - routing: iOS-only, host and mixed sets;
  - the exact xcodebuild args and cwd;
  - scheme choice;
  - a type error is a violation at file:line;
  - no scheme;
  - a killed build;
  - an unreadable bundle.

## Step 5: the host analyzers leave iOS-only packages out

- `runSwiftTest`, `runPeriphery` and `runSwiftMutate` (through `MutateRun`,
  a predicate or a filtered `packageOf`) drop iOS-only packages.
  - For each dropped package, print
    `guardrails: <analyzer>: <package> supports only iOS, and is not tested (#415).`
    through `options.progress ?? writeStderrLine`.
  - This applies at every rung. A manifest that cannot be read keeps the
    package in.
- Tests: each analyzer leaves out and prints, at stop or commit and at ci; a
  host package in the same run is still covered.

## Step 6: live cases (`test/swift-live/pack.live.ts`)

- An iOS-only package that imports UIKit passes `swift-build` at Stop.
- A type error in it blocks, naming file:line.
- `swift-test` at commit prints the exclusion line and returns no violation
  for it.
- Time the Stop build, cold and warm, and put the numbers in §26.

## Step 7: docs and notes

- `guardrails-plugin/skills/adopting-guardrails/SKILL.md`, "A Swift stack":
  what an iOS-only package gets, and that the `.macOS(...)` workaround can
  go. Rebuild to sync the generated copies.
- `guardrails-core/upgrades/unreleased.md`: a paragraph on the change, the
  behaviour that changed (the new line, and the new `swift-build/*` ids from
  xcodebuild), and what to wire (drop the workaround; nothing else).

## Done

The unit suite passes, the live Swift suite (pack) passes, typecheck and
eslint are clean, and one commit goes through the commit gate.
