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
