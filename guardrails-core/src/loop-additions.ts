/**
 * The life of a fix loop's record of what it added (#287), as the gates see
 * it. `add-only-grant.ts` writes what the refactorer adds; this decides when
 * a record starts, when it ends, and what a blocking pointer says about it.
 *
 * A structural loop opening starts a fresh record. A pass, a clean Stop and a
 * hand-back close it, and a closed record grants nothing, so a refactorer
 * that outlives its loop cannot keep adding. While the record is open, every
 * blocking pointer of its manifest names the files it lists: the main agent
 * owns them once the loop ends, and the refactorer's own report is not
 * checked.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';

import { loopAdditionsNote } from './gate-decision.js';
import { currentLoopRecord } from './scope.js';
import {
  listLoopAdditions,
  loadLoopAdditions,
  type LoopAdditions,
  type LoopAdditionsRead,
  saveLoopAdditions,
  stateDirectory,
} from './state-store.js';

/**
 * What a gate firing does to the record: a structural loop opens, the loop
 * ends (`close`, saying nothing), it is handed back to the main agent
 * (closing it, and saying what it added), or it goes on as it is.
 */
export type LoopEvent = 'open' | 'close' | 'hand-back' | 'keep';

const FRESH: LoopAdditions = { created: [], addedTo: [], isClosed: false };

/**
 * Move manifest `id`'s record for `event`, and return the note a blocking
 * pointer carries for it: '' unless the record is open, or this hand-back
 * just closed it.
 *
 * An unreadable record is left as it is. It denies the grant, and replacing
 * it would refund whatever it had counted.
 */
export function settleLoopAdditions(
  repoRoot: string,
  id: string,
  event: LoopEvent,
): string {
  const directory = stateDirectory(repoRoot);
  const read = loadLoopAdditions(directory, id);
  if (read.kind === 'unreadable') {
    return '';
  }
  const record =
    read.kind === 'record' && !read.record.isClosed ? read.record : undefined;
  if (record === undefined) {
    if (event === 'open') {
      saveLoopAdditions(directory, id, FRESH);
    }
    return '';
  }
  if (event === 'close' || event === 'hand-back') {
    saveLoopAdditions(directory, id, { ...record, isClosed: true });
  }
  return event === 'close'
    ? ''
    : loopAdditionsNote({
        created: record.created.filter((file) => isOnDisk(repoRoot, file)),
        addedTo: record.addedTo.filter((file) => isOnDisk(repoRoot, file)),
      });
}

function isOnDisk(repoRoot: string, file: string): boolean {
  return existsSync(path.join(repoRoot, file));
}

/**
 * The open record kept beside manifest `id` in state directory `directory`:
 * empty when there is none, it is closed, or it cannot be read.
 */
export function openLoopAdditions(
  directory: string,
  id: string,
): LoopAdditions {
  const read = currentLoopRecord(directory, id);
  return read.kind === 'record' ? read.record : FRESH;
}

/**
 * `guardrails report`'s section on the fix loops' records (#287): for each,
 * whether it is open, and what it created and added lines to. '' when there
 * is no record, so a repo that never used the grant reads as before.
 */
export function formatLoopAdditionsReport(directory: string): string {
  const records = listLoopAdditions(directory);
  if (records.length === 0) {
    return '';
  }
  const lines = records.map(
    ({ id, read }) => `  ${id}  ${recordSummary(read)}`,
  );
  return (
    `\nguardrails fix loops — what each added outside its manifest\n` +
    `${lines.join('\n')}\n`
  );
}

function recordSummary(read: LoopAdditionsRead): string {
  if (read.kind !== 'record') {
    return '(unreadable)';
  }
  const { record } = read;
  const named = [
    record.created.length > 0 ? `created: ${record.created.join(', ')}` : '',
    record.addedTo.length > 0
      ? `added lines to: ${record.addedTo.join(', ')}`
      : '',
  ].filter((part) => part !== '');
  const state = record.isClosed ? '(closed)' : '(open)';
  return `${state}  ${named.length === 0 ? 'nothing' : named.join('; ')}`;
}
