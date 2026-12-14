/**
 * stryker adapter: maps a `mutation-testing-elements` report into `Violation[]`.
 *
 * Emits one violation per **failing** mutant whose file is in the changed-file
 * set, in two classes:
 *
 * - `Survived` — a test executes the line but does not assert its behavior.
 * - `NoCoverage` — no test executes the line at all. Stryker does not run these
 *   (no covering test could fail), so they are reported by status rather than
 *   by outcome. This is the STRICTER failure of the two, and it was previously
 *   discarded here on the stated grounds that a coverage gate would catch it.
 *   No such gate exists in this project or in a consumer repo: `NoCoverage`
 *   went unreported by everything. It is reported here because mutation already
 *   locates it per-line and diff-scoped, which a coverage percentage — an
 *   aggregate that permits any individual line to be uncovered — does not.
 *
 * `Killed`/`Timeout` are good; `Ignored`/`Pending`/`CompileError`/`RuntimeError`
 * are non-signal. Every violation is `fixable: false`: the fix is a judgment
 * (write a covering test, strengthen an existing one, or exclude an equivalent
 * mutant), never a silent autofix. The two classes carry distinct rule ids
 * because their remedies differ, and the fixer routes on rule id.
 * Stryker emits repo-relative paths already, matching the git-diff file list.
 */

import type { Severity, Violation } from '../violation.js';
import { type LineRange, isLocationInRanges } from './mutate-ranges.js';
import { RETESTED_REASON, isUnexaminedReason } from './timeout-retest.js';

export interface StrykerMutant {
  status: string;
  mutatorName: string;
  /** `end` is read only by the line-range filter, and is unvalidated: a
   *  mutant without a numeric end line is judged by its start line. */
  location: { start: { line: number }; end?: { line?: unknown } };
  /** Test ids stryker determined cover this mutant. Absent in reports from
   *  runners that provide no per-test data. */
  coveredBy?: string[];
  /** How many tests actually EXECUTED during this mutant's run. The field that
   *  separates "the tests ran and none failed" from "no test ran at all". */
  testsCompleted?: number;
  /** What the mutant substituted for the original code. Optional in the
   *  schema — a runner may omit it. See `mutationDetail`. */
  replacement?: unknown;
  /** Why the mutant has its status. Read only to spot the gate's own
   *  re-scored timeout (`RETESTED_REASON`, #202) and unexamined one
   *  (`unexaminedReason`, #254). */
  statusReason?: unknown;
}

/** How much of a mutant's replacement reaches the message. A BlockStatement
 *  mutant's replacement can be a whole function body, and the manifest is the
 *  fixer's context budget — one mutant must not consume it. */
const REPLACEMENT_CHARS = 80;

/**
 * The mutation itself, rendered for the message — or `''` when the report does
 * not say.
 *
 * Reported from a real adoption (#49): the fixer that resolves a surviving
 * mutant has Read/Edit/Write and cannot run stryker, so it writes assertions
 * BLIND. In that session it reported eight mutants addressed and several were
 * still alive on the re-run.
 *
 * Stryker's report already carries what each mutant replaced the code with,
 * and this adapter parsed the field and threw it away. Carrying it through
 * turns "assert something about this line" into "assert the thing that
 * distinguishes it from this value" — at no cost to the scope-lock, which is
 * the alternative that was considered and rejected: letting the fixer execute
 * things would weaken the one property that makes "never trust the fixer"
 * enforceable.
 *
 * Validated as a string rather than trusted: this is JSON off disk, like every
 * other field here. Newlines are collapsed because violations render one per
 * line in both the manifest and the gate's dump.
 */
export function mutationDetail(replacement: unknown): string {
  if (typeof replacement !== 'string' || replacement.trim() === '') {
    return '';
  }
  const flattened = replacement.replaceAll(/\s+/g, ' ').trim();
  const shown =
    flattened.length > REPLACEMENT_CHARS
      ? `${flattened.slice(0, REPLACEMENT_CHARS)}…`
      : flattened;
  // Leading `. ` because neither `FAILURES` reason ends in punctuation: without
  // it the message reads "...does not assert its behavior It replaced...".
  return `. It replaced the code with \`${shown}\`.`;
}

interface StrykerFile {
  mutants: StrykerMutant[];
}

function isMutant(value: unknown): value is StrykerMutant {
  // Equivalent mutant: dropping the `typeof value !== 'object'` half lets a
  // primitive through, but the field checks below reject it anyway
  // (`'str'.status` is undefined). Kept as an explicit precondition.
  // Stryker disable next-line ConditionalExpression
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const mutant = value as Record<string, unknown>;
  const start = (mutant.location as { start?: { line?: unknown } } | undefined)
    ?.start;
  return (
    typeof mutant.status === 'string' &&
    typeof mutant.mutatorName === 'string' &&
    typeof start?.line === 'number'
  );
}

function isReport(
  value: unknown,
): value is { files: Record<string, StrykerFile> } {
  // Equivalent mutant: as in isMutant, a primitive that slips past this half is
  // rejected below — `(5).files` is undefined, which fails the `files` check.
  // Stryker disable next-line ConditionalExpression
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const files = (value as { files?: unknown }).files;
  // Equivalent mutant: a non-object `files` (e.g. the string "nope") still fails
  // the per-entry `.every` below, so dropping this half changes no outcome.
  // Stryker disable next-line ConditionalExpression
  if (typeof files !== 'object' || files === null) {
    return false;
  }
  return Object.values(files).every(
    // Equivalent mutant on `typeof file === 'object'`: no JSON primitive can
    // carry an array `mutants` property, so the Array.isArray check below
    // rejects every value this half would have caught.
    (file) =>
      // Stryker disable next-line ConditionalExpression
      typeof file === 'object' &&
      file !== null &&
      Array.isArray((file as StrykerFile).mutants) &&
      (file as StrykerFile).mutants.every((mutant) => isMutant(mutant)),
  );
}

/**
Mutant status → (rule id, message tail). Absent status = not a failure.
*/
const FAILING_STATUSES: Record<string, { ruleId: string; reason: string }> = {
  Survived: {
    ruleId: 'stryker/survived',
    reason:
      'survived — a test executes this line but does not assert its behavior',
  },
  NoCoverage: {
    ruleId: 'stryker/no-coverage',
    reason: 'was never executed — no test covers this line',
  },
};

function failureViolation(
  file: string,
  mutant: StrykerMutant,
  failure: { ruleId: string; reason: string },
): Violation {
  return {
    ruleId: failure.ruleId,
    file,
    line: mutant.location.start.line,
    message:
      `${mutant.mutatorName} mutant ${failure.reason}` +
      (mutant.statusReason === RETESTED_REASON ? ` (${RETESTED_REASON})` : '') +
      mutationDetail(mutant.replacement),
    severity: 'error',
    fixable: false,
    tool: 'stryker',
  };
}

/**
 * Rule id of a timeout the re-test cap left unexamined (#254): nobody
 * measured whether it hangs or the machine was slow, so it is not a kill.
 */
const TIMEOUT_UNEXAMINED_RULE = 'stryker/timeout-unexamined';

function unexaminedViolation(
  file: string,
  mutant: StrykerMutant,
  severity: Severity,
): Violation {
  return {
    ruleId: TIMEOUT_UNEXAMINED_RULE,
    file,
    line: mutant.location.start.line,
    message:
      `${mutant.mutatorName} mutant timed out and was ` +
      `${String(mutant.statusReason)}, so it counts as not killed. Kill it ` +
      `with a test as you would a survivor, or measure it: re-run the push ` +
      `rung (each run re-tests up to that many more), or run ` +
      `\`guardrails gate --mode=push --retest-all\`` +
      mutationDetail(mutant.replacement),
    severity,
    fixable: false,
    tool: 'stryker',
  };
}

/**
 * The finding a mutant amounts to, or `undefined` for one that is no failure.
 */
function violationOf(
  file: string,
  mutant: StrykerMutant,
  unexaminedSeverity: Severity,
): Violation | undefined {
  if (mutant.status === 'Timeout' && isUnexaminedReason(mutant.statusReason)) {
    return unexaminedViolation(file, mutant, unexaminedSeverity);
  }
  const failure = FAILING_STATUSES[mutant.status];
  return failure && failureViolation(file, mutant, failure);
}

/**
 * Does this payload parse as a stryker mutation report?
 *
 * `parseStrykerJson` answers "[] findings" for a malformed payload and for a
 * genuinely empty report alike, which is the right shape for its caller but
 * cannot distinguish "the run completed and found nothing" from "this file is
 * not a report". `runStryker` needs exactly that distinction to tell a
 * completed-but-non-zero run (a `break` threshold) from a crash.
 */
export function isStrykerReportJson(reportJson: string): boolean {
  return parseReport(reportJson) !== undefined;
}

/**
 * The one place this module turns a payload into a report, shared by all three
 * public entry points.
 *
 * Shared rather than repeated because the `try`/`catch` carries a sanctioned
 * equivalent-mutant directive: emptying either block leaves `parsed`
 * undefined, which `isReport` rejects anyway, so no test can tell the
 * difference. One copy is one sanctioned line; a second copy would have been a
 * second, for no new behaviour.
 */
function parseReport(
  reportJson: string,
): { files: Record<string, StrykerFile> } | undefined {
  let parsed: unknown;
  // A range directive is used because `disable next-line` only attaches to a
  // statement-LEADING comment, and a `} catch {` line has none.
  // Stryker disable BlockStatement
  try {
    parsed = JSON.parse(reportJson);
  } catch {
    return undefined;
  }
  // Stryker restore BlockStatement
  if (!isReport(parsed)) {
    return undefined;
  }
  return parsed;
}

/**
 * The files a report holds results for, or `[]` for one this cannot read.
 */
export function reportedFiles(reportJson: string): string[] {
  return Object.keys(parseReport(reportJson)?.files ?? {});
}

/**
 * Planned line ranges per file, for a line-ranged run (#155). A file with no
 * entry was mutated whole, and keeps every verdict.
 */
type MutateRanges = ReadonlyMap<string, readonly LineRange[]>;

/**
 * The mutants of `file` this run actually asked stryker about.
 *
 * Stryker writes EVERY cached verdict into the report of a ranged run, out of
 * range or not (drift test 0.3, `test/drift/stryker-cache-semantics.test.ts`),
 * so a cached survivor on a line the change never touched would otherwise
 * block it. Judged by `location`, never by id: the ids of folded-back mutants
 * are not the run's own.
 */
function mutantsInScope(
  file: string,
  mutants: readonly StrykerMutant[],
  ranges: MutateRanges,
): readonly StrykerMutant[] {
  const planned = ranges.get(file);
  if (planned === undefined) {
    return mutants;
  }
  return mutants.filter((mutant) => {
    const start = mutant.location.start.line;
    const end = mutant.location.end?.line;
    return isLocationInRanges(
      { start, end: typeof end === 'number' ? end : start },
      planned,
    );
  });
}

/**
 * The report's findings in `changedFiles`. `unexaminedSeverity` is what a
 * `stryker/timeout-unexamined` finding blocks as: a rung that asks for a
 * measurement it does not take reports it as a warning (#254).
 */
export function parseStrykerJson(
  reportJson: string,
  changedFiles: readonly string[],
  ranges: MutateRanges = new Map(),
  unexaminedSeverity: Severity = 'error',
): Violation[] {
  const parsed = parseReport(reportJson);
  if (parsed === undefined) {
    return [];
  }
  const changed = new Set(changedFiles);
  const violations: Violation[] = [];
  for (const [file, fileResult] of Object.entries(parsed.files)) {
    if (!changed.has(file)) {
      continue;
    }
    for (const mutant of mutantsInScope(file, fileResult.mutants, ranges)) {
      const violation = violationOf(file, mutant, unexaminedSeverity);
      if (violation !== undefined) {
        violations.push(violation);
      }
    }
  }
  return violations;
}

/**
 * Every mutant the report holds for `changedFiles`, with its file, in the
 * report's order; `[]` for a payload that is not a report. For a reader with
 * a failing status of its own: the Swift runner's mutant whose build ran out
 * of time even alone is a `CompileError` by status, which is no failure here.
 */
export function reportedMutants(
  reportJson: string,
  changedFiles: readonly string[],
): { file: string; mutant: StrykerMutant }[] {
  const changed = new Set(changedFiles);
  return Object.entries(parseReport(reportJson)?.files ?? {})
    .filter(([file]) => changed.has(file))
    .flatMap(([file, fileResult]) =>
      fileResult.mutants.map((mutant) => ({ file, mutant })),
    );
}

/**
 * Is this mutant's `Survived` verdict unsupported by any test execution?
 *
 * Written as three separate answers rather than one `&&` chain on purpose. Each
 * clause rules out a different, individually-tested shape, and stryker's
 * per-test coverage attributes a sequence of early returns to the tests that
 * actually reach each one — a three-clause condition on one line gets
 * attributed as a unit, which is how a mutant on its middle clause survives
 * against tests that do kill it.
 */
function isUnrunSurvivor(mutant: StrykerMutant): boolean {
  if (mutant.status !== 'Survived') {
    return false;
  }
  const covering = mutant.coveredBy?.length ?? 0;
  if (covering === 0) {
    return false;
  }
  return (mutant.testsCompleted ?? 0) === 0;
}

/**
 * How many mutants in the changed set were reported `Survived` without a single
 * covering test having run?
 *
 * A `Survived` verdict means "every covering test executed and none failed". If
 * `coveredBy` is non-empty and `testsCompleted` is zero, the second half never
 * happened: the runner returned an unexamined default, and the verdict is not
 * evidence of anything. `@stryker-mutator/vitest-runner` does exactly this on
 * vitest 5 (stryker-js#6210 — the per-test name filter stopped matching, so
 * every mutant run executes nothing), and has three more open bugs in the same
 * family. Upstream proposes the same invariant for itself in #6146.
 *
 * `NoCoverage` is deliberately excluded: running no tests is what that status
 * MEANS, and it is reported on its own merits by `parseStrykerJson`.
 *
 * A missing `testsCompleted` counts as unrun. Every runner that reports a
 * `Survived` mutant it actually exercised emits the field; treating its absence
 * as "probably fine" would fail open on precisely the malformed report this
 * guard exists to catch.
 */
export function unrunSurvivedMutants(
  reportJson: string,
  changedFiles: readonly string[],
  ranges: MutateRanges = new Map(),
): number {
  const parsed = parseReport(reportJson);
  if (parsed === undefined) {
    return 0;
  }
  const changed = new Set(changedFiles);
  let count = 0;
  for (const [file, fileResult] of Object.entries(parsed.files)) {
    if (!changed.has(file)) {
      continue;
    }
    count += mutantsInScope(file, fileResult.mutants, ranges).filter((mutant) =>
      isUnrunSurvivor(mutant),
    ).length;
  }
  return count;
}

/**
 * A timestamp that could not be read, resolved in the direction that makes the
 * cache unusable — a cache infinitely old, a test infinitely new. Sentinels
 * rather than `undefined` so the predicate below is total over numbers: an
 * absent value that both operands could produce made the two failure paths
 * indistinguishable, which is an equivalent mutant no test can kill.
 */
export const UNREADABLE_CACHE_TIME = -Infinity;
/**
 * @see UNREADABLE_CACHE_TIME
 */
export const UNREADABLE_TEST_TIME = Infinity;

/**
 * Has the test suite moved on since stryker wrote this incremental cache?
 *
 * The cache's old scope rule asked only about its PRODUCTION files, and that
 * was the whole of #67: a cache whose file set is a subset of this run's
 * `--mutate` set was kept however much the suite had changed underneath it. On
 * a gate the loop is "add the test that kills the survivor, run again", and the
 * second run's mutate set is usually the same one file — so the cache was
 * judged reusable at exactly the moment its verdicts went stale, and the gate
 * re-reported a survivor the suite demonstrably killed. Clearing the cache by
 * hand made it go away with no other change, twice in one day, which is what a
 * cached verdict rather than a measured one looks like from the outside.
 *
 * Stryker's own `IncrementalDiffer.mutantCanBeReused` is supposed to cover
 * this — it refuses to reuse a non-killed mutant once any covering test reads
 * as `added` — and a fixture run through real stryker under the vitest runner
 * shows it doing so (`test/drift/stryker-incremental.test.ts`). But that guard
 * rests on machinery this repo cannot see from the outside: a test's identity
 * is its name plus file plus location, `added` is decided against the coverage
 * THIS run measured, and the whole check is skipped when `hasCoverage` is
 * false. A runner (or a multi-project vitest setup) that reports per-test
 * coverage for some tests and not others therefore leaves a `Survived` mutant
 * with no covering tests to diff, nothing reads as `added`, and the stale
 * verdict stands. Rather than model stryker's internals, this predicate makes
 * reuse depend on something observable here: the cache is stale the moment a
 * test that changed is at least as new as it.
 *
 * Timestamps, not contents, and the cache's own mtime is the "written at" —
 * stryker writes the file at the end of a run, so every test edit that follows
 * is strictly newer. `>=` rather than `>` because a coarse filesystem clock can
 * stamp both in the same millisecond, and the two errors are not symmetric:
 * re-running costs one mutation run, reusing reports a violation nothing
 * measured.
 *
 * An unreadable timestamp arrives as a sentinel (`UNREADABLE_CACHE_TIME` /
 * `UNREADABLE_TEST_TIME`) and lands on the stale side, the same
 * fail-toward-the-cold-run direction as the rest of this module. An EMPTY list
 * is not unanswerable: a turn that touched only production code changed no
 * test, so there is nothing to be stale against and the reuse #59 restored
 * stands — whatever the cache's own timestamp turned out to be.
 */
export function haveTestsChangedSinceCache(
  cacheModified: number,
  testModified: readonly number[],
): boolean {
  return testModified.some((modified) => modified >= cacheModified);
}

/**
 * How many mutants the report holds, in all, and per status (#176), or
 * `undefined` for a payload that is not a report. A status no mutant had is
 * absent.
 */
export function statusCounts(
  reportJson: string,
): ({ total: number } & Partial<Record<string, number>>) | undefined {
  const parsed = parseReport(reportJson);
  if (parsed === undefined) {
    return undefined;
  }
  const counts: Partial<Record<string, number>> = {};
  let total = 0;
  for (const file of Object.values(parsed.files)) {
    for (const mutant of file.mutants) {
      counts[mutant.status] = (counts[mutant.status] ?? 0) + 1;
      total += 1;
    }
  }
  return { ...counts, total };
}
