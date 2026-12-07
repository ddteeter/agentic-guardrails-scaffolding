/**
 * The clone record and the git-backed half of the evidence check (#287).
 *
 * When a gate blocks on a `fallow/code-duplication` group, it records the
 * group with a pre-image of every instance's file, stored as a git blob
 * (`git hash-object -w`) so a later `git diff` has an exact "before". On a
 * later firing of the same rung, each recorded group is checked against the
 * whole-tree report: still there, gone with no copy touched, gone because a
 * copy was removed, or gone because one copy was reshaped until the match
 * broke. Only the last raises a finding. `clone-evidence.ts` holds the rule;
 * this module gathers what the rule reads.
 *
 * Block once, then release: a false `clone-reshaped` has no honest exit (the
 * code is already fine), so a group that would raise it a second time is
 * dropped and returned as released, for the gate to print and log.
 */

import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  type CloneGroup,
  type CloneSpan,
  type InstanceChange,
  judgeCloneGroup,
  parseHunkPairs,
} from './clone-evidence.js';
import { addedSuppressions } from './edit-suppressions.js';
import type { Exec } from './exec.js';
import { isRecord } from './is-record.js';
import { readJsonFile } from './json-file.js';
import { CLONE_RECORD_SUFFIX } from './state-store.js';
import {
  CLONE_RESHAPED_RULE,
  DUPLICATION_RULE,
  type Violation,
} from './violation.js';

/**
One recorded instance: its span, and the blob of its file when recorded.
*/
interface RecordedInstance extends CloneSpan {
  blob: string;
}

export interface RecordedGroup {
  lineCount: number;
  /**
  Whether a `clone-reshaped` finding was already raised for this group.
  */
  isReported: boolean;
  instances: RecordedInstance[];
}

interface GitContext {
  exec: Exec;
  repoRoot: string;
}

interface CloneCheckInput extends GitContext {
  record: readonly RecordedGroup[];
  /**
  Every group of the current whole-tree report, before diff scoping.
  */
  current: readonly CloneGroup[];
}

interface CloneCheck {
  violations: Violation[];
  /**
  The recorded groups to keep.
  */
  remaining: RecordedGroup[];
  /**
  The current groups a recorded group is still reported as.
  */
  matched: CloneGroup[];
  /**
  The spans of `clone-reshaped` findings not raised a second time.
  */
  released: CloneSpan[];
  /**
  How many recorded groups were no longer reported and were given a verdict.
  */
  judged: number;
}

interface RecordInput extends CloneCheckInput {
  violations: readonly Violation[];
  matched: readonly CloneGroup[];
}

function cloneRecordFile(directory: string, id: string): string {
  return path.join(directory, `${id}${CLONE_RECORD_SUFFIX}`);
}

function isRecordedInstance(value: unknown): value is RecordedInstance {
  return (
    isRecord(value) &&
    typeof value.file === 'string' &&
    typeof value.start === 'number' &&
    typeof value.end === 'number' &&
    typeof value.blob === 'string'
  );
}

function isRecordedGroup(value: unknown): value is RecordedGroup {
  return (
    isRecord(value) &&
    typeof value.lineCount === 'number' &&
    typeof value.isReported === 'boolean' &&
    Array.isArray(value.instances) &&
    value.instances.every((instance) => isRecordedInstance(instance))
  );
}

/**
The record kept beside manifest `id`; missing or malformed reads as empty.
*/
export function loadCloneRecord(
  directory: string,
  id: string,
): RecordedGroup[] {
  const { parsed } = readJsonFile(cloneRecordFile(directory, id));
  return Array.isArray(parsed)
    ? parsed.filter((group) => isRecordedGroup(group))
    : [];
}

/**
Write the record; an empty one deletes the file.
*/
export function saveCloneRecord(
  directory: string,
  id: string,
  groups: readonly RecordedGroup[],
): void {
  const file = cloneRecordFile(directory, id);
  if (groups.length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, `${JSON.stringify(groups, null, 2)}\n`);
}

/**
`git <args>` from the repository root; its stdout, or `undefined` on failure.
*/
async function git(
  context: GitContext,
  args: string[],
): Promise<string | undefined> {
  const result = await context.exec('git', args, { cwd: context.repoRoot });
  return result.code === 0 ? result.stdout : undefined;
}

async function hashFile(
  context: GitContext,
  file: string,
): Promise<string | undefined> {
  const id = await git(context, ['hash-object', '-w', '--', file]);
  return id?.trim();
}

/**
A file's current text, or `undefined` when no file is at that path any more:
it was deleted, or a directory took its place.
*/
function currentText(repoRoot: string, file: string): string | undefined {
  const filePath = path.join(repoRoot, file);
  const isFile = statSync(filePath, { throwIfNoEntry: false })?.isFile();
  return isFile === true ? readFileSync(filePath, 'utf8') : undefined;
}

/**
 * What happened to one recorded instance's file since it was recorded;
 * `undefined` when a git call failed, typically on a pruned blob.
 */
async function instanceChange(
  context: GitContext,
  instance: RecordedInstance,
): Promise<InstanceChange | undefined> {
  const span = {
    file: instance.file,
    start: instance.start,
    end: instance.end,
  };
  const after = currentText(context.repoRoot, instance.file);
  const unchanged = {
    span,
    isFileDeleted: false,
    hunks: [],
  };
  if (after === undefined) {
    return { ...unchanged, isFileDeleted: true, before: '', after: '' };
  }
  const blob = await hashFile(context, instance.file);
  if (blob === undefined) return undefined;
  if (blob === instance.blob) return { ...unchanged, before: after, after };
  const [diff, before] = await Promise.all([
    git(context, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '-U0',
      instance.blob,
      blob,
    ]),
    git(context, ['cat-file', '-p', instance.blob]),
  ]);
  if (diff === undefined || before === undefined) return undefined;
  return {
    span,
    isFileDeleted: false,
    hunks: parseHunkPairs(diff),
    before,
    after,
  };
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/**
Every instance's change, or `undefined` if any could not be read.
*/
async function groupChanges(
  context: GitContext,
  group: RecordedGroup,
): Promise<InstanceChange[] | undefined> {
  const changes = await Promise.all(
    group.instances.map((instance) => instanceChange(context, instance)),
  );
  const read = changes.filter((change) => isDefined(change));
  return read.length === changes.length ? read : undefined;
}

/**
Whether an instance's edit added a fallow ignore directive.
*/
function hasAddedIgnore(changes: readonly InstanceChange[]): boolean {
  return addedSuppressions(
    changes.map((change) => ({
      file: change.span.file,
      before: change.before,
      after: change.after,
    })),
  ).some((finding) => finding.kind === 'analyzer-ignore');
}

function place(span: CloneSpan): string {
  return `${span.file}:${span.start}-${span.end}`;
}

function reshapedMessage(siblings: readonly CloneSpan[]): string {
  return (
    `This block was reported as duplicated with ` +
    `${siblings.map((span) => place(span)).join(', ')}. It no longer ` +
    `matches, but the copy is still here: one copy was edited until the ` +
    `match broke while the other was left as it was. Remove the ` +
    `duplication: extract the shared code and call it from every copy, make ` +
    `this site call the other, or delete a copy. If the similarity is ` +
    `accidental, restore the original and ask the developer for a ` +
    `sanction. Editing a copy until the match breaks is not a fix.`
  );
}

function reshapedViolations(kept: readonly CloneSpan[]): Violation[] {
  return kept.map((span) => ({
    ruleId: CLONE_RESHAPED_RULE,
    file: span.file,
    line: span.start,
    message: reshapedMessage(kept.filter((other) => other !== span)),
    severity: 'error',
    fixable: false,
    tool: 'dupes',
  }));
}

function nothing(): CloneCheck {
  return {
    violations: [],
    remaining: [],
    matched: [],
    released: [],
    judged: 0,
  };
}

/**
A group no longer reported, and given a verdict that needs nothing more.
*/
function judged(): CloneCheck {
  return { ...nothing(), judged: 1 };
}

function reshaped(group: RecordedGroup, kept: CloneSpan[]): CloneCheck {
  if (group.isReported) return { ...judged(), released: kept };
  return {
    ...judged(),
    violations: reshapedViolations(kept),
    remaining: [{ ...group, isReported: true }],
  };
}

async function checkGroup(
  input: CloneCheckInput,
  group: RecordedGroup,
): Promise<CloneCheck> {
  const changes = await groupChanges(input, group);
  if (changes === undefined || hasAddedIgnore(changes)) return nothing();
  const verdict = judgeCloneGroup(changes, input.current);
  if (verdict.outcome === 'present') {
    return { ...nothing(), remaining: [group], matched: [verdict.group] };
  }
  if (verdict.outcome === 'reshaped') return reshaped(group, verdict.kept);
  return judged();
}

/**
 * Check every recorded group against the current whole-tree report. A
 * present group is kept and its current group is named in `matched`; an
 * untouched or resolved one is dropped; a reshaped one raises
 * `clone-reshaped` once and is released the next time. `judged` counts the
 * groups no longer reported that were given one of those verdicts (#296).
 */
export async function checkCloneRecord(
  input: CloneCheckInput,
): Promise<CloneCheck> {
  const checks = await Promise.all(
    input.record.map((group) => checkGroup(input, group)),
  );
  return {
    violations: checks.flatMap((check) => check.violations),
    remaining: checks.flatMap((check) => check.remaining),
    matched: checks.flatMap((check) => check.matched),
    released: checks.flatMap((check) => check.released),
    judged: checks.reduce((total, check) => total + check.judged, 0),
  };
}

async function recordGroup(
  context: GitContext,
  group: CloneGroup,
): Promise<RecordedGroup | undefined> {
  const instances = await Promise.all(
    group.instances.map(async (instance) => {
      const blob = await hashFile(context, instance.file);
      return blob === undefined ? undefined : { ...instance, blob };
    }),
  );
  const hashed = instances.filter((instance) => isDefined(instance));
  if (hashed.length < instances.length) return undefined;
  return { lineCount: group.lineCount, isReported: false, instances: hashed };
}

function isNamedBy(group: CloneGroup, named: readonly Violation[]): boolean {
  return group.instances.some((instance) =>
    named.some(
      (violation) =>
        violation.file === instance.file && violation.line === instance.start,
    ),
  );
}

/**
 * The record plus every current group a duplication violation names that is
 * not already recorded (`matched`) and whose instances all span more than
 * one line, each with its files' pre-image blobs.
 */
export async function recordCloneGroups(
  input: RecordInput,
): Promise<RecordedGroup[]> {
  const named = input.violations.filter(
    (violation) => violation.ruleId === DUPLICATION_RULE,
  );
  const fresh = input.current.filter(
    (group) =>
      !input.matched.includes(group) &&
      group.instances.every((instance) => instance.end > instance.start) &&
      isNamedBy(group, named),
  );
  const recorded = await Promise.all(
    fresh.map((group) => recordGroup(input, group)),
  );
  return [...input.record, ...recorded.filter((group) => isDefined(group))];
}
