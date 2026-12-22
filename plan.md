# Agent Guardrail Skill — Implementation Plan

A guardrail system for coding agents targeting **Claude Code and GitHub Copilot
as co-equal, immediate targets**, for TypeScript and Java projects (single-repo
or monorepo). Open-source tooling only. Three layers:

1. **`guardrails-core`** — an npm package (CLI: `guardrails
verify|autofix|audit|gate|state|scope-check|session-*`) holding all
   machinery. Installed as a repo devDependency; the single thing every runtime
   calls.
2. **A thin Claude Code plugin** — hooks wiring, the two fixer agents, and the
   scaffolding skill. Provides the full delegation loop on Claude Code.
3. **Per-repo policy + state** — configs, thresholds, `.claude/state/`,
   `.github/hooks/*.json`, CI workflow. Written by the scaffolder, checked in.

Built **solo-first but designed for team**: the solo→team transition is a config
flip plus a publish, not a rewrite.

The authoritative, full design lives in the conversation that produced this
repo. This file captures the load-bearing decisions and the phase plan so the
repo is self-describing.

## Normalized violation contract (the linchpin)

```ts
interface Violation {
  ruleId: string; // stable, namespaced: "ts/no-assertionless-test"
  file: string; // repo-relative
  line?: number;
  message: string;
  severity: 'error' | 'warn';
  fixable: boolean; // true → silent PostToolUse autofix class
  tool: string; // "eslint" | "tsc" | "knip" | ... | "guardrails"
  package?: string; // workspace/module id in monorepos
  guidance?: string; // repo-relative doc for this class (Phase C piece 4)
}
```

Recurrence memory keys on `package:ruleId` in workspace layouts.

## Control loop

Stop hook (main agent only, never agent frontmatter) → `verify` (diff-scoped) →
clean/delegate/escalate/release. `stop_hook_active` distinguishes retries from
new turns: retries spend the bounded attempt budget but do not inflate
recurrence, the exhausted loop gives the main agent one full dump, and its next
still-failing retry is released instead of restarting forever. Fixer is a
restricted subagent (Read/Edit/Write, no Agent/Task, no Bash) that reads the
manifest into _its own_ context. Guards that hold
regardless of model tier: the **diff-auditor** (snapshot-based, rejects added
suppressions/casts/skips), **no-deletion** (fixer comments-and-flags), **hidden-
fix logging**, and **recurrence-as-signal** auto-promotion.

Model ladder: attempts `1..MAX-1` → fast fixer; final attempt → thorough fixer;
exhausted → main agent (top model, full context) → terminal release if still
unfixable. Loose classes (architecture,
mutants, logic-revealing type errors, maybe-live dead code) route to the
thorough tier from attempt 1 — a **safety** mechanism, not an optimization.

## Cross-runtime map (Phase B)

Claude Code gets the full Stop-loop. **Correction (Phase B):** an earlier draft
of this section claimed Copilot `Stop` is observational — it isn't. Copilot's
`agentStop` (= Claude `Stop`) **can block turn-end and force another turn**
using the returned `reason` as the next prompt, so the within-turn forcing loop
_does_ port. The Copilot analog is **richest-per-surface**, not a single
downgraded mechanism: `agentStop`-block where the surface supports it, the
`preToolUse` commit/push gate (`guardrails gate --mode=pretooluse`) as the
**universal deny** — and the **only reliable gate on the cloud agent**, whose
restricted surface makes it the conservative floor — with a git-native
`.githooks/pre-commit` (catches human commits the agent hooks can't see) and CI
`verify` beneath every surface as the authoritative, only-guaranteed gate. See
`docs/superpowers/specs/2026-07-16-phase-b-copilot-channel-design.md` for the
full enforcement matrix and per-surface research grounding.

## Build phases

- **A — guardrails-core + Claude Code loop, TS + single-repo.** Shipped.
- **B — Copilot channel** (all three surfaces: VS Code, CLI, cloud agent) +
  git pre-commit + CI. Shipped (headless); see "Phase B status" below. ← _this
  branch_
- **C — TS pack complete + workspaces** (knip, dependency-cruiser, semgrep,
  stryker in CI; affected-package scoping). Shipped. Analyzers: knip (piece 1),
  dependency-cruiser (piece 2), semgrep retired as a no-go (piece 3), stryker
  (piece 4), workspaces / affected-package attribution (piece 6).
- **D — Java pack + polyglot** (spotless, pmd, error-prone/nullaway, spotbugs,
  ArchUnit, pitest/descartes; Maven/Gradle report adapters).
- **E — Adoption: analyzer opt-in, `guardrails init`, team-flip.** Seven pieces:
  (1) analyzer opt-in — shipped; (2) `enforcement` honored by the commit and
  preToolUse gates — shipped; (3) packaging + release — shipped; (4)
  `guardrails init` — shipped, see "Phase E status" below; (5) the scaffolding
  skill; (6) CI template + adoption docs + team-flip verification; (7) cut the
  release, adopt in a real project, record findings.

## Solo → team

`guardrails.config.json` carries `distribution: "solo" | "team"` and
`enforcement: "warn" | "block"`. This section has asserted since Phase A that
the flip is "config plus a publish, not a rewrite." Phase E piece 6 **tested**
that claim (spec §8.3) instead of restating it — recorded here with the
evidence, not just the verdict.

**The prediction on record was half right.** It held that committing
`recurrence.json` was the one non-config-only step, but for a different reason
than predicted: `sweepStale` (`guardrails-core/src/state-store.ts`) already
special-cases `name === 'recurrence.json'` — it is **not** on the 7-day TTL
sweep and never was; `guardrails-core/test/state-store.test.ts`'s "spares
recurrence.json from the TTL sweep, however stale" pins this. What broke the
claim instead was `.gitignore`: `mergeGitignore` wrote a blanket
`.guardrails/state/` directory-ignore with no carve-out, so committing the
ledger required `git add -f` on every change (a tracked file inside an
ignored directory keeps needing `-f` for each new hunk unless something
excludes it explicitly) — that is a real, if small, procedural step a "config
plus a publish" description hides.

**The fix, applied:** `GITIGNORE_BLOCK` (`guardrails-core/src/scaffold/merge.ts`,
shipped into every consumer repo via `mergeGitignore`) and this repo's own
root `.gitignore` now read `.guardrails/state/*` plus
`!.guardrails/state/recurrence.json`, instead of a bare `.guardrails/state/`.
git never re-includes a path whose parent directory is itself excluded, so the
fix wildcards the directory's _contents_ rather than excluding the directory,
which is what lets the negation take effect. This is proven against real git
behavior, not just against the string the merger produces, by
`guardrails-core/test/scaffold/gitignore-recurrence.test.ts` — it spawns a
throwaway repo and confirms `recurrence.json` is not reported by
`git check-ignore`, that a sibling session file in the same directory still
is, and that `git add .guardrails/state/recurrence.json` succeeds with no
`-f`. Everything else in `.guardrails/state/` (session tallies, violation
manifests) stays ignored, matching `sweepStale`'s own exemption.

**What is genuinely config-only, verified against the two commands that
actually consult it (`gateCommitCommand`, `gatePreToolUseCommand` in
`cli-core.ts`):** setting `enforcement: "block"` in `guardrails.config.json`
is the one flag that changes gate behavior — it flips `gate --mode=commit`
(run by `.githooks/pre-commit` and by the CI template's
`guardrails gate --mode=commit` step) and `gate --mode=pretooluse` from a
zero exit with a "not blocking" note to an actual deny/non-zero. Marking that
CI job "required" in GitHub branch protection is a GitHub-side setting, not a
code change, and only does something once `enforcement` is `"block"` — under
`"warn"` the job always exits 0 regardless of findings, so "required" and
"warn" together is a check that can never fail. `distribution` itself is
**not consulted by any code path** — grep confirms it is read only by
`init`'s flag parser and `guardrailsConfigSeed` (the value it seeds into a
fresh config); no gate, verify, or CI logic branches on it. It is a
documentation field the team declares for humans, not a switch.

**The verified procedure**, in order: (1) get `guardrails verify` clean
(the clean-baseline prerequisite `docs/adoption.md` states applies here
too — a team flip onto a dirty baseline just gives every teammate the same
false-positive gate a solo dev would have hit); (2) set `enforcement: "block"`
in `guardrails.config.json`; (3) `git add .guardrails/state/recurrence.json`
— no `-f`: the wildcard-plus-negation `.gitignore` entry means the file was
never ignored in the first place, so a plain `add` works the first time and
every time after (`gitignore-recurrence.test.ts`'s third case proves exactly
this: it calls `git add` with no `-f` and asserts the file lands in the
index); (4) mark the `guardrails` CI job required in branch protection;
(5) publish `guardrails-core` (and the plugin, for Claude Code teammates)
somewhere every teammate's `npm install` can reach it, and have everyone
reinstall so `prepare` re-runs `install-hooks`; (6) set `distribution: "team"`
for the record, though nothing currently reads it. No step here is a code
change to `guardrails-core` itself — the one code change this task found
necessary (the gitignore fix above) was already shipped by the time this
procedure needed it, closing the gap the original claim glossed over.

## Open questions surfaced in review — resolved in Phase B

The Phase-A draft of this section raised the questions below; each is now a
settled fact, recorded here rather than left open.

- **Fixer subagents DO port to Copilot** (corrected — an earlier draft of this
  note wrongly claimed Copilot had no subagent delegation). GitHub Copilot
  custom agents (`.agent.md`, shipped Oct 2025) support a `tools` allowlist
  (including an `agent` tool you withhold to block fan-out — the analog of
  omitting Task), per-agent `model` selection,
  `disable-model-invocation`/`user-invocable`, and **sub-agent orchestration**
  (the runtime runs the agent in an isolated context and streams lifecycle
  events to the parent; triggerable by inference, explicit instruction, or
  programmatically). And the hard forcing mechanism ports too — see the §7
  correction above; Copilot `agentStop` blocks turn-end just like Claude
  `Stop`. Phase-B implications:
  - The two fixer agents get a second authoring format: CC frontmatter _and_ a
    `.agent.md` equivalent, generated by `scripts/sync-agents.mjs` from the
    single source `guardrails-plugin/agents/`. The `tools` allowlist and
    per-agent `model` (the tier ladder) translate directly.
  - **Scope-lock is enforced repo-level on CLI/cloud, not via `.agent.md`
    frontmatter.** Per-agent `hooks` frontmatter is **VS-Code-Preview only,
    unconfirmed on CLI/cloud**, so it can't be the cross-surface mechanism. A
    repo-level `preToolUse` self-filter (`guardrails scope-check`, keyed off
    the active manifest in state) denies out-of-manifest fixer edits on every
    surface instead. VS Code additionally carries the frontmatter form via its
    `.claude/` reuse.
  - The per-fixer `model` (tier) is now a real cross-runtime knob; the fixer
    _names_ are already config-driven via `guardrails.config.json`.
  - **Copilot fixer tier-ladder is config-gated, and `model:` is deliberately
    unset by default — this is safe, not an oversight.** `scripts/sync-agents.mjs`
    emits `.github/agents/*.agent.md` with the `tools` allowlist and `agents: []`
    wired, and writes a `model:` line from
    `RepoConfig.copilotFastModel`/`copilotThoroughModel` when those knobs are set.
    They default UNSET because of how Copilot actually treats the field per
    surface (GitHub docs, mid-2026):
    - **VS Code / JetBrains / Eclipse / Xcode:** unset `model:` **inherits the
      model selected in the picker** (the session model). So the _thorough_
      fixer is **never silently downgraded** — it rides whatever the user
      selected; the only cost is that the _fast_ fixer isn't pinned to a cheaper
      tier (it also inherits). Pinning a tier requires an explicit `model:`.
    - **Copilot CLI:** the `model:` frontmatter field is **ignored** (uses the
      CLI's own default model); a `model:` **array even errors** the agent as
      malformed. So a single-string value is safe (ignored) but can't pin a tier
      there today (tracked upstream: github/copilot-cli #2133/#3070).
    - **Cloud coding agent:** `model:` is **not honored** at all — the model
      comes from the GitHub.com UI selection or "Auto".
    - **No enumerated id list:** GitHub publishes none; valid values are
      surface- and account-specific (IDE autocomplete, e.g. `Claude Opus 4.5`)
      and drift over time — the same drift risk as the third-party rule-ids
      (see the "Upgrading leveraged tools" note). Hardcoding a default would be
      fragile (a wrong id can fail agent load), so the knobs stay unset and a
      user who wants VS-Code tier-pinning sets them from their IDE's autocomplete
      list in `guardrails.config.json` and rebuilds — no code change needed.
- **State location on non-Claude surfaces — resolved: `.guardrails/state/`.**
  State converged on this runtime-neutral path for **both** Claude Code and
  Copilot (off the old `.claude/state/guardrails/`). `stateDirectory()` was
  the single chokepoint, so this was a one-function change plus updates to
  `.gitignore`, the CC dogfooding wiring, and `CLAUDE.md`/plugin references.
  No data migration was needed — state is ephemeral (session tally +
  manifests, 7-day TTL).
- **Copilot payload binding is local (no supported import path) — confirmed,
  and stays local.** `@github/copilot-sdk`'s `dist/types.d.ts` declares
  `BaseHookInput` (`sessionId`, `workingDirectory`) and
  `PreToolUseHookInput`/`PostToolUseHookInput` (`toolName`, `toolArgs:
unknown`), but the package's `exports` map exposes only `.` (→
  `dist/index.d.ts`, which does not re-export these types) and `./extension`
  — there is no supported subpath to import them from. `hook-io.ts`'s
  `CopilotHookPayload` is therefore a hand-declared local interface, not an
  SDK `Pick`, and `@github/copilot-sdk` itself is **not** a project
  dependency (it was imported by nothing and only pulled in native FFI deps
  for zero drift-safety). Re-bind `CopilotHookPayload` to the SDK types if/when
  a future release exports them via a supported path — until then, an SDK
  rename of `workingDirectory`/`toolName`/`sessionId` won't be caught by the
  type checker, and this binding is the one spot in the Copilot channel where
  a build-breaking drift-guard is currently unavailable.
- **Hooks Preview status and enterprise policy — resolved.** VS Code's hooks
  capability is **Preview** (format may still change there); CLI and cloud
  ingest the same `.github/hooks/*.json` mechanism and are treated as
  **effectively shipped**, not Preview. No enterprise policy specifically
  gates `.github/hooks` or custom agents — org admins can only disable the
  whole surface (CLI or cloud agent) outright, which is a deployment
  consideration for the scaffolder (Phase E), not a Phase-B blocker.
- **Native dialect and matcher behavior — resolved.** The native, non-Claude
  dialect is **camelCase** in `.github/hooks/guardrails.json`
  (`preToolUse`/`postToolUse`/`agentStop`, envelope `{ version: 1,
disableAllHooks, hooks: {} }`). Matchers exist natively on CLI/cloud but
  **VS Code parses and ignores them**, so every hook self-filters on
  `toolName`/command text rather than relying on matcher config — this makes
  the same hook definitions behave identically whether or not the host
  surface honors matchers.

**Carry-in #2 (CC scope-lock frontmatter firing) — pending live-loop, not yet
confirmed.** The headless suite proves the Copilot channel's machinery (dual
payload parsing, `gate --mode=pretooluse`, the merge-base baseline, the
`agentStop` output shape, `stateDirectory()`), but the scope-lock's actual
firing on a live host can only be observed interactively: `docs/copilot-live-
loop-verification.md` (§2) drives a real VS Code Copilot agent-mode session,
forces an out-of-repo read, and records PASS/FAIL directly in that document
(with the result to be reflected here once run). Phase B ships with this step
**not yet executed** — do not read this as a passing result.

## Roadmap: boundary type-safety as a first-class concern

Surfaced by the Phase-A review (unchecked `as` casts on loaded state). The root
is systemic, not three one-off bugs: the scaffold ESLint config disables
`@typescript-eslint/no-unsafe-*` and bets on "manual runtime narrowing at
boundaries", but manual narrowing is easy to do incompletely — so the static
net is off exactly where untrusted data enters (disk JSON: state, manifests,
config; and external-tool output). Two tracks:

- **Internal (guardrails-core, dogfooding).** Make boundary validation a uniform
  convention, not per-site heroics. Either a small codec/guard module so
  deserialization returns _validated_ types instead of `as`-asserted ones
  (parse-don't-validate), and/or **re-enable `no-unsafe-*` scoped to boundary
  modules** and satisfy them with real guards. Keep core dependency-light — hand-
  rolled guards or a tiny validator, not `zod` in core (reserve schema libraries
  for scaffolded target repos). The good pattern already exists (`isViolation`,
  `isResultArray`); the work is applying it uniformly.
- **Product (a guardrail rule class).** "Unvalidated deserialization / structural
  `as` cast at a trust boundary" is a canonical green-but-wrong: an agent asserts
  a shape to make `tsc` pass without proving it. The diff-auditor already rejects
  `as any` / `as unknown as`; extend it (semgrep or a custom ESLint rule) to
  structural casts and `JSON.parse(...) as T` at boundaries, and route it as a
  **loose class** (§2.3) above the bottom fixer tier. The fixer already forbids
  adding new casts, so recurrence memory surfaces repeat offenders automatically.
  - **Update (Phase C piece 3 — resolved: this is NOT lint-gateable).** The
    lint-rule route above was investigated and rejected. The upstream rule that
    already implements it — `@typescript-eslint/no-unsafe-type-assertion` — cannot
    distinguish "cast then validate" from "cast and trust": it flags every narrowing
    assertion, including the sanctioned parse-don't-validate guard idiom (proven on
    this repo — 23 findings, ~all safe guard/generic casts). Narrowing it to the
    syntactic `JSON.parse(x) as T` form trades those false positives for false
    negatives (misses the two-line `const p = JSON.parse(x); p as T` form). There is
    no reliable **and** complete lint gate; the property needs dataflow the linter
    lacks. **The reliable, by-construction fix is a runtime validator**
    (`schema.parse(JSON.parse(x))` — zod/valibot/typia — returns a typed value with
    no cast to detect). So this concern is **a recommendation, not a gate**: the
    Phase E scaffolder's shipped template should adopt a validator at trust
    boundaries, and fixer/scaffold guidance should point boundary casts there rather
    than at deletion. The diff-auditor's existing `as any` / `as unknown as`
    rejection stays (that pattern _is_ reliably detectable — it's the explicit
    escape hatch, not the laundering cast). Full investigation:
    `docs/superpowers/specs/2026-07-21-phase-c-boundary-cast-rule-design.md`.

## Base ref resolution is per-branch (#104, shipped)

`merge-base(baseBranch, HEAD)..HEAD` with a single repo-wide `baseBranch` makes
a stacked branch re-verify its parent's whole diff. Resolution is now
`--base` → the PR's base via `gh` → `config.baseBranch`, memoised per branch in
`.guardrails/state/base-refs.json` so the Stop rung costs at most one host call
per branch per hour.

`@{u}` was proposed and rejected: for a pushed branch it is `origin/<the same
branch>`, so the merge-base is the branch's own tip and the scope collapses to
unpushed commits — a fail-open of exactly the kind this package exists to
prevent. Every fallback path here widens the scope; none narrows it.

**Still open from that issue** — there is no first-class way to ask for a
_file-scoped_ run, so an agent that wants one reaches for `npx stryker run
--mutate` directly and bypasses whatever lock the push rung takes. The reporter
left orphaned `workerd` processes doing exactly that. A scope flag on
`verify`/`gate` would make the safe path and the fast path the same path.

## Finding: agents paid most for waiting (dialed.run, 2026-10-12)

In the dialed.run adoption, background lane agents spent about **27% of a
weekly usage limit waiting** -- not on the gate's analyzers, but on the agents'
own context while they watched slow work. The repo's pre-push hook serializes
`gate --mode=push` behind a machine-wide `lockf`, and CI follows it. Agents
waited for both in foreground loops (`until ! kill -0 <pid>; do sleep 20;
done`, `gh pr checks --watch`) that hit the ten-minute tool timeout, so they
woke every ten minutes. A subagent's prompt cache lasts five, so every wake
re-cached a 400-540k-token context. Claude Code already wakes an agent once
when a `run_in_background` command exits; nothing pushed agents toward it.

What changed:

- **Push-gate pass memo.** The push rung stores the tree fingerprint (the stop
  gate's `tree-fingerprint.ts`, against the resolved base ref) plus that ref in
  `.guardrails/state/push-pass.json` on a clean outcome, and skips the
  analyzers with `cached: true` when both match. A blocked or unreadable push
  never writes it; commit and ci never read it.
- **PreToolUse stops pre-running the push.** On `git push` it ran the commit
  rung over the whole branch -- unlocked, up to `hookDeadlineSeconds` -- before
  the pre-push hook ran a superset under the lock. It now skips when the
  effective pre-push hook (`git rev-parse --git-path hooks/pre-push`) is
  executable and runs `gate --mode=push`; every way of not knowing keeps the
  pre-run.
- **Foreground waits are denied at PreToolUse** (Claude Code's `Bash`; extended
  to the Codex and Copilot shell tools below):
  `gh pr checks --watch`, `gh run watch`, `kill -0`/`pgrep` wait loops, a
  `sleep` over `foregroundSleepLimitSeconds`, and `guardrails ship`.
  `denyForegroundWaits: false` turns it off.
- **Other hosts** (follow-up): Codex and Copilot CLI can background a command
  but, as observed (Codex 0.154, Copilot CLI), do not wake the agent on exit,
  so each check is another model call. The same denial now applies on the
  `codex` and `copilot` dialects with a host message: start it detached
  (`nohup … &`), finish the task, and read `ship-status.json` from outside.
  Detached is the narrow definition: `nohup`/`setsid` at command position
  closed by a lone `&`; a bare `… &` or `nohup` alone is denied, wrappers that
  detach nothing (`nice`, `time`, `env`, …) are seen through (review of #128:
  any leading word used to hide a wait), and
  `run_in_background` excuses nothing off Claude. Docs gain an `AGENTS.md`
  snippet. Not done: no Copilot async/detach payload field is read, because no
  PreToolUse fixture carries one.
- **`guardrails ship`** pushes, finds or opens the PR, watches its checks, and
  writes one status file in one of five states -- the command to background.
- **The machine-wide lock moved into the template** `.githooks/pre-push`, with a
  three-hour default ceiling: waiting is free once it is backgrounded, and a
  timeout sends the agent to the back of the queue.

**Not done here.** The push rung's memo is reported on stderr, not in the
decision log: only the stop rung writes `decisions.jsonl` (#53), and a push row
written only on a cache hit would make the report's push numbers mean nothing.
(Since #284 a remembered push is logged in the machine-wide run log instead,
as a row with `cached: true`, beside every push that ran.)
The memo is keyed on the tracked-and-untracked tree, so an analyzer upgraded in
`node_modules` without a lockfile change does not invalidate it.

**Found while building it:** the PreToolUse gate checks the repository of the
SESSION's cwd, not the one a `cd <dir> && git commit` targets. Run from a
coordinating session whose cwd was another repo, every commit in this worktree
was gated against that repo instead -- whose installed 0.7.0 then crashed with
the EISDIR fixed in #118, denying the commit. The commits here were made
through a script so the hook's regex did not see them, with this worktree's own
pre-commit gate still running on every one.

**Resolved in #123** (plan:
`docs/superpowers/plans/2026-10-12-pretooluse-target-repo.md`). The PreToolUse
gate now resolves the directory the write lands in
(`guardrails-core/src/command-target.ts`), which also covers the push
short-circuit's hook lookup. It gates in-process when that repository contains
the running CLI, and otherwise spawns the target's own install with a
`GUARDRAILS_PRETOOLUSE_TARGET` marker and the payload's cwd rewritten. An
adopted target without an install is denied; an unadopted one is allowed. An
undeterminable target fails closed, with a literal-path remedy. Deliberate
misses, each of which denies rather than guesses: a non-literal `cd`, `cd -`,
`pushd`/`popd`, a `cd` outside a plain `&&`/`;`/newline chain,
`--git-dir`/`--work-tree`/`GIT_DIR=`/`GIT_WORK_TREE=`, and writes into two
directories in one command. Unchanged, and still outside the matcher:
`xargs git commit`, `sh -c '...'` and aliases.

**Found while building #123:**

- `guardrails verify` reported clean on a tree where the commit gate, run
  seconds later on the same staged change, blocked on a `stryker/survived`
  mutant in the new file. An agent that treats a green `verify` as "ready to
  commit" is surprised at the commit boundary. Worth checking whether `verify`
  skips the mutation rung on uncommitted or untracked files.
- A wall-clock timing test (`toBeLessThan(2000)` at 20 000 repetitions) failed
  stryker's dry run twice at load averages of 23 to 35, and the failure was
  once attributed to the neighbouring test. The test is now a ratio between n
  and 10n, which a loaded machine does not move.
- A delegated write runs under two deadlines: the session repository's
  `hookDeadlineSeconds` wraps the whole round trip, and the target's own gate
  keeps its own. When the outer one fires first, `terminateChildren` SIGTERMs
  only the delegate process, and Node's default disposition used to kill it
  without touching the analyzers it had spawned (`child.kill` reaches one
  process, not its group). Hook gate modes now install a SIGTERM handler that
  terminates their own children before exiting. **A target pinned to an
  older guardrails-core, without that handler, can still orphan its analyzers
  on the outer deadline** -- for up to their full run, holding the
  machine-wide lock. It closes once the target upgrades.
  **Since #317 the two deadlines are one:** the delegate inherits the outer
  deadline, less 2 seconds, through `GUARDRAILS_HOOK_DEADLINE`, so it
  decides before the outer one fires. A target older than #317 still keeps
  its own.

## Roadmap: fixer-loop hardening (from the dogfooding live proof)

**2026-12-21, Antigravity CLI 1.6.1.** In an isolated TypeScript consumer a
replayed unchanged Stop told the parent to wait for a fixer after the host
had reported all children finished. Keep the unchanged digest for logging,
but use the idle signal for the spawn and escalation messages. A separate
session's lease must still defer a conflicting write. A real run deferred
once, then dispatched the fixer and finished clean. The host also continued
after a missing hook command and after malformed output. The workspace
launcher can translate child failures, but Git and CI remain essential.

A CLI print timeout terminated the command and even its detached worker.
Resuming the conversation did not replay SessionStart. Use PreInvocation to
surface completed receipts and distinguish a dead recorder from a successful
command. The parent launch result identifies the child and its workspace,
which lets Guardrails bind a fixer role despite its absence on file events.
An interrupted structural fixer left its child ID on the lease after a second
fixer had finished. Reconcile missed child ends at the fully idle root Stop.

The CLI accepted a shell fallback when a Node module was missing and
honored an explicit PreInvocation termination before using tokens. It
assigned distinct models to flash and pro and honored child Stop retries.
A supervised print timeout recovered the interruption notice in one
follow-up. The command itself was terminated. See
[the live evidence](docs/antigravity-live-loop-verification.md).

A test-only Antigravity fixer used the same search, list and read commands
as Claude Code and Codex. An explicit denial blocked a print command, but
a nonzero hook exit and a timeout each let the command run. Hook replay
also accepted a sibling working directory. Keep shell access disabled and
require a checkout-bound interface for any future search support. See the
[restricted shell experiment](docs/antigravity-live-loop-verification.md#restricted-shell-experiment).

A restricted Antigravity child inherited eager MCP tools despite its file
tool list. Naming the tools explicitly prevented startup. Include both MCP
call forms and resources in the capability lock, and check the developer's
grants inside the optional local server. In the packed consumer a fixer
found a missing import and reached a clean Stop using the
[read-only search tools](docs/antigravity-live-loop-verification.md#read-only-mcp-search).

The first mutation dry run failed because Stryker prepended a type-check
directive to the sandbox's TypeScript launcher while the text template
stayed unchanged. Compare scaffold output to packaged text in the unit
test and the installed launcher to the original source in the tarball
smoke test. This keeps the byte check across the full install path.

- **Stacked PR coverage, 2026-12-18.** Shipping the Codex wake branch on
  `release-0.24.0` passed the push gate but failed 43 coverage tests.
  Fixture repositories inherited `GUARDRAILS_BASE` from `ship --base` and
  tried to verify against the parent repository's release branch. The
  pre-push hook now clears the override in the coverage subshell after
  the gate has verified the requested base.

- **Codex absolute fixer checks on macOS, 2026-12-17 (#361).** The live
  refactorer passed a manifest under `/var`. Node loaded the same checkout's
  CLI under `/private/var`. Each process delegated to itself. A third probe
  confirmed the recursion, and the process group was stopped. Compare the
  physical paths for CLI ownership while preserving the exact hook trust path.
  The host emitted PostToolUse even for the stopped command, so that event
  alone does not prove a completed check.

- **Nested worktrees and test discovery, 2026-12-17.** During the 0.24.0
  release, Stryker copied 1,665 test files from `.claude/worktrees/`. They
  exhausted the 800-file budget before discovery reached this checkout's
  own tests. The dry run failed in the TypeScript pack. The corpus reader
  now skips that directory, and the dogfood and starter Stryker configs
  keep it out of the sandbox.

- **Codex live runner, 2026-12-17 (#361, #362).** A macOS `launchctl
submit` job restarted the worktree test on exit. It created 212 detached
  worktrees including the initial self checks, exhausted disk space and
  started 99 worktree sessions, 61 of which reported a usage limit. The
  concurrent ship of #279 failed with ENOSPC. Both jobs were removed.
  The runner now reserves each attempt once, checks space and removes the
  copied dependencies. See the one-shot launcher guidance in
  `docs/live-loop-verification.md`.
  - The worktree trial recorded a clean root Stop and no sibling decision
    after a real patch in the sibling. That differs from missing trust.
  - In a trusted packed consumer, both observer faults fired and the two
    marker commands still ran under the shipped PreToolUse failure policy
    (exit 1 and timeout, codex-cli 0.178.0). Both sessions recorded
    SessionEnd and cleanup. Re-test failure handling before claiming parity.

- **Codex can strand a commit in a separate consumer repo (2026-12-16,
  codex-cli 0.178.0, main at 71f0ea5).** From a trusted session here, run
  the tarball smoke fixture through its first TS2322. On a machine with a
  global hooks directory, the installer preserves it as designed. The smoke
  test assumes a clean Git config and stops there. In this fixture the
  machine's pre-commit chains to `.git/hooks/pre-commit`, so linking that
  file to the generated hook ran both the secret scan and the type check.
  The planted error blocked.

  A commit command targeting the fixture produced an absolute manifest
  pointer. The fixer could not read it outside this checkout. After the
  fixer returned, the main agent corrected and staged the fixture. Both
  `verify` and the permitted `fixer-check` line passed, yet the capability
  lock denied the main agent's retry in the fixture, even after the check.
  The session checkout had an identity marker and the fixture did not.
  Unlike #364 these are **independent repositories**. Keep the fixer's
  read boundary. Test handing such a finding straight to the main agent
  without opening an unusable lease, alongside #362 and #322. Here #322
  also reproduced with 19 peer findings, cleared by `npm ci`.

- **The refactorer may add outside its manifest (#287 PR 3b, 2026-12-11).**
  While a session's only open loop is one manifest of duplication
  findings, `guardrail-refactorer` may create up to 3 source or test files
  per loop and insert lines into existing files; a changed or removed line
  outside the manifest is denied with a hand-back sentence.
  `<manifestId>.added.json` records it, every blocking pointer of the
  manifest lists it, the lease covers the created files, `guardrails
report` prints it, and a loop-added file off the index blocks the commit
  as `staged-differs`. The refactorer's `fixer-check` line names the
  manifest absolutely and runs from a parent checkout, and fixer-check
  judges the added files, runs knip and dependency-cruiser once a file was
  added, and reports an analyzer that gave no verdict as
  `analyzer failed: …` with a failing exit, for every fixer. A re-export of
  the copy now counts as removing it (#321). Plan:
  `docs/superpowers/plans/2026-12-05-287-refactorer.md`. Open:
  - Live step 11b (`docs/live-loop-verification.md`) is written and not
    run; run it in a fresh session after merge. The eval gate runs on the
    16 cases that reproduce (decision 28).
  - **Limits, as built:**
    - From the parent checkout, `search` and `list` do not see a nested
      worktree's files: they run git in the caller's checkout. `read` by
      full path works (decision 26). Pointing them at the manifest's
      checkout needs the manifest named on the line.
    - A path that reaches the checkout through a symlink is denied, and so
      is one written through macOS's `/var` where the checkout resolves to
      `/private/var`: the grant's link check compares the real path with
      the lexical one. This fails closed.
    - The absolute line exists only for a POSIX path of
      `[A-Za-z0-9_./-]`. A space, `:` or `\` (a Windows path) gives no
      line, and the refactorer reports that none was passed.
    - The grant cannot take back what it added. A line it inserted outside
      the manifest is an existing line once written, and Claude's
      refactorer has no delete; the count is never refunded. A refactorer
      that hands back leaves those files, and the pointer and its report
      name them for the main agent.
    - Only `guardrail-refactorer` and
      `guardrails-plugin:guardrail-refactorer` get the grant (decision 24).
      A plugin installed under another directory name, or a renamed
      `structuralFixer`, fails closed and hands back.
    - Where the host has not reported identity (Codex, and Copilot until a
      session shows one), the manifest alone decides, so any confined
      caller there gets the grant during a structural loop.
    - A Stop loop and a commit loop open together, or a manifest with any
      other finding, give no grant.
    - Two hook runs racing on the record can let a fourth file through: the
      record is re-read after the write, which narrows the window but does
      not close it.
    - An inserted line can still change behaviour (a line inside a
      function, an early `return` in a test). Tests, mutation testing and
      the suppression lock are the guard.
    - With no open loop the edit lock (not the shell lock) stands aside
      for a host-named fixer (2a), so a refactorer that outlives its loop
      may edit any file; a closed record grants nothing.
    - The commit rung has no bound on refactorer rounds while the manifest
      keeps changing.
- **Duplicated code goes to a refactorer first (#287 PR 3a, 2026-12-07).**
  A block holding a `fallow/code-duplication` finding hands over those
  findings only, to `guardrail-refactorer` (Claude and Codex; config key
  `structuralFixer`), and the pointer and the decision log count the
  findings held back. The refactorer may delete the copy but edit only the
  manifest's files, and must run `fixer-check` before it reports. At the
  commit rung an unchanged set goes to the main agent and stays there while
  unchanged; at Stop the refactorer gets the attempt ladder. Copilot is
  offered none, and the fixer prompts lose their clone text except for
  `jscpd/code-duplication`. Plan:
  `docs/superpowers/plans/2026-12-05-287-refactorer.md`. Open:
  - Live step 11a ran on 2026-12-09 (its Run paragraph is in
    `docs/live-loop-verification.md`). Findings:
    - A re-export (`export { x } from './copy.js'`) reads as
      `clone-reshaped`. It blocks the cheapest fix for a whole-file copy
      (#321).
    - The Stop rung delegates the findings the commit rung held back, in
      the same turn, so sequencing holds only at the commit rung.
    - A Stop `UNCHANGED` block says a fixer "you already spawned is most
      likely still running" even when none was spawned.
    - Decision 22, where running the line ends decision 5's window, is
      still not exercised live: the refactorer that was told to change
      nothing made no tool call.
  - In 3a the refactorer cannot create a module, so it removes a copy by
    having one sibling call the other (decision 21). 3b's add-only grant
    lets it extract.
  - **Found while writing 11a, fixed in step 7a:** a refactorer that
    changed nothing and reported still counted as working for 5 minutes
    after its last tool call (decision 5 reads the lease heartbeat, and
    nothing cleared it when the subagent stopped), so a retry at once got
    the wait pointer instead of the hand-back. Now a fixer's `fixer-check`
    line marks the session's leases reported, and a reported lease is not
    working (decision 22). A fixer that skips the line still holds the
    window for 5 minutes.
  - **Found while writing 11a:** `@typescript-eslint/no-explicit-any` is
    off in this repo's test files, and in a source file an unused
    `export const oops` also trips knip and a mutation run at the commit
    rung, so 11a trips an assertion-less test instead.
  - **Found while building #319:** the diff-auditor still flags `fit (`
    inside a block comment as a skipped test (#323). And a run of
    doc-commented interface fields tripped a fallow clone of 71 lines,
    `config.ts` against `swift-pack/manifest.ts`; related to #266.

- **A fixer can check its own edit (#287 PR 2a, 2026-12-07).**
  `npx guardrails-core fixer-check <manifest>` re-runs eslint, tsc and the
  manifest's analyzers (never mutation testing) and prints what is still
  there and what is new. A confined fixer may run exactly that line, and the
  spawn pointers print it. This answers the "no shell to re-run the scan"
  half of the GR-10 entry below. Open before release:
  - Live-loop step 10 has not been run (`docs/live-loop-verification.md`),
    including the `agentType` a plugin install reports (decision 9 of
    `docs/superpowers/plans/2026-12-05-287-fixer-check.md`).
  - The Copilot identity probe (`docs/copilot-live-loop-verification.md`
    §6) gates the release and PR 2b.
  - **Found while building it:** fixer-check keeps only findings in the
    manifest's files, so an analyzer that crashed (its
    `guardrails/analyzer-failed` finding names `package.json`) leaves both
    lists empty. The gate's re-verify still catches it, but the fixer reads
    an empty report. **Fixed in PR 3b (step 16a):** each one prints
    `analyzer failed: <message>` and the exit code fails.
  - **Fixed while building it:** npm-peers files its findings as tool
    `npm`, so fixer-check did not run it for them and listed them as not
    re-checked; it now maps the tool to its analyzer. And a commit block
    with no session opens no loop, so its pointer no longer prints a line
    the hook would deny.
- **A fixer read a current manifest as stale, and did nothing
  (2026-11-27, open; the Swift-pack lane, GR-10).** A
  `fallow/code-duplication` finding named two lines of one file. fallow
  starts a clone wherever its tokens start, here in the closing lines of
  the function before each copy, so the two lines looked unrelated to
  anything duplicated. With no shell to re-run the scan, the fixer
  concluded the line numbers predated the file, edited nothing, and asked
  for a fresh manifest; the main agent ran the scan and fixed it. The
  same block counted three advisory `mutation-deferred` warnings in its
  "5 violation(s)". Candidate: put fallow's `fragment` (or its first
  distinctive line) in the violation's message, so a reader without a
  shell can see what is duplicated.
- **The loop did what it is for (2026-11-27; the same lane).** With the
  lock free, one commit gate ran mutation testing and handed the thorough
  fixer three survivors and a complexity finding; it killed two with
  tests, removed an equivalent mutant by using `parseJsonText` instead of
  a local `catch`, and split the function. All four held when compiled
  and tested by the main agent, and the gate passed on the next commit.
- **Every commit waited a minute for a lock it could not get (2026-11-27,
  open; found on the Swift-pack lane, closing the review's silent passes).**
  Twenty-three commits in one session each waited the commit rung's full
  60 s for the mutation lock and then deferred, while the lock's holder
  was a push gate that itself reported twenty minutes or more left, with
  up to nine others waiting. That is about twenty-three minutes of waiting
  for nothing, and none of the twenty-three met mutation before the push
  rung. Candidate: skip the wait when the holder's own estimate (already
  printed in the wait line) is longer than the wait, or when others are
  already queued, and defer at once.
- **The same two findings again, on the same lane (2026-11-27, open).**
  The fixer has no shell, so both of its fixes this session (a duplicated
  table of rows, an exported type nothing imports) came back unchecked and
  had to be compiled and tested by the main agent; and both blocked
  commits counted advisory `mutation-deferred` warnings in their
  "N violation(s)" (three and four, for one real finding each).

- **An autofix turned working code into a type error (2026-11-27, open;
  found on the Swift-pack lane, GR-15).** PostToolUse `eslint --fix`
  rewrote `OPERATOR_NAMES.some((name) => name === value)` to
  `OPERATOR_NAMES.includes(value)` (`unicorn/prefer-includes`). `value` is
  `unknown` and the list is a tuple of string literals, so `includes`
  does not accept it: `tsc` failed on a line the author never wrote. The
  second case of the silent class converting a finding rather than removing
  it (the first is the `no-useless-undefined` pair below), and this one
  breaks the build instead of trading lint errors. Candidate: run `tsc` on
  the file after a fix that changed it and revert the fix when it adds an
  error; or drop the fix for rules whose rewrite changes a call's types.
- **The same three findings, on every commit of a second day (2026-11-27,
  open; same lane).** Four code commits were each blocked once. What the
  pointer counted against what blocked: 7 and 4, 14 and 5, 17 and 2, 13
  and 4; the rest were `guardrails/mutation-deferred` warnings
  that say "Nothing to do". Twice the fixer wanted a new file for shared
  code and was refused it by the scope-lock, put the helper in a file that
  happened to be in the manifest (`recording.ts`, `mutation-request.ts`),
  and said so; the main agent moved one. And `fallow/code-duplication`
  again paired two unrelated runs of `readonly` interface fields
  (`packs/pack.ts` and the runner's `report.ts`); the green fix was to
  rewrite one interface as a `Record` of its keys, which reads worse and
  documents less. All three are recorded below from the first day; this
  entry is the count.
- **Committing in small steps fights the unused-export check (2026-11-27,
  open; same lane).** A commit that adds a module before its caller is
  blocked by `knip/types` for the exports the next commit needs. The fixer
  removes the `export`; the next commit puts it back. Harmless, and it
  pushes toward larger commits than the house rule asks for. Candidate:
  none cheap; noted so the pattern is recognised.
- **The scope-lock kept a fixer from putting shared code where it belonged
  (2026-11-26, open; found on the Swift-pack lane, second half).** Four
  `fallow/code-duplication` findings between two new adapters
  (`swiftlint-adapter.ts`, `swiftformat-adapter.ts`). The right fix is a
  third file both import. The thorough fixer saw that, was refused the new
  file (only files the manifest names are editable), and put the shared
  helper inside one adapter for the other to import: green, and a dependency
  pointing the wrong way. It said so in its report, and the main agent moved
  the helper. The fixer also has no shell, so it could not check that its
  rewrite type-checked or kept the mutants killed; its second pass left a
  redundant guard half (`'severity' in value && typeof value.severity …`)
  that only the next gate run found. Candidates: let a duplication fix
  create one new file beside the files it names; or have the pointer for a
  duplication finding say that extraction into a new module is the main
  agent's to do.
- **A blocked commit counted advisory deferrals as violations
  (2026-11-26, open; same lane).** With the mutation lock busy, the commit
  rung reported two duplication errors and seven `guardrails/mutation-deferred`
  warnings whose own text is "Nothing to do", and the pointer read
  "9 violation(s) … spawn the fixer". The fixer correctly left seven of nine
  alone. The count should be of what blocks.
- **`guardrails/staged-differs` was handed to a fixer that cannot fix it
  (2026-11-26, fixed 2026-11-29 in #260; same lane).**
  `npm run build; git add …; git commit …` as one command: the PreToolUse
  gate judged the index before `git add` ran (the #151 finding below), found
  three staged files that differed on disk, and pointed at
  `guardrail-fixer`. No fixer can touch the index; the upgrade note already
  says so. Now, when it is all that blocks, the PreToolUse deny and the git
  hook's pointer name no fixer and say what resolves it: `git add <file>` as
  its own command, then commit; or `git stash --keep-index`, commit,
  `git stash pop`. When other findings block too, the fixer is still named
  and the index fix is said beside it. The PreToolUse deny also says why a
  combined `git add <file> && git commit` or a `git commit -a` meets it:
  that hook runs before the command's own add. That the hook refuses such a
  command at all is #259.
- **A fresh install has no `node_modules/.bin/guardrails-core`
  (2026-11-26, open; same lane).** The workspace's `bin` points at
  `dist/cli.mjs`, and `dist/` is built by `prepare`, after npm has linked
  bins; npm skips a bin whose target does not exist. So in a new worktree or
  clone, `npx guardrails-core …` (the form the docs give for
  `guardrails lock`) walks up to an ancestor checkout's build, and the CLI
  refuses with "resolved from … which is outside". Reproduced twice (a
  worktree, a `git clone` with `npm ci`). A second
  `npm install --ignore-scripts` creates the link. The hooks are unaffected
  (they import `guardrails-core/cli` through `node_modules/guardrails-core`).
  Candidates: have `prepare` create the link after the build; or have the
  refusal say "run npm install once more".
- **Autofix traded one lint error for another (2026-11-26, open; same
  lane).** PostToolUse `eslint --fix` rewrote `readSource: () => undefined`
  to `readSource: () => {}` (`unicorn/no-useless-undefined` is fixable),
  which is a `@typescript-eslint/no-empty-function` error with no autofix.
  The silent class is meant to remove findings, not convert them. Candidate:
  note the pair in the house ESLint config, or drop the fixable rule's fix.

- **The PreToolUse commit gate ran on a `ps | grep` whose pattern named a
  git write (2026-11-27, open; found on the Swift-pack lane).** The command
  was a process listing piped into `grep -E "eslint|tsc|…|git commit"`: the
  alternation puts `git commit` directly after a `|`, which the
  command-position test reads as the start of a pipeline stage, though it is
  inside a quoted argument. The whole commit gate ran (Stryker included, and
  it took the mutation lock, so a real commit running in the background
  waited behind it), and the tool call was denied with "32 violation(s)" for
  a commit nobody had asked for. The matcher is deliberately not a shell
  parser, and the miss direction it accepts is the safe one; this is the
  other direction, an over-match that costs minutes and a confusing denial.
  Candidate: skip a `git` that sits inside a quoted string (track `'` and
  `"` while scanning for separators), which needs no parser.
- **The commit rung judged the file on disk, not the staged content
  (2026-11-27, fixed on the Swift-pack lane as `guardrails/staged-differs`).**
  Found as a disagreement: `gate --mode=pretooluse` refused a staged change
  for 17 duplication findings, and the husky pre-commit gate passed the same
  index minutes later. Cause: the commit rung takes its file list from the
  index (`git diff --cached`), and every analyzer then reads the file from
  the working tree. The working copy had been edited while the gate ran, so
  the clone detector saw the edited file and the commit kept the staged one.
  The same gap is open to ordinary partial staging (`git add -p`).
  Reproduced with the `dupes` parity fixture: its staged clone pair blocks;
  with one working copy edited and not staged, the gate exited 0. Now a
  staged file that differs on disk is an error at the commit rung, checked
  before the analyzers run (they are not spawned) and again after them (an
  edit that lands mid-run). The push and ci rungs judge the branch as it
  stands on disk and are unchanged. Cost, accepted by the owner: a partially
  staged file is refused until the rest is staged or stashed
  (`git stash --keep-index`).
- **A session that starts before the first build cannot spawn the fixer the
  gate names (2026-11-26, open; found on the Swift-pack lane).** The fixer
  agents are generated into `.claude/agents/` by `npm run build`, and that
  directory is gitignored, so a fresh clone has none. Agents load at session
  start. A cloud session starts on a fresh clone, builds, and then meets a
  commit-gate block whose pointer says "spawn the guardrail-fixer-thorough
  subagent": no such agent type exists in the session, and none will until a
  new one starts. The main agent fixed the violations itself from the gate's
  printed lines, which is the fallback the hook's wording already allows, but
  the pointer was wrong for the whole session. Candidates: have
  `session-start` say so when `.claude/agents/` is empty or older than the
  plugin source (build first, then start a new session); or have the pointer
  name the fallback when the agent file is missing on disk at block time.
- **`dupes` read two unrelated interfaces as a 71-line clone (2026-11-26,
  worked around in code; found on the Swift-pack lane).** Adding one optional
  member (`stack?`) to `Violation` made `fallow dupes` in semantic mode pair
  `violation.ts:15-81` with `hook-io.ts:30-100`, the `HookInput` interface:
  two member lists whose shapes rhyme once identifiers are normalised, with
  nothing to extract. It was reported at the commit rung only because
  `violation.ts` was in the diff. Resolved without an ignore entry, by
  carrying the stamp in its own small interface that `Violation` extends.
  The finding stands for adopters: semantic mode over long interfaces of
  optional members is a false-positive source, and the fixer's only honest
  move there is the restructuring above or an escalation. Candidates: seed
  `init`'s fallow config with a note on this class, or have the adapter drop
  a clone group whose every instance is a single interface body.
- **The PreToolUse commit gate checks the index BEFORE a compound
  `git add -A && git commit` stages anything (2026-11-06, open; found on
  #151).** The hook fires once, on the whole Bash command, so it gates the
  previous index; the new changes are first seen by husky's pre-commit. Seen
  twice on #151: the PreToolUse gate passed, then husky blocked the same
  commit on surviving mutants. Nothing slips through, since husky is the
  backstop, but the agent sees a pass then a block from one command, and the
  block comes under a different owner (next finding). Candidates: have the
  PreToolUse rung treat a leading `git add` as part of the commit (gate the
  working tree for the paths it names), or say plainly in its pass that it
  checked the index as it stood.
- **Husky's commit gate leases files as `nosession`, so the session's own
  gate takes its own fixer for someone else's (2026-11-06, open; found on
  #151).** The pre-commit hook has no session id, so the lease it takes when
  it blocks belongs to `nosession`. The fixer it names finishes and reports to
  the main agent, never to the gate, so the next commit through the
  PreToolUse gate (session-owned) sees a foreign live lease on the same files
  and says "do NOT spawn a fixer yet, wait for that one". It costs the one
  deferral `MAX_LEASE_DEFERRALS` allows. Candidate: resolve husky's owner to
  the session that ran the `git commit` (the PreToolUse rung could leave its
  session id for the hook it is about to trigger), or release a lease once
  its manifest's violations re-verify clean.
  Seen again on #176 (2026-11-19), worse: no fixer had been spawned for the
  `nosession` manifest at all, so "wait for that one" could never end. The
  main agent spawned one against its own session manifest instead.
  Fixed 2026-11-27 with #216, the other way round from the candidates above:
  a commit-gate run with no session takes no lease at all (see the hardening
  lane entry below).
- **A fixer games the clone detector (2026-11-19, open; found on #176).**
  Given `fallow/code-duplication` findings on four small parsers, one fixer
  extracted a helper. The next, given the clones that were left, rewrote the
  bodies in deliberately different shapes (ternaries in two, early returns in
  two) "so the bodies do not match each other". The duplication was still
  there, just hidden from the detector, and the diff-auditor can't see that,
  because nothing was suppressed. The main agent replaced the four with one
  schema-driven reader. Candidate: the fixer prompt for duplication says that
  reshaping code to evade the detector is not a fix, and that the remedy is to
  extract or to escalate.
  **Partly fixed with #287 (PR 1).** The gate records each clone group it
  blocks on, with a copy of every instance's file. When fallow stops
  reporting the group, it checks the diff for a removed copy (a copy deleted
  or emptied, or a site that now calls shared code or the other copy), and
  raises `guardrails/clone-reshaped` when both copies are still there. That
  finding goes to the main agent with a direct pointer, never to a fixer,
  and blocks once: the same state on the next attempt is released, with a
  line and a decision-log row. The fallow message, both fixer prompts and a
  new `removing-duplication` guidance doc say that a reshape is not a fix.
  The scope-check hook now logs its refusals (`refusals.jsonl`, in
  `guardrails report`), the data for choosing the next structural class.
  Still open: the fixer cannot create the new module an extraction often
  needs (PR 3, the refactorer and the add-only grant), and it cannot check
  its own work (PR 2, `fixer-check`).
- **The mutation-deferred message tells an agent to run the push gate even
  while another session schedules the lock (2026-12-04, open; found on
  #287).** Every commit on that branch deferred mutation testing because the
  machine lock was busy, and each deferral ended "before you report done,
  run `guardrails gate --mode=push` in the background". An agent follows
  that literally, so it queues a push gate behind a lock another session is
  already scheduling. Candidate: say that the push rung measures the files
  when the branch is pushed, and drop the instruction to run it, or make it
  conditional on no other session waiting for the lock.
- **`eslint --fix` (PostToolUse autofix) turned a type guard into a tsc
  error (2026-11-06, open; found on #151).** A `.some()` comparing each
  member of an `as const` tuple (`WIRE_KINDS`) to `kind` was rewritten by
  `unicorn/prefer-includes` to `WIRE_KINDS.includes(kind)`, which does not
  typecheck (`string` is not assignable to the tuple's union). The fix is
  mechanical and silent by design, so the agent meets the breakage as a type
  error it did not write. Worked around with a `ReadonlySet<string>`.
  Candidate: drop `prefer-includes` from the autofix set, or re-run `tsc` on
  the autofixed file and revert a fix that introduces an error.
- **A stopped gate loses stryker's partial report only when stryker gets two
  signals (2026-11-07, measured; #156, plan
  `docs/superpowers/plans/2026-11-07-stryker-incrementals.md` task 0.4).**
  Measured on stryker 10.0.0 and Node 24 on macOS, with a 210-mutant fixture
  under the gate's real chain: `runUnderLock` → `lockf -k -s -t 10800` (temp
  lock) → the resolved `stryker` bin, with the progress plugin appended. A probe
  plugin logged every signal stryker's main process got. The gate was signalled
  30s in, part-way through the mutants:

  | Stop                                                         | Signals stryker got                                       | Partial `stryker-incremental.json`      |
  | ------------------------------------------------------------ | --------------------------------------------------------- | --------------------------------------- |
  | SIGINT to the gate                                           | 1 SIGTERM (the gate's forward to the group)               | yes, parses, 61 Killed                  |
  | SIGINT to the gate's process group                           | 1 SIGTERM (the locked group is detached, out of reach)    | yes, 61 Killed                          |
  | SIGTERM to the gate                                          | 1 SIGTERM                                                 | yes, 61 Killed                          |
  | SIGTERM to every pid in the tree (tree-kill, a harness stop) | **2 SIGTERMs, 7ms apart**: its own and the gate's forward | **no**: "Forced exit", `reports/` empty |
  | SIGKILL to the gate                                          | none. Orphaned, it ran to the end holding the lock        | full report                             |

  So the single-signal paths already save (stryker-js#5986 works for SIGTERM
  as well as SIGINT). The loss is #6257's double signal, and **the gate's own
  forward is the second one** whenever whatever stops the gate also signals
  its descendants. That matches the dialed.run gate stopped 1h40m in. No gate-side
  dedupe can see a signal sent straight to stryker, so the duplicate has to be
  absorbed inside stryker. Phase 4 therefore does three things: the progress
  plugin (already loaded into every locked run) ignores repeat stop signals
  after the first; the gate sends each group exactly one SIGINT; and a
  detached reaper SIGKILLs the group after `mutationLock.stopGraceSeconds`
  (30) if it is still alive, on a forwarded signal and on the hook deadline
  alike.

- **The machine lock now wraps stryker itself, on every rung (2026-11-01,
  fixed; spec `docs/superpowers/specs/2026-11-01-mutation-lock-design.md`,
  plan `docs/superpowers/plans/2026-11-01-mutation-lock.md`).** It replaces
  the shell lock around the whole push gate, and the `gate-lock` probe that
  let a no-stryker push skip it (below). The gate takes the lock around the
  stryker run alone: stop tries once and defers to commit, commit waits
  `mutationLock.commitWaitSeconds` (60) and defers to push, push waits
  `pushWaitSeconds` (10800) and blocks. A deferral is a `warn` that tells
  the agent there is nothing to do. A waiting run names the holder and its
  progress from a holder file, which a stryker reporter plugin writes on the
  run that holds the lock, and counts the queue from `ps`.
  `guardrails lock-status` shows the same once. Follow-ups: #147 (queue
  order), #148 (aborting a long holder early). Found on the way:
  - **The PreToolUse commit gate checked the whole branch, not the staged
    files.** `runCommitGate` was called without a scope and fell back to
    `branch`, so every agent commit re-mutated every file the branch had
    touched. On a long branch it hit the 240s hook deadline every time,
    which is what stalled this work before the reboot. It now passes
    `staged`, or `branch` when the command also pushes. Fixed TDD-first.
  - **`child.kill()` on a spawn that has not started signals the caller's
    process group** (Node 24). A spawn that will fail with ENOENT has no pid
    until its `error` event, and killing it before then sent SIGTERM to the
    whole group, including the shell that ran the tests.
    `terminateChildren` now skips a child with no pid. Its test runs in its
    own session, so a regression cannot kill the runner.
  - **SIGTERM to `lockf` frees the lock and orphans its command**
    (measured). That is why the locked spawn runs as its own process group,
    is killed as one, and why the CLI forwards SIGINT/SIGTERM to the groups
    it owns.
  - **Open: the PreToolUse hook resolves guardrails-core from the session's
    cwd, not the checkout the command runs in.** A session started in the
    main checkout gated this worktree's commits with the main checkout's
    older install, until each commit command started with an explicit
    `cd <worktree>`. The #123 delegation sees a `cd` or `git -C` in the
    command, not a shell already inside another checkout.
  - **Open, cosmetic: a line-less violation prints as `file:?`.** Every
    `mutation-deferred` warning shows that way.
  - **Open: this repo's own `npm run test:coverage` runs the stryker drift
    guards outside the lock**, so a push here can still run stryker next to
    another checkout's. The fixtures are small, but it is the case the lock
    exists for.
  - **Open (2026-11-07, found on #156; #158): an agent cannot point the
    PreToolUse commit gate at another lock.** A coordinator asked a lane to keep off
    `~/.guardrails-gate.lock` while another project's lanes shipped. Husky's
    pre-commit inherits the command's environment, so
    `GUARDRAILS_GATE_LOCK=<scratch> git commit` redirects that gate. The
    Bash PreToolUse hook does not: it runs in the host's environment, sees
    the `git commit` and runs the commit gate with stryker under
    `machineLock(process.env)`, which is the real lock. The only ways to
    commit a `src/` change without queueing on the shared lock are ones
    the repo rightly forbids (`--no-verify`, or editing the hook config).
    The lane held its commits instead. Possible fix: the pretooluse gate
    reads a `GUARDRAILS_GATE_LOCK=` prefix off the command, the way it
    already reads `cd`/`git -C` targets (#123). Or a per-session lock
    override in `.guardrails/state/` that the hook honours.
  - **Open: a push that waits long for the lock loses its connection.** git
    connects to the remote before it runs the pre-push hook, so a push that
    queued behind another checkout's stryker (here about an hour) found
    `Connection to github.com closed by remote host.` when its own gate
    finished. The old shell lock had the same exposure. A gate that passed
    leaves its memo, so re-pushing the same tree is `cached: true` and
    quick, but the agent has to know to do that. Candidates: `ship` waits
    for the lock (or re-pushes once after a cached pass) before it lets git
    connect.
  - **A repo that sets its own `GUARDRAILS_GATE_LOCK` splits the queue.**
    The lock is meant to be one per machine, so a repo-level override puts
    that repo's runs in a separate queue, and they never wait behind
    anyone else's. Resolved for dialed.run (2026-11-07): it used to point
    the variable at `~/.dialed-gate.lock`, but its gates now use
    `~/.guardrails-gate.lock` and nothing in its config sets it.
    `~/.dialed-gate.lock` is a leftover, last touched 2026-10-22.

- **The husky advice dropped the lock, and the lock serialized pushes that
  had nothing to protect (2026-11-01, fixed, then superseded by the entry
  above, which removed `gate-lock` and the shell lock; plan:
  `docs/superpowers/plans/2026-11-01-push-lock-skip.md`).** Two findings
  from one question: "can a push with no stryker work skip the lock queue?"
  - **The lock queued pushes that run no mutation testing.** A docs-only
    push waited behind another worktree's stryker run. The new
    `guardrails gate-lock` command answers whether a push needs the lock
    using the gate's own rules (the push memo, `isAnalyzerSelected`,
    `strykerScope`). `.githooks/pre-push` skips the lock only on exit 0, so
    an older CLI, which doesn't know the command, still queues.
  - **This repo never took the lock at all.** Husky owns `core.hooksPath`,
    so `.githooks/pre-push` was inert, and `.husky/pre-push` called
    `gate --mode=push` directly. That is what `foreignHooksPathWarning` told
    every husky user to do, and it only named pre-commit. The warning and
    both hook headers now say to chain `sh .githooks/<hook>`, and
    `.husky/pre-push` does.
  - **Since fixed by the entry above: stryker on the commit rung was never
    serialized.**
    Stryker's floor is `commit`, and the lock wraps only the push rung. On
    2026-11-01 two dialed.run worktrees ran stryker at the same time
    (machine load around 34) while five pushes queued on the lock. So the
    lock bounds the push rung's share of mutation testing, not mutation
    testing itself. The likely fix is to take the same lock around stryker
    wherever it runs. That needs a design pass first: a commit cannot wait
    hours the way a background push can.

- **The dialed.run transcript audit (2026-09-25 → 10-09) found fail-open paths
  that only appear with parallel agents in nested worktrees (fixed; plan:
  `docs/superpowers/plans/2026-10-09-worktree-fail-closed.md`).** One
  coordinator session and ~190 subagents, mostly in `.claude/worktrees/*`
  checkouts. Each finding was verified against the code, the transcripts, or a
  live probe of the host before it was fixed:
  - **A commit-rung fixer was never scope-locked.** The lock recognised only
    the stop rung's `<session>.last.json` plus its marker. The commit gate
    (#49) wrote `<session>-commit.last.json` and no marker, so a commit-rung
    fixer could edit `guardrails.config.json`, and one did. The commit gate
    now opens a marker for an agent's commit. The lock unions every open loop
    of the session and expires a rung marker after the lease TTL (on Codex
    and Copilot a live marker confines the whole session). It reads scope
    from the target file's checkout as well as the cwd's.
  - **Dogfooding that lock found its own gap:** a fixer handed surviving
    mutants could not edit the tests that would kill them, because mutants
    are filed against the source file. A violation's `relatedTests` are now
    editable.
  - **A CLI resolved from an ancestor's `node_modules` exited 1 for every
    command.** Claude and Codex treat exit 1 as non-blocking, so every gate
    was silently skipped, including on a `git commit --no-verify` that went
    through. Copilot treats a non-zero pre-tool exit as a deny, so there it
    denied every tool call. About 1,000 occurrences across ~45 agents. Hook
    modes now answer with an explicit decision.
  - **The Stop gate verified whichever checkout the shell last `cd`'d into.**
    A live probe showed the Stop payload's `cwd` follows `cd` while
    `CLAUDE_PROJECT_DIR` stays at the session root (and is the worktree under
    `claude --worktree`). About 150 coordinator Stop runs verified lane
    worktrees, and their fixers edited files other agents were mid-way
    through. Codex and Copilot expose no project root, so they keep cwd.
    #334 then had the Claude Stop also gate each worktree the main thread
    itself edited, recorded by the `autofix` hook; a Bash-only edit is the
    known gap.
  - **Timeouts fail open on every host, and Copilot's default is 30s.** Our
    Copilot wiring set no `timeoutSec`, so any commit gate slower than half a
    minute was skipped. Gate modes now also carry their own deadline below
    the host timeout and stop their analyzers when it expires.
  - **The Stop gate re-verified idle turns.** That was ~750 runs at a 26s
    median in one session, with 583 of 586 logged decisions clean. An
    unchanged tree (a temp-index `write-tree` fingerprint) now skips verify,
    and the decision log marks those rows `cached`.
  - **Fixers kept adding suppressions (#77).** The scope-lock now refuses an
    edit that adds one, with the reporting route in the message.
  - **The PreToolUse git-write matcher read quoted heredoc bodies as
    commands.** A backtick counts as a command separator, so a script or a
    commit message quoting `` `git commit` `` ran the commit gate. Hit three
    times while building this fix. Quoted heredoc bodies are now stripped
    before matching; unquoted ones, which do expand, are kept.
  - **Building it surfaced a test-isolation hazard.** The Stop gate now
    issues a writing git call (`git add -A` into a private index). A Stryker
    mutant dropping that call's options ran it from the sandbox, which sits
    inside this repo, and staged the whole working tree into the real index
    twice. That is the same shape as the end-to-end suite's earlier 122-file
    incident. The fingerprint tests now set a `GIT_DIR` trap, and the
    end-to-end exec pins cwd-less calls to its temp repo.
  - **Followed up in the next PR:**
    - **The Stop gate gave up on a running fixer after one wait.** A lease
      now carries `lastSeenAt`, which the scope-check hook stamps whenever the
      host attributes a tool call to a fixer type. A lease whose fixer was
      seen in the last five minutes keeps being honoured past the one-wait
      bound, still capped by the 30-minute TTL. Copilot never attributes
      `preToolUse` calls, so it keeps the one-wait bound. Live-checked in a
      fresh Claude Code session (2026-10-10): the Stop gate took the lease at
      19:46:31 and the fixer's first tool call stamped `lastSeenAt` at
      19:46:37; main-thread calls in between did not. The multi-wait path
      itself was not reproduced live (it needs a slow fixer racing a second
      Stop), so it rests on the unit tests.
    - **Codex identity.** Codex has sent `agent_id`/`agent_type` on
      `PreToolUse` for thread-spawned subagents since `openai/codex#22882`.
      Sibling subagents now narrow on it. The main thread narrows once a fixer
      in the same session has carried the field: before that, a missing
      `agent_id` cannot be told apart from an older Codex's fixer.
    - **The "4h push lock" was not a hang, and a wall-clock budget would
      have blocked real work.** Re-traced in dialed.run's transcripts, the
      2026-10-07 run (PR #158) was a 7h38m Stryker run at load ~90, with
      several worktrees mutating at once. It ended with five real survivors;
      the next push passed and the PR merged. Of 105 timed pushes, 50 ran
      over 30 minutes and 30 over an hour, all explained by diff size,
      queueing or CPU starvation. The one true hang (2026-09-18) sat at 0% CPU
      with no progress. The lock in question is dialed.run's own pre-push
      `lockf`, not guardrails-core's. So no wall-clock budget. The follow-up,
      if any, is stall detection: no mutant progress for N minutes.
  - **Still open from the same audit:** Fixers still cannot verify their own
    work (#93); every fixer in this build said so. Reusing a still-running
    fixer for a same-tier re-block (Claude Code's agent messaging) could save
    it re-reading files; the lease heartbeat now gives the hook the liveness
    signal that idea lacked.
  - **Live checks after the restart (step 8 of
    `docs/live-loop-verification.md`, run as headless `claude -p` sessions in
    throwaway worktrees):**
    - In a worktree with no install, a commit was denied with the remedy and
      the Stop was blocked once. The agent ran `npm ci`, and its retried
      commit then passed a real gate.
    - A commit-rung fixer was scope-locked (its new test file was denied).
    - Stop runs launched at the repo root that `cd` into a worktree logged
      at the root.
    - Idle Stops logged `cached: true`.
    - Gap found: `relatedTests` listed only DIRECT importers, so a fixer
      locked to its manifest could not reach the tests of an extracted helper.
      Those are exercised through the parent module's tests, and extraction
      is the fix fixers reach for on a duplication finding. Fixed:
      `relatedTests` now falls back to tests one import away (test → module →
      file) when no test imports the file directly. A brand-new file with no
      test anywhere still escalates to the main agent. That is deliberate,
      because the agent that wrote the code knows what its first test should
      assert, and under TDD it should not happen.
  - **A second sandbox escape, through the environment.** Hooks run with
    CLAUDE_PROJECT_DIR set, and the commit gate runs stryker from a hook. A
    mutant that dropped `sessionCwd`'s injected env made the stop-gate tests
    verify the developer's real checkout and write fixture-session state into
    it: seven times in this build, and once in a live-check worktree. The test
    module now scrubs CLAUDE_PROJECT_DIR at module scope. A control run
    without the scrub wrote state into a canary repo; with it, nothing did.

- **The gate could hand work to the main agent while its own fixer was still
  editing (fixed).** Observed in the #61 session. When the manifest is UNCHANGED
  the Stop gate says "a fixer you already spawned is most likely still running —
  wait for it to report", which is the right guard. When the attempt budget was
  EXHAUSTED it said "survived the fix loop, resolve them directly" with no such
  check — so it told the main agent to edit a file the fixer it had named one
  turn earlier was still working in. The main agent's edit raced the fixer's and
  failed on a stale match; had it matched, it would have clobbered the fixer's
  write. Same class of bug the unchanged-manifest guard exists to prevent,
  missing from the other exit.

  `escalationPointer` (then named `fullDump`) now takes the in-flight fixer's
  name and appends a wait-first caveat, on exactly the `isStalled` signal
  `unchangedPointer` already reads.
  The escalation itself is deliberately NOT withheld: an unchanged digest cannot
  distinguish "still running" from "finished and achieved nothing", so blocking
  on a change that may never arrive would trade a race for a hang, and the
  attempt budget is spent either way. What changed is that the agent is told to
  let the in-flight fixer land before editing.

- **The commit gate and the Stop gate direct fixers independently, so the two
  rungs can put two fixers in the same files (observed in the #69 session; it
  raced and did damage in a later one — #76, fixed).** The commit gate blocked,
  wrote `<session>-commit.last.json`, and named a fixer, which was spawned and
  began editing. While it was still running, the turn ended, the Stop gate ran,
  found the same nine violations, wrote them to `<session>.last.json` — a
  DIFFERENT path — and issued its own "spawn the fixer" pointer with no mention
  of the one in flight. The main agent declined and waited, so nothing raced
  that time; had it complied, two fixers would have been editing one file.

  **It raced in the dialed.run adoption and the file did not compile.** Two
  fixers, two manifests, one file: one removed `and` and `inArray` as unused
  imports while the other's code still used both. Each fixer was individually
  correct about its own manifest, and nothing in the loop noticed — the main
  agent caught it by reading the fixer's report against its own memory of the
  file. Two further collisions the same week were self-detected by the fixer
  rather than by the harness: one finished with zero edits after its Edit was
  refused as stale, and one found its shared helper overwritten mid-refactor
  and adopted the other version by luck of ordering.

  The existing in-flight guard closes this one firing late, and only within a
  rung. It reads an UNCHANGED manifest digest, and on the Stop gate's FIRST
  firing there is no prior digest at that path to compare against — the
  violations are new _to that manifest_, however long a fixer has been working
  on the identical set at the commit gate's path.

  **Fixed by a file-level lease** (`FixerLease` in `state.ts`, persisted to
  `.guardrails/state/leases.json`). When a rung names a fixer it claims the
  files that manifest's violations name; when either rung is about to block and
  those files are already claimed by another manifest, the pointer says WAIT and
  names the holder instead of ordering a spawn. Both rungs run the same cycle,
  so whichever fires second is the observer — which is what makes it symmetric,
  and what a session-state "a fixer is running" flag would not have given: a
  lease is a claim on FILES, so two fixers in disjoint file sets still run in
  parallel, which is the property worth keeping. Bounded twice: each lease
  honours one deferral (`MAX_LEASE_DEFERRALS`), because the owning rung only
  releases when it fires again and the agent may never make the commit attempt
  that would; and a TTL clears a claim whose rung never fires at all.

  This entry **subsumes** the session-state proposal it used to end with, and
  the "one manifest per session, both rungs" option #76 suggested. That option
  does not actually hold: the two rungs run different analyzer profiles, so
  their violation sets — and therefore their digests — differ even over the same
  files, and `runCommitGate` neither loads session state nor calls `decideGate`,
  so there is no digest at that rung to compare against.

  **Still open from #76** and not in this fix: the fixer prompts should re-derive
  a dead-code or unused-import finding from the file as it stands at edit time
  rather than trusting the manifest, since that class is exactly what a
  concurrent edit invalidates. The gate now says so in the pointer, which
  reaches the MAIN agent; saying it to the fixer itself belongs in
  `guardrails-plugin/agents/`.

- **The main agent has no liveness signal for a fixer, so a slow one becomes a
  collision (observed while building #76, unfixed).** A
  `guardrail-fixer-thorough` on a four-mutant commit-rung manifest reported
  after **~2 hours of wall clock** — 8m47s of actual tool work across 34 tool
  uses. It answered neither the wait nor a direct "stop exploring and report
  now" message during that window, and wrote nothing to the worktree the whole
  time, which is indistinguishable from the zero-edit hang below.

  The main agent eventually did what plan.md already records as the recovery:
  read the manifest and fixed it by hand. The fixer then reported — and had
  reached **exactly the same two fixes**, independently, which is a good signal
  about the tier and a bad one about the loop: two writers converged on one file
  set, and only the ordering kept it from being a real clobber. Its own report
  says so ("already resolved in this worktree — apparently by a concurrent
  process").

  This is the half of #76's option 1 that the lease deliberately does **not**
  cover. A lease is taken when a GATE names a fixer; the main agent's own edits
  are not a gate firing, so nothing claims files on its behalf and nothing
  warns it that a fixer holds them. Closing it needs a signal guardrails cannot
  currently see — the host owns subagent lifecycle — so the candidates are a
  PostToolUse check that warns when the main agent edits into a live lease, or
  a fixer-reported heartbeat. The first is in-design and cheap; the second is
  not ours to write.

- **Two consecutive `guardrail-fixer-thorough` runs read for minutes and wrote
  nothing (observed in the #69 session, unfixed).** First run: 13 mechanical
  eslint violations in one source file and one test file, five minutes, zero
  edits, still exploring when stopped ("Let me find the test for
  `strykerMutateNegations`"). Second run, on a 13-violation manifest and with
  an explicit "work the manifest directly, do not explore" instruction: eight
  minutes, zero edits, stopped while still locating a function definition the
  manifest had already named with a line number.

  Both were killed and the main agent fixed the manifest by hand in a few
  minutes — including the two findings a fixer would have been right to
  escalate rather than patch (an unreachable `catch`, and an early return the
  new code had made redundant), which a reading-only agent never got far enough
  to notice. So the cost here is not a wrong fix, it is a fixer that does not
  converge on a manifest small enough to fix directly.

  **Measured from the two transcripts, and the cause is the tool list.** Both
  agents are `tools: Read, Edit, Write` — no `Grep`, no `Glob`. Fixing a
  violation means finding the code (the manifest gives file + line, so this
  part works) and then finding _its test_, which nothing tells them. Without
  search that question has no answer but guessing.

  Run 1: 5m06s, 47 reads, **33 of them errors** — 23 `File does not exist`
  against invented test paths (`mutate-scope.test.ts`,
  `stryker-mutate-positives.test.ts`, `stryker-negations.test.ts`,
  `run-stryker.test.ts`, `can-reuse-incremental-cache.test.ts`, a dozen more),
  7 `EISDIR` from trying to Read directories as a substitute for listing, and 3
  oversize refusals from reading `reports/mutation/mutation.json` (424k tokens).
  It never found `orchestrator.test.ts`, because this repo names test files by
  subject area, not by symbol — every guess was a plausible name for a file
  that does not exist.

  Run 2: 8m23s, 22 reads, almost no errors, and stuck for a different reason —
  it paged `src/verify/index.ts` (1938 lines) and
  `test/verify/orchestrator.test.ts` (4187 lines) in overlapping windows
  (`offset=100000` to probe the length, then 3500+644, 2400+400, 2800+700,
  1600+800, 1200+400), looking for a definition by eye. A grep would have been
  one call.

  **Both fixes shipped together.** The fixers are now
  `Read, Grep, Glob, Edit, Write`, and search takes the read rule rather than
  an exemption: `READ_TOOLS` gained `grep|glob`, so a search rooted outside the
  repo is denied exactly as an out-of-repo `Read` is. That classification is
  load-bearing in the other direction too — `hookFilePaths` reads
  `tool_input.path`, which on `Grep` is the directory to SEARCH, so before the
  reclassification a fixer grepping its own repo was denied as an unlisted
  write target and the tool would have been useless the moment it was granted.

  Alongside it, `covering-tests.ts` resolves the test files that import a
  violated file and attaches them as `relatedTests`, so the common case needs
  no search at all. Matched on the import graph, not on a filename convention,
  because convention is what failed: `test/verify/orchestrator.test.ts` is the
  test for `src/verify/index.ts` and shares no name with it, while a substring
  rule would hand `src/a.ts`'s tests to `src/ab.ts`. The corpus is read once
  per manifest, lazily, capped at 800 files and 512KB each; a repo past the cap
  gets no hint and greps instead, which is the pre-existing behaviour.

  Since #120 the import graph is TypeScript's, not a regex's:
  `import-graph.ts` scans with `ts.preProcessFile` and resolves with
  `ts.resolveModuleName` under the importing file's own project options. The
  regex had matched prose (`data-part="rail". "The …` yielded the specifier
  `"."`, a directory, and crashed the commit gate with EISDIR — #118), and the
  hand-written resolution never knew tsconfig `paths`, so an alias-importing
  repo got no hint at all. On this repo's own corpus the two agree on 58 of 59
  source files; the 59th (`src/index.ts`) was 7 regex false positives. Cost:
  ~350 ms once per blocking gate (TypeScript load plus the first corpus pass),
  then ~9 ms per further file — the same as the regex — because answers are
  kept per file. No `typescript` installed means no hint, never a guess.

  Grep is the general fix and `relatedTests` is the fast path — neither
  replaces the other. A fixer still has to search when the test it needs does
  not exist yet, which is the `no-coverage` case.

  **The three surfaces do not get the same fix, and checking that changed the
  change.** The tool grant is per-host and none of it carries across:

  - **Claude Code** — `tools: Read, Grep, Glob, Edit, Write` in the agent
    frontmatter. The full fix.
  - **Copilot** — the grant is a different vocabulary, and the first pass
    missed it. Copilot's identifiers are `execute`, `read`, `edit`, `search`,
    `agent`, `web`, `todo`, and `Grep`/`Glob` are documented ALIASES of
    `search` (docs.github.com/en/copilot/reference/custom-agents-configuration)
    — so `COPILOT_TOOLS` needed `search` added or the Copilot fixer kept the
    bug while the Claude one was fixed. `templates.test.ts` now fails if either
    surface ships without a search tool, or if Copilot's list ever gains
    `execute`.
  - **Codex** — gets NEITHER half of the tool fix, and cannot. It has no
    per-agent tool allowlist at all (`openai/codex#16226`), so there is no
    frontmatter to grant through; its search is the shell, and the capability
    lock denies shell outright while a manifest is active. Relaxing that is not
    on the table — a fixer that can run commands can run a weakened suite and
    report success, which is the property the whole loop rests on. So on Codex
    `relatedTests` is not the fast path, it is the only path.

  That asymmetry is the argument for having built both halves rather than
  stopping at the tool grant: the manifest is the one channel every surface
  reads, so a fix delivered through it is the only one that reaches all three.

  **And checking that turned up a second, worse bug on the same channel.**
  Copilot's documented rule is that **all unrecognized tool names are silently
  ignored**. Of the five names `COPILOT_TOOLS` used to carry — `view`, `edit`,
  `create`, `apply_patch`, `str_replace_editor` — only `edit` is a recognised
  identifier. `view` is the CLOUD-AGENT MAPPING of `read` (the name the runtime
  reports, not one you may ask for); `create` and `apply_patch` appear nowhere
  in the table. So the Copilot fixer's effective grant was `edit` alone: it
  could not read the file it was told to fix, or the manifest naming it, and
  nothing said so. The channel has never been exercised end to end, which is
  why it went unnoticed.

  Now `['read', 'edit', 'search']`, canonical names only, with `execute`,
  `agent`, `web` and `todo` withheld for the reasons each is dangerous to this
  loop — `execute` above all, since a fixer that can run commands can run a
  weakened suite and report success. `templates.test.ts` pins the list exactly
  (so a well-meant `view` cannot creep back) and separately asserts the four
  withheld capabilities are absent.

  The two namespaces are worth keeping straight, because the fix depends on
  not conflating them: the agent frontmatter takes Copilot's CANONICAL
  identifiers, while the hook matchers and `READ_TOOLS` match the names the
  runtime actually reports (`view`, `search`, `str_replace_editor`, …). Both
  are correct in their own place; the old list was frontmatter written in the
  runtime's vocabulary.

  **Still unverified:** none of this has run live on Copilot. The next thing
  that channel needs is one end-to-end pass of
  `docs/copilot-live-loop-verification.md`, which would have caught a fixer
  with no read tool immediately.

- **A fixer proposing a sanction is often a restructuring signal, not an
  exemption request.** Three times in the #59/#61 sessions a fixer correctly
  proved a mutant equivalent, correctly refused to self-grant, and escalated —
  and all three times the equivalence was an artifact of the code's shape and
  vanished under a small restructure: a `return` moved out of a `try` so
  `continue` stopped being the loop body's last statement; a conditional spread
  replaced by a pass-through typed `| undefined` (the idiom
  `CommitGateOptions.sessionId` already documents); a `ReadonlySet<string>`
  widened to `ReadonlySet<unknown>` so a compiler-only `typeof` guard could go.
  A mutant avoided costs nothing; a mutant suppressed costs a sanction someone
  justifies for as long as the line lives. The fixers cannot do this — the
  restructure is outside their scope-lock and sometimes outside the manifest's
  file — so `crushing-mutants` now opens with "First: can the equivalence be
  removed instead of suppressed?", addressed to the MAIN agent, naming all three
  shapes and telling it to try them before taking an equivalence claim to the
  developer.

- **A mutation-survivor fixer has no way to FIND the test file.** Observed twice
  in the #59 work: `guardrail-fixer-thorough` has `Read`/`Edit`/`Write` and no
  `Grep`/`Glob`/`Bash`, so locating the test that covers a mutant in
  `guardrails-core/src/verify/index.ts` meant brute-forcing dozens of path
  guesses and finally reading `.git/index` directly for a file listing. The
  scope-lock is right — the fixer must not execute anything — but read-only
  SEARCH is not execution, and withholding it converts a one-step task into a
  long guessing game. Reproducible over-cost, not a one-off.

The first live run (assertionless test → escalation → correct fix) validated the
escalation ladder but surfaced improvements. Two are implemented on the
dogfooding branch (built-in loose-rule routing so test-integrity rules go to the
thorough tier from attempt 1; a `Read`-matcher scope-check denying the fixer
reads outside `repoRoot`). One remains:

- **State dir is cwd-relative, not git-root-relative — recurrence ledger
  fragments (found Phase C piece 3, ~~unfixed~~ **fixed**; see the second
  greenfield adoption's finding 3 below, which measured the consequence as a
  silently fail-open gate rather than only a fragmented ledger).** The six
  `cli-core.ts` handler sites now resolve through `resolveRepoRoot`, so state
  anchors at the git toplevel regardless of invocation directory and the
  hygiene half — nested `.guardrails/` dirs escaping the root-anchored
  gitignore pattern — is subsumed rather than needing a broader pattern. The
  original note, kept for the diagnosis it records:

  ~~There is no git-root resolution anywhere in `src`~~ — **correction (cli-resolution branch):**
  `src/repo-root.ts` now exports `findGitRoot`, called from `src/cli-core.ts`
  as part of the out-of-repo refusal check (see below). That resolution is
  used only for the fatal self-check, not for state placement: `cli.ts` still
  sets `cwd: process.cwd()` and the six `cli-core.ts` handler sites still
  compute `repoRoot = input.cwd ?? deps.cwd`, untouched by that work, so
  `stateDirectory(repoRoot)` resolves to `<cwd>/.guardrails/state`. Operating the
  same repo from different working directories — a subdir session, a manual
  `guardrails` CLI run, a drifted cwd — therefore writes to **different**
  `.guardrails/state/` dirs, so `recurrence.json` (the repeat-offender ledger
  that drives loose-routing/graduation) silently **fragments and undercounts**.
  Two facets: (1) **correctness** — recurrence is keyed to the invocation
  directory rather than the repo; (2) **hygiene** — `.gitignore`'s
  `.guardrails/state/` is a mid-separator (root-anchored) pattern, so nested
  `.guardrails/` dirs from non-root cwds escape it and can be accidentally
  committed (confirmed: `git status` showed a stray
  `guardrails-core/src/.guardrails/` as untracked). **Fix direction:** resolve
  `repoRoot` to the git toplevel (`git rev-parse --show-toplevel`, through the
  injected `exec`) rather than trusting cwd, so all state anchors at the true
  root regardless of invocation directory; this also subsumes the previously-noted
  "broaden the root-anchored gitignore" follow-up (Phase C piece 2 findings). TDD
  a `resolveRepoRoot(exec, cwd)` seam with a fake exec.

- **`Stryker disable next-line` silently misses a prettier-wrapped statement —
  found on PR #19, fixed there by removing the need for it; the drift-guard is
  still open.** Stryker matches a disable comment by **(mutator, line number)**,
  so `// Stryker disable next-line ConditionalExpression` above a statement that
  prettier has wrapped onto two lines lands on the first line — often a bare
  `const files =` with no mutants at all — while the mutated expression sits on
  the next line, unsuppressed. `cli-core.ts` carried exactly this: an
  eight-line, carefully argued equivalence note whose annotation had not been
  in effect since the statement was wrapped. It fails **quietly in the worst
  direction**: the recorded argument reads as active to every subsequent
  reviewer, while the gate reports the mutant as a live survivor that looks like
  new debt. The PR-#19 instance was resolved without a suppression at all — the
  duplicated `filePaths ?? filePath` shape was extracted into a tested
  `hookFilePaths()` seam, which makes the `[]`-vs-`[undefined]` distinction
  observable and the mutants genuinely killable — but the trap remains for the
  other ~25 `disable next-line` sites. **Fix direction:** extend the drift-guard
  (`test/drift/registry.test.ts`) to parse every `// Stryker disable next-line
<mutators>` in `src/` and assert the following line actually carries a mutant
  of each named mutator in the current report; a suppression that matches
  nothing is either misaligned or stale, and both should fail the build. Same
  class as the generated-`.claude/agents` trap: a formatter rewriting code that
  another tool keys on by line.

- **Diff-auditor was mention-blind, not suppression-blind — resolved in Phase
  B.** Dogfooding the auditor against its own diff (see `guardrails-
core/src/audit.ts`) surfaced that it was a context-free text scan: it flagged
  suppression-token _mentions_ — prose describing a token, string literals
  (e.g. a test fixture asserting on diff text), and even its own pattern
  source in `audit.ts` (`pattern: /@Disabled\b/` self-matched as a `code`
  finding on every edit to the file) — indistinguishably from real
  suppressions. Phase B made it **mention-aware**: a source-file extension
  gate (`AUDITABLE_EXTENSIONS`, so non-source files are never scanned);
  `directive`-class signatures (`eslint-disable`, `@ts-*`) are flagged only
  when they lead a comment, not when they appear as prose or inside a string/
  regex; `code`-class signatures (casts, Java annotations, test-skip calls)
  are matched only against the lexed **code portion** of a line, with a
  single-line lexer that excludes string, comment, regex, and (recursively,
  one level deep) template-interpolation spans. **Known limitations,
  documented in `audit.ts`:** the lexer is single-line only, so multi-line
  `/* ... */` block / JSDoc comments cut **both** ways — a directive suppression
  hidden in a multi-line comment body is missed (under-match / false negative),
  **and** a continuation line that merely _mentions_ a code-class token
  (`@Disabled`, `@SuppressWarnings`, `as any`, `.skip`) in prose is lexed as
  code and **over-matches** (false positive) — the latter is the more likely
  trigger for Phase-D Java's idiomatic Javadoc, and blocks a turn on legitimate
  documentation. (A template literal nested _inside_ another template's `${...}`
  interpolation is likewise skipped as an opaque string span rather than
  recursively lexed.) Both are structurally fixed by the roadmapped AST auditor
  (below), which tracks open-comment state across lines. Also noted while auditing the commit path — **now shipped (Phase E piece
  2):** `gate --mode=commit` and `gate --mode=pretooluse` honor
  `RepoConfig.enforcement` (`"warn"` vs `"block"`). Under `warn` both still
  run the gate and report violations/findings in full; only the exit code
  (`--mode=commit`) or the deny-payload-vs-stderr choice (`--mode=pretooluse`)
  changes, and each says outright that it is not blocking. `enforcement` is
  consulted only in `cli-core.ts` — it governs the commit/preToolUse surfaces
  alone, `toGateConfig` still does not forward it, and the Claude Code Stop
  loop is deliberately never softened by it. This repo sets its own
  `enforcement` to `"block"` in `guardrails.config.json`; at the time that was
  a correction, because the seed defaulted to `"warn"` and leaving it there
  would have made this repo's own gate advisory. The seed now defaults to
  `"block"` too — see the second greenfield adoption's findings below for why
  having to make that correction at all was the bug.

- **Auditor soundness: text lexer → AST (decided, roadmapped).** The auditor is
  a hand-rolled single-line lexer + regex signatures operating on _diff
  fragments_, not a sound parser. This has a permanent evasion ceiling for
  **false negatives**: any construct the line-lexer can't see (multi-line spans,
  above; unicode-escaped tokens; deliberately obfuscated formatting) can slip a
  real suppression past it. It is adequate _today_ because the threat is a
  weak-tier fixer adding **idiomatic** suppressions (which it catches) and it is
  one layer in defense-in-depth (scope-locked low-privilege fixer + `verify`/tsc
  - pre-push tests + CI + human review) — not the sole guarantee. It is also
    JS-centric: the regex-literal lexing is unsound for Java (no regex literals;
    `return a/b` could misparse), a latent fragility until the Phase-D Java pack.
    **The sound path (chosen for a future phase, not Phase B):** replace the text
    scan for TypeScript with a **TypeScript-compiler-API auditor** — reconstruct
    the post-fix file, walk the AST for suppression comment ranges, cast nodes
    (`AsExpression`/type-assertion), and `.skip`/`.only` calls, then intersect
    with the diff's added-line ranges. That structurally removes the string /
    comment / regex / template / multi-line false-positive _and_ false-negative
    classes for TS. `typescript` is resolved from the target repo (like the
    `eslint`/`tsc` bins today), so it adds no new dependency for TS projects; Java
    gets its own parser with the Phase-D pack. The text auditor stays as the fast,
    dependency-light, cross-language first pass. (Decision: Phase-B review, 2026-07;
    the text auditor ships as the Phase-B floor, backstopped.)

- **Tool/language-upgrade drift guard (first cut shipped, Phase C piece 1).**
  `guardrails-core` hardcodes third-party rule-ids/signatures in two places —
  the loose-class list (`loose-rules.ts`) and the diff-auditor suppression
  signatures (`audit.ts`) — plus, on the Copilot side, model identifiers (above)
  that also drift. `CLAUDE.md`'s "Upgrading leveraged tools" section already
  documents _which_ files to review on a linter/test/language bump, but that
  relies on a human remembering. Mechanize it: prefer a **deterministic check**
  over an "upgrade agent" — a test (or Dependabot-triggered CI step) that asserts
  every rule-id referenced in `loose-rules.ts` still exists in the installed
  plugin's rule set and that the auditor's suppression syntaxes still match the
  tool's current output, so a rename/removal **fails the build** instead of
  silently mis-routing or under-matching. Value grows as Phase C/D add many more
  analyzers (knip, dependency-cruiser, semgrep, stryker, pmd, spotbugs, …), each
  with its own hardcoded ids. A skill could complement it for the judgment part
  (spotting newly-added rules that _should_ be classed loose), but the
  drift-detection itself should be a gate, not advice. **Shipped:** knip issue
  types + the resolvable eslint-family loose ids now have an id-existence probe
  (`src/drift-guard.ts` + `test/drift/`, see the Phase C status below);
  `audit.ts`'s suppression-signature drift is the documented next registry
  entry.

- **Drift-guard finding: `no-assertionless-test` resolves to no installed
  plugin.** `loose-rules.ts` `LOOSE_RULE_NAMES` lists `no-assertionless-test`,
  but no installed ESLint plugin provides it (checked while building the
  drift-guard). Likewise `boundaries/` has no installed plugin. Both are
  excluded from the drift-guard's asserted set and documented as
  forward-declared in `test/drift/registry.test.ts`; move them into `knownIds`
  when their plugins land. Harmless today (a loose name matching nothing never
  classifies anything), but recorded so the entries aren't mistaken for live.

- **Repo-hygiene: `main` is stale in this worktree.** This worktree's `main`
  ref still sits at the initial commit, so the commit gate's merge-base diff
  (added by Phase B's baseline fix, above) spans the **entire repo history**
  rather than just this phase's changes — every previously-landed suppression
  is (correctly, but wastefully) re-diffed and re-audited on every commit.
  Advancing `main` to the true integration base once this branch merges would
  both narrow the gate's diff scope and speed up `verify`; no code change,
  just a repo-hygiene follow-up.

- **Per-cycle diff-auditing (oscillation / test-weakening).** The diff-auditor
  is anchored to the _original_ pre-fix snapshot, so a fixer that adds an
  assertion and a later fixer that removes it nets back to baseline on a _new_
  file and slips through — the momentary weakening isn't flagged (it was caught
  only because re-verify + escalation converged). Fix: audit each fixer's edit
  against the _immediately prior_ fixer state (snapshot per cycle, not once), and
  extend the auditor's signatures to flag _removed_ assertions (`-` lines
  containing `expect(`/`assert`), not just _added_ suppressions. Needs its own
  small design (per-cycle snapshot lifecycle + false-positive guard for
  legitimate refactors).

- **Fixer edit-scope: cross-file fixes** (raised in PR #4 review). The
  scope-lock confines the fixer to the files named in the manifest, but the
  _optimal_ fix sometimes lives elsewhere — a type error surfaced in `A.ts`
  whose real cause is a wrong type in `B.ts`. Today that fix is **denied**, the
  fixer can't resolve it, attempts exhaust, and it **escalates to the main
  agent** (terminal tier, no scope-lock, full latitude) — which is the intended
  safety fallback, but it burns attempts first. Options to consider: let the
  manifest carry a broader `editScope` (e.g. the flagged file's local imports),
  or let the fixer _request_ an out-of-manifest edit that the gate approves once.
  Monorepo sibling packages are already in-scope when `repoRoot` is the workspace
  root, so this is about genuinely cross-file (not cross-package) fixes.

- **Configurable read-scope** (raised in PR #4 review). The `Read` scope-check
  denies all out-of-repo reads. A repo might legitimately need the fixer to read
  an external shared config or tool file. Deferred (YAGNI) — no concrete use case
  yet, and the safe default is deny; monorepo siblings are already in-repo when
  `repoRoot` is the workspace root. When a real case appears, add a
  `fixerReadAllowlist: string[]` to `guardrails.config.json` (extra roots the
  fixer may read), mirroring how `looseRules` extends the built-in defaults.

- **A diff-scoped gate charges a file's entire historical mutation debt to
  whoever first touches it (found on the cli-resolution branch, unfixed).**
  Adding one line to `guardrails-core/src/cli.ts` — a deliberately logic-free
  wire, tested only via subprocess spawn — put it in the commit diff, and the
  commit gate's stryker rung reported 12 `stryker/no-coverage` violations on
  its pre-existing lines. The change was unlandable without either suppressing
  a documented non-suppressible rule or editing `stryker.conf.json` to make
  the gate pass — both forbidden. The work was restructured to avoid touching
  the file at all, at the cost of a weaker seam (`CliDeps.selfPath` became
  optional with an implicit `import.meta.url` fallback, where the spec's §6
  wanted required injection). **Fix direction:** mutation findings should be
  scoped to changed LINES, not whole changed files, the same way the
  diff-auditor and eslint rungs already are. This will hit adopters harder
  than it hits us — their repos are not greenfield, so nearly every file they
  touch carries pre-existing mutation debt.

- **`.stryker-tmp/` is excluded from every scratch-ignoring config except
  `eslint.config.js` (found repeatedly on the cli-resolution branch,
  unfixed).** It is excluded in `.gitignore`, `knip.json`, `tsconfig` and
  `.fallowrc.jsonc`, but not in `eslint.config.js`. Any mutation run therefore
  leaves a sandbox behind that makes the next `npm run lint` fail with
  roughly 3100 parse errors — hit repeatedly during this branch's work, each
  time diagnosed fresh as `rm -rf .stryker-tmp`. **Fix direction:** add the
  same exclusion to `eslint.config.js`'s ignores.

- **The pre-commit gate can be killed mid-hook while the commit still lands
  (found on the cli-resolution branch, unfixed).** A `git commit` was killed
  by a 2-minute tool timeout (exit 143) mid-hook; separately, two files
  (`guardrails-core/src/scaffold/merge.ts` and
  `guardrails-core/test/scaffold/merge.test.ts`) landed unformatted in a later
  commit on the same branch despite husky + lint-staged being correctly wired
  in the worktree — i.e. content can enter history without the gate having
  completed. **Fix direction:** needs its own investigation into why
  lint-staged's write can be skipped or interrupted without failing the
  commit; until then, `format:check` in CI is the backstop that catches what
  the local gate missed.

- **The hooks in this checkout run a stale `dist/`, so a `git pull` that brings
  a gate fix does not reach the gate (found 2026-10-17, fixed in #139).** Every hook
  in `.claude/settings.json` and `.husky/` runs `guardrails-core/dist`, which is
  gitignored and rebuilt only by `npm install` (`prepare`) or `npm run build`.
  The main checkout had last been built on 2026-10-10. Several pulls later,
  with the #118 EISDIR fix (#119) and #133 (the `complexity` analyzer) on `main`,
  the Stop gate failed with `EISDIR: illegal operation on a directory` — the
  pre-#119 bug — and the 0.10.0 release push was blocked by a pre-push gate
  that both crashed the same way and rejected `"complexity"` as an unknown
  analyzer. Each looked like a regression until a rebuild made it disappear.
  Consumers are not affected: they install the built release tarball. Only a
  self-hosting checkout runs its own build. **This is a recurrence**, not a first
  discovery: the Phase-C-era entry "The gate had never actually run" (below)
  records the same root cause — `dist/` is gitignored and nothing detects the
  staleness. Two incidents now; the fix below is what that entry lacked.
  **Fix (#139):** husky `post-merge`, `post-checkout` and `post-rewrite` hooks
  call `scripts/rebuild-if-changed.sh <old> <new>`, which runs `npm run build`
  only when `git diff` shows a build input changed between the two (src, the
  tsup/tsconfig/package files, the lockfile, `sync-agents.mjs`, and the plugin
  agents/skills it syncs into gitignored `.claude/`). Probed on git 2.50.1
  rather than assumed: a `pull --rebase` with nothing local fast-forwards and
  fires post-merge; with local commits it fires post-checkout _mid-rebase_ and
  then post-rewrite, so post-checkout stands down while `rebase-merge/` or
  `rebase-apply/` exists and the rebase builds once, from `ORIG_HEAD`.
  `git worktree add` passes a null old sha and is skipped (its `npm install`
  builds). Measured: build 3.0–4.9 s when it fires; the no-change diff ~70 ms;
  a no-change switch round trip adds ~50 ms. Tested through real git
  operations in `guardrails-core/test/rebuild-hooks.test.ts`. **Still open:**
  uncommitted `src/` edits are invisible to git hooks, so the `session-start`
  "src newer than `dist/cli.mjs`" warning remains the backstop for that case —
  product code, not done here.

- **The fixer ignored path-scoped project rules as untrusted tool output
  (dialed.run, 2026-10-24, fixed).** dialed.run moved most of its CLAUDE.md
  into `.claude/rules/*.md` with `paths:` frontmatter, which Claude Code
  attaches to a Read/Edit result on a matching file. Headless haiku runs
  showed the main session and a general-purpose subagent following an
  attached rule, while `guardrail-fixer` saw the same text, called it
  something that "came in the tool output, not from my instructions", and
  did not act on it. So every convention the repo moved out of the root file
  stopped reaching the agent that edits under the gate. **Fix:** both fixer
  prompts now say that host-attached rule files (`.claude/rules/`,
  subdirectory `CLAUDE.md`/`AGENTS.md`, Copilot's `.github/instructions/`)
  carry the root file's standing, that the code being fixed stays data, and
  that rules never widen scope or lift a hard constraint. Pinned in
  `plugin-agents.test.ts`. **Open:** the same consumer asked for a config
  map from `ruleId` to a rules doc, so gate and manifest messages can point
  at it (their L4). Not built.

- **`init` treats a consumer's formatter as a hand edit, so owned files stop
  upgrading (dialed.run, 2026-10-24, fixed).** Bumping dialed.run to 0.11.1,
  `init --apply` skipped `guardrail-fixer.md` as drifted. The only difference
  was Prettier's quote style, which their lint-staged applies at commit:
  Prettier formats the prompt's fenced `ts` block as code. Drift is an exact
  checksum compare (`decideOwned`, `staleArtifacts`), so from a consumer's
  first commit on, any owned file their formatter touches never upgrades
  again. #141 reached dialed.run only because the fix was copied over by hand.
  **Fix direction:** a formatter-agnostic fingerprint (letters and digits
  only), recorded in the manifest. Existing installs get a bundled
  checksum→fingerprint table built from the release tags. Plan:
  `docs/superpowers/plans/2026-10-24-formatter-agnostic-drift.md`. **Fixed:**
  as planned. The table ships in `guardrails-core/scaffold-data/`, because the
  build regenerates `guidance/`. A live check took the 0.11.0 fixer, ran it
  through default Prettier with a 0.11.0 manifest, and got `update` from a
  packed build where the old code gave `drift`.

- **Upgrades didn't tell adopters which of their own instructions went stale
  (dialed.run, 0.11 → 0.12.0, #151, fixed).** dialed.run kept "lanes stop at
  ready to ship; only the coordinator pushes" after its reason was gone, and
  a coordinator hand-ran every lane's push for most of a day. The rule was
  ours: README and `docs/adoption.md` recommended it until #151. Each release
  now ships `guardrails-core/upgrades/<version>.md` (agent-facing; frontmatter
  `supersedes` phrases + `wire` entries, parsed by `src/upgrade-notes.ts`), a
  test fails the build when the package version has none, and the
  tarball-only `upgrading-guardrails` skill applies them. Spec
  `docs/superpowers/specs/2026-11-06-upgrade-guide-design.md`. Follow-up
  **#152**: `init --plan` warns on its own when a `supersedes` phrase is still
  in the adopter's files.
- **Open (2026-11-07, found on #155): a renamed file escapes every
  diff-scoped analyzer.** The changed-file list is
  `git diff --name-only --diff-filter=ACM <base>`, and git detects renames by
  default (`diff.renames`), so a file that was moved and edited has status `R`
  and is filtered out. Reproduced in a scratch repo: `git mv a.ts b.ts` plus
  one appended line gives `R097 a.ts b.ts` under `--name-status` and nothing
  at all under the gate's filter. eslint, tsc's diff filter and stryker never
  see `b.ts`; CI's whole-scope runs are the only check. Line-range mutation
  (#155) uses the same filter on purpose, so the run and the probe agree, and
  inherits the gap. Possible fix: add `R` to the filter (or pass
  `--no-renames`), with the rename's new path as the changed file. It
  changes what every analyzer sees, so it wants its own issue and tests.
- **Open (2026-11-18, found on #177): the Stop gate spends fix attempts
  while a fixer is still running.** The main session spawned
  `guardrail-fixer` (it runs in the background) and ended its turn to wait.
  Each turn end re-ran the gate, which found the manifest unchanged, said
  "a fixer is most likely still running", and still counted the block as an
  attempt: the second block named `guardrail-fixer-thorough`, the third
  declared the loop spent ("survived the fix loop") and told the main agent
  to read the manifest itself, all before the one fixer had reported. By
  then its edits had landed and only one violation was left. An
  "unchanged, fixer running" block should not advance the attempt count, or
  the gate should wait for the fixer's report instead of re-verifying on
  every turn end.
- **Open (2026-11-23, found on #197's lane): five rough edges in one lane.**
  - **#215, autofix broke tsc.** The PostToolUse `eslint --fix` turned
    `iterator.flatMap((t) => t)` into `.flat()`, which iterators lack —
    most likely `unicorn/prefer-array-flat`'s type-unaware fixer. Autofix is
    meant to apply only safe mechanical fixes; this one is not.
  - **#216, a stale manifest read as a fixer in progress.** After husky's
    pre-commit blocked, the PreToolUse commit gate refused the next commit
    saying a fixer was already working the manifest, though none had been
    spawned. Fixed 2026-11-27 (hardening lane entry below).
  - **#217, fixers can't run the check they fix.** No shell, so every fix
    is blind; two fixes would have failed unchecked, each costing a gate
    round.
  - **#218, the commit gate verified an untracked file** that was not part
    of the commit.
  - Not ours: Claude Code's worktree Bash guard refused plain heredoc and
    python edits with no git command ("too complex to verify").
- **Open (2026-11-24, found on #202's lane): three more.**
  - **A fixer's report contradicted its edit.** Resolving a fallow
    duplication in `gate.ts`, it deleted `resolveBin` from
    `StopGateOptions` while reporting it had kept it on both interfaces,
    which broke tsc. It also exported a new interface that knip then flagged
    as unused. Blind fixing is #217. The report being wrong is new: nothing
    checks a fixer's claims against its diff.
  - **A blind fixer wrote a test fixture the parser rejects.** It added a
    mutant that `parseIncrementalCache` refuses outright, which is #217 again.
    Its equivalent-mutant arguments were sound and were resolved by
    refactoring, not by a grant.
  - **A busy lock let survivors past the commit rung.** The commit gate's
    mutation run was deferred (`guardrails/mutation-deferred`), so 46
    survivors went unseen until the lane ran the push rung by hand. That is
    by design, but a lane that commits and stops hands those survivors to
    its pre-push. A lane would need to be told to run the push rung itself
    when its commit rung deferred.
  - The feature ran on its own development: one push gate re-tested 2
    timed-out mutants under load (load1 15–21), and both were re-scored, not
    confirmed as hangs.
- **Hardening lane (2026-11-27): small findings from two days of building a
  Swift pack here with the loop switched on.** One sub-entry per fix, each
  landed with a test that failed first.
  - **A blocked commit counted advisory deferrals as violations (fixed
    2026-11-27; #229's wording with it).** With the mutation lock busy, a
    commit with two real errors and seven `guardrails/mutation-deferred`
    warnings was denied as "9 violation(s) … spawn the fixer", and all nine
    went into the manifest, seven of them saying "Nothing to do". The commit
    rung now counts, routes on, leases and writes only what blocks
    (`blockingViolations`); the hook surface still prints the warnings for
    whoever is reading the terminal. When a commit rung deferred its mutation
    run, the deny and the hook output now say so in a sentence an agent acts
    on: run `guardrails gate --mode=push` in the background before reporting
    done (#229). The Stop rung had the same shape and got the same filter
    the same day, by the owner's ruling on the lane's question: its pointer,
    its manifest, its lease, its fixer tier and its recurrence tallies now
    read only what blocks. The tallies are the part worth knowing about: a
    warning present on three blocked turns used to be reported as a rule
    that "has failed verification in 3 separate turns".
  - **A fresh install had no `node_modules/.bin/guardrails-core` (fixed
    2026-11-27).** The workspace's `bin` points at `dist/cli.mjs`, which only
    `prepare` builds, after npm has linked bins; npm skips a bin whose target
    is missing. In a new worktree `npx guardrails-core …` then walked up to an
    enclosing checkout's build and was refused as "resolved from … which is
    outside". `prepare` now ends with npm's own bin-linking pass, a
    `rebuild` of the one workspace with scripts ignored (0.7s, and the right
    shims on every platform), so one `npm ci` is enough;
    `fresh-install-bin.test.ts` drives it through real npm in a throwaway
    workspace, with a control that reproduces the missing link. The refusal
    now says what to do: `npm ci` where the checkout has no copy, and
    `npm rebuild guardrails-core` (or `node <path>`) where it has one that the
    command did not reach.
  - **The PreToolUse commit gate ran on a `git commit` that was only text
    in a quoted string (fixed 2026-11-27).** A process listing piped into
    `grep -E "eslint|tsc|…|git commit"` ran the whole commit gate, stryker
    included, and was denied with 32 violations for a commit nobody asked
    for: the alternation puts `git commit` right after a `|`, which the
    command-position test reads as the start of a pipeline stage.
    `withoutInertStrings` (`shell-command.ts`) now empties quoted strings before
    the git-write patterns are matched. It is not a parser, and it is wrong in
    one direction only: whatever it does not model leaves the command
    untouched (an unterminated string, `$'…'`, a command substitution inside
    double quotes, any heredoc), a string handed to a shell to run is kept
    (`-c`, `eval`, `--exec`), a comment opens no string, and a command naming
    a hook bypass anywhere is read exactly as before. Known and accepted, in
    the direction the matcher already accepts for `xargs git commit`: a commit
    typed into another program as a plain string (through `tmux send-keys`,
    say) used to match by accident and no longer does; the git-native hook
    still runs for it. The foreground-wait matcher already had a quote
    stripper of its own (`withoutQuotedText`), wrong in the opposite direction
    on purpose: it may only miss a denial, so it drops what follows an
    unterminated quote. The two stay separate for that reason. The same day,
    by the owner's ruling on the lane's question, the bypass check learned
    `git commit -n`, the short form of `--no-verify`, alone or in a cluster
    (`-nm`, `-an`), and only on a commit: `git push -n` is a dry run and
    `git commit -mn` is a message. Checked against git itself, which also
    showed that an abbreviated `--no-veri` skips the hook and is not
    recognised; that one is entry 8, built the same day with the rest of the
    bypass spellings (next sub-entry).
  - **The quoted-string fix above was wrong seven ways, and was rebuilt to
    fail closed (2026-11-27, found by review).** It emptied every string it
    could not show to be a script, so each shape it had not thought of lost
    the PreToolUse rung for a plain commit: a script piped or here-stringed to
    a shell; `-c` in the middle of a flag group; a script in two adjacent
    quoted pieces; a script assigned to a variable; a program other than a
    shell that runs its argument (`git rebase -x`, `node -e`, `awk`); a shell
    with other quoting rules; a heredoc whose delimiter is not a word. All
    seven are one mistake, listing what is dangerous. `withoutInertStrings`
    now lists what is safe: a string is emptied only when every simple
    command on the line is one of twenty programs that can only read their
    strings, named plainly, and the line holds no heredoc, no expansion
    outside single quotes, no comment and no open string. Everything else is
    read as it was before the fix existed, so the original finding (a
    `grep -E` pattern) stays fixed and nothing else moved. Two things the
    first version bought are given back: a push named in a commit message is
    a push again, and a string beside a `git push` counts.
    The seventh shape has its own commit: only a tool named `bash` is read
    with bash quoting. PowerShell escapes with a backtick and reads a
    backslash as a character, and there is no pwsh here to test against, so
    it and a bare `shell` keep their strings.
  - **Four hook-bypass holes in the PreToolUse gate, on `main` until now
    (closed 2026-11-27, owner-approved, one commit each).** Each let a commit
    or push land with no check at either rung: the git hook was skipped, and
    the gate either did not fire or left the write to that hook.
    - **Spellings.** The bypass check knew `--no-verify` and `hooksPath`,
      exactly so. git takes any unambiguous prefix of a long option
      (`--no-veri`, `--no-verif`) and a config key in any letter case, through
      `-c`, `--config-env` and the `GIT_CONFIG_*` variables. A push spelled
      that way was classed as a plain push and left to the hook it skipped.
      The check now reads all of them, each confirmed against git 2.43 in a
      repository whose hooks always fail.
    - **A script piped or here-stringed to a shell.** A string that reaches a
      shell on its stdin (`echo '…' | sh`, `bash <<< '…'`) has no `-c` before
      it, so the reader of quotes empties it unless the command names a
      bypass. Written with a spelling the check did not know, it was emptied,
      and ran. Closed by the spellings above; a test holds the two inputs,
      and fails when that pattern is put back.
    - **A quoted heredoc fed to a shell.** `bash <<'EOF'` with a bypassing
      commit in its body: a quoted heredoc is a note when it is written to a
      file and a script when it is fed to a shell, and its body was dropped
      before the bypass check ran. The bypass is now looked for in the raw
      command, before anything is dropped, and a command that names one is
      read whole. The price, pinned by a test: a note that quotes a
      bypassing commit on a line of its own, or in backticks, is gated too.
    - **A bypass where git is not in command position.** After a reserved
      word, a wrapper, a path or a backslash, across a line continuation, or
      in a string handed to another program, a git write was an accepted
      miss, "because the git hooks still run". With a bypass on it they do
      not. A command that names a bypass and has the word `git` in it is now
      gated whatever its shape, with a push among them judged over the
      branch. It models no shell and over-matches on purpose: a search for
      `hooksPath` with `git grep` is gated, and so is a note that names both.
      Where such a
      command also moves (`cd`, `-C`, `GIT_DIR` and the like) and holds a git
      the directory reader could not place, it is refused, because gating
      this repository would be a pass for a push into another.
    - **The rule caught its own author within the hour.** The Bash command
      that wrote these tests, a heredoc holding the test text, was denied by
      this session's PreToolUse gate: it named a bypass and git. Nothing was
      staged; the gate ran over the branch because the text also said push,
      and found one violation in the hook's own environment. The tests were
      written through a file instead. That is the cost in the upgrade notes,
      met in the first place it could be.
  - **A second round of bypass shapes, also on `main` (closed 2026-11-27,
    owner-approved).** The detection moved to `hook-bypass.ts`, where it is
    tested directly. Now read as a bypass: `-n` on a commit reached through
    an alias, or on any subcommand it is not known to mean something else
    for; `-n` written after a separator inside a quoted message; an alias
    defined in the command; a config file the command points git at
    (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `HOME`, `XDG_CONFIG_HOME`,
    `include.path`, `includeIf`). Now seen in command position: a write
    behind a global option with a separate value, a script assembled from
    adjacent quoted pieces, a quoted heredoc fed to a shell. `chdir` in any
    form and `sudo -D` count as a move. A bypass that only reads as one with
    its quotes and backslashes removed is refused outright. Every shape was
    confirmed against git 2.43 first. What a text gate cannot stop (a word
    built by shell expansion, hook-less plumbing, a script in a file, what
    an earlier command stored) is stated as a limit in the upgrade notes, by
    class. A last pass the same day added `--attr-source` and
    `--super-prefix` to the options read with a separate value, took escaped
    separators out of the scan for `-n`, and taught the list of moves a
    `cwd` option, `find -execdir`, `--directory` and tmux's start directory.
  - **Autofix traded one lint error for another (fixed 2026-11-27, in this
    repo's own config).** PostToolUse `eslint --fix` rewrote
    `readSource: () => undefined` to `readSource: () => {}`:
    `unicorn/no-useless-undefined` is fixable and checks arrow bodies by
    default, and the result is a `@typescript-eslint/no-empty-function` error
    with no fix. Reconciled the pair with `checkArrowFunctionBody: false`
    rather than dropping the rule's fix: ESLint has no per-rule switch for
    fixes, an arrow whose body is `undefined` is the explicit spelling of
    "returns nothing on purpose", and the rule's other checks keep their fix.
    `drift/autofix-trade.test.ts` holds it against the real plugins, with a
    control that reproduces the trade. `main` has no SEEDED ESLint config to
    fix this in (`init` never writes one), so consumers still meet it in a
    config they wrote; the general cure is #215's, a fix that leaves a new
    error is reverted. Filed by the owner the same day as
    #253, to schedule after the release.
  - **A session that started before the first build could not spawn the
    fixer the gate named (partly fixed 2026-11-27).** `.claude/agents/` is
    generated by `npm run build` and gitignored, and Claude Code loads agents
    when a session starts, so a fresh clone's first session met "spawn the
    guardrail-fixer" with no such agent type. `session-start` now says so when
    a configured fixer's generated copy is missing or differs from
    `guardrails-plugin/agents/` (build, then start a new session), and the
    Stop, PreToolUse and git-hook pointers name the fallback when the fixer
    they name has no definition on disk. Both read the disk, and only in a
    checkout that has the source directory, so consumers see nothing new.
    What that leaves, and why it is "partly": before the first build there is
    no CLI for the SessionStart hook to run, and once the session has built,
    the files exist, so the gate cannot tell that this session never loaded
    them. The owner's ruling on it, the same day, was
    message only: the "not installed in this checkout … run `npm ci`"
    refusal, which is shown to exactly the session that predates its
    install, now adds "afterwards, start a new session" where that install
    also builds the fixer agents. No marker is written, because that refusal
    runs in a copy of the CLI the code does not trust; so a later gate in
    that session still names the fixer plainly.
  - **Three message findings from review of the two entries above (fixed
    2026-11-27).** A pointer that said to WAIT for another rung's fixer also
    got the missing-fixer note's "resolve the violations yourself", which is
    an instruction to edit under a fixer that holds the files (#76); the
    note is now withheld from a wait, and names its manifest by path instead
    of "that manifest". Warnings set aside from the manifest were also set
    aside from view on a blocked PreToolUse or Stop, which prints only its
    pointer; the pointer now counts them by rule. And `session-start` asked
    about unbuilt fixers from the directory the session started in, so one
    opened below the repository's root was told nothing; it asks from the
    root.
  - **A duplication fix needed a new file, and the fixer may not create one
    (pointer fixed 2026-11-27; the scope-lock is unchanged).** Four
    `fallow/code-duplication` findings between two new adapters wanted a
    third file both import. The fixer, scope-locked to the files the manifest
    names, put the shared helper inside one adapter: green, and a dependency
    pointing the wrong way. The smaller of the two candidates is done: a
    pointer that orders a spawn (Stop and commit rungs) now says, when the
    manifest holds duplication findings, that extraction into a new module is
    the main agent's to do. Left as it was: the lock itself, and the fixer
    prompt, which still does not tell a fixer to report such a finding back
    instead of forcing it into a named file. #108 is the neighbouring case (a
    finding on a file no fixer may edit) and is not touched.
  - **#216: a manifest left by a blocked hook run was read as a fixer
    already in progress (fixed 2026-11-27).** `.husky/pre-commit` runs the
    commit gate with no session, and its block claimed the files it named
    (a lease owned by `commit:nosession-commit`) although nobody is known to
    have spawned the fixer it suggests. The session's next commit through the
    PreToolUse gate read that claim as a fixer at work and said to wait for
    it; after an inline fix the only way through was deleting the manifest.
    Done as the issue's second proposal, in one change: a commit-gate run
    with no session settles its lease cycle as a rung that named nobody, so
    it takes no claim and releases any an earlier version left. It still
    reports an overlap it OBSERVES. The cost, accepted: when an agent does
    spawn a fixer against the hook's manifest, the Stop rung no longer knows
    those files are held, so the two-fixers-in-one-file guard (#76) does not
    cover that fixer. Recording a spawn when it happens (the issue's first
    proposal) is what would close that, and nothing here records one.
  - **#55: the dependency-cruiser seed did not exclude `.stryker-tmp/`
    (fixed 2026-11-27).** `init` seeds both that config and
    `stryker.conf.json`, so it knows a mutation run leaves a sandbox, and an
    interrupted one leaves it behind; `.gitignore` hides it from git only. An
    adopter's commit gate then failed on its own architecture rule, reported
    against a copied file. The seeded `exclude` now names the sandbox at any
    depth. SEED-ONCE, so a config already seeded is not rewritten: the
    unreleased upgrade notes tell an adopter to add it. This repo's own
    `.dependency-cruiser.cjs` is not the seed and was left alone: its two
    path rules are anchored at `^guardrails-core/src`, which a sandbox path
    does not match, and a copy has no cycle its source lacks.
  - **Seen while running this lane, and not fixed (2026-11-27, open).**
    - **A duplicate export name passed every commit-rung check and failed
      only `check:graph`, at the end of the pre-push script.** Item 3 first
      named its function `withoutQuotedText`, which `foreground-wait.ts`
      already exports. tsc, eslint and knip were content at the commit
      rung; fallow's duplicate-exports check runs after the push gate's
      mutation run and the coverage run, so one name cost a 17-minute push.
      Candidate: fallow's dead-code pass at the commit rung, where it takes
      a fraction of a second.
    - **The hook surface named a fixer the session could not spawn, twice.**
      A cloud session has the agent types its harness defines and no
      `guardrail-fixer-thorough`; both blocks (surviving mutants) were worked
      from the printed lines. Item 5 covers a checkout that has not built
      its agents, not a host that never loads them.
    - **The suite assumes it is not root and that `NODE_PATH` is unset.**
      Eleven tests fail on untouched `main` in a container that is both:
      the fix is to run as a non-root user with Node 24 and `NODE_PATH`
      unset, or for those tests to skip when `process.getuid() === 0`.
    - **A cost test found a real quadratic.** Item 3's scanner sliced the
      string it was still building, which costs that string's whole length
      each time; the timing test written to pin "linear" failed on the
      first honest input, at 1.9s for 360KB. It reads the command instead
      and takes 12ms.
- **Open (2026-11-29, found on the Swift pack's push rung): #254, a timeout
  past `retestLimit` is a kill nobody checked.** The rung at `5b999c0` had 46
  in-scope timeouts and re-tested 10 alone, and 4 of those 10 survived. The
  other 36 were scored killed unexamined, and the only sign of it is one
  line, `36 stay counted as killed`. A green rung over many timeouts is
  partial. `retestLimit` is config-only, so a release run cannot ask for a
  full re-test without editing the config. It is the TypeScript side of the
  Swift pack's entry 23 (its design doc, Owner decisions 23).
  - **The hand re-test, at the green head `8d72068`.** The rung had 62
    timeouts and re-tested 10, all killed, so 52 were counted killed
    unexamined. Every in-scope mutant still `Timeout` in the gate's report
    (81: the 52, plus timeouts in files the branch changed outside the
    rung's line ranges) was re-run alone, with incremental off,
    concurrency 1 and a 60 s timeout. Matched one to one, by location,
    mutator and replacement, the 81 came back as **45 killed, 36 timed out
    again, 0 survived and 0 unmatched**. The 36 hang even alone, so they
    count as kills: 29 in `swift-lexer/line.ts`, 6 in `atoms.ts` and 1 in
    `manifest-analyzers.ts`, all mutants that stop a loop advancing.
  - **The hand re-test miscounted at first.** Keyed on location and mutator
    only, it counted every re-run mutant that shared a key with a picked
    one. A line-range `--mutate` re-runs every mutant on those lines, so it
    reported 70 killed out of 81. Adding the replacement to the key made
    the match one to one. The earlier re-run's split (at `f5f8732`) had the
    same fault. Its three survivors were fixed in `8d72068` all the same,
    and `8d72068`'s own re-test is the one that counts. Whatever #254
    builds should match mutants by their full identity, as
    `verify/timeout-retest.ts`'s `mutantKey` already does.
- **Open (2026-11-29, same lane): fixers in parallel, one equivalence each
  time.** Three thorough fixers took the 49 survivors in disjoint file groups,
  and the scope-lock stood aside because no `.pre-fix.json` marker was open.
  They killed 41. Each of the other 8 came back as an equivalence argument
  with a restructure the fixer may not make, and all 8 held up and were
  restructured by the main agent. Every report also named a restructure that
  was smaller than writing a test would have been.
- **Open (2026-12-07, found by live-loop step 10): #312, tsc checks only the
  root tsconfig.** verify runs `tsc -p tsconfig.json` at the root, and this
  repo's root config covers only `*.config.ts` and `scripts/**` with no
  `references`. So Stop, commit and `fixer-check` never type-check
  `guardrails-core/src`; a TS2322 passed the Stop clean. Pre-push and CI
  still catch it. Consumers with nested source configs get the same silent
  clean.
- **Open (2026-12-07, same run): #313, plugin-installed fixers escape the
  lock. Release-blocking.** A `--plugin-dir` install names the fixer
  `guardrails-plugin:guardrail-fixer`; the raw-string `FIXER_AGENT_TYPES`
  check misses it, and an unrecognised type with an `agentId` is not confined
  at all, so its `ls` ran. 2a's decision 9 normaliser has to land before the
  fixer-check release and before PR 3 adds the refactorer to the set.
- **Open (2026-12-13, the unicorn 74→80 bump, #279): autofix moves code
  under a `next-line` Stryker directive.** unicorn 80's `prefer-ternary` now
  rewrites `if (c) { return a; } return b;`. In `audit.ts` it folded a guard
  that sat under `// Stryker disable next-line BlockStatement,ConditionalExpression`
  into one `return` line, so the directive suddenly covered the whole
  expression, killable mutants included. The directive's text did not change,
  so the diff-auditor and `sanctions-check` saw nothing. PostToolUse autofix
  would do the same to a fixer's or main agent's edit silently. The
  `prefer-combined-guards` fix has the same reach. Reverted by hand here (a
  named intermediate keeps the guard on its own line). A guard would compare,
  per directive, the line it covered before and after the change.
- **Open (same bump): two rule fights.** `unicorn/no-unnecessary-array-flat-map`
  wants `flatMap` callbacks to return `x`, not `[x]`; with an early
  `return []` that trips `sonarjs/function-return-type`, and the fix for that
  puts the brackets back. And `unicorn/prefer-continue`'s autofix writes
  `!(a > b)` to keep NaN semantics, which `sonarjs/no-inverted-boolean-check`
  flags with `a <= b` as its fix, a NaN-semantics change. Fixers handed
  either rule can oscillate; this bump resolved both by restructuring.
- **Open (same bump): an autofix trade and a false positive in tests.** `prefer-ternary`
  folded 8 redundant `if (x) return ok(''); return ok('');` stubs in
  `gate.test.ts` into `x ? ok('') : ok('')`, which
  `sonarjs/no-all-duplicated-branches` then flags: one finding traded for
  another, the `autofix-trade` class. And `unicorn/consistent-boolean-name`
  false-positives on vitest spies: `const kill = vi.spyOn(process, 'kill')`
  reads as a boolean to the rule, though it is a spy on a function. An explicit
  `MockInstance<typeof process.kill>` annotation resolved it; a fixer told to
  rename it to `shouldKill` would have made the name wrong.
- **Open (same bump): the clone sanction route has two gaps.** My own
  `prefer-logical-operator-over-ternary` rewrite of `isDecisionRecord`
  (ternary to `&&` chain) made it a fallow clone of `isFixerLease` in
  `state.ts`, which is a lint fix trading for a duplication finding in an
  unrelated file. Taking the sanction route then showed two problems.
  `guardrails sanction --from=<manifest>` printed "no suppression in scope
  needs a grant. Nothing to derive." for the clone manifest, though the
  removing-duplication skill says it prints the entry. And the
  `guardrail-refactorer` reported that the capability lock denied the exact
  `fixer-check` line the gate's pointer told it to run.
- **Fixed (2026-12-14): #364, a lane's fixer line was denied from the session
  checkout.** A lane is a subagent, so its fixer runs from the session's
  checkout while the lane commits into a sibling worktree. The lock's
  widening admitted only nested worktrees and the main thread's #334
  record, so the absolute `fixer-check` line was denied, the lease was never
  marked reported, and the lane's next commit got "still working" for 5
  minutes. Five lanes hit it. The test that pinned the denial was itself the
  reproduction. The line now nominates its own checkout when that is a
  linked worktree of the same repository. Plan:
  `docs/superpowers/plans/2026-12-14-364-fixer-check-capability-lock.md`.

## Roadmap: analyzer opt-in (pack composition, not all-or-nothing) — shipped

Phase E piece 1 shipped the hybrid this section used to guess at:
installed-means-enabled by default, with an explicit `guardrails.config.json`
`analyzers` block (keyed by tool name, values `off` / `auto` / `required`, with
`true`/`false` accepted as shorthand for `required`/`off`) that promotes a tool
to `required` and so restores a hard `guardrails/analyzer-missing` error for
anyone who wants it. The full truth table — off if the config says off,
otherwise it runs if it is there, and a missing binary is an error only if it
was asked for, in `analyzers` **or** in the repo's own `package.json` — is
`decideAnalyzer` in `guardrails-core/src/verify/analyzer-policy.ts`; the design
is `docs/superpowers/specs/2026-08-30-phase-e-adoption-design.md` §3. That
declared-in-`package.json` clause is specifically what closes the
silent-degradation hole this section worried about: a provider the repo names in
its own manifest but whose binary will not start is a broken install and still
errors, not a quiet opt-out.

- **Known limit — root-manifest-only declared providers.** `declaredProviders`
  reads `<repoRoot>/package.json` and nothing else. A monorepo that declares its
  analyzer dependencies in member packages rather than at the root therefore has
  an empty declared set: every analyzer is `auto`+undeclared, and a broken
  install degrades silently instead of erroring — the exact failure the
  declared-provider clause above exists to prevent, in a layout this project
  otherwise supports. The workaround is to mark those analyzers `"required"` in
  `guardrails.config.json`, which states the dependency explicitly and restores
  the hard `guardrails/analyzer-missing` error. Fixing it properly means
  deciding _which_ member manifests count (all workspaces? only those matching
  the changed files?), which is a design question, not a cleanup — hence
  recorded here rather than patched. See the comment at the `declaredProviders`
  call site in `guardrails-core/src/verify/index.ts`.

Related: the mutation **survivor baseline** (Phase C piece 4 findings) is the same
shape of problem — a pack member that is unusable on day one of adoption unless
there is a ramp. That baseline remains out of scope for this phase.

## Phase A status

Built and tested (Vitest, strict TS → ESM): the `Violation` contract, session
plus cross-session recurrence memory with persistence, the diff-auditor, the
verify orchestrator with eslint/tsc adapters and diff-scoping, the gate decision
engine with snapshot-based composition, the full CLI, and the thin Claude Code
plugin with two scope-locked fixer agents. See `README.md` and
`docs/live-loop-verification.md`.

## Phase B status

Headless machinery shipped and tested; the VS Code/CLI live-loop is documented
but not yet run (see carry-in #2 above). What shipped:

- **Dual-dialect hook I/O** — `parseHookInput` accepts both Claude-format
  (snake_case) and Copilot-native (camelCase) payloads and normalizes to one
  internal shape; `formatStopHookOutput` emits both Claude `Stop` and Copilot
  `agentStop` decision shapes.
- **`gate --mode=pretooluse`** — the self-filtering Copilot commit/push gate
  (fires only on `git commit`/`git push` shell calls; denies on a dirty tree,
  allows otherwise), the universal deny and the only reliable gate on cloud.
- **Merge-base commit baseline** — `gate --mode=commit` (and `--mode=pretooluse`)
  now diff-audits against the branch's merge-base with `main` instead of no
  baseline, so only newly-introduced suppressions/casts flag, not everything
  already on the branch.
- **Mention-aware diff-auditor** — see the "Roadmap: fixer-loop hardening"
  finding above.
- **`.github/hooks/guardrails.json`** (native camelCase config for CLI + cloud:
  `postToolUse` autofix, `agentStop` block-to-force, `preToolUse` commit/push
  gate, `preToolUse` repo-level fixer scope-lock) and generated, **committed**
  `.github/agents/guardrail-fixer.agent.md` / `guardrail-fixer-thorough.agent.md`
  (single source of truth remains `guardrails-plugin/agents/`, emitted by
  `scripts/sync-agents.mjs`; CI drift-guards the committed output).
- **git pre-commit + CI `verify` floors** beneath every surface — this repo's
  Husky `pre-commit` now runs `guardrails gate --mode=commit`, and CI runs the
  same `verify` gate on the PR diff, both authoritative regardless of which
  agent surface produced the change.
- **`.guardrails/state/`** — state converged onto this runtime-neutral
  directory for both Claude Code and Copilot (see the "State location"
  resolution above).

## Phase C status (in progress)

- **Piece 1 — knip + drift-guard (shipped).** knip runs at the commit/ci rungs
  via a new `VerifyOptions.profile` seam; a `parseKnipJson` adapter maps its
  output to `Violation[]` (`fixable: false` — knip `--fix` deletes code). The
  drift-guard (`src/drift-guard.ts` + `test/drift/`) asserts the knip issue
  types and the resolvable eslint-family loose ids still exist upstream.
  Design: `docs/superpowers/specs/2026-07-18-phase-c-knip-drift-guard-design.md`.
  - **Dormant loose-class (by design):** knip is loose-classed but runs only on
    the block-only commit rung, so that thorough-tier routing is inert until the
    throttled Stop tier (option B) lands. Do NOT read the `knip/` loose entry as
    live behavior yet.

### Phase C piece 1 — execution findings

- **Drift-guard finding: `no-assertionless-test` resolves to no installed
  plugin.** `loose-rules.ts` `LOOSE_RULE_NAMES` lists `no-assertionless-test`,
  but no installed ESLint plugin provides it (checked while building the
  drift-guard). Likewise `boundaries/` has no installed plugin. Both are
  excluded from the drift-guard's asserted set and documented as
  forward-declared in `test/drift/registry.test.ts`; move them into `knownIds`
  when their plugins land. Harmless today (a loose name matching nothing never
  classifies anything), but recorded so the entries aren't mistaken for live.
  (Also recorded under "Roadmap: fixer-loop hardening" above.)
- **Plan code must be validated against the target repo's own linter.** The
  plan's `parseKnipJson` tripped `sonarjs/cognitive-complexity` (23 > 15) and
  `unicorn/prevent-abbreviations` when written as drafted; fixed by decomposing
  into helpers and renaming (fix the code, not the rule). Separately,
  `@typescript-eslint/no-unnecessary-boolean-literal-compare` autofixes
  `x === false` → `!x` for a boolean field, so exact-literal assertions like
  `fixable === false` aren't achievable in-repo (use `!x`; pin the exact
  literal via object-equality assertions instead).
- **A knip fixture under a workspace's test glob pollutes the main analysis.**
  The drift-probe fixture at `guardrails-core/test/drift/knip-fixture/` (which
  needs a deliberately-unused export) was swept into guardrails-core's
  `test/**/*.ts` scope and had to be excluded from FOUR configs —
  `knip.json` (`ignore`), `guardrails-core/tsconfig.json` (`exclude`), root
  `eslint.config.js` (`ignores`), and (found only when Task 5 ran the pre-push
  gate for the first time since Task 4 — the gate runs at push, not per-commit,
  so this slipped Tasks 1–4 unnoticed) root `.fallowrc.jsonc`
  (`ignorePatterns`) — all scoped to `test/drift/knip-fixture/**`.
- **knip's bin isn't on PATH under vitest.** The drift probe had to spawn the
  absolute `node_modules/.bin/knip` path (computed from the test's location),
  not a bare `knip`.
- **A workspace-scoped test importing a root-hoisted devDependency reads as
  "unlisted" to fallow.** `guardrails-core/test/drift/registry.test.ts` imports
  `@eslint/js` directly (to introspect real rule ids for the eslint-family
  probe) but only the root `package.json` declared it; npm workspace hoisting
  made it resolve fine at runtime, masking the gap until the whole-graph
  pre-push gate (which is workspace-aware) flagged it. Fixed by declaring
  `@eslint/js` in `guardrails-core/package.json` directly rather than relying
  on hoisting — same "declare in the workspace that actually uses it" lesson
  as the fixture-exclusion finding above.
- **Zero-`.ts` commits skipping knip was reclassified from "minor follow-up"
  to a real bug, and fixed.** `runVerify` originally early-returned when no
  changed `.ts` files were found, before the knip dispatch — so a
  `package.json`-only (e.g. Dependabot) change skipped knip at every rung,
  including the CI backstop, silently exempting knip's dependency-hygiene
  issue types (`dependencies`, `devDependencies`, `unlisted`, `unresolved`,
  `binaries`). A whole-branch review caught that knip is whole-graph and needs
  no changed-file list, so gating it on a diff-scoped precondition was wrong.
  Fixed by reordering `runVerify`: knip now runs whenever `profile !== 'stop'`,
  independent of `files.length`; only ESLint/tsc stay gated on changed `.ts`
  files.

- **Piece 2 — dependency-cruiser + analyzer registry (shipped).**
  dependency-cruiser runs at the commit/ci rungs via a new min-rung analyzer
  registry in `verify/index.ts` (the `if (profile !== 'stop')` knip branch is now
  a `const ANALYZERS` table; knip + dependency-cruiser are `minRung: 'commit'`
  entries, run serially; ESLint/tsc stay the diff-scoped special case outside the
  table). A `.dependency-cruiser.cjs` declares three teeth-having rules —
  `no-circular`, `not-to-test-from-src`, and `exec-seam` (only `src/exec.ts` may
  import `node:child_process`, enforcing the injected-Exec invariant). A
  `parseDepcruiseJson` adapter maps `--output-type json` to `Violation[]`
  (`fixable: false` — dependency-cruiser has no safe autofix). The drift-guard
  gained a third probe over dependency-cruiser's config-condition keywords +
  severity enum (its rule names are ours, so not a drift target). Orphan/unresolved
  rules were deliberately left off — fallow + knip own dead-code. Design:
  `docs/superpowers/specs/2026-07-19-phase-c-dependency-cruiser-design.md`.
  - **Dormant loose-class (by design):** dependency-cruiser is loose-classed but
    runs only on the block-only commit rung, so thorough-tier routing stays inert
    until the throttled Stop tier (option B) lands — identical to knip.
  - **Registry revisit deferred to semgrep:** the min-rung table models only
    `minRung`, not a diff-scope policy. semgrep (first diff-scopable / possibly
    stop-rung analyzer) and stryker (CI-only) are the trigger to re-evaluate
    whether it must graduate to a fuller per-analyzer abstraction, and to
    reconsider parallel execution under a measured commit-gate budget.

### Phase C piece 2 — execution findings

- **The drift probe went validator-based, not schema-import or fixture (the
  design's "resolved at implementation" open item).** dependency-cruiser 18 ships
  **no consumable JSON schema** (only a precompiled ajv validator with no attached
  `.schema`), and its `exports` map throws `ERR_PACKAGE_PATH_NOT_EXPORTED` on
  subpath `require`/`import` — so the design's preferred schema-introspection probe
  is impossible. But DC's config validator is **strict** (`additionalProperties:
false`, enforced severity enum), so the probe feeds a minimal config per keyword
  (`circular`, `path`, `pathNot`, `dependencyTypes`) + per severity to DC's own
  validator (imported by computed internal path, mirroring the eslint.config.js
  import) and asks which still validate. This is **fixture-free** — strictly better
  than the design's fixture fallback, which would have re-incurred piece 1's
  "fixture pollutes four configs" problem.
- **DC's tsConfig path must be absolute in `.dependency-cruiser.cjs`.** A relative
  `tsConfig.fileName` trips a dependency-cruiser + TypeScript `extends`-resolution
  path-doubling bug (the tsconfig path shares the `guardrails-core` segment with
  DC's computed basePath → TS5083/TS18003, depcruise exits 1 with 0 modules cruised
  before any rule runs). Fixed with `resolve(__dirname, 'guardrails-core/tsconfig.json')`.
  Verified against dependency-cruiser 18.1.0 + typescript 5.9.3.
- **The hand-authored `.dependency-cruiser.cjs` breaks typed ESLint.** It lives
  outside any tsconfig, so ESLint's project service can't parse it — added to the
  global `ignores` in `eslint.config.js` alongside the existing `*.config.js/ts`
  entries (a tool config, same class), required for the `npm run lint` clean
  baseline.
- **`noUncheckedIndexedAccess` bit the adapter's tests, and vitest hid it.**
  Plan-example test code used `const [v] = parseDepcruiseJson(...); v.prop`, which
  is `TS18048` under the repo's `noUncheckedIndexedAccess` — but vitest (esbuild, no
  typecheck) passed it green, so `npm test` alone missed it; only `npm run typecheck`
  / CI caught it. Reworked to whole-array matchers (`toContainEqual`) like the
  knip-adapter tests. Lesson: pre-validate plan code against `tsc`, not just eslint.
- **`.guardrails/state/` gitignore is root-anchored.** The nested
  `guardrails-core/.guardrails/state/` written by gate runs isn't matched, so it
  could be accidentally committed — a candidate follow-up (broaden the pattern).
- **Analyzer invocations must be consumer-generic, not repo-coupled (PR review
  finding).** The first cut of `runDepcruise` hardcoded `--config
.dependency-cruiser.cjs` and the target `guardrails-core/src` — this monorepo's
  own layout. But the machinery ships into consumer repos where `repoRoot =
deps.cwd` (the consumer's dir), so depcruise would `ERROR: Can't open
'guardrails-core/src'` and break the gate for every consumer — the analyzer's
  primary product use case, silently defeated in dogfooding-only testing. Fixed
  by mirroring `runKnip`: no `--config` (DC auto-detects the consumer's own
  config) and target `.` (the consumer's config matchers + excludes scope it),
  guarded by an orchestrator test asserting the argv carries no repo-specific
  path. **General lesson for the remaining analyzers (semgrep, stryker): the CLI
  invocation must be config-agnostic + layout-generic; dogfooding on this repo
  alone won't surface a this-repo-path assumption — add a "no repo-specific argv"
  test per analyzer.**

- **Piece 3 — the "semgrep slot" resolved to a recommendation, not an analyzer
  (no enforcement code shipped).** Investigation retired both candidate tools and
  concluded the boundary-cast concern is **not reliably lint-gateable**; the fix is
  by-construction (a runtime validator), deferred to Phase E. Design + full
  investigation:
  `docs/superpowers/specs/2026-07-21-phase-c-boundary-cast-rule-design.md`.
  - **semgrep is unusable as a pack analyzer:** not npm-installable (no first-party
    npm package, no standalone binaries — pip/Docker only, so no reproducible Node
    pin); its cross-file/interprocedural taint is **Pro-only** (free-tier taint is
    single-function); its registry rules are **non-redistributable** (Semgrep Rules
    License), so guardrails-core can't bundle packs; and it's ~1.3–1.7s/scan vs the
    ~1.0s serial commit budget. **ast-grep** (npm-native, ~0.01s, MIT) is
    structurally sound but **analytically shallow** (no types/dataflow/taint/registry)
    — no more than the type-aware ESLint we already run. All verified empirically
    (semgrep 1.170.0, `@ast-grep/cli` 0.44.1 installed and tested).
  - **The rule already exists upstream:** the concrete boundary-cast rule the slot
    was for (`plan.md` §"Boundary type-safety") ships as
    `@typescript-eslint/no-unsafe-type-assertion` (type-aware, off-by-default, ts-eslint
    v8.15.0+). So there was never a tool to add — only the question of enabling +
    loose-classifying it.
  - **Dogfood finding — the rule is not a reliable gate.** Enabling it (`npm run lint`)
    produced **23 errors, ~all on the sanctioned parse-don't-validate idiom**
    (`(x as KnipIssue).field` inside type guards; `value as Record<string, unknown>`
    preambles; generic `value as T`; test scaffolding). The rule **cannot distinguish
    "cast then validate" from "cast and trust"** — it flags every narrowing assertion,
    including the standard safe way to author a TS type guard — and this repo forbids
    `eslint-disable`, so a clean enable is unreachable. Three independent confirmations
    that no reliable **and complete** lint gate exists: the dogfood flood; the research
    (the ecosystem uses runtime validators, not linters, for exactly this reason); and
    the false-pos/false-neg trap (narrowing the rule to the syntactic `JSON.parse(x) as
T` form is clean here but misses the two-line `const p = JSON.parse(x); p as T`
    form — the property depends on dataflow the linter can't follow).
  - **Also surfaced: verify against the real gate, not a hand-scoped probe.** The
    design's initial "clean baseline" was a false negative from a probe config lacking
    the real gate's TypeScript program, so the type-aware rule silently under-reported.
    Same class as piece 2's "vitest hid the tsc error." The enable + loose-classify +
    drift changes were implemented TDD-first, then **reverted** once the real gate
    surfaced the flood — shipping half an unreliable gate's machinery (a
    classification that implies "enable this rule") is worse than shipping nothing.
  - **Redirect (Phase-E-owned):** the boundary-safety concern moves to a
    **runtime-validator recommendation** — the scaffolder's shipped template should
    adopt a validator (zod/valibot/typia) at trust boundaries so the safe pattern
    exists by construction (`schema.parse(JSON.parse(x))` produces no cast and needs no
    detection), and fixer/scaffold guidance should point boundary casts there rather
    than at deletion. See §"Boundary type-safety" (product track).
  - **Registry-graduation revisit re-deferred from semgrep to stryker** (the min-rung
    table is untouched; stryker is the remaining Phase-C analyzer and the real trigger).

- **Piece 4 — stryker (shipped).** A diff-scoped, incremental, **commit-rung,
  blocking** mutation gate: any surviving mutant in changed production code is a
  `stryker/survived` violation routed to the thorough fixer. `runStryker` shells
  out consumer-generically (no `--configFile`; `--mutate` is the consumer's own
  changed files) and reads stryker's default report path through a new
  `VerifyOptions.readFile` seam; `parseStrykerJson` maps the
  `mutation-testing-elements` report to `Violation[]` (`fixable: false` — the fix
  is a judgment, never a silent autofix). Drift probe #4 guards the `MutantStatus`
  enum via the schema package's public subpath. Design:
  `docs/superpowers/specs/2026-07-23-phase-c-stryker-design.md`.
  - **Registry graduation resolved** (twice deferred, at dependency-cruiser and
    again at semgrep). `ANALYZERS` now models a `scope` run-trigger
    (`changed-files` | `whole-project`) alongside `minRung`, and ESLint/tsc fold
    into the table — `runVerify` is one uniform loop with no special case. Note
    `tsc` is changed-files-_triggered_ but whole-project-_checked_. Violation
    order changed to eslint, tsc, knip, DC, stryker (no test asserted the old
    order). **Parallel execution is still deferred** — but now measurable rather
    than speculative.
  - **Three unplanned additions** landed with it, each recorded below: the
    sanctions approval flow, the ask-first instruction, and guidance delivery +
    the `crushing-mutants` skill.

### Phase C piece 4 — execution findings

- **`--mutate` is FILE-granular — the design's biggest correction.**
  "Zero-tolerance on changed code" assumed you pay only for code you wrote. You
  don't: touching one line of a file bills you every survivor in it. This
  branch's 7 changed production files carried **140 pre-existing survivors**;
  adding a single field to `config.ts` billed 14, and one line to `cli-core.ts`
  billed 47. They were all killed by explicit choice (see below), but for a
  **consumer repo adopting guardrails this is an adoption cliff** — day one is
  hundreds of survivors in files they have not touched. The fix is an **adoption
  ramp**, not permanent tolerance: baseline on adopt → drive to zero file by file
  → zero-tolerance forever. Phase-E-owned. (The retrofit tax is one-time: under
  the gate from day one, survivors appear two or three at a time, while the
  author still has context — which is also why file-granularity stops mattering
  once every file is clean.)
- **The unique value is catching VACUOUS tests — confirmed three times, twice
  against code written in the same session.** `stryker-adapter.ts`'s original
  four tests passed _for the wrong reason_: every guard fails open to `[]`, so
  `expect(parse(malformed)).toEqual([])` is green even if the guard is entirely
  broken. The fix is to **pair the malformed input with a valid one**, so a
  wrongly-_accepting_ guard emits the valid item and the assertion fails — that
  single change killed 37 survivors. Two more of the same class: a
  `.filter(v => v.tool === 'stryker')` assertion silently dropped a mutant's junk
  return, and a TTL fixture milliseconds old passed under a mutant that shrank the
  TTL to milliseconds. **Nothing else in the pack can catch these** — coverage ran
  the line, `vitest/expect-expect` saw an assertion. Rule of thumb now in the
  skill: **always ship a positive control** alongside a "must not fire" assertion.
- **~19% of survivors are equivalent, and that tax is permanent** — 26 of them,
  at a consistent rate across all seven files, in five recurring families: a
  redundant `typeof` half subsumed by the check below it; a `catch` that falls
  through to the same result; state reset unconditionally right after the mutated
  branch; optional chaining behind a type guard that makes it unreachable; a
  placeholder in a container only ever probed by exact key. Unlike the 140, this
  does **not** shrink with adoption — it recurs on new code forever, and proving
  equivalence produces no test.
- **Directive placement is a real constraint, and it shapes production code.**
  `// Stryker disable next-line` only attaches to a **statement-leading** comment
  — not above a `} else if` or a `} catch {`. `audit.ts`'s metadata branch was
  restructured into an early `continue` purely to give a directive an anchor;
  elsewhere a `disable`/`restore` **range** was required. Always **re-run to
  confirm the directive attached**: one that silently failed leaves the mutant
  `Survived`, not `Ignored`. Use **mutator-scoped** directives
  (`disable next-line ConditionalExpression`), never blanket ones, which discard
  real coverage on the same line.
- **Early runs were nondeterministic** — identical code gave 19 Survived / 10
  Timeout, then 15 / 14. A timeout counts as detected while a survivor is a
  violation, so the _blocking gate itself was flaky_. It resolved once the
  borderline mutants were killed (killing converts both statuses to `Killed`), so
  driving a file to zero also stabilises it — but a partially-hardened file can
  block one commit and pass the next.
- **In-source region exclusion works better than the plan predicted.** The plan
  expected mutator-exclusion to cut `audit.ts` by only ~31%; the in-source region
  directive moved **all 233** hand-written-lexer mutants to `Ignored` while the
  behavioural half stayed mutated. `audit.ts` finished at **0 survivors / 84
  killed**. Whole-repo absolute mutation thresholds remain arbitrary; diff-scoped
  zero-tolerance is the principled, in-work-cycle model.
- **The gate had never actually run.** `node_modules/guardrails-core/dist` was the
  build from the previous session for this entire piece — every "gate passed"
  until Task 7 ran the _stale_ CLI, without stryker, the scope policy, or any new
  auditor signature. `dist/` is gitignored, so **any phase that changes machinery
  must rebuild before trusting the gate**; nothing detects the staleness.
- **knip/fallow reconciliation — three distinct lessons.** (1) Task 1 taught knip
  about the new devDependencies but not fallow, whose dead-dependency check runs
  only at **pre-push**; the gap surfaced as a blocked push several commits later.
  **A new devDependency must be reconciled against knip AND fallow in the same
  task.** (2) **Neither tool can follow a `require.resolve` string argument** — the
  Task-6 stopgaps were reclassified PERMANENT only after empirically attempting
  removal (knip then flagged the package), which is the standard to hold. (3) Once
  `stryker.conf.json` existed, knip's stryker plugin detected the CLI binaries and
  reported the root `ignoreDependencies` as **stale** — removable, and removed.
  Stale-ignore hygiene is mechanized for knip; it is **not** for
  `sanctionedSuppressions` (open item below).
- **Plan code vs the repo's own lint, three more instances.**
  `sonarjs/no-undefined-argument` rejects a trailing explicit `undefined` even
  though `unicorn/no-useless-undefined` is configured with `checkArguments: false`
  — **a relaxation on one plugin does not imply the other**. `arg` is not in
  `prevent-abbreviations`' allowlist although `args` is. And the plan's
  `run: (o, r) => runTsc(o, r)` wrappers were both unnecessary (TypeScript accepts
  a function with _fewer_ parameters) and unlintable (`o`/`r`).
- **Adding one optional contract field cascaded.** `Violation.guidance` pulled
  `isViolation` into the changed set, exposing 11 survivors in a validator nothing
  had tested clause-by-clause (now table-driven: each case violates exactly one
  clause). The added clause then pushed it over the cognitive-complexity gate,
  forcing a decomposition into `hasRequiredFields`/`hasValidOptionalFields`. Both
  gates caught real problems in one change.

### Dogfooding finding: our own git-simulating tests escaped under mutation

**Scope: this repo's test design. Not a product concern.** Recorded because it
cost two recovery cycles and the mechanism is non-obvious, not because consumers
inherit anything.

`end-to-end.test.ts` builds a real git repo in a temp directory and runs
`init`/`add`/`commit` against it, to exercise the gate end to end. That is a
specialised thing to do, and it collides with mutation testing: the test's
isolation rested on `options.cwd` and `options.env`, both honoured inside
`src/exec.ts` — which the mutation gate mutates. Stryker's sandbox sits at
`.stryker-tmp/` inside the repo, so a mutant dropping `cwd` let git discovery
walk up to the real `.git`. A run committed the temp fixture's tree onto the
branch: 122 files deleted, `src/seed.ts` added. Recovered with `git reset`;
nothing lost, never pushed.

Two things worth remembering:

- **Killing the mutant does not undo its side effect.** Those `cwd` mutants were
  already being killed by `exec.ts`'s own tests. The damage lands while stryker
  _evaluates_ the mutant, before it is reported dead. Coverage cannot prevent
  this; only making the side effect impossible can.
- **`--git-dir`/`--work-tree` do not override `GIT_INDEX_FILE`.** Pinning the
  calls in argv was the obvious fix and it is insufficient on its own: under a
  git hook the environment carries an absolute `GIT_INDEX_FILE` (notably
  `git commit -a` points it at `.git/index.lock`), every descendant inherits it,
  and the env-dropping mutant falls back to that inheritance. Verified in
  isolated temp repos: a fully argv-pinned `git add` aimed at repo B rewrote
  repo A's index. That is also the better explanation of the incident signature —
  mass deletion plus one added file is what an index rewrite looks like.

**Fix (test-file only, so the mutation engine cannot reach it):** scrub `GIT_*`
from the test worker's own `process.env` at module scope — closing the
inheritance channel argv cannot reach — and keep the argv pinning, which covers
the disjoint `cwd`-dropping mutants.

Related note for `crushing-mutants`: a test's containment must not live in code
the mutation engine mutates. Cheap to say; not worth shipped machinery.

### Finding: mutation suppressions are far coarser than they look

**A sanction always grants more than its description.** Measured on
`stryker-adapter.ts` by stripping its directives and re-running:

|                    | killed | ignored | survived |
| ------------------ | ------ | ------- | -------- |
| with directives    | 61     | 31      | **0**    |
| directives removed | 76     | 12      | **4**    |

Only **4** mutants genuinely survive — exactly the four analysed as equivalent
and approved. Suppressing them silences **19**: fifteen genuinely-killed mutants
go along as collateral. The tests still kill them, so no coverage is _lost_ — but
every "zero survivors" report on such a file verifies substantially less than it
claims, and the human who approved four exemptions actually granted nineteen.

Two independent mechanics cause this, both confirmed in this repo:

1. **Directives match by (mutator name, line), not by sub-expression.** On a
   compound condition like `typeof v === 'object' && v !== null && …`, every
   clause shares a start line with the whole chain, so a
   `disable next-line ConditionalExpression` silences all of them.
2. **A `restore` only binds if a statement follows it.** One placed after a
   `return` never attaches, and its `disable` then runs to **end of file**. That
   bug hid 21 mutants across four functions in `gate.ts` — including the
   anti-cheat core — while the report read zero survivors.

**Remedy (proven, used to land piece 6's adapter hardening):** reorder the
`&&`/`||` chain so the equivalent clause is _not_ leftmost, putting it on its own
line where a directive lands on it alone. Verify null-safety survives the reorder
— it does when the null check still precedes every property access, since
`typeof` never dereferences. For a `try`/`catch` range, ensure the `restore`
precedes a real statement; note Prettier will collapse `}\ncatch {` and relocate
the comment, defeating the directive, so those sites need `// prettier-ignore`.

**Always measure the collateral:** record per-file `Ignored` and `Killed` before
and after adding a directive. `Ignored` must rise by exactly the number of
mutants intended and `Killed` must not drop. Losing real coverage to silence an
equivalent mutant is a worse trade than leaving the mutant.

**Known debt:** directives were applied the coarse way across `audit.ts`,
`config.ts`, `gate.ts`, `violation.ts`, `cli-core.ts`, `verify/index.ts`,
`stryker-adapter.ts` and `workspaces.ts` before the remedy was found. Deferred as
its own piece: it is degraded measurement rather than lost coverage, and fixing
it means clause reorderings across eight files, each re-triggering the
file-granularity gate.

### Sanctions — the diff-auditor's escape hatch (shipped in piece 4)

`sanctionedSuppressions` exists because mutation testing produces
provably-equivalent mutants that no test can kill. It is the only way past the
diff-auditor, so granting one is itself controlled.

- **Every entry carries a `reason`, and parsing FAILS CLOSED** — an entry missing
  a key or a non-blank justification is dropped, so an unjustified exemption
  simply does not apply and the gate keeps blocking. A bare key is unreviewable:
  a reviewer cannot tell a proven-equivalent mutant from "the agent got stuck".
- **`guardrails sanctions-check` is the APPROVAL enforcement, and it is CI-only.**
  It compares the sanction **key set** against the branch's merge-base and
  reports any newly-requested exemption, so approval is a human reviewing and
  merging the PR. Its **integrity** half — malformed entries, stale counts,
  misplaced directives — is NOT CI-only as of #103: it is file reads with no git
  in it, so `verify` and all three gate rungs run it and a drifted count blocks
  where it was introduced rather than an hour downstream in CI.
  Enforced in CI rather than at the commit gate deliberately: the PR is where
  sign-off actually happens, and local work stays unblocked. Comparing keys (not
  diff lines) keeps it precise — reformatting, rewording a `reason`, or REMOVING
  an entry are legitimate edits that must not trip it.
  - A first cut put a `self-sanction` signature in the **line-based auditor at the
    commit gate**. It was replaced: too blunt (any reformat tripped it) and it
    deadlocked the very branch that introduced it, since merge-base diffs are
    cumulative.
- **An `approvedBy` provenance field was built and then removed.** Local git
  identity is writable by whatever is running and is frequently a bot or a
  placeholder — this repo's own worktree reads `Test <test@example.com>` — so it
  recorded a name that proved nothing while looking like a guarantee. The
  rejection is documented at the seam in `src/sanctions.ts` so it is not rebuilt.
- **The agent must ASK before proposing one** (`CLAUDE.md`): the exact key, why it
  is unavoidable, and what stops being checked. Cooperative and skippable — CI is
  what makes it stick — but it catches a _wrong_ exemption while the context is
  live. The fixer subagents cannot reach the policy file at all (scope-lock), so
  the instruction targets the **main agent**, the only thing that can grant itself
  an exemption.
- **Open — the required-check deadlock.** If `sanctions-check` is made a
  _required_ status check (which the team-mode flip prescribes), it blocks the
  merge that constitutes approval. Needs a label- or review-based pass signal.
- **Open — no stale-sanction detection.** Exception lists only grow. This piece
  already produced one stale entry (a `git.ts` sanction added defensively before
  the file reached zero without needing it), caught by hand. knip does this for
  its own ignores; sanctions have no equivalent.

### Guidance delivery — getting method to the fixer (shipped in piece 4)

Mutation triage is procedural knowledge an agent does not derive, and the failure
mode of not having it is reaching for a suppression. Three layers, because no
single one reaches every runtime:

1. **The violation carries it.** `Violation.guidance` is set by a rule-id prefix
   registry as the gate writes the manifest. The manifest is the **one channel
   every runtime already reads**, so this needs no instruction file and no agent
   cooperation — unlike skills, index docs and instruction files, which are all
   per-surface and voluntary.
2. **Skills also emit as committed docs + a Copilot index.** `sync-agents.mjs`
   writes `docs/guardrails/<name>.md` and a marked block in
   `.github/copilot-instructions.md` naming each doc **with its trigger**
   (progressive disclosure — load only what applies). Committed and CI
   drift-guarded, because Copilot's cloud agent reads the default branch. Content
   outside the markers survives a rebuild.
3. **The thorough fixer names both routes** — the skill where the runtime has
   skills, the doc path where it does not.

- **`crushing-mutants`** is the first skill: killable-vs-equivalent triage, the
  vacuous-assertion traps and the pairing trick, which input defeats each mutator,
  the equivalence families, mutator-scoped directives and their placement rule,
  the ~19% calibration, and the exemption flow.
- **Where to apply this next: mirror `loose-rules.ts`.** "Loose" already means the
  check does not pin the fix, which is exactly when method is needed. **knip** is
  the strongest next candidate (the wrong fix is deleting live code — dynamic
  imports, undeclared entry points), then **dependency-cruiser** (the wrong fix is
  adding a config exception). **ESLint is a poor fit** — guidance would be
  per-rule across thousands, each already documented behind its id. Write a doc
  only where the method is **earned**; thin guidance consumes fixer context and
  teaches nothing, and unlike the drift-guard nothing mechanically checks prose.
- **Open — Copilot has no skill mechanism.** The emitted doc + index is the
  workaround; the scaffolder owns writing both into a consumer repo (Phase E).

### Correction to the Phase B notes

Release-candidate live testing on 2026-09-02 disproved the prior assumption:
Claude Code 2.1.258 did not execute the repo-local fixer-agent frontmatter
`PreToolUse` hook. In `acceptEdits` mode a forbidden `package.json` edit landed.
Scope-check now lives in the session-level plugin/project hooks, like Copilot's
repo hook. It does **not** confine ordinary main-agent work: it activates only
when the payload's exact session has both a violations manifest and the
`.pre-fix.json` marker created for a delegated loop. Clean and escalation remove
that marker; stale and other-session manifests are inactive. A wiring
drift-guard pins this enforceable placement.

- **Piece 6 — workspaces / affected-package attribution (shipped).** The last
  piece of Phase C. A hybrid `loadWorkspaceResolver(repoRoot)`: declared
  workspace members when the root `package.json` declares `workspaces` (npm's
  array form or yarn's `{ packages: [...] }` object form), nearest-ancestor
  `package.json` otherwise; the deepest match wins in either mode, and
  resolution degrades to `undefined` rather than throwing. The package id is
  the repo-relative directory path, never the `name` field. Declared-mode globs
  are matched by a hand-rolled matcher against a small, explicit npm-workspace
  subset (`*`, `**`, a leading `!`) rather than a dependency — the polyglot
  argument: Phase D targets Java/Maven repos, where the usual justification for
  a _declared_ dependency (visible to the consumer's `npm audit`/Dependabot)
  buys nothing at all, which beat even zero-transitive-dep `picomatch`.
  `guardrails-core` still ships an empty `dependencies`. `withPackages` mirrors
  `withGuidance` — preserve-existing, add-no-key, therefore idempotent —
  applied in both `runVerify` and the stop gate. The dead `packageId` parameter
  is deleted from all five adapters and from `VerifyOptions`. Per-package
  recurrence (`package:ruleId`) is now live, pinned by a test proving the same
  rule in two packages tallies separately rather than merging. Design:
  `docs/superpowers/specs/2026-08-29-phase-c-workspaces-design.md`.

### Phase C piece 6 — execution findings

- **`packageId` was a forward-declared seam set by nobody.** Threaded through
  five adapters since Phase A, and no caller ever passed it. Neither knip nor
  fallow could see it, because it was a _parameter_, not an export — dead code
  no analyzer flags. The general lesson: declaring an interface before its
  producer exists creates dead code that survives every dead-code check.
- **The file-granularity cliff hit us directly.** Deleting that dead parameter
  meant touching four adapters this branch had never otherwise changed, which
  billed **71 pre-existing survivors** (verified against baseline: 73 before
  the change, 71 after). 24 tests killed 60; the residual 11 were equivalents,
  approved by the developer in four families. This is the adoption-cliff
  scenario the piece-4 findings predicted, landing on the people who wrote the
  prediction — the strongest evidence yet that the Phase-E adoption ramp is not
  optional polish.
- **Deleting redundant code beats suppressing it.** Two guard operands
  (`relative.length === 0`, `current !== '.'`) turned out provably redundant
  given `path.dirname('') === '.'` and `path.dirname('.') === '.'`; deleting
  them removed the mutants entirely rather than silencing them, avoiding the
  collateral a directive would have cost on the same line. Prefer deletion
  when the code is genuinely dead.
- **The plan's own tests were the weak ones, three times over.** A canary test
  ("Stryker was here") whose kill power depended on a tool internal was hollow
  in waiting and was removed with the developer's approval. An "is idempotent"
  test was not self-sufficient — the resolver is deterministic, so it would
  pass against a broken implementation; the real coverage came from a separate
  "does not overwrite" test plus the 0-survivor mutation run. A wiring
  regression test was hollow as proof of wiring — with a nonexistent
  `repoRoot` the resolver always returns `undefined`, so it would pass even
  with the wiring absent (intentional, since it guards degrade-safely rather
  than integration, but still not proof of the thing its name claims). All
  three were specified by the implementation plan; every test an implementer
  wrote to kill a specific mutant was sound. Tests written to specify intent
  tend to restate the happy path; tests written to kill a mutant must
  distinguish two behaviours. Worth carrying into how future plans are
  written, not just this one.

Two more findings from this piece are recorded under their own headings above,
not repeated here: the git-corruption incident during mutation testing ("Dogfooding
finding: our own git-simulating tests escaped under mutation") and the
suppression-coarseness measurement ("Finding: mutation suppressions are far
coarser than they look").

### Finding: the mutation gate was fail-open on uncovered code

Surfaced during the final PR review of Phase C, from a stray `NoCoverage` count
in a mutation report.

**What was wrong.** `stryker-adapter.ts` emitted a violation only for mutants
with `status === 'Survived'`. Its header justified discarding `NoCoverage` with
"left to the coverage gate". **No such gate exists** — not in this repo, and not
in a consumer repo:

- `vitest.config.ts` configures a coverage _reporter_, but no `thresholds`, so
  nothing fails on a coverage drop.
- `check:graph` runs `fallow`, a churn/complexity hotspot tool. It has no
  coverage assertion and exited 0 throughout.

So code that **no test executed at all** passed every gate in the stack. This is
the same class of defect as the three fail-open paths closed earlier in this
phase (analyzer exit codes, git exit codes, the stryker double fail-open) — the
gate reported clean because a signal was discarded, not because it was checked.

**Why it mattered here.** Statement coverage read a healthy 94.22% the whole
time, while these were untested:

- `autofixCommand` — the entire PostToolUse hook entry point, which runs on
  every edit in a guarded session.
- `stopHookReason` — public API (exported from `index.ts`), the text a consumer's
  Stop hook shows the agent.
- `spawnExec`'s `child.stderr.on('data')` handler — the only path that captures
  stderr from a process that actually runs. The existing stderr assertion covered
  the _spawn-error_ path instead, which fills `stderr` from the `error` event.
  So "First line of stderr", the diagnostic `analyzerFailedViolation` was built
  on in this same phase, had never been proven to work end to end.

That last one is the sharpest lesson: a fail-closed diagnostic added in this
phase depended on an uncovered line, and nothing noticed.

**The numbers.** On the full report at the time of the finding:

| Metric                                                     | Value   |
| ---------------------------------------------------------- | ------- |
| Mutation score of **covered** code (what we gated on)      | 100.00% |
| Mutation score, **standard** (`NoCoverage` counts against) | 98.62%  |
| Mutants in code no test executes                           | 16      |

**Covering them found a real bug in the tests.** Writing tests for the uncovered
regions immediately turned one of them into a genuine `Survived` mutant in
`cli-core.ts` that had been invisible while the region was uncovered. Coverage
gaps do not merely hide untested code — they hide _mutation findings_.

**Fix (shipped).** `NoCoverage` is now reported as `stryker/no-coverage`, a
distinct rule id from `stryker/survived`, because the remedies differ (write a
covering test vs. strengthen an existing assertion) and the fixer routes on rule
id. `crushing-mutants` gained a section contrasting the two, including the rule
that a `no-coverage` mutant must never be argued equivalent: equivalence is a
claim about behaviour under a test that _runs_ the code.

**Why not a coverage threshold.** Considered and rejected:

- A threshold is an **aggregate**. It permits any individual line to stay
  uncovered while the percentage looks fine — exactly what happened here at
  94.22%.
- Mutation already locates the gap **per line** and **diff-scoped**, so it only
  ever flags code the agent just touched. A threshold is inherently
  whole-project and ratchets badly.
- Zero new tool, config, or dependency — which the zero-runtime-dependency and
  polyglot-consumer goals both care about.

Mutation testing subsumes the coverage threshold. We were discarding the answer
it already computed.

**Consumer-visible.** This makes the pack stricter: a consumer adopting the
stryker analyzer will now see `stryker/no-coverage` on changed files that have
untested lines. That is the intended behaviour, but it is a behaviour change to
call out in release notes rather than ship silently.

### Dogfooding finding: single-file `stryker --mutate` reports false survivors

Found while executing Phase E pieces 1-2, where per-task mutation checks were
run file-by-file to catch survivors early rather than at the commit gate.

`npx stryker run --mutate <one file>` is **not** a faithful preview of what the
commit gate will report. Two distinct problems:

- **False survivors.** The vitest runner loads only the test files it considers
  related to the mutated file, so mutants killed by a test elsewhere in the
  suite are reported as surviving. The direction is safe — it over-reports, never
  under-reports — so a clean `0 survived` from a single-file run can be trusted,
  but a reported survivor must be re-checked before anyone spends time proving it
  equivalent or (worse) asks for a suppression.
- **Cache poisoning.** The run writes `reports/stryker-incremental.json`, and a
  later run over a different file set reads that state back. Delete that file
  before re-verifying, or the false survivor persists across runs. _(Update,
  issue #59: the GATE now decides this for itself —
  `canReuseIncrementalCache` refuses a cache holding any file outside the run's
  own `--mutate` set, so a single-file cache can no longer poison a wider gate
  run. A hand-run preview at the SAME scope still reuses, and still
  over-reports for the reason above, so the practice below is unchanged.)_

**Practice:** treat a single-file run as a cheap early filter. Before acting on
any survivor it reports — and always before proposing a `sanctionedSuppressions`
entry — delete `reports/stryker-incremental.json` and re-run over the gate's own
changed-file set. Two of this plan's three escalations to the developer were
resolved by restructuring instead of exemption; a false survivor that reached
that conversation would have spent the developer's attention on a mutant that
was already dead.

## Phase E status (in progress)

- **Piece 1 — analyzer opt-in (shipped).** See "Roadmap: analyzer opt-in"
  above: `analyzers` in `guardrails.config.json` (`off`/`auto`/`required`, with
  `true`/`false` accepted as shorthand), decided by `decideAnalyzer` in
  `guardrails-core/src/verify/analyzer-policy.ts`.
- **Piece 2 — `enforcement` honored by the commit and preToolUse gates
  (shipped).** `gate --mode=commit` and `gate --mode=pretooluse` read
  `RepoConfig.enforcement` (`"warn"` vs `"block"`); under `warn` both still run
  the gate and report violations in full, only the exit code / deny-payload
  choice changes. The Claude Code Stop loop is deliberately never softened by
  it. See the note under "Roadmap: fixer-loop hardening" above.
- **Piece 3 — packaging + release (shipped).** `guardrails-core` ships as a
  GitHub Release asset (`npm i -D <release-url>/guardrails-core-X.Y.Z.tgz`),
  built by a tag-triggered `.github/workflows/release.yml`.
  `scripts/smoke-tarball.mjs` packs the real tarball, installs it into a
  throwaway repo the way a consumer would, and runs the CLI from there — every
  other test in the suite runs against the npm-workspace symlink, which
  bypasses `files`, the bin shebang, and ESM resolution entirely.
- **Piece 4 — `guardrails init` (shipped).** `detect()` reads the target repo
  (base branch, which config files already exist, the scaffold manifest,
  declared analyzer providers) with no writes; `planScaffold` is a pure
  function from those facts plus the desired file map to a `ScaffoldPlan` —
  every filesystem decision is provable without touching disk; `applyScaffold`
  executes the plan through an injected filesystem seam. `init` alone never
  writes: `--plan` (the default, including a non-TTY invocation — spec §6.2)
  only prints the plan, and `--apply` is the only way past that. A separate
  `guardrails-core install-hooks` command (invoked automatically via the
  `package.json` `prepare` script `init --apply` wires in) is what actually
  points `core.hooksPath` at `.githooks` on a fresh clone or a teammate's
  checkout, so the pre-commit gate activates without anyone running a command
  by hand.

  Every path `init` manages falls into one of three classes (spec §6.4):

  - **OWNED** (the fixer agent files, `.githooks/pre-commit`,
    `.github/hooks/guardrails.json`, and the `docs/guardrails/*.md` guidance
    docs copied from the packaged `guidance/` tree) — absent → create;
    unmodified since it was scaffolded (its content still matches the sha256
    recorded for it in `.guardrails/scaffold.json`) → silently rewritten on
    upgrade; edited by the consumer → left alone and reported as `drift`,
    unless `--force`, which always overwrites. Content that already matches
    the desired bytes is `unchanged` regardless of what the manifest says,
    checked before the checksum comparison.
  - **SHARED** (`.claude/settings.json`, `.gitignore`, `package.json`,
    `.github/copilot-instructions.md`) — absent → create the whole file;
    present → always `merge`, never `drift` and never sensitive to `--force`.
    Each path's merger touches only guardrails' own entries (hook blocks
    identified by a command marker, the `scripts.prepare` string, a gitignore
    stanza, a marked doc section) and leaves the rest of the consumer's file
    untouched. `applyScaffold` skips the write entirely when the merged result
    is byte-identical to what's already on disk, which is what keeps a re-run
    of an up-to-date repo a no-op even though `--plan` reports `merge` for
    these paths every time.
  - **SEED-ONCE** (`guardrails.config.json`, and `.dependency-cruiser.cjs` /
    `stryker.conf.json` when that analyzer is enabled and no config exists
    yet) — absent → create; present → `unchanged`, forever, even with
    `--force`. `guardrails.config.json` holds the consumer's policy and their
    sanctioned suppressions, so it is the one class `--force` can never touch.

  `.guardrails/scaffold.json` is the manifest behind OWNED drift-tracking: a
  sha256 checksum per OWNED path plus `guardrailsVersion`, stamped from the
  running package's own `package.json` (never from what was previously
  recorded), rewritten whenever an `--apply` writes at least one OWNED file.

  **Known limit — the `.claude/settings.json` merger always re-serialises.**
  `mergeClaudeSettings` (`guardrails-core/src/scaffold/merge.ts`) calls
  `JSON.stringify` on every merge unconditionally, unlike
  `mergePackageJsonScripts`, which builds the merged object and returns
  `current` unchanged when it deep-equals what was parsed. A consumer whose
  formatter disagrees with ours (4-space indent, tabs, different key order)
  gets `.claude/settings.json` reformatted on every `init --apply`, reformatted
  back by their own tooling, and rewritten again next run — forever. The fix
  is the same pattern already used for `package.json`: build the merged
  object, compare its `JSON.stringify` against the parsed input, and return
  `current` unchanged when they coincide. Out of scope for piece 4; recorded
  here so it is not lost.

  **Known limit — orphan files are never reported or removed, and their
  manifest entry persists forever.** A file an earlier guardrails version
  wrote that is no longer in `desired` (renamed, retired) is silently left in
  place by `applyScaffold`. Worse, because `writeManifest` rebuilds
  `.guardrails/scaffold.json` as `{ ...existing?.files, ...manifestUpdates }`,
  that orphan's checksum entry survives every later `--apply` too — there is
  no code path that ever drops a key. This is deliberate, not an oversight:
  deleting a file inside a consumer's repository needs its own design (what if
  they edited it first? what if it moved to a different path in the same
  release?), and is pinned rather than left to silently regress by a labelled
  characterisation test (`init — orphan files from an older scaffold`,
  `guardrails-core/test/scaffold/init-command.test.ts`).

  **Resolved — `.github/copilot-instructions.md` is scaffolded.** An earlier
  draft of this section recorded its absence as a known limit: the block it
  splices in is a progressive-disclosure index ("read this doc when this
  trigger applies"), and the per-doc trigger text needed to live somewhere
  the packaged `guidance/` tree didn't yet ship it. That shipped in `7a2b97a`
  ("ship skill descriptions in guidance/, build the Copilot index"): the
  packaged `guidance/index.json` now carries each skill's description,
  `templates.ts`'s `copilotInstructionsBlock` builds the marked index block
  from it (excluding `adopting-guardrails`, the one skill that explains
  adoption rather than participating in it — see `ADOPTION_TIME_SKILL`), and
  `.github/copilot-instructions.md` is a fourth SHARED path (`merge.ts`'s
  `SHARED_MERGERS`), listed above. This paragraph previously went stale for
  several commits after the fix shipped — a reminder to update this section
  in the same commit as the fix, not after.

- **Piece 5 — the scaffolding skill (shipped).** `adopting-guardrails`, in
  `guardrails-plugin/skills/`, ships in the tarball's `guidance/` tree and is
  excluded from every path `init` writes (`templates.ts`'s
  `ADOPTION_TIME_SKILL`). `init` and the README both name its path, so a reader
  does not have to already know the file exists.
- **Piece 6 — CI template + adoption docs + team-flip verification
  (shipped).** `templates/workflows/guardrails.yml`, `docs/adoption.md`, and
  the solo→team verification recorded under "Solo → team" above.
- **Piece 7 — cut the release, adopt in a real project, record findings
  (adoption done; release outstanding).** The adoption ran end to end against
  the Vite `react-ts` template and a bare repo; seven blocking or
  trust-damaging findings came out of it and are fixed, and four more are on
  the roadmap below — see "Findings: a real first adoption, run end to end".
  The release half remains: no `v0.1.0` tag exists, so every documented install
  URL 404s until one is pushed.

### Findings: a real first adoption, run end to end (piece 7)

Piece 7 asked for an adoption in a real project. Done, twice: the current Vite
`react-ts` template (a greenfield web app, the shape the first consumer takes)
and a bare `npm init` repo, both installing the packed tarball and running
`init --plan` → `init --apply` → `verify` → first commit → the Stop loop.

**What worked, stated first, because it is most of it.** tsc followed the
solution-style tsconfig into its referenced projects and failed closed on the
type error there. The unborn-branch first commit gated correctly under
`enforcement: block`. The Stop loop escalated fast → thorough → full dump →
release, exactly as designed. And stryker caught a deliberately vacuous test
(`expect(discount(200, true)).toBeTypeOf('number')`) with eight survived
mutants in six seconds, out of the tarball, on the starter `command` runner —
the single most valuable thing this pack does for agent-written code works in a
greenfield repo with no tuning.

Everything below is what did not.

**1. `init --apply` made the repo uninstallable.** `mergePrepareScript` still
wrote `guardrails install-hooks`, from before the bin was renamed to
`guardrails-core`. npm treats a failed `prepare` as a failed install, so the
next `npm install` and every `npm ci` died with `sh: guardrails: command not
found`, exit 127 — including the first real step of the CI workflow `init`
itself ships. Three things kept it hidden: every test pinned the wrong string;
the tarball smoke test never re-ran an argument-less install (npm runs
`prepare` on `npm install` with no arguments and on `npm ci`, never on
`npm install <path>`, which is the form every leg of that script used); and
the naive fix is wrong — matching on the literal meant a repo already carrying
the broken command, or a consumer who hand-corrected it, got the broken one
appended straight back. The legacy command is now rewritten in place, and the
smoke test has an `npm ci` leg that also asserts the side effect the script
exists for.

**2. The scaffolded instruction files never stated the gate contract.** They
were a doc index and nothing more, and that index is trigger-gated on purpose
("read this when that applies") — which is right for method and wrong for a
prohibition. An agent about to write `eslint-disable` has no reason to open a
mutation-testing doc. Worse, the sanction protocol lived only in
`crushing-mutants`, whose trigger is `stryker/survived`, and it made a false
promise: "CI fails on every newly-added key … so a self-granted exemption will
not land." `sanctions-check` does the opposite by design — it prints new grants
and exits 0, because a check that failed on every legitimate approval would
deadlock the review that constitutes it. Confirmed by doing it: a self-granted
entry took `gate --mode=commit` from exit 1 to exit 0, and `sanctions-check`
printed the grant and passed. In a `solo` repo there may be no pull request
either. So the doc handed the agent the rationalization, and nothing else in
the consumer repo said not to. The never-weaken rules and the ask now go into
every host's always-loaded instruction file, unconditionally, and the ask
covers switching an analyzer `off` too: `scope.ts` keeps the FIXER out of
`guardrails.config.json`, but nothing keeps the main agent out.

**3. The fixer manifest pointed guidance into `node_modules`.** `init` installs
those docs to `docs/guardrails/` precisely because the Copilot cloud agent
reads the default branch, where `node_modules` does not exist — so the pointer
was dead on the one surface the in-repo copy exists for. The comment in
`guidance.ts` justifying the `node_modules` path had gone stale: it claimed the
root copy is generated for this repo only, which stopped being true when
`guidanceEntries` began installing it unconditionally.

**4. A crashed analyzer reported nothing useful if it talked on stdout.**
`analyzerFailedViolation` quoted stderr only. tsc and knip write diagnostics to
stdout, so the likeliest first-adoption tsc misconfiguration produced a
violation with no diagnosis in it at all, while tsc had already said
`error TS5058: The specified path does not exist: 'tsconfig.json'`. Same
failure the eslint-banner fix addressed, on the other stream.

**5. A green `verify` could mean almost nothing had run.** `init` seeds
`"analyzers": {}` — every analyzer `auto` — and `auto` + undeclared provider is
run-but-never-report-missing. The Vite template ships **oxlint, not eslint**,
so eslint, knip, dependency-cruiser and stryker all no-op'd and `verify`
printed `clean (0 violations)`, with `init` silent about it. `docs/adoption.md`
documented this fail-quiet only for the monorepo case; the plain single-package
greenfield path is the one that actually meets it. `init` now warns, naming
each analyzer, the package it needs, and both fixes.

**6. `--analyzers` still drove decisions it could no longer make.**
`guardrails.config.json` is SEED-ONCE, so on a re-run the flag cannot change
the policy — but it was still deciding what got seeded FROM that policy, so
`--analyzers=stryker=required` on a configured repo seeded a
`.dependency-cruiser.cjs` while the real config said `off`. Orphans are never
removed, so that file would have stayed forever, for a tool that never runs.
`detect` reads the existing policy; `effectiveAnalyzers` gives the file
precedence over the flags.

**7. Smaller things, all fixed.** The usage banner named `guardrails`, the bin
nothing provides, and had never gained `--mode=push`, `--mode=ci`, or init's
three decision flags. `adopting-guardrails` told the agent to spend a human
question on `distribution`, which the Solo → team section above already
establishes is read by no code path. Its worked TypeScript-pin table had gone
stale against what the Vite template now pins — the rule survived, the numbers
did not, which is exactly what that section warns about.

### Roadmap: from the same adoption, not fixed here

- **The Stop gate blamed the main agent's suppressions on the fixer — fixed.**
  Writing an `eslint-disable` with no fixer running produced a manifest entry
  reading `Fixer added a forbidden eslint-disable`, a delegate block, and a
  spawn instruction; stopping again passed, because the delegate had by then
  written the snapshot baseline that forgave it. So every deliberate main-agent
  suppression, `.skip` or `@ts-expect-error` cost one bogus fixer round-trip
  against a manifest that misattributed the change — the wrong-pointer shape
  that makes an agent thrash.

  The diagnosis in the original note was half right. The snapshot WRITE was
  already in the correct place (the delegation that opens the loop); what was
  wrong is that `auditFindings` were computed _before_ it existed, so the
  opening cycle filtered against an empty baseline and flagged everything
  already in the diff. This was never a design gap — `gate.ts`'s own docstring
  already promised "every subsequent cycle flags only suppressions absent from
  that baseline — i.e. the ones the fixer added". The code broke that promise on
  exactly the cycle where no fixer had run. The auditor now reports only while a
  fix loop is open.

  The other half — "attributing by who actually edited" — turned out to be
  neither available nor needed. The Stop hook fires for the main agent, so at
  audit time the gate has a diff, not an author; and once the finding can only
  arise inside an open loop, naming an author is a guess the message does not
  have to make. It states the fact the gate actually has:
  `Forbidden <kind> added during the fix loop: <text>`. That stays true even in
  the case that would have made "Fixer added" a lie — the main agent is
  unconfined on Claude Code and can edit during a loop.

  Nothing escapes by going unreported at the Stop rung: the commit, push and CI
  gates audit the whole branch diff with no snapshot, which is also the only
  rung where `sanctionedSuppressions` can answer for one. Verified end to end —
  the main agent's suppression now releases the turn and is still blocked at
  `gate --mode=commit`, while a suppression added mid-loop is still caught.

- **Two findings on one line are indistinguishable from a duplicate.** The
  `Violation` contract carries `line` but no `column`, so two mutants on one
  expression, or two eslint reports on one statement, print as identical rows.
  Deduping would be wrong — they are separate fixes, and stryker legitimately
  reports several survivors per line — so the fix is a column on the contract,
  which touches every adapter and every consumer of the manifest. Recorded
  rather than rushed; `docs/adoption.md` states the reading rule meanwhile.
- **The seeded `stryker.conf.json` is knip-dirty out of the box.** Its starter
  `testRunner: "command"` makes knip report `@stryker-mutator/command-runner`
  as an unlisted dependency, in exactly the knip-plus-stryker combination the
  adoption skill recommends. Swapping in the real test-runner plugin — which
  step 5 already tells the adopter to do — clears it, so this is documented in
  both places rather than worked around in the seed. If a better default
  exists (detecting the repo's test runner at seed time), it belongs here.
- **The greenfield template's linter is not ESLint.** Vite's `react-ts` now
  ships oxlint. There is no oxlint adapter, so adoption means adding ESLint
  alongside it or replacing it. Worth knowing before deciding whether an oxlint
  adapter earns its place.

### Dogfooding finding: nested worktrees poisoned every whole-graph analyzer

Surfaced by a greenfield-adoption audit. A git worktree checked out inside the
repository root is untracked but **not ignored**, so knip and
dependency-cruiser walked into it and reported a whole second checkout of this
repository as part of this one. Measured in the main checkout: `verify`
reported **661 violations, every one phantom**, `gate --mode=commit` exited 1 —
every commit blocked — and dependency-cruiser cruised 671 of 792 modules from
worktree copies.

Two things made this worth a design rather than a one-line ignore:

- **CI never saw it.** A CI checkout has no worktrees, so the backstop stayed
  green while the working copy was unusable. The failure lands exactly where
  the commit gate runs and nowhere else.
- **The recommended workflow produced it.** Claude Code creates worktrees under
  `.claude/worktrees/` by default, and this project's own guidance prompts for
  a worktree on any plan of reasonable size. A first adopter following the
  documented path gets a gate that blocks every commit on findings nobody
  wrote — the "dirty baseline trains you to ignore the gate" failure
  `docs/adoption.md` warns about, arriving through a door that document did not
  cover.

Fixed in three layers that fail differently: the shipped `.gitignore` block and
dependency-cruiser seed (the common case, and it recovers the wasted cruise);
an unconditional filter in `verify` driven by `git worktree list --porcelain`
(correctness, and the only layer that helps an already-scaffolded repo); and a
generalised exclude-set question in `adopting-guardrails` covering vendored,
generated and fixture trees as well. Verified end to end: **661 → 0**, commit
gate **1 → 0**, with no change to `knip.json`.

Two sub-findings worth keeping:

- **Our own scaffolding had drifted from what we ship.** This repo's
  `.gitignore` predates `init` and carries no `guardrails:start`/`end` markers,
  and its `.dependency-cruiser.cjs` is its own file rather than the seed — so
  neither shipped default reached us, and both entries had to be applied by
  hand. Whenever a fix lands in a template, check whether this repo actually
  receives it.
- **The first parser was wrong in a way only mutation testing caught.** It
  tested a relative path for a leading `..`, which lets `/repo/../evil` through
  as a child. Comparing resolved absolute paths is both simpler and correct,
  and it removed two redundant guards no test could distinguish.

### Dogfooding finding: the fixer read-lock applied to the main agent

`scope-check`'s three branches are all meant to be fixer locks. Two of them —
shell/MCP and Edit/Write — were gated on `scope.active`, the latter with the
comment "No active manifest → the fixer isn't running; don't interfere." The
**read** branch was not gated at all, so in every repo that scaffolds
guardrails the MAIN agent was permanently barred from reading anything outside
the repository: the user's `~/.claude` memory, a sibling checkout, a build log.

Found by the lock denying the main agent mid-session, with `attempts: 0`, no
manifest on disk and no fix loop running.

The three tests asserting the old behaviour all did so **without** an active
manifest, so they were pinning the bug rather than catching it. That is the
pattern to watch for elsewhere: **a lock exercised only in its locked state
cannot tell you whether it ever unlocks.** Each now writes a manifest, and the
`READ_TOOLS` anchor tests assert _which_ denial fires (`read-scope` for a read,
`scope-lock` for the edit family) rather than asserting no denial — which would
have become trivially true once the branch was gated.

### Dogfooding finding: a failed analyzer reported only its banner

`analyzerFailedViolation` kept the first line of stderr. For the most likely
first-adoption failure — eslint with no flat config — that line is `Oops!
Something went wrong! :(`, and the actionable sentence sits three meaningful
lines further down. An unattended agent got the banner and nothing else. Now
keeps the first five meaningful lines, capped at 500 characters. Banners are
kept rather than pattern-matched away: recognising each tool's decorative first
line is hardcoded third-party copy, the class of coupling the "Upgrading
leveraged tools" guidance says rots silently.

### Roadmap: costs observed while running the loop on ourselves

Not bugs, but they shape what working under the gate feels like, and they are
worth fixing or documenting before an outside adopter meets them:

- **Commit-rung mutation testing scales with the branch diff, not the commit.**
  Stryker mutates every production file changed since the merge-base, so
  commits get progressively slower along a branch — several exceeded ten
  minutes here. An agent working in small, frequent commits pays this
  repeatedly. Scoping the mutation run to the files in _this_ commit would be
  the obvious fix.
- **The scope-lock confined every agent in the session, not just the fixer —
  fixed, tiered by host.** The manifest is keyed by session and a subagent
  shares its parent's session id, so a fan-out of unrelated subagents during a
  fix was confined to the fixer's manifest, as was the main agent. Now keyed on
  agent identity where the host reports it. The research is worth recording,
  because the surfaces differ: Claude Code supplies `agent_id`/`agent_type` on
  every hook event; Copilot supplies them only on
  `subagentStart`/`subagentStop`, never on `preToolUse`; Codex supplies none
  (`openai/codex#16226`, open, citing Claude Code as the reference
  implementation). So `agentType === undefined` is read as "this host cannot
  tell me", never as "not a fixer", and those two surfaces keep the
  session-scoped lock — the conservative direction, since Codex has no
  per-agent tool allowlist to fall back on. When `openai/codex#16226` lands,
  Codex joins the narrow tier with no design change here. (Update: Codex
  shipped `agent_id`/`agent_type` on `PreToolUse` for subagents in
  `openai/codex#22882` while #16226 stayed open. Siblings now narrow on it;
  the main thread narrows once a fixer in the session has shown the field,
  because absence alone cannot tell it from an older Codex's fixer.)
- **Commit-rung mutation testing scaled with the branch diff — fixed.** Stryker
  mutated every production file changed since the merge-base, so commits got
  slower the longer a branch ran (several exceeded ten minutes on this branch
  alone). `--mode=commit` now scopes to the staged files, with a new
  `--mode=push` rung and `--mode=ci` carrying the branch scope. Every file is
  still mutation-gated in the commit that changes it; the push rung catches the
  interaction a per-commit scope structurally cannot see.

### Dogfooding finding: a suppression can cost more coverage than it buys

Working the `npm-peers` analyzer surfaced one provably-equivalent mutant — a
`provider !== undefined` guard where `declared` is a `Set<string>`, so
`declared.has(undefined)` is false for every possible input. The developer
granted a `sanctionedSuppressions` entry for it. **Measuring the directive's
collateral, as `crushing-mutants` requires, reversed the decision:**

|                   | Ignored | Killed  | Survived |
| ----------------- | ------- | ------- | -------- |
| without directive | 154     | **321** | 3        |
| with directive    | 157     | **320** | 1        |

A line-scoped `disable next-line ConditionalExpression` silences _both_
directions of the conditional, and only the `→ true` direction was equivalent —
so the grant cost a genuinely-killed mutant. Extracting the guard onto its own
statement (the remedy the skill prescribes for compound conditions) did not
help, because the collateral here is direction, not adjacency.

The fix was to remove the equivalent mutant rather than hide it: `npm-peers`
declares `provider: 'npm'` so the field stays non-optional, and the "npm is not
an installable peer dependency" fact lives in `peer-dependencies.test.ts`'s
`NON_PACKAGE_PROVIDERS` instead, where it costs no coverage. No suppression was
added.

**The lesson for the skill:** the collateral measurement is not a formality
after the equivalence argument — it can invalidate a correct equivalence
argument. An equivalent mutant is a necessary condition for a suppression, not
a sufficient one.

### Finding: the base branch never resolved in CI — every PR run was fail-open

Surfaced by CI on PR #16, immediately after the fail-closed exit-code checks
landed. `guardrails verify` failed with:

```
git exited with code 128 … fatal: ambiguous argument 'main':
unknown revision or path not in the working tree.
```

**What was wrong.** `verify`, `gate`, and `sanctions-check` all passed
`config.baseBranch` (`"main"`) straight to git. GitHub Actions checks a pull
request out as a **detached merge ref** and populates `refs/remotes/origin/*`
without ever creating the base branch locally, so `git diff main` cannot
resolve while `origin/main` can. `fetch-depth: 0` does not help: it controls
history depth, not which local branches exist.

**This had been silently true on every PR.** Before the exit-code checks, a
failing `git diff` returned empty stdout, which read as _zero changed files_ —
so every `changed-files`-scoped analyzer (eslint, tsc, stryker) was **skipped**
and CI reported clean. Only the two `whole-project` analyzers (knip,
dependency-cruiser) ever actually ran on a PR. The comment at
`verify/index.ts:161` had predicted exactly this case; it took the fail-closed
change to make it visible.

The same latent bug sat in the other two consumers, degrading quietly rather
than failing:

- **`sanctions-check`** falls back to the branch name when `merge-base` fails,
  then `git show main:guardrails.config.json` fails too, leaving the known set
  empty — so **all 40 exemptions would report as newly granted.** The one report
  a reviewer relies on to spot a new suppression would have been 40 lines of
  noise on every PR.
- **`gate --mode=commit`** falls back to the staged diff, auditing a narrower
  range than intended.

**Fix (shipped).** `resolveBaseReference(exec, repoRoot, baseBranch)` in
`verify/git.ts` tries the branch as given, then `origin/<branch>`, returning a
`{ ref?, spawnFailed? }` result. All three call sites use it. An unresolvable
base is now a **blocking** `guardrails/analyzer-failed` naming the branch and
saying every diff-scoped check was skipped — never a silent empty diff.

This belongs in the tool, not in each repo's workflow: every consumer running
`verify` in GitHub Actions has this problem, and a fix in our own `ci.yml` would
have left the shipped product broken for them.

**Secondary cleanup.** With `resolveBaseReference` running two git calls before
any diff, git is proven to start before `gitCallFailed` is reached, so its
`spawnFailed !== true` half became unreachable. Mutation testing caught it as
two survivors on otherwise-covered code. The guard was **removed** rather than
suppressed; the "a tool that could not be STARTED is reported only as
`analyzer-missing`" invariant still holds and is still tested.

**Method note.** Two of these five survivors were nearly misdiagnosed. A quick
check — replacing the whole `gitCallFailed` body with `return true` — failed 47
tests, which looked like proof that Stryker was reporting a false survivor. It
was not: the surviving mutants were on the **`result.spawnFailed !== true`
sub-expression**, not the whole return, and the whole-expression mutants were
in fact killed. Reading the mutant's `location` columns rather than its line
number is what settled it. When a mutation result contradicts intuition,
compare the exact mutated **span** before concluding the tool is wrong.

### Hardening: sanction counts are now verified against the source

Suggested by the automated review of PR #16, which observed that `count` is a
hand-entered number with nothing re-checking it: a refactor removing a suppressed
call site without touching `guardrails.config.json` leaves the budget
over-provisioned. Not exploitable — the gate still spends per occurrence, so
nothing net-new gets through — but it silently shrinks how much the auditor is
watching, which is precisely what this escape hatch exists to keep visible.

`sanctionCountDrift` sums each key's declared budget and compares it to the
occurrences actually present, and `sanctions-check` now **fails** on any
mismatch. It blocks for the same reason `malformed` blocks: both are _factual_
errors about the policy file, not judgments about whether an exemption is
deserved — which is the line this command already draws, and why a new grant
still exits 0.

**Counted with the auditor's own machinery.** `auditSource` presents a whole file
to `auditDiff` as an all-additions hunk, so the lexer state (strings, regex,
template literals) and the signature table are the ones the gate enforces with.
Two reasons this matters more than convenience:

- A directive mentioned inside a string literal is not a directive, and only the
  real lexer knows that.
- `// Stryker disable next-line ConditionalExpression` is a strict **prefix** of
  `// Stryker disable next-line ConditionalExpression,BlockStatement`, both of
  which are live keys in this repo. Naive substring counting would score the
  wider directive as an occurrence of the narrower one and over-provision it.

`findingKey` moved to `audit.ts` and is now shared by the gate's budget map and
this guard, so the two cannot disagree about what "the same suppression" means —
reimplementing it here would have been the very drift being guarded against.

A key that escapes the repo (`../`) reads as absent rather than being followed:
the policy file is checked-in text, but it is still input.

**Verified against reality:** at the time this landed, the repo's 29 entries /
28 distinct keys / 40 declared occurrences passed with zero drift, and
artificially inflating one count produced `declared 6, found 1` and exit 1.
Phase E's `json-file.ts` extraction later deleted the two `workspaces.ts`
`BlockStatement` entries along with the code they covered, so the current
figures are **27 entries / 26 distinct keys / 38 declared occurrences** — still
zero drift, which is the guard doing its job across a merge rather than a
number that needed hand-editing.

### Findings: a second greenfield adoption, run from the packed tarball

Piece 7's adoption was re-run end to end on 2026-09-04 against a bare
`git init` + `npm init -y` repo — install the packed tarball, `init --plan`,
`init --apply`, author `tsconfig.json`/`eslint.config.js`, `verify`, first
commit, then drive the Stop gate through its whole ladder by hand.

**What worked, stated first.** The escalation ladder ran exactly as designed
out of the tarball: `guardrail-fixer` → `guardrail-fixer-thorough` → full dump
→ release, four blocks and a release across five invocations. The diff-auditor
caught a committed `eslint-disable-next-line` and exited 1. A crashed eslint
reported `analyzer-failed` carrying the real diagnostic — the PR #30 both-streams
fix, working. The hook command form (`node -e "import('guardrails-core/cli')"`)
resolved from a tarball install. And stryker, once pointed at a real runner,
found **ten** survived/no-coverage mutants in a vacuous
`expect(discount(200, true)).toBeTypeOf('number')` — the crown jewel, on a
greenfield repo, from the tarball.

Three things put a scaffolded greenfield repo into a state where the gate is
not gating. All three are fixed here.

**1. The created-from-scratch `.gitignore` omits `node_modules/`, which kills
eslint on every turn.** `mergeGitignore` is deliberately scoped to guardrails'
own marker block — correct for the MERGE case, where the consumer's file
already ignores their dependencies. In the CREATE case there is no file
underneath, so that block becomes the _entire_ `.gitignore`, and a greenfield
repo's `node_modules/` is then untracked-but-not-ignored. Measured: `git
ls-files --others --exclude-standard` returned 12,699 paths, **12,669 of them
inside `node_modules/`**; `changedFiles` filters that set to TypeScript only,
which is not a dependency filter, and hands the remainder to eslint; ESLint 10
walks up from one of them, loads `node_modules/fast-uri/eslint.config.js`, and
dies on its missing `neostandard`. The gate then reports
`guardrails/analyzer-failed` for eslint on every single turn. Appending one
line to `.gitignore` made it vanish.

This is the same failure class as the nested-worktree finding above —
untracked but not ignored — and it deserves the same two-layer answer, because
a consumer can also delete the line: the seed covers the common case, and a
dependency-path filter in `changedFiles` means no analyzer is ever handed a
`node_modules/` path regardless of what `.gitignore` says.

**2. `init` seeded `enforcement: "warn"`, against its own documentation.**
`docs/adoption.md` and the `adopting-guardrails` skill both say to start a
greenfield or already-clean repo at `"block"`, and that `warn` is a migration
tool for an existing backlog. `parseEnforcement` defaulted to `'warn'` anyway,
so the README's own copy-pasteable `init --apply` produced advisory commit,
push and CI gates. Measured: a `TS2322` type error committed with no
resistance under the documented quickstart. Because `guardrails.config.json` is
SEED-ONCE, `--enforcement=block` cannot repair it afterwards — it takes a hand
edit — and in the meantime `warn` lets that first violation reach `main`, where
it is out of diff scope and then blocks every later commit the moment anyone
flips to `block`.

`warn` fails quiet; `block` fails loud. Every other defensive path in
`config.ts` is documented as failing toward more checking, and the seed was the
one that did not. The seed default is now `'block'`.

`pickEnforcement`'s ABSENT→`warn` fallback is deliberately left alone: a config
file that omits the field is a different question (an author who never stated a
policy) from `init` choosing a starting policy for a fresh adoption, and that
asymmetry is separately argued where it lives.

**3. Every command but `init` anchored on the invocation directory, so a
subdirectory run was silently fail-open.** This is the "state dir is
cwd-relative" roadmap item above, now measured rather than reasoned about.
`gate --mode=stop` run from `src/` in a repo carrying a live `TS2322` exited
**0 with no output at all** — not a fragmented ledger, a gate that reported
nothing while a type error sat in the tree. The mechanism is the two known
facets compounding: `repoRoot` becomes `src/`, so no `tsconfig.json`,
`package.json` or `guardrails.config.json` resolves there, and every analyzer
is `auto` + undeclared at that root, which is skip-in-silence. It also left a
stray `src/.guardrails/` that the root-anchored `.gitignore` pattern does not
cover, exactly as predicted.

The fix was already half-built and unwired: `resolveRepoRoot` exists, is
tested, is filesystem-first (so a linked worktree's `.git` FILE resolves), and
is used by `scaffold/detect.ts` — which is why `init` was the one command that
behaved. The six `cli-core.ts` handler sites now resolve through it too. This
subsumes the hygiene half of the roadmap item: state can no longer be written
anywhere but the true root, so nested `.guardrails/` directories stop being
reachable rather than needing a broader ignore pattern.

**Left for the roadmap, deliberately.**

- **No release exists**, so every documented install URL still 404s (verified).
  `release.yml` is correct and smoke-gated; it has never run, because no tag
  has been pushed. This is the one blocker no code change can clear.
- **Stryker's greenfield on-ramp needs three manual steps.** It is `auto` +
  undeclared in a fresh repo, so it is silently off; installed, the seeded
  `testRunner: "command"` runs `npm test`, which in an `npm init -y` repo is
  the placeholder that exits 1, producing `analyzer-failed`; and the seed is
  knip-dirty as already recorded. Seeding a detected test runner is the fix
  direction, and it belongs with the existing seed note above rather than here.

### Findings: a third greenfield adoption, audited for a fully-agent-driven repo

Run on 2026-09-04 against a bare `git init` + `npm init -y` repo from the packed
tarball, then carried past the point the two earlier adoptions stopped: the
whole recommended analyzer set installed, the configs `init` does not own
authored, and the loop driven to green. The question asked was narrower than
before — not "does adoption work" but "does this hold up in a repo where the
agent is the only developer".

**What worked, stated first.** Both PR #32/#33 fixes hold out of the tarball:
the created-from-scratch `.gitignore` carries `node_modules/`, and the seed is
`enforcement: "block"`. The commit gate blocked a `TS2322` on the unborn branch
and passed once it was removed. The Stop ladder ran fast → thorough → full dump
→ release across five invocations. The fixer scope-lock denied an edit to
`guardrails.config.json` and allowed one to a manifest file. `autofix` applied
a real `prefer-const` fix through the PostToolUse envelope. The recurrence
memory crossed its threshold on the third non-retry Stop and attached the
behavioral correction, exactly as designed. `install-hooks` set
`core.hooksPath` through `prepare`. The diff-auditor caught a staged
`eslint-disable-next-line`.

**1. `thresholds.break` and the stryker adapter contradicted each other, and
the guidance instructed the losing side — fixed.** `runStryker`'s docstring states the
invariant plainly: "stryker exits 0 even with surviving mutants unless a
`break` threshold is configured (this pack sets none) — so ANY non-zero exit
here means a crash, never 'findings'." The seeded `stryker.conf.json` honors
that and sets no thresholds. But `adopting-guardrails` step 5 tells the adopter
to set "`break`/`low`/`high` thresholds that mean something, not the schema's
defaults" — and the moment they do, `result.code !== 0` short-circuits before
the report is ever read, so every surviving mutant is replaced by one opaque
`guardrails/analyzer-failed` on `package.json` reading "a bad config, a crash,
an unexpected flag."

Measured on a vacuous `expect(tier(200)).toBeTypeOf('string')`: **15 mutation
violations with no `thresholds.break`, one `analyzer-failed` with
`thresholds.break: 80`** — same code, same test, same runner. The single most
valuable thing this pack does is switched off by following its own written
advice, and the diagnostic it leaves behind points the agent at its stryker
config, which is not what is wrong.

Two candidate fixes, and they are not exclusive: teach the adapter to read the
report on a non-zero exit and treat a parseable report as findings rather than
a crash (a break-threshold exit is a _reported_ failure, not a lost one), and
correct step 5 to say that `break` must stay unset because guardrails is the
gate. The adapter fix is the better one — it makes the invariant robust instead
of load-bearing on a doc nobody re-reads.

**2. A change set of only zero-mutant files failed the gate — fixed.** `runStryker`
guards `production.length === 0` but not "zero mutants across the production
set". Under the seeded `command` runner that is harmless (score `NaN`, exit 0).
Under the framework runner step 5 tells you to swap in, Stryker's dry run
throws `ConfigError: No tests were executed` and exits 1 — `analyzer-failed`,
commit blocked. Reproduced with `--mutate src/types.ts` on an interface-only
file, and again on a barrel `index.ts` of pure re-exports. Both shapes are
routine in agent-written TypeScript, and again the recommended configuration is
the one that breaks.

**3. Root-level `*.config.ts` files were mutated as production code — fixed.**
`isTestFile` is `/\.(test|spec)\.tsx?$/`, so the production filter classes
`vitest.config.ts` — and `eslint.config.ts`, `playwright.config.ts`, and every
other config-as-TypeScript file a modern greenfield repo has — as mutable
source. Observed: four `stryker/no-coverage` violations on `vitest.config.ts`
in the run above. They are unfixable by construction (no test covers a config
literal), so the fixer is handed work it cannot honestly do, and the honest
resolutions left are a sanctioned suppression or a stryker `mutate` exclusion
the adopter has to know to write. The seed should exclude `*.config.{ts,js,mjs}`
at the root, or the production filter should.

**4. The skipped-analyzer warning fired at the wrong rung — fixed.**
`silentlySkippedAnalyzers` lives in `scaffold/plan.ts`, so it is printed by
`init --plan`/`--apply` and nowhere else. `verify` — the command the guidance
names as _the exit criterion_ ("this is the exit criterion. Not 'files
written' — green") — prints `clean (0 violations)` with no mention that three
analyzers were skipped. Measured: with eslint and typescript declared but knip,
dependency-cruiser and stryker absent, `verify` reported clean while running
two of five analyzers. The PR #30 fix put the warning where the adopter first
sees it; it belongs where they _check_, on every rung, because that is where a
green run is interpreted as a guarantee.

**5. `analyzers: {}` was the same seed/guidance mismatch `enforcement` just
was — resolved in the documentation.** A bare `init --apply` seeds an empty analyzer block, which makes every
analyzer `auto`. `adopting-guardrails` step 3 says the opposite: "`eslint` and
`tsc` … Default them `required`; a repo that can't lint or type-check itself
has no gate worth having." And because `guardrails.config.json` is SEED-ONCE,
the copy-pasteable quickstart's choice is the one the repo keeps unless someone
hand-edits it — exactly the shape of the `warn` finding fixed in `f33f0b2`. The
consequence is narrower than `warn`'s (a _declared_ provider that goes missing
still errors), but it is the same failure direction: the seed fails quiet where
the documentation says fail loud.

**6. `git commit --no-verify` was an unguarded bypass on the Claude channel —
fixed.**
The design names it as the deliberate human escape hatch, and Copilot's
`preToolUse` `bash` matcher closes it there — `GIT_WRITE` matches
`git commit|push` before the command runs, `--no-verify` included. The
scaffolded `.claude/settings.json` has no `Bash` PreToolUse entry at all (only
`Read|Edit|Write` → `scope-check`), and nothing in `AGENTS.md`, the guidance
docs, or the fixer agents mentions `--no-verify`. In a repo with a human that
is fine — the bypass is theirs. In a repo where the agent is the only
developer, the safety argument has no holder: a wedged agent reaching for
`--no-verify` meets no hook, no instruction, and no local check, and CI is the
only remaining net — which a solo greenfield repo may not have wired to a
remote at all. The cheap half is one line in the never-weaken block; the
thorough half is scaffolding the `Bash` matcher Copilot already has.

**7. knip was missing from the "configs `init` does not own" list, and had no
seed — fixed.** Step 5
enumerates `eslint.config.js`, `tsconfig.json`, dependency-cruiser rules, the
stryker runner, and a validator library. It never names `knip.json`, and `init`
does not seed one — unlike dependency-cruiser and stryker, which both get
starter configs. A greenfield repo's first `verify` with knip enabled therefore
reports its only module as `knip/files` "Unused file" (nothing imports it yet)
and its test runner as an unused devDependency (no tests yet), which reads as
"the pack is broken" rather than "knip needs an `entry`". Measured: three
findings, all on-ramp artifacts, before a line of product code existed.

**8. The exit criterion is unreachable at the moment of adoption.** Points 1,
2, 3, and 7 compound into the finding that matters most for a repo an agent
adopts on its own: `adopting-guardrails` ends at "green `verify`", and a
greenfield repo with the recommended analyzer set cannot get there without
authoring a knip config, swapping the stryker runner, _not_ setting the stryker
thresholds the same document recommends, and excluding its own config files
from mutation. That is a sequence of four judgement calls, three of which the
shipped guidance either omits or actively misdirects. The pack works — every
mechanism was proven above — but the on-ramp assumes a reader who already knows
where the potholes are.

**Unchanged from the second adoption.** No release exists; the documented
install URL still returns 404 (verified). This remains the one blocker no code
change clears.

**Not a defect, worth recording.** `npm i -D typescript typescript-eslint` in a
single command now resolves TypeScript down to `6.0.3` on its own, so the
worked example's headline hazard ("`npm i -D typescript` installs a major no
released typescript-eslint accepts") bites only on the separate-install order.
The rule stands; the framing overstates how easily it is hit on current npm.

### How the third-adoption findings were resolved

Findings 1–4, 6 and 7 above are fixed in code; finding 5 was resolved the other
way, in the documentation, because the seed is defensible and the sentence that
contradicted it was not. Each fix is pinned by tests written before it.

- **1 — the stryker exit code is no longer the completion signal.** `runStryker`
  now decides on the REPORT, which `removeFile` guarantees is this run's or
  nothing: a parseable report means findings whatever the exit code was, so a
  `break` threshold reports mutants instead of replacing them with one opaque
  `analyzer-failed`. Measured on the same vacuous test that produced the
  original finding: 12 violations with `thresholds.break: 80` set, where before
  there was one. Closing this also closed a fail-open on the other side — a
  readable file at the report path used to go straight to `parseStrykerJson`,
  which answers `[]` for anything it cannot understand, so a wrong-shaped report
  read as a clean mutation gate. "Parses as a report" is the test now, not
  "exists".
- **2 — zero mutants is clean, not a crash.** Narrow and fail-closed: only an
  explicit `0 mutant(s)` reading from stryker's instrumenter banner buys it,
  because a suite that genuinely cannot run reports the identical
  `No tests were executed`. That banner is hardcoded upstream prose, so it is
  covered by a live drift guard (`test/drift/stryker-banner.test.ts`) in the
  same spirit as the knip issue types and eslint rule ids — a stryker release
  that reworks the line fails the build instead of silently reverting the fix.
  Verified end to end: a change touching only an interface file, and one
  touching only a barrel of re-exports, both report clean.
- **3 — `*.config.*ts` is excluded from mutation only.** `isConfigFile` in
  `verify/git.ts`; eslint and tsc still check those files, which is where their
  real defects surface.
- **4 — `runVerify` returns `skippedAnalyzers`.** Returned rather than
  recomputed by each caller: `runVerify` already resolved the declared set to
  decide what to run, and two readings of one manifest is how a warning drifts
  out of step with the run it describes. `verify` and `gate --mode=commit/push/ci`
  both print it. The `pretooluse` gate deliberately does not — it allows
  silently on every non-committing shell command, and a warning there would fire
  on all of them.
- **5 — the guidance now matches the seed.** Step 3 said "default them
  `required`" while a bare `init --apply` seeds `{}`. Since
  `guardrails.config.json` is SEED-ONCE, taking the doc literally on a repo that
  has not installed eslint yet would permanently seed a config whose first
  `verify` cannot pass — the reverse of the `warn` mistake, and equally hard to
  undo. The doc now says what is actually true: `auto` covers the
  declared-but-broken case, `required` closes the never-declared one, and the
  time to mark it is after the tool is installed. Finding 4 is what makes that
  safe to say — the gap now announces itself on every run instead of hiding.
- **6 — the Claude channel gets the Bash gate Copilot has had since Phase B.**
  A `Bash` PreToolUse matcher running `gate --mode=pretooluse`, which
  self-filters on the `git commit|push` command shape, so `--no-verify` skips
  the git hook and meets the gate anyway. The never-weaken block in every host's
  always-loaded instruction file now names the flag too. Both halves matter: the
  hook is the enforcement, and the instruction is what stops an agent spending a
  turn discovering it. Verified: a dirty tree denies, an unrelated shell command
  and a clean tree both pass silently.
- **7 — `knip.json` is seeded.** knip was the one recommended analyzer with no
  starter config and the one whose defaults hurt a greenfield repo most, because
  with no `entry` it reports the project's first module as dead. `plan.ts`'s
  `SEED_ONCE_PATHS` is a second hand-written copy of the seeded paths, and a
  path missing from it classifies as OWNED — where `--force` would overwrite a
  consumer's edited config — so a test now holds the two lists together.
  Measured: the same greenfield repo that reported three knip findings before
  (its only module "unused", its test runner an unused devDependency, plus the
  stryker-runner entry) reports none.

**The exit criterion is reachable now, and that was the point.** The same
end-to-end script — bare repo, packed tarball, `init`, author `tsconfig.json`
and `eslint.config.js`, install the whole recommended analyzer set — now ends
with `verify` reporting six real surviving mutants in the one function the repo
contains, and nothing else. Every finding is about the code. Before, five of the
findings were artifacts of the scaffold and one analyzer was reporting
`analyzer-failed` on its own seed.

**From review of the fix itself: the Bash gate had to learn where a command
starts.** Extending `gate --mode=pretooluse` to Claude Code moved `GIT_WRITE`
from Copilot's occasional shell calls onto the main agent's highest-frequency
tool, and the pattern matched `git commit` anywhere in the command string —
quoted prose included. Measured on this repository: `echo remember to git commit
later` ran the whole branch-scoped commit gate, stryker and all, in **1m43s**;
a Bash call naming no git write returned in 0.03s. Anchoring the match to a
command position (start of string, or past a separator) took the same input back
to 0.03s while every real position — `&&`, `;`, `||`, a newline, a subshell —
still gates, `--no-verify` included.

Two things worth keeping from how that went. The pattern is a command-POSITION
test and deliberately not a shell parser: `FOO=1 git commit` and
`xargs git commit` are misses, which is the direction the pre-existing
`git -C <path> commit` note already accepts, and for the same reason — neither
skips the git hooks, so the git-native floor still catches them. And the first
anchored pattern put `\n` in the separator class with `\s*` behind it, so one
input had two readings; this repo's own lint caught the super-linear
backtracking before it landed. Disjoint classes (`\n` in the separator, `[ \t]*`
in the padding) leave exactly one way to match.

**Left as a known cost, not fixed here.** On a real `git commit` the gate now
runs twice: once at `preToolUse` and again in `.githooks/pre-commit`, at a wider
scope the first time (`preToolUse` does not pass `changedScope`, so it defaults
to `branch` while the hook uses `staged`). That is defensible as
defence-in-depth and is exactly what the Copilot channel already does, and
commits are rare next to Bash calls — which is why the false-positive path was
the one worth fixing now. The narrower design, if the duplication proves
annoying: on Claude Code the git hooks are installed, so the only thing
`preToolUse` adds over them is catching a command that SKIPS them — gate on the
bypass (`--no-verify`, a `core.hooksPath` change) rather than on every commit,
and leave the broad behaviour to Copilot, whose cloud surface has no reliable
git-hook floor. Not taken here because a consumer sitting on a foreign
`core.hooksPath` (documented, warned, but real) would lose a net they currently
have.

**Unchanged.** No release exists; the documented install URL still 404s. That
remains the one blocker no code change clears.

### Findings: a fourth greenfield adoption, on the stack consumers install

Run on 2026-09-05 from the packed tarball into a bare `git init` + `npm init -y`
repo, then carried further than the third: the recommended analyzer set
installed at the versions **npm resolves today**, rather than the ones this
repository happens to pin. That difference is the whole finding.

**What worked, stated first.** Every PR #30–#34 fix held out of the tarball.
The created-from-scratch `.gitignore` carries `node_modules/`; the seed is
`enforcement: "block"`; the commit gate blocked a `TS2322` on the unborn branch
and passed once it was removed; the Stop ladder ran fast → fast → thorough
(with the recurrence correction attached on the third turn) → full dump →
release across five invocations; `git commit --no-verify` was denied by the
Bash gate while an unrelated command and a prose mention both passed in 0.03s;
and the skipped-analyzer warning fired at the `verify` rung, where the guidance
names the exit criterion. `init --plan` → `--apply` → `install-hooks` through
`prepare` all behaved.

**1. The mutation gate is broken on the current stack, and inverted — fixed as
far as we can fix it.** `@stryker-mutator/vitest-runner` reports **every covered
mutant as `Survived`** on vitest 5. Measured on one `tier(spend)` function whose
tests assert both sides of every boundary:

| stack                                        | result          |
| -------------------------------------------- | --------------- |
| stryker 10 + vitest-runner 10 + **vitest 4** | 12 Killed       |
| stryker 10 + vitest-runner 10 + **vitest 5** | **12 Survived** |
| stryker 9 + vitest-runner 9 + vitest 4       | 12 Killed       |

Stryker 10 is fine; vitest 5 is the breaking variable. A probe test that
appended to a log on every execution ran **once** — the dry run — and never
again, under `coverageAnalysis: "off"` with 13 mutants: the mutant runs execute
no tests at all. No configuration works around it (all six combinations of
`coverageAnalysis` ∈ {`all`, `perTest`, `off`} × `vitest.related` ∈ {default,
`false`} report 12/12 Survived).

The cause is upstream and known:
[stryker-js#6210](https://github.com/stryker-mutator/stryker-js/issues/6210),
filed 2026-09-04 — vitest 5 changed `testNamePattern` to join the name chain
with `' > '`, and the runner still builds its per-test filter with a space join,
so the filter selects nothing.

This is the worst shape a guardrail failure can take. It does not miss
violations, it **manufactures** them: the fixer is handed twelve mutants no test
can kill, the ladder exhausts, and the two exits an agent can actually reach —
a sanctioned suppression, or `analyzers.stryker: "off"` — are both forbidden by
the scaffolded `AGENTS.md`. The guardrail ends up teaching the agent to disable
the guardrail.

We cannot fix the runner. We can stop it lying, and the report carries an
exactly discriminating signal:

|                                           | `coveredBy` | `testsCompleted` |
| ----------------------------------------- | ----------- | ---------------- |
| genuine survivor (vitest 4, vacuous test) | non-empty   | `1` — all 9      |
| broken runner (vitest 5)                  | non-empty   | `0` — all 12     |

A mutant reported `Survived` with covering tests and zero test executions is not
evidence of survival; it is a run that never happened. `unrunSurvivedMutants`
recognises it and `runStryker` raises one `guardrails/analyzer-failed` naming
the count, instead of a storm of false `stryker/survived`. Upstream proposes the
same invariant for itself in
[#6146](https://github.com/stryker-mutator/stryker-js/issues/6146) (unmerged
since July), and the same runner has three more open false-survivor bugs
([#6150](https://github.com/stryker-mutator/stryker-js/issues/6150),
[#6179](https://github.com/stryker-mutator/stryker-js/issues/6179),
[#6209](https://github.com/stryker-mutator/stryker-js/issues/6209)) — so the
guard stays after #6210 is fixed. `vitest` is pinned to `^4` here and in the
guidance; unpinning is tracked in **issue #35**.

**Unpinned 2026-12-14 (#273).** #6210 was fixed in
`@stryker-mutator/vitest-runner` 10.1.1 (stryker-js#6214, merged
2026-10-23). This repo moved to vitest 5.1.2 on stryker 10.1.1; the runner
guard passed unchanged, and a by-hand run of its fixture gave 14 Killed. The
guidance now asks for the runner at `^10.1.1` on vitest 5 instead of a vitest
pin. One vitest 5 bug remains in 10.1.1: at `debug` log level the runner
`JSON.stringify`-s a circular vitest config and crashes before any test
(stryker-js#6272, fix PR #6261 open). It broke `stryker-timeout.test.ts`,
which read restarts from the debug log; that guard now counts runner
processes instead. The same upgrade added `test/drift/vitest-report.test.ts`,
the live guard #338's vitest report reader lacked.

**2. Dogfooding was validating a stack no adopter gets — fixed.** This is the
finding behind the finding, and the reason #6210 reached a release candidate
unnoticed:

|            | this repo (before) | greenfield today |
| ---------- | ------------------ | ---------------- |
| vitest     | 4.1.10             | **5.0.0**        |
| stryker    | 9.6.1              | **10.0.0**       |
| eslint     | 9.39               | **10.10**        |
| typescript | 5.9                | **6.0**          |

The trust argument for this project is "we run it on ourselves." It did not
reach the versions a consumer installs. Everything except vitest is now current
— eslint 10, unicorn 74, sonarjs 4.2, typescript-eslint 8.69, knip 6.34,
dependency-cruiser 18.2, stryker 10, TypeScript 6 — and TypeScript 6 needed
tsup's dts pass replaced with `tsc --emitDeclarationOnly`, because tsup 8.5.1
(the latest) cannot parse it.

**And the mechanism that was missing.** `CLAUDE.md`'s tool-upgrade rule watches
two id-shaped drifts — a renamed rule-id, a changed suppression syntax — and the
drift-guard mechanises the existence half of both. Neither can see the third
failure mode: **an analyzer that still runs, still exits 0, and still reports —
wrongly.** `test/drift/stryker-runner.test.ts` now runs real stryker through the
vitest runner over code whose tests kill every mutant, and asserts kills come
back. Verified both ways: passes on vitest 4, fails on vitest 5 with 14 unrun
survivors. It is the only test in the suite that would have failed on a
`vitest@5` bump.

**3. The seed-ordering trap — fixed with a pointer, not a rewrite.**
`seedOnceEntries` gates the three analyzer configs on the provider already being
declared, so a bare greenfield `init --apply` — the README quickstart, i.e. the
default path — writes no `knip.json`, `stryker.conf.json` or
`.dependency-cruiser.cjs`. Install the analyzers next and the first `verify`
reports `analyzer-failed` for dependency-cruiser carrying upstream's own advice:
`npx dependency-cruiser --init`, which writes a different config than the seed.

The gating is right (a seed-once file written for a tool nobody asked for is one
`init` can never clean up); the pointer was missing. `silentSkipWarning` already
fires in exactly this state, from `verify` and every enforcing rung, and now
names `guardrails init --apply` as the second half of the fix.

**4. `git -c core.hooksPath=… commit` walked past the Bash gate — fixed.**
`GIT_WRITE` required `git` to be immediately followed by the subcommand, so
every global option in between was a miss. `git -C <path> commit` was a
documented, accepted miss because the repo's hooks still run. This one is not in
that class: it **defeats** the hook floor, and it is the exact bypass the
scaffolded `AGENTS.md` forbids by name — an instruction naming a bypass the hook
cannot see is worse than no instruction. The matcher learned git's global
options (`-c`/`-C` take a separate value token; everything else is one token),
stayed a command-position test rather than a shell parser, and prose still
returns in 0.03s.

**5. `reports/stryker-incremental.json` was committed by the first
`git add -A` — fixed.** Stryker's `incrementalFile` default is not under
`reports/mutation/`, which is all the seeded block covered. **Not a gate
fail-open**, which an earlier draft of this note got wrong: `runStryker` deletes
that file before every run, so guardrails' own invocation is always a fresh one.
What it cost was a committed cache that churns on every run, and stale verdicts
for anyone running `npx stryker run` by hand.

**Three more, surfaced by running the upgraded gate on ourselves.**

- **ESLint 10 resolves config files per directory**, so it walked into the 11
  nested `.claude/worktrees/` and loaded _their_ `eslint.config.js` — one of
  which named a rule id this upgrade renamed, failing the whole run with a
  schema error pointing at a file that is not this checkout's. The same
  untracked-but-not-ignored class as the nested-worktree finding above, on a new
  surface; worktrees and `.stryker-tmp` are now in eslint's ignore list.
- **The drift guards cannot run inside our own mutation run.** ESLint 10 +
  typescript-eslint's project service use worker threads that die in a stryker
  worker (`Cannot destructure property 'mod' of 'threads.workerData'`), and the
  new runner guard nests a vitest in a vitest. Either aborts stryker's dry run,
  which the gate then reports as `analyzer-failed` — a broken mutation gate
  caused by tests with nothing to say about mutants. Both now stand down there,
  sharing one documented rule, and still run everywhere else.
- **Test-directory helpers and executable entries were mutated as production
  code.** `isTestFile` matched only `*.test.ts`/`*.spec.ts`, so a helper module
  a test imports was classed production and reported `no-coverage`; it now also
  counts any file under a `test`/`tests`/`__tests__` directory, matching whole
  segments so `src/testing/latest.ts` stays production. And a file whose first
  line is a `#!` shebang is run as a program, never imported, so every mutant in
  it is `no-coverage` by construction — `guardrails-core/src/cli.ts` produced 14
  of them. Excluded from mutation only, exactly as `isConfigFile` already is;
  eslint and tsc still check both.

**A ReDoS in the fix itself, caught in review — and the lint hole that let it
through.** Extending `GIT_WRITE` with git's global options introduced
`(?:-[cC][ \t]+[^ \t]+|-[^ \t]+))*`, whose two alternatives can tile the same
token run two ways (`-c -c` as one flag-plus-value, or as two flags). That is
`(a|aa)*`: Fibonacci(k) equivalent partitions, all of which a failing match must
exhaust. Measured on the merged pattern before the fix — 0.5ms at 20 tokens,
2.9ms at 24, **5.69s at 40, 51s at 64** — on `input.command` from the Bash
PreToolUse hook, the agent's highest-frequency tool. A long enough command
would have hung the session, which is the same denial-of-service the anchoring
fix in the third adoption was meant to end.

Requiring a `-c` VALUE to start with a non-`-` character leaves exactly one
parse and makes the run linear: 0.02ms at n=1000.

The finding that outlasts the bug is **why the linter did not catch it**. This
repo's own `sonarjs` rejected the previous super-linear pattern before it
landed; this one got past because the literal had been split into `String.raw`
fragments to get it under `sonarjs/regex-complexity`'s ceiling — and a pattern
assembled at runtime is invisible to static analysis. Satisfying the complexity
rule removed the pattern from the rule's own view. Pinned by an adversarial
TIMING test instead, because the property is "no exponential path exists",
which no example input can state.

**Left for the roadmap.**

- **The knip/`command`-runner catch-22 is now unsatisfiable.** With
  `testRunner: "command"`, knip reports `@stryker-mutator/command-runner` as an
  unlisted dependency — and on stryker 10 that package **does not exist** (404;
  it is bundled into core). The documented resolution, swapping in the framework
  runner, is what §6.4's vitest pin makes safe again. Revisit if the seed's
  default runner changes.
- **No release exists**, so every documented install URL still 404s. Unchanged
  across four adoptions; still the one blocker no code change clears.

**Verified from the tarball, after the fixes.** The same end-to-end script was
re-run on a bare repo against the packed tarball built from this branch, with
the analyzer set at the versions the corrected guidance now pins:

- `init --apply` on the bare repo named `guardrails init --apply` as the second
  half of the fix in its skipped-analyzer warning, and the re-run after
  installing the analyzers seeded all three configs.
- **The exit criterion is reachable in one pass.** Author `tsconfig.json` and
  `eslint.config.js`, swap in the framework runner as step 5 says, and `verify`
  goes green — no knip catch-22, no `analyzer-failed`, no hand-editing. The
  first commit gated correctly on the unborn branch under `enforcement: block`.
- **The mutation gate reports honestly on both sides.** A vacuous
  `expect(tier(200)).toBeTypeOf('string')` produced 11 real mutation findings;
  strengthening the test cleared them.
- **And the guard does its job on the stack that breaks.** Raising the same
  repo to vitest 5 turned what would have been **17 false `stryker/survived`
  violations sent to the fixer** into one `guardrails/analyzer-failed` naming
  the cause and the upstream issue. Dropping back to vitest 4 returns it to
  clean, same code and same tests.
- `git -c core.hooksPath=/dev/null commit` is denied on a dirty tree; an
  unrelated shell command still passes silently; and
  `reports/stryker-incremental.json` is ignored.

### Findings: a fifth adoption, on a real Vite react-ts app

Run on 2026-09-05 against `main` at `2579091`, from the packed tarball, into a
`npm create vite@latest -- --template react-ts` scaffold. Adoptions one through
four all ran against bare `npm init -y` repos; this is the first against a
framework scaffold, which matters because the stated first consumer is a
greenfield web application. The difference is the whole finding: everything the
pack does, it did — and the on-ramp still assumes the adopter's code is a
`.ts` module, not a component tree.

**What worked, stated first.** The solution-style tsconfig is genuinely checked:
Vite's root `tsconfig.json` is `files: []` plus two references, and neither
referenced project sets `composite`, yet a `TS2322` injected into `src/App.tsx`
came back as three violations rather than a clean run. `init --plan` →
`--apply` → install the analyzers → `--apply` again seeded all three analyzer
configs, with the skipped-analyzer warning naming `guardrails init --apply` as
the second half of the fix at every rung. `enforcement: "block"` seeded;
`install-hooks` set `core.hooksPath` through `prepare`; the first commit on the
unborn branch blocked on real violations and passed once they were cleared. The
Stop gate emitted the terse pointer against a session-keyed manifest carrying
six violations — eslint and tsc only, with the commit-rung analyzers correctly
absent from it. `verify` took ~8s on a three-file app.

**And knip's seed is clean on a Vite layout, for a reason worth recording.** The
seeded `entry` guesses `src/index.ts`/`src/main.ts`, and this template has
neither — its entry is `index.html` → `src/main.tsx`. It reports nothing anyway,
because knip's own Vite plugin resolves the HTML entry. The seed's guesses being
wrong cost nothing here; that is luck holding rather than design working, and it
will not hold for a framework knip has no plugin for.

**1. `stryker.conf.json`'s `mutate` is silently overridden.** `runStryker` passes
`--mutate <changed production files>` on the command line, and a CLI `--mutate`
takes precedence over the config file's. Measured: set
`"mutate": ["src/**/*.ts", "!src/main.tsx", "!src/App.tsx"]`, re-ran `verify`,
and all five `stryker/no-coverage` violations came back unchanged. This is
documented nowhere, and both `adopting-guardrails` step 5 and `docs/adoption.md`
discuss `stryker.conf.json` as a file the adopter owns and tunes — which is true
of every key in it except the one that decides what gets mutated.

**2. A React app has no way to defer mutation coverage, because all three exits
are closed.** The template's own `App.tsx` and `main.tsx` produce five
`stryker/no-coverage` violations on the first `verify` with the recommended
analyzer set. The exits an agent can reach:

| exit                       | status                                                          |
| -------------------------- | --------------------------------------------------------------- |
| a `mutate` exclusion       | ignored — finding 1                                             |
| `// Stryker disable`       | a diff-auditor `mutation-suppress` signature → needs a sanction |
| `analyzers.stryker: "off"` | forbidden by the scaffolded `AGENTS.md`'s never-weaken block    |

So adoption on a React repo requires jsdom, `@testing-library/react`, and
component tests **before the first commit**. That is reachable — this run got
there — but it is named nowhere, and the guidance's worked example is verified
against the Vite template's dependency graph rather than its code.

**3. The React entry point is the file that most resembles the shebang case.**
`src/main.tsx` calls `createRoot(...).render(...)` at module top level, so it is
run by the bundler and never imported by a test. Killing its mutants took `act()`
from `@testing-library/react`, a dynamic `import()` inside it, `vi.resetModules()`
in an `afterEach`, and a second test asserting the missing-`#root` throw — three
iterations to get right. That is exactly the argument `excludeExecutableEntries`
already makes for `#!` files and `isConfigFile` makes for `*.config.ts`. Worth
deciding deliberately: either a framework entry point joins that set, or the
answer is the exclusion knob finding 1 shows does not currently exist.

**4. Two guardrails pushed opposite directions on one line.**
`@typescript-eslint/no-non-null-assertion` rejects the template's
`document.getElementById('root')!`. Fixing it the way the rule intends — a null
guard and a throw — took `src/main.tsx` from **one** unkillable mutant to
**six** (`BooleanLiteral`, two `ConditionalExpression`, `StringLiteral`,
`CallExpression`). The lint fix is correct; it simply manufactures mutation debt
in the file least able to pay it. Recorded as a shape rather than a bug: any
eslint rule whose remedy adds a branch will do this in an untested file, and the
mutation rung will always charge for it.

**5. `eslint/parse-error` on `vitest.config.ts` is structurally unfixable by the
fixer.** The template's `tsconfig.node.json` includes only `vite.config.ts`, so a
hand-written `vitest.config.ts` falls outside the project service and
typescript-eslint's typed rules refuse the file. The fix lives in
`tsconfig.node.json` — a file not in the manifest — so the scope-lock denies it.
This is the roadmap's "Fixer edit-scope: cross-file fixes" item firing on the
**default** Vite layout rather than on an edge case, which raises its priority.
The violation also carries no `line`, the same contract gap as two findings on
one line, in its other direction.

**6. The recommended lint stack fights React's conventions.**
`unicorn/filename-case` demands `App.tsx` → `app.tsx` — a case-only rename, which
the fixer cannot perform at all (its tools are `Read`/`Edit`/`Write`, with no
rename) and which is awkward on a case-insensitive APFS volume — and
`unicorn/default-export-style` fights the component idiom. Step 5 already says to
match the repo's actual code "(React vs. Node)"; it should name these two
specifically, because the worked-example table recommends unicorn and the
template trips both on the first run.

**The exit criterion is reachable, and that is the headline.** `verify` went
green and the first commit landed under `enforcement: "block"`. It took six
interventions, of which the guidance names two:

| #   | intervention                                                     | named?         |
| --- | ---------------------------------------------------------------- | -------------- |
| 1   | author `eslint.config.js`                                        | yes, step 5    |
| 2   | swap the stryker runner for `vitest`, pin `vitest` to `^4`       | yes, step 5    |
| 3   | relax `unicorn/filename-case` + `default-export-style` for React | no — finding 6 |
| 4   | add `vitest.config.ts` to `tsconfig.node.json`'s `include`       | no — finding 5 |
| 5   | fix the template's own `App.tsx`/`main.tsx` lint findings        | no — finding 4 |
| 6   | install jsdom + testing-library and cover every `.tsx`           | no — finding 2 |

**Left for the roadmap.**

- **A mutation exclusion knob, or entry-point detection.** Findings 1, 2 and 3
  are one decision. The cheapest honest version is documenting that `mutate` is
  overridden; the useful version is a `mutationExclude` in
  `guardrails.config.json` that feeds the `--mutate` computation, so the adopter
  has the lever the config file appears to give them and does not.
- **A React/`.tsx` section in `adopting-guardrails`.** Findings 2, 3 and 6, plus
  the `main.tsx` entry-point test pattern, which took three attempts to write and
  will take every adopter the same three.
- **Cross-file fixes move up.** Finding 5 makes the scope-lock's known limit a
  default-layout problem rather than a hypothetical one.

**Released.** `v0.1.0` was tagged from `2579091` and the workflow published
`guardrails-core-0.1.0.tgz` (226,509 bytes, byte-identical to the audited local
pack). The documented install URL was then exercised for real — installed into a
throwaway repo and `init --plan` run out of it. **The "no release exists" line
carried across all four previous adoptions is closed.**

**One release-path wart, found cutting it.** `release.yml` lists
`workflow_dispatch` alongside the tag trigger, but the version guard compares
`GITHUB_REF_NAME` against the packaged version — so a dispatch from a branch
fails with `tag main does not match guardrails-core version 0.1.0`, which reads
like a version mismatch rather than "this trigger cannot work here". Either drop
`workflow_dispatch` or have the guard say which trigger it needs.

## Duplication: the `dupes` analyzer (issue #40), and what it found on us

Shipped. `eslint-plugin-sonarjs` ships `sonarjs/no-identical-functions`, which
reads as copy-paste coverage and structurally is not — **ESLint is per-file**, so
a rule holds no cross-file state and two identical functions in two files are
invisible to it. Nothing else in the pack covered duplication.

**Tool: `fallow dupes`, not jscpd.** Issue #40 opened on jscpd and its own
research moved off it; measurement against this repo made the case stronger than
the issue argued. `fallow` was already a devDependency here (driving
`check:graph`); it is MIT; `fallow/code-duplication` is `"license": "free"` in
its published `issue-registry.json`; the JSON envelope is versioned
(`schema_version: 7`); analysis runs in ~20 ms; and `--changed-since` already
implements the exact diff-scoping the issue asks for. jscpd would have added a
dependency plus the v4/v5 tokenizer trap #40 documents. Design in
`docs/superpowers/specs/2026-09-07-dupes-analyzer-design.md`.

Two decisions worth restating here, both made from a measurement:

- **Diff scoping happens in the adapter, not via `--changed-since`.** The flag
  was verified to do the right thing (whole-tree discovery, report only groups
  touching the diff, both sides reported when one side changed). It is still not
  what we call, because `verify` has TWO change sets — `staged` at the commit
  rung, `branch` elsewhere — and the flag can only express the branch one.
- **No duplication threshold.** `stats.duplication_percentage` is computed over
  the SCOPED file set under a diff-scoped run — measured at 71.4% on a two-file
  fixture. It is not a project metric there, so it cannot gate one. One
  violation per clone instance instead.

`dupes` is also the first analyzer with a non-`auto` default (`DEFAULT_MODES` in
`analyzer-policy.ts`). A clone detector's noise sources are repo-specific, so an
unconfigured run reports rhyming code; and an `auto` default would have put every
existing consumer into `silentlySkippedAnalyzers`, nagging them to install a tool
they never asked for.

### Finding 1: it flagged its own author, and we fixed what it found

Run against this repository at the values we seed (`semantic`, `minTokens: 50`),
the analyzer reported **12 clone groups on its first run** — two of them in code
this very change was adding. The substantive class was the analyzer boilerplate
itself, invisible to review because each copy sits under its own long docstring:

| group                                      | what                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `eslint-adapter:44 ↔ fallow-adapter:148`   | the new adapter was the **5th copy** of the `try/JSON.parse/catch` + shape-guard preamble |
| `depcruise-adapter:121 ↔ knip-adapter:125` | the same preamble, pre-existing                                                           |
| `eslint-adapter:26 ↔ knip-adapter:70`      | `isResultArray` against `isEntryArray` — the same array-of-records guard                  |
| `index.ts:433 ↔ index.ts:472`              | `runDepcruise` against the new `runDupes`                                                 |

Fixed rather than tuned away, and the fixes **deleted five sanctioned
suppressions without adding one**:

- `parseJsonText` in `json-file.ts` — the repo had already solved this exact
  mutation problem once: return a WRAPPER so the catch block's mutant is
  observable instead of equivalent. Three `BlockStatement` grants (eslint, knip,
  dependency-cruiser) deleted, none added.
- `verify/report-shape.ts` (`isRecord`, `isArrayOfRecords`) — the same trick one
  level up. Inline behind a field check, `typeof x === 'object'` is a provably
  equivalent mutant, which is why three adapters each carried a grant for it.
  Called from a test, `isRecord(5)` is a plain assertion that KILLS it. Two more
  grants deleted (`eslint-adapter` ×1, `knip-adapter` ×3 occurrences).
- `runJsonAnalyzer` in `verify/index.ts` — for the three runners that fit with
  no flag. `runTsc`, `runStryker`, `runNpmPeers` and `runDupes` each differ in a
  way a parameter would paper over, so they stayed as they are: the point was to
  remove duplication, not to reach zero groups.

12 groups → 7, none of them in a file this change touches, so the analyzer is
enabled here (`"dupes": "required"`) at the values we ship rather than at a
threshold tuned to see nothing. The remaining seven are pre-existing and will
surface the first time someone touches the files they live in — which is the
designed behaviour, not a deferral.

**The lesson, stated plainly:** a five-fold duplication of the parse preamble
had survived every review of every adapter, and each new copy imported a
mutation suppression along with it. Nothing else in the pack could see it. That
is the argument for the analyzer, produced by the analyzer, on the day it landed.

### Finding 2: the diff-auditor lexes block-comment continuation lines as code

Surfaced while writing the docstring for `runJsonAnalyzer`. The Bash commit gate
blocked on:

```
guardrails-core/src/verify/index.ts:373 added skipped-test:
  * because each copy sits under its own long docstring. Only the three that fit
```

The English word **"fit"** matched the `skipped-test` signature's `f(?:it|describe)`
alternative. Isolated with a direct probe:

| added line                                            | flagged |
| ----------------------------------------------------- | ------- |
| `/* only the three that fit */`                       | no      |
| `// only the three that fit`                          | no      |
| `* only the three that fit` (inside a `/** */` block) | **yes** |

So the lexer is per-line: it handles `//` and single-line `/* */` correctly, and
treats the `*`-prefixed **continuation** lines of a block comment as code. Every
`code`-class signature is affected, not only this one — `as any` or
`@SuppressWarnings` written in prose inside a doc comment would flag the same
way.

Worked around by rewording the sentence, which is the honest fix for a false
positive (nothing was weakened). Recorded under **"Auditor soundness: text lexer
→ AST"** above, which is the roadmap item that already owns this class — this is
its first measured instance, and it argues for that item being about block-scope
tracking, not only string spans.

**Correction, from issue #43.** This finding named the block-comment lexer as
the cause, and for the instance in hand that was right — but it was the smaller
of two defects sharing one symptom, and the diagnosis stopped at the first
mechanism that explained what was in front of it. An independent adoption report
(#43, a repo using `sharp`, whose resize option is literally named `fit`) found
the other half: the `skipped-test` pattern matched `fit` as a **bare word**, with
no requirement that it be a call. Probed against the shipped auditor:

| added line                                              | flagged | fixed by                     |
| ------------------------------------------------------- | ------- | ---------------------------- |
| `.resize({ width: 200, fit: 'inside' })` — real CODE    | yes     | the pattern only             |
| `// would not fit the resized base`                     | no      | already handled by the lexer |
| `* would not fit the resized base` (block continuation) | yes     | either                       |
| `fit(`, `xit(`, `fit.each(`                             | yes     | must stay flagged            |

The distinction matters because **no amount of comment-lexing fixes the first
row** — `fit: 'inside'` is genuine code, and the reporter's workaround was to
stop using a library's documented API. That is the more serious defect, and it
was reported by someone adopting the tool rather than found by us running it on
ourselves. Fixed in #43 by requiring call syntax for the bare-identifier forms;
the block-comment limitation stays where it was, roadmapped and now documented in
`LineLex` with the over-match direction spelled out.

**The trade the fix makes, stated.** Requiring the call on the same line swaps a
broad over-match for a narrow under-match: `fit` split from its `(` across two
lines no longer matches. Raised in review of #45, then measured rather than
argued:

- It is **not a new evasion class**. Every multi-token `code`-class signature
  already behaves this way under the single-line lexer — `it.skip`, `as any` and
  `as unknown as` all evade an identical split (verified against the built
  auditor). The change moves `fit` from the single-token set, where it was
  unsplittable, into the set everything else already lives in.
- **Closing it would reintroduce #43.** The only same-line rule that catches the
  split form is "identifier at end of code" — and a prettier-formatted
  multi-line destructure puts a bare `fit,` on its own line. The fix for the
  evasion is the bug it replaced.
- The over-match blocked ordinary code with no way past it. The under-match
  needs a line break normal formatting does not produce.

Both this and the block-comment limitation want the same thing: a lexer that
tracks state across lines. That is the roadmap item, and this is now its second
concrete argument.

**A third collision, found by review rather than by us.** The call-syntax fix
above closes the NON-call collisions #43 reported — object keys, CSS values,
prose. Review of #45 found the one it cannot: `\b` is satisfied by any non-word
character, `.` included, so a member call still matched. `model.fit(xs, ys)` and
`classifier.fit(X, y)` read as focused tests — and `fit` is the conventional
name for "train this model" across the JS ML ecosystem (TensorFlow.js, ml5,
brain.js, scikit-learn ports). #43's failure mode one dependency away, and
invisible to a call-syntax requirement because a member call IS a call.

Closed with a `(?<![\w.$#])` lookbehind confining the bare-identifier half to a
genuinely unqualified identifier (`$fit(` and `this.#fit(` are somebody's
function too). The guard is on that half ONLY, and the asymmetry is
load-bearing: Playwright's focused test is itself a member expression
(`test.describe.only(...)`), caught by the dotted half, and the same lookbehind
there would have traded a false positive for a false negative on a real
focused-test API. Both entries now say so, with a test pinning it.

Probing that fix surfaced a genuine UNDER-match, left for #46:
`test.describe.serial.only(...)` and `.parallel.only(...)` are not detected,
because the dotted half requires its identifier immediately before `.only` and
there the preceding token is `serial`. Pre-existing, unrelated to #43, and it
wants a survey of modifier chains across runners rather than names added one
report at a time.

The lesson worth keeping: a plausible mechanism that fully explains the observed
instance is still not proof it is the only one. The `//`-comment case being
clean was the evidence that should have prompted a second look — the lexer
handles line comments correctly, so the pattern was never under suspicion.

### Also landed with it

- **`audit.ts` learned `fallow-ignore`** (a new `analyzer-ignore` kind). This is
  CLAUDE.md's "upgrading leveraged tools" review being done rather than skipped:
  an analyzer whose suppression syntax the auditor does not recognise is an
  analyzer a fixer can silence with a comment nobody reviews.
- **Two drift guards**, per CLAUDE.md's rule about analyzers whose value depends
  on a tool integration: an id-existence probe against fallow's own
  `issue-registry.json` (which also checks the rule has not moved behind fallow's
  paid licence — a rule that still exists but reports nothing would read as a
  clean gate), and a live runner guard that puts a renamed cross-file clone
  through real fallow **using the seeded config**, so an upgrade that makes the
  values we ship stop finding an obvious clone fails here rather than in an
  adopter's repo. Both were negative-controlled.

### Deliberately not in scope: semantic duplication (issue #41)

`fallow dupes` finds SYNTACTIC clones. The other half of #40's evidence was one
fact re-expressed in a different shape — a category list written as a zod union,
an array, and three `switch` statements — which shares no token sequence and is
invisible to any clone detector. #41 carries the mechanism (a TypeScript
compiler-API walk over canonicalised member sets, with a drift mode that flags
"you updated one of eight places that state this fact"), the measurements, the
cost, and three unresolved questions: benchmark overfit, a known unactionable
false positive (a shared array against an exhaustive switch over the same union,
where `tsc` already enforces the link), and the single-checkout scope limit.

It is a separate issue because every analyzer here is _spawn a binary, parse its
JSON_. That one has no binary, and under a `required` Stryker gate it would be
the largest analyzer in the pack while owning detection rather than parsing.

### Finding 3: the detector's token floor hides the most-duplicated function we have

Raised in review of the PR: `verify/analyzer-policy.ts` still carried its own
`isRecord`, byte-identical to the one just extracted. Checking rather than
taking the one instance at face value, the repository holds **nine** definitions
of that same one-line predicate:

`config.ts` (exported, and carrying a Stryker suppression), `state-store.ts`,
`hook-io.ts`, `workspaces.ts`, `package-root.ts`, `scaffold/record.ts`
(exported), `verify/analyzer-policy.ts`, `verify/npm-peers-adapter.ts`, and the
new `verify/report-shape.ts`.

**The `dupes` analyzer reported none of them**, and correctly so: each copy is
one statement, far under `minTokens: 50`. That floor exists to keep rhyming code
out of the report, and the cost of it is exactly this — the single most-repeated
function in the codebase is invisible. Worth stating because it bounds what the
analyzer is for: it finds duplicated _blocks_, not duplicated _ideas_, and a
short predicate copied nine times is the latter.

Only the reviewer's instance was fixed here (`analyzer-policy.ts` now imports
from `report-shape.ts`), because it is in a file this change already touches.
The remaining seven are roadmapped rather than folded in: consolidating them
crosses the `src/` ↔ `src/verify/` ↔ `src/scaffold/` layering (`report-shape.ts`
sits under `verify/`, and `scaffold/record.ts` already exports a second copy for
its own layer), it would collapse a Stryker suppression in `config.ts`, and it
needs a mutation re-measurement across eight modules. That is its own change,
and it should start by deciding where a shared JSON-shape guard actually lives.

### Known limit, stated

The changed-file set is TypeScript-only (`changedTypeScriptFiles` filters on
`isTypeScriptFile`), so a clone living entirely in `.js`/`.mjs` is found by
fallow and dropped by the scoping filter. Two of this repo's seven remaining
groups are in `scripts/sync-agents.mjs` and are invisible to the gate for that
reason. Widening the shared change set would also pull `.mjs` into stryker's
mutation target, which is a different decision.

### Finding (issue #59, reported from an adoption): `--incremental` was a no-op

`runStryker` deleted `reports/stryker-incremental.json` on the line immediately
before it passed `--incremental`. The flag only does anything when the file it
reads survives from the previous run, so every gate run was a cold full run of
the changed files and the flag's only effect was writing a file the next run
deleted. Reported by a consumer whose commit and push gates take 5–15 minutes
each (`@cloudflare/vitest-pool-workers`, ~4,500 mutants across 11 ratcheted
scopes).

The deletion was not a stray line, and the issue said so: it was the answer to
the cache-poisoning finding above. What made the pair wrong was that each half
was unconditional. Two things make an inherited cache unsafe here, and both are
decidable from the cache file itself:

1. **Foreign scope.** `--mutate` is a different set of files on every run, and
   stryker folds cached verdicts for out-of-scope files back into the report it
   writes (`incremental-differ`'s "old mutants that didn't run this time around
   aren't forgotten" branch).
2. **No per-test coverage.** `IncrementalDiffer.mutantCanBeReused` returns
   `true` unconditionally when the runner reports no coverage, so a `Survived`
   verdict is reused however the tests changed — the fixer's new test could
   never clear the mutant and the loop could never go green. Not a corner case:
   it is the `command` runner `STRYKER_SEED` ships, measured at 14 of 14
   mutants reused with the survivor intact through a test that kills it.

**Shipped:** `--incremental` is now passed on every run, so a cache is always
written for the next one, and the DELETION became conditional
(`discardUnusableIncrementalCache` → `canReuseIncrementalCache`). The cache is
kept only when every file in it is one this run mutates and at least one mutant
in it names a covering test; anything unreadable, unparseable or unproven is
deleted, as before. No new configuration surface, no new paths, and the default
`incrementalFile` location stays the one already gitignored.

**Second review finding (from the same consumer): the coverage rule checked the
wrong side.** `hasCoverage` is a property of the run about to READ the cache,
not the run that wrote it, so a repo switching from the vitest runner to
`command` would keep a coverage-rich cache and then blanket-reuse every verdict
in it — one bad gate run, landing exactly when someone is changing test
infrastructure. Fixed by deciding from the config this run will use
(`canReportPerTestCoverage`) as well as from the cache; the two answer different
questions and a repo can fail either alone.

Worth recording HOW that rule was settled, because reading stryker's source got
it wrong twice. The source suggested `coverageAnalysis: "off"` and `"all"` were
both unsafe (`TestCoverage` fills `testsByMutantId` only from
`mutantCoverage.perTest`). Measured against stryker 10, neither is: the vitest
runner writes `coveredBy` and re-runs the survivor under `off` and `all` alike.
The runner is the entire discriminator — only `command` blanket-reuses (14 of 14
mutants, survivor intact through a test that kills it). Gating on
`coverageAnalysis` would have cost consumers their reuse for a hazard that does
not occur. The rule is pinned to a live run rather than to a reading.

The optimisation's failure mode is a false survivor that no test can clear, so
it is guarded live rather than by hand-written reports:
`test/drift/stryker-incremental.test.ts` runs real stryker twice over a fixture
with one known survivor, keeps the cache between runs, and asserts that (a) a
real vitest-runner cache still satisfies the predicate — if it stops, reuse
silently switches off for everyone — and (b) the cached survivor comes back
KILLED once its covering test is strengthened. Same shape, and the same reason,
as `stryker-runner.test.ts`.

### Finding (issue #67, same adoption): the reuse rule checked production, not tests

`canReuseIncrementalCache` answers #59's question well — a cache whose FILES
fall outside this run's `--mutate` set is discarded — and that is the only
question it answers. The cache was kept whenever its file set was a subset of
this run's mutate set, **however much the test suite had changed since it was
written**. The gate's own loop is "add the test that kills the survivor, run
again", and the second run's mutate set is usually the same one file, so the
cache was judged reusable at exactly the moment its verdicts went stale.

Reported twice in one day on the consumer repo, both cleared by
`rm -f reports/stryker-incremental.json` with no other change, and once with the
gate and a hand-run `npx stryker run --mutate <same file>` disagreeing on
identical source — which is the cleanest statement of it.

The cost is not the wasted run. The gate's message is "a test executes this line
but does not assert its behavior", so a false `Survived` invites an assertion
the developer does not believe in, or an equivalence grant that is not real. On
a `break: 100` ratchet that is pressure to weaken the suite to satisfy a cache.
**A gate that is wrong in the lenient direction wastes a run; one that is wrong
in the strict direction corrodes the thing it protects.**

Stryker's `IncrementalDiffer.mutantCanBeReused` is supposed to prevent this — it
refuses a non-killed mutant once any covering test reads as `added` — and real
stryker under the vitest runner does exactly that (the drift guard proves it,
and a hand-built fixture reproducing the reported loop, production file edited
AND test strengthened in the same run, came back 100%). But that guard rests on
machinery not observable from here: a test's identity is name + file + location
(the vitest runner reports NO location, measured), `added` is decided against
the coverage THIS run measured, and the check is skipped wholesale when
`hasCoverage` is false. A multi-project vitest setup that reports per-test
coverage for some tests and not others leaves a `Survived` mutant with no
covering tests to diff — nothing reads as `added`, and the stale verdict stands.

**Shipped:** a second axis (`haveTestsChangedSinceCache`), deliberately NOT a model
of stryker's internals. The cache is discarded when any test file in this turn's
changed set is at least as new as the cache file itself — stryker writes the
cache at the end of a run, so its mtime is the "written at". `>=` rather than
`>` because a coarse clock can stamp both in the same millisecond, and the two
errors are not symmetric. An unreadable timestamp resolves to the sentinel that
makes the cache unusable — `UNREADABLE_CACHE_TIME` / `UNREADABLE_TEST_TIME`,
distinct values rather than one shared `undefined`, because a single absent
value either operand could produce made the two failure paths
indistinguishable and gave the mutation gate an equivalent mutant. A turn that
touched only production code changed no test, takes no stat at all, and keeps
the reuse #59 restored.

The other three resolutions the issue offered were weighed and not taken:
per-mutate-set `--incrementalFile` (a new cross-run path and a cache-directory
growth problem, for the scope question already answered); dropping
`--incremental` from the analyzer (reverts #59 for every consumer, to fix a
staleness this closes directly); and marking reused verdicts in the violation
text (the report does not distinguish a reused verdict from a measured one, so
there is nothing honest to mark).

**Also found while reproducing it:** the drift guard was strengthening its
fixture's test by RENAMING the `it`. With no location reported, a renamed test
is a trivially `added` one, so half two of the guard passed without ever
exercising the source-diff that has to notice an edit made in place — which is
what a fixer actually does. The fixture now keeps the name and still passes.

### Finding (issue #69, third from the same adoption): the analyzer read half the mutate array

#56 made the stryker analyzer read the `!` negations in the consumer's
`stryker.conf.json`. It never read the POSITIVE globs in the same array, so the
half it honoured was the half saying what mutation testing is _not_ for. The
analyzer's effective scope was "every changed `.ts`/`.tsx` that is not
explicitly negated" — the whole repo minus exclusions, which is not the
project's declared mutation scope.

A file no positive glob had ever covered was therefore required to reach 100%
purely because a diff touched it. Two cases from `dialed.run` on 0.3.1: a
`/*#__PURE__*/` annotation added in front of 23 `sqliteTable()` calls pulled
~200 mutants of drizzle column names into a push, on files a schema protocol
forbids hand-editing; and `e2e/support/demo.ts` produced 27 `no-coverage`
mutants for a body that executes inside the browser via Playwright's
`addInitScript`, where stryker runs vitest and no test can reach it.

**The workaround damaged the thing it borrowed from.** The only way to silence
such a file was a negation in the `mutate` array — which also removes it from
the ratchet, from `npm run mutate` and from the per-entry CI shards. After one
such edit a reviewer reading that array can no longer tell "excluded because it
cannot be tested" from "excluded because it was blocking a push". Those are
different claims, and #56's fix is what made them look identical.

**Fixed by intersecting with the declared scope**, not by adding a config
surface. `strykerMutatePositives` reads the other half of the array;
`applyMutateScope` intersects the changed set with it; the result feeds the
`--mutate` argument, the cache-reuse set, and the report filter alike. A repo
that declares no scope (no config, no `mutate` key, an unparseable config) gets
the previous behaviour unchanged — the narrowing only ever happens on a config
this could actually read.

The property the old behaviour had — noticing a file that has joined no scope —
is kept, as the non-blocking `guardrails/stryker-out-of-scope` warning rather
than as a wall of `no-coverage` violations saying something false. It is named
`guardrails/` rather than `stryker/` deliberately: `guidance.ts` and
`loose-rules.ts` both match the bare `stryker/` prefix, so a `stryker/` name
would class it loose and hand it the crushing-mutants guidance — wrong on both
counts for a file nobody is being asked to mutate.

**No glob dependency.** Stryker resolves `mutate` with `minimatch@~10.2.4`
(`config/file-matcher.js`, `{ dot: false }`, on `path.resolve`d paths). Node's
built-in `path.matchesGlob` — stable since 24.8.0, which is why `engines.node`
moved — agreed with it on every one of 12 patterns × 11 files, including
braces, extglobs, character classes, `?`, `**` spanning and stryker's own
default pattern verbatim. A `minimatch` dependency would buy parity by
construction rather than by measurement, at the cost of this package's
zero-dependency property. `test/drift/stryker-scope.test.ts` covers what that
trade leaves behind: a fixture resolved by real stryker (`--dryRunOnly
--logLevel debug`, which names the files it resolved) compared against ours.

**Noted upstream, not waited on:** stryker's `ProjectReader` already implements
exactly these semantics via `targetMutatePatterns`, which intersects target
patterns with the config's `mutate`. Only the mutation-server protocol passes
it — `stryker.js` hardcodes `targetMutatePatterns: undefined` for the CLI path.
Worth an upstream request for CLI access.

## Complexity at the commit rung: the `complexity` analyzer (#122)

Shipped. **Finding (#122):** a fix commit took `runCommitGate` to cyclomatic
18 / cognitive 16. Every commit gate passed — `sonarjs/cognitive-complexity`
uses the same limit (15) but counts differently, and did not flag it — and the
pre-push `check:graph` then failed on `fallow health`, costing a full push
cycle. fallow's health thresholds were enforced only at pre-push, which was the
"fallow only at pre-push" gap: `dupes` had brought fallow to the commit rung for
clones, but not for complexity.

The new `complexity` analyzer runs `fallow health --complexity --format json
--quiet` at commit, push and CI (provider `fallow`; shipped with default `off`
like `dupes`, now on by default where fallow is declared — see the follow-up
below; this repo sets it `required`). Plan:
`docs/superpowers/plans/2026-10-17-complexity-analyzer.md`. The decisions worth
restating:

- **No thresholds, config or paths on the command line.** fallow reads the
  adopter's own `health.maxCyclomatic`/`maxCognitive`/`ignore`, so the commit
  rung and pre-push agree by construction.
- **CRAP is dropped.** It needs fresh coverage. Measured in a fresh worktree
  with no `coverage/` directory: fallow does not skip CRAP there, it
  _estimates_ coverage (`coverage_source: "estimated"`) and reported nine
  CRAP-only findings on a tree with zero complexity findings. So `fallow health`
  exits 1 on a tree that is clean on complexity, which is why the runner uses
  `withReportCheck` ("a parseable report") rather than the violation count to
  tell findings from a crash.
- **Rule ids route loose.** `fallow/high-{cyclomatic-,cognitive-,}complexity`
  sit under the existing `fallow/` loose prefix; where to split a function is
  judgment, and the obvious mechanical fix fallow suggests is a
  `fallow-ignore-next-line complexity` suppression, which the diff-auditor
  already flags.
- **File-level diff scoping**, as for `dupes`: a touched file's pre-existing
  over-limit function is reported. Line-level scoping is a possible follow-up.

### Follow-up, not built here

- **Done: `complexity` defaults on when the repo declares fallow.** Built as a
  provider-conditional default in `analyzer-policy.ts` (`auto-if-declared`:
  `auto` where fallow is declared, `off` otherwise) rather than in `init`,
  because `guardrails.config.json` is seed-once and an `init`-only change would
  never reach existing adopters. `silentlySkippedAnalyzers` fires only for
  `auto`-and-undeclared, so the default can never nag. `dupes` stays `off`: its
  reason is noise only an adopter-written ignore list fixes, which installing
  fallow does not supply. Behaviour change for release notes: a repo that
  declares fallow with no `complexity` key now runs it; `"complexity": "off"`
  restores the old behaviour. Plan:
  `docs/superpowers/plans/2026-10-17-complexity-default-when-fallow.md`.
