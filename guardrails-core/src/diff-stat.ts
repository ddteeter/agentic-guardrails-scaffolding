/**
 * How big a rung's own change set is, and the commit it sits on (#284), for
 * the gate's row in the machine-wide run log.
 *
 * The scopes are the ones `verify`'s `changedFiles` hands its analyzers: the
 * staged files at the commit rung; the working tree against the branch's
 * merge base, untracked files included, at every other rung.
 *
 * Nothing here can fail a gate: a git call that does not answer leaves the
 * row without the field, so each reader answers `undefined` rather than a
 * guess.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { Exec, ExecResult } from './exec.js';
import { isTypeScriptFile } from './packs/typescript-files.js';
import type { DiffPart } from './run-log.js';
import {
  isDependencyPath,
  parseFileList,
  resolveDiffBase,
} from './verify/git.js';

export interface DiffStatInput {
  exec: Exec;
  repoRoot: string;
  baseBranch: string;
  scope: 'branch' | 'staged';
  /**
   * The branch scope's untracked files, when the caller has already listed
   * them; `git ls-files` is asked when it has not.
   */
  untracked?: readonly string[] | undefined;
  /**
  An untracked file's text, or `undefined` when it cannot be read. Defaults
  to reading it from disk.
  */
  readFile?: (file: string) => string | undefined;
}

/**
A git call that did not answer: it failed, or it was killed.
*/
function isUnanswered(result: ExecResult): boolean {
  return result.code !== 0 || result.signal !== undefined;
}

/**
One file of `git diff --numstat`: its lines, `-` for a binary file.
*/
interface NumstatEntry {
  file: string;
  added: number;
  removed: number;
}

/**
`-` (a binary file) and anything else that is not a count, as no lines.
*/
function countOf(text: string): number {
  const count = Number(text);
  return Number.isNaN(count) ? 0 : count;
}

/**
 * The entries of `git diff --numstat -z`. A record is `added\tremoved\tpath`;
 * a rename's path is empty and its old and new names follow as two more
 * fields, so it is one file, under its new name.
 */
function parseNumstat(stdout: string): NumstatEntry[] {
  const fields = stdout.split('\0');
  const entries: NumstatEntry[] = [];
  while (fields.length > 0) {
    const [added = '', removed = '', named = ''] = (fields.shift() ?? '').split(
      '\t',
      3,
    );
    if (added === '') {
      continue;
    }
    // A rename's record names no path: its old and new names follow it.
    const file = named === '' ? (fields.splice(0, 2)[1] ?? '') : named;
    entries.push({ file, added: countOf(added), removed: countOf(removed) });
  }
  return entries;
}

/**
 * The lines of a file's text, as numstat counts them for a new file: a last
 * line without a newline still counts. A binary file -- a NUL in it, as git
 * decides -- or one that cannot be read has none.
 */
function linesOf(text: string | undefined): number {
  if (text === undefined || text.includes('\0')) {
    return 0;
  }
  const newlines = text.split('\n').length - 1;
  return text === '' || text.endsWith('\n') ? newlines : newlines + 1;
}

/**
An untracked file's lines, read from disk; none when it cannot be read.
*/
function linesOnDisk(file: string): number {
  try {
    return linesOf(readFileSync(file, 'utf8'));
  } catch {
    return 0;
  }
}

/**
The tracked side of the change set, or `undefined` when git did not answer.
*/
async function trackedStat(
  input: DiffStatInput,
): Promise<NumstatEntry[] | undefined> {
  const { exec, repoRoot } = input;
  let args = ['diff', '--cached', '--numstat', '-z'];
  if (input.scope === 'branch') {
    const base = await resolveDiffBase(exec, repoRoot, input.baseBranch);
    if (base.ref === undefined) {
      return undefined;
    }
    args = ['diff', '--numstat', '-z', base.ref];
  }
  const result = await exec('git', args, { cwd: repoRoot });
  return isUnanswered(result) ? undefined : parseNumstat(result.stdout);
}

/**
The untracked side of the branch scope, counted as all added.
*/
async function untrackedStat(
  input: DiffStatInput,
): Promise<NumstatEntry[] | undefined> {
  if (input.scope === 'staged') {
    return [];
  }
  let names = input.untracked;
  if (names === undefined) {
    const listed = await input.exec(
      'git',
      ['ls-files', '--others', '--exclude-standard'],
      { cwd: input.repoRoot },
    );
    if (isUnanswered(listed)) {
      return undefined;
    }
    names = parseFileList(listed.stdout);
  }
  const { readFile } = input;
  const linesIn =
    readFile === undefined
      ? linesOnDisk
      : (file: string): number => linesOf(readFile(file));
  return names
    .filter((file) => !isDependencyPath(file))
    .map((file) => ({
      file,
      added: linesIn(path.join(input.repoRoot, file)),
      removed: 0,
    }));
}

/**
 * The rung's change set, in files and lines; `undefined` when git could not
 * say what it is.
 */
export async function diffStat(
  input: DiffStatInput,
): Promise<DiffPart | undefined> {
  const tracked = await trackedStat(input);
  if (tracked === undefined) {
    return undefined;
  }
  const untracked = await untrackedStat(input);
  if (untracked === undefined) {
    return undefined;
  }
  const entries = [...tracked, ...untracked];
  return {
    files: entries.length,
    tsFiles: entries.filter((entry) => isTypeScriptFile(entry.file)).length,
    added: entries.reduce((total, entry) => total + entry.added, 0),
    removed: entries.reduce((total, entry) => total + entry.removed, 0),
  };
}

/**
 * The commit HEAD names; `null` on an unborn branch, which has none; and
 * `undefined` when git could not say.
 */
export async function headOf(
  exec: Exec,
  repoRoot: string,
): Promise<string | null | undefined> {
  const result = await exec(
    'git',
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    {
      cwd: repoRoot,
    },
  );
  if (result.signal !== undefined || result.spawnFailed === true) {
    return undefined;
  }
  // `--verify --quiet` exits 1, silently, when HEAD names no commit.
  if (result.code !== 0) {
    return result.code === 1 ? null : undefined;
  }
  const sha = result.stdout.trim();
  return sha === '' ? undefined : sha;
}
