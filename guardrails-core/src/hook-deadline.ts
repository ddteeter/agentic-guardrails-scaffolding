/**
 * When a hook gate must have decided, as an absolute instant (#317).
 *
 * A hook's deadline is `hookDeadlineSeconds` from the start of the hook's own
 * process, not from whenever the gate got round to starting its timer: the
 * capability check, the target lookup, a base resolved through `gh` and the
 * fixer stand-down all run before the gate does, and each spends the host's
 * time. A run delegated to another checkout's install (#123) inherits its
 * parent's instant and decides a little before it, so its own deny arrives
 * while the parent is still listening.
 */

/**
 * The environment variable a delegated run reads its parent's deadline from,
 * in epoch milliseconds. Set only by the delegating run.
 */
export const HOOK_DEADLINE_VARIABLE = 'GUARDRAILS_HOOK_DEADLINE';

/**
How long before its parent a delegated run decides.
*/
const DELEGATE_MARGIN_MS = 2000;

/**
 * What a gate does after stryker stops: the duplication and complexity
 * passes, the audit, the clone evidence and the run-log row. Measured at
 * about 7s together on #317; the rest is headroom.
 */
const AFTER_MUTATION_MS = 20_000;

/**
A whole number of decimal digits: the only parent deadline that is read.
*/
const EPOCH_MILLISECONDS = /^\d+$/u;

/**
 * The instant a hook gate must have decided by, epoch milliseconds: its own
 * process start plus `seconds`, or two seconds before its parent's, whichever
 * comes first. A parent value that is not a whole number is ignored.
 */
export function hookDeadline(run: {
  startedAt: number;
  seconds: number;
  parent?: string | undefined;
}): number {
  const own = Math.floor(run.startedAt + run.seconds * 1000);
  const parent = run.parent ?? '';
  return EPOCH_MILLISECONDS.test(parent)
    ? Math.min(own, Number(parent) - DELEGATE_MARGIN_MS)
    : own;
}

/**
 * The instant a hook gate's stryker run must stop by: early enough that a
 * stopped stryker has its `stopGraceSeconds` to exit and the gate still has
 * the time it needs after stryker to decide.
 */
export function mutationBudgetEnd(
  deadline: number,
  stopGraceSeconds: number,
): number {
  return deadline - stopGraceSeconds * 1000 - AFTER_MUTATION_MS;
}
