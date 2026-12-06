# Clone fixes that remove the copy: evidence check, fixer self-check, and a refactorer — design

Status: draft for review. Issue
[#287](https://github.com/ddteeter/agentic-guardrails-scaffolding/issues/287).
Also delivers #217 / #93 (a fixer cannot run the check it is fixing) and the
"not delegable" mechanism #108 asks for. Three PRs, in the order below.

## Problem

A `fallow/code-duplication` finding goes to `guardrail-fixer-thorough`. In a
consuming repo's transcripts (2026-10-30 to 2026-12-03: 81 handoffs, 143 clone
groups) the outcome was:

| outcome                                                     | share |
| ----------------------------------------------------------- | ----- |
| reshaped: the copies no longer match, but nothing is shared | 42%   |
| unresolved or handed back                                   | 27%   |
| extracted into a new shared helper                          | 20%   |
| replaced with a call to code that already existed           | 6%    |
| suppressed, other                                           | 5%    |

Four things in the code produce this.

1. **The gate tests the match, not the copy.** Re-verify passes when fallow
   stops reporting the group. Swapping two lines does that. Nothing checks
   that a copy went away.
2. **The fixer contract forbids the honest fix.** Both fixer prompts say never
   "Delete code to make a checker (knip, PMD, etc.) go quiet". Removing a copy
   is exactly that.
   Reshaping deletes nothing, so it is the one green move the contract allows.
   (That this pushes fixers toward reshaping is an inference from the prompt
   text, not a measured fact.)
3. **The scope-lock blocks the usual home for shared code.** A fixer may edit
   only the manifest's files. The shared module is often a new file, or an
   existing one that is not itself a copy. The lock refused edits in 12 of the
   81 handoffs. It is a cause, but not the main one: most reshapes never tried
   to extract.
4. **The commit rung never hands a finding to the main agent.** `commitGate`
   always answers "spawn the fixer, commit again". The attempt ladder exists
   only at Stop, and `dupes` runs at `commit` unless a repo moves it. So "leave it, the
   similarity is accidental" (the exit the finding's own message offers, and
   #266) has no route to the developer.

Fixers also work blind: with no shell they cannot run `tsc` on a cross-file
edit (#217, #93). #228 is a clone fix that broke `tsc` this way.

## Decisions

- **Check for evidence that a copy was removed.** This applies to whoever made
  the fix: a fixer, the refactorer, or the main agent.
- **A third agent, `guardrail-refactorer`, takes clone findings.** Its contract
  differs from the fixers' on the points that matter: it must delete the copy,
  it may add code outside the manifest, it must check its work, and it reports
  what it added and where.
- **Scope outside the manifest is add-only.** The refactorer may create a
  source or test file, or insert lines into an existing one. It may not change
  or remove an existing line outside the manifest.
- **Every fixer gets one command to check its own work.** Not a shell.
- **The main agent is the fallback, not the default.** It gets a clone finding
  when a reshape is caught, when the refactorer changed nothing, or when the
  fix needs a developer's decision.

### Alternatives rejected

- **Route clone findings to the main agent.** The finding is small but the fix
  is not: reading a file it never opened, designing the abstraction, moving
  tests, then absorbing what knip and stryker say about the new module. All of
  it stays in the main context. The main agent's edits also take no file lease
  (#96), and it is the one whose commit is blocked, so it has the most reason
  to reshape.
- **Widen the existing fixers' scope.** Their contract is "the smallest edit
  that clears the finding". A restructure is the opposite brief, and one prompt
  cannot hold both.
- **Open edit scope with a denylist.** The manifest allowlist is what protects
  `eslint.config.*`, `tsconfig*.json`, `.fallowrc*` and the stryker and vitest
  configs today. A denylist fails open for every config file it does not name.
- **Create-only scope.** When the right home already exists, every extraction
  would become a new file.
- **Lock new code to the clone's package.** The lock cannot judge whether a
  place is abstract enough. It guards gate inputs and existing code; placement
  comes from the guidance doc, the architecture analyzers, and review.
- **A general shell, or a Bash allowlist, for fixers.** #93 already rejects
  both: a shell gives back everything the scope-lock took away, and an
  allowlist over a shell is a parsing problem.

## PR 1 — evidence check, honest exits, refusal log

### The clone record

When a gate blocks and the report holds clone groups, it writes a record beside
the manifest (`<manifestId>.clones.json` in the state directory):

- per group: fallow's `fingerprint` when present, `line_count`, and each
  instance's `file`, `start_line` and `end_line`;
- per instance: the file's pre-image, stored as a git blob
  (`git hash-object -w`) so a later diff has an exact "before".

The adapter keeps only `file` and `start_line` today; it needs to hand back the
kept groups as well as the violations. A group whose span cannot be read
(`end_line` and `line_count` both absent) is not recorded and gets no check.

A group already in the record is not overwritten on a later block. The
pre-image stays the original, so a reshape spread over several attempts is
still measured against the code as first reported. The record is deleted when
the gate passes.

### When the check runs

On a later firing of the same rung, for each recorded group:

| What the whole-tree report says            | Instance files changed? | Result                                      |
| ------------------------------------------ | ----------------------- | ------------------------------------------- |
| The group is still there (in scope or not) | either                  | Nothing new; the normal finding stands      |
| The group is gone                          | none changed            | Drop the group (it left for another reason) |
| The group is gone                          | at least one changed    | Run the evidence rule                       |

"Still there" means a current group covers the same files and overlaps the
recorded spans, mapped through the diff. Fingerprint equality is the fast
path. This uses fallow's raw report before diff scoping, so a group that only
left the changed-file set is not read as resolved.

### The evidence rule

For each instance, diff the pre-image blob against the current file
(`git diff -U0 <before> <after>`). An instance is **edited** when a hunk
changes or inserts lines inside its span, **deleted** when its file is gone or
its span maps to no lines, and **unchanged** otherwise.

If no instance was edited or deleted, the group left the report for another
reason (a config change, a scope change) and is dropped without a finding.

A vanished group is **resolved** when any of these holds:

1. two or more instances were edited or deleted;
2. exactly one was touched, and it was deleted;
3. exactly one was edited, and it now depends on an unchanged copy. Across
   files: the edited file gained an import from the unchanged copy's file. In
   one file: the edited span newly references the declaration that encloses
   the unchanged copy;
4. an analyzer-ignore directive was added. The diff-auditor owns that case, so
   the check stays silent.

Otherwise the gate raises **`guardrails/clone-reshaped`**: one error per
instance that still exists, `tool: 'dupes'`, `fixable: false`. The message
says that one copy was edited until the match broke while the other is
unchanged, names the spans, and gives the exits: make the same change at the
other copy, make this site call the other, delete a copy, or restore the
original and ask the developer for a sanction.

#### Why this rule: the replay

The first draft of this rule asked each copy's span to shrink by half. Replayed
over the issue's labelled history (82 groups whose before and after text could
be rebuilt cleanly from the fixer transcripts), it was wrong:

| Rule                      | Reshapes flagged (58) | Honest extractions flagged (24) | One-sided reuse flagged (7) |
| ------------------------- | --------------------- | ------------------------------- | --------------------------- |
| Each span shrinks by half | 58                    | 12                              | 4                           |
| This rule                 | 51                    | 1                               | 4                           |

- Honest extractions often do not shrink a span: a call with several
  arguments is nearly as long as what it replaced.
- 50 of the 58 reshapes edited one copy and left the other untouched. Every
  honest extraction that could be judged edited all copies.
- The 3 reshapes this rule passes edited both copies (hoisted clauses, three
  statements rewritten as one, a one-line wrapper). No measured signal
  separates them from honest extractions. 4 more could not be judged.
- The one flagged extraction is probably a replay artifact (its label says
  both sites changed). The 4 one-sided reuse flags are correct advice: one
  site now calls a helper and the other copy was left inline.
- Replay spans are rebuilt from a start line and the group's line count, so
  they are approximate; the gate gets exact spans from fallow.

### Routing `clone-reshaped`

It never goes to a fixer or the refactorer. When a manifest holds one:

- the pointer tells the main agent to read those entries and resolve them
  itself;
- the gate opens no scope-lock marker, so on Copilot and older Codex (where a
  live marker confines the whole session) the main agent can still create the
  shared module;
- other findings in the manifest wait for the next attempt. One actor at a
  time, and a restructure changes which line-level findings exist.

A repo can move `dupes` to the Stop rung (an `analyzers` rung override replaces
the floor). There, `decideGate` escalates a manifest holding a `clone-reshaped`
finding at once and charges no attempt.

**Block once, then release.** A false `clone-reshaped` has no honest exit: the
code is already fine, so there is nothing to extract and nothing to sanction.
So the finding blocks one attempt. The record marks the group as reported; if
the next firing would raise the same finding again, the gate drops the group,
raises nothing, prints that it released it, and logs the release. A false flag
costs one round and cannot stall an unattended lane. The cost: an agent that
ignores the finding gets through on the second attempt, visibly.

This is #108's mechanism, selected here by rule id. #108's own case (every
violation names a denied file) can reuse the same path; this PR does not close
it.

### Honest exits in words

- A new guidance doc, `removing-duplication`, shipped the way
  `crushing-mutants` is (skill, `docs/guardrails/` copy, and a `guidance.ts`
  entry for `fallow/code-duplication` and `guardrails/clone-reshaped`). It
  covers: how to decide whether two copies should evolve together; looking for
  an existing home both sites already import before creating one; keeping the
  dependency direction legal; moving tests with the code; and the sanction
  route for accidental similarity.
- The clone finding's message and both fixer prompts say that reshaping until
  the match breaks is not a fix, and that the gate checks for a removed copy.

### Refusal log

The scope-check hook appends one row per denial to the state directory: time,
session, kind (`scope`, `read`, `suppression`, `capability`), the path, the
reported agent type, and the rule ids in the session's open manifests.
`guardrails report` prints refusals by rule id. Today refusals are visible
only by reading transcripts, and this is the data that should pick the second
structural class.

## PR 2 — `guardrails fixer-check`

One command lets a fixer see whether its edit worked.

- **Form.** `guardrails fixer-check <manifest>`. The gate's pointer prints the
  exact command line for the manifest it names.
- **What it runs.** `tsc`, `eslint`, and the analyzers the manifest's
  violations came from, over the rung's own change set. Never stryker: it runs
  for minutes and takes the machine-wide mutation lock. It also runs PR 1's
  evidence check, because a check that only says "the match is gone" would help
  a reshape as much as an honest fix.
- **What it prints.** Violations in the manifest's files and in files the loop
  added, capped and terse, split into "still there" and "new since the
  manifest" (the delta #81 already computes).
- **What it does not do.** It writes no manifest, charges no attempt, and takes
  no lease.
- **Enforcement.** A confined caller's shell call is allowed only when the
  whole command string equals one of the lines the session's open manifests
  produce. That is string equality against a small computed set, not parsing.
  The capability-lock in `scopeCheckCommand` already denies shell to confined
  callers on Codex; it gains this one exemption. On Claude the scope-check
  matcher gains `Bash`, and the fixer agents gain the `Bash` tool.
- **Who gets it.** All three agents. This is the answer to #217 and #93 for
  the existing fixers too.

### Copilot

GitHub's hooks reference (read 2026-12-04) says a hook fired inside a subagent
carries `agentId` and `agentType`. This repo's earlier observation was that
Copilot's `preToolUse` carried neither, and the code still treats Copilot that
way: everyone in the session is confined.

The design uses the agent id without taking the docs on trust. Copilot moves to
the rule Codex already has (`isAbsenceMainThread`): a missing `agentId` means
"main thread" only after this session has shown a present one. If Copilot sends
it, the lock narrows to the fixer. If it never does, nothing narrows and the
session stays confined as today.

- Copilot's generated agents gain the `execute` tool alias. It is all or
  nothing; `tools` has no per-command form, so the repo-level `preToolUse` hook
  is the only limit. That hook already reads the command string from
  `toolArgs` for the commit gate.
- While a loop is open and identity is not yet proven, a shell call is allowed
  only if it is the `fixer-check` line. A fixer's first call is normally a read
  of its manifest, which proves identity before any shell call matters.
- **The cost if the docs are wrong:** identity is never proven, so the main
  agent's own "commit again" is denied until the loop marker expires. That is a
  visible failure, not a silent one, but it would stall Copilot sessions.
- So PR 2 is not released for Copilot until one live run
  (`docs/copilot-live-loop-verification.md`) shows `agentId` on a subagent's
  `preToolUse`, on the CLI and on the cloud agent. If it does not, the
  `execute` alias is left out of the Copilot agents and Copilot's fixers stay
  as they are.

The hook change reaches adopters through the scaffold templates, so it needs an
upgrade note.

## PR 3 — `guardrail-refactorer` and the add-only grant

### Routing

A new predicate beside `isLoose`, `isStructural(ruleId)`, is true for
`fallow/code-duplication` only. It lives in core and is not repo-configurable
yet.

When a commit-rung block holds a structural finding:

- the manifest carries the structural findings only, and the pointer names
  `config.structuralFixer` (default `guardrail-refactorer`). The other
  findings are delegated on the next attempt. The developer-facing terminal
  output still prints everything;
- if the next block's structural manifest is identical to the last one, the
  refactorer changed nothing. The pointer then hands the finding to the main
  agent with the three exits, and opens no scope-lock marker. This is a
  one-step ladder for structural findings; the commit rung has none today.

At the Stop rung, for a repo that moved `dupes` there, `decideGate` names the
refactorer for a manifest with a structural finding and sequences the rest the
same way. The existing attempt ladder and its unchanged-manifest signal already
provide the hand-back.

Every sequenced block says how many other findings are waiting, and the
decision log marks it, so the extra rounds can be counted. In the issue's data
27 of 81 clone handoffs (33%) also held other findings.

### The agent

`guardrails-plugin/agents/guardrail-refactorer.md`, generated for all three
hosts by `sync-agents.mjs`, and added to `FIXER_AGENT_TYPES`.

|               | Fixers (both tiers)                   | Refactorer                                                               |
| ------------- | ------------------------------------- | ------------------------------------------------------------------------ |
| Goal          | Smallest edit that clears the finding | Remove the repetition                                                    |
| Deleting code | Forbidden                             | Required, for the copy                                                   |
| Edit scope    | Manifest files                        | Manifest files, plus add-only elsewhere                                  |
| Self-check    | Optional                              | Required before reporting                                                |
| Report        | One line                              | What was added, moved and removed, and where                             |
| Hand-back     | Cannot fix honestly                   | Similarity is accidental, or the fix must change code outside its bounds |

It starts on the thorough tier's model. Suppressions, casts, test weakening and
the policy files stay forbidden, enforced by the same hook.

The existing fixer prompts lose their clone text; they no longer see one.

### The add-only grant

The grant is derived from the manifest: it applies while the session's open
manifest holds only structural findings. Where the host reports agent
identity the caller must also be the refactorer. On a host or session that
has not reported identity, the manifest alone decides, as it does for the
scope-lock today. If the PR 2 live run shows Copilot does not report identity,
clone findings on Copilot go to the main agent and the refactorer is not
offered there.

For a target outside the manifest's files:

| Target                                                                                                      | Rule                                                             |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Config files, dot-paths, `.d.ts`, the denied names, git-ignored paths, or an extension no manifest file has | Denied                                                           |
| A source or test file that does not exist                                                                   | May be created, up to 3 per loop (a module, its test, one spare) |
| A source or test file that exists                                                                           | The edit must keep every existing line, in order                 |

- Created files are recorded (`<manifestId>.added.json`), become fully
  editable for the rest of the loop, and join the fixer's lease.
- The existing-file test is a line-subsequence check on the before and after
  text the hook already builds for the suppression check (`ProposedEdit`).
- A denial names the hand-back: changing existing code outside the manifest is
  the main agent's call, because it affects callers the manifest does not know.
- The existing abstraction that needs a small adjustment is usually reachable
  already. fallow reports every instance of a group, so a copy's file is in
  the manifest and fully editable.

The gate's next message lists what the loop created and which existing files
it added to, read from the record and not from the agent's report.

## Evals

Both run locally over session transcripts. Transcript data, anything derived
from it, and the replay script that reads it stay out of the repo; only
synthetic fixtures modelled on the observed shapes are committed. The replay
script imports the pure evidence rule from the repo by path.

1. **Replay of the evidence rule (gates PR 1).** For each past clone handoff,
   rebuild the spans before and after from the fixer's Read, Edit and Write
   calls and run the rule. Score against the issue's classification.
   Acceptance: no false flag on the hand-checked honest fixes, and the
   threshold chosen from the measured trade-off, with both numbers recorded in
   the PR.
2. **Re-run of past situations (gates PR 3).** Rebuild the pre-fix tree by
   reversing the fixer's edits on the commit that landed. Run the refactorer
   headless in a throwaway worktree, as step 8 of
   `docs/live-loop-verification.md` does. Score with the evidence rule, `tsc`
   and the tests. Sample: the 18 hand-checked groups and the 12 handoffs where
   the scope-lock refused an edit. Compare against the current fixer prompt.

A human reads a sample of the extractions. The evals show that a copy was
removed, not that the new module is well named or well placed.

## Known limits

- **A reshape that edits every copy passes.** About 5% of the history. So
  does a `clone-reshaped` finding the main agent ignores (block once, then
  release).
- **Only a Claude Code agent sees the release line on a passing hook.** When
  the commit gate releases a `clone-reshaped` finding in the Bash PreToolUse
  hook and allows the commit, Claude Code gets the line as
  `additionalContext` (#298). Copilot and Codex have no channel on a passing
  hook, so their agents do not see it; they see it only when the same run
  denies the commit for another finding, in the deny's reason.
- **The Stop rung's release line is stderr only.** A passing Stop hook does
  not show its stderr to the agent, so a release at the Stop rung is not
  seen there.
- **The one-sided rule reads TypeScript and JavaScript only** (import
  statements and top-level declarations).
- **Only a relative specifier is evidence.** A gained import of a bare
  specifier (a package) or a tsconfig path alias (`@/utils`) never counts as
  one site now using the other, even when it names the unchanged copy's file,
  because resolving it needs the repo's module resolution. A side-effect
  `import './x.js'` and a bare `require('./x')` statement bind nothing and do
  not count either; `import {} from './x'` still does (a small known gap).
  Replayed against the corpus, this stricter rule gave the same numbers as
  before.
- **Regex literals are not masked.** Comments, strings and template text are
  blanked before a mention or an import is looked for; a regex literal is
  read as code, so a quote or `//` inside one can mis-mask the rest of its
  line, and a backtick or `/*` the lines after it.
- **An insertion can still change behaviour.** Add-only allows a line inserted
  inside an existing function. Tests and mutation testing are the backstop.
- **Widening an import is a change.** `import { a }` to `import { a, b }` in a
  file outside the manifest is refused. The refactorer adds a second import
  line and the autofix merges it. Dogfooding will show whether that holds.
- **Cross-package extraction often needs `package.json`.** That stays denied
  and goes to the main agent.
- **Accidental similarity still needs a developer.** #266's type-declaration
  case is not addressed here; this only gives it a route.
- **One corpus.** The threshold is tuned on one consuming repo's history.
- **Edits to the gate's own inputs** (#192) are a separate dodge and out of
  scope.

## Open questions for the plan

1. Resolved: the issue's classification survives (143 labelled groups, 81
   handoffs with each fixer's reads and edits) and is kept outside the repo,
   with the replay script beside it.
2. Resolved in design, pending one live run: see "Copilot" under PR 2.
3. Whether a passing PreToolUse hook can carry context on each host. If not,
   the list of added files reaches the main agent through the refactorer's
   report, with `guardrails report` as the check.
4. Resolved: a rung override can run `dupes` at Stop, so both gates carry the
   routing (see PR 1 and PR 3).

## What is next after this

Other finding classes have the same shape: the honest fix moves or creates
code across files. Candidates, in likely order: architecture findings
(`dependency-cruiser/`, `boundaries/`), file splits (`max-lines`), and
restated sets (#41) when that analyzer exists. A class should join only when
it has its own evidence check, and the refusal log should choose which comes
first.
