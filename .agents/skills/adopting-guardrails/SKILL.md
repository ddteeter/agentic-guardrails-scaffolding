---
name: adopting-guardrails
description: Use when installing guardrails-core into a repo — about to run its `init`, or asked to set up, configure, or scaffold the guardrail loop for a project. Covers reading the CLI's plan before acting on it, proposing an analyzer set and enforcement level with reasoning, authoring the configs `init` deliberately does not own, and the real exit criterion — a green `guardrails verify`, not files written to disk.
---

# Adopting guardrails

`guardrails init` is deterministic on purpose: it detects what the repo already
has, decides what to write, and writes it. It does not decide **whether any of
that is right for this repo** — which analyzers earn their cost, how strict to
start, or what a dependency-cruiser rule set should actually forbid. Those are
judgement calls, and `init` is not built to make them; it is built to be driven
by something that can. That something is this document.

## The bootstrapping split

A skill that explains how to adopt guardrails cannot itself be delivered by
`init` — the reader hasn't run it yet. So the split runs the other way:

- **Adoption-time guidance ships in the tarball.** The moment
  `npm i -D guardrails-core` finishes, this document is readable at
  `node_modules/guardrails-core/guidance/adopting-guardrails.md`, before a
  single file has been scaffolded. It is a one-time read; it never needs to
  live in the consumer repo, and `init` does not copy it there.
- **Run-time guidance is installed into the repo by `init`.** `crushing-mutants`
  and the boundary-validation doc land under `docs/guardrails/` **and** as
  `.claude/skills/<name>/SKILL.md`, because they are needed every day, by the
  cloud agent reading from the default branch, where `node_modules` does not
  exist.

If you're reading this from `.claude/skills/` or `docs/guardrails/` inside
**this** repo (guardrails-core's own development home), that's normal — this
repo dogfoods its own output, so every skill it ships to consumers is also
synced into its own tree for self-hosting. A consumer repo won't have this file
locally; they'll have read it from the tarball once, before scaffolding.

## The seven steps

### 1. Run `npx --no-install guardrails-core init --plan --json`

Not a guess about the repo — the CLI already did the detection. `--plan` writes
nothing; `--json` gives you `repoRoot`, `baseBranch`, the list of file actions
`init` intends to take (`kind`, `path`, `reason` for each), and any warnings.
Read this before forming an opinion about what the repo needs. If a config
`init` would seed already exists, the plan says so — don't propose overwriting
it.

### 2. Read the repo for real

The plan tells you what `init` will write. It does not tell you what kind of
repo this is. Read for yourself: library, application, or monorepo; which
analyzer configs already exist versus which are absent; what `CLAUDE.md`,
`AGENTS.md`, or `copilot-instructions.md` already say about how this team
works. A monorepo's dependency-cruiser rules look nothing like a single
package's; a library that ships types cares about `tsc` in a way an internal
CLI tool doesn't.

### 3. Propose an analyzer set, with reasoning — not a menu

`guardrails.config.json`'s `analyzers` block has three states per tool:
`false` (off), `"auto"` (runs if installed, errors if declared-but-missing),
`"required"` (errors if it can't run at all). Give the user a **recommendation**
they can override, not an open questionnaire:

- `eslint` and `tsc` run at the `stop` rung — every turn, cheap, foundational.
  A bare `init --apply` seeds `"analyzers": {}`, which leaves them `auto`: they
  run once installed, and a provider the repo DECLARES but cannot resolve is a
  blocking `guardrails/analyzer-missing`. What `auto` does not catch is a
  provider that was never declared at all — nothing to resolve, nothing to
  report, `clean (0 violations)`. So recommend `"required"` for these two **on
  a repo that has already installed them**, where it costs nothing and closes
  that last gap. Do not pass `--analyzers=eslint=required` on a repo that has
  not: `guardrails.config.json` is SEED-ONCE, so you would be permanently
  seeding a config whose first `verify` cannot pass until someone installs
  eslint — and reversing it is a hand edit. Install first, then mark required.
  `verify` and the commit gate both name any analyzer in this state on every
  run, so the gap is visible while it lasts.
- `knip`, `dependency-cruiser`, and `stryker` run at the `commit` rung —
  heavier, and each has a real precondition. `knip` and `dependency-cruiser`
  need a whole-repo clean baseline before they can gate anything (step 7).
  `stryker` needs a test suite worth mutating; recommending it for a repo with
  thin coverage just produces noise, and mutation testing is genuinely slow —
  say so. A whole-repo stryker run to see where the repo stands, or any other
  run that loads the machine, goes under
  `node ./node_modules/guardrails-core/dist/cli.mjs lock -- <cmd>`, in the
  background: it queues for the same machine-wide lock the gates take, and a
  gate queued behind it names it. Not under a hand-rolled `lockf` or `flock`.
  **Moving an analyzer's rung.** An entry may be an object instead of a string,
  carrying a `rung` alongside the `mode`:

```json
{ "analyzers": { "stryker": { "mode": "required", "rung": "push" } } }
```

This is worth recommending for `stryker` specifically, and only once you know
how often the repo commits. Stryker's cost is dominated by a fixed
per-invocation overhead — a full dry run of the suite before a single mutant is
tested — so at the `commit` rung a repo that checkpoints often pays it on every
commit, and a one-file change costs as much as a large one. At `push` the union
of the branch's changed files is mutated once instead. Reported from an
adoption (#61) where a one-file commit still cost ~5 minutes.

State the trade rather than presenting it as free: at `commit` a mutation
regression is caught sooner, on a smaller diff, so localizing it is easier; at
`push` you learn later and the failing scope is wider. What does NOT change is
what escapes the machine — nothing is pushed between commits either way. `rung`
accepts `stop`, `commit`, `push` or `ci`, and it REPLACES the built-in floor, so
it can lower an analyzer as well as raise it. Omit it and the analyzer keeps the
rung the built-in table gives it.

**Capping an analyzer (`until`).** `rung` is a floor, so the ci gate runs
everything a local gate does. Recommend `"until": "push"` beside it only when
the repo's CI already runs that tool over the whole scope in a job of its own,
such as a sharded mutation workflow; then the ci gate's copy repeats that job
on one runner and can hit the CI host's job time limit. Do not recommend it
otherwise: without that job, the ci gate is the only off-machine check. A
capped analyzer is named as skipped by config in the ci gate's output, and an
`until` below the floor is an error.

- `enforcement: block` is the seeded default, and it is the right one for a
  greenfield repo or an existing repo that already passes `guardrails verify`
  clean. There is no backlog to calibrate in a greenfield project, and `warn`
  can let the first violation land on `main`, where diff-scoped checks no longer
  see it. Pass `--enforcement=warn` only for an existing backlog, then flip to
  `block` as soon as the baseline is green — and note that the flag only bites
  on the run that SEEDS the config, so choosing `warn` is a decision you will
  have to undo by hand.

State the reasoning in terms of _this_ repo's facts from step 2, not the
general case.

### 4. Ask about the judgement calls that are actually genuine

Only the ones step 1–3 couldn't settle from evidence: which test runner
Stryker should target once the starter `command` runner isn't good enough, and
which validator library (§5) fits the repo's existing dependency graph. Ask
with the specific fork in front of you — "this repo has no
test-runner-specific Stryker plugin installed; do you want
`@stryker-mutator/vitest-runner` or stay on the generic `command` runner" —
not "how do you want mutation testing configured?"

**Do not spend a question on `distribution`.** No code path reads it; it is a
field a team declares for humans, and `--distribution` only records what you
pass. What actually changes behaviour is `enforcement` (step 3) and, for a
team, marking the CI job required in branch protection — which does nothing
until `enforcement` is `block`.

**The exclude set for the whole-graph analyzers belongs here too.** `knip` and
`dependency-cruiser` walk the repository, so anything physically present but
not part of its module graph gets reported as if it were: vendored or
`third_party` trees, generated output, and large test-fixture directories.
Nested git worktrees are the same failure and guardrails already handles that
one for you — `verify` drops violations resolving inside any worktree
`git worktree list` reports, and the scaffolded `.gitignore` and
dependency-cruiser seed exclude `.claude/worktrees/`. The rest are this repo's
business, and you can see them from step 2, so name them: "this repo has a
`vendor/` tree and `test/fixtures/`; knip will report both as dead code —
exclude them before I enable it?" — not "how do you want knip configured?"

### 5. Author the configs and dependencies `init` deliberately does not own

`init` seeds these configs, only when their analyzer is enabled and no config
exists (SEED-ONCE): a starter `.dependency-cruiser.cjs` (one rule —
`no-circular`), a starter `stryker.conf.json` (`testRunner: "command"`, no
thresholds), and a starter `knip.json` (conventional `entry`/`project` globs).
It never touches them again, and it **never writes
`eslint.config.js` or `tsconfig.json` at all** — those don't exist for it to
seed. This is deliberate, not a gap: every real TypeScript project already has
its own lint and compiler opinions, and guardrails-core has no business
maintaining lint rules for somebody else's repository. That's this step's job:

- **`eslint.config.js`**, if the repo has none — the flat config, matching the
  repo's actual code (React vs. Node, CJS vs. ESM), not a copy of this repo's
  house rules.

  Consider `linterOptions: { noInlineConfig: true }` in it. ESLint then
  ignores every rule-config comment (`/* eslint <rule>: "off" */`) with a
  warning, which locks out the one comment that weakens a rule for a whole
  file. It also ignores every `eslint-disable`, sanctioned ones included, so
  leave it out of a repo that needs those. The diff-auditor flags both forms
  either way; the option is a second lock, not a substitute.

- **Dependency-cruiser rules beyond `no-circular`** — layer boundaries specific
  to this repo's module graph (e.g. `src/` can't import `test/`, `core/` can't
  import `adapters/`).
- **knip's `entry` and `project` globs** — the seed guesses
  `src/index.ts`/`src/main.ts` plus the conventional test globs. If this repo
  puts its entry points elsewhere (a `bin/`, several package entries, a
  framework's convention), say so in `knip.json` now: knip reports every module
  no entry point reaches, so a wrong `entry` reports live code as dead.
- **Stryker's `mutate` array** — the seed leaves it at stryker's default, and
  it is the gate's scope as well as the ratchet's. The commit gate mutates a
  changed file only if some positive glob in that array covers it; anything
  else is reported once as `guardrails/stryker-out-of-scope`, a warning that
  does not block. So declare what mutation testing is FOR here, positively.
  Two consequences worth knowing before you write it: a file you never list is
  never gated (the warning is your notice that it joined nothing), and a `!`
  negation removes a file from `npm run mutate` and CI as well as from the
  gate — it says "this cannot be tested", so do not reach for one to quiet a
  file you simply have not covered yet.

- **Stryker's test-runner plugin** — swap `command` for a framework-specific
  runner once one is installed. That also clears a finding you would otherwise
  hit immediately: knip reads `stryker.conf.json`, sees `testRunner: "command"`,
  and reports `@stryker-mutator/command-runner` as an unlisted dependency — so
  the seeded config is knip-dirty out of the box in exactly the
  knip-plus-stryker combination step 3 recommends.

  **Check the runner plugin against your test framework's installed major.**
  `@stryker-mutator/vitest-runner` declares `vitest: ">=2.0.0"`, so npm installs
  it happily against a vitest major it cannot drive — and the failure is silent
  and INVERTED: every covered mutant comes back `Survived`, so the gate
  manufactures violations rather than missing them, and the fixer is handed work
  no test can clear. That was vitest 5 with any runner before 10.1.1
  ([stryker-js#6210](https://github.com/stryker-mutator/stryker-js/issues/6210),
  fixed in `@stryker-mutator/vitest-runner` 10.1.1). Measured on 10.0.0: 12
  Killed on vitest 4, 12 Survived on vitest 5, same code and same tests. So on
  vitest 5, install the runner at `^10.1.1`, not `^10`.

  One more vitest 5 trap remains in 10.1.1: setting stryker's `logLevel` or
  `fileLogLevel` to `debug` (or `trace`) crashes the runner before any test
  runs ([stryker-js#6272](https://github.com/stryker-mutator/stryker-js/issues/6272)).
  guardrails reports that as `guardrails/analyzer-failed`, so it fails closed;
  leave both at their defaults.

  guardrails detects this shape — a mutant reported `Survived` whose covering
  tests never ran — and reports one `guardrails/analyzer-failed` naming it
  instead of a storm of false survivors, so you will see it named rather than
  chase it. But the right runner version is what gets you a working mutation
  gate. The same check
  covers the rest of that runner's open false-survivor bugs, so keep it in mind
  on any stryker or test-framework bump.

  **Leave `thresholds.break` unset.** guardrails is the gate: it reads
  stryker's report and raises one violation per surviving mutant, diff-scoped to
  what this change touched. `break` asks a different question — a whole-project
  score — and answers it by failing the process. Setting it does not add a
  check; it just makes stryker exit non-zero on runs guardrails would already
  have blocked, and on runs it deliberately would not (survivors in files this
  change never touched). Set `low`/`high` if you want the score reported;
  leave `break` alone.

- **A validator library, if a boundary cast needs redirecting** (see the
  `boundary-validation` skill) — zod, valibot, typia, or arktype, whichever
  matches the repo's existing dependency graph and the team's taste.
  `guardrails-core` installs none and picks none: this is the same kind of
  per-repo call as the eslint config above, just for a dependency instead of
  a file.

**Pin TypeScript against typescript-eslint's peer range, not against
`latest`.** This is the one dependency fact that will stop you cold, and it is
not guardrails' constraint — it is typescript-eslint's:

- `typescript-eslint@8` declares `typescript: ">=4.8.4 <6.1.0"`.
- `npm i -D typescript` installs whatever is `latest`, which has been outside
  that ceiling before and will be again.

When it is outside, the obvious command produces a graph npm refuses to
resolve, and the escape hatch an agent reaches for (`--legacy-peer-deps`,
`--force`) produces one that installs cleanly and then misbehaves. Read
typescript-eslint's own
`peerDependencies` — `npm view typescript-eslint peerDependencies` — and pin
TypeScript inside that range. Do not copy a version from this document without
checking; the point is the **rule**, not the numbers.

`guardrails verify` reports `guardrails/peer-range-violation` if you get it
wrong, including the case npm's install-time check misses. It is cheaper to get
right.

A stack verified together on 2026-09-04, on top of the Vite `react-ts`
template — a worked example, not a contract:

| package                          | range  | why                                     |
| -------------------------------- | ------ | --------------------------------------- |
| `eslint`                         | `^10`  |                                         |
| `typescript`                     | `~6.0` | must be <6.1 — typescript-eslint        |
| `typescript-eslint`              | `^8`   | sets the TypeScript ceiling             |
| `@eslint/js`                     | `^10`  |                                         |
| `eslint-plugin-unicorn`          | `^74`  | current major needs `eslint >=10.4`     |
| `eslint-plugin-sonarjs`          | `^4`   |                                         |
| `vitest`                         | `^4`   | `^5` needs the runner at `^10.1.1`      |
| `@stryker-mutator/core`          | `^10`  | fine on vitest 4; the runner is the pin |
| `@stryker-mutator/vitest-runner` | `^10`  | `^10.1.1` on vitest 5 (stryker-js#6210) |

Note what that template gives you and what it does not: it pins TypeScript
itself (inside the ceiling, as of this writing) and it ships **oxlint**, not
ESLint. guardrails has no oxlint adapter, so `eslint` is a dependency you add
— and until you do, `init` will warn that the analyzer is enabled but will be
skipped.

guardrails-core is not the constraint: its adapters are verified against
TypeScript 7 and ESLint 10, and its own peer ranges (`typescript: ">=5"`,
`eslint: ">=9"`) are deliberately wide. The ceiling comes from the lint plugins
you choose, so it moves when they do.

### 6. Run `npx --no-install guardrails-core init --apply` with the decisions

Now write the files, with the analyzer set, enforcement level, and distribution
decided in steps 3–4 passed as flags.

### 7. Run `npx --no-install guardrails-core verify` and iterate until it is green

**This is the exit criterion. Not "files written" — green.** `knip` and
`dependency-cruiser` are whole-graph, clean-baseline analyzers, same as `tsc`:
they don't diff-scope, so every pre-existing issue in the repo shows up on the
very first run. A repo scaffolded onto a dirty baseline gets a gate that blocks
every future turn on findings nobody just introduced — which is worse than no
gate at all, because it teaches the team to route around it.

**Read a large first-run count as a scope problem, not a code problem.** If the
first `verify` reports findings by the hundred, the overwhelmingly likely cause
is that an analyzer is scanning something that is not this repo's code — a
vendored tree, generated output, a second checkout — not that the repo is
hundreds of violations deep. Look at the _paths_ in the report before you fix a
single finding. Fixing findings that should never have been reported is worse
than wasted work: it edits code the repo does not own, and it hides the real
problem, which is the exclude set from step 4.

**Scaffolding ends at file-writing; adoption ends at green.** Don't stop at
step 6. Fix or triage every finding `verify` reports before calling the
adoption done — that's the actual deliverable, not the presence of a
`guardrails.config.json`.

## A Swift stack

`init` finds every tracked `Package.swift`. When it seeds the config, it
gives each Swift root a `swift` stack and takes that root out of the
`typescript` stack. It never edits a config that already exists: its plan
note then prints the entries to add by hand. The seeded stack is
`{ "pack": "swift", "root": "<root>" }` and nothing more. Each key below is
a decision for you to propose and the developer to make.

### The stack block

A worked example, not a contract:

```jsonc
{
  "pack": "swift",
  "root": "ios",
  "packages": ["ios/Packages/*"],
  "tools": {
    "swiftlint": "0.65.1",
    "swiftformat": "0.64.7",
    "ast-grep": "0.51.3",
    "periphery": "3.8.0",
    "xcodegen": "2.49.0",
    "xcbeautify": "3.2.1",
  },
  "mutate": ["ios/Packages/*/Sources/**"],
  "importCounts": { "rules": 6, "names": 19 },
  "app": { "xcodegen": "ios/project.yml", "scheme": "App" },
}
```

- **`tools`**: each tool's exact version. SwiftLint, SwiftFormat, ast-grep
  and Periphery run **only** when they are pinned, so a stack with no pins
  builds and tests but lints nothing. A tool at any other version than its
  pin fails the run and never skips. The versions above are the ones
  guardrails-core's recordings were made with (Xcode 26.6, Swift 6.3.3).
  Another version runs too, but nothing in guardrails-core has measured it.
- **`packages`**: globs of the directories that hold a `Package.swift`. ci
  builds and tests every one of them. Stop builds, and commit tests, the
  packages a change touched, plus every configured package that depends on
  one of them through `.package(path:)`. Leave `packages` out and the
  dependents wait for ci.
- **`developerDir`**: only when `xcode-select -p` names the Command Line
  Tools. SwiftLint needs a full Xcode. In CI, the setup script below sets
  `DEVELOPER_DIR` instead.
- **`mutate`** (and `mutateExclude`): the Swift files held to the coverage
  floor, and later to mutation testing. With no `mutate` there is no floor.
  The floor covers the whole package, not the diff, and **assumes a 100%
  baseline**, as `tsc` assumes a clean type-check. Bring the files in scope
  to 100% first, or narrow `mutate` to the ones that already are. Don't
  adopt it onto a red baseline. Each package is held to its own files, by
  its own tests. A package with no test target is not run; if one of its
  files is in `mutate`, it is `swift-test/untested-target`, so leave a
  package that only re-exports others out.
- **`importRules`** (default: `guardrails-imports.json` at the stack root)
  and **`importCounts`**: the module boundaries, and how many rules and
  names the file holds. A count that differs from the file is
  `guardrails/import-count-drift` at every rung, so deleting a rule shows
  up. The message gives the file's actual numbers; copy them in.
- **`allowlist`**: the remote packages the stack may use, each at one exact
  version. Absent means none. guardrails ships no default list.
- **`app`**: the XcodeGen spec and the scheme `swift-app-build` builds.
  Leave it out when there is no app target.
- **`app.bundle`**: what the app may hold when it ships. With it,
  `swift-bundle` archives the scheme at ci, unsigned, and checks the `.app`.
  See "The app as it ships" below.

### An iOS-only package

A package whose `platforms` name iOS and not macOS cannot be built by
SwiftPM on the macOS host: its `import UIKit` does not resolve. The pack
reads each package's platforms from its manifest and treats such a package
differently:

- **`swift-build` builds it for iOS** with `xcodebuild build-for-testing`
  for a generic iOS device, at Stop, push and ci, its test targets
  included. Its errors are `swift-build/<issue type>` findings at their
  file and line. A warning in a local package it depends on is a finding
  too, in that package's file. The build keeps its derived data in the
  package's `.build/guardrails-ios`.
  The builds that use Xcode (this one and `swift-app-build`) share one
  unpacked copy of the packages' binary artifacts for the whole machine, in
  `~/.guardrails-swift-packages` (`GUARDRAILS_SWIFT_PACKAGES` names another
  place). A build folder starts from a copy-on-write clone of it, so commit
  each package's `Package.resolved`: a build with no pins shares nothing.
  The directory is safe to delete.
- **At ci, the app's build can stand in for it.** A package with no test
  target is not built by itself when this run's `swift-app-build` compiled
  every target in it, with warnings on. The run names each one:
  `guardrails: swift-build: <package> was compiled by the app’s build, so it was not built alone (#485).`
  What the app compiled is read from the build's own log, so a package the
  app stops including is built by itself again, and so is every package when
  the app's build fails or is turned off. What counts is the configuration
  the app's scheme builds: with one that builds Release, code inside
  `#if DEBUG` is not compiled. Below ci, each changed package is
  still built by itself. What ci no longer shows is that such a package
  builds without the app's other packages beside it: `swift-imports` is what
  finds a module it imports and does not declare.
- **It is not tested.** `swift-test` (and so the coverage floor),
  Periphery and `swift-mutate` leave it out at every rung, ci included,
  and print one line for each package they leave out:
  `guardrails: <analyzer>: <package> supports only iOS, and is not tested (#415).`
- **Drop the `.macOS(...)` workaround.** A consumer that added macOS to
  such a package's `platforms` so the host could build it should take it
  out: it fails at the first iOS-only import anyway, and with it the
  package is a host package again.

### The app as it ships

`swift-app-build` builds Debug. `swift-bundle` archives the app at ci and
holds it to `app.bundle`:

```jsonc
"app": {
  "xcodegen": "ios/project.yml",
  "scheme": "App",
  "bundle": {
    "libraries": ["Foundation", "SwiftUI", "UIKit"],
    "entitlements": { "com.apple.developer.healthkit": true },
    "maxMegabytes": 20
  }
}
```

- **`libraries`**: every framework and library the app links or embeds, by
  name. The Swift runtime, `libSystem` and `libobjc` are not listed. One
  that is listed and gone is a finding too.
- **`entitlements`**: each entitlement the app's entitlements file asks for,
  with its value as the file has it (`$(AppIdentifierPrefix)` stays as it
  is). The archive is unsigned, so this does **not** check what a signature
  carries.
- **`maxMegabytes`**: the most the files of the `.app` may add up to, in
  millions of bytes. It is not the App Store's download size.
- Two checks need no setting: the app has a `PrivacyInfo.xcprivacy`, and no
  code of the stack's `debugTargets` is in it. The second one reads the
  archive's dSYMs: the app and each extension must have one. It finds Swift
  code only, and nothing of a target the stack does not name: list a
  test-support package there too if the app could link it.
- **`debugStubs`**: the declarations a debug target keeps in Release on
  purpose, as `Module.Name`: the inert `#else` of an `#if DEBUG`. Anything
  else of that module is still a finding. What a listed declaration does is
  not checked.

To adopt it, set `"bundle": {}` and run
`npx --no-install guardrails-core gate --mode=ci --stack=swift` once. A
missing part expects nothing, so the findings name every value to write. **Each value is the developer's decision**: bring them
the list and say what each library is for.

### Mutating the whole stack

A gate mutates the lines a change touched, and only when
`analyzers["swift-mutate"]` turns it on.
`npx --no-install guardrails-core swift-mutate --all` mutates every file in
`mutate` minus `mutateExclude`, whatever that key says, so it is how to learn
where a stack stands before the gate is turned on. On a developer's machine it
waits for the machine's lock as a push does, and holds it package by package.

For CI, copy
`node_modules/guardrails-core/templates/workflows/guardrails-swift-mutation.yml`
into `.github/workflows/`. It runs on `main` and by hand, never on a pull
request, and uploads each package's report, the ledger, and a table that is
also on the job's summary page. **Ask the owner before you add it**: a full
run can hold a macOS runner for hours. `init` never writes it.

### Files beside the config

- **`sgconfig.yml`** at the stack root (or above it), with `ruleDirs`. With
  ast-grep pinned and no `sgconfig.yml`, ast-grep fails as an analyzer.
- **`.swiftlint.yml`**: `init` seeds one per root (`strict: true` plus the
  opt-in rules the stack's contract names). It is yours from then on.
- **`.gitignore`**: `.build/`, `.swiftpm/` (Xcode writes `.swiftpm/xcode/`
  inside each local package) and the project XcodeGen generates (the
  `.xcodeproj` beside `app.xcodegen`). All three are generated, so none of
  them is committed.

### What needs the developer's sanction

The diff-auditor cannot tell from one line whether that line loosens a
check, so each of these added lines is a `tool-config-escape` finding:

- every line inside `stacks` in `guardrails.config.json`, except a `tools`
  pin moved to an exact version;
- every line of `.swiftlint.yml` except rule names under `opt_in_rules` or
  `analyzer_rules`, and `strict: true`;
- `--disable`, `--exclude` and `--rules` in `.swiftformat`;
- every line of `.periphery.yml`, `sgconfig.yml`, an ast-grep rule file and
  the import rules file.

So the commit that adds a Swift stack carries findings by construction.
Derive their entries with
`npx --no-install guardrails-core sanction --from=<manifest>` and bring
the developer **one list**: each entry, and why it holds. Ask before writing
any of them (see "Asking before you sanction a suppression" in the repo's
`CLAUDE.md`, if it has one). These files are also on the fixers' scope-lock
denylist, so their findings come to you.

### CI: two jobs

The Swift tools need macOS and Xcode, and the TypeScript job runs on Linux.
Each job runs only its own pack's stacks (`--stack=<pack>`), so neither one
reports the other's tools as missing. For a repository with a `swift` stack,
`init` writes `.github/workflows/guardrails.yml` with both jobs:

- `ubuntu-latest`: `gate --mode=ci --stack=typescript`, then
  `sanctions-check`.
- `macos-26`, a standard hosted runner: it runs
  `.github/guardrails/swift-ci-setup.sh`, then `gate --mode=ci
--stack=swift`.

`init` seeds `swift-ci-setup.sh` once, and it is yours from then on, like
`.swiftlint.yml`. It selects the Xcode by version (the hosted image keeps
each version at `/Applications/Xcode_<version>.app`, and its default
moves), then installs each pinned tool from the tool's own release, checked
against a recorded checksum. It is seeded with the pins above. **When you
move a pin, change it in two places:** the stack's `tools` and the script's
table, with the new archive's checksum (`shasum -a 256`). If you move only
one, the macOS job fails on the pin check. It never passes on the wrong
version.
