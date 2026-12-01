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
