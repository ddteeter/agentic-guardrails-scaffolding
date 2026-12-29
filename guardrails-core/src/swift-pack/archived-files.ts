/**
The files of an archive on disk, with what `swift-bundle` asks of each: how
big it is, and whether it is a binary the Mach-O tools can read.
*/

import { readSync } from 'node:fs';
import path from 'node:path';

import { entriesUnder, withRegularFile } from '../open-once.js';
import type { ArchivedFile } from './swift-bundle-analyzer.js';

/**
The first four bytes of a Mach-O file: 64-bit, 32-bit, and one of several
architectures.
*/
const MACH_O: ReadonlySet<string> = new Set([
  'cffaedfe',
  'cefaedfe',
  'cafebabe',
  'cafebabf',
]);

function startOf(descriptor: number): string {
  const start = Buffer.alloc(4);
  readSync(descriptor, start);
  return start.toString('hex');
}

/**
What is asked of the file at `file`: none when it is gone since it was listed.
*/
function archived(directory: string, file: string): ArchivedFile[] {
  const found = withRegularFile(file, (descriptor, { size }) => ({
    file: path.relative(directory, file).split(path.sep).join('/'),
    bytes: size,
    isBinary: MACH_O.has(startOf(descriptor)),
  }));
  return found === undefined ? [] : [found];
}

/**
Every file under `directory`, in order; none when it is not there. A link
is not followed: what it points at is counted where it is.
*/
export function filesUnder(directory: string): ArchivedFile[] {
  return entriesUnder(directory)
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .toSorted((left, right) => left.localeCompare(right))
    .flatMap((file) => archived(directory, file));
}
