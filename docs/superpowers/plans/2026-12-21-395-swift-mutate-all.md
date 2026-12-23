# #395: whole-scope Swift mutation (GR-25)

**Goal.** A CI job can mutate every file in a Swift stack's `mutate` minus
`mutateExclude`, whole files, and upload the report and the ledger rows.

## Decision: a subcommand, not a flag on the gate

`guardrails swift-mutate --all`. A flag on `gate --mode=ci --stack=swift`
was considered and rejected:

- On `main` the change set is empty, so the gate skips every
  `changed-files` analyzer, `swift-mutate` among them. A flag would need a
  second meaning of "changed" inside `runVerify`.
- It would run the rest of the gate again beside an hours-long run.
- A gate that can take hours when one flag is left in a PR's workflow is a
  trap. The gate's own behaviour does not change here at all.

It runs whatever `analyzers["swift-mutate"]` says: naming the command is
asking for it, and GR-17 needs a full pass before it turns the gate on.

## Steps

Each is test-first, and a commit of its own.

1. **A report of its own for each package.** `mutationRequest` keeps a
   package's files under its directory's base name, so two packages with
   one base name overwrite each other's report. In a gate the report is
   read at once; uploaded, one is lost. Use the whole directory, `/`
   written as `__`. Done: two such packages get two paths.
2. **Rung, scope and run id in the ledger row** (GR-16 step 1). The request
   takes an optional `run: { id, rung, scope }`, `scope` being `changed` or
   `whole`; the row carries it when given. The analyzer makes one id for
   each of its runs, shared by every package. Done: rows of one gate run
   share an id; a request without `run` writes the row it writes today.
3. **`swift-mutate --all`** (`src/swift-mutate-all.ts`, wired in
   `cli-core.ts`). For each Swift stack: the tracked `.swift` files git
   lists that the stack owns, handed to the registered analyzer at the `ci`
   rung with no base branch, which is what makes it mutate whole files.
   Prints the violations; exits 1 on an error, 75 on a lock timeout.
   Failures, none of them silent: no Swift stack; a stack with no in-scope
   file; git failing; a tool that could not be started.
   `--all` with `--request` is refused.
4. **What a workflow uploads.** `.guardrails/mutation/.run/` holds this
   run's rows (`rows.jsonl`) and a table of them (`summary.md`), emptied at
   the start; the table is also appended to `$GITHUB_STEP_SUMMARY` when
   that is set. The reports stay where the runner writes them.
5. **The recipe**: `templates/workflows/guardrails-swift-mutation.yml`, on
   pushes to `main` and `workflow_dispatch`, never `pull_request`; uploads
   the reports and `.run/` with `if: always()`. It is documented and copied
   by hand: `init` does not write it, because an adopter's macOS minutes
   are the owner's to spend.
6. **Docs**: the adoption skill's source (never its generated copies),
   `upgrades/unreleased.md`, the design spec.

## Verification

- Live, on the fixture package: a run over a repository with no change
  reports every mutant of every in-scope file.
- The parity goldens are unchanged.

## Not here

The tripwires (#392), and where rows accumulate between runs, which #392
decides. Sharding a run across machines (GR-19).
