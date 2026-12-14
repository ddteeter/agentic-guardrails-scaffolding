/**
 * What a mutation run amounts to when the machine-wide lock kept it from
 * running: deferred to a later rung, or timed out at the rung that waits.
 * Shared by every analyzer that mutates under the lock (Stryker's, and the
 * Swift runner's), so the two say the same thing in the same words: `ship`
 * and the gate read these rule ids and the timeout's marker.
 */

import {
  LOCK_TIMEOUT_MARKER,
  MUTATION_LOCK_TIMEOUT_RULE,
  type MutationLock,
} from '../mutation-lock.js';
import { MUTATION_DEFERRED_RULE, type Violation } from '../violation.js';
import type { Rung } from './analyzer-policy.js';

/**
 * A changed file this rung did NOT mutate, because another checkout held the
 * machine lock past this rung's wait. A warning: the next rung re-mutates the
 * whole branch, so nothing escapes -- and the message says so in as many words,
 * because an agent told only "lock busy" retries in a loop or waits in the
 * foreground, and neither helps.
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
 * How an over-budget deferral's message starts (#317). The commit pointer
 * reads it, as `ship` reads `LOCK_TIMEOUT_MARKER`, to say why mutation was
 * deferred: the two deferrals share one rule id.
 */
export const OVER_BUDGET_MARKER =
  'mutation testing deferred: the hook ran out of time';

/**
 * A changed file a hook gate did NOT finish mutating, because its stryker
 * run had to stop before the hook's deadline (#317). A warning, as a busy
 * lock's deferral is: a rung with no deadline measures it.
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
 * The push rung waited its whole wait and never got the lock. Not a code
 * violation -- no edit resolves it -- so the gate reports it apart from a block
 * and names no fixer (see `runCommitGate`). The marker is the string `ship`
 * classifies as a lock timeout.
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
