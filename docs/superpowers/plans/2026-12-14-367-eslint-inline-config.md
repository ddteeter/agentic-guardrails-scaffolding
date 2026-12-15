# Plan: #367 — the diff-auditor flags ESLint inline rule config

Base: origin/main @ 4c441f7. Design: #367 (release blocker). One PR.

## What ESLint 10 honours

Checked against eslint 10.16.0's source (`lib/languages/js/source-code/
source-code.js`, `lib/shared/directives.js`, `@eslint/plugin-kit`'s
`parseDirective` and `parseJSONLikeConfig`), and by running `Linter.verify`
on each form with `no-debugger: "error"` configured.

- **A rule-config comment is any BLOCK comment whose trimmed content starts
  with the label `eslint` followed by whitespace or the end.**
  `parseDirective` trims the comment's value and matches
  `^([a-z]+(?:-[a-z]+)*)(?:\s|$)`. Text after a `--` is a justification.
- **It applies to the whole file**, wherever it sits: a comment on the last
  line still silenced a `debugger` on line 1.
- **Each of these silenced the rule:** `"off"`, bare `off`, `'off'`, `0`,
  `["off"]`, `[0]`; `/*eslint …*/` with no space; several rules in one comment,
  with or without commas; a ` -- reason`; a comment after code on the same
  line; the label alone on the first line of a multi-line comment; and the
  label on the line after `/*`.
- **`"warn"` / `1` weakens too.** ESLint still reports the finding, but verify
  maps severity 1 to a `warn` violation, and the gate does not block on
  warnings.
- **Options can loosen a rule without turning it off.**
  `max-params: ["error", 5]` over a configured `["error", 1]` silenced it.
  A severity alone (`max-params: "error"`) keeps the configured options; that
  case is in `linter.js`.
- **Not directives:** a line comment (`//` is honoured only for
  `eslint-disable-line` and `-next-line`); `/** eslint …` (the content starts
  with `*`); `/* ESLint …` (the label is case-sensitive); `/* eslintrc … */`.
- **`/* eslint-env */`** is a fatal "no longer supported" error in v10. In v9
  flat config it does nothing. In v9 eslintrc mode it declares an
  environment's globals, which makes it a declaration like `/* global */`, not a
  rule toggle.
- **`/* global foo */`** declares a name, so `no-undef` accepts it.
  `/* global foo: off */` removes the name, which produces more findings, not
  fewer.
- **`/* exported f */`** marks a variable as used for `no-unused-vars`, and
  only in `sourceType: "script"`. In `module` and `commonjs` it changed
  nothing.
- **Already blocked by config?** `linterOptions.noInlineConfig: true` turns
  every rule-config comment into a warning, "has no effect because you have
  'noInlineConfig'", and the rule fires. It also turns off every
  `eslint-disable`, including a sanctioned one.
  `reportUnusedInlineConfigs` reports only a comment that changes nothing, so
  `"off"` passes it silently. This repo sets neither (`eslint.config.js`).
  `init` never writes a consumer's `eslint.config.js`, so the auditor cannot
  assume either one. It flags the comment regardless of config.

## Decisions

1. **Flag every `eslint` rule-config block comment, whatever it sets.** Whether
   `["error", 50]` loosens a rule depends on the resolved config, which a
   diff-line scanner cannot see. A severity-only `"error"` is harmless today,
   but it is still an inline change to the file's lint policy, and a reviewer
   should see it. This repo has none (`grep` over every `.ts`/`.js`/`.java`
   file), so the over-match costs nothing here. A consumer with a deliberate
   one grants it like any other suppression.
2. **A new kind: `eslint-inline-config`.** It does not reuse `eslint-disable`.
   - The cost differs: the whole file, not a line or region. `COST` is a total
     `Record<AuditKind, string>`, so the new kind has to state its own.
   - Precedent counts in `guardrails sanction` stay per kind.
   - `auditKinds()` derives from `SIGNATURES`, so `sanctionedFiles` validation
     (`config.ts:617`) accepts the kind with no change.
3. **The key is the auditor's usual one:** `file|eslint-inline-config|<trimmed
added line>`. Example: `src/legacy.ts|eslint-inline-config|/* eslint
no-console: "off" */`. `findingKey`, `spendBudget`, `sanctionCountDrift` and
   `proposeSanctions` all go through `auditSource`/`findingKey`, so `sanction`
   and `sanctions-check` work unchanged. Step 2 proves it.
   - For the multi-line form, the key text is the opening line, often just
     `/* eslint`. Two such comments in one file share a key, and `count: 2`
     covers them, as for any repeated directive.
4. **A block-only signature class.** `LineLex` gains `blockCommentContents`,
   which holds the `/* */` subset of `commentContents`. A new
   `SignatureClass`, `'block-directive'`, is tested only against that subset,
   because ESLint ignores `// eslint …`. This repo has six `// eslint exits 1…`
   prose comments that a directive-class row would flag.
   - Pattern: `/^eslint(?:\s|$)/`. It mirrors ESLint's label match exactly:
     `eslint-disable`, `-enable` and `-env` fail at the `-`, and `eslintrc`
     fails at the `r`.
   - `matchSignature` picks the strings to test through a small lookup by
     class (`directive` → comments, `block-directive` → block comments,
     `code` → `[code]`), so it stays under the complexity limit.
   - The lexer edit is inside the `Stryker disable all` region (`audit.ts:363`);
     `matchSignature` stays mutated.
5. **`/* global */`, `/* exported */` and `/* eslint-env */` are not flagged**
   (open question 3).
6. **The row is cross-language, like the others.** In a `.java` file it can
   only over-match, and nobody writes the form there.
7. **No config-awareness.** The auditor does not read `eslint.config.*` to skip
   repos that set `noInlineConfig`. The file is JavaScript, consumers differ,
   and a later config change would revive the comment silently.

## Steps

Each step is TDD: a failing test first, then the code. A step is done when its
tests pass and verify is green. **Dogfood hazard:** never write `/*` followed
by `eslint ` inside a comment in a `.ts` file, JSDoc continuation lines
included. The single-line lexer reads that as a live block comment, and the
edit blocks itself. String literals are safe.

1. **The signature.** In `test/audit.test.ts`, add a describe
   `ESLint inline rule config (#367)`.
   - Must flag, as `eslint-inline-config`: `/* eslint no-console: "off" */`,
     `/*eslint no-console:"off"*/`, `0`, `"warn"`, bare `off`, `["off"]`, two
     rules with and without commas, a ` -- reason` justification, a trailing
     `debugger; /* eslint … */`, the bare opener `/* eslint` of a multi-line
     comment, and `/* eslint complexity: ["error", 50] */`.
   - Must not flag: `// eslint no-console: off`, `/** eslint …`, `/* ESLint …`,
     `/* eslintrc … */`, `/* eslint-env node */`, `/* eslint-enable */`,
     `/* global foo */`, `/* exported f */`, `/* see the eslint config */`, and
     the form inside a string literal.
   - Regression: `/* eslint-disable no-console */` is still `eslint-disable`;
     `auditKinds()` contains the new kind.
   - In `test/sanction-proposal.test.ts`, extend "says what stops being
     checked, per kind": the cost names the whole file.
   - Code: the `AuditKind` member, `LineLex.blockCommentContents`, the
     `'block-directive'` class and row, the `matchSignature` lookup, a
     `COST` entry, and the kind list in `audit.ts`'s header comment.
   - Draft cost text: "the ESLint rule(s) this comment configures run at the
     severity and options it sets for the whole file, above the comment as well
     as below it, for every future edit to the file".
   - Done: the new tests pass, the old ones are unchanged, and
     `npx stryker run --mutate guardrails-core/src/audit.ts` leaves no
     surviving mutant in `matchSignature`. The case that kills the
     class-lookup mutants is `// eslint …` not flagged while `/* eslint …`
     is.
2. **The grant round-trip.** No production change is expected; a failure here
   is a finding.
   - `test/sanction-drift.test.ts`: a source holding the comment once with
     `count: 1` reports nothing. With `count: 2` it reports the over-declared
     drift.
   - `test/sanction-proposal.test.ts`: `proposeSanctions(auditSource(…))`
     derives the exact `file|eslint-inline-config|…` key.
   - `test/config.test.ts`: a `sanctionedFiles` entry with
     `kind: "eslint-inline-config"` loads.
3. **A live guard against real ESLint.** New
   `test/drift/eslint-inline-config.test.ts`, built the same way as the
   stryker-runner guard CLAUDE.md asks for.
   - Use one table of sources, each with `no-debugger: "error"` (and
     `max-params` for the options case).
   - For each row, the test asserts that `new Linter({ configType: 'flat' })`
     lets the rule's finding through **iff** `auditSource` returns nothing.
   - The rows are every form from "What ESLint 10 honours", positive and
     negative, except the comment-on-the-next-line form (known limitation
     below), which is pinned as a documented under-match.
   - An ESLint upgrade that starts honouring a new spelling, or stops
     honouring one, fails this test.
   - `eslint` is already a root devDependency and a peer of guardrails-core,
     so knip and fallow need no change. Check both gates anyway (memory:
     new devDep → reconcile both gates).
   - Done: green, and red if the row is removed from `SIGNATURES`.
4. **Parity fixture.** Add `test/fixtures/parity/audit-eslint-inline-config.json`
   (copied from `audit-eslint-disable.json`, with `src/quiet.ts` holding the
   comment and a `debugger`). Record with `PARITY_RECORD=1`, then commit
   **only** the new golden. If any existing golden's diff is non-empty, stop:
   that is a verdict change.
5. **Fixer prompts.** In `guardrails-plugin/agents/guardrail-fixer.md` and
   `guardrail-refactorer.md`, add "an inline ESLint rule-config comment
   (`eslint <rule>: "off"` in a block comment)" to the forbidden suppression
   list. `guardrail-fixer-thorough.md` refers to that list.
   - Run `npm run build`, then commit the regenerated `.github/agents/`,
     `.codex/agents/` and `guardrails-core/templates/*/agents/`.
   - Test: `plugin-agents.test.ts`. Done: the drift diff is clean.
   - Tell the developer to start a fresh session for the change to load.
6. **Docs.**
   - `guardrails-core/upgrades/unreleased.md`: add the bullet below.
   - `guardrails-plugin/skills/adopting-guardrails/SKILL.md`, step 5's
     `eslint.config.js` bullet: one paragraph on
     `linterOptions.noInlineConfig: true`. It is the stronger lock, it
     also disables every `eslint-disable`, sanctioned ones included, and the
     auditor flags the comment either way.
   - CLAUDE.md "Upgrading leveraged tools": add the inline-config form to the
     list of suppression syntaxes `audit.ts` watches.
   - `plan.md` roadmap: record the next-line under-match against the
     cross-line lexer item, or file it as an issue (open question 4).

Draft `unreleased.md` bullet:

> **The diff-auditor flags ESLint inline rule config (#367).** A block comment
> that configures a rule, such as `/* eslint no-console: "off" */`, applies to
> the whole file, and the auditor did not see it. It is now an
> `eslint-inline-config` finding, whatever severity or options it sets. A line
> comment is not flagged, because ESLint ignores it. A comment the developer
> approves is granted like any other, through `guardrails sanction`.

## Known limitations

- **`/*` alone on one line and `eslint …` on the next is not seen.** ESLint
  honours it (probe above). The single-line lexer reads the second line as
  code. `/*` + newline + `eslint-disable …` evades today in exactly the same
  way, so this is not a new class. The fix is the roadmapped cross-line lexer.
- **Files the auditor never reads.** ESLint 10 also lints CSS, JSON and
  Markdown through language plugins, each with its own inline-config comment.
  The auditor reads only `AUDITABLE_EXTENSIONS`. `eslint-disable` in those
  files is unaudited today as well.

## Open questions

1. **Flag every rule-config comment, or only weakening ones?** Recommend
   every one (decision 1). Telling the two apart needs the resolved config, and
   a tightening comment is rare and grantable.
2. **New kind or reuse `eslint-disable`?** Recommend the new
   `eslint-inline-config` (decision 2). Reusing the old kind would understate
   the cost, from one line to the whole file.
3. **`/* global */` and `/* exported */`.** Recommend not flagging either.
   `global` declares a name; typescript-eslint's configs turn `no-undef` off
   for TS anyway, and the declaration is the documented way to state a script
   global. `exported` acts only in script files, and only on
   `no-unused-vars` for the names it lists. The alternative is a separate kind
   for both, at the price of flagging legitimate declarations in every
   browser-script repo.
4. **Close the next-line form in this PR?** Recommend not. It needs the JS
   reader to carry open-comment state across lines, as Swift's does, which is
   the roadmapped cross-line lexer. That change also fixes the matching
   `eslint-disable` gap and the JSDoc over-match. File it as its own issue and
   mark it for the same release if a bypass that needs an unusual line break
   counts as a blocker.
5. **Set `noInlineConfig` in this repo?** Recommend not. The auditor is the
   mechanism being dogfooded. The option would also block any future
   developer-approved `eslint-disable` grant here. The skill advice in step 6
   covers consumers.

## Resolution

The developer approved every recommendation (2026-12-14). Question 4 is its
own issue, filed by the coordinator, and does not block this release.

## Deviations

- **Step 3: guardrails-core declares `eslint` as a devDependency.** The live
  guard imports `eslint`, and knip reports an optional peer referenced from
  code (`optionalPeerDependencies`). The fixer proposed an
  `ignoreDependencies` entry in `knip.json`. A devDependency states the real
  relation instead: the test needs eslint installed, the package does not.
  The peer entry is unchanged. Fallow needed no change.
- **Step 3: the guard has explicit expectations per row, not an "iff".** The
  severity-only row (flagged, not weakened) and the next-line row (weakened,
  not flagged) are deliberate disagreements, so each row states both
  halves and both are checked.
- **Step 6: no `plan.md` roadmap entry.** The next-line gap is its own issue.
- **Step 6: the build copies the skill.** `npm run build` regenerates
  `guardrails-core/guidance/adopting-guardrails.md` and
  `docs/guardrails/adopting-guardrails.md` from `SKILL.md`, so both are
  committed with it.
- **Finding (dogfooding): the fixer could not run its own check line.** On
  step 3's commit block, the fixer was spawned from a session whose root is
  the main checkout, while the manifest was in this worktree. The fixer's
  capability lock denied `fixer-check <absolute manifest path>` and allowed
  only `search`/`list`/`read`. So the lease never read as reported, and the
  next commit got the "still working" pointer. A retry with no new fixer
  tool call went through (decision 29's once-per-sighting wait). The fixer
  was also scope-locked out of the fix, which was correct: it was in
  `package.json`/`knip.json`, outside the manifest's file.
