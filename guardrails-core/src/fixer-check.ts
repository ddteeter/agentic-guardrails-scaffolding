/**
 * `fixer-check` (#287): the read-only re-check a fixer runs on its own work.
 *
 * It re-runs `eslint`, `tsc` and the analyzers behind one manifest, never
 * mutation testing, plus the clone evidence check, and says which of the
 * manifest's findings are still there and what is new since. Alongside, it
 * runs the tests covering the files it judges (#338), and lists those that
 * fail. It writes no
 * guardrails state: it calls `runVerify` and the clone record's read-only
 * half, and none of the gate functions, which is where every side effect of
 * a gate firing lives.
 */

import {
  type RecordedGroup,
  checkCloneRecord,
  loadCloneRecord,
} from './clone-check.js';
import type { CloneGroup } from './clone-evidence.js';
import type { Exec } from './exec.js';
import { type TestsPart, runCoveringTests } from './fixer-check-tests.js';
import { openLoopAdditions } from './loop-additions.js';
import type { TestFailure } from './packs/pack.js';
import { violationKey } from './state.js';
import { stateDirectory } from './state-store.js';
import type { AnalyzerMode, Rung } from './verify/analyzer-policy.js';
import { type VerifyOptions, runVerify, stackPacks } from './verify/index.js';
import { type Violation, blockingViolations } from './violation.js';

/**
 * The analyzers that take the machine-wide mutation lock. A fixer that waits
 * minutes on a lock, or holds it, is the cost this command exists to avoid;
 * the gate's own re-verify measures mutants.
 */
const MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'stryker',
  'swift-mutate',
]);

/**
Run whatever the manifest names, because a fix in one file can break another.
*/
const ALWAYS_RUN = ['eslint', 'tsc'];

/**
 * The analyzer behind a finding whose `tool` is not the analyzer's name.
 * `npm-peers` files its findings as `npm`, the binary it runs; the parity
 * goldens and the pointers read that field, so it is mapped here rather than
 * renamed.
 */
const ANALYZER_OF_TOOL: ReadonlyMap<string, string> = new Map([
  ['npm', 'npm-peers'],
]);

function analyzerOf(violation: Violation): string {
  return ANALYZER_OF_TOOL.get(violation.tool) ?? violation.tool;
}

const MAX_LISTED = 15;

const MAX_MESSAGE = 200;

/**
 * The repository's verify settings: what `runVerify` takes from config. The
 * run's own shape (rung, change set, analyzers, callbacks) is this module's.
 */
type FixerCheckSettings = Omit<
  VerifyOptions,
  | 'exec'
  | 'repoRoot'
  | 'baseBranch'
  | 'resolveBin'
  | 'profile'
  | 'changedScope'
  | 'workingTreeFiles'
  | 'mutationLock'
  | 'onMutationRun'
  | 'onCloneReport'
  | 'stack'
>;

interface FixerCheckInput {
  exec: Exec;
  repoRoot: string;
  // fallow-ignore-next-line code-duplication
  baseBranch: string;
  /**
  The rung that wrote the manifest; the run is held to the same one.
  */
  rung: Rung;
  manifestId: string;
  manifest: readonly Violation[];
  settings: FixerCheckSettings;
  resolveBin: (tool: string) => string;
  /**
  Globs of the test files every check runs (`fixerCheck.alwaysRun`, #338).
  */
  alwaysRun?: readonly string[];
}

export interface FixerCheckReport {
  /**
  The analyzers that ran, in run order.
  */
  ran: string[];
  /**
  Current findings in the manifest's files that the manifest already held.
  */
  stillThere: Violation[];
  /**
  Current findings in the manifest's files that it did not hold.
  */
  introduced: Violation[];
  /**
  Manifest entries whose tool did not run: neither still there nor resolved.
  */
  notRechecked: Violation[];
  /**
   * The analyzers that ran and gave no verdict (decision 19): failed, killed,
   * or required and not installed. Each is filed on `package.json`, which the
   * file filter would drop, so they are kept apart and always printed.
   */
  failed: Violation[];
  /**
   * What the covering tests came to (#338), or `undefined` when no judged
   * file is in a stack whose pack runs tests.
   */
  tests: TestsPart | undefined;
  /**
   * Nothing still there, nothing new, no failing test, and every analyzer and
   * test run gave a verdict.
   */
  isPassed: boolean;
  text: string;
}

/**
The findings that say an analyzer gave no verdict, rather than a finding.
*/
const NO_VERDICT_RULES: ReadonlySet<string> = new Set([
  'guardrails/analyzer-failed',
  'guardrails/analyzer-missing',
]);

/**
 * The files the fixer loop added since the manifest was written, under the
 * add-only grant (#287): the open record's created and added-to files. A
 * closed or unreadable record adds none.
 */
function loopAddedFiles(directory: string, manifestId: string): string[] {
  const { created, addedTo } = openLoopAdditions(directory, manifestId);
  return [...created, ...addedTo];
}

/**
 * What a new module trips (decision 14): an export nobody imports, an import
 * pointing the wrong way. Run once a loop has added a file, at the
 * repository's own modes.
 */
const AFTER_ADDING = ['knip', 'dependency-cruiser'];

/**
 * Every analyzer of every pack passed as `off` unless it is in the run set,
 * which keeps the repository's own mode. The mutation analyzers are off by
 * name, whatever the config or the manifest says.
 */
function analyzerModes(
  input: FixerCheckInput,
  hasCloneRecord: boolean,
  added: readonly string[],
): Record<string, AnalyzerMode> {
  const runSet = new Set([
    ...ALWAYS_RUN,
    ...input.manifest.map((violation) => analyzerOf(violation)),
  ]);
  if (hasCloneRecord) runSet.add('dupes');
  if (added.length > 0) {
    for (const tool of AFTER_ADDING) runSet.add(tool);
  }
  const modes: Record<string, AnalyzerMode> = {
    ...input.settings.analyzers,
  };
  const packs = input.settings.packs ?? stackPacks();
  for (const pack of packs) {
    for (const { tool } of pack.analyzers) {
      if (!runSet.has(tool) || MUTATION_TOOLS.has(tool)) modes[tool] = 'off';
    }
  }
  return modes;
}

/**
The manifest's files and their related tests, then the loop-added files.
*/
function judgedFiles(
  manifest: readonly Violation[],
  added: readonly string[],
): string[] {
  return [
    ...manifest.flatMap((violation) => [
      violation.file,
      ...(violation.relatedTests ?? []),
    ]),
    ...added,
  ];
}

/**
 * The `clone-reshaped` findings the record and the report give now, with
 * every group read as not yet reported, so a reshaped one always yields its
 * findings and none is released. Nothing is saved, recorded or logged.
 */
async function cloneEvidence(
  input: FixerCheckInput,
  record: readonly RecordedGroup[],
  groups: readonly CloneGroup[],
): Promise<Violation[]> {
  const check = await checkCloneRecord({
    exec: input.exec,
    repoRoot: input.repoRoot,
    record: record.map((group) => ({ ...group, isReported: false })),
    current: groups,
  });
  return check.violations;
}

/**
Decision 8 (#287): a finding that moved lines is the same finding.
*/
function fileRuleKey(violation: Violation): string {
  return JSON.stringify([violation.file, violation.ruleId]);
}

/**
 * `current` split against `previous` as multisets of file and rule: as many
 * of a key as the manifest held are still there, the surplus is new. A
 * finding on the line the manifest named claims its place first, so an
 * unmoved finding is not shown as new beside one added in the same file.
 */
function split(
  previous: readonly Violation[],
  current: readonly Violation[],
): { stillThere: Violation[]; introduced: Violation[] } {
  const budget = new Map<string, number>();
  for (const violation of previous) {
    const key = fileRuleKey(violation);
    budget.set(key, (budget.get(key) ?? 0) + 1);
  }
  const unmoved = new Set(previous.map((violation) => violationKey(violation)));
  const claimed = new Set<Violation>();
  const claim = (violation: Violation): void => {
    const key = fileRuleKey(violation);
    const left = budget.get(key) ?? 0;
    if (left === 0) return;
    budget.set(key, left - 1);
    claimed.add(violation);
  };
  for (const violation of current) {
    if (unmoved.has(violationKey(violation))) claim(violation);
  }
  for (const violation of current) {
    if (!claimed.has(violation)) claim(violation);
  }
  return {
    stillThere: current.filter((violation) => claimed.has(violation)),
    introduced: current.filter((violation) => !claimed.has(violation)),
  };
}

function shortened(message: string): string {
  return message.length > MAX_MESSAGE
    ? `${message.slice(0, MAX_MESSAGE)}…`
    : message;
}

/**
One finding in `verify`'s line shape, its message cut short.
*/
function findingLine(violation: Violation): string {
  return (
    `  ${violation.file}:${violation.line ?? '?'} ` +
    `[${violation.ruleId}] ${shortened(violation.message)} (${violation.tool})`
  );
}

function listLines(heading: string, entries: readonly string[]): string[] {
  const shown = entries.slice(0, MAX_LISTED);
  const more = entries.length - shown.length;
  return [
    `${heading} (${String(entries.length)}):`,
    ...shown,
    ...(more > 0 ? [`  +${String(more)} more`] : []),
  ];
}

function findingLines(
  heading: string,
  violations: readonly Violation[],
): string[] {
  return listLines(
    heading,
    violations.map((violation) => findingLine(violation)),
  );
}

/**
One failing test, or a test file that failed to load, its message cut short.
*/
function failureLine(failure: TestFailure): string {
  const name = failure.name === undefined ? '' : ` › ${failure.name}`;
  return `  ${failure.file}${name}: ${shortened(failure.message)}`;
}

/**
`vitest (2 test files)` for each runner that ran, for the header.
*/
function testRunNames(tests: TestsPart | undefined): string[] {
  return (tests?.ran ?? []).map(
    ({ tool, files }) =>
      `${tool} (${String(files)} test file${files === 1 ? '' : 's'})`,
  );
}

/**
The tests' own lines (#338): what failed, then why any did not run.
*/
function testLines(tests: TestsPart | undefined): string[] {
  if (tests === undefined) return [];
  return [
    ...(tests.failures.length > 0
      ? listLines(
          'tests failing',
          tests.failures.map((failure) => failureLine(failure)),
        )
      : []),
    ...tests.notRun.map((reason) => `tests not run: ${reason}`),
  ];
}

/**
`rule ×n` for each rule, in the order the rules first appear.
*/
function countsByRule(violations: readonly Violation[]): string {
  const counts = new Map<string, number>();
  for (const { ruleId } of violations) {
    counts.set(ruleId, (counts.get(ruleId) ?? 0) + 1);
  }
  return [...counts]
    .map(([ruleId, count]) => `${ruleId} ×${String(count)}`)
    .join(', ');
}

function reportText(
  report: Omit<FixerCheckReport, 'text' | 'isPassed'>,
): string {
  const notRechecked =
    report.notRechecked.length > 0
      ? [
          `not re-checked here: ${countsByRule(report.notRechecked)} — ` +
            `the gate's re-verify decides those`,
        ]
      : [];
  const noVerdict = [
    ...report.failed.map((failure) => failure.message),
    ...(report.tests?.noVerdict ?? []),
  ];
  return [
    `guardrails fixer-check: ran ${[...report.ran, ...testRunNames(report.tests)].join(', ')}`,
    ...noVerdict.map((message) => `analyzer failed: ${shortened(message)}`),
    ...findingLines('still there', report.stillThere),
    ...findingLines('new since the manifest', report.introduced),
    ...notRechecked,
    ...testLines(report.tests),
    '',
  ].join('\n');
}

export async function runFixerCheck(
  input: FixerCheckInput,
): Promise<FixerCheckReport> {
  const directory = stateDirectory(input.repoRoot);
  const record = loadCloneRecord(directory, input.manifestId);
  const added = loopAddedFiles(directory, input.manifestId);
  const judged = new Set([
    ...input.manifest.map((violation) => violation.file),
    ...added,
  ]);
  const cloneReport: { groups?: CloneGroup[] } = {};
  const verified = runVerify({
    ...input.settings,
    exec: input.exec,
    repoRoot: input.repoRoot,
    baseBranch: input.baseBranch,
    resolveBin: input.resolveBin,
    profile: input.rung,
    changedScope: input.rung === 'commit' ? 'staged' : 'branch',
    workingTreeFiles: judgedFiles(input.manifest, added),
    analyzers: analyzerModes(input, record.length > 0, added),
    onCloneReport: (groups) => {
      cloneReport.groups = groups;
    },
  });
  const [result, tests] = await Promise.all([
    verified,
    runCoveringTests({
      exec: input.exec,
      repoRoot: input.repoRoot,
      resolveBin: input.resolveBin,
      stacks: input.settings.stacks,
      packs: input.settings.packs ?? stackPacks(),
      files: [...judged],
      alwaysRun: input.alwaysRun ?? [],
    }),
  ]);
  const found = [...result.violations];
  const { groups } = cloneReport;
  if (groups !== undefined) {
    found.push(...(await cloneEvidence(input, record, groups)));
  }
  const current = blockingViolations(found).filter((violation) =>
    judged.has(violation.file),
  );
  const ran = result.analyzers.ran.map((run) => run.tool);
  const isRechecked = (violation: Violation): boolean =>
    ran.includes(analyzerOf(violation));
  const report = {
    ran,
    ...split(
      input.manifest.filter((violation) => isRechecked(violation)),
      current,
    ),
    notRechecked: input.manifest.filter((violation) => !isRechecked(violation)),
    failed: found.filter((violation) => NO_VERDICT_RULES.has(violation.ruleId)),
    tests,
  };
  return {
    ...report,
    isPassed: [
      report.stillThere,
      report.introduced,
      report.failed,
      tests?.failures ?? [],
      tests?.noVerdict ?? [],
    ].every((list) => list.length === 0),
    text: reportText(report),
  };
}
