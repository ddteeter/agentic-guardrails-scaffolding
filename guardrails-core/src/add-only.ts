/**
 * Does an edit only ADD lines to a file (#287)? Pure: the scope-check hook
 * reads the file and applies the answer.
 *
 * The refactorer may insert lines into a file outside its manifest -- an
 * import, an export, a call -- and change nothing already there. The check
 * runs on whole-file text, never on an edit tool's fragments: on the line
 * `const a = 1;`, the fragment pair `a = 1;` -> `x\na = 1;` keeps every
 * fragment line and still rewrites the file's line.
 */

const BYTE_ORDER_MARK = '﻿';

/**
 * Is every line of `before` still in `after`, exactly and in order?
 *
 * Split on `\n` only, so a `\r` is part of its line and a changed line ending
 * is a changed line. Greedy in-order matching is exact for a subsequence test
 * and linear in the two lengths. An empty file has no lines to keep; a byte
 * order mark added or removed changes how every tool reads the file, so it is
 * never an addition.
 */
export function isEveryLineKept(before: string, after: string): boolean {
  if (before === '') {
    return true;
  }
  if (
    before.startsWith(BYTE_ORDER_MARK) !== after.startsWith(BYTE_ORDER_MARK)
  ) {
    return false;
  }
  const kept = before.split('\n');
  const candidates = after.split('\n');
  let next = 0;
  for (const line of candidates) {
    if (line === kept[next]) {
      next += 1;
    }
  }
  return next === kept.length;
}

/**
A string replacement, or a whole-file write when it has no `before`.
*/
interface TextEdit {
  readonly before?: string;
  readonly after: string;
  readonly isReplaceAll: boolean;
}

/**
 * The whole file after `edit` is applied to `current`, or `undefined` when
 * the result cannot be known: an empty or absent `before`, or one found more
 * than once without `isReplaceAll`, is an edit the host refuses or applies in
 * a way this cannot predict.
 *
 * Built with `split`/`slice`, not `String.replace`: a replacement STRING reads
 * `$&` and its kin as patterns, so the text written would not be the text
 * checked.
 */
export function textAfterEdit(
  current: string,
  edit: TextEdit,
): string | undefined {
  const { before, after } = edit;
  if (before === undefined) {
    return after;
  }
  const parts = current.split(before);
  if (before === '' || parts.length < 2) {
    return undefined;
  }
  if (parts.length > 2 && !edit.isReplaceAll) {
    return undefined;
  }
  return parts.join(after);
}
