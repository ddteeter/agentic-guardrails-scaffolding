---
version: unreleased
---

# Unreleased — what changed for an agent

## New

- **`swift-bundle` checks the app as it ships.** At ci it archives the app,
  unsigned, and holds it to `app.bundle` in the Swift stack: the libraries it
  links or embeds, the entitlements its file asks for, and its size. It also
  fails an app with no `PrivacyInfo.xcprivacy`, and one that holds code of
  the stack's `debugTargets`. A stack with no `app.bundle` is not archived.
  To turn it on, start from `"bundle": {}`: the findings name each value to
  write, and **each one is the developer's decision**. What a signature
  carries is not checked. See "The app as it ships" in the adoption guide.

## Behaviour that changed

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
