---
version: unreleased
---

# Unreleased — what changed for an agent

**A clone finding now clears only when a copy is removed (#287).** Editing
one copy of a duplicated block until fallow stops matching it used to clear
`fallow/code-duplication`. The gate now checks the files, and raises
`guardrails/clone-reshaped` when both copies are still there. A new guidance
doc, `removing-duplication`, says how to remove a copy honestly, and the
scope-check hook now logs every refusal it makes to a fixer.

## Behaviour that changed

- **`guardrails/clone-reshaped` (new rule id).** When the commit gate (or the
  Stop gate, in a repo that runs `dupes` there) blocks on a
  `fallow/code-duplication` group, it records the group and a copy of each
  instance's file in `.guardrails/state/<id>.clones.json`. When fallow later
  stops reporting the group, the gate compares the files with that copy. If
  the edit shows no copy deleted or emptied, and no site now calling shared
  code or the other copy, it raises `guardrails/clone-reshaped` on each copy
  that is left.
  - **What an agent should do:** remove the duplication. Extract the shared
    code and call it from every copy, make one site call the other, or delete
    a copy. If the similarity is accidental, restore the original code and ask
    the developer for a sanction (`guardrails sanction`). Reordering lines,
    renaming, hoisting constants, wrapping an unchanged body, or moving each
    copy into its own helper is not a fix.
  - **It goes to the main agent, never to a fixer.** A commit block holding a
    `clone-reshaped` writes only those findings to the manifest, opens no
    scope-lock, and prints a pointer that says to resolve them yourself and
    not to spawn a fixer. Other findings in the same commit are held back and
    reported on the next attempt; the pointer says how many. At the Stop rung
    the same finding escalates at once and charges no fix attempt, and the
    findings it held back are decided on the next attempt as usual: a fixer
    is named for them, and they are not released with the clone.
  - **It blocks once.** The next attempt with the same reshaped state is not
    blocked by it again (it still blocks on anything else), and prints `guardrails: released N clone-reshaped finding(s) reported on
the previous attempt: <file:line>, …`. The release is also a row in
    `.guardrails/state/decisions.jsonl`, and `guardrails report` shows it as
    one line for the commit rung.
  - The record is dropped, with no finding, when git can no longer read the
    stored copy, or when the edit added a `fallow-ignore` directive (the
    diff-auditor reports that instead).
  - **What counts as one site now calling the other is read from code.** In
    the same file, a mention of the unchanged copy's name counts only in code:
    one in a comment, a string or template text does not, while one inside a
    template's `${…}` does. Across files, a gained `import` or `require` of
    the unchanged copy's file counts only when its specifier is relative
    (`./`, `../`) and, resolved against the edited file's directory, names
    that file (a JS/TS extension may be left off, and a directory names its
    `index` file). A package or path-alias specifier (`@/utils`) is never
    evidence, nor is an import inside a comment or string, a side-effect
    `import './x.js'`, or a bare `require('./x')` statement that binds
    nothing. `import {} from './x'` still counts. Regex literals are not
    recognised as non-code.
- **The `fallow/code-duplication` message gains one sentence:** "Editing a
  copy until the match breaks is not a fix: the gate checks that a copy was
  removed." Its manifest entries now carry
  `"guidance": "docs/guardrails/removing-duplication.md"`, as
  `guardrails/clone-reshaped` entries do. Exit codes are unchanged.
- **`guardrails ship` polls CI every 60 seconds (#293).** Its
  `gh pr checks --watch` calls (with `--fail-fast`, and the fallback without
  it) and the `gh run watch` before a re-run now pass `--interval 60`,
  instead of gh's defaults of 10 and 3 seconds, which spent the account's
  shared GraphQL budget on long CI waits. A result is noticed up to a minute
  later; nothing else changes.
- **New guidance doc: `docs/guardrails/removing-duplication.md`**, installed
  by `init` like `crushing-mutants`: also as the `removing-duplication` skill
  where `init` installs skills, and in the Copilot instructions index. It covers
  deciding whether the copies should change together, finding a home for the
  shared code, keeping the dependency direction legal, moving tests with the
  code, what is not a fix, and the sanction route. Both fixer prompts now say
  that the gate checks for a removed copy.
- **The scope-check hook logs every refusal** to
  `.guardrails/state/refusals.jsonl`, one row per denied fixer call: `at`,
  `session`, `kind` (`capability`, `read`, `scope` or `suppression`), `path`
  when the call named one, `agentType` when the host reported one, and
  `rules`, the sorted rule ids in the session's open manifests. Nothing reads
  it during a session. `guardrails report` prints the refusals by kind and by
  rule id after the decision report, and prints nothing extra while the log
  is empty. Like the decision log, it is gitignored with the rest of
  `.guardrails/state/` and survives the stale-session sweep.

## What to wire

- Re-run `guardrails init --apply`. It installs
  `docs/guardrails/removing-duplication.md` (and, where it installs skills,
  `.claude/skills/removing-duplication/SKILL.md`), adds the doc to the
  `.github/copilot-instructions.md` index, and refreshes the fixer agents.
  Fixer agents and skills load at session start, so start a fresh session
  afterwards.
- Nothing else. No config key is new, and a repo that does not run `dupes`
  sees only the refusal log.
