# Dependencies

How this repo's dependencies stay current, what merges itself, and why that
is safe enough. The configuration is `.github/dependabot.yml` and
`.github/workflows/dependabot-pr.yml`; this file explains them and does not
restate them. The pipeline is a port of dialed.run's; the repo settings it
needs are in `.github/workflows/README.md`.

## What happens to an update

1. **Dependabot opens a PR**, weekly and seven days behind each release.
   Security updates skip the wait, and their minor and patch fixes share one
   PR. Majors outside a family (vitest, stryker, eslint) get a PR each, so one
   the tree can't take yet fails alone.
2. **`dependabot-pr.yml` classifies it** with `scripts/dependabot-classify.ts`,
   run from main under plain `node`. It merges itself only if every package
   it names is an npm update semver calls compatible (a minor at 1.0 or
   above, or a patch anywhere but 0.0.x), none is an analyzer, and every
   version it adds or moves in the lockfile, named or not, is at least seven
   days old on the registry and was published by an account that published
   that package before. A registry answer or lockfile it can't read holds the
   PR. On a yes, auto-merge is armed on the exact commit classified, and
   GitHub squash-merges it once `build-test` passes, as the automation App.
   Every later Dependabot push is classified again; when the answer is not a
   yes, `disarm` turns auto-merge off and comments why.
3. **Anything else waits for you**: majors, 0.x minors, 0.0.x updates, a
   version under seven days old (a security update skips Dependabot's
   cooldown, not this one), a new publisher, every GitHub Actions bump
   (actions run with this repo's secrets), and **the `analyzers` group**.
   Claude posts an impact review on the PR's first event: a verdict, the
   breaking changes, whether each touches this repo (with file and line), and
   its sources. It is advisory. Read the sources before trusting it.

**Why analyzers never merge themselves.** guardrails-core hardcodes rule ids
and suppression syntax from eslint and its plugins, typescript-eslint,
stryker, knip, fallow, jscpd and dependency-cruiser. The drift guard catches a
rule id that no longer exists; it cannot tell whether a new rule should be
classed loose in `loose-rules.ts`, or whether a suppression syntax
`audit.ts` watches for changed. That is CLAUDE.md's "Upgrading leveraged
tools" review, and a person does it. The classifier holds the group by name
and any analyzer the lockfile moves, whichever group it came in; its list is
held equal to `dependabot.yml`'s `analyzers` patterns by a test.

**When a self-merging PR fails**, nothing merges and the PR stays open. Fix
it on Dependabot's branch, or close it and let next week's run try again.
**When a family can't move yet**, close its PR with a comment, or add an
`ignore` for that major in `dependabot.yml` saying why and until when.
**When a review failed** (before the key existed, say), re-run its failed
job; a push to the branch does not rerun it. One that fails within 2 seconds
at $0 was refused by the API: check billing in the Claude Console, then the
key.

**Bumping the review's Agent SDK** is by hand: Dependabot does not watch
`scripts/dependabot-review/`, and its pin is separate from the root's
devDependency on the same SDK, which is only for types. Move all of it in one
commit:

1. Set the exact version in `scripts/dependabot-review/package.json` and run
   `npm install --package-lock-only` in that folder.
2. Set `CLAUDE_CODE_VERSION` in the `review` job to what
   `npm view @anthropic-ai/claude-agent-sdk@<version> claudeCodeVersion`
   prints.
3. Set `CLAUDE_CODE_SHA256` to the `linux-x64` checksum in
   `https://downloads.claude.ai/claude-code-releases/<claude-code-version>/manifest.json`.
4. Check that the SDK loads as the job installs it, since nothing in CI does.
   In that folder: `npm ci --ignore-scripts --omit=optional`, then
   `node -e 'import("./review-core.ts").then((m) => m.loadQuery())'`, which
   prints nothing.

The review runs Claude Code's `opus` alias, so a new Opus model arrives with
this bump.

## Security review

This is a public repository: anyone can fork it, open a PR, and write the
release notes Claude reads. Each part below says what it trusts.

**Gates are on the PR's author, never on `github.actor`.** Under
`pull_request_target` the actor is whoever caused the latest event, and
there is a public technique for making Dependabot the actor of a
`synchronize` on someone else's fork PR (BoostSecurity, "Weaponizing
Dependabot"). Every job checks `pull_request.user.login` and the head
repository. fetch-metadata checks the author, the head commit's author and
its signature again, and fails otherwise. Its `skip-*-verification` inputs
are never set.

**No PR code runs where a secret is.** `pull_request_target` runs main's copy
of the workflow with this repo's secrets, so those jobs check out nothing
but main, run no npm but the review's one install of main's own locked Agent
SDK, and treat what they are handed as data. The PR's code runs only in CI's
`pull_request` jobs, which Dependabot runs with a read-only token and no
secrets.

**The App is a credential.** Its key in the wrong hands can merge arbitrary
code to main, so it is kept small: two permissions, no `workflows`, one
repository, not a bypass actor (its merges wait on every required check), in
an environment only main can use, minted only in the two jobs that need it.
Without `workflows` it most likely cannot merge a PR that edits
`.github/workflows/`, so Actions bumps stay manual on both counts.

**The classifier's output can't be steered by what it reads.** It writes
`merge` last, after a held list closed by a random delimiter, so no text a
reason carries (a package name, a version) can set it.

**The Claude review reads text an attacker may have written.** Release
notes, changelogs and package metadata are written by whoever publishes the
package, including someone who has taken over a maintainer's account. So the
review job is built on the assumption that a prompt injection succeeds, and
limits what one can do:

- **No write access**: its token is read-only, and the answer leaves as
  structured output, handed as a job output to a separate job, with no model,
  that posts it.
- **No outbound network but a short list**: `harden-runner` blocks
  everything except the hosts the job installs from and Claude reads from
  (GitHub and the npm registry), none of which shows a stranger what was
  requested. `harden-runner` itself fails open, so the job proves the fence
  before the key reaches any step, and again just before Claude runs: two
  hosts off the list must be unreachable and `sudo` gone, or the job stops.
- **Checked programs, the script's settings only**: the job installs the
  Agent SDK from the lockfile in `scripts/dependabot-review/`, with no install
  script and before any step has the key. It fetches Claude Code, checks it
  against a SHA-256 in the workflow, and the script starts that one. This
  repo's own Claude settings are not loaded (setting sources: `user` only), so
  its hooks do not run and the Read rules in `options.ts` are the ones that
  hold.
- **The key and nothing else**: the script gives Claude an environment of its
  own, with the key and no GitHub token.
- **Narrow tools**: Read, Grep and Glob over the repo; web reads from GitHub
  and the npm registry only. No shell at all: a command runs with the
  process's environment, where the key is. No edits, no web search. The Read
  tool is denied process state and the runner's files; that rule covers the
  Read tool only.
- **A capped key**: the Anthropic key is a workspace key with a spend limit,
  not an account login.
- **A screened comment**: a step with no key checks the review's shape and
  size, refuses anything shaped like a credential, defuses every `@`-mention
  (one could summon `@dependabot` or page a person), renders the table and
  the summary itself, escaped, and labels the comment advisory.
- **Main only**: the job checks out main, so no file a PR controls
  (`.claude/`, `CLAUDE.md`, hooks) is in its workspace.
- The logs are public, so the script prints the model and the result's
  numbers, never a message or an error's text. No workflow in this repo
  triggers on comments, so nobody can summon Claude.

What an injection can still do is write a misleading verdict on a PR that
you merge yourself. No automation reads the verdict.

The review calls the Agent SDK itself, rather than claude-code-action.
Anthropic's page on
[API credits for subscribers](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers)
lists "the Claude Agent SDK" under what they cover and "Claude Code" under
what they don't, and the action sets its runs' entrypoint to
`claude-code-github-action`. `claude-code-review.yml` still uses the action:
it runs on a subscription token.

**What auto-merge does and doesn't change.** The real risk is a compromised
release that survives the cooldown: it would merge and run in CI and on
every developer's machine at the next `npm ci`. Merging by hand would not
catch it either; nobody reads a lockfile diff. What does:

- the 7-day cooldown, which the classifier also applies to security updates
  and to every version the lockfile moves, and holding back versions from a
  publisher new to the package (both read from the registry);
- the classifier's check that every moved entry resolves to its own npm
  registry tarball;
- `build-test`, the required check, which runs the whole guardrail gate on
  the PR.
