/**
The files of an archive on disk, with what `swift-bundle` asks of each: how
big it is, and whether it is a binary the Mach-O tools can read.
*/

import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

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

function startOf(file: string): string {
  const start = Buffer.alloc(4);
  const descriptor = openSync(file, 'r');
  try {
    readSync(descriptor, start);
  } finally {
    closeSync(descriptor);
  }
  return start.toString('hex');
}

/**
Every file under `directory`, in order; none when it is not there. A link
is not followed: what it points at is counted where it is.
*/
export function filesUnder(directory: string): ArchivedFile[] {
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .toSorted((left, right) => left.localeCompare(right))
    .map((file) => ({
      file: path.relative(directory, file).split(path.sep).join('/'),
      bytes: statSync(file).size,
      isBinary: MACH_O.has(startOf(file)),
    }));
}
