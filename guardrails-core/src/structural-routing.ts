/**
 * Which findings a block's manifest holds (#287). Pure: the gates load and
 * save the loop state, and this decides over it.
 *
 * One actor at a time. A `clone-reshaped` finding goes to the main agent, a
 * structural one to the refactorer, and while either is open the other
 * findings wait: a restructure changes which line-level findings exist, and
 * a fixer editing the same files would be working against it.
 */

import { isStructural } from './loose-rules.js';
import { violationDigest } from './state.js';
import { CLONE_RESHAPED_RULE, type Violation } from './violation.js';

/**
 * The structural loop a manifest id is in: the digest of the structural
 * findings its last structural block named, and whether that loop has been
 * handed back to the main agent.
 */
export interface StructuralLoop {
  digest: string;
  isHandedBack: boolean;
}

interface PlanEntries {
  /**
  What the manifest holds.
  */
  entries: readonly Violation[];
  /**
  The findings held back for a later attempt.
  */
  held: readonly Violation[];
}

/**
 * - `reshaped`: the `clone-reshaped` findings, for the main agent;
 * - `structural`: the structural findings, for `fixer`, the refactorer;
 * - `handed-back`: the structural findings, for the main agent, because no
 *   refactorer is offered here or it already left them unchanged;
 * - `everything`: no sequencing.
 */
export type ManifestPlan = PlanEntries &
  (
    | { kind: 'reshaped' | 'handed-back' | 'everything'; fixer?: undefined }
    | { kind: 'structural'; fixer: string }
  );

/**
 * The exits every pointer gives for a duplication finding addressed to the
 * main agent (decision 3).
 */
export const DUPLICATION_EXITS =
  'Extract the shared code and call it from every copy, make one site call ' +
  'the other, or delete a copy.';

function split(
  violations: readonly Violation[],
  isEntry: (violation: Violation) => boolean,
): PlanEntries {
  return {
    entries: violations.filter((violation) => isEntry(violation)),
    held: violations.filter((violation) => !isEntry(violation)),
  };
}

function isReshaped(violation: Violation): boolean {
  return violation.ruleId === CLONE_RESHAPED_RULE;
}

function isStructuralFinding(violation: Violation): boolean {
  return isStructural(violation.ruleId);
}

/**
 * Is this structural loop already handed back on these same findings? A
 * changed digest is a new loop, which names the refactorer again.
 */
function isStillHandedBack(
  structural: readonly Violation[],
  loop: StructuralLoop | undefined,
): boolean {
  return (
    loop?.isHandedBack === true && loop.digest === violationDigest(structural)
  );
}

/**
 * What a block's manifest holds, first match wins: `clone-reshaped` findings;
 * then structural ones, handed back when no refactorer is offered or the loop
 * already handed these back; otherwise everything.
 */
export function planManifest(input: {
  violations: readonly Violation[];
  structuralFixer: string | undefined;
  loop: StructuralLoop | undefined;
}): ManifestPlan {
  const { violations, structuralFixer, loop } = input;
  if (violations.some((violation) => isReshaped(violation))) {
    return { kind: 'reshaped', ...split(violations, isReshaped) };
  }
  const structural = split(violations, isStructuralFinding);
  if (structural.entries.length === 0) {
    return { kind: 'everything', entries: violations, held: [] };
  }
  if (
    structuralFixer === undefined ||
    isStillHandedBack(structural.entries, loop)
  ) {
    return { kind: 'handed-back', ...structural };
  }
  return { kind: 'structural', fixer: structuralFixer, ...structural };
}

/**
 * - `held-over`: the structural findings were handed back and the main agent
 *   has had them, so the findings held behind them get the ladder: `entries`
 *   are those, and `held` the structural findings still open.
 */
export type StopPlan =
  ManifestPlan | (PlanEntries & { kind: 'held-over'; fixer?: undefined });

/**
 * What a Stop block's manifest holds (#287, decision 6): as `planManifest`,
 * except that a handed-back loop does not hold the other findings back
 * forever. Once the hand-back has blocked, the next firing on the same
 * structural findings works through the rest.
 */
export function planStop(input: {
  violations: readonly Violation[];
  structuralFixer: string | undefined;
  loop: StructuralLoop | undefined;
}): StopPlan {
  const plan = planManifest(input);
  if (
    plan.kind === 'handed-back' &&
    plan.held.length > 0 &&
    isStillHandedBack(plan.entries, input.loop)
  ) {
    return { kind: 'held-over', entries: plan.held, held: plan.entries };
  }
  return plan;
}
