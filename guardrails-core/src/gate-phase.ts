/**
 * What the gate in this process is doing now (#317), for the deny a hook
 * deadline gives: a gate abandoned while it ran eslint, or mutated twelve
 * files, says so, rather than blaming the machine.
 *
 * Module state, as `pendingWait` is in `mutation-lock.ts`: one gate per hook
 * process, and the phases are set several modules deep, where nothing else
 * reaches the deadline. `decidingHook` clears it when a hook starts.
 */
const current = new Map<'phase', string>();

/**
Say what the gate is doing now, as a clause: `running eslint`.
*/
export function setGatePhase(phase: string): void {
  current.set('phase', phase);
}

/**
What the gate said it is doing, or `undefined` before it said anything.
*/
export function currentGatePhase(): string | undefined {
  return current.get('phase');
}

/**
Forget the phase: a new gate is starting.
*/
export function clearGatePhase(): void {
  current.clear();
}
