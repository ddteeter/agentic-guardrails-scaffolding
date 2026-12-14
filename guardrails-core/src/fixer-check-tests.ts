/**
 * The tests `fixer-check` runs (#338): those covering the files the check
 * judges, so a fixer sees a test its edit broke in its own loop rather than
 * after a clean report.
 *
 * "The files the fixer changed" are the files the check already judges: the
 * manifest's, and the files the open loop created or added to. A test file
 * among them runs itself; any other file's covering tests are worked out
 * now, by the commit rung's own lookup (`pack.coveringTests`), so a test
 * file the loop created is found. The tests `fixerCheck.alwaysRun` names
 * run too, for what the import graph cannot see. Each stack's tests run
 * through its pack's runner; a stack whose pack has none runs nothing and is
 * not mentioned.
 */

import path from 'node:path';

import type { Exec } from './exec.js';
import type {
  StackConfig,
  StackPack,
  TestFailure,
  TestRun,
} from './packs/pack.js';
import { implicitStacks, packOf, stackOf } from './packs/stacks.js';

/**
 * How long the tests may run. They run alongside the analyzers, so the
 * check takes about as long as the slower of the two, which keeps it under
 * Claude Code's 120-second Bash default on an unloaded machine (#343).
 */
const TEST_RUN_BUDGET_MS = 75_000;

/**
 * The most test files one check runs. Past it the run would outlast its
 * budget and say nothing, so none are run and the check says why.
 */
const MAX_TEST_FILES_RUN = 40;

interface CoveringTestsInput {
  exec: Exec;
  repoRoot: string;
  resolveBin: (tool: string) => string;
  /**
  The repository's stacks; absent is the one implicit TypeScript stack.
  */
  stacks: readonly StackConfig[] | undefined;
  packs: readonly StackPack[];
  /**
  The files the check judges, repo-relative.
  */
  files: readonly string[];
  /**
  Globs of the test files every check runs (`fixerCheck.alwaysRun`).
  */
  alwaysRun: readonly string[];
}

/**
What the tests came to, across every stack that ran some.
*/
export interface TestsPart {
  /**
  Each runner that ran, and how many test files it ran.
  */
  ran: { tool: string; files: number }[];
  failures: TestFailure[];
  /**
  What each run that gave no verdict would be reported as.
  */
  noVerdict: string[];
  /**
  Why tests did not run, one reason each; none of them fails the check.
  */
  notRun: string[];
}

/**
A pack with a test runner.
*/
type TestingPack = StackPack & Required<Pick<StackPack, 'runTests'>>;

function isTestingPack(pack: StackPack | undefined): pack is TestingPack {
  return pack?.runTests !== undefined;
}

/**
The test files found for one stack whose pack can run them.
*/
interface StackTests {
  stack: StackConfig;
  pack: TestingPack;
  /**
  The pack's covering-tests lookup, bound to the stack.
  */
  find: (file: string) => readonly string[] | undefined;
  tests: Set<string>;
  /**
  A non-test file whose covering tests could not be worked out.
  */
  isUnresolved: boolean;
}

/**
A test file runs itself; any other file runs the tests that cover it.
*/
function addTestsOf(entry: StackTests, file: string): void {
  if (entry.pack.isTestFile(file)) {
    entry.tests.add(file);
    return;
  }
  const covering = entry.find(file);
  if (covering === undefined) {
    entry.isUnresolved = true;
    return;
  }
  for (const test of covering) entry.tests.add(test);
}

/**
 * The test files to run for `input.files` and for `always`, grouped by the
 * stack that owns each, for the stacks whose pack has a runner. Each stack's
 * lookup is bound once, and reads nothing until it is first asked.
 */
function testsByStack(
  input: CoveringTestsInput,
  always: readonly string[],
): StackTests[] {
  const stacks = input.stacks ?? implicitStacks();
  const found = new Map<StackConfig, StackTests>();
  const entryOf = (file: string): StackTests | undefined => {
    const stack = stackOf(file, stacks);
    if (stack === undefined) return undefined;
    const pack = packOf(input.packs, stack);
    if (!isTestingPack(pack)) return undefined;
    const entry = found.get(stack) ?? {
      stack,
      pack,
      find: pack.coveringTests({ repoRoot: input.repoRoot, stack }),
      tests: new Set<string>(),
      isUnresolved: false,
    };
    found.set(stack, entry);
    return entry;
  };
  for (const file of input.files) {
    const entry = entryOf(file);
    if (entry !== undefined) addTestsOf(entry, file);
  }
  for (const file of always) entryOf(file)?.tests.add(file);
  return found.values().toArray();
}

/**
 * The repository's files each `alwaysRun` glob matches, and the globs that
 * match none. The repository is listed as git sees it (tracked, and
 * untracked but not ignored), and only when there is a glob to match.
 */
async function alwaysRunFiles(
  input: CoveringTestsInput,
): Promise<{ files: string[]; unmatched: string[] }> {
  if (input.alwaysRun.length === 0) return { files: [], unmatched: [] };
  const listed = await input.exec(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: input.repoRoot },
  );
  const repoFiles = listed.stdout.split('\0').filter((file) => file !== '');
  const matching = (glob: string): string[] =>
    repoFiles.filter((file) => path.posix.matchesGlob(file, glob));
  return {
    files: input.alwaysRun.flatMap((glob) => matching(glob)),
    unmatched: input.alwaysRun.filter((glob) => matching(glob).length === 0),
  };
}

/**
 * Why nothing ran, when the lookup found no test file at all, naming any
 * `alwaysRun` glob that matched nothing.
 */
function nothingFound(
  entries: readonly StackTests[],
  unmatched: readonly string[],
): string {
  const why = entries.some((entry) => entry.isUnresolved)
    ? 'which tests cover the changed files could not be worked out ' +
      '(no TypeScript to read their imports with)'
    : 'no test file imports the changed files, directly or through one module';
  const globs = unmatched.map((glob) => `"${glob}"`).join(', ');
  return unmatched.length === 0
    ? why
    : `${why}; fixerCheck.alwaysRun's ${globs} matched no file`;
}

function emptyPart(): TestsPart {
  return { ran: [], failures: [], noVerdict: [], notRun: [] };
}

function addOutcome(part: TestsPart, outcome: TestRun): void {
  if (outcome.outcome === 'ran') {
    part.ran.push({ tool: outcome.tool, files: outcome.files });
    part.failures.push(...outcome.failures);
  } else if (outcome.outcome === 'no-verdict') {
    part.noVerdict.push(outcome.message);
  } else {
    part.notRun.push(outcome.reason);
  }
}

/**
 * Run the tests covering `input.files`, each stack's through its own pack.
 * `undefined` when no file belongs to a stack whose pack runs tests, which
 * the report does not mention.
 */
export async function runCoveringTests(
  input: CoveringTestsInput,
): Promise<TestsPart | undefined> {
  const always = await alwaysRunFiles(input);
  const entries = testsByStack(input, always.files);
  if (entries.length === 0) return undefined;
  const part = emptyPart();
  const total = entries.reduce((sum, entry) => sum + entry.tests.size, 0);
  if (total === 0) {
    part.notRun.push(nothingFound(entries, always.unmatched));
    return part;
  }
  if (total > MAX_TEST_FILES_RUN) {
    part.notRun.push(
      `${String(total)} test files cover the changed files, more than the ` +
        `${String(MAX_TEST_FILES_RUN)} a check runs`,
    );
    return part;
  }
  const outcomes = await Promise.all(
    entries
      .filter((entry) => entry.tests.size > 0)
      .map(({ stack, pack, tests }) =>
        pack.runTests(
          {
            exec: input.exec,
            repoRoot: input.repoRoot,
            resolveBin: input.resolveBin,
            stack,
          },
          [...tests].toSorted((left, right) => left.localeCompare(right)),
          TEST_RUN_BUDGET_MS,
        ),
      ),
  );
  for (const outcome of outcomes) addOutcome(part, outcome);
  return part;
}
