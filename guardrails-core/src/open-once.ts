/**
Looking at a file once.

A check by name followed by a use of the same name asks the file system
twice, and an agent may edit the checkout in between: a file deleted after
`existsSync` said it was there makes the read throw. Everything here asks
once, and reads what is not there off that one answer.

"Not there" is a missing path, one that goes through something that is not a
directory, and a link that leads round to itself. Any other error is thrown:
a file that may not be read is not a missing one.
*/

import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  writeFileSync,
} from 'node:fs';

import { isRecord } from './is-record.js';

const NOT_THERE: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/**
What opening a directory or a socket answers, on the systems that refuse to.
The last is macOS's answer for a socket (`EOPNOTSUPP`), which Node has no name
for.
*/
const NOT_A_FILE: ReadonlySet<unknown> = new Set([
  'EISDIR',
  'ENXIO',
  'Unknown system error -102',
]);

/**
What `ask` answers, or `undefined` when what it asks for is not there.
*/
function ifThere<Answer>(
  ask: () => Answer,
  isAbsent: (code: unknown) => boolean = (code) => NOT_THERE.has(code),
): Answer | undefined {
  try {
    return ask();
  } catch (error) {
    if (isRecord(error) && isAbsent(error.code)) {
      return undefined;
    }
    throw error;
  }
}

/**
What `use` makes of the regular file at `file`, given its open descriptor and
what it was when it was opened, or `undefined` when there is no regular file
there. The descriptor is closed when `use` returns or throws.

`O_NONBLOCK` because opening a named pipe would otherwise wait for a writer.
*/
export function withRegularFile<Result>(
  file: string,
  use: (descriptor: number, stats: Stats) => Result,
): Result | undefined {
  const descriptor = ifThere(
    () => openSync(file, constants.O_RDONLY | constants.O_NONBLOCK),
    (code) => NOT_THERE.has(code) || NOT_A_FILE.has(code),
  );
  if (descriptor === undefined) {
    return undefined;
  }
  try {
    const stats = fstatSync(descriptor);
    return stats.isFile() ? use(descriptor, stats) : undefined;
  } finally {
    closeSync(descriptor);
  }
}

/**
The text of the regular file at `file`, or `undefined` when there is none.
*/
export function textIfPresent(file: string): string | undefined {
  return withRegularFile(file, (descriptor) =>
    readFileSync(descriptor, 'utf8'),
  );
}

/**
What `file` holds, or `undefined` when nothing is there. A directory in its
place is an error here, not an absent file: for a caller that must not take
one for the other.
*/
export function contentsIfPresent(file: string): Buffer | undefined {
  return ifThere(() => readFileSync(file));
}

/**
The real path of `file`, or `undefined` when nothing is there.
*/
export function realPathIfPresent(file: string): string | undefined {
  return ifThere(() => realpathSync(file));
}

/**
The names in `directory`; none when it is not a directory, or not there.
*/
export function entryNames(directory: string): string[] {
  return ifThere(() => readdirSync(directory)) ?? [];
}

/**
Everything under `directory`, at any depth, not following a link; none when it
is not a directory, or not there.
*/
export function entriesUnder(directory: string): Dirent[] {
  return (
    ifThere(() =>
      readdirSync(directory, { recursive: true, withFileTypes: true }),
    ) ?? []
  );
}

/**
Write `file` unless something is there already, which is left as it is.
*/
export function writeIfAbsent(file: string, text: string): void {
  try {
    writeFileSync(file, text, { flag: 'wx' });
  } catch (error) {
    if (isRecord(error) && error.code === 'EEXIST') {
      return;
    }
    throw error;
  }
}
