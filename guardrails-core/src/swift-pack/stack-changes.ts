/**
 * What a branch did to a Swift stack's config that a reviewer should see
 * (`QUESTIONS.md` entries 10 and 21), for `sanctions-check` to print the
 * way it prints a new grant: an import count that went down (a rule or a
 * name was removed from the import rules), and any change to what
 * mutation testing covers (`mutate`, `mutateExclude`, the runner's
 * `operators`). The diff auditor flags a line added under those keys and
 * cannot see one deleted; both versions of the config are in hand here.
 *
 * Printed, never failed on: merging the pull request is the approval. A
 * repository with no Swift stack prints nothing.
 */

import type { ImportCounts, StackConfig } from '../packs/pack.js';

const REVIEWED = '(reviewed by merging this pull request):';

const NOT_SET = 'not set';

function shown(value: unknown): string {
  return value === undefined ? NOT_SET : JSON.stringify(value);
}

interface Pair {
  root: string;
  base: StackConfig | undefined;
  head: StackConfig | undefined;
}

/**
The Swift stacks of either config, paired by root: head's first, in its
order, then those only the base has.
*/
function pairs(
  base: readonly StackConfig[],
  head: readonly StackConfig[],
): Pair[] {
  const isSwift = (stack: StackConfig): boolean => stack.pack === 'swift';
  const before = base.filter((stack) => isSwift(stack));
  const after = head.filter((stack) => isSwift(stack));
  const byRoot = (stacks: readonly StackConfig[], root: string) =>
    stacks.find((stack) => stack.root === root);
  return [
    ...after.map((stack) => ({
      root: stack.root,
      base: byRoot(before, stack.root),
      head: stack,
    })),
    ...before
      .filter((stack) => byRoot(after, stack.root) === undefined)
      .map((stack) => ({ root: stack.root, base: stack, head: undefined })),
  ];
}

const COUNTED: readonly (keyof ImportCounts)[] = ['rules', 'names'];

function loweredCounts(pair: Pair): string[] {
  return COUNTED.flatMap((what) => {
    const before = pair.base?.importCounts?.[what] ?? 0;
    const after = pair.head?.importCounts?.[what];
    return (after ?? 0) < before
      ? [
          `  - ${pair.root}: importCounts.${what} ${String(before)} → ` +
            (after === undefined ? NOT_SET : String(after)),
        ]
      : [];
  });
}

/**
What mutation testing covers, by the key that says so.
*/
function scopeOf(stack: StackConfig | undefined): [string, unknown][] {
  return [
    ['mutate', stack?.mutate],
    ['mutateExclude', stack?.mutateExclude],
    ['mutation.operators', stack?.mutation?.operators],
  ];
}

function scopeChanges(pair: Pair): string[] {
  const before = scopeOf(pair.base);
  return scopeOf(pair.head).flatMap(([key, after], index) => {
    const was = shown(before[index]?.[1]);
    const is = shown(after);
    return was === is ? [] : [`  - ${pair.root}: ${key} ${was} → ${is}`];
  });
}

/**
 * The lines to print, each under its heading; none when neither a count
 * went down nor the mutation scope changed.
 */
export function stackChangeReport(
  base: readonly StackConfig[],
  head: readonly StackConfig[],
): string[] {
  const paired = pairs(base, head);
  const lowered = paired.flatMap((pair) => loweredCounts(pair));
  const scope = paired.flatMap((pair) => scopeChanges(pair));
  return [
    ...(lowered.length > 0
      ? [
          `guardrails: ${String(lowered.length)} import count(s) LOWERED on ` +
            `this branch: a rule or a name was removed from a Swift stack’s ` +
            `import rules ${REVIEWED}`,
          ...lowered,
        ]
      : []),
    ...(scope.length > 0
      ? [
          `guardrails: ${String(scope.length)} change(s) on this branch to ` +
            `what Swift mutation testing covers ${REVIEWED}`,
          ...scope,
        ]
      : []),
  ];
}
