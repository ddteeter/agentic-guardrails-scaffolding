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
      `GITHUB_TOKEN` merge does not; this repo has no deploy step, but CI
      runs on the push to `main`.
- [ ] Environment `dependabot-merge`, deployable from `main` only, holding
      environment variable `AUTOMATION_APP_ID` and environment secret
      `AUTOMATION_APP_PRIVATE_KEY`.
- [ ] Environment `dependabot-review`, deployable from `main` only, holding
      `ANTHROPIC_API_KEY`: a workspace key with a spend cap. dialed.run
      reviews with an API key in a fenced job; today this repo's review uses
      `CLAUDE_CODE_OAUTH_TOKEN`.
- [ ] Once step 3 lands, turn off "Allow GitHub Actions to create and
      approve pull requests". The new pipeline never approves.

## Steps

Each step was to be one PR, through the usual gate. Steps 1 to 4 landed
together in one PR (branch `ci/dependabot-pipeline`): the workflow needs the
classifier, and the review job replaces the old one, so no smaller cut left
the pipeline whole.

1. **`scripts/dependabot-classify.ts`, test-first.** Port dialed.run's
   classifier. It reads `updated-dependencies-json` plus the base and head
   lockfiles as data, asks the registry about cooldown and publisher, and
   writes `merge` and `held` outputs. Add rule 5 (the analyzers group).
   - _Tests:_ each hold rule and each pass case, with registry and `gh`
     answers faked. An unreadable lockfile or registry answer holds.
   - _Done:_ green under this repo's eslint, tsc and mutation gate. It runs
     under plain `node` (type stripping), so nothing gets installed in the
     workflow.
   - [x] **Landed.** The rules are in `scripts/dependabot-classify-core.ts`;
         `scripts/dependabot-classify.ts` only calls `main` with the real process,
         so it has no mutants of its own. The rules' tests fake the registry and
         the contents API through an `Io` seam; a second test runs the entry
         under plain `node`. Rule 5 holds the group by name and any analyzer the
         lockfile moves, whatever group it came in. `scripts/**/*.ts` is now in
         the root `tsconfig.json` (`erasableSyntaxOnly`), eslint, vitest,
         coverage and stryker's `mutate`; fallow's health ignore narrowed to the
         untested `.mjs` scripts. Stryker: 274 mutants, all killed.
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
   - [x] **Landed**, zizmor clean but for the reviewed `dangerous-triggers`
         ignore. `classify` needs no `github.actor` clause here (it only existed
         to skip dialed.run's open-source-list commit), so there is no
         `bot-conditions` finding either: a push by anyone else onto a Dependabot
         branch fails fetch-metadata's verification, and `disarm` turns
         auto-merge off. actionlint was not run (not installed; the `actionlint`
         npm package is an old wasm build with no binary). Still to prove on the
         next real run: the _Done_ line above.
3. **The fenced review job.** Port dialed.run's `review`: harden-runner
   egress `block` with its allow-list and the "fence is up" checks, Bun and
   Claude Code fetched and checked against SHA-256, no Bash, structured
   output, and a screening step with no key that renders the comment. It
   replaces `claude-review-major` and runs on every held PR, not only
   majors.
   - _Done:_ a held PR gets one impact-review comment, and the job log shows
     egress blocked.
   - [x] **Landed**, on claude-code-action v1.0.286 with dialed.run's Bun
         1.4.4 and Claude Code 2.1.330 sums (each re-checked against the release's
         own checksum file). The prompt adds this repo's analyzer review
         (`loose-rules.ts`, `audit.ts`). Still to prove on the next real run: the
         _Done_ line above.
4. **Docs.** Rewrite `.github/workflows/README.md` "Required repository
   settings" for the new pipeline, and add the security review dialed.run
   keeps in `docs/dependencies.md`.
   - [x] **Landed** with steps 1 to 3.
5. **Optional: CI lint for workflows.** Add actionlint and zizmor as CI
   checks, as dialed.run requires them.

## Follow-ups outside this repo

- The `scaffold-typescript-project` skill ships a `dependabot.yml` with the
  same flaw: catch-all groups that take majors. Its generated repos will
  stall the same way. Port the shape there once this settles.
