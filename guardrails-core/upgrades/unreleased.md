---
version: unreleased
---

# Unreleased — what changed for an agent

## Behaviour that changed

- **A slow commit can be checked before it is made.** The PreToolUse hook gives
  the commit gate a few minutes. When it runs out, the deny now says to run
  `npx --no-install guardrails-core gate --mode=commit` in the background, then
  make the same commit: a complete pass is remembered for exactly that commit.
  Stage everything first. An unstaged edit or an untracked file beside the
  commit means no pass is remembered. A commit that passed in the hook is also
  no longer checked a second time by git's own.
- **A killed `fallow dupes` or `npm ls` blocks.** Each read as a clean check.
- **`ship` works where `gh auth status` is wrong about the token.** A Claude
  cloud session's `GH_TOKEN` is called invalid by `gh auth status`, though
  gh's other calls work, and `ship` stopped there. It now reads the repository
  before it believes that. Reading does not show that the token may open a
  pull request: when a later gh call ends a ship, the last line of its tail
  names the call.
- **`ship` reads pull requests and checks through GitHub's REST API**, which
  a Claude cloud session allows and GraphQL it does not. What differs for you:
  - `green` takes at least two minutes after the push. Ship waits that long
    for CI to register its checks, so one that starts late is not missed.
  - A commit nothing was reported on is `error`, not `green`, in a repository
    with active workflows. A change that every workflow's path filter leaves
    out ends this way: look at the pull request.
  - A read that fails, or a listing with a row or page missing, is tried
    again and then is an `error`. It is never read as green.
  - A workflow run waiting for approval (`action_required`), or ended in any
    way but `success`, `skipped` or `neutral`, is `ci-red`.
  - A closed or merged pull request is not reused. Ship opens a new one and
    names the old in `warnings`; `--rerun-failed` refuses.
  - Without `--title` and a body file, the title is the last commit's subject
    and the body is the only commit's own, or a list of the commits.
  - `tail` lists each check and how it ended, not `gh`'s table.
- **`ship --attach` stops before the push where it cannot work.** Uploads
  still need GraphQL. Ship without `--attach` in a cloud session.
- **A gate says when it could not read the branch's pull request.** `verify`
  and the commit, push and CI gates then use the configured base, which is
  wider: a stacked branch is verified against its parent's work too. Pass
  `--base=<ref>` to name its base. A repository that is not on GitHub, or a
  machine with no `gh`, hears nothing.
