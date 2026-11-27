/**
 * jscpd adapter (`swift-dupes`): the JSON report jscpd writes with
 * `-a -r json` into violations.
 *
 * The report is a list of clone PAIRS, never groups: four copies of one
 * function are three pairs off the first, and a pair the others imply is
 * left out. A fixer shown one pair of four copies would merge two and
 * leave two, so pairs that share a fragment are joined into one group here
 * and every member names all the others.
 *
 * Scoping is the TypeScript `dupes` analyzer's rule (see
 * `verify/fallow-adapter.ts`): the whole stack is scanned, a group is kept
 * when the change touches one of its members, and a kept group reports
 * every member, changed or not.
 *
 * A pair that cannot be read makes the whole report unreadable. The runner
 * names every scanned file itself, so a side with no place in the
 * repository means the report is not in the shape this was written
 * against, and what could still be read of it is not a verdict.
 */

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import { cloneViolations } from '../verify/clone-message.js';
import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';

const RULE_ID = 'jscpd/code-duplication';

const RENAMED_NOTE =
  'Some of these are the same code under other names or in another order. ';

/**
One copy: a run of lines of one file, repo-relative.
*/
interface Fragment {
  file: string;
  start: number;
  end: number;
}

interface Group {
  /**
  No two of a group's members overlap, and no member of another group does.
  */
  members: Fragment[];
  /**
  Is every pair in it a word-for-word copy?
  */
  isExact: boolean;
}

function fragmentOf(
  side: unknown,
  roots: readonly string[],
): Fragment | undefined {
  if (
    !isRecord(side) ||
    typeof side.name !== 'string' ||
    typeof side.start !== 'number' ||
    typeof side.end !== 'number'
  ) {
    return undefined;
  }
  const file = repoPathOf(side.name, roots);
  return file === undefined
    ? undefined
    : { file, start: side.start, end: side.end };
}

/**
One pair as a group of its own, or `undefined` when it cannot be read.
*/
function pairOf(entry: unknown, roots: readonly string[]): Group | undefined {
  if (!isRecord(entry)) {
    return undefined;
  }
  const first = fragmentOf(entry.firstFile, roots);
  const second = fragmentOf(entry.secondFile, roots);
  return first === undefined || second === undefined
    ? undefined
    : { members: [first, second], isExact: entry.kind === 'exact' };
}

function isOverlapping(left: Fragment, right: Fragment): boolean {
  return (
    left.file === right.file &&
    left.start <= right.end &&
    right.start <= left.end
  );
}

function byPlace(left: Fragment, right: Fragment): number {
  return left.file.localeCompare(right.file) || left.start - right.start;
}

/**
 * `fragments` with every run of overlapping ones made one: the token pass
 * and the structural pass each report a function, a line apart.
 */
function merged(fragments: readonly Fragment[]): Fragment[] {
  const members: Fragment[] = [];
  for (const fragment of fragments.toSorted(byPlace)) {
    const last = members.at(-1);
    if (last !== undefined && isOverlapping(last, fragment)) {
      last.end = Math.max(last.end, fragment.end);
    } else {
      members.push({ ...fragment });
    }
  }
  return members;
}

function isTouching(group: Group, pair: Group): boolean {
  return group.members.some((member) =>
    pair.members.some((side) => isOverlapping(member, side)),
  );
}

/**
 * The groups the pairs make: a pair joins every group one of its sides
 * overlaps a member of, and those groups become one.
 */
function groupsOf(pairs: readonly Group[]): Group[] {
  let groups: Group[] = [];
  for (const pair of pairs) {
    const joined = groups.filter((group) => isTouching(group, pair));
    const apart = groups.filter((group) => !isTouching(group, pair));
    groups = [
      ...apart,
      {
        members: merged([...joined, pair].flatMap((group) => group.members)),
        isExact: [...joined, pair].every((group) => group.isExact),
      },
    ];
  }
  return groups;
}

function violationsOf(group: Group): Violation[] {
  const sites = group.members.map((member) => ({
    file: member.file,
    line: member.start,
    size: ` (${String(member.end - member.start + 1)} lines)`,
  }));
  return cloneViolations(sites, {
    ruleId: RULE_ID,
    tool: 'swift-dupes',
    ...(!group.isExact && { note: RENAMED_NOTE }),
  });
}

/**
 * What a run wrote: whether it is a report at all, and a violation for
 * every member of each clone group that has a member in `scope.changed`
 * (repo-relative paths). `scope.roots` is every absolute form the
 * repository root takes, which the report's paths are read against.
 */
export function parseJscpdReport(
  text: string,
  scope: { roots: readonly string[]; changed: ReadonlySet<string> },
): { isReport: boolean; violations: Violation[] } {
  const { parsed } = parseJsonText(text);
  const entries: unknown = isRecord(parsed) ? parsed.duplicates : undefined;
  if (!Array.isArray(entries)) {
    return { isReport: false, violations: [] };
  }
  const pairs = entries.flatMap((entry: unknown) => {
    const pair = pairOf(entry, scope.roots);
    return pair === undefined ? [] : [pair];
  });
  if (pairs.length < entries.length) {
    return { isReport: false, violations: [] };
  }
  return {
    isReport: true,
    violations: groupsOf(pairs)
      .filter((group) =>
        group.members.some((member) => scope.changed.has(member.file)),
      )
      .flatMap((group) => violationsOf(group)),
  };
}
