# Agent Guardrails

A TypeScript guardrail pack for Claude Code, ChatGPT Codex CLI, [Google Antigravity CLI](./docs/adoption.md#antigravity-cli-activation-and-trust) (targeting 0.28.0), and a
headless GitHub Copilot channel, with Java support on the roadmap. Mechanically-fixable violations
are corrected silently; judgment-requiring violations are diverted to disk and
the main agent is handed a **terse pointer** to delegate the fix to a restricted
subagent — keeping the main agent's context clean while a session-scoped memory
tracks recurring mistakes.

This repository is the **development home** for three artifacts:

| Artifact                                    | What it is                                     | Status                            |
| ------------------------------------------- | ---------------------------------------------- | --------------------------------- |
| [`guardrails-core/`](./guardrails-core)     | npm package — all machinery, CLI `guardrails`  | **released** — install URL below  |
| [`guardrails-plugin/`](./guardrails-plugin) | thin Claude Code plugin (hooks + fixer agents) | **ships inside the core tarball** |
| per-repo footprint                          | policy + state a target repo checks in         | **`guardrails init` ships it**    |

See [`plan.md`](./plan.md) for the full design and phase breakdown, and
[`docs/adoption.md`](./docs/adoption.md) for how to adopt guardrails in
another repo — install, `init`, who owns which written file, what each
analyzer costs, and the clean-baseline prerequisite.

## Install

`guardrails-core` is delivered as a GitHub Release asset, not from npm:

```bash
npm i -D https://github.com/ddteeter/agentic-guardrails-scaffolding/releases/download/v0.27.1/guardrails-core-0.27.1.tgz
```

Each release is a pushed `v*` tag: `.github/workflows/release.yml` verifies the
tag matches `guardrails-core`'s version, runs the tarball smoke test, and
attaches the `.tgz`. Cutting one renames `guardrails-core/upgrades/unreleased.md`
to `<version>.md` and starts a fresh `unreleased.md`; the build fails on a
version with no notes. The URL above resolves once `v0.27.1` has been through that.

**What a URL dependency costs you, stated plainly:** no semver range, no dedupe,
and Dependabot will not track it. Upgrading means editing the URL by hand. This
is deliberate while the package has no external consumers — publishing to npm
later changes this line and nothing else.

**After upgrading,** have your agent read
`node_modules/guardrails-core/guidance/upgrading-guardrails.md`. A release can
make your own instructions stale: a rule it now enforces for you, a workaround
for a bug it fixed, a command nothing calls yet. Each release ships
`upgrades/<version>.md` saying what changed for an agent, which of your
instructions it supersedes, and what to wire. The skill reads every release
between your old pin and the new one, proposes the edits, and ends on a green
`guardrails verify`. Like `adopting-guardrails`, it ships in the tarball and
is never copied into your repo, because a copied version would be the one you
are upgrading from.

Installing the package does not wire anything up by itself — run
`guardrails init` to do that:

```bash
node ./node_modules/guardrails-core/dist/cli.mjs init --plan   # see what it would write; nothing touches disk
node ./node_modules/guardrails-core/dist/cli.mjs init --apply  # write it
```

(Invoked by path, not `npx` — see `docs/adoption.md` for why.)

Before choosing analyzers and an enforcement level, read
`node_modules/guardrails-core/guidance/adopting-guardrails.md`. It ships in the
tarball — readable as soon as `npm install` finishes, and deliberately not
copied into your repo — and covers the judgement calls `init` does not make for
you, including the configs (`eslint.config.js`, `tsconfig.json`) it never
writes. `init` prints this path too.

`init` is re-runnable: on a fresh repo it creates the Claude, Codex, Antigravity, and Copilot
fixer agents, `.githooks/pre-commit`, host hook configuration, and a seeded
`guardrails.config.json`; on a repo it already scaffolded, an untouched file
is upgraded in place (so is one your formatter only reformatted), and a file
you edited is reported as drifted and left
alone (pass `--force` to overwrite it anyway) — except `guardrails.config.json`
itself, which holds your policy and your sanctioned suppressions and is never
overwritten again once it exists, `--force` included. A file you own outright —
`package.json`, `.claude/settings.json`, `.gitignore` — is never replaced;
`init` merges only its own entries into whatever is already there. See
`plan.md`'s "Phase E status" for what that merge does and does not preserve.

That seeded config enforces: `enforcement` defaults to `"block"`, so the
commit, push and CI gates fail on a violation from the first run. Pass
`--enforcement=warn` if you are adopting onto an existing backlog and need the
gates to report while you clear it — but only on the run that seeds the file,
because it is never rewritten afterwards.

## The control loop (Claude Code and Codex CLI)

```
main agent finishes turn
   └─ Stop hook → guardrails gate --mode=stop
        1. verify (diff-scoped) → normalized Violation[] on disk
        2. clean?  → reset attempts, turn ends
        3. else    → tally rule-ids, bump attempt counter
        4. attempt > MAX → block once with FULL dump (stop hiding)
        5. still unfixable → release retry; commit/CI remain the backstop
        6. else          → block with TERSE pointer: "N violations at <path>.
                            Do NOT read it. Spawn the guardrail-fixer subagent."
        7. rule crossed recurrence threshold → attach a behavioral correction
        (duplicated code goes first, alone, to guardrail-refactorer; the rest wait)
   └─ main agent spawns guardrail-fixer (restricted: Read/Edit/Write, no fan-out;
        its shell runs only fixer-check, which re-runs the checks and the
        covering tests, and the read-only search/list/read)
        reads the manifest, fixes, returns one line
   └─ main agent tries to stop again → gate re-runs verify (never trusts the fixer)
        + diff-auditor rejects any suppression/cast/skip the fixer sneaked in
```

## Agents and slow work

The push gate (serialized machine-wide by the scaffolded pre-push hook) and CI
can take most of an hour. Agents should not watch them: run
`guardrails ship` — push, find or open the PR, wait for its checks, write
`.guardrails/state/ship-status.json` — with `run_in_background: true`, end the
turn, and be woken once when it exits. On Codex CLI with native queue support,
use [codex-run](./docs/adoption.md#codex-completion-notifications)
to queue a follow-up in the originating thread. On Antigravity CLI, use
`run_command` with `WaitMsBeforeAsync` set to 100 and let the CLI deliver the result.
For logs, receipts and optional timeout recovery, see [Antigravity setup](./docs/adoption.md#antigravity-cli-activation-and-trust).
On older Codex versions and
Copilot CLI, arrange a coordinator or an authorized completion trigger
before detaching the job. The
PreToolUse hook denies the foreground versions across hosts (`gh pr
checks --watch`, `gh run watch`, `kill -0`/`pgrep` wait loops, long `sleep`s)
with a message for that host; `"denyForegroundWaits": false` turns that off.
Each lane ships itself this way and fixes its own failure while it is still
active; a coordinator merges, and sends a finished lane's failure to a fresh
fixer rather than reviving it. [`docs/adoption.md`](./docs/adoption.md#agents-and-slow-work) has the
details and `CLAUDE.md` and `AGENTS.md` snippets for adopters.

## What's in Phase A

Everything is authored in strict TypeScript, compiled to pure-Node ESM
(`dist/*.mjs`), and tested with Vitest.

- **`Violation` contract** (`src/violation.ts`) — the one normalized schema every
  check funnels into.
- **Recurrence memory** (`src/state.ts`, `src/state-store.ts`) — deterministic
  session tally + cross-session recurrence, keyed `package:ruleId` in monorepos.
- **Diff-auditor** (`src/audit.ts`) — rejects newly-added
  `eslint-disable`/`@ts-ignore`/`as any`/`.skip`/`@Disabled`/`@SuppressWarnings`.
- **verify orchestrator** (`src/verify/`) — diff-scoping + eslint/tsc adapters.
  The diff base is resolved per branch — `--base <ref>`, else the pull request's
  base via `gh`, else `baseBranch` — so a stacked branch does not re-verify its
  parent's whole diff. Every fallback widens the scope; none narrows it.
- **Gate** (`src/gate-decision.ts`, `src/gate.ts`) — the clean/delegate/escalate
  engine + snapshot-based fixer audit, shared by the CC stop-gate and (Phase B)
  the Codex and Copilot commit gates.
- **CLI** (`src/cli.ts`, `src/cli-core.ts`) — `init | gate | verify | autofix |
audit | sanction | sanctions-check | install-hooks | state | report |
scope-check | session-start | session-end`.
- **Decision log** (`src/decision-log.ts`) — one appended row per gate decision
  in `.guardrails/state/decisions.jsonl`; `guardrails report` turns it into the
  delegation share, the escalation causes and the rules behind them.
- **Plugin** (`guardrails-plugin/`) — `hooks.json`, two fixer subagents, and a
  session hook whose exact-session fix-loop marker makes the scope-lock active
  only during delegation.

## Development

```bash
npm install
npm test              # vitest
npm run lint          # eslint (strict-type-checked + unicorn + sonarjs)
npm run build         # tsup → guardrails-core/dist/*.mjs
npm run test:coverage && npm run check:graph   # the pre-push gate (fallow)
```

The `guardrails verify` CLI runs against this repo itself:

```bash
node guardrails-core/dist/cli.mjs verify
```

> **Prerequisite — clean baseline.** ESLint is diff-scoped to changed files, but
> `tsc` type-checks the whole project (type errors are inherently cross-file). So
> a repo must pass `guardrails verify` **before** activating the gate; on a branch
> with pre-existing `tsc` errors, every turn would escalate on them until fixed.

knip runs at the **commit and CI rungs only** (never the per-turn Stop gate) and
is whole-graph, so — like tsc — it assumes a **knip-clean baseline**. Run
`npx knip` clean before relying on the commit gate; pre-existing dead code will
otherwise block every commit until removed.

An `analyzers` entry may also be an object carrying a cadence `rung`
(`{"stryker": {"mode": "required", "rung": "push"}}`), which replaces the rung
the built-in table gives that analyzer. Mutation testing is the case this exists
for: its cost is a fixed per-invocation overhead rather than a function of the
diff, so moving it to `push` charges once per push instead of once per commit.

`rung` is a floor: the analyzer also runs at every rung above it. The same
object may cap it with `until`, the highest rung it runs at
(`{"stryker": {"mode": "required", "rung": "push", "until": "push"}}` runs
stryker at the push gate and not at `gate --mode=ci` or `verify`). Use it only
when your CI has its own whole-scope run of that tool, such as a sharded
mutation job; the ci gate then names each capped analyzer as skipped by config
rather than letting its pass read as one that checked it. An `until` below the
floor is an error. See
[`docs/adoption.md`](./docs/adoption.md#what-each-analyzer-costs-at-which-rung).

An analyzer set to `"off"` in `guardrails.config.json`'s `analyzers` block never
runs and never reports, so a repo can adopt eslint/tsc first and add the
whole-graph analyzers (knip, dependency-cruiser, stryker) once its baseline is
clean.

`dupes` starts `off` rather than installed-means-enabled. It runs `fallow dupes`
to find **cross-file copy-paste** — the gap `eslint-plugin-sonarjs` reads as
covering and structurally cannot, since ESLint sees one file's AST at a time.
Its false positives are repo-specific (generated code, ORM schema DSLs,
framework boilerplate), so it is opt-in: set `"dupes": "required"` and tune the
`.fallowrc.jsonc` that `init` seeds. It discovers over the whole tree and
reports only clone groups touching your diff.

`complexity` is on by default where `fallow` is declared in your
`package.json`, and `off` otherwise. It runs `fallow health --complexity` at
the commit rung and reports functions over fallow's cyclomatic and cognitive
thresholds in a changed file, so a function that goes over the limit is caught
in the commit that does it rather than at pre-push. It reads the thresholds
from your own fallow config and leaves CRAP to pre-push and CI, where coverage
is fresh. Set `"complexity": "off"` to opt out, or `"required"` to make a
missing fallow block.

## Verifying the live agent loop

The headless tests prove verify → gate → delegate → audit → re-verify →
recurrence at the logic and real-`git`/real-spawn integration level. The one
thing that needs a real host session (a subagent actually being spawned)
is documented as a manual acceptance test in
[`docs/live-loop-verification.md`](./docs/live-loop-verification.md).

## Dogfooding

This repo **self-hosts** the guardrail loop on its own development: the
`scaffold-typescript-project` bootstrap tooling gave way to `guardrails` itself.
`.claude/settings.json` and `.codex/hooks.json` wire `guardrails autofix`
(PostToolUse) and `guardrails gate --mode=stop` (Stop), with generated fixer
agents in `.claude/agents/` and `.codex/agents/`; the `vitest/expect-expect`
house rule exercises the recurrence path. Codex asks for one-time repository
hook trust; inspect and approve `.codex/hooks.json` with `/hooks` in a fresh
session. Beneath that loop sits the tool-agnostic floor: this repo's
`.husky/pre-commit` runs `guardrails gate --mode=commit` on every commit;
consumer repos activate the identical check via
`git config core.hooksPath .githooks` (see `.githooks/pre-commit`). Those
hooks catch an accidental bypass early; the boundary is CI's required checks
with branch protection, and a consumer needs both (`docs/adoption.md`,
"Local hooks are an early catch, not the boundary"). See
`docs/live-loop-verification.md` to run the loop, and
`docs/superpowers/specs/2026-07-12-dogfooding-pivot-design.md` for the design.

## License

MIT
