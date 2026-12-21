/**
What a mutation run amounts to when the machine-wide lock kept it from
running: deferred to a later rung, or timed out at the rung that waits.
Shared by every analyzer that mutates under the lock (Stryker's, and the
Swift runner's), so the two say the same thing in the same words: `ship`
and the gate read these rule ids and the timeout's marker. A run stopped at
its hold cap (#421) is here too: it is the lock that stopped it.
*/

import { capClause, secondsText } from '../hold-cap.js';
import {
  type HoldCappedRun,
  LOCK_TIMEOUT_MARKER,
  MUTATION_LOCK_TIMEOUT_RULE,
  type MutationLock,
} from '../mutation-lock.js';
import { MUTATION_DEFERRED_RULE, type Violation } from '../violation.js';
import type { Rung } from './analyzer-policy.js';

/**
A changed file this rung did NOT mutate, because another checkout held the
machine lock past this rung's wait. A warning: the next rung re-mutates the
whole branch, so nothing escapes -- and the message says so in as many words,
because an agent told only "lock busy" retries in a loop or waits in the
foreground, and neither helps.
*/
export function mutationDeferredViolation(
  file: string,
  rung: Rung,
  holding: string,
): Violation {
  return {
    ruleId: MUTATION_DEFERRED_RULE,
    file,
    message:
      `mutation testing deferred: the machine-wide mutation lock is busy ` +
      `(${holding}). This file will be mutation-tested at the ` +
      `${nextRungAfter(rung)} rung. Nothing to do — do not retry to force it, ` +
      `and do not wait for the lock.`,
    severity: 'warn',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
How an over-budget deferral's message starts (#317). The commit pointer
reads it, as `ship` reads `LOCK_TIMEOUT_MARKER`, to say why mutation was
deferred: the two deferrals share one rule id.
*/
export const OVER_BUDGET_MARKER =
  'mutation testing deferred: the hook ran out of time';

/**
A changed file a hook gate did NOT finish mutating, because its stryker
run had to stop before the hook's deadline (#317). A warning, as a busy
lock's deferral is: a rung with no deadline measures it.
*/
export function mutationOverBudgetViolation(file: string): Violation {
  return {
    ruleId: MUTATION_DEFERRED_RULE,
    file,
    message:
      `${OVER_BUDGET_MARKER} before stryker finished this file. A rung with ` +
      `no deadline runs it: git's own pre-commit hook if it runs the gate, ` +
      `and the push rung in any case. Nothing to do — do not retry to force ` +
      `it.`,
    severity: 'warn',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
Where a deferred mutation run is picked up again.
*/
function nextRungAfter(rung: Rung): string {
  return rung === 'stop' ? 'commit' : 'push';
}

/**
The push rung waited its whole wait and never got the lock. Not a code
violation -- no edit resolves it -- so the gate reports it apart from a block
and names no fixer (see `runCommitGate`). The marker is the string `ship`
classifies as a lock timeout.
*/
export function mutationLockTimeoutViolation(
  file: string,
  lock: MutationLock,
  holding: string,
): Violation {
  const wait = lock.config.pushWaitSeconds;
  const lockPath = lock.path;
  return {
    ruleId: MUTATION_LOCK_TIMEOUT_RULE,
    file,
    message:
      `${LOCK_TIMEOUT_MARKER} after ${String(wait)}s (${holding}). Re-run the push to re-queue (in the background if your ` +
      `harness supports it); never bypass it with --no-verify. The lock is ` +
      `held on a file descriptor, so it frees itself if its holder dies: if ` +
      `nothing is running, report it rather than deleting ${lockPath}.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
The rule id of a push or ci run stopped at its hold cap (#421).
*/
const MUTATION_HOLD_CAPPED_RULE = 'guardrails/mutation-hold-capped';

/**
How a hold-cap deferral's message starts (#421). The commit pointer reads
it, as it reads `OVER_BUDGET_MARKER`, to say why mutation was deferred.
*/
export const HOLD_CAP_DEFERRAL_MARKER =
  'mutation testing deferred: stryker held the gate lock past its cap';

/**
What a stopped run held, and the cap it was stopped at.
*/
type HoldCapped = Pick<HoldCappedRun, 'cap' | 'heldMs'>;

/**
`(held 1203s; cap 1200s, …)`, as a deferral's message carries it.
*/
function heldClause(run: HoldCapped): string {
  return `(held ${secondsText(run.heldMs)}; ${capClause(run.cap)})`;
}

/**
The clause a hold-cap deferral names the time held and the cap in, or
`undefined` for any other finding.
*/
export function holdCapDeferralClause(
  violation: Violation,
): string | undefined {
  const { message } = violation;
  return message.startsWith(HOLD_CAP_DEFERRAL_MARKER)
    ? message.slice(
        HOLD_CAP_DEFERRAL_MARKER.length + 1,
        message.indexOf(')') + 1,
      )
    : undefined;
}

/**
A changed file a stop or commit rung did NOT finish mutating, because its
stryker run held the gate lock past its cap and was stopped (#421). A
warning, as the budget's deferral is: the push rung measures it.
*/
function mutationHoldCapDeferral(
  file: string,
  rung: Rung,
  run: HoldCapped,
): Violation {
  return {
    ruleId: MUTATION_DEFERRED_RULE,
    file,
    message:
      `${HOLD_CAP_DEFERRAL_MARKER} ${heldClause(run)} and was stopped ` +
      `before it finished this file. This file will be mutation-tested at ` +
      `the ${nextRungAfter(rung)} rung, under the same cap. Nothing to do ` +
      `now — do not retry to force it.`,
    severity: 'warn',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
A push or ci run stopped at its hold cap (#421). It blocks: no later local
rung measures the mutants, and a run that hangs must not pass as clean. Not
a code finding -- the stop's partial report is never read -- so it is filed
where an analyzer that gave no verdict is.
*/
function mutationHoldCappedViolation(file: string, run: HoldCapped): Violation {
  return {
    ruleId: MUTATION_HOLD_CAPPED_RULE,
    file,
    message:
      `stryker held the gate lock ${secondsText(run.heldMs)}, past its cap ` +
      `(${capClause(run.cap)}), and was stopped: its mutants were NOT ` +
      `measured, so this gate has no mutation verdict, and the partial ` +
      `report the stop left is not read. A run that hangs -- a test stuck on ` +
      `a child that never exits -- is the usual cause: run the suite ` +
      `directly to find it. If the run is legitimately this long, set ` +
      `mutationLock.maxHoldSeconds in guardrails.config.json (0 for no cap).`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
What a run stopped at its hold cap reports (#421): at push and ci, one
block, filed against `blockOn`; at stop and commit, a deferral of each of
`files` to the next rung, as a budget cut is deferred.
*/
export function holdCappedViolations(
  run: HoldCapped,
  scope: { files: readonly string[]; blockOn: string; rung: Rung },
): Violation[] {
  return scope.rung === 'push' || scope.rung === 'ci'
    ? [mutationHoldCappedViolation(scope.blockOn, run)]
    : scope.files.map((file) => mutationHoldCapDeferral(file, scope.rung, run));
}
