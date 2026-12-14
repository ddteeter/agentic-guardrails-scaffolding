import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CloneGroup } from '../src/clone-evidence.js';
import {
  type RecordedGroup,
  checkCloneRecord,
  loadCloneRecord,
  recordCloneGroups,
  saveCloneRecord,
} from '../src/clone-check.js';
import type { Exec, ExecResult } from '../src/exec.js';
import { CLONE_RECORD_SUFFIX } from '../src/state-store.js';
import type { Violation } from '../src/violation.js';

let repoRoot: string;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), 'clone-check-'));
});

afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

// Ten lines; the copy is lines 3-8.
const SOURCE = [
  "import { log } from './log.js';",
  '',
  'export function total(items) {',
  '  let sum = 0;',
  '  for (const item of items) {',
  '    sum += item.price;',
  '  }',
  '  return sum;',
  '}',
  '',
].join('\n');

function write(file: string, text: string): void {
  writeFileSync(path.join(repoRoot, file), text);
}

interface FakeGit {
  exec: Exec;
  calls: string[];
}

/**
 * A git that answers only the argument lists it was given, from `repoRoot`.
 * Anything else exits 1, so a call the test did not expect reads as a pruned
 * blob rather than passing silently.
 */
function fakeGit(responses: Record<string, string | ExecResult>): FakeGit {
  const calls: string[] = [];
  const exec: Exec = (command, args, options) => {
    const key = args.join(' ');
    calls.push(key);
    if (command !== 'git' || options?.cwd !== repoRoot) {
      return Promise.resolve({ stdout: '', stderr: 'wrong call', code: 1 });
    }
    const response = responses[key];
    if (response === undefined) {
      return Promise.resolve({ stdout: '', stderr: 'unknown', code: 1 });
    }
    return Promise.resolve(
      typeof response === 'string'
        ? { stdout: response, stderr: '', code: 0 }
        : response,
    );
  };
  return { exec, calls };
}

function hash(file: string): string {
  return `hash-object -w -- ${file}`;
}

function diff(from: string, to: string): string {
  return `diff --no-color --no-ext-diff -U0 ${from} ${to}`;
}

function catFile(blob: string): string {
  return `cat-file -p ${blob}`;
}

function recorded(isReported = false): RecordedGroup {
  return {
    lineCount: 6,
    isReported,
    instances: [
      { file: 'a.ts', start: 3, end: 8, blob: 'aaa' },
      { file: 'b.ts', start: 3, end: 8, blob: 'bbb' },
    ],
  };
}

// b.ts with lines 5 and 6 rewritten in place: a one-sided reshape.
const RESHAPED = SOURCE.replace(
  '  for (const item of items) {\n    sum += item.price;\n  }',
  '  for (const entry of items) {\n    sum = sum + entry.price;\n  }',
);

/**
Both files on disk; a.ts as recorded, b.ts reshaped in its copy.
*/
function oneSidedReshape(): Record<string, string | ExecResult> {
  write('a.ts', SOURCE);
  write('b.ts', RESHAPED);
  return {
    [hash('a.ts')]: 'aaa\n',
    [hash('b.ts')]: 'bbb2\n',
    [diff('bbb', 'bbb2')]: '@@ -5,2 +5,2 @@\n-x\n-y\n+x\n+y\n',
    [catFile('bbb')]: SOURCE,
  };
}

describe('checkCloneRecord', () => {
  it('drops a group whose files did not change, and diffs nothing', async () => {
    write('a.ts', SOURCE);
    write('b.ts', SOURCE);
    const git = fakeGit({ [hash('a.ts')]: 'aaa\n', [hash('b.ts')]: 'bbb\n' });
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check).toEqual({
      violations: [],
      remaining: [],
      matched: [],
      released: [],
      judged: 1,
    });
    expect(git.calls).toEqual([hash('a.ts'), hash('b.ts')]);
  });

  it('reads a file that is gone as a deleted copy, without asking git', async () => {
    write('a.ts', SOURCE);
    const git = fakeGit({ [hash('a.ts')]: 'aaa\n' });
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toEqual([]);
    expect(check.remaining).toEqual([]);
    expect(git.calls).toEqual([hash('a.ts')]);
  });

  it('reads a copy whose path is now a directory as deleted', async () => {
    write('a.ts', SOURCE);
    mkdirSync(path.join(repoRoot, 'b.ts'));
    const git = fakeGit({ [hash('a.ts')]: 'aaa\n' });
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toEqual([]);
    expect(check.remaining).toEqual([]);
    expect(git.calls).toEqual([hash('a.ts')]);
  });

  it('reads a deleted copy as deleted, so an edit beside it is resolved', async () => {
    write('a.ts', RESHAPED);
    const git = fakeGit({
      [hash('a.ts')]: 'aaa2\n',
      [diff('aaa', 'aaa2')]: '@@ -5,2 +5,2 @@\n-x\n-y\n+x\n+y\n',
      [catFile('aaa')]: SOURCE,
    });
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toEqual([]);
    expect(check.remaining).toEqual([]);
    expect(check.judged).toBe(1);
  });

  it('asks git nothing more about a file it cannot hash', async () => {
    const responses = oneSidedReshape();
    responses[hash('b.ts')] = { stdout: '', stderr: 'fatal', code: 128 };
    const git = fakeGit(responses);
    await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(git.calls).toEqual([hash('a.ts'), hash('b.ts')]);
  });

  it('drops the whole group when only one copy could be read', async () => {
    write('a.ts', RESHAPED);
    write('b.ts', SOURCE);
    const git = fakeGit({
      [hash('a.ts')]: 'aaa2\n',
      [diff('aaa', 'aaa2')]: '@@ -5,2 +5,2 @@\n-x\n-y\n+x\n+y\n',
      [catFile('aaa')]: SOURCE,
    });
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check).toEqual({
      violations: [],
      remaining: [],
      matched: [],
      released: [],
      judged: 0,
    });
  });

  it('raises clone-reshaped for a one-sided edit and keeps the original blobs', async () => {
    const git = fakeGit(oneSidedReshape());
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toEqual([
      expect.objectContaining({
        ruleId: 'guardrails/clone-reshaped',
        file: 'a.ts',
        line: 3,
        severity: 'error',
        fixable: false,
        tool: 'dupes',
      }),
      expect.objectContaining({
        ruleId: 'guardrails/clone-reshaped',
        file: 'b.ts',
        line: 3,
      }),
    ]);
    expect(check.remaining).toEqual([{ ...recorded(), isReported: true }]);
    expect(check.released).toEqual([]);
    expect(check.judged).toBe(1);
    expect(git.calls).toContain(diff('bbb', 'bbb2'));
    expect(git.calls).toContain(catFile('bbb'));
  });

  it('names the sibling spans and the honest exits in the message', async () => {
    const git = fakeGit(oneSidedReshape());
    const { violations } = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    const message = violations[0]?.message ?? '';
    expect(message).toContain('reported as duplicated with b.ts:3-8');
    expect(message).not.toContain('a.ts:3-8');
    expect(message).toContain('the copy is still here');
    expect(message).toContain('extract the shared code');
    expect(message).toContain('delete a copy');
    expect(message).toContain(
      'restore the original and ask the developer for a sanction',
    );
    expect(message).toContain(
      'Editing a copy until the match breaks is not a fix',
    );
    expect(violations[1]?.message).toContain('with a.ts:3-8');
  });

  it('resolves a copy reduced to a re-export of the other copy (live step 11a, #321)', async () => {
    write('a.ts', SOURCE);
    write('b.ts', "export { total } from './a.js';\n");
    const git = fakeGit({
      [hash('a.ts')]: 'aaa\n',
      [hash('b.ts')]: 'bbb2\n',
      [diff('bbb', 'bbb2')]: '@@ -1,9 +1 @@\n',
      [catFile('bbb')]: SOURCE,
    });
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toEqual([]);
    expect(check.remaining).toEqual([]);
    expect(check.judged).toBe(1);
  });

  it('releases a group already reported once: no violation, not kept', async () => {
    const git = fakeGit(oneSidedReshape());
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded(true)],
      current: [],
    });
    expect(check).toEqual({
      violations: [],
      remaining: [],
      matched: [],
      released: [
        { file: 'a.ts', start: 3, end: 8 },
        { file: 'b.ts', start: 3, end: 8 },
      ],
      judged: 1,
    });
  });

  it('keeps a group still reported, and names the current group it matched', async () => {
    const git = fakeGit(oneSidedReshape());
    const current: CloneGroup = {
      lineCount: 6,
      instances: [
        { file: 'a.ts', start: 3, end: 8 },
        { file: 'b.ts', start: 4, end: 8 },
      ],
    };
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded(true)],
      current: [current],
    });
    expect(check).toEqual({
      violations: [],
      remaining: [recorded(true)],
      matched: [current],
      released: [],
      judged: 0,
    });
  });

  it('drops a group whose copies were both edited', async () => {
    write('a.ts', RESHAPED);
    write('b.ts', RESHAPED);
    const git = fakeGit({
      [hash('a.ts')]: 'aaa2\n',
      [hash('b.ts')]: 'bbb2\n',
      [diff('aaa', 'aaa2')]: '@@ -5,2 +5,2 @@\n',
      [diff('bbb', 'bbb2')]: '@@ -5,2 +5,2 @@\n',
      [catFile('aaa')]: SOURCE,
      [catFile('bbb')]: SOURCE,
    });
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toEqual([]);
    expect(check.remaining).toEqual([]);
    expect(check.judged).toBe(1);
  });

  it.each([
    ['hash-object', hash('b.ts')],
    ['diff', diff('bbb', 'bbb2')],
    ['cat-file (a pruned blob)', catFile('bbb')],
  ])('drops the group when git %s fails', async (_, failing) => {
    const responses = oneSidedReshape();
    responses[failing] = { stdout: 'partial', stderr: 'fatal', code: 128 };
    const git = fakeGit(responses);
    const check = await checkCloneRecord({
      exec: git.exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check).toEqual({
      violations: [],
      remaining: [],
      matched: [],
      released: [],
      judged: 0,
    });
  });

  it('drops the group when the edit added an analyzer-ignore directive', async () => {
    const responses = oneSidedReshape();
    write(
      'b.ts',
      RESHAPED.replace(
        '  let sum',
        '  // fallow-ignore-next-line code-duplication\n  let sum',
      ),
    );
    const check = await checkCloneRecord({
      exec: fakeGit(responses).exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toEqual([]);
    expect(check.remaining).toEqual([]);
    expect(check.judged).toBe(0);
  });

  it('still judges an edit that added a different kind of suppression', async () => {
    const responses = oneSidedReshape();
    write(
      'b.ts',
      RESHAPED.replace(
        '  let sum',
        '  // eslint-disable-next-line no-console\n  let sum',
      ),
    );
    const check = await checkCloneRecord({
      exec: fakeGit(responses).exec,
      repoRoot,
      record: [recorded()],
      current: [],
    });
    expect(check.violations).toHaveLength(2);
  });

  it('judges each recorded group on its own', async () => {
    const responses = oneSidedReshape();
    write('c.ts', SOURCE);
    write('d.ts', SOURCE);
    responses[hash('c.ts')] = 'ccc\n';
    responses[hash('d.ts')] = 'ddd\n';
    const untouched: RecordedGroup = {
      lineCount: 6,
      isReported: false,
      instances: [
        { file: 'c.ts', start: 3, end: 8, blob: 'ccc' },
        { file: 'd.ts', start: 3, end: 8, blob: 'ddd' },
      ],
    };
    const check = await checkCloneRecord({
      exec: fakeGit(responses).exec,
      repoRoot,
      record: [untouched, recorded()],
      current: [],
    });
    expect(check.violations.map((violation) => violation.file)).toEqual([
      'a.ts',
      'b.ts',
    ]);
    expect(check.remaining).toEqual([{ ...recorded(), isReported: true }]);
    // Both no longer reported: one untouched, one reshaped.
    expect(check.judged).toBe(2);
  });
});

function duplication(file: string, line: number): Violation {
  return {
    ruleId: 'fallow/code-duplication',
    file,
    line,
    message: 'Duplicated code',
    severity: 'error',
    fixable: false,
    tool: 'dupes',
  };
}

const CURRENT: CloneGroup = {
  lineCount: 6,
  instances: [
    { file: 'a.ts', start: 3, end: 8 },
    { file: 'b.ts', start: 10, end: 15 },
  ],
};

describe('recordCloneGroups', () => {
  const hashes = { [hash('a.ts')]: 'aaa\n', [hash('b.ts')]: 'bbb\n' };

  it('records a reported group with each file’s pre-image blob', async () => {
    const record = await recordCloneGroups({
      exec: fakeGit(hashes).exec,
      repoRoot,
      record: [],
      current: [CURRENT],
      violations: [duplication('b.ts', 10)],
      matched: [],
    });
    expect(record).toEqual([
      {
        lineCount: 6,
        isReported: false,
        instances: [
          { file: 'a.ts', start: 3, end: 8, blob: 'aaa' },
          { file: 'b.ts', start: 10, end: 15, blob: 'bbb' },
        ],
      },
    ]);
  });

  it('keeps the existing record ahead of the new groups', async () => {
    const record = await recordCloneGroups({
      exec: fakeGit(hashes).exec,
      repoRoot,
      record: [recorded(true)],
      current: [CURRENT],
      violations: [duplication('a.ts', 3)],
      matched: [],
    });
    expect(record.map((group) => group.isReported)).toEqual([true, false]);
    expect(record[0]).toEqual(recorded(true));
  });

  it.each([
    ['no violation names it', []],
    ['the violation is on another line', [duplication('a.ts', 4)]],
    ['the violation is in another file', [duplication('c.ts', 3)]],
    [
      'the violation is another rule',
      [{ ...duplication('a.ts', 3), ruleId: 'guardrails/clone-reshaped' }],
    ],
  ])('does not record a group when %s', async (_, violations) => {
    const record = await recordCloneGroups({
      exec: fakeGit(hashes).exec,
      repoRoot,
      record: [],
      current: [CURRENT],
      violations,
      matched: [],
    });
    expect(record).toEqual([]);
  });

  it('does not record a group already matched to the record', async () => {
    const record = await recordCloneGroups({
      exec: fakeGit(hashes).exec,
      repoRoot,
      record: [recorded()],
      current: [CURRENT],
      violations: [duplication('a.ts', 3)],
      matched: [CURRENT],
    });
    expect(record).toEqual([recorded()]);
  });

  it('does not record a group with a one-line instance', async () => {
    const short: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'a.ts', start: 3, end: 8 },
        { file: 'b.ts', start: 10, end: 10 },
      ],
    };
    const record = await recordCloneGroups({
      exec: fakeGit(hashes).exec,
      repoRoot,
      record: [],
      current: [short],
      violations: [duplication('a.ts', 3)],
      matched: [],
    });
    expect(record).toEqual([]);
  });

  it('does not record a group whose file git cannot hash', async () => {
    const record = await recordCloneGroups({
      exec: fakeGit({ [hash('a.ts')]: 'aaa\n' }).exec,
      repoRoot,
      record: [],
      current: [CURRENT],
      violations: [duplication('a.ts', 3)],
      matched: [],
    });
    expect(record).toEqual([]);
  });
});

function recordFile(): string {
  return path.join(repoRoot, `manifest-1${CLONE_RECORD_SUFFIX}`);
}

const INSTANCE_FIELDS = ['file', 'start', 'end', 'blob'] as const;

/**
A record entry with one instance field replaced; `undefined` drops it.
*/
function withInstanceField(
  field: (typeof INSTANCE_FIELDS)[number],
  value: unknown,
): unknown {
  const [first] = recorded().instances;
  return { ...recorded(), instances: [{ ...first, [field]: value }] };
}

const MALFORMED: [string, unknown][] = [
  ['a group that is not an object', null],
  ['a lineCount that is not a number', { ...recorded(), lineCount: '6' }],
  ['an isReported that is not a boolean', { ...recorded(), isReported: 0 }],
  ['instances that are not a list', { ...recorded(), instances: {} }],
  ['an instance that is not an object', { ...recorded(), instances: ['a.ts'] }],
  ...INSTANCE_FIELDS.map((field): [string, unknown] => [
    `an instance whose ${field} has the wrong type`,
    withInstanceField(field, field === 'start' || field === 'end' ? 'x' : 1),
  ]),
  ...INSTANCE_FIELDS.map((field): [string, unknown] => [
    `an instance whose ${field} is missing`,
    withInstanceField(field, undefined),
  ]),
];

describe('the clone record on disk', () => {
  it('round-trips', () => {
    saveCloneRecord(repoRoot, 'manifest-1', [recorded(), recorded(true)]);
    expect(loadCloneRecord(repoRoot, 'manifest-1')).toEqual([
      recorded(),
      recorded(true),
    ]);
  });

  it('creates the state directory when it is missing', () => {
    const directory = path.join(repoRoot, 'state', 'nested');
    saveCloneRecord(directory, 'manifest-1', [recorded()]);
    expect(loadCloneRecord(directory, 'manifest-1')).toEqual([recorded()]);
  });

  it('deletes the file when the record is empty', () => {
    saveCloneRecord(repoRoot, 'manifest-1', [recorded()]);
    saveCloneRecord(repoRoot, 'manifest-1', []);
    expect(existsSync(recordFile())).toBe(false);
  });

  it('reads a missing file as an empty record', () => {
    expect(loadCloneRecord(repoRoot, 'manifest-1')).toEqual([]);
  });

  it.each([
    ['not JSON', '{'],
    ['not a list', '{"groups":[]}'],
  ])('reads a file that is %s as an empty record', (_, text) => {
    writeFileSync(recordFile(), text);
    expect(loadCloneRecord(repoRoot, 'manifest-1')).toEqual([]);
  });

  it('drops a group with one malformed instance beside a good one', () => {
    const [good] = recorded().instances;
    const mixed = { ...recorded(), instances: [good, { file: 'b.ts' }] };
    writeFileSync(recordFile(), JSON.stringify([mixed, recorded()]));
    expect(loadCloneRecord(repoRoot, 'manifest-1')).toEqual([recorded()]);
  });

  it.each(MALFORMED)('drops %s and keeps the rest', (_, malformed) => {
    writeFileSync(recordFile(), JSON.stringify([malformed, recorded()]));
    expect(loadCloneRecord(repoRoot, 'manifest-1')).toEqual([recorded()]);
  });
});
