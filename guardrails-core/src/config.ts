/**
Per-repo policy (`guardrails.config.json`, §3.3/§10.3). Records the choices
that let the solo→team transition be a config flip, not a rewrite. Every
field has a safe default so a missing or partial file still yields a working
config; unknown or wrongly-typed values are ignored defensively.
*/

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { auditKinds, type AuditKind } from './audit.js';
import { DEFAULT_STOP_GRACE_SECONDS } from './exec.js';
import type { GateConfig } from './gate-decision.js';
import type { Dialect } from './hook-io.js';
import { makeIsLoose } from './loose-rules.js';
import { parseJsonText } from './json-file.js';
import { fromList, parseEntryList, type ParsedEntry } from './parse-list.js';
import type { StackConfig, WholeProjectTrigger } from './packs/pack.js';
import {
  STACK_PACK_IDS,
  defaultTrigger,
  isStackPackId,
} from './packs/stacks.js';
import { namesIn } from './packs/names.js';
import { parseSwiftStackKeys } from './packs/swift-stack-keys.js';
import {
  type AnalyzerMode,
  type Rung,
  isRung,
} from './verify/analyzer-policy.js';
import {
  CACHE_INVALIDATIONS,
  type CacheInvalidation,
} from './verify/incremental-cache.js';
import {
  DEFAULT_MUTATION_SCOPE,
  type MutationScopeSettings,
} from './verify/mutate-ranges.js';

/**
One reviewed diff-auditor exemption: the finding key plus why it is allowed.
*/
export interface SanctionedSuppression {
  /**
  Exact `file|kind|text` finding key this exempts.
  */
  key: string;
  /**
  Human-readable justification; blank or missing drops the entry.
  */
  reason: string;
  /**
  How many occurrences of this exact finding the grant covers. Defaults to 1.
  */
  count?: number;
}

/**
One reviewed exemption covering a whole FILE and one suppression kind, for
generated code (#39). Deliberately narrower in config surface than
`SanctionedSuppression` and broader in effect:

- no `count`, because a generated file's occurrence count changes on every
  regeneration and `sanctionCountDrift` would fail the build each time. That
  churn is the defect this exists to remove.
- no suppression TEXT, because a generator that changes its cast shape
  across versions would silently invalidate a text-pinned grant.
- an exact `path`, never a glob: a glob can start covering a hand-written
  file added later, widening the grant with nobody re-reviewing it.

Its only safeguard is review, which is why `reason` matters more here than on
a keyed grant, not less.
*/
export interface SanctionedFile {
  /**
  Exact repo-relative, POSIX-separated path, as `AuditFinding.file` carries it.
  */
  path: string;
  /**
  The single suppression kind this file is exempt from.
  */
  kind: AuditKind;
  /**
  Why the file's suppressions are unavoidable; blank or missing drops the entry.
  */
  reason: string;
}

/**
Outcome of parsing a `sanctionedSuppressions` array: the entries that
validated, and a human-readable reason for each that did not. Splitting the
result (rather than silently dropping malformed entries, as the gate's
`valid`-only consumers must) lets the CI sanctions check surface mistakes
instead of hiding them.
*/
export interface SanctionParseResult {
  valid: SanctionedSuppression[];
  /**
  Path-scoped grants (`sanctionedFiles`), kept apart from the keyed ones.
  */
  files: SanctionedFile[];
  /**
  The developer's `fixerTools` grants, so the CI check can show a reviewer the
  new ones.
  */
  tools: FixerTool[];
  malformed: string[];
}

/**
See `RepoConfig.mutationLock`.
*/
export interface MutationLockConfig {
  commitWaitSeconds: number;
  pushWaitSeconds: number;
  /**
  How long a locked stryker run that the gate stops -- on a forwarded
  signal, at the hook deadline, or at the end of the commit rung's
  mutation budget -- gets to write its partial incremental report and exit
  after its one SIGINT, before its process group is SIGKILLed (`exec.ts`,
  `stopGroup`). The commit rung's budget ends this long, plus 20 seconds,
  before the hook deadline (`hook-deadline.ts`, #317).
  */
  stopGraceSeconds: number;
  /**
  A fixed cap on how long `guardrails lock` may hold the lock (#421), in
  place of the one its history gives: `0` for no cap. Absent: the cap is
  learnt from the command's past holds (`hold-cap.ts`).
  */
  maxHoldSeconds?: number | undefined;
  /**
  The least a cap learnt from history may be (#421).
  */
  minHoldSeconds: number;
}

/**
See `RepoConfig.mutationCache`.
*/
interface MutationCacheConfig {
  invalidation: CacheInvalidation;
  /**
  A shell command that fetches a seed for a missing cache into
  `$GUARDRAILS_SEED_DIR` (#157); `undefined`, the default, seeds nothing.
  */
  seedFrom: string | undefined;
  /**
  How long `seedFrom` may run before the gate gives up on it and runs cold.
  */
  seedTimeoutSeconds: number;
  /**
  Packages whose installed versions count in the mutation-cache
  fingerprint beyond the runtime dependencies and the built-in test stack
  (#177) -- a test-time plugin that list does not know, say. Each is
  followed transitively, like the rest.
  */
  verdictDependencies: string[];
  /**
  How many modules the import graph may trace to find the tests a changed
  test-support file reaches (#197, `verify/importing-tests.ts`). Past it,
  the change discards the whole cache, as an untraceable one does. A
  positive integer; anything else keeps the default, 5000.
  */
  maxTracedModules: number;
  /**
  Module specifiers the runtime provides with no file behind them, such as
  workerd's `cloudflare:workers` (#265). TypeScript cannot resolve one, so
  a test that reaches it could not be traced, and a changed test-support
  file discarded the whole cache. Each listed name, matched exactly, is
  passed over like a built-in. The non-blank strings of an array, trimmed;
  anything else is none.
  */
  runtimeModules: string[];
}

/**
See `RepoConfig.mutationTimeouts`.
*/
interface MutationTimeoutsConfig {
  /**
  How many timed-out mutants one stryker run re-tests alone before counting
  them killed. A whole number; `0` re-tests none. Anything else keeps the
  default, 10. A timeout past it is not killed: it is reported as
  `stryker/timeout-unexamined` (#254), so `0` reports every one.
  `--retest-all` lifts it for one run, and it does not apply to a cold
  push, ci or verify run (#379), `0` included.
  */
  retestLimit: number;
}

/**
See `RepoConfig.ship`.
*/
interface ShipConfig {
  /**
  Shell commands run in order, from the repository root, before the push
  gate; the first to fail stops the push. Empty by default, which runs
  nothing. See `preflight.ts`.
  */
  preflight: string[];
  /**
  What was dropped from `preflight` because it was not a command, one line
  each, for ship and `guardrails preflight` to report. A malformed entry is
  skipped rather than failing the push: the gate after it still runs.
  */
  warnings: string[];
  /**
  The names of checks that are human gates (#264): a check that fails
  until someone adds a label or an approval, and that re-runs when they
  do. When every failed check of a `ci-red` is one of these, ship
  advises `wait` rather than a rebase. Empty by default.
  */
  labelGatedChecks: string[];
}

/**
See `RepoConfig.fixerCheck`.
*/
interface FixerCheckConfig {
  /**
  Repo-relative globs of test files every `fixer-check` runs, beside the
  tests that cover the files it judges (#338): tests the import graph
  cannot connect to a change, such as an architecture test that reads the
  filesystem rather than importing the module it checks. Empty by default.
  */
  alwaysRun: string[];
}

/**
See `RepoConfig.stacks`.
*/
interface StacksConfig {
  /**
  The `stacks` block, entry by entry, or `undefined` when the repository
  configured none it can use. `undefined` is not an empty list: it means
  the one implicit TypeScript stack at the root, which is the behaviour
  from before stacks existed, so a broken block can never turn the
  TypeScript gates off.
  */
  configured: StackConfig[] | undefined;
  /**
  What was dropped from `stacks` and why, one line each. Every rung
  reports each as an error (`guardrails/stack-malformed`): what was
  dropped gates nothing.
  */
  warnings: string[];
}

export interface RepoConfig {
  baseBranch: string;
  maxAttempts: number;
  recurThreshold: number;
  graduationThreshold: number;
  fastFixer: string;
  thoroughFixer: string;
  /**
  The agent a structural finding (`isStructural`, a fallow clone group) is
  handed to: it removes the copy, where the fixers may only edit lines.
  */
  structuralFixer: string;
  /**
  Exact rule-ids to treat as loose (route to the thorough fixer from attempt
  1), *extending* the built-in default classification in `loose-rules.ts`.
  For house rules the built-in set doesn't know about.
  */
  looseRules: string[];
  /**
  Per-analyzer opt-in (Phase E piece 1). Keyed by the analyzer's `tool` name
  (`eslint`, `tsc`, `knip`, `dependency-cruiser`, `stryker`). An unlisted
  analyzer is `auto`: it runs if its binary resolves, and a failure to
  resolve is an error only when the repo's own `package.json` declares the
  provider. `required` restores the unconditional hard error; `off` skips it
  entirely. Empty by default. See `verify/analyzer-policy.ts`.
  */
  analyzers: Record<string, AnalyzerMode>;
  /**
  Per-analyzer cadence overrides, from the object form of an `analyzers`
  entry: `{"stryker": {"mode": "required", "rung": "push"}}`.
  
  Separate from `analyzers` rather than folded into it because the mode is
  consumed by `decideAnalyzer` and the rung by `selectAnalyzers` — two
  decisions, in two places, that happen to share a config key. Empty by
  default, which leaves every analyzer on the rung the built-in table
  declares. See `VerifyOptions.analyzerRungs` for why this is a choice rather
  than a moved default (#61).
  */
  analyzerRungs: Record<string, Rung>;
  /**
  Per-analyzer ceilings (#182), from the `until` of an `analyzers` entry's
  object form: `{"stryker": {"mode": "required", "rung": "push", "until":
  "push"}}` runs stryker at push and not at ci. The highest rung the
  analyzer runs at, where `rung` is the lowest.
  
  The one setting that lets a higher rung check LESS than a lower one, so
  it is explicit and per analyzer, and it is for one case: a repository
  whose CI runs that tool over the whole scope in a job of its own. Empty by
  default, which caps nothing. A ceiling below the analyzer's floor is
  reported by `runVerify` and caps nothing; one that is not a rung is
  dropped here.
  */
  analyzerCeilings: Record<string, Rung>;
  /**
  Reviewed, checked-in escape hatch for the diff-auditor: exact
  `file|kind|text` keys of suppressions a human has deliberately sanctioned
  (e.g. a mutation-exclusion around a hand-written lexer). ONLY the commit
  gate consults it — the Stop gate has a tighter, per-fix-loop snapshot
  baseline, so a fixer still cannot add one mid-loop. Empty by default.
  
  Every entry carries a written `reason`: a bare key is unreviewable, and a
  reviewer cannot tell a proven-equivalent mutant from "the agent got stuck".
  Entries missing a key, a non-blank reason, or (when present) a positive
  integer `count` are DROPPED — failing closed, so a malformed or unjustified
  exemption simply does not apply. The gate spends `count` as a budget (one
  grant exempts exactly that many occurrences of the finding, not every
  occurrence in the file) — see `runCommitGate` in `gate.ts`. Adding an entry,
  or raising an existing one's `count`, is a new grant that a human approves
  by merging the pull request (`guardrails sanctions-check`); it cannot be
  self-granted.
  */
  sanctionedSuppressions: SanctionedSuppression[];
  /**
  Path-scoped exemptions for generated files (#39). Unlike
  `sanctionedSuppressions` these carry no occurrence budget — a generated
  file's count changes on every regeneration, and making the adopter track it
  was the defect. Broader in effect and narrower in config surface; see
  `SanctionedFile`. Empty by default.
  */
  sanctionedFiles: SanctionedFile[];
  /**
  MCP tools a capability-locked fixer may call (#319); see `FixerTool`.
  Malformed and duplicated entries are dropped, failing closed. Empty by
  default.
  */
  fixerTools: FixerTool[];
  distribution: 'solo' | 'team';
  /**
  Consumed by exactly two commands in `cli-core.ts`: `gateCommitCommand`
  (`gate --mode=commit`, run by `.husky/pre-commit`) and
  `gatePreToolUseCommand` (`gate --mode=pretooluse`, the Copilot commit/push
  gate). It governs whether a *failing gate on those two surfaces* blocks
  (`block` → non-zero exit from `gate --mode=commit`; a deny payload from
  `gate --mode=pretooluse`) or only warns (`warn` → zero exit; an allow with
  a stderr note from `gate --mode=pretooluse`, since a deny payload IS the
  block on both hook dialects — there is no "allow, but say this" channel).
  Under `warn`, both commands still print every violation and every added
  suppression in full — `gateCommitCommand` before returning 0,
  `gatePreToolUseCommand` on stderr — and both then state outright that they
  are not blocking and which setting makes them enforce, so a passing result
  is never mistakable for a clean gate.
  This repo's own CI does not currently invoke either command — its
  `Guardrails verify` step calls bare `verify`, which does not consult this
  field at all and always fails the build on an error-severity violation.
  
  Enforcement lives entirely in those two commands' exit code / deny
  payload: no hook definition or workflow template encodes the policy
  separately, so config and wiring cannot drift apart — anything that later
  shells out to `gate --mode=commit` (a CI step, a different git hook)
  inherits the enforcement decision for free, without reading this field.
  
  It deliberately does NOT gate the Claude Code Stop loop — that loop is the
  flagship local feature and always runs regardless of `enforcement`; its
  safety comes from the bounded attempt counter and the `--no-verify`
  bypass, not from this flag. Softening the Stop loop under `warn` would be
  switching the feature off rather than making it advisory, which is a
  different decision than this field exists to make. `toGateConfig`
  intentionally does not forward it.
  
  Parsed asymmetrically: absent → `warn`, present but invalid → `block`.
  See `pickEnforcement`.
  */
  enforcement: 'warn' | 'block';
  /**
  How long a hook-driven gate (`gate --mode=stop|pretooluse`) may run before
  it stops its analyzers and decides on what it has.
  
  Every host treats a hook TIMEOUT as fail-open -- Claude Code, Codex and
  Copilot all let the tool through, or the turn end -- so a gate that is
  still running when the host gives up has decided nothing. Finishing first
  is the only way to fail closed. Keep it below the hook `timeout` in the
  host wiring (300 in every template guardrails scaffolds); a consumer who
  raises one raises both.
  
  It counts from the CLI process's start, and a delegated run inherits the
  outer one (`GUARDRAILS_HOOK_DEADLINE`) rather than starting its own. At
  the PreToolUse commit rung, stryker gets what is left of it as a budget
  (`mutationBudgetEnd`, #317).
  */
  hookDeadlineSeconds: number;
  /**
  How long a stryker run waits for the machine-wide mutation lock, per rung
  (see `mutation-lock.ts`). Commit is short because a commit cannot wait
  hours and a deferred commit escapes nothing -- push and CI re-mutate the
  whole branch. Push is long because it is the rung that must not defer.
  The lock PATH is deliberately not here: which lock to share is a property
  of the machine (`GUARDRAILS_GATE_LOCK`), and a per-repo path would split
  the one queue the lock exists for. `stopGraceSeconds` is how long a
  stopped holder gets to save its partial report before it is killed.
  The commit rung never waits past its mutation budget, whichever is
  shorter (#317).
  */
  mutationLock: MutationLockConfig;
  /**
  How stryker's incremental cache survives a change to the tests (#156).
  `targeted`, the default, keeps a cached kill whose killing tests all sit
  in unchanged test files and re-tests everything else. Under it a changed
  test-support file (#197) costs only the kills of the tests that import
  it, traced through at most `maxTracedModules` modules (default 5000); a
  setup file, config, mock, snapshot or data fixture, a helper no test
  imports, or a graph that cannot be traced still discards everything; a
  module the runtime provides with no file behind it goes in
  `runtimeModules` (#265), or every trace that reaches it fails.
  `any-test-change` discards the whole cache once any test or test-support
  file changed, which is the behaviour before #156. An unknown value keeps
  the default. See
  `verify/prepare-cache.ts`, and docs/adoption.md ("The mutation cache
  between runs").
  
  `seedFrom` (#157) is opt-in: a command that fetches CI's report when a
  worktree has no cache, run for at most `seedTimeoutSeconds` (default 120).
  See `verify/seed-cache.ts`.
  */
  mutationCache: MutationCacheConfig;
  /**
  What the gate does with a stryker `Timeout` (#202). After the run, each
  timeout this run measured that no test is named as killing -- a
  hit-limit timeout excepted -- is re-tested once more, alone, in one extra
  stryker run, and only one that times out again stays killed; the rest
  are scored as the re-run found them. At most `retestLimit` (default 10)
  are re-tested per run; each one past it is reported as
  `stryker/timeout-unexamined` rather than killed (#254), and `0` reports
  them all. A push, ci or verify run that reused fewer verdicts from the
  cache than it measured is cold, and re-tests every one (#379). See
  `verify/timeout-retest.ts`, and docs/adoption.md
  ("Timed-out mutants").
  */
  mutationTimeouts: MutationTimeoutsConfig;
  /**
  How far stryker's `--mutate` narrows to the lines a change touched (#155).
  `lines` (default `true`) mutates each changed file's diff hunks, padded by
  `padding` lines (default 5) on each side, and mutates the file whole once
  those ranges cover more than `wholeFileAbove` of it (default 0.4).
  `enclosing` (default `true`, #196) widens each hunk to the function or
  top-level statement around it and adds the declarations of exports whose
  callers the change removed; `false` keeps the padded hunks alone. Files
  new since the base are always whole. `lines: false` mutates every changed
  file whole, the behaviour before #155. A value of the wrong type or out of
  range keeps that key's default. See `verify/mutate-ranges.ts`, and
  docs/adoption.md ("Mutating changed lines").
  */
  mutationScope: MutationScopeSettings;
  /**
  Deny a Claude Code Bash call that WAITS in the foreground -- `gh pr checks
  --watch`, `gh run watch`, a `kill -0`/`pgrep` wait loop, a long `sleep`,
  `guardrails ship` -- unless it runs with `run_in_background`. See
  `foreground-wait.ts` for why: a foreground wait hits the tool timeout and
  re-wakes the agent every ten minutes, and each wake after the five-minute
  prompt-cache window re-pays its whole context. Backgrounded, the host wakes
  it once, when the command exits.
  
  On unless set to exactly `false` -- a typo keeps the denial, the
  more-checking direction like every other field here.
  */
  denyForegroundWaits: boolean;
  /**
  The longest foreground `sleep` allowed, in seconds, when
  `denyForegroundWaits` is on. A short sleep is a pause; a long one is a wait.
  */
  foregroundSleepLimitSeconds: number;
  /**
  What `guardrails ship` and the pre-push hook run before the push gate
  (#243): cheap checks whose failure should not cost a wait for the gate
  lock. See `ShipConfig`.
  */
  ship: ShipConfig;
  /**
  What `guardrails fixer-check` runs besides the checks behind a manifest
  (#338). See `FixerCheckConfig`.
  */
  fixerCheck: FixerCheckConfig;
  /**
  The repository's stacks: which directory is gated by which language pack
  (`packs/pack.ts`). See `StacksConfig`.
  */
  stacks: StacksConfig;
  /** Copilot model id for the fast/thorough fixer .agent.md (the tier ladder on
  Copilot). Unset → omit `model` so the agent loads on Copilot's default. */
  copilotFastModel?: string;
  copilotThoroughModel?: string;
}

export function defaultConfig(): RepoConfig {
  return {
    baseBranch: 'main',
    maxAttempts: 3,
    recurThreshold: 3,
    graduationThreshold: 3,
    fastFixer: 'guardrail-fixer',
    thoroughFixer: 'guardrail-fixer-thorough',
    structuralFixer: 'guardrail-refactorer',
    looseRules: [],
    analyzers: {},
    analyzerRungs: {},
    analyzerCeilings: {},
    sanctionedSuppressions: [],
    sanctionedFiles: [],
    fixerTools: [],
    distribution: 'solo',
    enforcement: 'warn',
    hookDeadlineSeconds: 240,
    mutationLock: {
      commitWaitSeconds: 60,
      pushWaitSeconds: 10_800,
      stopGraceSeconds: DEFAULT_STOP_GRACE_SECONDS,
      minHoldSeconds: 1200,
    },
    mutationCache: {
      invalidation: 'targeted',
      seedFrom: undefined,
      seedTimeoutSeconds: 120,
      verdictDependencies: [],
      maxTracedModules: 5000,
      runtimeModules: [],
    },
    mutationTimeouts: { retestLimit: 10 },
    mutationScope: { ...DEFAULT_MUTATION_SCOPE },
    denyForegroundWaits: true,
    foregroundSleepLimitSeconds: 120,
    ship: { preflight: [], warnings: [], labelGatedChecks: [] },
    fixerCheck: { alwaysRun: [] },
    stacks: { configured: undefined, warnings: [] },
  };
}

/**
Parse a `guardrails.config.json` TEXT into its sanction list, defensively.
Shared by `loadConfig` (which keeps only `.valid`, so the gate still fails
closed on a malformed entry) and the CI sanctions check, which reads the
base revision of the file out of git rather than off disk and additionally
reports `.malformed` so a mistake is visible instead of silently dropped.
*/
export function parseSanctionsJson(text: string): SanctionParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      valid: [],
      files: [],
      tools: [],
      malformed: ['config is not valid JSON'],
    };
  }
  if (!isRecord(raw)) {
    return { valid: [], files: [], tools: [], malformed: [] };
  }
  const keyed = pickSanctions(raw.sanctionedSuppressions);
  const paths = pickSanctionedFiles(raw.sanctionedFiles);
  const tools = pickFixerTools(raw.fixerTools);
  return {
    valid: keyed.valid,
    files: paths.files,
    tools: tools.tools,
    // Every list of complaints reaches the CI check together: a malformed path
    // grant or tool grant is as invisible-but-broken as a malformed keyed one.
    malformed: [...keyed.malformed, ...paths.malformed, ...tools.malformed],
  };
}

/**
True when `value` is present and NOT a positive integer — i.e. malformed.
`Number.isInteger` never coerces (it returns `false`, never throws, for any
non-number type), so it alone already implies "not a valid count" for a
non-number `value` — a separate `typeof value !== 'number'` clause would be
fully subsumed by it and is deliberately omitted. The cast on the second
operand is sound (not merely convenient): `||` only evaluates it once
`!Number.isInteger(value)` is false, i.e. once `value` is already known, at
runtime, to be a number — `Number.isInteger`'s signature just can't express
that as a type guard for TypeScript to narrow on.
*/
function isMalformedCount(value: unknown): boolean {
  return (
    value !== undefined &&
    (!Number.isSafeInteger(value) || (value as number) <= 0)
  );
}

/** Parse one raw sanction entry: either a valid suppression, or a
human-readable reason it is malformed (`entry <position>: ...`). */
function parseSanctionEntry(
  entry: unknown,
  position: number,
): ParsedEntry<SanctionedSuppression> {
  if (!isRecord(entry)) {
    return { malformed: `entry ${position}: not an object` };
  }
  const { key, reason, count } = entry;
  if (typeof key !== 'string' || key.trim() === '') {
    return { malformed: `entry ${position}: missing key` };
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    return { malformed: `entry ${position}: missing reason` };
  }
  if (isMalformedCount(count)) {
    return {
      malformed: `entry ${position}: count must be a positive integer`,
    };
  }
  return {
    value: typeof count === 'number' ? { key, reason, count } : { key, reason },
  };
}

/**
A string carrying something. Written as a type guard rather than inline
`typeof x !== 'string' || !x.trim()` checks so the `typeof` half stays
KILLABLE: forcing it true makes `.trim()` run on a non-string and throw,
which a test observes. Inline behind an `||`, the same clause is a provably
equivalent mutant, because a non-string fails the check that follows anyway
— the shape this repo has had to sanction repeatedly elsewhere.
*/
function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
Parse one `sanctionedFiles` entry. A `count` is REJECTED rather than ignored:
removing the count churn is the whole reason this grant exists (#39), and
silently dropping one would leave an adopter believing they had bounded a
grant that is in fact unbounded.
*/
function parseSanctionedFile(
  entry: unknown,
  position: number,
): ParsedEntry<SanctionedFile> {
  if (!isRecord(entry)) {
    return { malformed: `sanctionedFiles ${position}: not an object` };
  }
  const { path: filePath, kind, reason, count } = entry;
  if (!isNonBlankString(filePath)) {
    return { malformed: `sanctionedFiles ${position}: missing path` };
  }
  // No `typeof kind === 'string'` guard: the Set rejects every non-string on
  // its own, so the clause would be a provably equivalent mutant rather than a
  // check.
  if (!auditKinds().has(kind as AuditKind)) {
    return {
      malformed: `sanctionedFiles ${position}: unknown kind ${String(kind)}`,
    };
  }
  if (!isNonBlankString(reason)) {
    return { malformed: `sanctionedFiles ${position}: missing reason` };
  }
  if (count !== undefined) {
    return {
      malformed:
        `sanctionedFiles ${position}: count is not supported — a path grant ` +
        `covers every occurrence, which is what removes the churn`,
    };
  }
  return { value: { path: filePath, kind: kind as AuditKind, reason } };
}

function pickSanctionedFiles(value: unknown): {
  files: SanctionedFile[];
  malformed: string[];
} {
  const { values, malformed } = parseEntryList(value, parseSanctionedFile);
  return { files: values, malformed };
}

/**
One MCP tool the developer lets a capability-locked fixer call (#319). The
lock denies a fixer every MCP tool; this is the grant that opens one, and
`init` writes the name into each generated fixer's tool list.

A grant of the same nature as a sanction: the developer gives it, nobody
self-grants it, and the fixer scope-lock denies edits to the policy file.
*/
export interface FixerTool {
  /**
  The host's full tool name, `mcp__<server>__<tool>`.
  */
  name: string;
  /**
  Why a fixer needs it; blank or missing drops the entry.
  */
  reason: string;
  /**
  `name` split by `mcpToolParts`, for a host that spells the tool
  `<server>/<tool>` (Copilot). Derived, never read from the file.
  */
  server: string;
  tool: string;
}

/**
An MCP tool's full name as Claude and Codex spell it, as one run of word
characters and hyphens. Anchored at both ends so a newline cannot carry a
second name past the check.
*/
const MCP_TOOL_CHARACTERS = /^mcp__[\w-]+$/;

/**
Split `mcp__<server>__<tool>` into its server and tool, or `undefined` when
the name is not that shape. The server ends at the first `__` after its
first character, the way the host joins the two.

A scan rather than one `^mcp__[\w-]+__[\w-]+$` pattern: `\w` holds `_`, so
that pattern backtracks over every way to place the separator.
*/
export function mcpToolParts(
  name: string,
): { server: string; tool: string } | undefined {
  if (!MCP_TOOL_CHARACTERS.test(name)) {
    return undefined;
  }
  const rest = name.slice('mcp__'.length);
  const separator = rest.indexOf('__', 1);
  return separator === -1 || separator + 2 === rest.length
    ? undefined
    : { server: rest.slice(0, separator), tool: rest.slice(separator + 2) };
}

/**
Parse one `fixerTools` entry. `granted` holds the names already accepted, so
a second entry for one name is reported rather than kept: two reasons for
one grant leave a reviewer unsure which was agreed.
*/
function parseFixerTool(
  entry: unknown,
  position: number,
  granted: ReadonlySet<string>,
): ParsedEntry<FixerTool> {
  if (!isRecord(entry)) {
    return { malformed: `fixerTools ${position}: not an object` };
  }
  const { name, reason } = entry;
  if (!isNonBlankString(name)) {
    return { malformed: `fixerTools ${position}: missing name` };
  }
  const parts = mcpToolParts(name);
  if (parts === undefined) {
    return {
      malformed:
        `fixerTools ${position}: ${name} is not an MCP tool name ` +
        `(mcp__<server>__<tool>)`,
    };
  }
  if (!isNonBlankString(reason)) {
    return { malformed: `fixerTools ${position}: missing reason` };
  }
  if (granted.has(name)) {
    return { malformed: `fixerTools ${position}: duplicate name ${name}` };
  }
  return { value: { name, reason, ...parts } };
}

/**
The valid `fixerTools` entries, and a complaint for each dropped one.
Exported for `init`, which writes the granted tools into the fixer files.
*/
export function pickFixerTools(value: unknown): {
  tools: FixerTool[];
  malformed: string[];
} {
  const granted = new Set<string>();
  const { values, malformed } = parseEntryList(value, (entry, position) => {
    const parsed = parseFixerTool(entry, position, granted);
    if ('value' in parsed) {
      granted.add(parsed.value.name);
    }
    return parsed;
  });
  return { tools: values, malformed };
}

function pickSanctions(
  value: unknown,
): Pick<SanctionParseResult, 'valid' | 'malformed'> {
  const { values, malformed } = parseEntryList(value, parseSanctionEntry);
  return { valid: values, malformed };
}

function pickStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** Module-local on purpose. The shared `is-record.ts` is what other modules
import; this copy stays unexported because it carries a sanctioned mutation
suppression whose equivalence argument is about THIS file's `pick*`
fallbacks, and because exporting a second `isRecord` into the graph is an
ambiguity the dead-code analyzer reports (it surfaced when `verify/` grew an
edge to this module in #103). */
function isRecord(value: unknown): value is Record<string, unknown> {
  // Equivalent mutant on the `typeof value === 'object'` half: a primitive that
  // slips through is still read field-by-field with `pick*` fallbacks, so every
  // field lands on its default — the same result as rejecting the value here.
  // Stryker disable next-line ConditionalExpression
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickString<T extends string>(
  value: unknown,
  fallback: T,
  allowed?: readonly T[],
): T {
  if (typeof value !== 'string') {
    return fallback;
  }
  if (allowed && !allowed.includes(value as T)) {
    return fallback;
  }
  return value as T;
}

/** The three modes, as a list rather than three comparisons -- the type is the
authority, this is the runtime witness of it. */
const ANALYZER_MODES: ReadonlySet<AnalyzerMode> = new Set([
  'off',
  'auto',
  'required',
]);

function isAnalyzerMode(value: unknown): value is AnalyzerMode {
  return ANALYZER_MODES.has(value as AnalyzerMode);
}

/**
Walk the `analyzers` block, resolving each tool's raw entry through `pick` —
`undefined` drops the entry. Shared by `pickAnalyzers` and
`pickAnalyzerRungs`, which read two different fields (the mode/boolean
shorthand vs the cadence rung) out of the same per-tool shape; the `dupes`
analyzer flagged the record-walking skeleton itself as a 7-line clone the
moment the second one was written, in the same spirit `parseEntryList`
already does for the sanction lists below.
*/
function pickAnalyzerField<T>(
  value: unknown,
  pick: (raw: unknown) => T | undefined,
): Record<string, T> {
  if (!isRecord(value)) {
    return {};
  }
  const picked: Record<string, T> = {};
  for (const [tool, raw] of Object.entries(value)) {
    const resolved = pick(raw);
    if (resolved !== undefined) {
      picked[tool] = resolved;
    }
  }
  return picked;
}

/**
Parse the `analyzers` block. `true`/`false` are accepted as the natural
shorthand for `required`/`off`. Anything else is DROPPED rather than
defaulted, so a typo'd value falls back to `auto` (the analyzer keeps
running) instead of silently disabling a guard — failing toward more
checking, like every other defensive path in this file.
*/
export function pickAnalyzers(value: unknown): Record<string, AnalyzerMode> {
  return pickAnalyzerField(value, (raw) => {
    if (raw === true) {
      return 'required';
    }
    if (raw === false) {
      return 'off';
    }
    if (isAnalyzerMode(raw)) {
      return raw;
    }
    // The long form: `{"mode": "required", "rung": "push"}`. A `mode` this
    // does not recognise is dropped exactly as a bad string form is, leaving
    // the analyzer at `auto` — the more-checking answer.
    return isRecord(raw) && isAnalyzerMode(raw.mode) ? raw.mode : undefined;
  });
}

/**
Parse one rung field out of the object form of each `analyzers` entry:
`rung`, the floor, or `until`, the ceiling (#182).

A rung this does not recognise is DROPPED rather than defaulted, so a typo
leaves the built-in table's floor in place, or the analyzer uncapped. That
is the more-checking direction for both, and it is worth being explicit
about: the failure mode of guessing would be silently moving a guard to a
rung that runs it LESS often, which is the one outcome an adopter would
not notice.
*/
function pickAnalyzerRungs(
  value: unknown,
  field: 'rung' | 'until',
): Record<string, Rung> {
  return pickAnalyzerField(value, (raw) => {
    const rung = isRecord(raw) ? raw[field] : undefined;
    return isRung(rung) ? rung : undefined;
  });
}

/**
Parse `enforcement`, asymmetrically and on purpose. ABSENT falls back to the
caller's default (`'warn'`): a new adopter should not be blocked by a gate
they never asked for, and that humane default is deliberate. PRESENT but not
one of the two valid values — `"Block"`, `"blocked"`, `true` — resolves to
`'block'` instead, because an author who typed the field meant to configure
enforcement, and a typo must never be the thing that silently turns a gate
advisory. Both directions fail toward more checking, like every other
defensive path in this file; only the absent case can produce `'warn'`.
*/
function pickEnforcement(
  value: unknown,
  fallback: RepoConfig['enforcement'],
): RepoConfig['enforcement'] {
  if (value === undefined) {
    return fallback;
  }
  return value === 'warn' ? 'warn' : 'block';
}

function pickNumber(value: unknown, fallback: number): number {
  // Equivalent mutant on the `typeof value === 'number'` half: Number.isFinite
  // does NOT coerce, so a non-number is rejected by the second half regardless.
  // Stryker disable next-line ConditionalExpression
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
A finite number above zero, else the fallback.
*/
function pickPositive(value: unknown, fallback: number): number {
  const number = pickNumber(value, fallback);
  return number > 0 ? number : fallback;
}

/**
`pickPositive`, for a count: a fraction keeps the default too.
*/
function pickPositiveInteger(value: unknown, fallback: number): number {
  const number = pickPositive(value, fallback);
  return Number.isSafeInteger(number) ? number : fallback;
}

/**
A whole number -- `0` included -- else the fallback.
*/
function pickWholeNumber(value: unknown, fallback: number): number {
  const number = pickNumber(value, fallback);
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

/**
`mutationTimeouts`, key by key; anything unrecognised keeps the default.
*/
function pickMutationTimeouts(
  value: unknown,
  defaults: MutationTimeoutsConfig,
): MutationTimeoutsConfig {
  const section = isRecord(value) ? value : {};
  return {
    retestLimit: pickWholeNumber(section.retestLimit, defaults.retestLimit),
  };
}

/**
`mutationLock`, key by key. `GUARDRAILS_GATE_LOCK_TIMEOUT` was the push
wait's only knob while the lock lived in the shell hook, so it is still
read -- below the config key, above the default -- and a setup that relied
on it keeps working.
*/
function pickMutationLock(
  value: unknown,
  defaults: MutationLockConfig,
  environment: Readonly<Record<string, string | undefined>>,
): MutationLockConfig {
  const section = isRecord(value) ? value : {};
  const legacyPush = pickPositive(
    Number(environment.GUARDRAILS_GATE_LOCK_TIMEOUT),
    defaults.pushWaitSeconds,
  );
  return {
    commitWaitSeconds: pickPositive(
      section.commitWaitSeconds,
      defaults.commitWaitSeconds,
    ),
    pushWaitSeconds: pickPositive(section.pushWaitSeconds, legacyPush),
    stopGraceSeconds: pickPositive(
      section.stopGraceSeconds,
      defaults.stopGraceSeconds,
    ),
    ...pickMaxHold(section.maxHoldSeconds),
    minHoldSeconds: pickPositiveInteger(
      section.minHoldSeconds,
      defaults.minHoldSeconds,
    ),
  };
}

/**
`maxHoldSeconds` as a whole number, `0` included, or no key at all: no
default sets one, so a hold's cap is learnt unless the config fixes it.
*/
function pickMaxHold(
  value: unknown,
): Pick<MutationLockConfig, 'maxHoldSeconds'> {
  const maxHoldSeconds = pickWholeNumber(value, -1);
  return maxHoldSeconds < 0 ? {} : { maxHoldSeconds };
}

/**
`mutationCache`, key by key; anything unrecognised keeps the default.
*/
function pickMutationCache(
  value: unknown,
  defaults: MutationCacheConfig,
): MutationCacheConfig {
  const section = isRecord(value) ? value : {};
  return {
    invalidation: pickString(
      section.invalidation,
      defaults.invalidation,
      CACHE_INVALIDATIONS,
    ),
    seedFrom: pickCommand(section.seedFrom),
    seedTimeoutSeconds: pickPositive(
      section.seedTimeoutSeconds,
      defaults.seedTimeoutSeconds,
    ),
    verdictDependencies: pickNames(section.verdictDependencies),
    maxTracedModules: pickPositiveInteger(
      section.maxTracedModules,
      defaults.maxTracedModules,
    ),
    runtimeModules: pickNames(section.runtimeModules),
  };
}

/**
The non-blank strings of an array, trimmed; anything else is none.
*/
function pickNames(value: unknown): string[] {
  return Array.isArray(value) ? namesIn(value) : [];
}

/**
`ship`, defensively: anything but an object with an array `preflight`
runs nothing. Each entry that is not a non-blank string is dropped, and
named by its 1-based position in a warning. `labelGatedChecks` keeps the
non-blank strings of its list, trimmed; anything else names none.
*/
function pickShip(value: unknown): ShipConfig {
  const section = isRecord(value) ? value : {};
  const entries: unknown[] = Array.isArray(section.preflight)
    ? section.preflight
    : [];
  const { values, malformed } = parseEntryList(entries, (entry, position) => {
    const command = pickCommand(entry);
    return command === undefined
      ? {
          malformed: `ship.preflight entry ${String(position)} is not a command; ignored`,
        }
      : { value: command.trim() };
  });
  return {
    preflight: values,
    warnings: malformed,
    labelGatedChecks: pickNames(section.labelGatedChecks),
  };
}

/**
`fixerCheck`, defensively: anything but an object with a list `alwaysRun`
runs no extra test, and an entry that is blank or not a string is dropped.
*/
function pickFixerCheck(value: unknown): FixerCheckConfig {
  return { alwaysRun: pickNames(isRecord(value) ? value.alwaysRun : []) };
}

const WHOLE_PROJECT_TRIGGERS: readonly WholeProjectTrigger[] = [
  'always',
  'stack-changes',
];

/**
A stack's `root` as a repo-relative POSIX directory with no trailing
slash (`.` for the repository itself), or `undefined` for anything that
is not a path inside the repository: an absolute path, or one that climbs
out of it.
*/
function pickStackRoot(value: unknown): string | undefined {
  if (!isNonBlankString(value)) {
    return undefined;
  }
  const normalized = path.posix.normalize(value.trim());
  if (
    normalized === '..' ||
    path.posix.isAbsolute(normalized) ||
    normalized.startsWith('../')
  ) {
    return undefined;
  }
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

/**
A usable `stacks` entry, and what was dropped from inside it.
*/
interface ParsedStack {
  stack: StackConfig;
  warnings: string[];
}

/**
One `stacks` entry. `pack` and `root` decide whether the entry can be
used at all; every other key keeps its default unless it is the right
type. A Swift stack's own keys are read by `parseSwiftStackKeys`, which
names what it drops. Keys a later package will read (`mutate`,
`allowlist`, …) are accepted and ignored here: each is parsed where its
analyzer arrives, beside the code that gives it meaning.
*/
function parseStackEntry(
  entry: unknown,
  position: number,
): ParsedEntry<ParsedStack> {
  const label = `stacks entry ${String(position)}`;
  if (!isRecord(entry)) {
    return { malformed: `${label} is not an object; ignored` };
  }
  const { pack } = entry;
  if (!isStackPackId(pack)) {
    return {
      malformed:
        `${label} names no known pack ` +
        `(${STACK_PACK_IDS.join(', ')}); ignored`,
    };
  }
  const root = pickStackRoot(entry.root);
  if (root === undefined) {
    return {
      malformed: `${label} has no root inside the repository; ignored`,
    };
  }
  const swift =
    pack === 'swift'
      ? parseSwiftStackKeys(entry, label)
      : { keys: {}, warnings: [] };
  return {
    value: {
      stack: {
        pack,
        root,
        exclude: pickNames(entry.exclude),
        wholeProjectTrigger: pickString(
          entry.wholeProjectTrigger,
          defaultTrigger(pack),
          WHOLE_PROJECT_TRIGGERS,
        ),
        debugTargets: pickNames(entry.debugTargets),
        ...swift.keys,
      },
      warnings: swift.warnings,
    },
  };
}

const TYPESCRIPT_DEFAULT_APPLIES = 'the TypeScript default applies';

/**
`stacks`, defensively. An absent key configures nothing and warns of
nothing. A key that is not a list, or a list with no usable entry, also
configures nothing — the implicit TypeScript stack applies — and says so.
*/
function pickStacks(value: unknown): StacksConfig {
  const { value: configured, warnings } = fromList(
    value,
    `stacks is not a list; ${TYPESCRIPT_DEFAULT_APPLIES}`,
    (list) => {
      const { values, malformed } = parseEntryList(list, parseStackEntry);
      if (values.length === 0) {
        return {
          value: undefined,
          warnings: [
            ...malformed,
            `stacks holds no usable entry; ${TYPESCRIPT_DEFAULT_APPLIES}`,
          ],
        };
      }
      return {
        value: values.map(({ stack }) => stack),
        // Dropped entries first, then what was dropped from inside a kept one.
        warnings: [...malformed, ...values.flatMap((each) => each.warnings)],
      };
    },
  );
  return { configured, warnings };
}

/**
`Number.isSafeInteger`, as a type guard.
*/
function isWholeNumber(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

/**
`mutationScope`, key by key. Each key keeps its default unless it is the
right type and in range: a whole number of padding lines from 0, and a
share from 0 to 1. `lines` and `enclosing` stay on unless exactly `false`.
*/
function pickMutationScope(
  value: unknown,
  defaults: MutationScopeSettings,
): MutationScopeSettings {
  const section = isRecord(value) ? value : {};
  const { padding, wholeFileAbove } = section;
  return {
    lines: section.lines !== false,
    enclosing: section.enclosing !== false,
    padding:
      isWholeNumber(padding) && padding >= 0 ? padding : defaults.padding,
    wholeFileAbove:
      typeof wholeFileAbove === 'number' &&
      wholeFileAbove >= 0 &&
      wholeFileAbove <= 1
        ? wholeFileAbove
        : defaults.wholeFileAbove,
  };
}

/**
`mutationCache.seedFrom` with its timeout, as the gate runs it, or
`undefined` when the project seeds nothing.
*/
export function seedSettingsOf(
  config: RepoConfig,
): { command: string; timeoutSeconds: number } | undefined {
  const { seedFrom, seedTimeoutSeconds } = config.mutationCache;
  return seedFrom === undefined
    ? undefined
    : { command: seedFrom, timeoutSeconds: seedTimeoutSeconds };
}

/**
A shell command, or `undefined` for anything that is not a non-blank string.
*/
function pickCommand(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
The stacks a `guardrails.config.json` TEXT configures, for a caller that
reads the file out of git rather than off disk (`sanctions-check`, which
compares a branch's stacks with its merge base's). Empty when the text
configures none, whatever the reason: no key, no usable entry, or a text
that is not a config at all.
*/
export function parseStacksJson(text: string): StackConfig[] {
  const { parsed } = parseJsonText(text);
  const { configured } = pickStacks(
    isRecord(parsed) ? parsed.stacks : undefined,
  );
  // `Object.values` of nothing rather than a `?? []` default: an empty
  // array literal here carries a mutant no caller can tell from the
  // original (a stack list holding one non-stack reads as no Swift stack).
  return Object.values(configured ?? {});
}

/** The policy file's name, exported so the modules that read it, name it in a
message, or file a violation against it cannot drift on the spelling. */
export const CONFIG_FILE_NAME = 'guardrails.config.json';

/**
Read `guardrails.config.json` TEXT off disk, or `undefined` if it is
missing. Exported so the CI sanctions check can run `parseSanctionsJson`
against the same head-revision text `loadConfig` reads, to recover the
malformed entries `loadConfig` itself drops. Checks existence explicitly
(rather than a try/catch around the read) so a missing file is the only
`undefined` path — an unexpected read error still throws, instead of
silently reading as "no config".
*/
export function readConfigText(repoRoot: string): string | undefined {
  const filePath = path.join(repoRoot, CONFIG_FILE_NAME);
  return existsSync(filePath) ? readFileSync(filePath, 'utf8') : undefined;
}

export function loadConfig(
  repoRoot: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): RepoConfig {
  const base = defaultConfig();
  // The environment fallback applies with or without a config file: a repo
  // that never wrote one still honours its old GUARDRAILS_GATE_LOCK_TIMEOUT.
  const defaults: RepoConfig = {
    ...base,
    mutationLock: pickMutationLock(undefined, base.mutationLock, environment),
  };
  let raw: unknown;
  // Equivalent mutants: emptying either block leaves `raw` undefined, which the
  // `isRecord` guard below rejects — the function still returns `defaults`. A
  // range directive is required because `disable next-line` only attaches to a
  // statement-LEADING comment, which a `} catch {` line does not have.
  // Stryker disable BlockStatement
  try {
    raw = JSON.parse(
      readFileSync(path.join(repoRoot, CONFIG_FILE_NAME), 'utf8'),
    );
  } catch {
    return defaults;
  }
  // Stryker restore BlockStatement
  if (!isRecord(raw)) {
    return defaults;
  }
  return {
    baseBranch: pickString(raw.baseBranch, defaults.baseBranch),
    maxAttempts: pickNumber(raw.maxAttempts, defaults.maxAttempts),
    recurThreshold: pickNumber(raw.recurThreshold, defaults.recurThreshold),
    graduationThreshold: pickNumber(
      raw.graduationThreshold,
      defaults.graduationThreshold,
    ),
    fastFixer: pickString(raw.fastFixer, defaults.fastFixer),
    thoroughFixer: pickString(raw.thoroughFixer, defaults.thoroughFixer),
    structuralFixer: pickString(raw.structuralFixer, defaults.structuralFixer),
    looseRules: pickStringArray(raw.looseRules),
    analyzers: pickAnalyzers(raw.analyzers),
    analyzerRungs: pickAnalyzerRungs(raw.analyzers, 'rung'),
    analyzerCeilings: pickAnalyzerRungs(raw.analyzers, 'until'),
    sanctionedSuppressions: pickSanctions(raw.sanctionedSuppressions).valid,
    sanctionedFiles: pickSanctionedFiles(raw.sanctionedFiles).files,
    fixerTools: pickFixerTools(raw.fixerTools).tools,
    distribution: pickString(raw.distribution, defaults.distribution, [
      'solo',
      'team',
    ]),
    enforcement: pickEnforcement(raw.enforcement, defaults.enforcement),
    hookDeadlineSeconds: pickPositive(
      raw.hookDeadlineSeconds,
      defaults.hookDeadlineSeconds,
    ),
    mutationLock: pickMutationLock(
      raw.mutationLock,
      base.mutationLock,
      environment,
    ),
    mutationCache: pickMutationCache(raw.mutationCache, base.mutationCache),
    mutationTimeouts: pickMutationTimeouts(
      raw.mutationTimeouts,
      base.mutationTimeouts,
    ),
    mutationScope: pickMutationScope(raw.mutationScope, base.mutationScope),
    denyForegroundWaits: raw.denyForegroundWaits !== false,
    foregroundSleepLimitSeconds: pickPositive(
      raw.foregroundSleepLimitSeconds,
      defaults.foregroundSleepLimitSeconds,
    ),
    ship: pickShip(raw.ship),
    fixerCheck: pickFixerCheck(raw.fixerCheck),
    stacks: pickStacks(raw.stacks),
    ...(typeof raw.copilotFastModel === 'string' && {
      copilotFastModel: raw.copilotFastModel,
    }),
    ...(typeof raw.copilotThoroughModel === 'string' && {
      copilotThoroughModel: raw.copilotThoroughModel,
    }),
  };
}

// Note: `enforcement` and `distribution` are intentionally not projected here —
// they steer Phase-B surfaces (CI required-check, Copilot commit-gate), not the
// Stop-loop decision engine. See RepoConfig.enforcement.
//
// `dialect` is the host the gate answers. Copilot is not offered the
// structural fixer: it has never been seen to report agent identity, so the
// refactorer's wider grant could not be told from the main agent's (#287, 2a
// decision 5). Its structural findings go where they went before.
export function toGateConfig(config: RepoConfig, dialect: Dialect): GateConfig {
  return {
    maxAttempts: config.maxAttempts,
    recurThreshold: config.recurThreshold,
    graduationThreshold: config.graduationThreshold,
    fastFixer: config.fastFixer,
    thoroughFixer: config.thoroughFixer,
    ...((dialect === 'claude' || dialect === 'codex') && {
      structuralFixer: config.structuralFixer,
    }),
    // Built-in loose-rule defaults, extended by the repo's exact rule-ids, so
    // loose-class violations route to the thorough fixer from attempt 1 (§2.3).
    isLoose: makeIsLoose(config.looseRules),
  };
}
