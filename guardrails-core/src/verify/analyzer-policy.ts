/**
Per-analyzer opt-in policy (Phase E piece 1). `ANALYZERS` is a fixed table,
so without this every consumer runs the whole TypeScript pack — and since
Phase C piece 5 an analyzer that cannot be started is an error-severity
violation, a repo that does not install knip, dependency-cruiser AND Stryker
is permanently blocked. That severity is right (a guard that silently did not
run is worse than no guard); what was missing is a way to say "I did not ask
for that one".

The rule in one sentence: OFF if the config says off; otherwise it runs if it
is there, and a missing binary is an error only if it was asked for — in
`analyzers` or in the repo's own `package.json`.

Pure functions in their own module, deliberately: the decision is the part
worth proving, and proving it should not require spawning anything.
*/

import { isRecord } from './report-shape.js';

/**
How a repo has opted into one analyzer. Absent from config means `auto`.
*/
export type AnalyzerMode = 'off' | 'auto' | 'required';

/**
The cadence rungs, cheapest first. An analyzer declares the LOWEST rung it
runs at, and every rung above it runs it too — a floor, never an equality
test, so `verify` (ci) can never check less than a local gate does.

The one exception is explicit and per analyzer: a repository may cap an
analyzer with `until` (#182), the HIGHEST rung it runs at. It exists for a
repository whose CI already runs that tool over the whole scope in a job of
its own, where the ci rung's copy repeats it on one runner (dialed.run's
Stryker hit GitHub's 6-hour job limit that way). A capped analyzer that is
skipped says so by name (`ceiling`), and a ceiling below the floor is
refused rather than read as "never run it".

`push` sits between `commit` and `ci` and was added for #61. Before it,
`runCommitGate` hardcoded the `commit` profile and `gate --mode=push`
differed from `--mode=commit` only in diff scope, so "run this at push but
not at commit" could not be said at all. Nothing in the built-in table sits
above `commit`; the rung exists for consumers to move an analyzer ONTO.

Declared here rather than in `verify/index.ts` so `config.ts` can parse a
rung without importing the orchestrator — the module graph has a no-circular
rule, and `verify/index.ts` already depends on this file.
*/
export type Rung = 'stop' | 'commit' | 'push' | 'ci';

export const RUNG_ORDER: Record<Rung, number> = {
  stop: 0,
  commit: 1,
  push: 2,
  ci: 3,
};

/**
Whether `ceiling` sits below `floor` (#182). Such a cap would leave the
analyzer running at no rung, which `off` already says in a word; read as a
cap it would turn a guard off without one. So it caps nothing, and
`runVerify` reports it.
*/
export function isBelowFloor(ceiling: Rung, floor: Rung): boolean {
  return RUNG_ORDER[ceiling] < RUNG_ORDER[floor];
}

export function isRung(value: unknown): value is Rung {
  return RUNG_NAMES.has(value);
}

/**
Typed `ReadonlySet<unknown>` rather than `ReadonlySet<string>`, so `isRung`
can hand it an `unknown` directly.

That is what removes the `typeof value === 'string' &&` half `isRung` would
otherwise need to satisfy the compiler — a half that is redundant at RUNTIME,
because `Set.prototype.has` compares with SameValueZero and never coerces, so
a non-string can never match a string member. A redundant guard is a provably
equivalent mutant: nothing can distinguish it from `true &&`. Widening the
set's type deletes the mutant instead of suppressing it, which costs a
sanction nobody has to justify later.
*/
const RUNG_NAMES: ReadonlySet<unknown> = new Set<unknown>(
  Object.keys(RUNG_ORDER),
);

/**
Why an analyzer did not run on a pass (#284), as the run log records it:

- `off`: the repository turned it off, or its default is off there;
- `rung`: its floor is above this rung;
- `ceiling`: the repository capped it (`until`) below this rung (#182);
- `no-files`: it reads the change set, and the stack's share is empty;
- `no-trigger`: it reads the whole project, and nothing triggered it;
- `undeclared`: it was selected, but its provider is not declared and it
  could not be started, so it ran nothing and said nothing. One whose
  declared provider could not be started is reported missing, and run.
*/
const SKIP_REASONS = [
  'off',
  'rung',
  'ceiling',
  'no-files',
  'no-trigger',
  'undeclared',
] as const;

export type SkipReason = (typeof SKIP_REASONS)[number];

/**
Typed `ReadonlySet<unknown>` for the reason `RUNG_NAMES` is: `isSkipReason`
can hand it an `unknown` without a redundant `typeof` guard.
*/
const SKIP_REASON_NAMES: ReadonlySet<unknown> = new Set<unknown>(SKIP_REASONS);

export function isSkipReason(value: unknown): value is SkipReason {
  return SKIP_REASON_NAMES.has(value);
}

export interface AnalyzerDecision {
  /**
  Spawn the analyzer at all.
  */
  run: boolean;
  /**
  When the spawn fails, report `guardrails/analyzer-missing` rather than
  treating the absence as a deliberate opt-out.
  */
  reportMissing: boolean;
}

/**
The truth table from the design doc §3.3. `isProviderDeclared` is whether the
analyzer's npm package is named in the consumer's own `package.json`: a
declared-but-unresolvable tool is a broken install, not an opt-out, and must
never read as a clean gate. That distinction is what makes
installed-means-enabled safe as a default.
*/
export function decideAnalyzer(
  mode: AnalyzerMode,
  isProviderDeclared: boolean,
): AnalyzerDecision {
  if (mode === 'off') {
    return { run: false, reportMissing: false };
  }
  if (mode === 'required') {
    return { run: true, reportMissing: true };
  }
  return { run: true, reportMissing: isProviderDeclared };
}

/**
An unlisted analyzer's default when it is not plain `auto`: `auto` where its
provider package is declared, `off` where it is not.
*/
type DefaultMode = AnalyzerMode | 'auto-if-declared';

/**
Analyzers whose UNLISTED default is not `auto`, and why each one is here.

`auto` — run it if its binary resolves — is right for a tool that is useful
the moment it is installed. It is wrong for one whose precision depends on
an ignore list only the adopting repo can write.

- **`dupes`** (`fallow dupes`): a clone detector's noise sources are
  inherently repo-specific — generated files, ORM schema DSLs, framework
  boilerplate — so an unconfigured run reports rhyming code rather than
  duplication worth fixing. That holds whether or not fallow is installed,
  which is why `dupes` stays `off` even where fallow is declared: having the
  tool says nothing about whether the repo has written the ignore list.
  Defaulting it to `auto` would also put it in `silentlySkippedAnalyzers`
  for every existing consumer, nagging them to install a tool they never
  asked for. Opting in is the adopter's decision.
- **`complexity`** (`fallow health --complexity`): `auto-if-declared`. It
  shares only the second of `dupes`'s reasons. Its thresholds come from the
  adopter's own fallow config, so a repo that installed fallow has already
  said what "too complex" means, and running it there is the useful default.
  A plain `auto` would nag every consumer WITHOUT fallow, because
  `silentlySkippedAnalyzers` lists exactly the `auto`-and-undeclared case.
  Resolving to `off` where fallow is undeclared makes that combination
  unreachable, so the nag can never fire. It also reaches existing adopters
  on upgrade, which an `init`-only change could not: `guardrails.config.json`
  is seed-once. Behaviour change: a repo that declares fallow and has no
  `complexity` key now runs it at commit, push and ci; `"complexity": "off"`
  restores the old behaviour.

A table rather than a field on verify's `ANALYZERS` entries, deliberately:
the mode is consulted from three places (`selectAnalyzers`,
`silentlySkippedAnalyzers`, and the scaffolder's `isAnalyzerAsked`), and a
field would have had to be mirrored into `SeedOnceAnalyzer` and kept in sync
by hand. Each of those callers already has the declared set and the
analyzer's provider, so passing whether it is declared is all they add.
*/
const DEFAULT_MODES: Readonly<Record<string, DefaultMode>> = {
  dupes: 'off',
  complexity: 'auto-if-declared',
  // The Swift tools that are held to a pin (GR-07). A Swift stack declares
  // a tool by pinning it in `tools`, so an unpinned one resolves to `off`:
  // it neither runs at whatever version is installed nor nags.
  swiftlint: 'auto-if-declared',
  swiftformat: 'auto-if-declared',
  'ast-grep': 'auto-if-declared',
  periphery: 'auto-if-declared',
  // The app-target build (GR-10), on XcodeGen: declared by a stack that
  // names an `app`, or pins the tool.
  'swift-app-build': 'auto-if-declared',
  // The archived app's checks (GR-20), on XcodeGen as well: an app
  // with no `bundle` is not archived.
  'swift-bundle': 'auto-if-declared',
  // The Swift mutation runner (GR-15). Off until a repository turns it on:
  // when it gates a stack, and whether the coverage floor then comes off,
  // is decided with that stack's own timings.
  'swift-mutate': 'off',
  // The Swift duplication scan, on jscpd. Off until a repository turns it
  // on, whatever its `package.json` names: jscpd reads 224 languages, so a
  // repository that installed it for its JavaScript has not asked for a
  // Swift gate, and one at another version than this package's pin would
  // be blocked by it.
  'swift-dupes': 'off',
};

function resolveDefault(
  mode: DefaultMode,
  isProviderDeclared: boolean,
): AnalyzerMode {
  if (mode !== 'auto-if-declared') {
    return mode;
  }
  return isProviderDeclared ? 'auto' : 'off';
}

/**
The configured mode for `tool`. An unlisted analyzer falls back to its entry
in `DEFAULT_MODES`, and to `auto` when it has none. An explicit setting
always wins, so a repo can still say `"dupes": "required"`.
`isProviderDeclared` is whether the repo's `package.json` names the
analyzer's provider; only a provider-conditional default reads it.
*/
export function analyzerMode(
  analyzers: Readonly<Record<string, AnalyzerMode>>,
  tool: string,
  isProviderDeclared: boolean,
): AnalyzerMode {
  return (
    analyzers[tool] ??
    resolveDefault(DEFAULT_MODES[tool] ?? 'auto', isProviderDeclared)
  );
}

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/**
Every package name a `package.json` declares, across all four dependency
fields. Takes the already-parsed manifest rather than a path so it stays
pure; the caller owns the read. A malformed manifest yields an empty set,
which degrades to "nothing was asked for" — the conservative direction, since
the alternative would invent a demand the repo never made.
*/
export function declaredProviders(manifest: unknown): ReadonlySet<string> {
  const names = new Set<string>();
  if (!isRecord(manifest)) {
    return names;
  }
  for (const field of DEPENDENCY_FIELDS) {
    const section = manifest[field];
    if (!isRecord(section)) {
      continue;
    }
    for (const name of Object.keys(section)) {
      names.add(name);
    }
  }
  return names;
}
