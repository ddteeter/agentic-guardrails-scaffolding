---
version: unreleased
---

# Unreleased — what changed for an agent

**A fixer can now check its own edit (#287).** A new read-only command,
`fixer-check`, re-runs the checks behind one manifest and says which of its
findings are still there and what is new. It also runs the tests covering
the files it judges (#338), so a test a fix broke fails the fixer's own
check rather than the next commit. The pointer that orders a spawn prints
the line, and the Claude fixers now hold `Bash` so they can run it.

**A fixer can search, list and read again (#319).** Three read-only commands,
`search`, `list` and `read`, run beside the `fixer-check` line. A confined
fixer's shell runs those four lines and nothing else. Codex has no file tool,
so `read` is its fixer's only reader; on Claude Code they replace `Grep` and
`Glob`, which declaring `Bash` had taken away. A developer can also grant
fixers named MCP tools with the new `fixerTools` config key.

**Duplicated code goes to a refactorer first (#287).** When a block holds a
`fallow/code-duplication` finding, its manifest holds only those findings and
names a new agent, `guardrail-refactorer`, whose job is to remove a copy. The
block's other findings wait for a later attempt. If the refactorer leaves the
duplication unchanged, the next block hands it to the main agent.

**The refactorer may add outside its manifest (#287).** To give the shared
code a home it may create up to 3 source or test files per fix loop and
insert lines into existing files, and nothing else: a line already there
outside the manifest stays the main agent's. The gate lists what it added,
and a commit is refused until those files are staged.

**Both gates wait while a fixer works (#287).** Claude Code runs subagents in
the background, so a turn can end, and a commit be retried, while a fixer is
still editing. Stop now lets that turn end unchecked, and a commit is refused
with "End your turn; you are woken when it reports." before any analyzer
runs. Every fixer prompt says to run its check line last, even when it hands
back: that line is what tells the gate it has stopped.

**Claude Code's Stop gate also checks the worktrees the main thread edited
(#334).** Since the Stop gate anchored on the session root, a worktree the
main thread edited itself went unchecked until its own commit. The
PostToolUse `autofix` hook now records each such worktree, and the next Stop
checks it after the session root, one block at a time. A worktree the shell
only `cd`'d into is still left alone.

**A Stop no fixer acted on is no longer a fix attempt (#348).** On Claude
Code, a Stop retry where no fixer has run since the last block re-issues the
spawn pointer, saying "No <fixer> has run since the last block", and charges
no attempt. A Stop that tells the agent to wait for another rung's fixer is a
new `defer` outcome and charges nothing either. Neither says a fixer is
"still running" when none was spawned.

**A patch sent as a string is read, and a fixer edit with no path is
refused (#353).** VS Code sends a fixer's file create or edit as
`apply_patch` patch text in a string input, and the scope-lock had let it
through without a path to check. It now reads the patch's files, and denies
a confined fixer's edit whose file it cannot read.

**A timeout past `retestLimit` is no longer a kill (#254).** The gate
re-tests at most `mutationTimeouts.retestLimit` timed-out mutants alone per
run. Every other one used to count as killed without being checked; now each
is a `stryker/timeout-unexamined` finding at its line. A push, ci or verify
run that reused fewer verdicts from the cache than it measured re-tests every
timeout, so the finding arises only on a warm run (#379).

**A commit's stryker run fits inside its hook (#317).** At the PreToolUse
commit rung, stryker gets what is left of the hook deadline, and a run that
does not finish in it is stopped and deferred with a warning rather than
letting the host's own timeout wave the commit through. A gate that still runs
out of time says what it was doing.

**The diff-auditor flags ESLint inline rule config (#367).** A block comment
that configures a rule, such as `/* eslint no-console: "off" */`, applies to
the whole file, and the auditor did not see it. It is now an
`eslint-inline-config` finding, whatever severity or options it sets. A line
comment is not flagged, because ESLint ignores it. A comment the developer
approves is granted like any other, through `guardrails sanction`.

**`sanction` derives a false clone's grant (#365).** Run on a duplication
manifest, `guardrails sanction --from=<manifest>` used to say no suppression
needed a grant. It now reads fallow's current clone report and prints, for each
group, the line each `// fallow-ignore-next-line code-duplication` goes on, the
exact key and the count, with every other placement. It still writes nothing. A
grant the developer approved is written by the session they approved in, not
by an agent the approval was relayed to.

## Behaviour that changed

- **vitest 5 works with the mutation gate on
  `@stryker-mutator/vitest-runner` 10.1.1.** The `adopting-guardrails`
  guidance no longer says to hold `vitest` at `^4`: on vitest 5, install the
  runner at `^10.1.1`, which fixes stryker-js#6210, where every covered
  mutant came back `Survived`. guardrails-core itself now runs on vitest 5.
  - The `guardrails/analyzer-failed` message for mutants whose covering tests
    never ran now says "`@stryker-mutator/vitest-runner` before 10.1.1 does
    it on vitest 5". It was "does it on vitest 5".
  - On vitest 5, runner 10.1.1 still crashes before any test when stryker's
    `logLevel` or `fileLogLevel` is `debug` or `trace` (stryker-js#6272).
    guardrails reports the crash as `guardrails/analyzer-failed`. Leave both
    at their defaults.
- **A string tool input that is a patch is read as one (#353).** When
  `tool_input` (Claude format) or `toolArgs` (Copilot format) is a string
  that begins with `*** Begin Patch`, the hooks read it as the `apply_patch`
  command, whatever the tool's name. VS Code sends a fixer's create or edit
  this way: as `Edit` on the Claude format, as `apply_patch` on the Copilot
  format. The scope-lock checks the patch's `Add File`, `Update File`,
  `Delete File` and `Move to` paths against the manifest, the suppression
  lock reads its added lines, `autofix` lints its files, and the add-only
  grant judges it as a patch. Any other string is still left unread.
  - For a direct caller of the library: `HookInput.isPatch` is new, and is
    `true` when `command` is patch text.
- **A confined fixer's edit with no readable path is denied (#353).** While
  a fix loop is open, an `Edit`, `Write`, `MultiEdit`, `apply_patch`,
  `edit`, `create` or `str_replace_editor` call from a confined caller that
  names no file the hook can read is denied with "Fixer scope-lock: this
  hook could not tell which file the edit writes…", and logged as a `scope`
  row with no path. Before, it was allowed, since no path broke the scope.
  The main thread and every unconfined caller are unaffected.
- **New rule id: `stryker/timeout-unexamined` (#254).** A timed-out mutant
  that qualified for the re-test but fell past `mutationTimeouts.retestLimit`
  is reported at its line, with the limit and the replacement in the message.
  - It is an **error at the push and ci rungs**, and `verify`, so a warm push
    or ci run with more timeouts than `retestLimit` now blocks. At commit and
    stop it is a warning.
  - It is loose, so it goes to the thorough fixer, and its guidance is
    `crushing-mutants`. The way out is a test that kills the mutant, or a
    measurement: re-run the push rung, raise the limit, or `--retest-all`.
  - The gate drops these timeouts from `reports/stryker-incremental.json`,
    so the next run measures them again. Each push re-tests `retestLimit`
    more of them.
  - The run log's stryker part gains `unexamined`.
- **Breaking for `retestLimit: 0`.** It used to turn the re-test off and keep
  every timeout a kill. On a warm run it now re-tests none and reports every
  unattributed timeout the run measured as `stryker/timeout-unexamined`, which
  blocks at push and ci. On a cold push, ci or verify run the limit does not
  apply, `0` included: every timeout is re-tested.
- **A cold run re-tests every timeout (#379).** A push, ci or verify run is
  cold when, of the mutants in scope that a test decides (`Killed`,
  `Survived`, `Timeout`), fewer than half had a verdict in the incremental
  cache as stryker started: no cache, a dependency bump, a rebase or a test
  edit. Such a run re-tests every unattributed timeout it measured alone, and
  `retestLimit` does not apply. When that is more than the limit, the
  progress line says `re-testing all N timed-out mutants alone … this run
reused X of Y verdicts from the cache, so mutationTimeouts.retestLimit (L)
does not apply.` The commit and stop rungs keep the limit however cold the
  run. Unlike `--retest-all`, a cold run does not re-test a timeout the cache
  held. The run log's stryker part gains `fromCache` (the tested mutants the
  cache supplied, on every run that left a report) and `retestCap` (`limit`,
  `cold` or `all`, beside `retested`).
- **New flag: `--retest-all` (#254)**, on `guardrails gate --mode=push`,
  `--mode=ci` and `verify`. It re-tests every timed-out mutant this run, past
  the limit and including the ones reused from the cache. A push run with it
  does not reuse a remembered pass. `--mode=commit`, `--mode=stop` and
  `--mode=pretooluse` refuse it with exit 2.
- **`guardrails sanction --from=<manifest>` reads duplication findings
  (#365).**
  - For a manifest that holds a `fallow/code-duplication` finding, it runs
    `fallow dupes --format json --quiet` from the repository root, the call
    the `dupes` analyzer makes. It matches the manifest's sites to the groups
    fallow reports starting there.
  - For each group it prints the directive line, the line it goes directly
    above, the `sanctionedSuppressions` entry, and how that changes an
    existing entry's count. It also prints any other clone the directive would
    hide, and every placement that leaves one copy bare. The suggested one
    annotates the first copies fallow lists.
  - It does not offer a line directly under another suppression, since a
    directive inserted between the two breaks the other one.
  - A manifest site that no group starts at any more is listed, with "Re-run
    the gate and derive from its new manifest". A `guardrails/clone-reshaped`
    finding gets a line saying to restore the copy and derive from the next
    block's manifest.
  - If fallow's output is no clone report, it exits 1 and derives nothing.
- **The duplication pointers name `guardrails sanction` (#365).** The
  hand-back pointer ends "ask the developer for a sanction: `guardrails
sanction --from=<manifest>` derives the directive, the line it goes on and
  the entry." The clone-reshaped pointer says to derive from the next block's
  manifest.
- **The sanction ask covers a relayed approval (#365).** `guardrails
sanction`'s closing text, and the gate contract `init` writes, now say that
  an agent the developer's approval reached through another agent writes
  nothing, and hands the entry back to the session that asked.
- **New command: `npx --no-install guardrails-core fixer-check <manifest>`.**
  The argument is the manifest path as a pointer prints it: either
  `.guardrails/state/<id>.last.json`, resolved against the git root, or,
  in the refactorer's line, the manifest's absolute path (below).
  - It re-runs `eslint`, `tsc`, every analyzer the manifest names, and, when
    a clone record exists for the manifest, `dupes` with the clone evidence
    check. It runs at the manifest's own rung, over the manifest's files and
    their related tests, read from disk.
  - It never runs mutation testing (`stryker`, `swift-mutate`), whatever the
    config says, and takes no mutation lock.
  - It prints to stdout a header naming the tools it ran, then
    `still there (n):` and `new since the manifest (n):`, each at most 15
    lines, then `not re-checked here: <rule ×n, …>` for findings whose tool
    did not run. A finding is matched by file and rule, so one that moved to
    another line is still there, not new.
  - Each analyzer that gave no verdict, because it failed, was killed, or
    is required and could not start, prints its own line after the header:
    `analyzer failed: <message>`. Those findings are filed on
    `package.json`, which the lists' filter would otherwise drop, so a
    crashed analyzer no longer reads as a clean check. This holds for every
    fixer.
  - It runs the tests covering the files it judges (#338), alongside the
    analyzers: each test file among them, and the tests the commit rung's
    lookup finds for every other file (the import graph, plus one module
    away). On a TypeScript stack they run with the repository's own vitest,
    coverage off, for at most 75 seconds, and no more than 40 test files a
    check. The header names the runner and the count: `vitest (2 test
files)`. A failing test, or a test file that failed to load, is listed
    under `tests failing (n):` as `<file> › <test>: <first message line>`
    and fails the check. A run the budget stopped, or one that wrote no
    readable report, is `analyzer failed: vitest …` and fails it too. No
    vitest, no TypeScript to read imports with, no covering test, more than
    40 files, or a vitest config that includes none of them prints
    `tests not run: <why>` and does not fail it. A Swift stack runs no
    tests here. Already-red tests are reported as well: the check does not
    tell them from new ones.
  - **New config key: `fixerCheck.alwaysRun`**, a list of repo-relative
    globs of test files every check runs, for tests the import graph cannot
    connect to a change, such as an architecture test that reads the
    filesystem. They count toward the 40. A glob that matches nothing is
    ignored, and named in the `tests not run` line when no test runs.
  - Exit codes: **0** when both lists are empty and no analyzer failed,
    **1** when either list is not empty or an analyzer failed, **2** when
    the argument is missing, is not a manifest in a checkout's state
    directory, or cannot be read.
  - It writes nothing: no manifest, marker, lease, decision row, run-log row,
    clone record or remembered base. It is not the gate. An empty result is
    not "done"; the gate's re-verify still decides, mutation testing
    included.
  - The Stop gate rewrites a manifest on every retry, so "new since the
    manifest" is measured against the manifest as it stands when the command
    runs.
- **The spawn pointers print the line.** The Stop pointer that orders a
  spawn, the regression pointer, and the commit rung's spawn pointer end with:
  "To check its own edit the fixer may run exactly this and nothing else;
  pass it on with the path:
  `npx --no-install guardrails-core fixer-check <path>`". The
  wait, escalation and `clone-reshaped` pointers do not, nor does the git
  hook's pointer, nor a commit block that carries no session: none of those
  has an open loop, so the line would be denied.
- **A confined fixer gets four shell commands.** The scope-check hook allows
  a confined caller's shell call only when its command is exactly the
  `fixer-check` line for one of the session's open manifests in the caller's
  own checkout, the refactorer's absolute line for one in that checkout or
  a worktree nested in it, or one of the read commands below. Anything else, including
  the same line with a `cd`, a pipe, an extra flag, other quoting or other
  spacing, is denied with "Fixer capability-lock…" and the lines it may run,
  and logged as a `capability` row in `.guardrails/state/refusals.jsonl`. MCP
  calls are allowed only for tools granted in `fixerTools`.
- **New commands: `search`, `list` and `read` (#319).**

  ```text
  npx --no-install guardrails-core search '<regex>' [path]
  npx --no-install guardrails-core list ['<glob>']
  npx --no-install guardrails-core read <file> [from] [to]
  ```

  - `search` runs `git grep` for an extended regex, untracked files included,
    and prints `file:line:text`. The path defaults to the checkout root.
  - `list` prints the checkout's files, tracked and untracked but not
    ignored, sorted, filtered by the glob when one is given.
  - `read` prints a file's lines, numbered, at most 400 a call. `from` and
    `to` page through it, and a cut ends with
    `… lines a-b of n; next: read <file> <line>`. A binary file is refused.
  - Paths resolve against the checkout root. A path outside the checkout or
    inside `.git` is refused after symlinks are resolved.
  - Output stops at 200 lines (400 for `read`) or 64 KiB, and a cut search
    or list ends with `… truncated: narrow the path or pattern`.
  - Exit codes: **0** found, **1** nothing found (`search`, `list`), **2** bad
    input or a refused path.
  - The hook allows a line by its shape. A line is words separated by single
    spaces; a word is a bare word from `[A-Za-z0-9_./:=-]` or one
    single-quoted string. A quoted string may not hold a `'`, a newline, or a
    curly or low-9 single quote (U+2018 to U+201B), on which PowerShell also
    closes a string. A double quote, a tab, a backslash or any of
    ``; & | < > $ ` ( ) * ? [ ] { } ~ , @ % # !`` outside quotes denies the
    call, so a glob, or a regex with any of those, goes in single quotes.
  - Running a read command does not end a fixer's "still working" window.
    Only its `fixer-check` line does.
  - The commit gate stands down for a read command, so
    `search 'git commit'` is a search, not a commit.

- **Every fixer line launches with `npx --no-install` (#319).** A plain `npx`
  can stop at an install prompt, and Codex answers that prompt through a tool
  that raises no hook. The old `npx guardrails-core fixer-check <path>` line
  is now denied. Fixers copy the line from the pointer, which changed with it.
- **New config key: `fixerTools` (#319).** A developer grants confined fixers
  named MCP tools:
  `fixerTools: [{ "name": "mcp__<server>__<tool>", "reason": "…" }]`.
  - The hook allows a confined fixer's call to a granted tool.
  - An entry with no name, a name not of that form, no reason, or a repeated
    name is dropped, and `sanctions-check` and the rungs report it as
    `guardrails/malformed-sanction`.
  - `init` writes the grant into the fixer files: each Claude fixer's `tools:`
    line gains the name, and each Copilot fixer's `tools:` list gains
    `<server>/<tool>`. Copilot ignores a tool name it does not know, so
    `<server>` must match its MCP server's configured name. Codex files do not
    change; Codex has no tool list.
  - It is a grant like a sanction: the developer gives it, and an agent never
    adds one on its own.
  - For a direct caller of the library: `RepoConfig.fixerTools` and the
    `FixerTool` type are new.
- **The commit gate stands down for a shell-locked caller.** A confined
  fixer's `git commit` is denied with the same capability reason, and the
  gate does not run for it: no manifest, lease, clone record or analyzer run.
- **The lock on a host-named fixer no longer needs an open loop.** A caller
  the host names as a fixer is denied every shell and MCP call even when no
  manifest is open. On Codex this is stricter than before.
- **A plugin-namespaced fixer is a fixer (#313).** A host reports an agent
  loaded from a plugin as `<namespace>:<agent>`; Claude Code reported
  `guardrails-plugin:guardrail-fixer` for a `--plugin-dir` install. Every
  lock (edit scope, read, suppression, capability) and the fixer heartbeat
  now match only the name after the last `:`, whatever the namespace. Before,
  such a fixer was treated as an ordinary subagent and was not confined at
  all. The refusal log still records the type exactly as the host sent it.
  `guardrails-plugin:other-agent` and `guardrail-fixer:evil` are not fixers.
- **The Claude scope-check matcher includes `Bash`**
  (`Read|Grep|Glob|Edit|Write|Bash`), in the scaffolded
  `.claude/settings.json` and in the plugin's hooks. The fast fixer's
  procedure says how to use the `fixer-check` line: typed exactly, alone, in
  the foreground, optional, and never the push rung or any other command.
- **The Claude fixers' tools line is `Read, Edit, Write, Bash` (#319).** It
  was `Read, Grep, Glob, Edit, Write, Bash`, and on macOS, Linux and WSL
  declaring `Bash` removes `Grep` and `Glob`, so the fixers had been told to
  search with tools they did not hold. The fixer and refactorer prompts now
  teach `search`, `list` and `read` instead. The Codex fixers are taught them
  too. The Copilot fixers keep `[read, edit, search]` and are told to use
  their `search` tool.
- **Copilot is unchanged in this release.** Its fixers hold no shell tool,
  so they have no self-check and no read commands. Inside the hook, Copilot now reads agent
  identity the way Codex does: a missing `agentId` means the main thread only
  once the session has shown one. Until Copilot sends one, which has not been
  seen live, everyone in the session stays confined while a loop is open, as
  before.
- **New agent: `guardrail-refactorer`, for Claude and Codex.** It removes a
  copy, so the sites share one piece of code or one site calls the other.
  - It may edit only the manifest's files. The scope-lock confines it as it
    does the fixers: the same edit, read, suppression and capability locks,
    and the same one `fixer-check` line.
  - Deleting the copy is required. Deleting anything else, suppressions and
    analyzer-ignore comments, casts, weakening a test, the policy files, and
    reshaping a copy until the match breaks stay forbidden.
  - Running the `fixer-check` line before it reports is required, where it
    is optional for the fixers. It reports what it added, moved and removed,
    and the check's result.
  - It hands the finding back when the similarity is accidental, or when
    the fix must change a line already there outside the manifest. Outside
    the manifest it may only add (the add-only grant, below).
- **New config key: `structuralFixer`**, default `guardrail-refactorer`, set
  like `thoroughFixer`. The scope-lock knows the agent by its built-in name,
  so a renamed refactorer is not confined, as a renamed fixer is not.
- **A duplication finding goes first, and the rest wait.** A blocked Stop,
  commit, push or CI run whose findings include `fallow/code-duplication`
  writes only those findings to its manifest and names the refactorer. The
  pointer counts the others: "N other finding(s) are held back and will be
  reported on the next commit attempt" ("on a later attempt" at Stop). The
  terminal still prints every finding, and exit codes do not change. A
  `guardrails/clone-reshaped` finding still goes first, to the main agent,
  as before.
- **The hand-back.** At the commit rung, a block whose duplication findings
  are the same as the block before is handed to the main agent: "the
  refactorer changed nothing, or this host offers none. Read that manifest
  and resolve them yourself; do NOT spawn a fixer.", then the exits and the
  count held back. No scope-lock marker is opened for it. It stays handed
  back while those findings are unchanged, and a changed set names the
  refactorer again. At Stop the refactorer gets the attempt ladder instead,
  and a spent ladder hands back the same way. The findings held behind it
  then go to a fixer from attempt 1. A git hook's block has no session, so
  it names the refactorer and never hands back.
- **Both gates stand down while a fixer of the session is at work.** This
  holds for every fixer type, not only the refactorer.
  - **Stop, on Claude Code.** While the Stop payload's `background_tasks`
    lists a `subagent` entry whose `agent_type` is a fixer, the turn ends
    unchecked: no verify, no manifest write, no attempt charged, no marker
    opened or removed, no lease change, no clean-tree fingerprint and no
    run-log row. Nothing is printed; the main agent is woken when the fixer
    reports. A payload with no `background_tasks` stands down the same way
    while a session lease's fixer has been seen working inside the lease's
    30 minutes.
  - **Stop, after the fixer reports.** A `background_tasks` that is present
    and lists no fixer says every fixer has finished, so the session's
    leases are marked reported. If a commit was told to wait on one of them
    and that loop is still open, the Stop blocks once with "The <fixer>
    given <manifest> has finished. Commit again."; otherwise the gate runs
    as before.
  - **Commit.** A `git commit` from a session that owns a lease, on either
    rung, whose fixer is seen working is refused before the gate runs: "The
    <fixer> given <manifest> is still working on it. … End your turn; you
    are woken when it reports." No analyzer runs, and no manifest, marker,
    clone record, loop state or lease claim moves; the lease only records
    the wait. The git hook, which has no session, never waits. Under
    `enforcement: warn` the message goes to stderr and the commit proceeds.
  - **The bound.** A fixer reads as working for 5 minutes after its last
    tool call, until it runs its `fixer-check` line, which ends the window
    at once. Each repeat commit wait needs a fresh sighting: a retry with no
    fixer tool call since the last wait gets the gate, which hands an
    unchanged duplication manifest back to the main agent. No wait is given more than 30 minutes
    after the block that granted the lease, and neither stand-down charges
    the lease's one deferral.
  - **Codex and Copilot.** Their Stop never stands down, and the earlier
    overlap rules apply. Their commit waits only where the host reports
    agent identity, since only then is a fixer seen working. Codex is
    inferred to run subagents in the foreground; if Codex or Copilot runs
    one in the background, the overlap stays there.
  - Before, a retried commit was told to wait only when its manifest was
    unchanged, and a refactorer mid-edit had usually moved the clone groups,
    so the block named the refactorer again and erased its heartbeat. A
    turn that ended mid-fix re-laddered the Stop loop under its own fixer,
    or closed it and took the fixer's check line with it.
- **Copilot sends duplication findings to the main agent.** No refactorer is
  generated for Copilot, and under `--dialect=copilot` the first block is
  already the hand-back.
- **The fixer prompts lose their clone text.** The fast fixer has none. The
  thorough fixer keeps one paragraph for `jscpd/code-duplication`, the Swift
  stack's clone rule, which is not routed to the refactorer.
- **The decision log records structural blocks at every rung.** A block that
  hands a duplication finding to the refactorer or back to the main agent
  writes a `delegate` or `escalate` row, at the commit, push and CI rungs
  too. A row that held findings back carries `waiting`, the number held.
  `guardrails report` prints one line per rung for them:
  `sequenced  N  (blocks that held K other finding(s) back for a later attempt)`.
  Rows from before this release still read.
- **A new decision outcome, `wait`.** A Stop that stood down for a fixer at
  work, or said once that it had finished, writes one `decisions.jsonl` row
  with `outcome: "wait"`, no findings and attempt 0. `guardrails report`
  counts them per rung on a `waited` line, outside the delegation share. An
  older toolkit's report drops `wait` rows. The commit rung's stand-down
  writes no row.
- **A Stop retry no fixer acted on is re-issued, uncharged (#348).** Where
  Claude Code's Stop payload carries a `background_tasks` list, the Stop gate
  reads its own lease: a fixer's tool call since the last block stamps it. A
  retry with no stamp re-issues the spawn pointer at the tier the loop had
  reached, prefixed "No <fixer> has run since the last block.", and charges
  no attempt. Its `delegate` row carries the standing `attempt` and
  `"reissued":true`. Codex, Copilot and a payload with no list are charged as
  before.
- **A new decision outcome, `defer` (#348).** A Stop whose files another
  rung's fixer holds still blocks with "do NOT spawn a fixer yet", but its
  outcome is now `defer`, not `delegate`. It charges no attempt and leaves
  the manifest the next retry compares against alone, so the next Stop is
  not read as a stall. Its row has `outcome: "defer"`, attempt 0, and the
  holding fixer as `fixer`. `guardrails report` counts them on a `deferred`
  line, outside the delegation share.
- **At most two uncharged blocks per fix loop (#348).** A re-issue and a
  deferral share the cap. Past it the block is charged as before, so a
  session that never spawns a fixer still escalates, on the 6th Stop rather
  than the 4th at the default `maxAttempts`. An escalation where no fixer
  ran no longer says the last fixer "may still be running".
- **The add-only grant.** While a session's only open fix loop is one
  manifest of duplication findings, the scope-check hook lets the
  refactorer edit outside that manifest under three rules:
  - It may create up to 3 source or test files per loop. The count is never
    given back, even when a created file is deleted. A file it created is
    fully editable until the loop ends.
  - It may insert lines into an existing file. The whole file after the
    edit must keep every line it had, in order: a changed, reordered or
    removed line, a whitespace or line-ending change, or a Codex patch with
    any `-` line is denied. So is an `Edit` whose `old_string` is not found
    exactly once (without `replace_all`), and a Codex delete or move onto a
    path.
  - Nothing else. Denied whatever the count: `package.json` and the other
    policy files, so an extraction across packages goes to the main agent;
    a path under a dot-directory, `node_modules`, `__mocks__` or
    `__snapshots__`; a `.d.ts`; an extension the manifest's files do not
    use, where `.ts` and `.tsx` count as one kind, as do `.js` and `.jsx`,
    and every other extension only matches itself; a config or test-setup
    name; a new name that shadows a module
    already there; a git-ignored path; a path outside the loop's checkout
    or through a link.
  - Every denial is a `scope` row in `refusals.jsonl`, and its reason ends:
    "Changing existing code outside the manifest is the main agent's call,
    because it affects callers the manifest does not know: leave it, and
    report it as a hand-back." Allowed edits still pass the suppression lock.
  - It is granted only to an `agentType` of exactly `guardrail-refactorer`
    or `guardrails-plugin:guardrail-refactorer`. Another
    `<namespace>:guardrail-refactorer` is still confined and gets no grant;
    the fixers get none. Where the host has not reported identity (Codex
    and Copilot until the session shows one), the manifest alone decides.
  - Each probe fails closed: an unreadable record or state directory, a
    `git check-ignore` that does not answer exactly "not ignored", or a
    path that reaches the checkout through a symlink is denied. On macOS a
    path written through `/var` rather than `/private/var` fails to match
    this way and is denied.
  - A session with a Stop loop and a commit loop open together, or a
    manifest that also holds other findings, gets no grant: the refactorer
    hands back. When a second loop is what withdrew the grant, a refactorer
    named as above is now told so: its denial says "another fix loop is
    open in this checkout", names the open manifests, and ends with the
    hand-back sentence. Before, it got the plain scope-lock denial.
  - The refactorer's prompt says the same, and the `removing-duplication`
    guidance says the refactorer may create the new home.
- **`<manifestId>.added.json`** in the state directory records what a loop
  created and added lines to, and whether the loop is closed. A pass, a
  clean Stop and a hand-back close it; the next loop starts a fresh one,
  and a closed record grants nothing. The 7-day sweep removes it. An
  unreadable record is never overwritten.
- **The gate lists what the loop added.** Every blocking pointer of that
  manifest ends with "This fix loop created: …; added lines to: …" for the
  files that still exist, and the lease covers the created files.
  `guardrails report` gains a section, "guardrails fix loops — what each
  added outside its manifest", one line per record.
- **A new `guardrails/staged-differs` case.** At the commit rung, a file the
  open record lists that is untracked or differs from the index blocks the
  commit, and the refusal's `git add` line names it. Before, a commit could
  land without the module the refactorer created.
- **The refactorer's `fixer-check` line names the manifest by its absolute
  path**, at Stop and at commit, so it runs from the checkout the session
  started in when the loop is in a nested worktree. The line is printed
  only for a POSIX path whose every character is in `[A-Za-z0-9_./-]`; a
  path with a space, `:` or `\`, such as a Windows path, gets no line, and
  the refactorer reports that no line was passed. The command finds the
  manifest's own checkout and runs that checkout's install, passing its
  exit code through; a checkout with no install exits 2. The fixers keep
  the relative line, except in a commit refused from another checkout
  (below). The absolute line for a manifest of the caller's own checkout,
  denied before, is now allowed.
- **A commit refused from another checkout names its manifest by absolute
  path (#349).** When an agent commits in a checkout other than its
  session's, such as `git -C .claude/worktrees/nested commit` from the
  parent, the refusal's "Written to" path, the line-level fixer's
  `fixer-check` line and the hand-back pointers name the target's manifest
  by its absolute path. Before, "Written to" was relative to the target,
  so read from the parent it named the parent's own manifest of the same
  id, which could be a stale one from an earlier loop. A commit in the
  session's own checkout, and the git hook's pointer, keep the relative
  path. The fixer prompts say a path starting at `/` names the checkout
  the manifest is in, and that its files are opened by full path there.
- **A fixer's absolute `fixer-check` line for a sibling worktree is
  allowed (#364).** A lane is a subagent, so the fixer it spawns runs from
  the session's checkout while the lane commits into a linked worktree
  beside it. That line was denied: the lock admitted only a nested worktree
  or one the main thread had edited. The fixer's check never ran, its lease
  was never marked reported, and the lane's next commit was refused with
  "… is still working on it" for up to 5 minutes. The line is now allowed
  when the manifest it names sits in a linked worktree of the same
  repository and is an open loop of the same session. Any other line, and a
  line for another repository or another session, is still denied.
- **`fixer-check` covers what the loop added.** The files the open record
  lists join the files it judges, and once the loop has added any, knip and
  dependency-cruiser run too, at the repository's own modes.
- **Limit: from the parent checkout, `search` and `list` do not see a
  nested worktree's files**, because they run git in the caller's
  checkout. `read` by full path still works, and the refactorer's prompt
  says so.
- **Limit: the grant cannot take back what it added.** A line inserted
  outside the manifest is an existing line once written, so a refactorer
  that hands back leaves it, and names it in its report.
- **The spawn pointers no longer say a new module is the main agent's to
  create.** The refactorer may create it now.
- **A re-export is a dependency on the copy (#321).** The clone evidence
  check counts `export { … } from`, `export * from` and `export * as ns
from` naming the copy's file as a gained dependency, so a copy replaced
  by a re-export of the other is resolved, not `clone-reshaped`. A bare
  `export { … }` is not.
- **The Stop gate checks the worktrees the main thread edited (#334).** On
  Claude Code only, and only for the main thread:
  - The `autofix` hook records each linked worktree of the session root's
    repository that a landed Edit or Write is in, nested or sibling, in
    `.guardrails/state/<session>.worktrees.json` at the session root. A
    subagent's edit records nothing, and neither does any host without
    `CLAUDE_PROJECT_DIR`. It records under an ancestor's install as well,
    where it lints nothing.
  - The Stop gates the session root, then each recorded worktree that still
    exists, sorted, each with its own config and install. The first
    checkout that blocks, or waits on a fixer, decides the turn.
  - A worktree's pointer names its manifest, and its `fixer-check` line, by
    absolute path. The scope-check hook allows that line from the session
    root for a sibling worktree too, when the record names it and its loop
    is open.
  - A recorded worktree with a `guardrails.config.json` and no install
    blocks the Stop once with the `npm ci` remedy. One with no config is
    skipped.
  - The session root's `hookDeadlineSeconds` bounds the whole Stop.
  - `session-end` clears the session's state in each recorded worktree,
    then removes the record.
  - Not seen: an edit made only through Bash, and, in a `claude --worktree`
    session, an edit in the main checkout.
- **The fixers' prompts say what an absolute manifest path means (#334,
  #349).** It names the checkout the manifest is in, and the fixer opens
  that checkout's files by their full paths. That is said on every host,
  since a commit pointer can name one there too; only Claude's prompts say
  the Stop gate does.
- **The hook deadline counts from the CLI's start (#317).** It used to start
  when the gate began, after the CLI had loaded and read its config. A run
  the CLI delegates to the repository's own install inherits the outer
  deadline, less 2 seconds, through `GUARDRAILS_HOOK_DEADLINE`, instead of
  starting its own full `hookDeadlineSeconds`.
- **The PreToolUse commit rung gives stryker a budget (#317).** It ends
  `mutationLock.stopGraceSeconds` plus 20 seconds before the hook deadline.
  The lock wait is capped to it. A run the budget stops gets its one SIGINT
  and keeps its partial cache; a timeout re-test it leaves no time for is not
  started, or is stopped. Either one is reported as
  `guardrails/mutation-deferred`, a warning whose message starts `mutation
testing deferred: the hook ran out of time`, and the agent's context
  says git's own pre-commit hook and the push rung run it. The stop and push
  rungs and the git hooks are unchanged.
- **A stopped run's Timeouts are not reused.** Before each stryker run the
  gate writes `reports/mutation/guardrails-unsettled.json` and removes it
  when the run ends on its own. A run that finds it drops the incremental
  cache's Timeouts other than those it lists as settled, so a mutant cut off
  mid-test is tested again.
- **A denied commit names where it was.** When the hook deadline gives up on
  a commit, the reason says `It was <phase> when time ran out.`, e.g.
  `running eslint`, `auditing the branch diff`, `mutating 3 file(s)` or
  `re-testing 2 timed-out mutants`, followed by the remedy. The lock-wait
  wording still wins while the gate is queued for the lock.
- **The run log has two new outcomes.** `over-budget`: the budget cut
  stryker short and nothing blocked (a block stays `block`). `abandoned`: the
  hook deadline gave up on the gate; the row carries `phase` and, unlike a
  finished row, no project, branch, head or counts. The stryker part gains `budgetMs`
  and `overBudget` (`run` or `retest`). The log stays at version 1.
- **`guardrails stats` counts budget stops.** Each rung whose runs the
  budget stopped prints `stryker over its hook budget: N run(s) (M at the
re-test)`, and `--json` carries it as `overBudget: {runs, atRetest}`.
- **For a direct caller of the library:** `toGateConfig(config, dialect)`
  now takes the dialect as a required second argument. `GateOutcome` gains
  `'wait'` and `'defer'`, `StopGateOptions` gains an optional
  `fixersInFlight` and an optional `isPointerAbsolute`, as does
  `CommitGateOptions` (#349), and `GateInput` gains an optional
  `isFixerSeen`. A `defer` decision blocks and names the holding fixer as
  `fixerAgent`.
- **A repeat stop signal can no longer kill stryker before it saves
  (#358).** On a run's first stop signal the progress plugin swaps every stop
  listener for one that does nothing. It used to remove the old listeners
  first, which briefly left each signal with none, and so with its default
  action: a repeat SIGINT or SIGTERM landing then killed stryker with no
  partial incremental report and no "Forced exit". It now adds its listener
  before removing the others. Nothing to wire.

## What to wire

- Re-run `npx guardrails-core init --apply`. The hook matcher reaches you
  through the scaffold templates. The fixer agent files are owned by
  guardrails, so an agent file you edited is left alone: pass `--force` to
  replace it, or set its `tools` to `Read, Edit, Write, Bash` and copy the
  procedure items by hand.
- The same run writes `.claude/agents/guardrail-refactorer.md` and
  `.codex/agents/guardrail-refactorer.toml`. Until it does, a pointer names
  an agent that is not there; the main agent cannot spawn it, and the next
  block hands the finding back to the main agent.
- The same run updates the refactorer's prompt for the add-only grant. A
  refactorer file left at the old prompt still works, but it is told it
  may not create a module and hands back instead.
- The same run tells the Claude fixers what an absolute manifest path
  means. A fixer file left at the old prompt may look for a worktree's
  files in the session root.
- The same run updates the fast fixer's line on `guardrails/mutation-deferred`
  to cover a hook that ran out of time.
- The same run tells every fixer to run its check line last. A fixer file
  left at the old prompt that skips the line on a hand-back holds both gates
  for 5 minutes after its last call.
- Run `npx --no-install guardrails-core gate --mode=push --retest-all` once
  after upgrading (#254). A version before this one cached the timeouts past
  `retestLimit` as kills without examining them, and the cache would go on
  reusing them; this run re-tests every one.
- If `guardrails.config.json` sets `mutationTimeouts.retestLimit` to `0`,
  decide whether to keep it: on a warm run it now reports every unattributed
  timeout at push and ci rather than counting it killed, and on a cold one it
  re-tests them all.
- Start a fresh session afterwards: hooks and agents load at session start.
- If your fixers need an MCP tool, ask the developer to add it to
  `fixerTools` with a reason, then re-run `init --apply` so the fixer files
  carry it.
- Codex trusts hooks per path, by hash: run `/hooks` again in every new
  worktree or clone, or Codex skips the hooks without a word.
- If the repo holds `vitest` at `^4` only because the guidance said so, it
  may move to `^5` with `@stryker-mutator/vitest-runner` at `^10.1.1`. Check
  that a test you know kills a mutant still kills it after the bump.
- Nothing else. `structuralFixer` and `fixerTools` are the new config keys,
  and neither needs an entry.
