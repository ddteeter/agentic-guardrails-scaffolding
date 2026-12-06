---
version: unreleased
supersedes:
  - search: 'gate --mode=push'
    because: 'if it tells agents to run `guardrails gate --mode=push` after the commit rung defers mutation testing, the deferred-mutation note now says the push rung measures those files when the work ships, and not to start a push-rung run only for this'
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
- **In Claude Code, the agent sees the release line (#298).** When the
  commit gate runs in the Bash PreToolUse hook, allows the commit, and
  releases a `clone-reshaped` finding, the hook now answers with the line as
  context:

  ```json
  {
    "hookSpecificOutput": {
      "hookEventName": "PreToolUse",
      "additionalContext": "guardrails: released N clone-reshaped finding(s) reported on the previous attempt: <file:line>, …"
    }
  }
  ```

  It gives no `permissionDecision`, so the call goes through the normal
  permission flow as if the hook were silent. With no release, the hook
  stays silent as before. When the same run denies the commit for another
  finding, the release line follows the deny's reason after a blank line, in
  every dialect. Copilot and Codex have no channel on a passing hook, so
  there an allowed commit stays silent. The Stop rung still writes the line
  to stderr only.

- **A gate row in the run log counts the clone check (#296).** A `gate` row
  gains `clones: { judged, reshaped, released }` when the clone evidence
  check had a recorded group to check. `judged` is the recorded groups no
  longer reported that were given a verdict, `reshaped` the
  `clone-reshaped` findings raised, and `released` those released. The field
  is absent on a cached row and on a run with no duplication report, and
  rows written before it still read. `guardrails stats` prints the totals
  under each rung that has them:

  ```text
    clone check: <runs> run(s), <judged> group(s) judged, <reshaped> clone-reshaped finding(s) raised, <released> released
  ```

- **The deferred-mutation note names no command (#295).** When the mutation
  lock is busy and the commit rung defers mutation testing, the note used to
  end "before you report done, run `guardrails gate --mode=push` in the
  background." It now reads: "mutation testing was deferred for N file(s)
  because the mutation lock is busy, so this rung did not measure them. The
  push rung measures them when you ship (`guardrails ship`): do not report
  the work done before that push has passed, and do not start a push-rung
  run only for this."
- **`guardrails ship` advises `rerun-failed` on a red run even when the base
  moved (#300).** On `ci-red` with a failed run that can be re-run, `advice`
  is `rerun-failed` whether or not the base moved since the commit was
  tested. Before, a moved base gave `rebase`. Ship refuses to push a branch
  that is behind its base, so the red run tested a commit that held the base
  as it was then, and the base's new commits did not cause the failure. When
  the base moved, the `next:` line reads (with the configured base's name):
  "origin/main moved after this commit was tested, so its new commits did
  not cause this. Re-run the failed jobs with guardrails ship
  --rerun-failed; if they fail again, rebase onto origin/main and ship
  again. A ruleset that requires an up-to-date branch still needs the rebase
  before merge." With nothing to re-run, a moved base still advises
  `rebase`, and a failure that is all human gates still advises `wait`.
- **`guardrails ship --rerun-failed` no longer refuses when the base moved
  (#300).** It used to stop with `behind` and re-run nothing. It now re-runs
  the failed jobs and watches, and its `warnings` carry "origin/main moved
  after <sha> was tested: the re-run tests the same merge as before, and a
  ruleset that requires an up-to-date branch still needs a rebase onto
  origin/main before merge". `behind` now comes only from the check before a
  push. The help text and `docs/adoption.md` say the same.
- **`guardrails sanction` no longer lists a suppression that is already
  granted (#299).** A key is skipped when a `sanctionedFiles` entry covers
  its path and kind, or when its `sanctionedSuppressions` entries (count 1
  when absent, summed as the gate spends them) cover every occurrence in the
  file. The output then says
  `guardrails: N suppression(s) in scope are already covered by a grant.`,
  and when every one was covered it ends on
  `guardrails: no suppression in scope needs a grant. Nothing to derive.` A
  key granted fewer occurrences than the file holds is still proposed with
  the full count, and its `mechanism:` line adds "This raises an existing
  grant, which covers N of the M occurrence(s). Raise its count from N to M
  rather than adding a second entry." Its `precedent:` line no longer counts
  the key's own entry.
- **`gh run watch --help` and `gh pr checks --watch --help` are no longer
  denied (#297).** The foreground-wait hook uses the rule `guardrails ship`
  already had: `--help` or `-h` as a whole argument of that one command.
  Every such call on the line must ask for help, so
  `gh run watch --help && gh run watch 123` is still denied, and so is
  `gh run watch --helpful`. For `gh pr checks`, the help argument may come
  before or after `--watch`.

## Instructions this supersedes

- **Running the push rung after a deferral.** If an instruction tells a lane
  to run `guardrails gate --mode=push` when the commit rung defers mutation
  testing, it now contradicts the note the agent reads. Drop it: the push
  rung measures the deferred files when the work ships
  (`guardrails ship`).

## What to wire

- Re-run `guardrails init --apply`. It installs
  `docs/guardrails/removing-duplication.md` (and, where it installs skills,
  `.claude/skills/removing-duplication/SKILL.md`), adds the doc to the
  `.github/copilot-instructions.md` index, and refreshes the fixer agents.
  Fixer agents and skills load at session start, so start a fresh session
  afterwards.
- Nothing else. No config key is new, and a repo that does not run `dupes`
  sees only the refusal log.
