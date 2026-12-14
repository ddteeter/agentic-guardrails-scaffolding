import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { judgeAddOnlyGrant, recordAdditions } from '../src/add-only-grant.js';
import type { Exec } from '../src/exec.js';
import type { HookInput } from '../src/hook-io.js';
import { stateDirectory } from '../src/state-store.js';

type Grants = Parameters<typeof judgeAddOnlyGrant>[2];
type Additions = Parameters<typeof recordAdditions>[1];

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'guardrails-grant-')));
  mkdirSync(path.join(root, '.git'));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src/existing.ts'), 'export const a = 1;\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const notIgnored: Exec = () =>
  Promise.resolve({ stdout: '', stderr: '', code: 1 });

function target(file: string) {
  return { file, absolute: path.join(root, file) };
}

function request(input: HookInput = {}) {
  return { input, repoRoot: root, exec: notIgnored, sessionId: 's1' };
}

function grant(overrides: Partial<Grants[number]> = {}): Grants[number] {
  return {
    root,
    isStructuralOnly: true,
    manifestIds: ['s1-commit'],
    extensions: new Set(['.ts']),
    record: { kind: 'absent' },
    ...overrides,
  };
}

describe('judgeAddOnlyGrant: which loops it serves', () => {
  it('serves a structural-only loop whose record was read', async () => {
    const verdict = await judgeAddOnlyGrant(
      request(),
      [target('src/new.ts')],
      [grant()],
    );
    expect(verdict.kind).toBe('allowed');
  });

  it('does not serve a loop that is not structural-only, whatever its record', async () => {
    const verdict = await judgeAddOnlyGrant(
      request(),
      [target('src/new.ts')],
      [grant({ isStructuralOnly: false })],
    );
    expect(verdict).toEqual({ kind: 'not-applicable', path: 'src/new.ts' });
  });

  it('does not serve a structural-only loop with no record read', async () => {
    const verdict = await judgeAddOnlyGrant(
      request(),
      [target('src/new.ts')],
      [grant({ record: undefined })],
    );
    expect(verdict).toEqual({ kind: 'not-applicable', path: 'src/new.ts' });
  });

  it('names the target no loop holds, even when an earlier one is covered', async () => {
    const outside = { file: 'elsewhere/x.ts', absolute: '/elsewhere/x.ts' };
    const verdict = await judgeAddOnlyGrant(
      request(),
      [target('src/new.ts'), outside],
      [grant()],
    );
    expect(verdict).toEqual({ kind: 'not-applicable', path: 'elsewhere/x.ts' });
  });

  it('starts a loop with no record from an open, empty one', async () => {
    const verdict = await judgeAddOnlyGrant(
      request(),
      [target('src/new.ts')],
      [grant()],
    );
    expect(verdict).toMatchObject({
      kind: 'allowed',
      additions: [
        {
          relative: 'src/new.ts',
          change: 'created',
          loop: { created: [], addedTo: [], isClosed: false },
        },
      ],
    });
  });
});

/**
A checkout with two open loops, so no record was read.
*/
function twoLoops(): Grants[number] {
  return grant({
    isStructuralOnly: false,
    manifestIds: ['s1', 's1-commit'],
    record: undefined,
  });
}

describe('judgeAddOnlyGrant: a grant a second loop withdrew (decision 34)', () => {
  const refactorer: HookInput = {
    agentId: 'r',
    agentType: 'guardrail-refactorer',
  };

  it('tells a named refactorer which loops are open', async () => {
    const verdict = await judgeAddOnlyGrant(
      request(refactorer),
      [target('src/new.ts')],
      [twoLoops()],
    );
    expect(verdict).toEqual({
      kind: 'denied',
      path: 'src/new.ts',
      reason: expect.stringContaining(
        'does not cover this change: another fix loop is open in this ' +
          'checkout, on manifests s1, s1-commit. Changing existing code',
      ),
    });
  });

  it('says nothing of it to a caller whose identity is not shown', async () => {
    const verdict = await judgeAddOnlyGrant(
      request(),
      [target('src/new.ts')],
      [twoLoops()],
    );
    expect(verdict).toEqual({ kind: 'not-applicable', path: 'src/new.ts' });
  });

  it.each([
    [
      'a refactorer type with no identity shown',
      { agentType: 'guardrail-refactorer' },
    ],
    ['an identity of another agent type', { agentId: 'r', agentType: 'other' }],
    ['an identity with no agent type', { agentId: 'r' }],
  ])('says nothing of it to %s', async (_name, input: HookInput) => {
    const verdict = await judgeAddOnlyGrant(
      request(input),
      [target('src/new.ts')],
      [twoLoops()],
    );
    expect(verdict).toEqual({ kind: 'not-applicable', path: 'src/new.ts' });
  });

  it('says nothing of it when the one loop open is not structural', async () => {
    const verdict = await judgeAddOnlyGrant(
      request(refactorer),
      [target('src/new.ts')],
      [grant({ isStructuralOnly: false })],
    );
    expect(verdict).toEqual({ kind: 'not-applicable', path: 'src/new.ts' });
  });

  it('says nothing of it for a path in no open checkout', async () => {
    const outside = { file: 'elsewhere/x.ts', absolute: '/elsewhere/x.ts' };
    const verdict = await judgeAddOnlyGrant(
      request(refactorer),
      [outside],
      [twoLoops()],
    );
    expect(verdict).toEqual({ kind: 'not-applicable', path: 'elsewhere/x.ts' });
  });
});

describe('judgeAddOnlyGrant: a patch that deletes a file', () => {
  const command = '*** Delete File: src/existing.ts';
  const edit = {
    file: 'src/existing.ts',
    after: 'export const a = 1;\nexport const b = 2;\n',
    isWholeFile: true,
    isReplaceAll: false,
  };

  it('is refused when it is a patch that deletes the target', async () => {
    const verdict = await judgeAddOnlyGrant(
      request({
        toolName: 'apply_patch',
        isPatch: true,
        command,
        edits: [edit],
      }),
      [target('src/existing.ts')],
      [grant()],
    );
    expect(verdict.kind).toBe('denied');
    expect(verdict).toHaveProperty(
      'reason',
      expect.stringContaining('deletes it'),
    );
  });

  // VS Code sends a patch under Claude's tool name `Edit` (#353).
  it('is refused when an Edit call carries the patch as its input', async () => {
    const verdict = await judgeAddOnlyGrant(
      request({ toolName: 'Edit', isPatch: true, command, edits: [edit] }),
      [target('src/existing.ts')],
      [grant()],
    );
    expect(verdict.kind).toBe('denied');
    expect(verdict).toHaveProperty(
      'reason',
      expect.stringContaining('deletes it'),
    );
  });

  it('does not read a Write call as a patch, whatever its command says', async () => {
    const verdict = await judgeAddOnlyGrant(
      request({ toolName: 'Write', command, edits: [edit] }),
      [target('src/existing.ts')],
      [grant()],
    );
    expect(verdict).toMatchObject({
      kind: 'allowed',
      additions: [{ change: 'added-to' }],
    });
  });
});

describe('judgeAddOnlyGrant: a patch that moves a file', () => {
  const command = [
    '*** Update File: src/existing.ts',
    '*** Move to: src/moved.ts',
    '+export const b = 2;',
  ].join('\n');
  const edit = {
    file: 'src/existing.ts',
    before: '',
    after: 'export const b = 2;',
    isWholeFile: false,
    isReplaceAll: false,
  };

  it('is refused when it moves the target away, though it removes no line', async () => {
    const verdict = await judgeAddOnlyGrant(
      request({
        toolName: 'apply_patch',
        isPatch: true,
        command,
        edits: [edit],
      }),
      [target('src/existing.ts')],
      [grant()],
    );
    expect(verdict.kind).toBe('denied');
  });

  it('does not read a Write call as a patch, whatever its command says', async () => {
    const verdict = await judgeAddOnlyGrant(
      request({
        toolName: 'Write',
        command,
        edits: [
          {
            ...edit,
            after: 'export const a = 1;\nexport const b = 2;\n',
            isWholeFile: true,
          },
        ],
      }),
      [target('src/existing.ts')],
      [grant()],
    );
    expect(verdict).toMatchObject({
      kind: 'allowed',
      additions: [{ change: 'added-to' }],
    });
  });
});

function recordFile(): string {
  return path.join(stateDirectory(root), 's1-commit.added.json');
}

function additions(): Additions {
  return [
    {
      root,
      manifestId: 's1-commit',
      loop: { created: [], addedTo: [], isClosed: false },
      relative: 'src/new.ts',
      file: 'as/named/new.ts',
      change: 'created',
    },
  ];
}

describe('recordAdditions: a record that cannot be read', () => {
  it('writes the record when there is none', () => {
    mkdirSync(stateDirectory(root), { recursive: true });
    expect(recordAdditions(request(), additions())).toBeUndefined();
    expect(JSON.parse(readFileSync(recordFile(), 'utf8'))).toEqual({
      created: ['src/new.ts'],
      addedTo: [],
      isClosed: false,
    });
  });

  it('refuses, and leaves the file as it was, rather than count from zero', () => {
    mkdirSync(stateDirectory(root), { recursive: true });
    writeFileSync(recordFile(), 'not json');
    expect(recordAdditions(request(), additions())).toEqual({
      path: 'as/named/new.ts',
      reason: expect.stringContaining('could not record this change'),
    });
    expect(readFileSync(recordFile(), 'utf8')).toBe('not json');
  });

  it('names the file, as the call named it, when the write throws', () => {
    mkdirSync(recordFile(), { recursive: true });
    expect(recordAdditions(request(), additions())).toEqual({
      path: 'as/named/new.ts',
      reason: expect.stringContaining('could not record this change'),
    });
  });
});

// VS Code sends a patch under Claude's tool name `Edit` (#353): its edits are
// patch fragments, so the call is judged as the patch it is.
describe('judgeAddOnlyGrant: an Edit call whose input is a patch', () => {
  it('allows a patch that only inserts lines', async () => {
    const verdict = await judgeAddOnlyGrant(
      request({
        toolName: 'Edit',
        isPatch: true,
        command: '*** Update File: src/existing.ts\n@@\n+export const b = 2;',
        edits: [
          {
            file: 'src/existing.ts',
            before: '',
            after: 'export const b = 2;',
            isWholeFile: false,
            isReplaceAll: false,
          },
        ],
      }),
      [target('src/existing.ts')],
      [grant()],
    );
    expect(verdict).toMatchObject({
      kind: 'allowed',
      additions: [{ change: 'added-to' }],
    });
  });

  it('refuses a patch with a removed line, though the line comes back', async () => {
    const verdict = await judgeAddOnlyGrant(
      request({
        toolName: 'Edit',
        isPatch: true,
        command: [
          '*** Update File: src/existing.ts',
          '-export const a = 1;',
          '+export const a = 1;',
          '+export const b = 2;',
        ].join('\n'),
        edits: [
          {
            file: 'src/existing.ts',
            before: 'export const a = 1;',
            after: 'export const a = 1;\nexport const b = 2;',
            isWholeFile: false,
            isReplaceAll: false,
          },
        ],
      }),
      [target('src/existing.ts')],
      [grant()],
    );
    expect(verdict.kind).toBe('denied');
  });
});
