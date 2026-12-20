---
version: unreleased
---

# Unreleased — what changed for an agent

**An analyzer can be capped below ci (#182).** An `analyzers` entry's object
form takes `until`, the highest rung the analyzer runs at, beside `rung`, the
lowest: `{"stryker": {"mode": "required", "rung": "push", "until": "push"}}`
runs stryker at the push gate and not at `gate --mode=ci` or `verify`. Each
rung that skips a capped analyzer prints `guardrails: skipped by config at
<rung>: <names>.`, and the run log records the skip as `ceiling`. An `until`
below the floor is a `guardrails/analyzer-ceiling-below-floor` error, and the
analyzer runs uncapped. Nothing changes for a config without `until`.

## Behaviour that changed

- None for a config without `until`.

## What to wire

- If your CI runs a tool over the whole scope in a job of its own (a sharded
  mutation workflow, say), you may cap that analyzer with `"until": "push"`
  so the ci gate stops repeating it (#182). Leave it out otherwise.
- Nothing else. `until` is the one new config key, and it needs no entry.
