/**
`search`, `list` and `read` (#319): the read-only commands a confined fixer
runs beside its `fixer-check` line, on hosts whose fixer has a shell but no
search or file tool of its own.

The capability lock lets the line through on its shape alone (see
`fixer-command.ts`); the paths are checked here. Every path argument is
resolved against the checkout, realpathed, and refused when it lands outside
the checkout or inside a `.git` directory, so a symlink cannot carry a read
out of the repository. `read` checks again once the file is open, so nor can
one put there in between. (git follows no symlink itself.)

Every git call runs without a shell, with `GIT_*` stripped from its
environment (a hook's `GIT_DIR` would point it at another repository), with
fsmonitor off (a configured fsmonitor is a program git would start), and
with its stdin closed. Output is capped, so one broad pattern cannot flood
the fixer's context.
*/

import { constants, existsSync, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import type { Exec, ExecResult } from './exec.js';
import { withoutGitVariables } from './tree-fingerprint.js';

/**
What a command is given: how to run git, the checkout, and its arguments.
*/
export interface FixerReadRequest {
  exec: Exec;
  root: string;
  arguments: readonly string[];
}

/**
What a command answers: its exit code and what it prints.
*/
export interface FixerReadResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
The most lines `search` and `list` print.
*/
const MAX_RESULT_LINES = 200;

/**
The most lines one `read` prints; `from` and `to` page through the rest.
*/
const MAX_READ_LINES = 400;

/**
The most bytes any command prints, its own notes aside.
*/
const MAX_BYTES = 64 * 1024;

/**
How much of a file `read` looks at for a NUL before calling it binary.
*/
const BINARY_PROBE_BYTES = 8 * 1024;

/**
The width `cat -n` gives a line number.
*/
const NUMBER_WIDTH = 6;

const TRUNCATED = '… truncated: narrow the path or pattern';

const READ_USAGE =
  'read takes a file, then optionally a first and a last line number (from 1).';

/**
A line number as `read` takes one: a whole number from 1, digits only.
*/
const LINE_NUMBER = /^[1-9]\d*$/;

function refusal(message: string): FixerReadResult {
  return { code: 2, stdout: '', stderr: `guardrails: ${message}\n` };
}

function notInCheckout(argument: string): FixerReadResult {
  return refusal(
    `${argument} is not a path in this checkout ` +
      '(outside it, inside .git, or missing).',
  );
}

/**
`argument`, resolved against the checkout, as a path relative to the
checkout's real path (`.` for the checkout itself) -- or `undefined` when it
does not exist, or its real path is outside the checkout or inside a `.git`
directory. Comparing real paths on both sides also settles macOS's
`/private` prefix, whichever side carries it.
*/
function confinePath(root: string, argument: string): string | undefined {
  const resolved = path.resolve(root, argument);
  if (!existsSync(resolved)) {
    return undefined;
  }
  const realRoot = realpathSync(root);
  const real = realpathSync(resolved);
  if (real === realRoot) {
    return '.';
  }
  const prefix = `${realRoot}${path.sep}`;
  const relative = real.startsWith(prefix)
    ? real.slice(prefix.length)
    : undefined;
  return relative?.split(path.sep).includes('.git') === false
    ? relative
    : undefined;
}

/**
`git` in the checkout, confined as the module docblock says.
*/
function git(
  exec: Exec,
  root: string,
  arguments_: readonly string[],
): Promise<ExecResult> {
  return exec('git', ['-c', 'core.fsmonitor=false', ...arguments_], {
    cwd: root,
    env: withoutGitVariables(process.env),
    input: '',
  });
}

/**
What to answer for a git run that failed -- one that could not start, or
exited above `lastSuccess` -- or `undefined` when it did not fail.
*/
function gitFailure(
  result: ExecResult,
  lastSuccess: number,
): FixerReadResult | undefined {
  if (result.spawnFailed === true) {
    return refusal('git could not be started.');
  }
  return result.code > lastSuccess
    ? { code: 2, stdout: '', stderr: result.stderr }
    : undefined;
}

/**
The first lines of `lines` that fit: at most `maxLines` of them, and at most
`MAX_BYTES` counting each one's newline.
*/
function fitting(lines: readonly string[], maxLines: number): string[] {
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines.slice(0, maxLines)) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > MAX_BYTES) {
      break;
    }
    kept.push(line);
  }
  return kept;
}

function printed(lines: readonly string[]): string {
  return lines.map((line) => `${line}\n`).join('');
}

/**
Result lines as `search` and `list` print them: exit 1 and nothing printed
when there are none, else as many as fit and a note when some did not.
*/
function resultLines(lines: readonly string[]): FixerReadResult {
  if (lines.length === 0) {
    return { code: 1, stdout: '', stderr: '' };
  }
  const kept = fitting(lines, MAX_RESULT_LINES);
  const note = kept.length < lines.length ? [TRUNCATED] : [];
  return { code: 0, stdout: printed([...kept, ...note]), stderr: '' };
}

/**
`search <regex> [path]`: `git grep` over tracked and untracked files (not
ignored ones), as `file:line:text`. Exit 0 with matches, 1 with none, 2 on
bad input.
*/
export async function runSearch(
  request: FixerReadRequest,
): Promise<FixerReadResult> {
  const [pattern, where = '.', ...extra] = request.arguments;
  if (pattern === undefined || extra.length > 0) {
    return refusal('search takes a pattern and at most one path.');
  }
  const relative = confinePath(request.root, where);
  if (relative === undefined) {
    return notInCheckout(where);
  }
  const result = await git(request.exec, request.root, [
    '--literal-pathspecs',
    'grep',
    '-n',
    '-I',
    '-E',
    '--untracked',
    '--no-textconv',
    '-e',
    pattern,
    '--',
    relative,
  ]);
  // git grep exits 1, printing nothing, when nothing matches.
  return (
    gitFailure(result, 1) ??
    resultLines(result.stdout.split('\n').filter((line) => line !== ''))
  );
}

/**
`list [glob]`: the checkout's tracked and untracked files (not ignored
ones), one per line, sorted, filtered by `glob` when one is given. Exit 0
with files, 1 with none, 2 on bad input.
*/
export async function runList(
  request: FixerReadRequest,
): Promise<FixerReadResult> {
  const [glob, ...extra] = request.arguments;
  if (extra.length > 0) {
    return refusal('list takes at most one glob.');
  }
  const result = await git(request.exec, request.root, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ]);
  const failure = gitFailure(result, 0);
  if (failure !== undefined) {
    return failure;
  }
  // A conflicted file is listed once per stage.
  const files = [
    ...new Set(result.stdout.split('\0').filter((file) => file !== '')),
  ].toSorted((left, right) => left.localeCompare(right));
  return resultLines(
    glob === undefined
      ? files
      : files.filter((file) => path.matchesGlob(file, glob)),
  );
}

/**
What `read` was asked for: a file, and the first and last line to print.
*/
interface ReadRange {
  file: string;
  from: number;
  to: number;
}

function readRange(given: readonly string[]): ReadRange | undefined {
  const [file, first = '1', last, ...extra] = given;
  if (
    file === undefined ||
    extra.length > 0 ||
    !LINE_NUMBER.test(first) ||
    (last !== undefined && !LINE_NUMBER.test(last))
  ) {
    return undefined;
  }
  const from = Number(first);
  const to = last === undefined ? Infinity : Number(last);
  return to < from ? undefined : { file, from, to };
}

/**
The text's lines, without the empty one after a final newline.
*/
function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  return lines;
}

/**
The lines of `range` that survive `fitting`, which holds them to
`MAX_READ_LINES`, numbered as `cat -n` numbers them, and a note
naming the next line when the file goes on past them.
*/
function printedRange(lines: readonly string[], range: ReadRange): string {
  const numbered = lines
    .slice(range.from - 1, range.to)
    .map(
      (line, index) =>
        `${String(range.from + index).padStart(NUMBER_WIDTH)}\t${line}`,
    );
  const kept = fitting(numbered, MAX_READ_LINES);
  const last = range.from + kept.length - 1;
  const note =
    last < lines.length
      ? [
          `… lines ${String(range.from)}-${String(last)} of ` +
            `${String(lines.length)}; next: read ${range.file} ` +
            String(last + 1),
        ]
      : [];
  return printed([...kept, ...note]);
}

/**
The bytes of `relative`, a path `confinePath` gave, or `undefined` when it is
not a file.

The path was checked by name and is opened by name, so something else may be
there by then: a symlink out of the checkout, put in the place of the file or
of a directory above it. So the file is opened first, and read only when the
path still leads to that same file with no symlink on the way.

`O_NONBLOCK` because opening a named pipe would otherwise wait for a writer.
*/
async function readConfined(
  root: string,
  relative: string,
): Promise<Buffer | undefined> {
  const absolute = path.join(root, relative);
  const handle = await open(
    absolute,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || confinePath(root, relative) !== relative) {
      return undefined;
    }
    const checked = statSync(absolute);
    return checked.dev === opened.dev && checked.ino === opened.ino
      ? await handle.readFile()
      : undefined;
  } finally {
    await handle.close();
  }
}

/**
`read <file> [from] [to]`: the file's lines, numbered, at most 400 of them a
call. Exit 0, or 2 on bad input, a path outside the checkout, a directory
or a binary file.
*/
export async function runRead(
  request: FixerReadRequest,
): Promise<FixerReadResult> {
  const range = readRange(request.arguments);
  if (range === undefined) {
    return refusal(READ_USAGE);
  }
  const relative = confinePath(request.root, range.file);
  if (relative === undefined) {
    return notInCheckout(range.file);
  }
  const bytes = await readConfined(request.root, relative);
  if (bytes === undefined) {
    return refusal(`${range.file} is not a file.`);
  }
  if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
    return refusal(`${range.file} is binary; refusing to print it.`);
  }
  const lines = linesOf(bytes.toString('utf8'));
  return lines.length > 0 && range.from > lines.length
    ? refusal(`${range.file} has ${String(lines.length)} line(s).`)
    : { code: 0, stdout: printedRange(lines, range), stderr: '' };
}
