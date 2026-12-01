---
version: unreleased
supersedes:
  - search: 'cli.mjs ship'
    because: 'if it tells agents not to fast-forward local `main` while a ship is between its gate and its push (#263), that no longer re-runs the preflight: the pass record is no longer keyed by the base'
---

# Unreleased — what changed for an agent

## Behaviour that changed

- **A preflight pass survives the base branch moving (#263).** The pass
  record in `.guardrails/state/preflight-pass.json` was keyed by the tree
  fingerprint, which holds the merge-base with the base branch. When local
  `main` lagged the commit a branch forked from (a worktree cut from
  `origin/main`) and another session fast-forwarded it between ship's
  preflight and its push, the merge-base moved and the pre-push hook ran the
  whole preflight again on a tree it had just passed. The record is now
  keyed by the working tree, the guardrails-core version, the command list
  and Node, with no base: the commands build and test the tree, so where
  `main` points cannot change their verdict. A record written by an older
  version no longer matches, so the first push after the upgrade runs the
  preflight once more. The push gate's own pass memo keeps the merge-base,
  since its scope is the diff against it.
- **`ship.labelGatedChecks` in `guardrails.config.json` (optional, #264).**
  A list of check names that are human gates: checks that fail until
  someone adds a label or an approval, and re-run when they do. On
  `ci-red`, when every failed check is on the list, `diagnosis.advice` is
  the new value `wait`, whether or not the base moved, and `next` says
  "<check> is a human gate; clearing it re-runs it, so there is nothing to
  rebase, re-run or fix". Before, a moved base made the advice `rebase`
  even when a label was the only fix, which cost a push gate and a full CI
  run for nothing. One failed check off the list keeps the advice it had
  (`rebase` when the base moved), and so does a red run no listed check
  explains. Anything that reads `diagnosis.advice` should expect `wait`.
  Without the key nothing changes.
- **`ship --base` reaches the push gates (#262).** Ship runs the push gate
  itself and then pushes, which runs the pre-push hook's gate. Both are
  processes of their own, spawned with no flags, so a stacked branch's first
  ship, before its pull request existed, gated against the configured base
  and re-mutated its parent's files. Ship now hands a `--base` to both in
  `GUARDRAILS_BASE`, which any `verify` or `gate` run without `--base` takes
  as it would the flag (and says so: `verifying against <ref> (--base)`).
  Once ship opens the pull request, it records the PR's base in
  `.guardrails/state/base-refs.json`, so a "no PR" remembered earlier stops
  scoping later gates to the configured base.
- **A seed refused for an untraceable helper now says what could not be
  traced (#265).** When a changed test-support file's importers could not be
  traced, the push gate refused the mutation seed with only "the tests that
  import <helper> could not be traced", and stryker ran cold. The reason now
  names the file and the import that resolved to nothing, the module that
  could not be read, or the `mutationCache.maxTracedModules` cap.
- **A bundler query import is traced (#265).** A relative import such as
  `./terms.md?raw` or `./pre-push?raw` resolved to nothing, so every
  test-support change in a repo with one refused the seed. It now counts as
  the file before the query.

## What to wire

- **`mutationCache.runtimeModules` (#265), for a runtime that provides
  modules with no file behind them**, such as workerd's `cloudflare:workers`
  under `@cloudflare/vitest-pool-workers`. TypeScript cannot resolve one, so
  every trace that reached it failed and every test-support change ran
  stryker cold. If a seed refusal's reason says
  `imports "<name>", which resolves to no file; if the runtime provides it,
list it in mutationCache.runtimeModules`, add that exact name:

  ```json
  { "mutationCache": { "runtimeModules": ["cloudflare:workers"] } }
  ```

  List only modules the runtime itself provides. A name that a vitest or
  Vite `resolve.alias` maps onto a file in the repo is not one: the trace
  would pass over that file, and a test reaching it through the alias would
  keep a kill nothing re-checked.
