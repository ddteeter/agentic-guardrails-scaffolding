import { describe, expect, it } from 'vitest';

import {
  bumpRecurrence,
  createSession,
  graduationCandidates,
  incrementAttempt,
  markCorrected,
  newlyCrossed,
  recordViolations,
  resetAttempts,
  forgiveAttempt,
  violationDelta,
  violationDigest,
  violationFiles,
  violationKeys,
  findFixerInFlight,
  findHonouredWait,
  findLeaseOverlap,
  isFixerLease,
  isFixerSeenWorking,
  isWaitHonoured,
  leaseManifestId,
  pruneLeases,
  waitedLeases,
  withDeferral,
  withHeartbeat,
  withAddedFiles,
  withReport,
  withWait,
  withLease,
  withoutLease,
  withoutWait,
  type FixerLease,
  FIXER_HEARTBEAT_REFRESH_MS,
  FIXER_IDLE_MS,
  LEASE_TTL_MS,
  MAX_LEASE_DEFERRALS,
} from '../src/state.js';
import type { Violation } from '../src/violation.js';

function v(partial: Partial<Violation> & Pick<Violation, 'ruleId'>): Violation {
  return {
    file: 'src/foo.ts',
    message: 'boom',
    severity: 'error',
    fixable: false,
    tool: 'eslint',
    ...partial,
  };
}

describe('createSession', () => {
  it('starts with zero attempts and empty tallies', () => {
    expect(createSession()).toEqual({
      attempts: 0,
      escalated: false,
      forgivenAttempts: 0,
      unchargedBlocks: 0,
      ruleCounts: {},
      corrected: [],
    });
  });
});

describe('recordViolations', () => {
  it('counts each distinct rule-key once per call (not per occurrence)', () => {
    // Same ruleId on two files within one verify → counts as one recurrence.
    const state = recordViolations(createSession(), [
      v({ ruleId: 'ts/no-stub', file: 'a.ts' }),
      v({ ruleId: 'ts/no-stub', file: 'b.ts' }),
    ]);
    expect(state.ruleCounts).toEqual({ 'ts/no-stub': 1 });
  });

  it('accumulates across successive calls (attempts/turns)', () => {
    let state = recordViolations(createSession(), [
      v({ ruleId: 'ts/no-stub' }),
    ]);
    state = recordViolations(state, [v({ ruleId: 'ts/no-stub' })]);
    state = recordViolations(state, [v({ ruleId: 'ts/dead-export' })]);
    expect(state.ruleCounts).toEqual({ 'ts/no-stub': 2, 'ts/dead-export': 1 });
  });

  it('keys on package:ruleId in a workspace layout', () => {
    const state = recordViolations(createSession(), [
      v({ ruleId: 'ts/no-stub', package: 'packages/api' }),
    ]);
    expect(state.ruleCounts).toEqual({ 'packages/api:ts/no-stub': 1 });
  });

  it('does not mutate the input state', () => {
    const start = createSession();
    recordViolations(start, [v({ ruleId: 'ts/no-stub' })]);
    expect(start.ruleCounts).toEqual({});
  });
});

describe('attempt counter', () => {
  it('increments and resets', () => {
    const bumped = incrementAttempt(incrementAttempt(createSession()));
    expect(bumped.attempts).toBe(2);
    expect(resetAttempts(bumped).attempts).toBe(0);
  });
});

describe('newlyCrossed', () => {
  it('returns rule-keys whose count reached the threshold', () => {
    let state = recordViolations(createSession(), [
      v({ ruleId: 'ts/no-stub' }),
    ]);
    state = recordViolations(state, [v({ ruleId: 'ts/no-stub' })]);
    state = recordViolations(state, [v({ ruleId: 'ts/no-stub' })]);
    expect(newlyCrossed(state, 3)).toEqual(['ts/no-stub']);
  });

  it('excludes keys already corrected this session', () => {
    let state = recordViolations(createSession(), [
      v({ ruleId: 'ts/no-stub' }),
    ]);
    state = recordViolations(state, [v({ ruleId: 'ts/no-stub' })]);
    state = recordViolations(state, [v({ ruleId: 'ts/no-stub' })]);
    state = markCorrected(state, ['ts/no-stub']);
    expect(newlyCrossed(state, 3)).toEqual([]);
  });

  it('excludes keys below the threshold', () => {
    const state = recordViolations(createSession(), [
      v({ ruleId: 'ts/no-stub' }),
    ]);
    expect(newlyCrossed(state, 3)).toEqual([]);
  });
});

describe('markCorrected', () => {
  it('appends keys without duplicating', () => {
    const state = markCorrected(markCorrected(createSession(), ['a']), [
      'a',
      'b',
    ]);
    expect(state.corrected).toEqual(['a', 'b']);
  });
});

describe('recurrence counter', () => {
  it('increments cross-session counts for each key', () => {
    const counts = bumpRecurrence({ 'ts/no-stub': 2 }, [
      'ts/no-stub',
      'ts/dead-export',
    ]);
    expect(counts).toEqual({ 'ts/no-stub': 3, 'ts/dead-export': 1 });
  });

  it('does not mutate the input counts', () => {
    const start = { 'ts/no-stub': 2 };
    bumpRecurrence(start, ['ts/no-stub']);
    expect(start).toEqual({ 'ts/no-stub': 2 });
  });

  it('surfaces graduation candidates at or above the threshold', () => {
    const counts = { 'ts/no-stub': 3, 'ts/dead-export': 1, 'ts/any-cast': 5 };
    expect(
      graduationCandidates(counts, 3).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(['ts/any-cast', 'ts/no-stub']);
  });
});

describe('violationDigest', () => {
  it('is stable regardless of the order violations arrive in', () => {
    // The digest answers one question -- "is this the same set of problems as
    // last time?" -- and analyzer order is not part of that. eslint and tsc
    // run serially, but a changed-file set can reorder their findings between
    // attempts without anything actually being fixed.
    const a = v({ ruleId: 'a/one', file: 'a.ts', line: 1 });
    const b = v({ ruleId: 'a/one', file: 'b.ts', line: 9 });

    expect(violationDigest([a, b])).toBe(violationDigest([b, a]));
  });

  it('changes when a violation is resolved', () => {
    const a = v({ ruleId: 'a/one', file: 'a.ts', line: 1 });
    const b = v({ ruleId: 'a/one', file: 'b.ts', line: 9 });

    expect(violationDigest([a, b])).not.toBe(violationDigest([a]));
  });

  it('changes when a violation moves to another line', () => {
    // A fixer that edits above a violation shifts its line. That IS progress
    // worth distinguishing from "nothing happened".
    expect(violationDigest([v({ ruleId: 'a/one', line: 1 })])).not.toBe(
      violationDigest([v({ ruleId: 'a/one', line: 2 })]),
    );
  });

  it('changes when the rule changes at the same location', () => {
    expect(violationDigest([v({ ruleId: 'a/one' })])).not.toBe(
      violationDigest([v({ ruleId: 'a/two' })]),
    );
  });

  it('distinguishes two findings of one rule from one', () => {
    // Duplicates must not collapse: fixing one of three identical findings is
    // progress, and a set-based digest would report it as no change.
    const one = v({ ruleId: 'a/one', file: 'a.ts', line: 3 });
    expect(violationDigest([one, one])).not.toBe(violationDigest([one]));
  });

  it('is empty for no violations', () => {
    expect(violationDigest([])).toBe('');
  });
});

describe('violationDigest: separator safety', () => {
  it('does not confuse two violations whose fields contain the separators', () => {
    // Raised in review of #47. A hand-rolled `file:line:ruleId` joined on `|`
    // collides the moment a field carries one of those characters. No adapter
    // emits such a path or rule-id today, but "unambiguous by construction" is
    // a stronger property than "not currently exploitable", and JSON quoting
    // costs nothing for a value only ever compared with itself.
    const colonInFile = v({ ruleId: 'a/one', file: 'weird:1:a/two', line: 3 });
    const plainFile = v({ ruleId: 'a/one', file: 'weird', line: 1 });

    expect(violationDigest([colonInFile])).not.toBe(
      violationDigest([plainFile]),
    );
  });

  it('distinguishes a missing line from a line that is present', () => {
    expect(violationDigest([v({ ruleId: 'a/one', file: 'a.ts' })])).not.toBe(
      violationDigest([v({ ruleId: 'a/one', file: 'a.ts', line: 1 })]),
    );
  });
});

describe('violationKeys', () => {
  it('is the digest, split — one entry per violation, sorted', () => {
    const violations = [
      v({ ruleId: 'b/two', file: 'src/b.ts', line: 2 }),
      v({ ruleId: 'a/one', file: 'src/a.ts', line: 1 }),
    ];
    // One definition of identity, used two ways: the digest answers "did
    // anything change?", the key list answers "what exactly changed?". They
    // must not be able to disagree.
    expect(violationKeys(violations).join('|')).toBe(
      violationDigest(violations),
    );
    expect(violationKeys(violations)).toHaveLength(2);
  });

  it('keeps duplicates, so resolving one of two identical findings shows', () => {
    const twice = [v({ ruleId: 'a/one' }), v({ ruleId: 'a/one' })];
    expect(violationKeys(twice)).toHaveLength(2);
  });
});

describe('violationDelta', () => {
  it('reports nothing introduced or resolved when the set is unchanged', () => {
    const keys = violationKeys([v({ ruleId: 'a/one', file: 'src/a.ts' })]);
    expect(violationDelta(keys, keys)).toEqual({
      introduced: [],
      resolved: [],
    });
  });

  it('separates what the attempt added from what it removed', () => {
    const before = violationKeys([
      v({ ruleId: 'a/one', file: 'src/a.ts' }),
      v({ ruleId: 'b/two', file: 'src/b.ts' }),
    ]);
    const after = violationKeys([
      v({ ruleId: 'a/one', file: 'src/a.ts' }),
      v({ ruleId: 'c/three', file: 'src/c.ts' }),
    ]);
    const delta = violationDelta(before, after);
    expect(delta.introduced).toEqual(
      violationKeys([v({ ruleId: 'c/three', file: 'src/c.ts' })]),
    );
    expect(delta.resolved).toEqual(
      violationKeys([v({ ruleId: 'b/two', file: 'src/b.ts' })]),
    );
  });

  it('counts multiplicity, not membership', () => {
    // Three identical findings became one: two were resolved, and a
    // set-based delta would report none.
    const one = v({ ruleId: 'a/one', file: 'src/a.ts', line: 3 });
    const delta = violationDelta(
      violationKeys([one, one, one]),
      violationKeys([one]),
    );
    expect(delta.resolved).toHaveLength(2);
    expect(delta.introduced).toEqual([]);
  });
});

describe('forgiveAttempt', () => {
  it('counts a forgiven attempt without spending the budget', () => {
    const forgiven = forgiveAttempt(incrementAttempt(createSession()));
    expect(forgiven.attempts).toBe(1);
    expect(forgiven.forgivenAttempts).toBe(1);
  });

  it('is cleared by resetAttempts, so each fix loop gets its own allowance', () => {
    const forgiven = forgiveAttempt(createSession());
    expect(resetAttempts(forgiven).forgivenAttempts).toBe(0);
  });

  it('accumulates across repeated forgiven attempts in the same fix loop', () => {
    // A non-zero starting count is the case that distinguishes `?? 0`
    // (carry the existing count forward) from a mutant that discards it
    // whenever the count is already truthy -- from 0 both read the same.
    const forgiven = forgiveAttempt(forgiveAttempt(createSession()));
    expect(forgiven.forgivenAttempts).toBe(2);
  });
});

describe('unchargedBlocks (#348)', () => {
  it('is cleared by resetAttempts, so each fix loop gets its own allowance', () => {
    const session = { ...createSession(), attempts: 2, unchargedBlocks: 2 };
    expect(resetAttempts(session).unchargedBlocks).toBe(0);
  });
});

describe('violationFiles', () => {
  it('is the sorted, de-duplicated set of files the violations name', () => {
    expect(
      violationFiles([
        v({ ruleId: 'a', file: 'src/b.ts' }),
        v({ ruleId: 'b', file: 'src/a.ts' }),
        v({ ruleId: 'c', file: 'src/b.ts' }),
      ]),
    ).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('drops violations naming no file, which claim nothing', () => {
    expect(
      violationFiles([v({ ruleId: 'a' }), { ...v({ ruleId: 'b' }), file: '' }]),
    ).toEqual(['src/foo.ts']);
  });
});

function lease(partial: Partial<FixerLease> = {}): FixerLease {
  return {
    owner: 'commit:sid-commit',
    manifestPath: '.guardrails/state/sid-commit.last.json',
    fixerAgent: 'guardrail-fixer',
    files: ['src/a.ts', 'src/b.ts'],
    grantedAt: 1000,
    deferrals: 0,
    ...partial,
  };
}

describe('isFixerLease', () => {
  it('accepts a well-formed lease', () => {
    expect(isFixerLease(lease())).toBe(true);
  });

  it('accepts a lease carrying a fixer heartbeat', () => {
    expect(isFixerLease(lease({ lastSeenAt: 2000 }))).toBe(true);
  });

  it('accepts a lease whose fixer reported', () => {
    expect(isFixerLease(lease({ lastSeenAt: 2000, isReported: true }))).toBe(
      true,
    );
  });

  it('accepts a lease the commit rung waited on', () => {
    expect(isFixerLease(lease({ lastSeenAt: 2000, waitedAt: 2500 }))).toBe(
      true,
    );
  });

  it.each([
    ['a non-record', 'nope'],
    ['a non-string owner', { ...lease(), owner: 1 }],
    ['an absent manifestPath', { ...lease(), manifestPath: undefined }],
    ['a null fixerAgent', { ...lease(), fixerAgent: null }],
    ['a non-array file set', { ...lease(), files: 'src/a.ts' }],
    ['a non-string file entry', { ...lease(), files: ['src/a.ts', 7] }],
    ['a malformed agent ID', { ...lease(), activeAgents: ['worker', 42] }],
    ['a non-numeric grantedAt', { ...lease(), grantedAt: '1000' }],
    ['a non-numeric deferrals', { ...lease(), deferrals: '0' }],
    ['a non-numeric lastSeenAt', { ...lease(), lastSeenAt: '1000' }],
    ['a non-boolean isReported', { ...lease(), isReported: 'true' }],
    ['a non-numeric waitedAt', { ...lease(), waitedAt: '2500' }],
  ])('rejects %s', (_label, value) => {
    expect(isFixerLease(value)).toBe(false);
  });
});

describe('findLeaseOverlap', () => {
  const now = 1000;

  it('finds nothing when no lease is held', () => {
    expect(findLeaseOverlap([], 'stop:sid', ['src/a.ts'], now)).toBeUndefined();
  });

  it('finds nothing in the observing gate own lease', () => {
    // The same-manifest case is already covered by the unchanged-digest
    // guard; a lease must never make a gate wait for its own fixer.
    expect(
      findLeaseOverlap(
        [lease({ owner: 'stop:sid' })],
        'stop:sid',
        ['src/a.ts'],
        now,
      ),
    ).toBeUndefined();
  });

  it('finds nothing when the file sets are disjoint', () => {
    expect(
      findLeaseOverlap([lease()], 'stop:sid', ['src/z.ts'], now),
    ).toBeUndefined();
  });

  it('reports the sorted intersection with the holder manifest and fixer', () => {
    const overlap = findLeaseOverlap(
      [lease({ fixerAgent: 'guardrail-fixer-thorough' })],
      'stop:sid',
      ['src/b.ts', 'src/a.ts', 'src/z.ts'],
      now,
    );
    expect(overlap).toEqual({
      owner: 'commit:sid-commit',
      manifestPath: '.guardrails/state/sid-commit.last.json',
      fixerAgent: 'guardrail-fixer-thorough',
      files: ['src/a.ts', 'src/b.ts'],
    });
  });

  it('ignores a lease older than the TTL, so a dead fixer cannot deadlock the loop', () => {
    // Pinned to the literal, not the constant: every assertion below is written
    // in terms of LEASE_TTL_MS, so an arithmetic mutant that shrinks the TTL to
    // milliseconds would survive all of them without this line.
    expect(LEASE_TTL_MS).toBe(30 * 60 * 1000);
    expect(
      findLeaseOverlap(
        [lease({ grantedAt: 0 })],
        'stop:sid',
        ['src/a.ts'],
        LEASE_TTL_MS + 1,
      ),
    ).toBeUndefined();
  });

  it('ignores a lease already waited on, so the wait is one round trip', () => {
    // The literal 1 rather than the constant, deliberately: asserting with
    // `MAX_LEASE_DEFERRALS` would pass for any ceiling, which is exactly the
    // mutant this has to kill.
    expect(MAX_LEASE_DEFERRALS).toBe(1);
    expect(
      findLeaseOverlap(
        [lease({ deferrals: 1 })],
        'stop:sid',
        ['src/a.ts'],
        now,
      ),
    ).toBeUndefined();
  });

  it('keeps honouring a waited-on lease while its fixer is seen working', () => {
    // The one-wait bound exists for a fixer that DIED. A fixer whose tool
    // calls are still arriving is not dead, and giving up on it is what
    // invites a second fixer into the same files.
    expect(
      findLeaseOverlap(
        [lease({ deferrals: 3, lastSeenAt: now - FIXER_IDLE_MS + 1 })],
        'stop:sid',
        ['src/a.ts'],
        now,
      )?.owner,
    ).toBe('commit:sid-commit');
  });

  it('falls back to the one-wait bound once the fixer has gone quiet', () => {
    // Pinned to the literal for the same reason as the TTL above.
    expect(FIXER_IDLE_MS).toBe(5 * 60 * 1000);
    expect(
      findLeaseOverlap(
        [lease({ deferrals: 1, lastSeenAt: now - FIXER_IDLE_MS })],
        'stop:sid',
        ['src/a.ts'],
        now,
      ),
    ).toBeUndefined();
  });

  it('stops waiting on a lease whose fixer reported (decision 22)', () => {
    // The fixer ran its fixer-check line and reported: a Stop waiting on it
    // has nothing left to wait for, however recent its last tool call.
    expect(
      findLeaseOverlap(
        [lease({ deferrals: 1, lastSeenAt: now, isReported: true })],
        'stop:sid',
        ['src/a.ts'],
        now,
      ),
    ).toBeUndefined();
  });

  it('lets a heartbeat extend the wait but never past the TTL', () => {
    expect(
      findLeaseOverlap(
        [lease({ grantedAt: 0, deferrals: 1, lastSeenAt: LEASE_TTL_MS })],
        'stop:sid',
        ['src/a.ts'],
        LEASE_TTL_MS + 1,
      ),
    ).toBeUndefined();
  });

  it('picks the lease with the largest intersection', () => {
    const overlap = findLeaseOverlap(
      [
        lease({
          owner: 'commit:one',
          manifestPath: 'one.json',
          files: ['src/a.ts'],
        }),
        lease({
          owner: 'commit:two',
          manifestPath: 'two.json',
          files: ['src/a.ts', 'src/b.ts'],
        }),
      ],
      'stop:sid',
      ['src/a.ts', 'src/b.ts'],
      now,
    );
    expect(overlap?.manifestPath).toBe('two.json');
  });

  it('breaks ties on the manifest path, so the message is deterministic', () => {
    const overlap = findLeaseOverlap(
      [
        lease({
          owner: 'commit:two',
          manifestPath: 'two.json',
          files: ['src/a.ts'],
        }),
        lease({
          owner: 'commit:one',
          manifestPath: 'one.json',
          files: ['src/a.ts'],
        }),
      ],
      'stop:sid',
      ['src/a.ts'],
      now,
    );
    expect(overlap?.manifestPath).toBe('one.json');
  });
});

describe('isFixerSeenWorking', () => {
  it('is true for a fixer seen within the idle limit', () => {
    expect(isFixerSeenWorking(lease({ lastSeenAt: 5000 }), 5001)).toBe(true);
  });

  it('is false for a fixer that reported, however recently seen (decision 22)', () => {
    expect(
      isFixerSeenWorking(lease({ lastSeenAt: 5000, isReported: true }), 5001),
    ).toBe(false);
  });

  it('reads a cleared report as working', () => {
    expect(
      isFixerSeenWorking(lease({ lastSeenAt: 5000, isReported: false }), 5001),
    ).toBe(true);
  });
});

describe('isWaitHonoured', () => {
  it('honours a first wait on a fixer seen working', () => {
    expect(isWaitHonoured(lease({ lastSeenAt: 5000 }), 5001)).toBe(true);
  });

  it('does not honour a second wait with no heartbeat since the first', () => {
    // One wait per fresh sighting (decision 30): without a tool call since
    // the last wait there is no new evidence the fixer is alive.
    const [waited] = withWait(
      [lease({ lastSeenAt: 5000 })],
      'commit:sid-commit',
      5001,
    );
    expect(waited && isWaitHonoured(waited, 5002)).toBe(false);
  });

  it('does not honour a wait stamped in the same millisecond as the sighting', () => {
    expect(
      isWaitHonoured(lease({ lastSeenAt: 5000, waitedAt: 5000 }), 5001),
    ).toBe(false);
  });

  it('honours a wait again once a heartbeat inside the throttle restamps the lease', () => {
    const waited = lease({
      owner: 'stop:sid',
      lastSeenAt: 5000,
      waitedAt: 5001,
    });
    const next = withHeartbeat([waited], 'sid', 5002)[0];
    expect(next?.lastSeenAt).toBe(5002);
    expect(next && isWaitHonoured(next, 5003)).toBe(true);
  });

  it('does not honour a lease whose fixer reported', () => {
    expect(
      isWaitHonoured(lease({ lastSeenAt: 5000, isReported: true }), 5001),
    ).toBe(false);
  });

  it('does not honour a lease whose fixer went quiet', () => {
    expect(
      isWaitHonoured(lease({ lastSeenAt: 5000 }), 5000 + FIXER_IDLE_MS),
    ).toBe(false);
  });

  it('does not honour an expired lease, however recent its heartbeat', () => {
    // The wait never outlives LEASE_TTL_MS after the block that granted the
    // lease (decision 30).
    expect(
      isWaitHonoured(
        lease({ grantedAt: 0, lastSeenAt: LEASE_TTL_MS }),
        LEASE_TTL_MS + 1,
      ),
    ).toBe(false);
  });

  it('honours a lease without waitedAt, as written before it existed', () => {
    const stored: unknown = lease({ lastSeenAt: 5000 });
    expect(stored).not.toHaveProperty('waitedAt');
    expect(isFixerLease(stored) && isWaitHonoured(stored, 5001)).toBe(true);
  });
});

describe('findHonouredWait', () => {
  it('finds a lease of this session, on either rung, that honours a wait', () => {
    const stop = lease({ owner: 'stop:sid', lastSeenAt: 5000 });
    expect(
      findHonouredWait(
        [lease({ owner: 'commit:sid-commit' }), stop],
        'sid',
        5001,
      ),
    ).toBe(stop);
  });

  it('finds no lease of another session, however recently seen', () => {
    expect(
      findHonouredWait(
        [
          lease({ owner: 'stop:other', lastSeenAt: 5000 }),
          lease({ owner: 'commit:sid2-commit', lastSeenAt: 5000 }),
        ],
        'sid',
        5001,
      ),
    ).toBeUndefined();
  });

  it('finds a lease waited on before, once its fixer is seen again', () => {
    const seen = lease({ lastSeenAt: 5000, waitedAt: 4000, deferrals: 1 });
    expect(findHonouredWait([seen], 'sid', 5001)).toBe(seen);
  });
});

describe('findFixerInFlight', () => {
  it('finds a lease of this session, on either rung, whose fixer is seen working', () => {
    const stop = lease({ owner: 'stop:sid', lastSeenAt: 5000 });
    expect(
      findFixerInFlight(
        [lease({ owner: 'commit:sid-commit' }), stop],
        'sid',
        5001,
      ),
    ).toBe(stop);
  });

  it('still finds it after a wait with no sighting since (the Stop the wait asked for)', () => {
    const waited = lease({ lastSeenAt: 5000, waitedAt: 5000 });
    expect(findFixerInFlight([waited], 'sid', 5001)).toBe(waited);
  });

  it('finds no lease of another session, however recently seen', () => {
    expect(
      findFixerInFlight(
        [lease({ owner: 'stop:other', lastSeenAt: 5000 })],
        'sid',
        5001,
      ),
    ).toBeUndefined();
  });

  it('finds no lease past its TTL, however recently seen', () => {
    // Neither stand-down refreshes `grantedAt`, so the TTL bounds them both.
    const now = 1000 + LEASE_TTL_MS;
    expect(
      findFixerInFlight([lease({ lastSeenAt: now - 1 })], 'sid', now),
    ).toBeUndefined();
  });

  it('finds no lease whose fixer has reported', () => {
    expect(
      findFixerInFlight(
        [lease({ lastSeenAt: 5000, isReported: true })],
        'sid',
        5001,
      ),
    ).toBeUndefined();
  });
});

describe('waitedLeases', () => {
  it('lists the leases of this session a wait was given on', () => {
    const waited = lease({ owner: 'stop:sid', waitedAt: 4000 });
    expect(
      waitedLeases(
        [
          lease(),
          waited,
          lease({ owner: 'commit:other-commit', waitedAt: 4000 }),
        ],
        'sid',
      ),
    ).toEqual([waited]);
  });
});

describe('leaseManifestId', () => {
  it('is the owner after its rung', () => {
    expect(leaseManifestId(lease())).toBe('sid-commit');
    expect(leaseManifestId(lease({ owner: 'stop:a:b' }))).toBe('a:b');
  });
});

describe('lease transforms', () => {
  it('pruneLeases drops expired entries and keeps live ones', () => {
    const live = lease({ owner: 'commit:live', grantedAt: LEASE_TTL_MS });
    // Exactly the TTL old, which pins the boundary: a lease that has reached
    // its age is expired, so `>=` cannot be relaxed to `>` unnoticed.
    const dead = lease({ owner: 'commit:dead', grantedAt: 1 });
    expect(pruneLeases([live, dead], LEASE_TTL_MS + 1)).toEqual([live]);
  });

  it('withLease replaces the owner entry rather than appending a second', () => {
    const other = lease({ owner: 'stop:other' });
    const next = withLease([lease(), other], lease({ grantedAt: 9000 }));
    expect(next).toHaveLength(2);
    expect(
      next.find((entry) => entry.owner === 'commit:sid-commit')?.grantedAt,
    ).toBe(9000);
    expect(next).toContainEqual(other);
  });

  it('withLease appends when the owner holds nothing yet', () => {
    const other = lease({ owner: 'stop:other' });
    expect(withLease([other], lease())).toEqual([other, lease()]);
  });

  it('withoutLease drops only the named owner entry', () => {
    const other = lease({ owner: 'stop:other' });
    expect(withoutLease([lease(), other], 'commit:sid-commit')).toEqual([
      other,
    ]);
  });

  it('withHeartbeat stamps every lease the session owns, on either rung', () => {
    const next = withHeartbeat(
      [
        lease({ owner: 'stop:sid' }),
        lease({ owner: 'commit:sid-commit' }),
        lease({ owner: 'commit:sid2-commit' }),
        lease({ owner: 'stop:other' }),
      ],
      'sid',
      5000,
    );
    expect(next.map((entry) => [entry.owner, entry.lastSeenAt])).toEqual([
      ['stop:sid', 5000],
      ['commit:sid-commit', 5000],
      ['commit:sid2-commit', undefined],
      ['stop:other', undefined],
    ]);
  });

  it('withHeartbeat leaves a recent stamp alone, so a busy fixer is not a write per call', () => {
    const recent = lease({ owner: 'stop:sid', lastSeenAt: 5000 });
    const leases = [recent];
    expect(FIXER_HEARTBEAT_REFRESH_MS).toBe(30 * 1000);
    expect(
      withHeartbeat(leases, 'sid', 5000 + FIXER_HEARTBEAT_REFRESH_MS - 1)[0],
    ).toBe(recent);
    expect(
      withHeartbeat(leases, 'sid', 5000 + FIXER_HEARTBEAT_REFRESH_MS)[0]
        ?.lastSeenAt,
    ).toBe(5000 + FIXER_HEARTBEAT_REFRESH_MS);
  });

  it('withAddedFiles adds created files to every lease the session owns (#287)', () => {
    const next = withAddedFiles(
      [
        lease({ owner: 'commit:sid-commit', files: ['src/b.ts'] }),
        lease({ owner: 'stop:sid', files: ['src/z.ts'] }),
        lease({ owner: 'commit:sid2-commit' }),
      ],
      'sid',
      ['src/shared.ts', 'src/b.ts'],
    );
    expect(next.map((entry) => entry.files)).toEqual([
      ['src/b.ts', 'src/shared.ts'],
      ['src/b.ts', 'src/shared.ts', 'src/z.ts'],
      ['src/a.ts', 'src/b.ts'],
    ]);
  });

  it('withAddedFiles keeps a lease that already holds the files as the same object', () => {
    const held = lease({ owner: 'stop:sid' });
    expect(withAddedFiles([held], 'sid', ['src/a.ts'])[0]).toBe(held);
  });

  it('withReport marks every lease the session owns reported, and no other', () => {
    const next = withReport(
      [
        lease({ owner: 'stop:sid', lastSeenAt: 5000 }),
        lease({ owner: 'commit:sid-commit' }),
        lease({ owner: 'commit:sid2-commit' }),
        lease({ owner: 'stop:other' }),
      ],
      'sid',
    );
    expect(next.map((entry) => [entry.owner, entry.isReported])).toEqual([
      ['stop:sid', true],
      ['commit:sid-commit', true],
      ['commit:sid2-commit', undefined],
      ['stop:other', undefined],
    ]);
    expect(next[0]?.lastSeenAt).toBe(5000);
  });

  it('withHeartbeat clears a report at once, inside the refresh window (decision 22)', () => {
    // A fixer that reports and then edits again is working again, and the
    // throttle must not hide that for the next 30 seconds.
    const reported = lease({
      owner: 'stop:sid',
      lastSeenAt: 5000,
      isReported: true,
    });
    const next = withHeartbeat([reported], 'sid', 5001)[0];
    expect(next).toEqual({ ...reported, lastSeenAt: 5001, isReported: false });
    expect(next && isFixerSeenWorking(next, 5001)).toBe(true);
  });

  it('withWait stamps only the named owner, and leaves its heartbeat alone', () => {
    const other = lease({ owner: 'stop:other', lastSeenAt: 4000 });
    const next = withWait(
      [lease({ lastSeenAt: 4000 }), other],
      'commit:sid-commit',
      5000,
    );
    expect(next).toEqual([lease({ lastSeenAt: 4000, waitedAt: 5000 }), other]);
    expect(next[1]).toBe(other);
  });

  it('withoutWait clears only the named owner’s wait', () => {
    const other = lease({ owner: 'stop:other', waitedAt: 4000 });
    const next = withoutWait(
      [lease({ lastSeenAt: 4000, waitedAt: 5000 }), other],
      'commit:sid-commit',
    );
    expect(next).toEqual([lease({ lastSeenAt: 4000 }), other]);
    expect(next[0]).not.toHaveProperty('waitedAt');
    expect(next[1]).toBe(other);
  });

  it('withHeartbeat keeps the throttle when the wait is older than the sighting', () => {
    const seen = lease({ owner: 'stop:sid', lastSeenAt: 5000, waitedAt: 4999 });
    expect(withHeartbeat([seen], 'sid', 5001)[0]).toBe(seen);
  });

  it('withHeartbeat restamps a wait given in the same millisecond as the sighting', () => {
    const seen = lease({ owner: 'stop:sid', lastSeenAt: 5000, waitedAt: 5000 });
    expect(withHeartbeat([seen], 'sid', 5001)[0]?.lastSeenAt).toBe(5001);
  });

  it('withDeferral counts the wait against the lease that was waited on', () => {
    const other = lease({ owner: 'stop:other' });
    const next = withDeferral([lease(), other], 'commit:sid-commit');
    expect(
      next.find((entry) => entry.owner === 'commit:sid-commit')?.deferrals,
    ).toBe(1);
    expect(next.find((entry) => entry.owner === 'stop:other')?.deferrals).toBe(
      0,
    );
  });
});
