# Dependabot: port dialed.run's pipeline

**Goal.** Dependency updates land on their own when they are safe, and wait
for a person, with an impact review, when they are not. The model is
dialed.run's setup, which has merged its weekly batches without help since
2026-11. The reference files are in the public `ddteeter/dialed.run`:
`.github/dependabot.yml`, `.github/workflows/dependabot-pr.yml`,
`scripts/dependabot-classify.ts` and `docs/dependencies.md`.

## Where this starts (done in the PR that adds this plan)

- **Repo setting:** "Allow auto-merge" is on. It had been off, so every
  `gh pr merge --auto` failed with "Auto merge is not allowed for this
  repository". No Dependabot PR has ever merged itself.
- **Ruleset `main protection`:** branches no longer have to be up to date
  before merging (`strict_required_status_checks_policy: false`), as in
  dialed.run. Dependabot rebases only on a conflict, so on a busy `main` a PR
  that was only behind waited forever. `build-test` is still required.
- **`.github/dependabot.yml` is in dialed.run's shape:** minor and patch
  updates in a `production` and a `development` group; the vitest, stryker
  and eslint families' majors move together; any other major gets its own PR;
  there is a `security` group; `@types/node` majors are ignored. One addition
  is this repo's own: an `analyzers` group (see "Holds" below).
- **The interim `dependabot-auto-merge.yml`:** gated on the PR author and head
  repository, not on `github.actor`, which can be spoofed. It holds majors,
  GitHub Actions bumps and the `analyzers` group.

## Holds: what never merges itself

dialed.run's rules, plus one of this repo's own:

1. a major;
2. a minor on a 0.x version, or anything on 0.0.x, which semver treats as
   breaking;
3. a GitHub Actions bump, since actions run with this repo's secrets;
4. any version the lockfile adds or moves that is younger than the 7-day
   cooldown, or was published by an account that never published that
   package before (what an account takeover looks like);
5. **this repo only:** the `analyzers` group (eslint and its plugins,
   typescript-eslint, stryker, knip, fallow, jscpd, dependency-cruiser).
   guardrails-core hardcodes rule ids and suppression syntax from these tools.
   CLAUDE.md's "Upgrading leveraged tools" review (`loose-rules.ts`,
   `audit.ts`) is a judgment the drift guard can't make, so a person makes it.

## Owner setup (you; none of it can be done from a PR)

- [ ] A GitHub App for automation, installed on this repo with
      `contents: write` and `pull-requests: write`. dialed.run's can be reused
      if you install it here. Its merges start workflows, which a
      `GITHUB_TOKEN` merge does not; this repo has no deploy step, but the
      release workflow runs on `main`.
- [ ] Environment `dependabot-merge`, deployable from `main` only, holding
      repo variable `AUTOMATION_APP_ID` and secret
      `AUTOMATION_APP_PRIVATE_KEY`.
- [ ] Environment `dependabot-review`, deployable from `main` only, holding
      `ANTHROPIC_API_KEY`: a workspace key with a spend cap. dialed.run
      reviews with an API key in a fenced job; today this repo's review uses
      `CLAUDE_CODE_OAUTH_TOKEN`.
- [ ] Once step 3 lands, turn off "Allow GitHub Actions to create and
      approve pull requests". The new pipeline never approves.

## Steps

Each step is one PR, through the usual gate.

1. **`scripts/dependabot-classify.ts`, test-first.** Port dialed.run's
   classifier. It reads `updated-dependencies-json` plus the base and head
   lockfiles as data, asks the registry about cooldown and publisher, and
   writes `merge` and `held` outputs. Add rule 5 (the analyzers group).
   - _Tests:_ each hold rule and each pass case, with registry and `gh`
     answers faked. An unreadable lockfile or registry answer holds.
   - _Done:_ green under this repo's eslint, tsc and mutation gate. It runs
     under plain `node` (type stripping), so nothing gets installed in the
     workflow.
2. **`dependabot-pr.yml` replaces `dependabot-auto-merge.yml`.** The jobs are
   `classify`, `auto-merge` (App token, `--match-head-commit`,
   `--squash` because this repo squash-merges), `disarm` and `post`.
   dialed.run's open-source-list follow logic is left out, because this repo
   has no such commit. Pins stay full commit SHAs, as this repo's workflows
   already use; dialed.run's `actions.lock` solves the same problem for tags.
   - _Test:_ actionlint clean. zizmor shows only the `dangerous-triggers`
     finding, carrying a reviewed ignore comment as dialed.run's does.
   - _Done:_ the next weekly batch's `development` PR merges itself once
     `build-test` passes, and a major or analyzers PR is held with a comment
     saying why.
3. **The fenced review job.** Port dialed.run's `review`: harden-runner
   egress `block` with its allow-list and the "fence is up" checks, Bun and
   Claude Code fetched and checked against SHA-256, no Bash, structured
   output, and a screening step with no key that renders the comment. It
   replaces `claude-review-major` and runs on every held PR, not only
   majors.
   - _Done:_ a held PR gets one impact-review comment, and the job log shows
     egress blocked.
4. **Docs.** Rewrite `.github/workflows/README.md` "Required repository
   settings" for the new pipeline, and add the security review dialed.run
   keeps in `docs/dependencies.md`.
5. **Optional: CI lint for workflows.** Add actionlint and zizmor as CI
   checks, as dialed.run requires them.

## Follow-ups outside this repo

- The `scaffold-typescript-project` skill ships a `dependabot.yml` with the
  same flaw: catch-all groups that take majors. Its generated repos will
  stall the same way. Port the shape there once this settles.
