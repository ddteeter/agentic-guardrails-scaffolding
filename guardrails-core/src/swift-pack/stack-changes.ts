/**
 * What a branch did to a Swift stack's config that a reviewer should see
 * (the Swift pack design, Owner decisions 10 and 21), for `sanctions-check` to print the
 * way it prints a new grant: an import count that went down (a rule or a
 * name was removed from the import rules), any change to what mutation
 * testing covers (`mutate`, `mutateExclude`, the runner's `operators`),
 * and any change to another setting of the stack. The diff auditor flags a
 * line added inside `stacks` and cannot see one deleted; both versions of
 * the config are in hand here.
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
A setting's name as it is printed, and how it is read off a stack: one
that may be missing on a side (`SCOPE`, `PRESENCE`), or one read only
where both sides have the stack (`SETTINGS`).
*/
type SettingReader<Stack = StackConfig | undefined> = [
  string,
  (stack: Stack) => unknown,
];

/**
What mutation testing covers: each key that says so, and how it is read.
*/
const SCOPE: readonly SettingReader[] = [
  ['mutate', (stack) => stack?.mutate],
  ['mutateExclude', (stack) => stack?.mutateExclude],
  ['mutation.operators', (stack) => stack?.mutation?.operators],
];

function changesIn<Stack>(
  keys: readonly SettingReader<Stack>[],
  root: string,
  base: Stack,
  head: Stack,
): string[] {
  return keys.flatMap(([key, read]) => {
    const was = shown(read(base));
    const is = shown(read(head));
    return was === is ? [] : [`  - ${root}: ${key} ${was} → ${is}`];
  });
}

/**
 * Every other setting of a stack, and how it is read. Each can loosen a
 * check (`exclude`, `debugTargets`, an emptied `requiredSettings`, an
 * approval in `allowlist` or `allowPluginsIn`, a glob in `dupesExclude`,
 * a time limit no mutant's build can meet), and a deleted one adds no line for the diff auditor to
 * see: a `tools` pin taken out turns its tool off, a glob taken out of
 * `packages` narrows what ci covers, an `app` taken out builds no app.
 */
const SETTINGS: readonly SettingReader<StackConfig>[] = [
  ...(
    [
      'exclude',
      'wholeProjectTrigger',
      'debugTargets',
      'developerDir',
      'tools',
      'packages',
      'allowlist',
      'allowPluginsIn',
      'requiredSettings',
      'importRules',
      'dupesExclude',
      'app',
    ] as const
  ).map((key): SettingReader<StackConfig> => [key, (stack) => stack[key]]),
  ...(['workers', 'timeoutFactor', 'timeoutMs', 'buildTimeoutMs'] as const).map(
    (key): SettingReader<StackConfig> => [
      `mutation.${key}`,
      (stack) => stack.mutation?.[key],
    ],
  ),
];

/**
What says a stack is there at all.
*/
const PRESENCE: typeof SCOPE = [['pack', (stack) => stack?.pack]];

/**
 * A stack on both sides is compared setting by setting. One that is gone,
 * or new, is one line: nothing gates its files as Swift any more, or
 * everything it sets is new.
 */
function settingChanges({ root, base, head }: Pair): string[] {
  if (base === undefined || head === undefined) {
    return changesIn(PRESENCE, root, base, head);
  }
  return changesIn(SETTINGS, root, base, head);
}

/**
 * The lines to print, each under its heading; none when no count went
 * down and no setting of a Swift stack changed.
 */
export function stackChangeReport(
  base: readonly StackConfig[],
  head: readonly StackConfig[],
): string[] {
  const paired = pairs(base, head);
  const lowered = paired.flatMap((pair) => loweredCounts(pair));
  const scope = paired.flatMap((pair) =>
    changesIn(SCOPE, pair.root, pair.base, pair.head),
  );
  const settings = paired.flatMap((pair) => settingChanges(pair));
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
    ...(settings.length > 0
      ? [
          `guardrails: ${String(settings.length)} other change(s) on this ` +
            `branch to a Swift stack’s settings ${REVIEWED}`,
          ...settings,
        ]
      : []),
  ];
}
