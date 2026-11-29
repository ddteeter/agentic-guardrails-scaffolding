/**
 * What a duplication finding says, whichever detector found the clone
 * (`fallow dupes` for TypeScript, jscpd for Swift).
 *
 * The message carries the decision criterion rather than an instruction,
 * because the right answer is genuinely "extract" or "leave it" depending
 * on whether the copies should evolve together, and a fixer told only to
 * deduplicate will always deduplicate.
 */

import type { Violation } from '../violation.js';

/** How many sibling locations one violation's message names before it stops.
 *  A clone group is normally 2–4 sites; a runaway group (a generated file
 *  matching itself dozens of times) must not become the whole manifest. */
const MAX_SIBLINGS_NAMED = 8;

/**
Where one copy of a clone starts.
*/
interface CloneSite {
  file: string;
  line: number;
}

/**
 * One violation per site of a clone group, each naming the other sites.
 * A site's `size` is ` (17 lines)`, or nothing when the detector gave none;
 * `note` is a sentence about the whole group, with its trailing space.
 */
export function cloneViolations(
  group: readonly (CloneSite & { size: string })[],
  identity: { ruleId: string; tool: string; note?: string },
): Violation[] {
  return group.map((site, position) => ({
    ruleId: identity.ruleId,
    file: site.file,
    line: site.line,
    message: cloneMessage(group, position, {
      size: site.size,
      note: identity.note ?? '',
    }),
    severity: 'error' as const,
    fixable: false,
    tool: identity.tool,
  }));
}

/**
 * The message for the site at `position` of a clone group's `sites`: its
 * size, the other sites, the group's note, and the criterion.
 *
 * Sibling selection is BY INDEX, not by object identity. Two sites of one
 * group can carry identical field values, and a defensive identity filter
 * would silently drop a real site if a detector ever deduplicated its own
 * objects; an index is the one thing guaranteed to distinguish "this site"
 * from "an equal one".
 */
function cloneMessage(
  sites: readonly CloneSite[],
  position: number,
  wording: { size: string; note: string },
): string {
  const siblings = sites
    .filter((_, other) => other !== position)
    .slice(0, MAX_SIBLINGS_NAMED)
    .map((other) => `${other.file}:${String(other.line)}`)
    .join(', ');
  return (
    `Duplicated code${wording.size}, also at ${siblings}. ` +
    `${wording.note}Extract the shared ` +
    `logic when the duplicated behaviour should evolve together; leave it ` +
    `duplicated when the similarity is accidental and likely to diverge.`
  );
}
