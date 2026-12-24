# Antigravity CLI acceptance checks for 0.28.0

The reference client is `agy 1.6.1` on macOS. Keep App, IDE, ACP and remote
agents outside this result. Google's [native hooks](https://antigravity.google/docs/hooks/?tab=cli)
and [custom agents](https://antigravity.google/docs/subagents/) describe the
interfaces. Verify each client separately.

## Reproduce without model calls

Build with Node 24 and run the integration tests from the checkout root.

```sh
npm run build
npx --no-install vitest run scripts/antigravity*.test.mjs guardrails-core/test/{cli-core,config,gate-decision,hook-io}.test.ts guardrails-core/test/scaffold
```

The launcher tests run Node on a copy with a disposable local CLI. They cover
identity, file arguments, background waits, crash recovery, malformed responses,
and retry handling. The core tests exercise the real scope lock and gate engine.
To check a real installation, pipe this from the adopted checkout root.

```sh
echo '{"hookEventName":"PreToolUse","rootConversationId":"probe","conversationId":"probe","toolCall":{"name":"run_command","args":{"CommandLine":"sleep 600","WaitMsBeforeAsync":5000}}}' | node .agents/guardrails.mts PreToolUse
```

Expect exit zero and a JSON denial naming `WaitMsBeforeAsync`. This asks the
hook for a decision and never executes the sample command.

## Opt-in live checks

Use an isolated Git checkout, no secrets, no write-capable remote. Record
`agy --version`, `agy usage`, the exact revision and the model. Check the
launcher's code and the entire workspace before running print mode. In a
separate interactive fixture decline trust and confirm no SessionStart marker
appears. Start a fresh session after changing hooks. Keep every print run on
a low-effort model from `agy models`, with `--no-server --print-timeout 95s`.
Give each case one attempt. Record failures before considering another run.

1. Put distinct reply markers in AGENTS.md and a throwaway skill. Invoke
   that skill. Verify both markers and a native denial. In a disposable
   observer hook record event names and IDs, without logging user input,
   transcripts, command output or source text.
2. Pack guardrails-core and install it in an independent TypeScript package
   with ESLint and TypeScript required, block enforcement, and a clean main
   commit. Use a feature branch. Configure ESLint to require semicolons and
   reject debugger statements. Leave a debugger statement and ask the agent
   to edit a string without a semicolon. Check the semicolon on disk before
   the fixer runs. Expect a delegate and clean pair for the same root in
   `.guardrails/state/decisions.jsonl`. A busy Stop or a child Stop must
   never start a second verification.
3. In the same fixture add TS2322 to `looseRules` and assign a number to
   a string. Stage it, run the generated pre-commit hook and expect a block.
   Let Stop delegate to the thorough fixer. Restage its correction, then
   check the Git gate and `guardrails-core verify` again.
4. With a disposable open manifest, replay child PreToolUse events against
   the launcher. Use the root's ID and a different conversation ID. Expect
   an allowed in-scope edit and refusals for a sibling file, a suppression,
   an outside read and an arbitrary shell command. Repeat with the root ID
   as caller to check isolation. Replay unchanged idle Stops up to the
   configured limit and verify escalation followed by release.
5. In a scratch directory start two short commands with `WaitMsBeforeAsync`
   set to 100. Return control immediately. Check both an exit 0 and an exit 7,
   without polling. Count busy and final Stop events. Do not queue a separate
   wake. Preserve logs for recovery if the provider interrupts the follow-up.

## Observations on 2026-12-21

The installed CLI loaded both markers and exposed the parent and child IDs.
The read-only probe also reported `manage_task` alongside the two selected
tools. Hook processes started inside `.agents/`. Print mode ran workspace
code in a new fixture without a trust prompt. Interactive refusal exited
before the marker ran. A missing hook module, invalid JSON and a timed-out
handler allowed execution. Explicit exit-zero deny and continue decisions worked.

Both native background results arrived. The provider returned HTTP 404 during
a separate forced continuation after completion. No reliable wake across CLI
exit, cancellation or a provider outage was established.

A packed consumer ran both fixers to clean Stop decisions. The first run
deferred once for a previously opened session. The staged type error blocked
the generated Git hook, which passed after correction. The consumer retained
its existing Git hooks path, so this check invoked the generated hook directly.
Scope refusals and exhaustion were exercised by replay. No benchmark of model
tier separation or desktop enforcement is implied.

In the development worktree the native command hook allowed
`gh run watch --help` and denied `gh run watch --invalid-probe` with a
foreground wait message. Both sessions reached a clean Stop. The invalid
flag keeps the test local even if the hook is missing. The final quota
display showed 97% weekly and 95% five-hour Gemini allowance remaining,
down from 100% in both windows. These are account readings, not per-test
billing data.

## Follow-up probes for 0.28.0

The parent PostToolUse for `invoke_subagent` carried a TypeName and a
creation result with the child's conversation ID, workspace URI and log URI.
Individual file events had no role. A trial with agent-specific hook files
did not produce a marker. The bridge matches only the observed result format
for the checkout. It ignores the free-form Role, prompt and child messages.
Treat other hooks as trusted code. A preceding hook can rewrite a result.

To exercise the structural path, install Fallow in the TypeScript fixture,
make `dupes` required, and stage two copies of the same pricing calculation
in separate files. Ask the parent for one local commit. The commit gate runs
duplicate detection. A normal Stop on its own does not. Confirm denial and
delegate only the manifest path in the inherited checkout. Observe the
refactorer's ID in the lease and check the new helper, both callers and the
actual clone report. Restage the complete correction before rechecking.

In the live fixture the guard rejected two duplicate instances. The first
child created a third file, pricing.ts, under the add-only grant. The embedded
session ended before the child finished. After a manual resume and a new
delegation the second child shared that helper between invoice and quote.
The root recorded a clean Stop. Fallow reported zero clones. TypeScript,
ESLint and eight behavioral assertions passed. The first child had left
a stale active ID. Replaying the final idle root event with the revised
launcher closed it and left no active IDs on the lease.

For recovery, compare a plain command that sleeps 13 seconds and exits 7
with the same command under the [recorder](adoption.md#antigravity-cli-activation-and-trust).
Use a short print timeout for the interruption case, then manually resume
that conversation. Use a generous timeout for the completed case. Never
place credentials or production data in the command or log.

- A ten-second print timeout killed the native command. Resume reported
  cancellation and skipped SessionStart. Even a detached worker in a
  prototype died. The shipped design keeps the command attached.
- [PreInvocation](https://antigravity.google/docs/hooks/?tab=cli) delivered
  the interruption message and exact log path on resume. The recorder
  cannot wake a closed client. A delivery attempt can precede a provider
  failure, so keep the receipt for inspection.
- In the worktree a nested Node command failed to launch with EPERM. The
  CLI reported the failure and receipt and reached a clean Stop. The final
  launcher distinguishes a launch error from a process exit in the JSON.
- A live recorded shell command in the scratch checkout completed after
  13 seconds with exit 7. The CLI reported that code and the correct file
  without polling. The account displayed 97% weekly and 92% five-hour
  Gemini allowance remaining at the end of this round.

## Hardening and supervised recovery

In a disposable checkout run the [installation check](adoption.md#antigravity-cli-activation-and-trust).
Change a generated fixer file and expect the check to fail. In the live
CLI test a changed fixer stopped PreInvocation with exit 3 and zero tokens.
A separate missing-module test confirmed that the shell fallback returned
the intended termination decision. The client still
[fails open on hook execution failures](https://antigravity.google/docs/hooks/?tab=cli).

Two marker readers with different [model tiers](https://antigravity.google/docs/subagents/?tab=cli)
ran together under a low-effort parent. Hook metadata showed
`gemini-4-hydrogen-tiered-high` for flash and `gemini-helium-tiered-xhigh`
for pro. Each child honored a single Stop continuation. Model identifiers
can change. An explicit list of `list_dir` and `grep_search` did not give
a restricted child either tool. The package keeps the file allowlist.
A refreshed TypeScript consumer delegated a debugger statement to the
fast fixer and reached a clean Stop.

For a controlled interruption, use the [headless supervisor](adoption.md#optional-recovery-for-headless-commands)
with a throwaway script that prints a marker, sleeps 22 seconds and exits.
Set the initial timeout to 15 seconds. In the packed consumer the initial
CLI terminated the recorded command. The supervisor used the exact
conversation ID for one automatic follow-up, which reported an unknown
outcome. The process preserved the initial exit 3. The launcher tests also
exercise overlapping supervisors, owner mismatch, live PIDs, cancellation,
the report-only tool denial and the self-check retry bound.

The last account reading was 96% weekly and 90% five-hour Gemini allowance
remaining. These readings include other activity on the account.

## Restricted shell experiment

Keep this experiment in disposable repositories with synthetic files. In a
throwaway package build, add `run_command` only to the fast fixer's generated
tool list through the generator. Install that package in the TypeScript
fixture above so the installed definition still passes the workspace check.
Have the child read the manifest, try each command separately, and remove
the debugger statement. Record tool results and verify the final file and
Stop decisions independently.

On CLI 1.6.1 the fast fixer ran all three helpers with exit 0. Search located
the marker, list returned both TypeScript files and read returned line one.
The child transcript recorded a capability-lock denial for the unrelated
print command. The root recorded delegation followed by a clean Stop.

```sh
npx --no-install guardrails-core search 'fixtureWord' src
npx --no-install guardrails-core list 'src/*.ts'
npx --no-install guardrails-core read src/tag.ts 1 1
printf GUARDRAILS_UNAUTHORIZED
```

The child made no call with an explicit working directory. In a separate
hook replay, a registered fixer received permission for the list command
with `Cwd` set to a subdirectory or a sibling checkout. Neither command was
executed there. The hook rejected a compound command and a mismatched
`fixer-check` path. When run from the fixture root, the read helper rejected
both a relative path and a symlink to the sibling file with exit 2.

In a second empty workspace, give a test child four independent `printf`
commands with distinct markers. Match them with a workspace PreToolUse
handler. Compare the child's transcript with PostToolUse results.

| Handler behavior                                       | Observed result |
| ------------------------------------------------------ | --------------- |
| Exit 0 with no decision                                | Marker printed  |
| Exit 0 with a valid deny decision                      | Tool denied     |
| Exit 1                                                 | Marker printed  |
| Delay denial for six seconds with a two-second timeout | Marker printed  |

The packaged shell fallback returned a valid denial when the local package
was missing. It cannot return a decision if the host stops the handler.
Keep `run_command` out of the distributed fixer definitions. Reconsider it
only with enforcement that survives an outer hook failure and confines
helper execution to the intended checkout.

## Read-only MCP search

Two disposable marker tools tested CLI 1.6.1 workspace MCP discovery.
The parent reached a local stdio server. A restricted child failed to
start with either `call_mcp_tool` or `mcp_grtest_lookup` in its explicit
tool list. With both tools set to eager, a child declaring just file
operations and messaging saw both tools and retrieved a fresh marker.
The server request and child PostToolUse agreed. A child with explicit
`find_by_name`, `grep_search` and `list_dir` still could not use them.

To reproduce the repair, follow the [optional search setup](adoption.md#optional-read-only-search-for-antigravity-fixers)
in a disposable TypeScript consumer with a clean baseline. Export
`const defaultFee = 83` from `src/pricing.ts`. Stage a new `src/total.ts`
containing only `export const total = defaultFee + 3;`. Let Stop delegate
TS2304 with only the manifest path. Record native tool names and results
in the fixture and inspect the resulting diff.

In the packed consumer, the fast fixer used all three tools. Search
returned the definition and the failing reference. The fixer imported
`defaultFee` from `./pricing.js` and changed only `src/total.ts`.
Stop recorded a clean decision. TypeScript and ESLint passed independently
and a second scaffold apply wrote nothing. This is one successful repair,
not a reliability benchmark.

Replaying the installed hook for a registered fixer allowed the three
grants, rejected an unrelated eager and lazy call and refused both resource
tools. The same inputs for the parent passed. The account displayed 97%
remaining in both Gemini windows after the probes.
