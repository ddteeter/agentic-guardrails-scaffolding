/**
The files of an archive, read from a real directory.
*/

import { closeSync, mkdirSync, openSync, symlinkSync } from 'node:fs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { filesUnder } from '../../src/swift-pack/archived-files.js';
import { onDisk } from '../swift-tools/live-fixture.js';

describe('filesUnder', () => {
  const root = onDisk(() => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-archive-'));
    const write = (file: string, content: Buffer): void => {
      mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
      writeFileSync(path.join(directory, file), content);
    };
    write('b/App', Buffer.from('cffaedfe0c000001', 'hex'));
    write('a/thin32', Buffer.from('cefaedfe', 'hex'));
    write('a/fat', Buffer.from('cafebabe00', 'hex'));
    write('a/fat64', Buffer.from('cafebabf00', 'hex'));
    write('Info.plist', Buffer.from('bplist00'));
    write('empty', Buffer.alloc(0));
    symlinkSync('App', path.join(directory, 'b/link'));
    return directory;
  });

  it('lists every file with its size, in order, and says which are Mach-O', () => {
    expect(filesUnder(root())).toStrictEqual([
      { file: 'a/fat', bytes: 5, isBinary: true },
      { file: 'a/fat64', bytes: 5, isBinary: true },
      { file: 'a/thin32', bytes: 4, isBinary: true },
      { file: 'b/App', bytes: 8, isBinary: true },
      { file: 'empty', bytes: 0, isBinary: false },
      { file: 'Info.plist', bytes: 8, isBinary: false },
    ]);
  });

  it('closes every file it reads', () => {
    // An open takes the lowest free descriptor, so one left open moves it.
    const nextDescriptor = (): number => {
      const descriptor = openSync(path.join(root(), 'empty'), 'r');
      closeSync(descriptor);
      return descriptor;
    };
    const before = nextDescriptor();
    filesUnder(root());
    expect(nextDescriptor()).toBe(before);
  });

  it('lists nothing for a directory that is not there', () => {
    expect(filesUnder(path.join(root(), 'nowhere'))).toStrictEqual([]);
  });
});
