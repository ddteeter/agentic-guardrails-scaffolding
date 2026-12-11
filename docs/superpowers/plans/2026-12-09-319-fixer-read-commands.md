# Plan: #319 — fixers can search, list and read again

Base: main @ 27820c4. Design: #319, comment "Agreed direction (developer, 2026-12-08)". The live Codex check (#319, 2026-12-09) confirmed that a locked Codex fixer cannot read a file at all. One PR. It blocks the next release.

## What this PR delivers

A confined fixer gets three read-only guardrails commands beside its `fixer-check` line, on every host that gives it a shell:

```text
npx --no-install guardrails-core search '<regex>' [path]
npx --no-install guardrails-core list ['<glob>']
npx --no-install guardrails-core read <file> [from] [to]
```

- The capability lock allows them through a hook-side lexer that fails closed.
- The fixer prompts teach them on all three hosts.
- A drift guard fails when a fixer declares a tool its host won't grant.
- An optional, developer-owned `fixerTools` config grant lets named MCP tools through the lock, and `init` writes them into the generated fixer definitions.

## Decisions

Developer decisions are marked (dev); the rest are the planner's and are open to veto.

1. **fixerTools is in this PR** (dev, 2026-12-09).
2. **The lexer's deny-list applies outside quotes only** (dev, 2026-12-09).
   - A line is words separated by single spaces.
   - A word is either a bare word from `[A-Za-z0-9_./:=-]` or one single-quoted string holding any character except `'` and a newline.
   - Everything else denies the call:
     - a newline anywhere;
     - a tab;
     - a double quote;
     - a backslash outside quotes;
     - any of `; & | < > $ \` ( ) * ? [ ] { } ~ , @ % # !` outside quotes;
     - a quoted string with text attached, such as `'a'b`.
   - Single-quoted text is literal in POSIX `sh` and in PowerShell, and with no `'` inside it the PowerShell `''` escape cannot occur.
   - Bare `,` and `@` are excluded because PowerShell reads them as array and splat syntax. Glob characters are excluded because `sh` expands them, so a glob must be quoted.
3. **The launcher becomes `npx --no-install guardrails-core` for every fixer line, `fixer-check` included.**
   - A plain `npx` can stop at an install prompt, and Codex's `write_stdin` answers that prompt without a PreToolUse event.
   - The old `npx guardrails-core fixer-check …` line stops being allowed. Fixers only ever copy the line from a pointer, and the pointers change in the same PR.
4. **The hook checks the shape; the command checks the paths.**
   - The hook allows a lexed line whose first three words are the launcher and whose fourth is `search`, `list` or `read`, from a capability-locked caller.
   - The command itself resolves the checkout from its cwd (`resolveRepoRoot`). It realpaths every path argument and refuses any path outside the checkout or inside `.git`, with exit 2.
   - `fixer-check` keeps its exact-equality allow, against the line an open manifest produces.
5. **Read-only commands are not a report.** Only the `fixer-check` line sets `isReport` (decision 22 of the #287 refactorer plan). A `search` must not end the fixer's "still working" window.
6. **Commit-gate stand-down.** `gatePreToolUseCommand` returns silently on any line that lexes as a guardrails read-only command, before the bypass and git-write checks. Otherwise `search 'git commit --no-verify'` would trip `isAssembledBypass` or `isShellGitWrite`.
7. **Exec safety.** Every git call:
   - is spawned with no shell, via `Exec`;
   - gets an environment with `GIT_*` stripped (memory: git hook env gotcha);
   - passes `-c core.fsmonitor=false`, plus `--no-textconv` on `grep`;
   - gets no stdin.

   Output is capped at 200 result lines and 64 KiB, and a cut ends with `… truncated: narrow the path or pattern`.

8. **The three commands:**
   - `search`: `git grep -n -I -E --untracked --no-textconv -e <regex> -- <path>`. The path defaults to `.`. Exit 0 with matches, 1 with none, 2 on bad input.
   - `list`: `git ls-files -z --cached --others --exclude-standard`, deduplicated and sorted, then filtered with `path.matchesGlob` when a glob is given.
   - `read`: `fs.readFile` of a realpath-confined regular file, output as `cat -n` style lines. It caps at 400 lines per call; `from`/`to` page through. A binary file (NUL in the first 8 KiB) is refused.
9. **The tools each host declares.**
   - **Claude:** fixers declare `Read, Edit, Write, Bash`. `Grep` and `Glob` come out, because declaring `Bash` removes them on macOS, Linux and WSL. `Read` stays, so on Claude `read` is a fallback.
   - **Codex:** no tools list. `read` is its only reader.
   - **Copilot:** keeps `read, edit, search`, with no `execute` until PR 2b. Its prompt text says to use the `search` tool and does not teach the commands.
10. **fixerTools shape:** `fixerTools: [{ "name": "mcp__<server>__<tool>", "reason": "…" }]`.
    - Only names matching `^mcp__[\w-]+__[\w-]+$` are accepted.
    - A malformed entry is dropped (fail closed) and reported by `sanctions-check`, as `sanctionedFiles` entries are.
    - The fixer scope-lock already denies edits to `guardrails.config.json`.
    - The hook allows a locked caller's MCP call whose name is in the list.
    - `init` adds the names to each Claude fixer's `tools` line and to each Copilot fixer's `tools` list as `<server>/<tool>`. Step 8 checks that mapping against GitHub's custom-agent docs before writing it.
    - Codex relies on the hook alone. Claude's scope-check matcher stays without `mcp__`: a Claude fixer has only the MCP tools its `tools` line names.
11. **The drift guard is a static table, `test/drift/host-tool-grants.test.ts`.** No host's tool list can be probed in CI without credentials.
    - The table holds each host's grant rules: Claude, where `Bash` removes `Grep`/`Glob`; Copilot's aliases; Codex, with no list.
    - Each rule cites its source URL.
    - The test asserts that every plugin agent and every generated host file declares only tools the table grants.
    - Live step 10 gains a line: on a host upgrade, check the session's tool list against the table.

## House rules that trip plans here

Validate example code against these before handing it to an agent: cognitive complexity 15, no `== true`/`=== false` comparisons, unicorn abbreviations (`args` → `arguments_` is not wanted, so name things fully), `@typescript-eslint/strict-boolean-expressions`.

`scopeCheckCommand` and `gatePreToolUseCommand` are near the complexity limit, so new logic goes in helpers. Do not move the `Stryker disable` lines at `cli-core.ts` `isReadTool` and `isShellGitWrite`: a `count: 3` sanction covers them. A new devDependency means reconciling both knip and fallow (memory). Equivalent mutants come to the developer as a sanction question.

## Steps

Each step is TDD: a failing test first, then the code. "Done" means the step's tests pass and `npx --no-install guardrails-core verify` is green on the touched files. Commit per step: `git add` and `git commit` as separate commands. A commit that stages source may run Stryker under the mutation lock. The PreToolUse commit hook can time out at 240 s (#317); retry once.

### 0. Setup

Worktree `.claude/worktrees/319-fixer-read`, branch `319-fixer-read`, `npm ci`. Done: `npm run build` passes.

### 1. The lexer — `src/fixer-command.ts`

`parseFixerCommand(line): { command: string; arguments: string[] } | undefined`. It returns a value only for `npx --no-install guardrails-core <command> …`, with `command` one of `search|list|read|fixer-check`, and words as decision 2 defines them.

Test (`test/fixer-command.test.ts`): an `it.each` table.

- **Allowed:** `search 'a|b$' src`; `list '**/*.ts'`; `read src/a.ts 10 40`.
- **Denied:**
  - `;`, `&&`, `|`, `>` and `$(…)` outside quotes;
  - a newline inside quotes;
  - a double-quoted argument;
  - `'a'b`;
  - a bare `*.ts`;
  - a bare `a,b`;
  - a tab;
  - a trailing space;
  - the plain `npx guardrails-core` launcher;
  - an unknown command;
  - a `'` inside quotes (unbalanced).

Each denied row names the shell reading it guards against.

### 2. The launcher

`fixer-check-line.ts` `LAUNCHER` becomes `npx --no-install guardrails-core`. Update `fixerCheckNote` (`gate-decision.ts`), the strict-equality tables in `cli-core.test.ts` (around `:9879-10160`), `scope.test.ts`, the pointer tests (around `:10714`), and docs that print the line (`documentation-invocation.test.ts` must stay green). Done: pointers print the new line, and the old line is denied.

### 3. The commands — `src/fixer-read.ts`

`runSearch`, `runList` and `runRead` take `{ exec, root, arguments }` and return `{ code, stdout, stderr }`. Add `confinePath(root, argument)` (realpath; outside the checkout or inside `.git` returns `undefined`; macOS `/private` handled as in `swift-pack/analyzers.ts` `rootForms`), the env stripping, the caps and `-z` parsing.

Test (`test/fixer-read.test.ts`): a temp git repo, spawned with `GIT_*` stripped.

- matches, no match, and the cap;
- `--untracked` sees a new file, and an ignored file is not seen;
- a symlink out of the repo is refused;
- `..` is refused;
- `.git/config` is refused;
- `read` pages and refuses binaries;
- `list` filters by glob;
- argument-count errors exit 2.

### 4. CLI registration

Add `search`, `list` and `read` to `PLAIN_COMMANDS` and the usage text. They pass the outside-repo install check like `fixer-check`. Test in `cli-core.test.ts` beside "runCommand — fixer-check": exit codes and stdout.

### 5. The lock allows them

In `capabilityDenial`, add a helper `isReadCommandCall(toolName, command)`: `SHELL_TOOLS` matches and `parseFixerCommand` gives `search`, `list` or `read`. It is not part of `isCheckLineCall`, so `isReport` is untouched (decision 5).

Test: extend the "scope-check allows one shell line" table.

- **Allowed:** each command, from a fixer with no loop open and with a loop open.
- **Denied:** `ls`, `git grep`, `cat`; `search 'x' ; ls`; and the plain-`npx` form, each still logging a `capability` row.
- `search` does not write the report heartbeat.

The same must hold through the Copilot `didDenyLockedCapability` path.

### 6. The commit gate stands down

`gatePreToolUseCommand` returns silently for a line that `parseFixerCommand` accepts as a read command (decision 6). Test: `search 'git commit --no-verify'` and `search 'a|git push'` neither trip `isAssembledBypass`/`isShellGitWrite` nor run the gate, under the Claude and Copilot dialects.

### 7. fixerTools config

In `config.ts`, add `FixerTool`, `parseFixerTool` (via `parseEntryList`), `RepoConfig.fixerTools`, and `loadConfig` picking valid entries. `sanctions-check` surfaces malformed ones.

Hook: `capabilityDenial` allows an `mcp__` call named in `config.fixerTools`. Scope-check loads no config today, so it loads `fixerTools` only, and only when the caller is locked and the tool is `mcp__`. That costs one file read on that path alone.

Tests:

- `config.test.ts`: valid; blank reason; non-MCP name; duplicate.
- `cli-core.test.ts`: a granted MCP call is allowed for a locked fixer, and an ungranted one is denied.

### 8. init writes the grant

`detect.ts` reads `fixerTools` into `RepoFacts`. `buildDesiredFiles` rewrites:

- each Claude fixer template's `tools:` line, with the names appended;
- each Copilot fixer's `tools:` list, with `<server>/<tool>` items. Check that form against GitHub's custom-agent docs first, and record the URL in a comment.

OWNED checksums follow the rewritten content. Tests in `templates.test.ts` and `init`/`plan` tests:

- with no grant, the output is byte-identical to today's template;
- a grant appears in both hosts;
- the Codex files are unchanged.

### 9. Agent sources and prompts

In `guardrails-plugin/agents/*.md`:

- frontmatter `tools: Read, Edit, Write, Bash`;
- replace the "Search for things" (fixer step 3), "Find, do not guess" (thorough) and refactorer step 2 text with the three command lines and when to use each;
- in "Check your work", replace "Every other shell command is denied" with the four allowed commands.

Copilot wording follows decision 9. Make `sync-agents.mjs` emit any per-host differences. Rebuild, then commit the regenerated `.github/agents/` and `guardrails-core/templates/`.

Update the tests that pin the old lists:

- `plugin-agents.test.ts` `:235-241`, `:306-311`;
- `templates.test.ts` `:73`, `:207-219`;
- `plugin-hooks.test.ts` `:88-104`;
- `codex-hooks-config.test.ts` `:74-81`.

### 10. The drift guard

`test/drift/host-tool-grants.test.ts`, as in decision 11, with a header docblock in the style of the other drift guards. Prove it would fail: a fixture agent declaring `Grep` beside `Bash` fails it.

### 11. Docs

- **`docs/live-loop-verification.md` step 10:**
  - the commands are allowed and `ls` is still denied;
  - `search 'x' ; ls` is denied;
  - a Codex sub-step;
  - the note that Codex trusts hooks per path, so every new worktree or clone needs `/hooks` approval again;
  - the host-upgrade tool-list check.
- **`guardrails-core/upgrades/unreleased.md`:** the new commands, the launcher change, fixerTools, and the Claude tools-line change.
- **`docs/adoption.md`:** the host confinement table, and a `fixerTools` section beside `sanctionedFiles`.
- **`README.md:102`.**
- **The `scope.ts:58-62` comment.**
- **CLAUDE.md:** "Editing the loop" gains the fixerTools ask-first rule, the same contract as sanctions. The developer grants it; the agent asks.

### 12. Live check (after the PR is green, before merge)

In a throwaway worktree:

- **Claude** (`claude -p`, as 11a ran): a fixer runs `search`, `list` and `read`. `ls` and `search 'x' ; ls` are denied.
- **Codex** (`codex exec --trust`, with hook trust approved by the developer): the same.

Record a Run paragraph under step 10.

## Execution

Fresh Opus agents in the worktree, run one after another, because they share `cli-core.ts` and the test files:

- **Agent A:** steps 1–6.
- **Agent B:** steps 7–8.
- **Agent C:** steps 9–11.

Each gets this plan by path and section, and the base commit. A failure goes to a fresh, small fixer agent with the failure output and the diff. The coordinator session runs ship and the step-12 live check. The push goes through coordinator-28 in a gap it names, with one background `npx --no-install guardrails-core ship --body-file=<f>`.

## Not in this PR

- Copilot `execute` (PR 2b).
- Copilot refusal rows (`didDenyLockedCapability` logs none).
- Shell-based search CLIs as fixerTools.
- #321 (re-export clone evidence) and #322 (peer-range routing).
- The out-of-scope list in the session brief.

## Risks

- **A host reads a bare word differently from the lexer.** Mitigation: the bare set is minimal, and the table tests name the shell reading each row guards against.
- **PowerShell's `--%` and `-` parameter parsing.** `npx` is an external command there, so its arguments pass through as text. Step 1 adds a row for `--%`.
- **`path.matchesGlob`** is already used in `verify/index.ts`. The engines floor is Node >=24.8. Confirm it is stable there.
- **The Copilot `tools` naming for MCP is unverified.** Step 8 checks it before writing the code.
