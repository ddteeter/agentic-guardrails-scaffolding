/**
`guardrails swift-mutate --all` (#395): mutate every file in a Swift
stack's mutation scope, whole files. A gate mutates the lines a change
touched, and on the default branch there is no change, so this hands the
gate's own analyzer the files git tracks and no base branch.

It runs whatever `analyzers["swift-mutate"]` says: naming the command is
asking for it. Every way it can test nothing is an error, because an exit
of 0 from a run that mutated no file would read as a clean one.
*/

import type { Exec } from './exec.js';
import type { MutationLock } from './mutation-lock.js';
import type { StackConfig } from './packs/pack.js';
import { stackOf } from './packs/stacks.js';
import { swiftInstallHint } from './packs/swift.js';
import { type SwiftAnalyzer, swiftAnalyzers } from './swift-pack/analyzers.js';
import { isInMutationScope } from './swift-pack/mutation-scope.js';
import { analyzerFailedViolation } from './verify/analyzer-failure.js';
import {
  malformedStackViolation,
  missingToolViolation,
  trackSpawnFailures,
} from './verify/index.js';
import type { Violation } from './violation.js';

const SWIFT_MUTATE = 'swift-mutate';
const CONFIG = 'guardrails.config.json';

export interface WholeRun {
  exec: Exec;
  repoRoot: string;
  resolveBin: (tool: string) => string;
  /**
  Every stack the repository configures: a file belongs to the most
  specific one, whichever pack that is.
  */
  stacks: readonly StackConfig[];
  /**
  What the configuration says that could not be read as a stack.
  */
  stackProblems: readonly string[];
  /**
  Absent, no lock is taken.
  */
  mutationLock: MutationLock | undefined;
  /**
  Defaults to the Swift pack's own; injected in tests.
  */
  analyzers?: readonly SwiftAnalyzer[] | undefined;
}

function nothingTested(message: string): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: CONFIG,
    message: `swift-mutate --all tested NO mutant: ${message}`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

export async function swiftMutateAll(run: WholeRun): Promise<Violation[]> {
  const { repoRoot, stacks } = run;
  // A stack that was dropped would go unmutated without a word.
  const violations = run.stackProblems.map((problem) =>
    malformedStackViolation(problem),
  );
  const swiftStacks = stacks.filter((stack) => stack.pack === 'swift');
  if (swiftStacks.length === 0) {
    return [
      ...violations,
      nothingTested(`${CONFIG} configures no Swift stack.`),
    ];
  }
  const { exec, failures } = trackSpawnFailures(run.exec);
  const listed = await exec('git', ['ls-files', '-z'], { cwd: repoRoot });
  if (listed.signal !== undefined || listed.code !== 0) {
    return [...violations, analyzerFailedViolation('git', listed)];
  }
  const mutators = (run.analyzers ?? swiftAnalyzers())
    .filter(({ tool }) => tool === SWIFT_MUTATE)
    .flatMap((analyzer) => swiftStacks.map((stack) => ({ analyzer, stack })));
  const tracked = listed.stdout.split('\0');
  for (const { analyzer, stack } of mutators) {
    const files = tracked.filter(
      (file) =>
        isInMutationScope(stack, file) && stackOf(file, stacks) === stack,
    );
    if (files.length === 0) {
      violations.push(
        nothingTested(
          `no file git tracks is in the mutation scope ("mutate" minus ` +
            `"mutateExclude") of the Swift stack at ${stack.root}.`,
        ),
      );
      continue;
    }
    const before = failures.length;
    violations.push(
      ...(await analyzer.run(
        { exec, repoRoot, profile: 'ci', mutationLock: run.mutationLock },
        run.resolveBin,
        files,
        stack,
      )),
    );
    if (failures.length > before) {
      violations.push(
        missingToolViolation(SWIFT_MUTATE, swiftInstallHint(analyzer.provider)),
      );
    }
  }
  return violations;
}
