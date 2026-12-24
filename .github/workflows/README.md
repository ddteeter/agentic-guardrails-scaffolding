# Workflows & required settings

Four workflows (plus the `dependabot.yml` version-update config), hardened for
a **public** repository. The workflows are only half the story — several repo
settings are load-bearing for their security. Set them before relying on the
automation.

## Workflows

| File                     | Trigger                                 | Token scope                      | Notes                                                                                                           |
| ------------------------ | --------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ci.yml`                 | `pull_request`, push `main`             | `contents: read`, no secrets     | Fork-safe. The `build-test` job is the **required check** auto-merge waits on.                                  |
| `claude-code-review.yml` | `pull_request` (owner-authored only)    | read + PR/issue write            | Never runs on fork PRs (gated on PR **author** = `ddteeter`), so no untrusted content reaches it.               |
| `dependabot-pr.yml`      | `pull_request_target` (dependabot only) | per job, see below               | Classifies each Dependabot PR; safe ones squash-merge themselves after CI, the rest get a Claude impact review. |
| `release.yml`            | tag `v*`                                | `contents: write` in its one job | Builds and attaches the release tarball.                                                                        |

(The interactive `@claude` workflow was intentionally omitted: on a public repo
its `issues`/`issue_comment` events run on the default branch with a write token,
which is an owner-initiated footgun on fork PRs for little marginal benefit over
the auto-review.)

`dependabot-pr.yml` has five jobs. What each one trusts, and why, is in
[`docs/dependencies.md`](../../docs/dependencies.md):

| Job          | Runs when                                  | Holds                                                         |
| ------------ | ------------------------------------------ | ------------------------------------------------------------- |
| `classify`   | every Dependabot PR event                  | read token; runs `scripts/dependabot-classify.ts` from `main` |
| `auto-merge` | classify said yes                          | the automation App's token (`dependabot-merge` environment)   |
| `disarm`     | classify said anything but yes (or failed) | the automation App's token (`dependabot-merge` environment)   |
| `review`     | classify said no, on the PR's first event  | `ANTHROPIC_API_KEY` (`dependabot-review`), read-only token    |
| `post`       | review produced a screened comment         | `pull-requests: write`, no model, no key                      |

## Required repository settings

1. **Automation App** (Settings → Developer settings → GitHub Apps): no
   webhook; repository permissions **Contents: read and write** and **Pull
   requests: read and write**, nothing else (not `Workflows`, not
   `Administration`). Install it on this repository. It is not a bypass actor
   in the ruleset, so its merges wait on `build-test` like any other. A merge
   by the App starts workflows (CI's push-to-`main` run); a `GITHUB_TOKEN`
   merge would not. The secret is the App's downloaded `.pem` private key.

2. **Environment `dependabot-merge`** (Settings → Environments): deployment
   branches **`main` only**. Environment variable `AUTOMATION_APP_ID` and
   environment secret `AUTOMATION_APP_PRIVATE_KEY`. Under
   `pull_request_target` the jobs run as `main`, so only they can use it.

3. **Environment `dependabot-review`**: deployment branches **`main` only**.
   Environment secret `ANTHROPIC_API_KEY`: a key from its own Anthropic
   Console workspace, with a monthly spend limit. A review that fails within
   2 seconds at $0 was refused by the API: check billing in the Claude
   Console, then the key.

4. **Secret `CLAUDE_CODE_OAUTH_TOKEN`** (Settings → Secrets and variables →
   Actions) for `claude-code-review.yml`. Not exposed to fork PR runs, so it
   stays owner-only in practice. The Dependabot review no longer uses it.

5. **Ruleset on `main`** — **required** for auto-merge to be safe:
   - Require the **`build-test`** status check to pass. `gh pr merge --auto`
     merges only once required checks are green; **without a required check,
     auto-merge lands immediately** — so this is the real gate, together with
     the classifier's cooldown and publisher checks.
   - Branches need **not** be up to date before merging: Dependabot rebases
     only on a conflict, so a PR that is merely behind would wait forever.
   - Keep **0 required approvals**. Nothing in this pipeline approves.

6. **Allow auto-merge** (Settings → General → Pull Requests) — on, or `--auto`
   has nothing to arm.

7. **Actions → General**:
   - Default `GITHUB_TOKEN` permissions → **Read repository contents** (each
     workflow re-grants its own minimum; a read-only default is defense in
     depth).
   - **Turn off "Allow GitHub Actions to create and approve pull
     requests"**: the old auto-merge workflow approved its PRs; this pipeline
     never approves.
   - If actions are restricted to an allow-list, allow
     `step-security/harden-runner`, `dependabot/fetch-metadata`,
     `actions/create-github-app-token`, `anthropics/claude-code-action` (only
     `claude-code-review.yml` uses it), and `oven-sh/setup-bun`, which
     claude-code-action runs inside itself.
   - **Fork pull request workflows**: **"Require approval for all outside
     collaborators"** (tighter than the first-time-contributor default). A
     fork PR's CI run won't execute until you approve it — important because
     `npm ci` runs dependency install scripts.

8. **Settings → Code security**: Dependabot alerts and security updates on.

## Security model (why this is safe on a public repo)

- **Owner-only gates** on the Claude review workflow use fields GitHub sets
  (`user.login`) that outsiders cannot spoof.
- **`pull_request` (not `_target`)** for the review workflow → fork runs get a
  read-only token and no secrets; combined with the author gate it never touches
  fork content anyway.
- **`dependabot-pr.yml` is gated on the PR's author and head repository, never
  on `github.actor`**, which under `pull_request_target` is whoever caused the
  latest event and can be made to read `dependabot[bot]` on someone else's
  fork PR. `fetch-metadata` re-checks the author, the head commit's author and
  its signature, and fails otherwise; a push by anyone else onto a Dependabot
  branch therefore fails `classify`, and `disarm` turns auto-merge off.
- **No PR code runs where a secret is.** Every `dependabot-pr.yml` job checks
  out `main` only (the classifier is a sparse checkout of the script), runs no
  `npm` but the review's install of `main`'s own locked Agent SDK, and treats
  the PR's lockfiles and Dependabot's metadata as data.
- **What merges itself**: npm minor (≥ 1.0) and patch (not 0.0.x) updates,
  outside the `analyzers` group, every moved lockfile version ≥ 7 days old and
  published by an account that published the package before. Majors, 0.x
  minors, Actions bumps, analyzers, young versions, new publishers, and
  anything the classifier can't read wait for a person.
- **The Claude review assumes a prompt injection succeeds**: an egress-blocking
  fence it proves is up (twice) before the key is used, a locked Agent SDK
  and a Claude Code binary checked against a SHA-256, no shell, no write
  tools, a read-only token, structured output screened in a step with no key,
  and a separate `post` job that holds the only write token. Details in
  `docs/dependencies.md`.
- **All third-party actions are pinned to a full commit SHA**, with the version
  in a comment on the same line, so a moved tag can't swap in malicious code.
  Dependabot's `github-actions` ecosystem keeps the SHAs (and those comments)
  updated; an Actions bump never merges itself.

## Note

The owner login `ddteeter` is hardcoded in the workflow `if:` gates. If the
owner changes, update it in `claude-code-review.yml`.
