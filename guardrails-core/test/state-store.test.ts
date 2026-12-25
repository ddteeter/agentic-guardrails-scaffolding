import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSession, type FixerLease } from '../src/state.js';
import {
  CLONE_RECORD_SUFFIX,
  appendDecision,
  appendRefusal,
  baseReferenceCache,
  decisionsFile,
  deleteSession,
  loadEditedWorktrees,
  refusalsFile,
  isAgentIdentityReported,
  leasesFile,
  markAgentIdentityReported,
  checkoutOfManifest,
  manifestPointerPath,
  printedManifestPath,
  loadCleanTree,
  loadLeases,
  loadLoopAdditions,
  loadPreflightPass,
  loadCommitPass,
  loadPushPass,
  loadRecurrence,
  loadSession,
  loadStructuralLoop,
  saveCleanTree,
  saveEditedWorktrees,
  saveLeases,
  saveLoopAdditions,
  savePreflightPass,
  saveCommitPass,
  savePushPass,
  readDecisions,
  readRefusals,
  readViolations,
  recurrenceFile,
  saveRecurrence,
  saveSession,
  saveStructuralLoop,
  sessionFile,
  stateDirectory,
  sweepStale,
  writeViolations,
} from '../src/state-store.js';
import type { Violation } from '../src/violation.js';

let root: string;
let directory: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-'));
  directory = stateDirectory(root);
  mkdirSync(directory, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const sample: Violation = {
  ruleId: 'ts/no-stub',
  file: 'src/foo.ts',
  message: 'stub',
  severity: 'error',
  fixable: false,
  tool: 'eslint',
};

describe('stateDirectory', () => {
  it('is the runtime-neutral .guardrails/state path', () => {
    expect(stateDirectory('/repo')).toBe(
      path.join('/repo', '.guardrails', 'state'),
    );
  });
});

describe('session round-trip', () => {
  it('saves and loads a session', () => {
    const state = {
      attempts: 2,
      escalated: false,
      forgivenAttempts: 0,
      unchargedBlocks: 1,
      ruleCounts: { 'ts/no-stub': 3 },
      corrected: [],
    };
    saveSession(directory, 'sid1', state);
    expect(loadSession(directory, 'sid1')).toEqual(state);
  });

  it('round-trips lastViolationDigest, which the stop loop reads across processes', () => {
    // Each Stop-hook fire is a FRESH CLI process, so the only channel between
    // one block and the next retry is this file. A field `saveSession` writes
    // and `loadSession` drops is a field the gate can never read -- the
    // unchanged-retry check would be dead code in production while passing
    // every in-memory unit test. Found in review of #47, where it was exactly
    // that.
    const state = {
      attempts: 1,
      escalated: false,
      forgivenAttempts: 0,
      unchargedBlocks: 0,
      ruleCounts: {},
      corrected: [],
      lastViolationDigest: 'src/a.ts:3:eslint/no-console',
    };
    saveSession(directory, 'sid-digest', state);

    expect(loadSession(directory, 'sid-digest')).toEqual(state);
  });

  it('loads a session written before digests were tracked', () => {
    // Backward compatibility, same shape as `escalated`: an older state file
    // has no digest, and its absence must read as "nothing to compare against"
    // rather than corrupting the session into a fresh one.
    writeFileSync(
      sessionFile(directory, 'sid-old'),
      JSON.stringify({ attempts: 2, ruleCounts: {}, corrected: [] }),
    );

    const loaded = loadSession(directory, 'sid-old');
    expect(loaded.attempts).toBe(2);
    expect(loaded.lastViolationDigest).toBeUndefined();
  });

  it('discards a non-string digest rather than trusting the file', () => {
    // Values are validated, not just shape -- the same rule the ruleCounts
    // check below states. A tampered digest of the wrong type must not reach
    // the gate's comparison.
    writeFileSync(
      sessionFile(directory, 'sid-bad'),
      JSON.stringify({
        attempts: 1,
        ruleCounts: {},
        corrected: [],
        lastViolationDigest: 42,
      }),
    );

    expect(
      loadSession(directory, 'sid-bad').lastViolationDigest,
    ).toBeUndefined();
  });

  it('round-trips the violation identities the delta is computed from', () => {
    // Same across-processes argument as the digest above, and the same failure
    // mode if it is dropped: the introduced/resolved delta (#81) would be
    // permanently empty in production while every in-memory unit test passed.
    const state = {
      attempts: 1,
      escalated: false,
      forgivenAttempts: 1,
      unchargedBlocks: 2,
      ruleCounts: {},
      corrected: [],
      lastViolationDigest: '["src/a.ts",3,"eslint/no-console"]',
      lastViolationKeys: ['["src/a.ts",3,"eslint/no-console"]'],
    };
    saveSession(directory, 'sid-keys', state);

    expect(loadSession(directory, 'sid-keys')).toEqual(state);
  });

  it('discards violation identities that are not a list of strings', () => {
    // Values are validated, not just shape. A tampered entry reaching the
    // delta would be counted as a violation identity that never existed, and
    // read as a resolution the fixer never made.
    writeFileSync(
      sessionFile(directory, 'sid-bad-keys'),
      JSON.stringify({
        attempts: 1,
        ruleCounts: {},
        corrected: [],
        lastViolationKeys: 'not-an-array',
      }),
    );

    expect(
      loadSession(directory, 'sid-bad-keys').lastViolationKeys,
    ).toBeUndefined();
  });

  it('keeps only the string entries of a partially corrupt identity list', () => {
    writeFileSync(
      sessionFile(directory, 'sid-mixed-keys'),
      JSON.stringify({
        attempts: 1,
        ruleCounts: {},
        corrected: [],
        lastViolationKeys: ['["src/a.ts",1,"x"]', 42],
      }),
    );

    expect(loadSession(directory, 'sid-mixed-keys').lastViolationKeys).toEqual([
      '["src/a.ts",1,"x"]',
    ]);
  });

  it('discards a non-number forgiven-attempt count', () => {
    // A string here would make `count + 1` produce `"oops1"` and silently
    // uncap the forgiveness the ceiling exists to bound.
    writeFileSync(
      sessionFile(directory, 'sid-bad-forgiven'),
      JSON.stringify({
        attempts: 1,
        ruleCounts: {},
        corrected: [],
        forgivenAttempts: 'oops',
      }),
    );

    expect(loadSession(directory, 'sid-bad-forgiven').forgivenAttempts).toBe(0);
  });

  it('discards a non-number uncharged-block count (#348)', () => {
    // A string here would make `count + 1` produce `"oops1"` and silently
    // uncap the blocks the ceiling exists to bound.
    writeFileSync(
      sessionFile(directory, 'sid-bad-uncharged'),
      JSON.stringify({
        attempts: 1,
        ruleCounts: {},
        corrected: [],
        unchargedBlocks: 'oops',
      }),
    );

    expect(loadSession(directory, 'sid-bad-uncharged').unchargedBlocks).toBe(0);
  });

  it('loads a session written before the delta fields existed', () => {
    writeFileSync(
      sessionFile(directory, 'sid-pre-delta'),
      JSON.stringify({ attempts: 2, ruleCounts: {}, corrected: [] }),
    );

    const loaded = loadSession(directory, 'sid-pre-delta');
    expect(loaded.lastViolationKeys).toBeUndefined();
    expect(loaded.forgivenAttempts).toBe(0);
    expect(loaded.unchargedBlocks).toBe(0);
  });

  it('returns a fresh session when the file is missing', () => {
    expect(loadSession(directory, 'nope')).toEqual(createSession());
  });

  it('returns a fresh session when the file is corrupt', () => {
    saveSession(directory, 'sid1', createSession());
    writeFileSync(sessionFile(directory, 'sid1'), '{ not json');
    expect(loadSession(directory, 'sid1')).toEqual(createSession());
  });

  it('drops non-number ruleCounts values and non-string corrected entries', () => {
    // A tampered/corrupt file: `"n": "oops"` would make "oops" + 1 = "oops1".
    writeFileSync(
      sessionFile(directory, 'sid1'),
      JSON.stringify({
        attempts: 1,
        ruleCounts: { good: 2, bad: 'oops' },
        corrected: ['ok', 5, null],
      }),
    );
    expect(loadSession(directory, 'sid1')).toEqual({
      attempts: 1,
      escalated: false,
      forgivenAttempts: 0,
      unchargedBlocks: 0,
      ruleCounts: { good: 2 },
      corrected: ['ok'],
    });
  });

  it('preserves a real escalation flag and defaults malformed flags to false', () => {
    const file = sessionFile(directory, 'sid1');
    writeFileSync(
      file,
      JSON.stringify({
        attempts: 1,
        escalated: true,
        ruleCounts: {},
        corrected: [],
      }),
    );
    expect(loadSession(directory, 'sid1').escalated).toBe(true);
    writeFileSync(
      file,
      JSON.stringify({
        attempts: 1,
        escalated: 'true',
        ruleCounts: {},
        corrected: [],
      }),
    );
    expect(loadSession(directory, 'sid1').escalated).toBe(false);
  });

  it.each([
    null,
    [],
    { attempts: '1', ruleCounts: {}, corrected: [] },
    { attempts: 1, ruleCounts: [], corrected: [] },
    { attempts: 1, ruleCounts: {}, corrected: {} },
  ])('rejects a malformed session shape: %j', (raw) => {
    writeFileSync(sessionFile(directory, 'sid1'), JSON.stringify(raw));
    expect(loadSession(directory, 'sid1')).toEqual(createSession());
  });
});

describe('recurrence round-trip', () => {
  it('saves and loads recurrence counts', () => {
    saveRecurrence(directory, { 'ts/no-stub': 4 });
    expect(loadRecurrence(directory)).toEqual({ 'ts/no-stub': 4 });
  });

  it('returns empty counts when missing', () => {
    expect(loadRecurrence(directory)).toEqual({});
  });

  it('drops non-number values from a tampered recurrence file', () => {
    writeFileSync(
      recurrenceFile(directory),
      JSON.stringify({ good: 3, bad: 'oops' }),
    );
    expect(loadRecurrence(directory)).toEqual({ good: 3 });
  });
});

describe('violations manifest', () => {
  it('round-trips a manifest', () => {
    writeViolations(directory, 'sid1', [sample]);
    expect(readViolations(directory, 'sid1')).toEqual([sample]);
  });

  it('drops malformed entries defensively', () => {
    writeFileSync(
      path.join(directory, 'sid1.last.json'),
      JSON.stringify([sample, { ruleId: 'bad' }]),
    );
    expect(readViolations(directory, 'sid1')).toEqual([sample]);
  });

  it('returns empty when missing', () => {
    expect(readViolations(directory, 'nope')).toEqual([]);
  });
});

describe('deleteSession', () => {
  it('removes both the tally and the manifest', () => {
    saveSession(directory, 'sid1', createSession());
    writeViolations(directory, 'sid1', [sample]);
    deleteSession(directory, 'sid1');
    expect(loadSession(directory, 'sid1')).toEqual(createSession());
    expect(readViolations(directory, 'sid1')).toEqual([]);
  });
});

function editedWorktreesPath(): string {
  return path.join(directory, 'sid1.worktrees.json');
}

describe('edited worktrees record (#334)', () => {
  it('round-trips the worktrees a session edited, sorted', () => {
    saveEditedWorktrees(directory, 'sid1', ['/work/b', '/work/a']);
    expect(loadEditedWorktrees(directory, 'sid1')).toEqual([
      '/work/a',
      '/work/b',
    ]);
    expect(loadEditedWorktrees(directory, 'sid2')).toEqual([]);
  });

  it('creates the state directory when it does not exist yet', () => {
    rmSync(directory, { recursive: true, force: true });
    saveEditedWorktrees(directory, 'sid1', ['/work/a']);
    expect(loadEditedWorktrees(directory, 'sid1')).toEqual(['/work/a']);
  });

  it.each([
    ['not JSON', '{'],
    ['an object', '{"roots":["/work/a"]}'],
    ['null', 'null'],
  ])('reads %s as no worktrees', (_name, text) => {
    writeFileSync(editedWorktreesPath(), text);
    expect(loadEditedWorktrees(directory, 'sid1')).toEqual([]);
  });

  it('keeps only the entries that are paths', () => {
    writeFileSync(editedWorktreesPath(), '["/work/a", 3, null]');
    expect(loadEditedWorktrees(directory, 'sid1')).toEqual(['/work/a']);
  });

  it('removes the file when saved empty, and tolerates it missing', () => {
    saveEditedWorktrees(directory, 'sid1', ['/work/a']);
    saveEditedWorktrees(directory, 'sid1', []);
    expect(existsSync(editedWorktreesPath())).toBe(false);
    expect(() => {
      saveEditedWorktrees(directory, 'sid1', []);
    }).not.toThrow();
  });

  it('goes with the session on deleteSession', () => {
    saveEditedWorktrees(directory, 'sid1', ['/work/a']);
    deleteSession(directory, 'sid1');
    expect(existsSync(editedWorktreesPath())).toBe(false);
  });

  it('is swept when stale without being reported as a deleted session', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    saveEditedWorktrees(directory, 'old', ['/work/a']);
    const stale = path.join(directory, 'old.worktrees.json');
    const oldTime = new Date(now - 2 * dayMs);
    utimesSync(stale, oldTime, oldTime);
    expect(sweepStale(directory, dayMs, now)).toEqual([]);
    expect(existsSync(stale)).toBe(false);
  });
});

describe('agent identity marker', () => {
  it('is per session and starts unset', () => {
    expect(isAgentIdentityReported(directory, 'sid1')).toBe(false);
    markAgentIdentityReported(directory, 'sid1');
    expect(isAgentIdentityReported(directory, 'sid1')).toBe(true);
    expect(isAgentIdentityReported(directory, 'sid2')).toBe(false);
  });

  it('writes a reported marker the file itself records', () => {
    markAgentIdentityReported(directory, 'sid1');
    expect(
      JSON.parse(
        readFileSync(path.join(directory, 'sid1.identity.json'), 'utf8'),
      ),
    ).toEqual({ reported: true });
  });

  it('creates the state directory when it does not exist yet', () => {
    rmSync(directory, { recursive: true, force: true });
    markAgentIdentityReported(directory, 'sid1');
    expect(isAgentIdentityReported(directory, 'sid1')).toBe(true);
  });

  it('goes with the session on deleteSession', () => {
    markAgentIdentityReported(directory, 'sid1');
    deleteSession(directory, 'sid1');
    expect(isAgentIdentityReported(directory, 'sid1')).toBe(false);
  });

  it('is swept when stale without being reported as a deleted session', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    markAgentIdentityReported(directory, 'old');
    const marker = path.join(directory, 'old.identity.json');
    const oldTime = new Date(now - 2 * dayMs);
    utimesSync(marker, oldTime, oldTime);
    expect(sweepStale(directory, dayMs, now)).toEqual([]);
    expect(isAgentIdentityReported(directory, 'old')).toBe(false);
  });
});

describe('sweepStale', () => {
  it('deletes session files older than the TTL and keeps fresh ones', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    saveSession(directory, 'old', createSession());
    saveSession(directory, 'fresh', createSession());
    // Age "old" to two days before `now`.
    const oldTime = new Date(now - 2 * dayMs);
    utimesSync(sessionFile(directory, 'old'), oldTime, oldTime);
    const freshTime = new Date(now - 1000);
    utimesSync(sessionFile(directory, 'fresh'), freshTime, freshTime);

    const deleted = sweepStale(directory, dayMs, now);

    expect(deleted).toEqual(['old.json']);
    expect(loadSession(directory, 'fresh')).toEqual(createSession());
  });

  it('spares recurrence.json from the TTL sweep, however stale', () => {
    // recurrence.json is the cross-session ledger, not a per-session tally --
    // it must survive the sweep regardless of age, or a team that commits it
    // (see plan.md's "Solo -> team") would find their own CI silently erasing
    // it on the next SessionStart.
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    saveRecurrence(directory, { 'ts/no-stub': 4 });
    const ancientTime = new Date(now - 365 * dayMs);
    utimesSync(recurrenceFile(directory), ancientTime, ancientTime);

    const deleted = sweepStale(directory, dayMs, now);

    expect(deleted).toEqual([]);
    expect(loadRecurrence(directory)).toEqual({ 'ts/no-stub': 4 });
  });

  it('removes stale manifests without reporting them as deleted sessions', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    writeViolations(directory, 'old', [sample]);
    const manifest = path.join(directory, 'old.last.json');
    const oldTime = new Date(now - 2 * dayMs);
    utimesSync(manifest, oldTime, oldTime);
    expect(sweepStale(directory, dayMs, now)).toEqual([]);
    expect(readViolations(directory, 'old')).toEqual([]);
  });

  it('removes a stale clone record without reporting it as a deleted session', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    const record = path.join(directory, `old${CLONE_RECORD_SUFFIX}`);
    writeFileSync(record, '[]\n');
    const oldTime = new Date(now - 2 * dayMs);
    utimesSync(record, oldTime, oldTime);
    expect(sweepStale(directory, dayMs, now)).toEqual([]);
    expect(existsSync(record)).toBe(false);
  });

  it('names the clone record by its own suffix', () => {
    expect(CLONE_RECORD_SUFFIX).toBe('.clones.json');
  });

  it('keeps a session exactly on the TTL boundary', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    saveSession(directory, 'boundary', {
      ...createSession(),
      attempts: 2,
    });
    const boundaryTime = new Date(now - dayMs);
    utimesSync(sessionFile(directory, 'boundary'), boundaryTime, boundaryTime);
    expect(sweepStale(directory, dayMs, now)).toEqual([]);
    expect(loadSession(directory, 'boundary').attempts).toBe(2);
  });

  it('continues past a dangling state symlink whose metadata cannot be read', () => {
    symlinkSync(
      path.join(directory, 'missing-target'),
      path.join(directory, 'dangling.json'),
    );
    expect(sweepStale(directory, 1000, Date.now())).toEqual([]);
  });

  it('tolerates another session deleting a stale file after stat', () => {
    const now = 1_000_000_000_000;
    const file = sessionFile(directory, 'raced');
    saveSession(directory, 'raced', createSession());
    const oldTime = new Date(now - 2000);
    utimesSync(file, oldTime, oldTime);

    expect(() =>
      sweepStale(directory, 1000, now, (candidate, options) => {
        rmSync(candidate);
        rmSync(candidate, options);
      }),
    ).not.toThrow();
  });

  it('is a no-op on a missing directory', () => {
    expect(sweepStale(path.join(root, 'absent'), 1000, Date.now())).toEqual([]);
  });
});

function structuralLoopPath(): string {
  return path.join(directory, 'sid-commit.structural.json');
}

describe('structural loop (#287)', () => {
  it('round-trips a loop beside its manifest', () => {
    const loop = { digest: 'abc', isHandedBack: true };
    saveStructuralLoop(directory, 'sid-commit', loop);
    expect(loadStructuralLoop(directory, 'sid-commit')).toEqual(loop);
    expect(existsSync(structuralLoopPath())).toBe(true);
    expect(loadStructuralLoop(directory, 'other')).toBeUndefined();
  });

  it('creates the state directory when it does not exist yet', () => {
    rmSync(directory, { recursive: true, force: true });
    saveStructuralLoop(directory, 'sid-commit', {
      digest: 'abc',
      isHandedBack: false,
    });
    expect(loadStructuralLoop(directory, 'sid-commit')).toEqual({
      digest: 'abc',
      isHandedBack: false,
    });
  });

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['null', 'null'],
    ['a digest that is not a string', '{"digest":1,"isHandedBack":true}'],
    ['a flag that is not a boolean', '{"digest":"abc","isHandedBack":"yes"}'],
    ['no flag', '{"digest":"abc"}'],
  ])('reads %s as absent', (_name, text) => {
    writeFileSync(structuralLoopPath(), text);
    expect(loadStructuralLoop(directory, 'sid-commit')).toBeUndefined();
  });

  it('keeps only the two fields it knows', () => {
    writeFileSync(
      structuralLoopPath(),
      '{"digest":"abc","isHandedBack":false,"extra":"dropped"}',
    );
    expect(loadStructuralLoop(directory, 'sid-commit')).toEqual({
      digest: 'abc',
      isHandedBack: false,
    });
  });

  it('deletes the file when saved as undefined, and tolerates it missing', () => {
    saveStructuralLoop(directory, 'sid-commit', {
      digest: 'abc',
      isHandedBack: false,
    });
    saveStructuralLoop(directory, 'sid-commit', undefined);
    expect(existsSync(structuralLoopPath())).toBe(false);
    expect(() => {
      saveStructuralLoop(directory, 'sid-commit', undefined);
    }).not.toThrow();
  });

  it('is swept when stale without being reported as a deleted session', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    saveStructuralLoop(directory, 'old', { digest: 'abc', isHandedBack: true });
    const stale = path.join(directory, 'old.structural.json');
    const oldTime = new Date(now - 2 * dayMs);
    utimesSync(stale, oldTime, oldTime);
    expect(sweepStale(directory, dayMs, now)).toEqual([]);
    expect(existsSync(stale)).toBe(false);
  });
});

function additionsPath(): string {
  return path.join(directory, 'sid-commit.added.json');
}

describe('loop additions record (#287)', () => {
  const record = {
    created: ['src/shared.ts', 'test/shared.test.ts'],
    addedTo: ['src/util.ts'],
    isClosed: false,
  };

  it('round-trips the record beside its manifest', () => {
    saveLoopAdditions(directory, 'sid-commit', record);
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'record',
      record,
    });
    expect(existsSync(additionsPath())).toBe(true);
  });

  it('creates the state directory when it does not exist yet', () => {
    rmSync(directory, { recursive: true, force: true });
    saveLoopAdditions(directory, 'sid-commit', record);
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'record',
      record,
    });
  });

  it('reads a missing record as absent', () => {
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'absent',
    });
  });

  it('reads a missing state directory as absent', () => {
    rmSync(directory, { recursive: true, force: true });
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'absent',
    });
  });

  it.each([
    ['empty', ''],
    ['not JSON', '{'],
    ['an array', '[]'],
    ['null', 'null'],
    ['no created list', '{"addedTo":[],"isClosed":false}'],
    ['no addedTo list', '{"created":[],"isClosed":false}'],
    ['no closed flag', '{"created":[],"addedTo":[]}'],
    [
      'a created entry that is not a string',
      '{"created":[1],"addedTo":[],"isClosed":false}',
    ],
    [
      'an addedTo entry that is not a string',
      '{"created":[],"addedTo":[null],"isClosed":false}',
    ],
    [
      'a created that is not a list',
      '{"created":"a.ts","addedTo":[],"isClosed":false}',
    ],
    [
      'a closed flag that is not a boolean',
      '{"created":[],"addedTo":[],"isClosed":"no"}',
    ],
  ])('reads %s as unreadable, never as empty', (_name, text) => {
    writeFileSync(additionsPath(), text);
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'unreadable',
    });
  });

  it('reads a record path that is a directory as unreadable', () => {
    mkdirSync(additionsPath());
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'unreadable',
    });
  });

  it('reads a state directory that is a file as unreadable', () => {
    rmSync(directory, { recursive: true, force: true });
    writeFileSync(directory, '');
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'unreadable',
    });
  });

  it('keeps only the three fields it knows', () => {
    writeFileSync(
      additionsPath(),
      '{"created":["a.ts"],"addedTo":[],"isClosed":true,"extra":1}',
    );
    expect(loadLoopAdditions(directory, 'sid-commit')).toEqual({
      kind: 'record',
      record: { created: ['a.ts'], addedTo: [], isClosed: true },
    });
  });

  it('is swept when stale without being reported as a deleted session', () => {
    const now = 1_000_000_000_000;
    const dayMs = 86_400_000;
    saveLoopAdditions(directory, 'old', record);
    const stale = path.join(directory, 'old.added.json');
    const oldTime = new Date(now - 2 * dayMs);
    utimesSync(stale, oldTime, oldTime);
    expect(sweepStale(directory, dayMs, now)).toEqual([]);
    expect(existsSync(stale)).toBe(false);
  });
});

describe('decision log', () => {
  const row = {
    at: '2026-09-01T10:00:00.000Z',
    rung: 'stop',
    session: 'sid',
    outcome: 'delegate' as const,
    fixer: 'guardrail-fixer',
    attempt: 1,
    violations: 2,
    rules: { 'stryker/survived': 2 },
    introduced: 0,
    resolved: 0,
    stalled: false,
  };

  it('appends rather than replaces, so the history accumulates', () => {
    appendDecision(directory, row);
    appendDecision(directory, { ...row, outcome: 'clean' });

    expect(readDecisions(directory).map((entry) => entry.outcome)).toEqual([
      'delegate',
      'clean',
    ]);
  });

  it('reads an empty log when nothing has been recorded', () => {
    expect(readDecisions(directory)).toEqual([]);
  });

  it('drops a malformed line instead of failing the whole report', () => {
    // A row is appended by one process and read by another; a half-written or
    // hand-edited line must not take the rest of the history with it.
    appendDecision(directory, row);
    appendFileSync(decisionsFile(directory), '{ not json\n');
    appendDecision(directory, { ...row, outcome: 'escalate' });

    expect(readDecisions(directory)).toHaveLength(2);
  });

  it('drops a well-formed line that is not a decision row', () => {
    appendFileSync(decisionsFile(directory), `${JSON.stringify({ a: 1 })}\n`);

    expect(readDecisions(directory)).toEqual([]);
  });

  it('survives the stale sweep, unlike the per-session files', () => {
    // The log is the one file in the state directory whose whole value is that
    // it outlives the sessions it describes.
    appendDecision(directory, row);
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(decisionsFile(directory), old, old);

    sweepStale(directory, 1000, Date.now());

    expect(readDecisions(directory)).toHaveLength(1);
  });
});

describe('refusal log (#287)', () => {
  const row = {
    at: '2026-12-04T10:00:00.000Z',
    session: 'sid',
    kind: 'scope' as const,
    path: 'src/b.ts',
    rules: ['no-console'],
  };

  it('writes refusals.jsonl in the state directory', () => {
    expect(refusalsFile(directory)).toBe(
      path.join(directory, 'refusals.jsonl'),
    );
  });

  it('appends rather than replaces, so the history accumulates', () => {
    appendRefusal(directory, row);
    appendRefusal(directory, { ...row, kind: 'read' });

    expect(readRefusals(directory).map((entry) => entry.kind)).toEqual([
      'scope',
      'read',
    ]);
  });

  it('creates the state directory on the first refusal', () => {
    const fresh = path.join(root, 'fresh', 'state');
    appendRefusal(fresh, row);
    expect(readRefusals(fresh)).toEqual([row]);
  });

  it('reads an empty log when nothing has been recorded', () => {
    expect(readRefusals(directory)).toEqual([]);
  });

  it('drops a malformed line and a row that is not a refusal', () => {
    appendRefusal(directory, row);
    appendFileSync(refusalsFile(directory), '{ not json\n');
    appendFileSync(refusalsFile(directory), `${JSON.stringify({ a: 1 })}\n`);
    appendRefusal(directory, { ...row, kind: 'suppression' });

    expect(readRefusals(directory).map((entry) => entry.kind)).toEqual([
      'scope',
      'suppression',
    ]);
  });

  it('survives the stale sweep', () => {
    appendRefusal(directory, row);
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(refusalsFile(directory), old, old);

    expect(sweepStale(directory, 1000, Date.now())).toEqual([]);
    expect(readRefusals(directory)).toHaveLength(1);
  });
});

describe('fixer leases', () => {
  const lease: FixerLease = {
    owner: 'commit:sid-commit',
    manifestPath: '.guardrails/state/sid-commit.last.json',
    fixerAgent: 'guardrail-fixer',
    files: ['src/a.ts'],
    grantedAt: 1000,
    deferrals: 0,
  };

  it('round-trips what was saved', () => {
    saveLeases(directory, [lease]);
    expect(loadLeases(directory)).toEqual([lease]);
  });

  it('reads an empty list when nothing has ever claimed a file', () => {
    expect(loadLeases(directory)).toEqual([]);
  });

  it('reads an empty list from a corrupt file rather than bricking the turn', () => {
    writeFileSync(leasesFile(directory), '{ not json');
    expect(loadLeases(directory)).toEqual([]);
  });

  it('drops a malformed entry but keeps the well-formed ones', () => {
    // Several short-lived processes write this file; a half-written entry must
    // not take the live claims with it, and must not be trusted either -- a
    // lease missing its fixer would make a gate wait for nobody.
    writeFileSync(
      leasesFile(directory),
      JSON.stringify([lease, { owner: 'stop:sid' }, 'nope']),
    );
    expect(loadLeases(directory)).toEqual([lease]);
  });

  it('reads an empty list when the file is not an array', () => {
    writeFileSync(leasesFile(directory), JSON.stringify({ owner: 'stop:sid' }));
    expect(loadLeases(directory)).toEqual([]);
  });

  it('survives the stale sweep, which would report it as a swept session', () => {
    // `leases.json` is shared across sessions like `recurrence.json`, not
    // per-session like the tallies. Sweeping it would also push its name into
    // the swept-session list the caller reports.
    saveLeases(directory, [lease]);
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(leasesFile(directory), old, old);

    expect(sweepStale(directory, 1000, Date.now())).toEqual([]);
    expect(loadLeases(directory)).toEqual([lease]);
  });
});

/**
#104: the resolved base ref is remembered per branch so the Stop rung, which
runs every turn, costs at most one host call per branch per TTL.
*/
describe('baseReferenceCache', () => {
  it('round-trips an entry through the state directory', () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    const cache = baseReferenceCache(repoRoot);
    expect(cache.read()).toEqual({});
    cache.write('feature/child', { base: 'feature/parent', at: 42 });
    expect(baseReferenceCache(repoRoot).read()).toEqual({
      'feature/child': { base: 'feature/parent', at: 42 },
    });
  });

  it('remembers a MISS as a null base', () => {
    // A branch with no pull request must not pay a round-trip once a turn to
    // rediscover that it still has none.
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    baseReferenceCache(repoRoot).write('solo', { base: null, at: 7 });
    expect(baseReferenceCache(repoRoot).read()).toEqual({
      solo: { base: null, at: 7 },
    });
  });

  it('degrades to empty on a corrupt file rather than throwing', () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    const directory = path.join(repoRoot, '.guardrails', 'state');
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'base-refs.json'), '{ not json');
    expect(baseReferenceCache(repoRoot).read()).toEqual({});
  });

  it.each([
    ['a non-object entry', 'not an object'],
    ['a numeric base', { base: 5, at: 1 }],
    ['a non-numeric timestamp', { base: 'main', at: 'soon' }],
    ['a missing timestamp', { base: 'main' }],
    ['a reason that is not text', { base: null, at: 1, unread: 5 }],
    ['an array', [{ base: 'main', at: 1 }]],
  ])('rejects %s', (_label, entry) => {
    // Each clause of the entry guard gets its own rejection: a guard that is
    // only ever shown well-formed input plus one catch-all is a guard nobody
    // has pinned.
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    const directory = path.join(repoRoot, '.guardrails', 'state');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'base-refs.json'),
      JSON.stringify({ suspect: entry }),
    );
    expect(baseReferenceCache(repoRoot).read()).toEqual({});
  });

  it('keeps a null base, which is a remembered MISS and not a malformed one', () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    const directory = path.join(repoRoot, '.guardrails', 'state');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'base-refs.json'),
      JSON.stringify({ solo: { base: null, at: 3 } }),
    );
    expect(baseReferenceCache(repoRoot).read()).toEqual({
      solo: { base: null, at: 3 },
    });
  });

  it('keeps why a base could not be read', () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    const entry = { base: null, at: 3, unread: 'HTTP 403' };
    baseReferenceCache(repoRoot).write('solo', entry);
    expect(baseReferenceCache(repoRoot).read()).toEqual({ solo: entry });
  });

  it('preserves entries for other branches when writing one', () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    const cache = baseReferenceCache(repoRoot);
    cache.write('first', { base: 'main', at: 1 });
    cache.write('second', { base: 'feature/parent', at: 2 });
    expect(baseReferenceCache(repoRoot).read()).toEqual({
      first: { base: 'main', at: 1 },
      second: { base: 'feature/parent', at: 2 },
    });
  });

  it('drops individual entries that are not well formed', () => {
    // Same reasoning as the lease store: one tampered entry must not discard
    // every remembered base and send every branch back to the host.
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-'));
    const directory = path.join(repoRoot, '.guardrails', 'state');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'base-refs.json'),
      JSON.stringify({
        good: { base: 'main', at: 1 },
        bad: { base: 5, at: 'soon' },
        alsoBad: 'not an object',
      }),
    );
    expect(baseReferenceCache(repoRoot).read()).toEqual({
      good: { base: 'main', at: 1 },
    });
  });
});

describe('baseReferenceCache write containment', () => {
  it('writes nothing when the repo root is an existing FILE', () => {
    // Not the same case as a missing path, and the one an existence check
    // lets through: `mkdirSync(..., { recursive: true })` throws ENOTDIR on an
    // ancestor segment that is a file, and nothing between the memo and the
    // gate's caller catches it — so the stop rung would abort with a generic
    // error on every turn. Found in review of #104.
    const notARepo = path.join(
      mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-')),
      'a-file',
    );
    writeFileSync(notARepo, 'not a directory\n');
    expect(() => {
      baseReferenceCache(notARepo).write('feature/child', {
        base: 'main',
        at: 1,
      });
    }).not.toThrow();
    expect(baseReferenceCache(notARepo).read()).toEqual({});
  });

  it('writes nothing when the repo root is not a directory', () => {
    // The memo is an optimisation, so "could not write" is a complete answer.
    // Without this, `mkdirSync(..., { recursive: true })` fabricates the whole
    // tree from whatever string arrived as the repo root — which is exactly
    // what happened in this suite, leaving directories named after an eslint
    // JSON report in the working tree.
    const notARepo = path.join(
      mkdtempSync(path.join(tmpdir(), 'guardrails-base-ref-')),
      'no-such-root',
    );
    baseReferenceCache(notARepo).write('feature/child', {
      base: 'main',
      at: 1,
    });
    expect(existsSync(notARepo)).toBe(false);
    expect(baseReferenceCache(notARepo).read()).toEqual({});
  });
});

function cleanTreePath(): string {
  return path.join(directory, 'clean-tree.json');
}

describe('clean tree fingerprint', () => {
  it('round-trips the fingerprint', () => {
    saveCleanTree(directory, 'TREE|BASE|1.0.0');
    expect(loadCleanTree(directory)).toBe('TREE|BASE|1.0.0');
  });

  it('is undefined when nothing was saved', () => {
    expect(loadCleanTree(directory)).toBeUndefined();
  });

  it('is undefined for a tampered file', () => {
    writeFileSync(cleanTreePath(), JSON.stringify({ fingerprint: 5 }));
    expect(loadCleanTree(directory)).toBeUndefined();
    writeFileSync(cleanTreePath(), JSON.stringify({}));
    expect(loadCleanTree(directory)).toBeUndefined();
  });

  it('survives the stale sweep, which would report it as a swept session', () => {
    // Shared across sessions like recurrence.json and leases.json: it
    // describes the tree, not a session.
    saveCleanTree(directory, 'TREE');
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(cleanTreePath(), old, old);

    expect(sweepStale(directory, 1000, Date.now())).toEqual([]);
    expect(loadCleanTree(directory)).toBe('TREE');
  });
});

function pushPassPath(): string {
  return path.join(directory, 'push-pass.json');
}

describe('push pass memo', () => {
  it('round-trips the fingerprint and the base', () => {
    savePushPass(directory, { fingerprint: 'TREE|BASE|1.0.0', base: 'main' });
    expect(loadPushPass(directory)).toEqual({
      fingerprint: 'TREE|BASE|1.0.0',
      base: 'main',
    });
  });

  it('is undefined when nothing was saved', () => {
    expect(loadPushPass(directory)).toBeUndefined();
  });

  it.each([
    ['a non-string fingerprint', { fingerprint: 5, base: 'main' }],
    ['a missing base', { fingerprint: 'TREE' }],
    ['a non-string base', { fingerprint: 'TREE', base: 7 }],
    ['an array', ['TREE', 'main']],
    ['null', null],
  ])('is undefined for %s', (_label, raw) => {
    writeFileSync(pushPassPath(), JSON.stringify(raw));
    expect(loadPushPass(directory)).toBeUndefined();
  });

  it('keeps only the two fields it knows', () => {
    writeFileSync(
      pushPassPath(),
      JSON.stringify({ fingerprint: 'TREE', base: 'main', extra: true }),
    );
    expect(loadPushPass(directory)).toEqual({
      fingerprint: 'TREE',
      base: 'main',
    });
  });

  it('survives the stale sweep, which would report it as a swept session', () => {
    savePushPass(directory, { fingerprint: 'TREE', base: 'main' });
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(pushPassPath(), old, old);

    expect(sweepStale(directory, 1000, Date.now())).toEqual([]);
    expect(loadPushPass(directory)).toEqual({
      fingerprint: 'TREE',
      base: 'main',
    });
  });
});

function commitPassPath(): string {
  return path.join(directory, 'commit-pass.json');
}

describe('commit pass memo', () => {
  it('round-trips the key and the time, and nothing else', () => {
    saveCommitPass(directory, { key: 'KEY', at: 5 });
    expect(loadCommitPass(directory)).toEqual({ key: 'KEY', at: 5 });
    writeFileSync(
      commitPassPath(),
      JSON.stringify({ key: 'KEY', at: 5, extra: true }),
    );
    expect(loadCommitPass(directory)).toEqual({ key: 'KEY', at: 5 });
  });

  it('is undefined when nothing was saved', () => {
    expect(loadCommitPass(directory)).toBeUndefined();
  });

  it.each([
    ['a non-string key', { key: 5, at: 5 }],
    ['a missing time', { key: 'KEY' }],
    ['a time that is no number', { key: 'KEY', at: '5' }],
    ['null', null],
  ])('is undefined for %s', (_label, raw) => {
    writeFileSync(commitPassPath(), JSON.stringify(raw));
    expect(loadCommitPass(directory)).toBeUndefined();
  });

  it('survives the stale sweep, which would report it as a swept session', () => {
    saveCommitPass(directory, { key: 'KEY', at: 5 });
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(commitPassPath(), old, old);
    expect(sweepStale(directory, 1000, Date.now())).toEqual([]);
    expect(loadCommitPass(directory)).toEqual({ key: 'KEY', at: 5 });
  });
});

function preflightPassPath(): string {
  return path.join(directory, 'preflight-pass.json');
}

const PREFLIGHT_PASS = {
  fingerprint: 'TREE|1.0.0',
  commands: 'c0ffee',
  node: 'v24.0.0',
};

describe('preflight pass record (#243)', () => {
  it('round-trips the fingerprint, commands and node', () => {
    savePreflightPass(directory, PREFLIGHT_PASS);
    expect(existsSync(preflightPassPath())).toBe(true);
    expect(loadPreflightPass(directory)).toEqual(PREFLIGHT_PASS);
  });

  it('is undefined when nothing was saved', () => {
    expect(loadPreflightPass(directory)).toBeUndefined();
  });

  it.each([
    ['a missing fingerprint', { ...PREFLIGHT_PASS, fingerprint: undefined }],
    ['a missing commands hash', { ...PREFLIGHT_PASS, commands: undefined }],
    ['a non-string node', { ...PREFLIGHT_PASS, node: 24 }],
    ['an array', ['TREE', 'main']],
    ['null', null],
  ])('is undefined for %s', (_label, raw) => {
    writeFileSync(preflightPassPath(), JSON.stringify(raw));
    expect(loadPreflightPass(directory)).toBeUndefined();
  });

  it('is undefined for a file that is not JSON', () => {
    writeFileSync(preflightPassPath(), '{not json');
    expect(loadPreflightPass(directory)).toBeUndefined();
  });

  // #263: a record written before the base left the key still loads; its
  // old fingerprint (which held the merge-base) just never matches again.
  it('drops the base a record from before #263 carries', () => {
    writeFileSync(
      preflightPassPath(),
      JSON.stringify({ ...PREFLIGHT_PASS, base: 'main' }),
    );
    expect(loadPreflightPass(directory)).toEqual(PREFLIGHT_PASS);
  });

  it('keeps only the fields it knows', () => {
    writeFileSync(
      preflightPassPath(),
      JSON.stringify({ ...PREFLIGHT_PASS, extra: true }),
    );
    expect(loadPreflightPass(directory)).toEqual(PREFLIGHT_PASS);
  });

  it('survives the stale sweep, which would report it as a swept session', () => {
    savePreflightPass(directory, PREFLIGHT_PASS);
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(preflightPassPath(), old, old);

    expect(sweepStale(directory, 1000, Date.now())).toEqual([]);
    expect(loadPreflightPass(directory)).toEqual(PREFLIGHT_PASS);
  });
});

describe('manifestPointerPath (#287)', () => {
  it('is the manifest path relative to the checkout, as a pointer prints it', () => {
    expect(manifestPointerPath(root, 'sid-commit')).toBe(
      path.join('.guardrails', 'state', 'sid-commit.last.json'),
    );
  });

  it('is the path a pointer resolves back to the manifest file', () => {
    writeViolations(directory, 'sid', []);
    expect(existsSync(path.join(root, manifestPointerPath(root, 'sid')))).toBe(
      true,
    );
  });
});

describe('printedManifestPath (#349)', () => {
  it('is the relative pointer path when the pointer is read from the checkout itself', () => {
    expect(printedManifestPath(root, 'sid-commit', { isAbsolute: false })).toBe(
      path.join('.guardrails', 'state', 'sid-commit.last.json'),
    );
  });

  it('is the manifest file itself when the pointer is read from elsewhere', () => {
    expect(printedManifestPath(root, 'sid-commit', { isAbsolute: true })).toBe(
      path.join(stateDirectory(root), 'sid-commit.last.json'),
    );
  });
});

describe('checkoutOfManifest (#364)', () => {
  it('is the checkout whose state directory holds the manifest', () => {
    expect(
      checkoutOfManifest(
        path.join(stateDirectory(root), 'sid-commit.last.json'),
      ),
    ).toBe(root);
  });

  it('names no checkout for a relative path', () => {
    expect(
      checkoutOfManifest(path.join('.guardrails', 'state', 'sid.last.json')),
    ).toBeUndefined();
  });

  it('names no checkout for a manifest outside a state directory', () => {
    expect(checkoutOfManifest('/x/y.last.json')).toBeUndefined();
    expect(
      checkoutOfManifest(
        path.join(root, '.guardrails', 'other', 'sid.last.json'),
      ),
    ).toBeUndefined();
    expect(
      checkoutOfManifest(
        path.join(root, 'elsewhere', 'state', 'sid.last.json'),
      ),
    ).toBeUndefined();
  });

  it('names no checkout for a file that is not a manifest', () => {
    expect(
      checkoutOfManifest(path.join(stateDirectory(root), 'sid.json')),
    ).toBeUndefined();
  });
});
