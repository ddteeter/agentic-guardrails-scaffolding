/**
 * The life of a fix loop's record of what it added (#287): when a gate
 * starts one, closes one, and what a blocking pointer says about it.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  formatLoopAdditionsReport,
  type LoopEvent,
  openLoopAdditions,
  settleLoopAdditions,
} from '../src/loop-additions.js';
import {
  type LoopAdditions,
  loadLoopAdditions,
  saveLoopAdditions,
  stateDirectory,
} from '../src/state-store.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'loop-additions-'));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'shared.ts'), 'export {};\n');
  writeFileSync(path.join(root, 'src', 'util.ts'), 'export {};\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ID = 'sid-commit';

const ADDED: LoopAdditions = {
  created: ['src/shared.ts', 'src/gone.ts'],
  addedTo: ['src/util.ts'],
  isClosed: false,
};

const FRESH: LoopAdditions = { created: [], addedTo: [], isClosed: false };

const NOTE =
  ' This fix loop created: src/shared.ts; added lines to: src/util.ts.';

function directory(): string {
  return stateDirectory(root);
}

function saved(record: LoopAdditions): void {
  saveLoopAdditions(directory(), ID, record);
}

function current(): ReturnType<typeof loadLoopAdditions> {
  return loadLoopAdditions(directory(), ID);
}

function writeUnreadable(): string {
  mkdirSync(directory(), { recursive: true });
  const file = path.join(directory(), `${ID}.added.json`);
  writeFileSync(file, '{');
  return file;
}

describe('settleLoopAdditions on an open record', () => {
  it.each([
    ['open', NOTE, false],
    ['keep', NOTE, false],
    ['hand-back', NOTE, true],
    ['close', '', true],
  ] as const)(
    '%s says %j and leaves it closed: %s',
    (event, note, isClosed) => {
      saved(ADDED);

      expect(settleLoopAdditions(root, ID, event)).toBe(note);
      expect(current()).toEqual({
        kind: 'record',
        record: { ...ADDED, isClosed },
      });
    },
  );

  it('says nothing when none of its files is still there', () => {
    saved({
      created: ['src/gone.ts'],
      addedTo: ['src/removed.ts'],
      isClosed: false,
    });

    expect(settleLoopAdditions(root, ID, 'keep')).toBe('');
  });
});

describe('settleLoopAdditions with no open record', () => {
  const closed = { ...ADDED, isClosed: true };

  it('starts a fresh record on open, over a closed one or none', () => {
    expect(settleLoopAdditions(root, ID, 'open')).toBe('');
    expect(current()).toEqual({ kind: 'record', record: FRESH });
    saved(closed);

    expect(settleLoopAdditions(root, ID, 'open')).toBe('');
    expect(current()).toEqual({ kind: 'record', record: FRESH });
  });

  it.each(['keep', 'hand-back', 'close'] satisfies LoopEvent[])(
    'leaves a closed record as it is, and says nothing, on %s',
    (event) => {
      saved(closed);

      expect(settleLoopAdditions(root, ID, event)).toBe('');
      expect(current()).toEqual({ kind: 'record', record: closed });
    },
  );

  it.each(['keep', 'hand-back', 'close'] satisfies LoopEvent[])(
    'writes nothing where there is no record, on %s',
    (event) => {
      expect(settleLoopAdditions(root, ID, event)).toBe('');
      expect(current()).toEqual({ kind: 'absent' });
    },
  );

  it.each(['open', 'keep', 'hand-back', 'close'] satisfies LoopEvent[])(
    'never replaces an unreadable record, on %s',
    (event) => {
      writeUnreadable();

      expect(settleLoopAdditions(root, ID, event)).toBe('');
      expect(current()).toEqual({ kind: 'unreadable' });
    },
  );
});

describe('openLoopAdditions', () => {
  it('is the open record', () => {
    saved(ADDED);

    expect(openLoopAdditions(directory(), ID)).toEqual(ADDED);
  });

  it('is empty for a closed record, an unreadable one, and none', () => {
    expect(openLoopAdditions(directory(), ID)).toEqual(FRESH);
    saved({ ...ADDED, isClosed: true });
    expect(openLoopAdditions(directory(), ID)).toEqual(FRESH);
    writeUnreadable();
    expect(openLoopAdditions(directory(), ID)).toEqual(FRESH);
  });
});

describe('formatLoopAdditionsReport', () => {
  it('is empty with no state directory, and with no record in it', () => {
    expect(formatLoopAdditionsReport(directory())).toBe('');
    mkdirSync(directory(), { recursive: true });
    writeFileSync(path.join(directory(), 'sid.last.json'), '[]');

    expect(formatLoopAdditionsReport(directory())).toBe('');
  });

  it('lists each record by manifest id, and nothing else in the directory', () => {
    saved({ ...ADDED, isClosed: true });
    saveLoopAdditions(directory(), 'sid', FRESH);
    saveLoopAdditions(directory(), 'other', {
      created: [],
      addedTo: ['src/util.ts'],
      isClosed: false,
    });
    writeFileSync(path.join(directory(), 'sid.last.json'), '[]');
    writeFileSync(path.join(directory(), 'added.json'), '{}');

    expect(formatLoopAdditionsReport(directory())).toBe(
      '\nguardrails fix loops — what each added outside its manifest\n' +
        '  other  (open)  added lines to: src/util.ts\n' +
        '  sid  (open)  nothing\n' +
        '  sid-commit  (closed)  created: src/shared.ts, src/gone.ts; added ' +
        'lines to: src/util.ts\n',
    );
  });
});
