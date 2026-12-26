import { describe, expect, it } from 'vitest';

import {
  decideGate,
  leaseWaitNote,
  loopAdditionsNote,
  structuralHandBackPointer,
  type GateConfig,
  type GateDecision,
} from '../src/gate-decision.js';
import {
  createSession,
  type LeaseOverlap,
  violationDigest,
  violationKeys,
} from '../src/state.js';
import { recurrenceKey, type Violation } from '../src/violation.js';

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

const config: GateConfig = {
  maxAttempts: 3,
  recurThreshold: 3,
  graduationThreshold: 3,
  fastFixer: 'guardrail-fixer',
  thoroughFixer: 'guardrail-fixer-thorough',
};

// The path `state-store.ts` actually writes. The old fixture used
// `.claude/state/guardrails/...`, the same stale location #39 found in
// docs/live-loop-verification.md -- a fixture is documentation too.
const manifestPath = '.guardrails/state/sid.last.json';

/**
The sentence a spawn pointer appends for `manifestPath` (#287).
*/
const CHECK_NOTE =
  ' To check its own edit the fixer may run exactly this and nothing else; ' +
  'pass it on with the path: ' +
  '`npx --no-install guardrails-core fixer-check .guardrails/state/sid.last.json`';

function input(overrides: Partial<Parameters<typeof decideGate>[0]> = {}) {
  return {
    violations: [v({ ruleId: 'no-console' })],
    session: createSession(),
    recurrence: {},
    manifestPath,
    config,
    ...overrides,
  };
}

describe('decideGate — clean', () => {
  it('retains the session on a setup escalation and releases its retry', () => {
    const session = { ...createSession(), attempts: 2 };
    const initial = input({
      session,
      violations: [v({ ruleId: 'guardrails/tsc-unchecked' })],
    });
    const first = decideGate(initial);
    expect(first.nextSession).toEqual({ ...session, escalated: true });
    expect(
      decideGate({ ...initial, session: first.nextSession, isRetry: true })
        .outcome,
    ).toBe('release');
  });

  it('does not block and resets the attempt counter when there are no errors', () => {
    const decision = decideGate(
      input({
        violations: [v({ ruleId: 'x', severity: 'warn' })],
        session: { attempts: 2, ruleCounts: {}, corrected: [] },
      }),
    );
    expect(decision.outcome).toBe('clean');
    expect(decision.block).toBe(false);
    expect(decision.nextSession.attempts).toBe(0);
    expect(decision.nextSession.escalated).toBe(false);
  });
});

describe('decideGate — delegate', () => {
  it('blocks with a terse pointer that forbids reading the manifest', () => {
    const decision = decideGate(input());
    expect(decision.outcome).toBe('delegate');
    expect(decision.block).toBe(true);
    expect(decision.fixerAgent).toBe('guardrail-fixer');
    expect(decision.message).toContain(manifestPath);
    expect(decision.message).toContain('Do NOT read');
    expect(decision.message).toContain('guardrail-fixer');
    expect(decision.additionalContext).toBeUndefined();
  });

  it('tallies rule-keys and bumps the attempt counter', () => {
    const decision = decideGate(input());
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.nextSession.ruleCounts).toEqual({ 'no-console': 1 });
  });

  it('names the thorough fixer on the final attempt', () => {
    const decision = decideGate(
      input({ session: { attempts: 2, ruleCounts: {}, corrected: [] } }),
    );
    // attempts becomes 3 === maxAttempts → last delegation.
    expect(decision.fixerAgent).toBe('guardrail-fixer-thorough');
  });

  it('routes a loose-class violation to the thorough fixer from attempt 1', () => {
    const decision = decideGate(
      input({
        violations: [
          v({ ruleId: 'ordinary' }),
          v({ ruleId: 'arch/layer-access' }),
        ],
        config: {
          ...config,
          isLoose: (violation) => violation.ruleId.startsWith('arch/'),
        },
      }),
    );
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.fixerAgent).toBe('guardrail-fixer-thorough');
  });
});

/**
A host offered the refactorer, as Claude Code is (#287).
*/
const refactoring: GateConfig = {
  ...config,
  structuralFixer: 'guardrail-refactorer',
};

/**
Two copies of one block: a structural finding pair.
*/
const clones = [
  v({ ruleId: 'fallow/code-duplication', file: 'src/a.ts', line: 3 }),
  v({ ruleId: 'fallow/code-duplication', file: 'src/b.ts', line: 3 }),
];

/**
The manifest at `manifestPath`, named absolutely, as the gate passes it.
*/
const MANIFEST_FILE =
  '/repo/.claude/worktrees/lane/.guardrails/state/sid.last.json';

describe('decideGate — the refactorer’s check line (#287, decision 11)', () => {
  it('names the manifest by its absolute path, which runs from any checkout', () => {
    const decision = decideGate(
      input({
        violations: clones,
        config: refactoring,
        manifestFile: MANIFEST_FILE,
      }),
    );
    expect(decision.fixerAgent).toBe('guardrail-refactorer');
    expect(decision.message).toBe(
      `2 guardrail violation(s) written to ${manifestPath}. Do NOT read it. ` +
        'Spawn the guardrail-refactorer subagent and give it that path to ' +
        'fix. Then try to stop again. To check its own edit the fixer may ' +
        'run exactly this and nothing else; pass it on with the path: ' +
        `\`npx --no-install guardrails-core fixer-check ${MANIFEST_FILE}\``,
    );
  });

  it('keeps the relative line for a fixer that is not the refactorer', () => {
    const decision = decideGate(input({ manifestFile: MANIFEST_FILE }));
    expect(decision.message).toBe(
      `1 guardrail violation(s) written to ${manifestPath}. Do NOT read it. ` +
        'Spawn the guardrail-fixer subagent and give it that path to fix. ' +
        `Then try to stop again.${CHECK_NOTE}`,
    );
  });
});

/**
The pointer once added that a new module was the main agent's to create:
the fixer, locked to the manifest's files, put shared code inside one copy.
The refactorer's add-only grant (#287, PR 3b) lets it create the module, so
a spawn pointer ends at its check line.
*/
describe('decideGate — a manifest with duplication findings', () => {
  const duplicated = clones;

  it('says nothing about who extracts: the refactorer may create the module', () => {
    const decision = decideGate(
      input({ violations: duplicated, config: refactoring }),
    );
    expect(decision.message).toBe(
      `2 guardrail violation(s) written to ${manifestPath}. Do NOT read it. ` +
        'Spawn the guardrail-refactorer subagent and give it that path to ' +
        `fix. Then try to stop again.${CHECK_NOTE}`,
    );
  });

  it('adds nothing to a manifest with no duplication in it', () => {
    const decision = decideGate(input());
    expect(decision.message).toBe(
      `1 guardrail violation(s) written to ${manifestPath}. Do NOT read it. ` +
        'Spawn the guardrail-fixer subagent and give it that path to fix. ' +
        `Then try to stop again.${CHECK_NOTE}`,
    );
  });

  it('ends a regression pointer at the check line too', () => {
    const before = clones.slice(0, 1);
    const decision = decideGate(
      input({
        violations: duplicated,
        config: refactoring,
        structuralLoop: {
          digest: violationDigest(before),
          isHandedBack: false,
        },
        isRetry: true,
        session: {
          attempts: 1,
          ruleCounts: {},
          corrected: [],
          lastViolationDigest: violationDigest(before),
          lastViolationKeys: violationKeys(before),
        },
      }),
    );
    expect(decision.message).toContain('its own regression');
    expect(
      decision.message.endsWith(`Then try to stop again.${CHECK_NOTE}`),
    ).toBe(true);
  });

  it('adds nothing to a pointer that says to wait for the fixer already running', () => {
    const decision = decideGate(
      input({
        violations: duplicated,
        config: refactoring,
        structuralLoop: {
          digest: violationDigest(duplicated),
          isHandedBack: false,
        },
        isRetry: true,
        session: {
          attempts: 1,
          ruleCounts: {},
          corrected: [],
          lastViolationDigest: violationDigest(duplicated),
          lastViolationKeys: violationKeys(duplicated),
        },
      }),
    );
    expect(decision.message).toContain('UNCHANGED since the last block');
    expect(decision.message).not.toContain('duplication findings');
  });

  it("adds nothing to a pointer that says to wait for another rung's fixer", () => {
    const decision = decideGate(
      input({
        violations: duplicated,
        config: refactoring,
        leaseOverlap: {
          owner: 'commit:sid-commit',
          manifestPath: '.guardrails/state/sid-commit.last.json',
          fixerAgent: 'guardrail-fixer',
          files: ['src/a.ts'],
        },
      }),
    );
    expect(decision.message).toContain('do NOT spawn a fixer yet');
    expect(decision.message).not.toContain('duplication findings');
  });
});

describe('decideGate — escalate', () => {
  it('hands the main agent an aggregate and the manifest path past MAX', () => {
    const decision = decideGate(
      input({
        violations: [v({ ruleId: 'no-console', file: 'src/a.ts', line: 9 })],
        session: { attempts: 3, ruleCounts: {}, corrected: [] },
      }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.block).toBe(true);
    expect(decision.fixerAgent).toBeUndefined();
    expect(decision.additionalContext).toBeUndefined();
    // The escalation arms a terminal release instead of restarting forever.
    expect(decision.nextSession.attempts).toBe(0);
    expect(decision.nextSession.escalated).toBe(true);
    // No fixer is in flight on this path, so the caveat block must be entirely
    // absent -- not just missing its "may still be running" phrase. Pins the
    // exact rendering so an empty-array regression (e.g. a stray placeholder
    // line) is caught even though it wouldn't match that phrase.
    expect(decision.message).toBe(
      '1 violation(s) survived the fix loop across 1 file(s): ' +
        'no-console ×1. Read the manifest at ' +
        `${manifestPath} and resolve them directly — a spent fix loop is the ` +
        'one point at which reading it is correct. Prefer the smallest ' +
        'targeted edit that resolves each one.',
    );
  });

  /**
  #80: the escalation used to enumerate every violation inline, so the one
  message the design cannot afford to be verbose in — it fires only after
  BOTH fixer tiers are spent, i.e. on the hardest and therefore longest
  manifests — was the only one that was. Observed at 17 violations dumped
  into the main thread in one live case.
  
  The aggregate is strictly less context and strictly more useful: the
  manifest it points at holds the per-violation detail the summary elides,
  and reading it HERE is correct, because no fixer is left to read it.
  */
  it('does not enumerate the violations it is escalating', () => {
    const decision = decideGate(
      input({
        violations: [
          v({ ruleId: 'stryker/survived', file: 'src/a.ts', line: 9 }),
          v({ ruleId: 'stryker/survived', file: 'src/b.ts', line: 4 }),
          v({ ruleId: 'stryker/survived', file: 'src/b.ts', line: 7 }),
          v({ ruleId: 'no-console', file: 'src/c.ts', line: 1 }),
        ],
        session: { attempts: 3, ruleCounts: {}, corrected: [] },
      }),
    );
    expect(decision.message).not.toContain('src/a.ts');
    expect(decision.message).not.toContain('boom');
    // Counts by rule, most frequent first, so the main agent knows the shape
    // of the work before it opens the manifest.
    expect(decision.message).toContain(
      '4 violation(s) survived the fix loop across 3 file(s): ' +
        'stryker/survived ×3, no-console ×1.',
    );
    expect(decision.message).toContain(manifestPath);
  });

  it('stops naming rules past a bound, so the aggregate stays bounded', () => {
    const decision = decideGate(
      input({
        violations: ['a', 'b', 'c', 'd', 'e', 'f'].map((ruleId) =>
          v({ ruleId, file: `src/${ruleId}.ts` }),
        ),
        session: { attempts: 3, ruleCounts: {}, corrected: [] },
      }),
    );
    expect(decision.message).toContain(
      'a ×1, b ×1, c ×1, d ×1, +2 more rule(s).',
    );
    expect(decision.message).not.toContain('e ×1');
  });

  /**
  The bound test above happens to push rule-ids in already-sorted order (all
  counts equal to 1, so the tie-break — alphabetical — coincides with the
  insertion order), which cannot distinguish a real frequency sort from a
  no-op. This case sets the counts so that the FIRST-seen rule-id ('A') has
  the LOWEST count: a correct descending sort must move it to the end, so
  this fails under a comparator that leaves the input order unchanged
  (whether from an emptied comparator body, a conditional collapsed to
  `false`, or an arithmetic flip that never satisfies "should swap").
  */
  it('reorders by frequency even when the first-seen rule is least frequent', () => {
    const decision = decideGate(
      input({
        violations: [
          v({ ruleId: 'A', file: 'src/a.ts' }),
          v({ ruleId: 'B', file: 'src/b1.ts' }),
          v({ ruleId: 'B', file: 'src/b2.ts' }),
          v({ ruleId: 'B', file: 'src/b3.ts' }),
          v({ ruleId: 'C', file: 'src/c1.ts' }),
          v({ ruleId: 'C', file: 'src/c2.ts' }),
        ],
        session: { attempts: 3, ruleCounts: {}, corrected: [] },
      }),
    );
    expect(decision.message).toContain('B ×3, C ×2, A ×1');
  });

  /**
  The tie-break half of the comparator (`byCount === 0 ? alphabetical :
  byCount`) is a separate mutation target from the descending-frequency
  half exercised above. A `ConditionalExpression` mutant that forces the
  ternary's CONDITION to `false` always falls through to the `byCount`
  branch — which is what the real condition also returns whenever counts
  differ, so a test with no ties cannot see it. It only shows up on a real
  tie: the mutant then returns `byCount`, which is `0` ("equal") for a tie,
  leaving the pair in insertion order instead of sorting it alphabetically.
  The bound test above ties every rule-id, but its insertion order is
  already alphabetical, so it can't distinguish the two either (see its
  comment). This test puts the alphabetically-LATER rule-id first so
  insertion order and alphabetical order disagree.
  */
  it('breaks a tie alphabetically rather than leaving insertion order', () => {
    const decision = decideGate(
      input({
        violations: [
          v({ ruleId: 'zebra', file: 'src/z.ts' }),
          v({ ruleId: 'apple', file: 'src/a.ts' }),
        ],
        session: { attempts: 3, ruleCounts: {}, corrected: [] },
      }),
    );
    expect(decision.message).toContain('apple ×1, zebra ×1');
  });

  /**
  Escalation hands the violations to the MAIN agent to edit directly. When it
  fires on a retry whose manifest is unchanged, the fixer from the previous
  attempt has not reported yet — so the agent is being told to edit files a
  subagent is still editing.
  
  Observed live: the main agent followed the instruction, its edit raced the
  fixer's, and it survived only because the stale text no longer matched.
  The `delegate` path already guards this case (`unchangedPointer`); this is
  the same signal, on the exit that lacked it.
  
  The escalation itself is NOT withheld. An unchanged digest cannot
  distinguish "fixer still running" from "fixer finished and achieved
  nothing", so waiting for a change that may never come would trade a race
  for a hang. The budget is spent either way; what changes is that the agent
  is told to let the in-flight fixer land first.
  */
  it('warns that a fixer may still be running when the manifest is unchanged', () => {
    const violations = [v({ ruleId: 'no-console', file: 'src/a.ts', line: 9 })];
    const decision = decideGate(
      input({
        violations,
        isRetry: true,
        session: {
          attempts: 3,
          ruleCounts: {},
          corrected: [],
          lastViolationDigest: violationDigest(violations),
        },
      }),
    );
    expect(decision.outcome).toBe('escalate');
    // The pointer is still there — the agent still needs to know what to fix.
    expect(decision.message).toContain('no-console');
    expect(decision.message).toContain(manifestPath);
    // ...but it is told to let the in-flight fixer land first.
    expect(decision.message).toContain('may still be running');
    expect(decision.message).toContain('guardrail-fixer-thorough');
  });

  it('does not warn when the manifest changed, so no fixer is in flight', () => {
    // A different digest proves the previous fixer's edit landed. Warning here
    // would train the agent to ignore the warning in the case that matters.
    const decision = decideGate(
      input({
        violations: [v({ ruleId: 'no-console', file: 'src/a.ts', line: 9 })],
        isRetry: true,
        session: {
          attempts: 3,
          ruleCounts: {},
          corrected: [],
          lastViolationDigest: 'something-else',
        },
      }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.message).toContain(manifestPath);
    expect(decision.message).not.toContain('may still be running');
  });

  it('does not warn on a first Stop, which has no fixer in flight', () => {
    const violations = [v({ ruleId: 'no-console', file: 'src/a.ts', line: 9 })];
    const decision = decideGate(
      input({
        violations,
        session: {
          attempts: 3,
          ruleCounts: {},
          corrected: [],
          lastViolationDigest: violationDigest(violations),
        },
      }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.message).not.toContain('may still be running');
  });

  it('counts distinct files, not violations, in the aggregate', () => {
    const decision = decideGate(
      input({
        violations: [
          v({ ruleId: 'no-console', file: 'src/foo.ts', line: 1 }),
          v({ ruleId: 'no-console', file: 'src/foo.ts', line: 2 }),
        ],
        session: { ...createSession(), attempts: 3 },
      }),
    );
    expect(decision.message).toContain('2 violation(s)');
    expect(decision.message).toContain('across 1 file(s)');
  });

  it('releases the retry after the main agent received the full dump', () => {
    const decision = decideGate(
      input({
        session: {
          ...createSession(),
          escalated: true,
        },
        isRetry: true,
      }),
    );
    expect(decision.outcome).toBe('release');
    expect(decision.block).toBe(false);
    expect(decision.nextSession.escalated).toBe(true);
  });

  it('starts a fresh bounded loop on a later non-retry turn', () => {
    const decision = decideGate(
      input({
        session: {
          ...createSession(),
          escalated: true,
        },
        isRetry: false,
      }),
    );
    expect(decision.outcome).toBe('delegate');
    expect(decision.nextSession.escalated).toBe(false);
  });
});

describe('decideGate — recurrence injection', () => {
  it('does not count fixer retries as separate recurring mistakes', () => {
    const decision = decideGate(
      input({
        session: {
          ...createSession(),
          attempts: 1,
          ruleCounts: { 'no-console': 1 },
        },
        isRetry: true,
      }),
    );
    expect(decision.nextSession.attempts).toBe(2);
    expect(decision.nextSession.ruleCounts).toEqual({ 'no-console': 1 });
    expect(decision.additionalContext).toBeUndefined();
  });

  it('injects a behavioral correction when a rule crosses the session threshold', () => {
    // Two prior turns already tallied this rule; this is the third.
    const decision = decideGate(
      input({
        session: {
          attempts: 1,
          ruleCounts: { 'no-console': 2 },
          corrected: [],
        },
      }),
    );
    expect(decision.additionalContext).toBeDefined();
    expect(decision).toHaveProperty('additionalContext');
    expect(decision.additionalContext).toContain('no-console');
    expect(decision.nextSession.corrected).toContain('no-console');
    // Cross-session recurrence incremented for the crossed key.
    expect(decision.nextRecurrence['no-console']).toBe(1);
  });

  it('retains recurrence context when escalation happens on the same stop', () => {
    const decision = decideGate(
      input({
        session: {
          ...createSession(),
          attempts: 3,
          ruleCounts: { 'no-console': 2 },
        },
      }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.additionalContext).toContain('3 separate turns');
  });

  it('does not re-inject a correction already given this session', () => {
    const decision = decideGate(
      input({
        session: {
          attempts: 1,
          ruleCounts: { 'no-console': 3 },
          corrected: ['no-console'],
        },
      }),
    );
    expect(decision.additionalContext).toBeUndefined();
  });

  it('suggests graduation once cross-session recurrence is high enough', () => {
    const decision = decideGate(
      input({
        session: {
          attempts: 1,
          ruleCounts: { 'no-console': 2 },
          corrected: [],
        },
        recurrence: { 'no-console': 2 },
      }),
    );
    // bumped to 3 === graduationThreshold → suggest graduation.
    expect(decision.additionalContext).toContain('CLAUDE.md');
  });
});

describe('per-package recurrence', () => {
  const base = {
    ruleId: 'no-console',
    file: 'a.ts',
    message: 'msg',
    severity: 'error' as const,
    fixable: false,
    tool: 'eslint',
  };

  it('keys the same rule separately in different packages', () => {
    // The whole point of attribution: a rule recurring in one package must not
    // be diluted across the repo, which is what recurrence-as-signal measures.
    const api: Violation = { ...base, package: 'packages/api' };
    const web: Violation = { ...base, package: 'packages/web' };
    expect(recurrenceKey(api)).not.toBe(recurrenceKey(web));
    expect(recurrenceKey(api)).toBe('packages/api:no-console');
  });

  it('keys on the bare ruleId when there is no package', () => {
    expect(recurrenceKey(base)).toBe('no-console');
  });
});

describe('decideGate: a retry that changed nothing', () => {
  const blocked = v({ ruleId: 'eslint/no-console', file: 'src/a.ts', line: 3 });
  const stuck: Violation[] = [blocked];

  /** Drive the loop the way a host actually does: block, then retry with the
  session the previous decision produced. */
  function retryWith(violations: Violation[]): GateDecision {
    const first = decideGate({
      violations: stuck,
      session: createSession(),
      recurrence: {},
      manifestPath,
      config,
    });
    return decideGate({
      violations,
      session: first.nextSession,
      recurrence: {},
      manifestPath,
      config,
      isRetry: true,
    });
  }

  it('says the manifest is unchanged instead of repeating the spawn order', () => {
    // Reported from a live adoption (#39): the fixer subagent runs in the
    // background, so the natural next move -- try to stop again -- re-fires the
    // gate while it is still working. The old message was byte-identical to the
    // first block, so an agent following it literally spawned a SECOND fixer
    // against the same manifest, racing edits on the same files.
    const message = retryWith(stuck).message;

    expect(message).toMatch(/unchanged/i);
    expect(message).not.toMatch(/Spawn the \S+ subagent/);
  });

  it('still names the manifest and the fixer, so the turn can proceed', () => {
    // "Wait" must not mean "and now you have no information": if the fixer
    // really did finish and no-op, the agent still needs to know what to spawn.
    const decision = retryWith(stuck);

    expect(decision.message).toContain(manifestPath);
    expect(decision.fixerAgent).toBe('guardrail-fixer');
    expect(decision.outcome).toBe('delegate');
    expect(decision.block).toBe(true);
  });

  it('gives the normal spawn instruction when the fixer DID change something', () => {
    // The counterweight: a retry whose manifest differs means the fixer ran and
    // made progress, and the loop must keep going without hesitation.
    const progressed: Violation[] = [
      { ...blocked, ruleId: 'eslint/prefer-const', line: 12 },
    ];
    const message = retryWith(progressed).message;

    expect(message).toMatch(/Spawn the \S+ subagent/);
    expect(message).not.toMatch(/unchanged/i);
  });

  it('does not warn on the FIRST block, which no fixer has seen yet', () => {
    const first = decideGate({
      violations: stuck,
      session: createSession(),
      recurrence: {},
      manifestPath,
      config,
    });

    expect(first.message).toMatch(/Spawn the \S+ subagent/);
    expect(first.message).not.toMatch(/unchanged/i);
  });
});

/**
A retry whose previous block reported `previous`, and whose manifest now
holds `now` — the shape every regression case below is a variation of.
*/
function afterFixer(
  previous: Violation[],
  now: Violation[],
  session: Partial<Parameters<typeof decideGate>[0]['session']> = {},
): GateDecision {
  return decideGate(
    input({
      violations: now,
      isRetry: true,
      session: {
        attempts: 1,
        escalated: false,
        forgivenAttempts: 0,
        ruleCounts: {},
        corrected: [],
        lastViolationDigest: violationDigest(previous),
        lastViolationKeys: violationKeys(previous),
        ...session,
      },
    }),
  );
}

/**
#81: the attempt budget spent one attempt per firing, unconditionally, so a
fixer that broke something walked the ladder to escalation on its own mess.
`lastViolationDigest` cannot see this — it answers "did anything change?" and
a fixer that resolves three and introduces four has certainly changed
something. Both escalations observed in a live adoption were this, not a
violation that was genuinely too hard.
*/
describe('decideGate: a retry whose fixer introduced new violations', () => {
  const inherited = v({ ruleId: 'a/one', file: 'src/a.ts', line: 1 });
  const collateral = v({ ruleId: 'tsc/2322', file: 'src/b.ts', line: 7 });

  it('does not charge the attempt to the budget', () => {
    const decision = afterFixer([inherited], [inherited, collateral]);
    expect(decision.outcome).toBe('delegate');
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.nextSession.forgivenAttempts).toBe(1);
  });

  it('routes to the thorough fixer immediately, whatever the attempt', () => {
    // A fixer that damaged the tree on a non-loose, attempt-1 manifest has
    // already shown the fast tier cannot hold this work.
    const decision = afterFixer([inherited], [inherited, collateral]);
    expect(decision.fixerAgent).toBe('guardrail-fixer-thorough');
  });

  it('says what the last attempt actually did, by rule', () => {
    const decision = afterFixer([inherited], [inherited, collateral]);
    expect(decision.message).toContain('resolved 0');
    expect(decision.message).toContain('introduced 1');
    expect(decision.message).toContain('tsc/2322 ×1');
    // The breakdown names only the violation that was actually introduced
    // (collateral) -- not `inherited`, which survived the retry unresolved.
    // A rule-breakdown built from the whole `violations` array rather than
    // the introduced subset would wrongly surface it here too.
    expect(decision.message).not.toContain('a/one');
    // Still a pointer, not a dump: the manifest is named and reading it is
    // still forbidden, because a fixer is still the one doing the work.
    expect(decision.message).toContain(manifestPath);
    expect(decision.message).toContain('Do NOT read it');
    expect(decision.message).not.toContain('src/b.ts');
  });

  it('charges the attempt when the fixer also resolved something', () => {
    // Partial progress is progress. Only a net-damage attempt -- nothing
    // resolved, something introduced -- is the fixer failing to start.
    const decision = afterFixer([inherited], [collateral]);
    expect(decision.nextSession.attempts).toBe(2);
    expect(decision.nextSession.forgivenAttempts).toBe(0);
    expect(decision.message).toMatch(/Spawn the \S+ subagent/);
    expect(decision.message).not.toContain('introduced');
  });

  it('forgives at most one attempt per fix loop', () => {
    // The loop-safety bound. `isStalled` catches a regression that repeats
    // ITSELF; nothing else stops a fixer from breaking something DIFFERENT on
    // every retry, so forgiveness has a ceiling and the ladder still ends.
    const decision = afterFixer([inherited], [inherited, collateral], {
      forgivenAttempts: 1,
    });
    expect(decision.nextSession.attempts).toBe(2);
    expect(decision.nextSession.forgivenAttempts).toBe(1);
  });

  it('still escalates once the budget is genuinely spent', () => {
    const decision = afterFixer([inherited], [inherited, collateral], {
      attempts: 3,
      forgivenAttempts: 1,
    });
    expect(decision.outcome).toBe('escalate');
  });

  it('persists the identities the next retry compares against', () => {
    const decision = afterFixer([inherited], [inherited, collateral]);
    expect(decision.nextSession.lastViolationKeys).toEqual(
      violationKeys([inherited, collateral]),
    );
  });

  it('computes no delta on a first block, which inherited nothing', () => {
    const decision = decideGate(
      input({ violations: [inherited, collateral], isRetry: false }),
    );
    expect(decision.message).toMatch(/Spawn the \S+ subagent/);
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.nextSession.forgivenAttempts).toBe(0);
  });

  it('computes no delta against a session that predates the identity list', () => {
    // Backward compatibility: state written before #81 carries a digest but no
    // identities, so the delta is unknowable and the attempt is charged as it
    // always was.
    const decision = decideGate(
      input({
        violations: [inherited, collateral],
        isRetry: true,
        session: {
          attempts: 1,
          ruleCounts: {},
          corrected: [],
          lastViolationDigest: violationDigest([inherited]),
        },
      }),
    );
    expect(decision.nextSession.attempts).toBe(2);
  });
});

/**
#83: `decideGate` computed the outcome, the fixer it named and the delta on
every firing and then threw all three away, so nothing in the loop could
report whether work was landing on the cheap agent. The decision carries them
out as one row; the CALLER persists it, so the engine stays pure.
*/
describe('decideGate: the decision log row', () => {
  it('carries the delegation and the rules behind it', () => {
    const decision = decideGate(
      input({
        violations: [
          v({ ruleId: 'stryker/survived', file: 'src/a.ts' }),
          v({ ruleId: 'stryker/survived', file: 'src/b.ts' }),
          v({ ruleId: 'no-console', file: 'src/c.ts' }),
        ],
      }),
    );
    expect(decision.log).toEqual({
      outcome: 'delegate',
      fixer: 'guardrail-fixer',
      attempt: 1,
      violations: 3,
      rules: { 'stryker/survived': 2, 'no-console': 1 },
      introduced: 0,
      resolved: 0,
      stalled: false,
    });
  });

  it('records the delta even when the attempt made partial progress', () => {
    // The regression path is not the only one worth counting: an attempt that
    // resolved two and introduced one is the tier-accuracy signal, and it never
    // reaches `regressionPointer`.
    const before = v({ ruleId: 'a/one', file: 'src/a.ts' });
    const also = v({ ruleId: 'a/two', file: 'src/a.ts' });
    const after = v({ ruleId: 'tsc/2322', file: 'src/b.ts' });
    const decision = afterFixer([before, also], [after]);
    expect(decision.log.introduced).toBe(1);
    expect(decision.log.resolved).toBe(2);
  });

  it('marks the firing whose manifest did not move', () => {
    const stuck = [v({ ruleId: 'a/one', file: 'src/a.ts' })];
    const decision = afterFixer(stuck, stuck);
    expect(decision.log.stalled).toBe(true);
    expect(decision.log.outcome).toBe('delegate');
  });

  it("names no fixer on an escalation, which is the main agent's work", () => {
    const decision = decideGate(
      input({ session: { ...createSession(), attempts: 3 } }),
    );
    expect(decision.log.outcome).toBe('escalate');
    expect(decision.log.fixer).toBeUndefined();
    expect(decision.log.attempt).toBe(4);
  });

  it('records a clean turn, so the share has a denominator', () => {
    const decision = decideGate(
      input({ violations: [v({ ruleId: 'x', severity: 'warn' })] }),
    );
    expect(decision.log.outcome).toBe('clean');
    expect(decision.log.violations).toBe(1);
    expect(decision.log.attempt).toBe(0);
    // `logEntry` is not given a `stalled` value on this path -- it must
    // default to `false` rather than leaving it undefined or flipping it true.
    expect(decision.log.stalled).toBe(false);
  });

  it('records the terminal release', () => {
    const decision = decideGate(
      input({
        session: { ...createSession(), attempts: 2, escalated: true },
        isRetry: true,
      }),
    );
    expect(decision.log.outcome).toBe('release');
    expect(decision.log.attempt).toBe(2);
    // Same as the clean path: no `stalled` value is passed in, so the default
    // must be `false`, not `true`.
    expect(decision.log.stalled).toBe(false);
  });
});

describe('decideGate — a fixer already holds these files (#76)', () => {
  const overlap: LeaseOverlap = {
    owner: 'commit:sid-commit',
    manifestPath: '.guardrails/state/sid-commit.last.json',
    fixerAgent: 'guardrail-fixer-thorough',
    files: ['src/a.ts', 'src/b.ts'],
  };

  it('tells the agent to wait rather than to spawn a second fixer', () => {
    // The damage this exists for: two fixers from two manifests editing one
    // file, one removing imports the other's code still used. Each was right
    // about its own manifest; the file that resulted did not compile.
    const decision = decideGate(input({ leaseOverlap: overlap }));

    expect(decision.outcome).toBe('defer');
    expect(decision.block).toBe(true);
    expect(decision.message).toContain(overlap.manifestPath);
    expect(decision.message).toContain('guardrail-fixer-thorough');
    expect(decision.message).toContain('src/a.ts');
    expect(decision.message).toContain('src/b.ts');
    expect(decision.message).toContain('do NOT spawn');
    // The unconditional order is what an agent follows literally, so it must
    // be absent -- not merely qualified somewhere further down the message.
    expect(decision.message).not.toContain('Spawn the');
  });

  it('still forbids reading either manifest', () => {
    const decision = decideGate(input({ leaseOverlap: overlap }));
    expect(decision.message).toContain('Do NOT read');
  });

  it('says why a dead-code finding in a contested file is not a finding', () => {
    // The class of finding a concurrent edit invalidates: whether an import is
    // used depends on code the other fixer is still writing.
    const decision = decideGate(input({ leaseOverlap: overlap }));
    expect(decision.message).toContain('unused-import');
  });

  it('outranks the unchanged-manifest pointer, which would advise a spawn', () => {
    // The stall message ends "only if it has already finished and changed
    // nothing should you spawn a fresh fixer" -- advice that is wrong while
    // ANOTHER rung's fixer holds the files, because the fixer that has not
    // moved this manifest is not the one to wait for.
    const stuck = [v({ ruleId: 'a/one', file: 'src/a.ts' })];
    const decision = decideGate(
      input({
        violations: stuck,
        leaseOverlap: overlap,
        isRetry: true,
        session: {
          ...createSession(),
          attempts: 1,
          lastViolationDigest: violationDigest(stuck),
          lastViolationKeys: violationKeys(stuck),
        },
      }),
    );
    expect(decision.log.stalled).toBe(true);
    expect(decision.message).toContain(overlap.manifestPath);
    expect(decision.message).not.toContain('Spawn the');
  });

  it('charges no attempt, and leaves the stall digest alone (#348)', () => {
    // A deferral tells the agent to spawn nothing, so charging it walked an
    // agent that obeyed down the ladder, and its digest made the next Stop
    // read as a stall: "a fixer you already spawned is most likely still
    // running", of a fixer it was told not to spawn.
    const previous = [v({ ruleId: 'a/one', file: 'src/z.ts' })];
    const decision = decideGate(
      input({
        leaseOverlap: overlap,
        session: {
          ...createSession(),
          attempts: 1,
          lastViolationDigest: violationDigest(previous),
          lastViolationKeys: violationKeys(previous),
        },
      }),
    );

    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.nextSession.unchargedBlocks).toBe(1);
    expect(decision.nextSession.lastViolationDigest).toBe(
      violationDigest(previous),
    );
    expect(decision.nextSession.lastViolationKeys).toEqual(
      violationKeys(previous),
    );
    expect(decision.fixerAgent).toBe('guardrail-fixer-thorough');
    expect(decision.log).toEqual(
      expect.objectContaining({
        outcome: 'defer',
        fixer: 'guardrail-fixer-thorough',
        attempt: 0,
      }),
    );
    expect(decision.log.reissued).toBeUndefined();
  });

  it('is bounded past the cap, so a held lease cannot extend the ladder', () => {
    // The wait is bounded by the lease (see MAX_LEASE_DEFERRALS) and, where a
    // host fires the Stop rung in a loop, by the uncharged-block cap: past it
    // the block is charged, so a stuck claim cannot walk the loop forever.
    const decision = decideGate(
      input({
        leaseOverlap: overlap,
        session: { ...createSession(), unchargedBlocks: 2 },
      }),
    );

    expect(decision.outcome).toBe('delegate');
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.message).toContain('do NOT spawn');
  });

  it('defers rather than re-issues when no fixer ran and the files are held', () => {
    const decision = decideGate(
      input({
        leaseOverlap: overlap,
        isRetry: true,
        isFixerSeen: false,
        session: { ...createSession(), attempts: 1 },
      }),
    );

    expect(decision.outcome).toBe('defer');
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.message).not.toContain('Spawn the');
  });

  it('defers on the last attempt the ladder has', () => {
    const decision = decideGate(
      input({
        leaseOverlap: overlap,
        session: { ...createSession(), attempts: 2 },
      }),
    );
    expect(decision.outcome).toBe('defer');
    expect(decision.nextSession.attempts).toBe(2);
  });

  it('defers rather than escalates when no fixer ran on a spent ladder', () => {
    // No attempt is due where no fixer ran, so the ladder is not spent by it.
    const decision = decideGate(
      input({
        leaseOverlap: overlap,
        isRetry: true,
        isFixerSeen: false,
        session: { ...createSession(), attempts: 3 },
      }),
    );
    expect(decision.outcome).toBe('defer');
  });

  it('delegates at attempt 1 with the terse pointer on the Stop after a deferral', () => {
    // Run B of #348: the agent obeyed "do NOT spawn a fixer yet", and the next
    // Stop, with the lease spent, has nothing to read as a stall.
    const deferred = decideGate(input({ leaseOverlap: overlap }));
    const next = decideGate(
      input({
        session: deferred.nextSession,
        isRetry: true,
        isFixerSeen: false,
      }),
    );

    expect(next.outcome).toBe('delegate');
    expect(next.log.attempt).toBe(1);
    expect(next.message).toBe(
      `1 guardrail violation(s) written to ${manifestPath}. Do NOT read it. ` +
        'Spawn the guardrail-fixer subagent and give it that path to fix. ' +
        `Then try to stop again.${CHECK_NOTE}`,
    );
  });

  it('still escalates when the ladder is spent, with a wait-first caveat', () => {
    // The escalation is not withheld -- the budget is spent either way -- but
    // the main agent is about to edit files a subagent may still be in.
    const decision = decideGate(
      input({
        leaseOverlap: overlap,
        session: { ...createSession(), attempts: 3 },
      }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.block).toBe(true);
    expect(decision.message).toContain(overlap.manifestPath);
    expect(decision.message).toContain('src/a.ts');
    expect(decision.message).toContain('before editing them yourself');
  });

  it('leaves the escalation caveat out when no lease is held', () => {
    const decision = decideGate(
      input({ session: { ...createSession(), attempts: 3 } }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.message).not.toContain('before editing them yourself');
  });
});

describe('decideGate — no fixer ran since the last block (#348)', () => {
  // Claude Code lists its background fixers on the Stop payload, and the gate
  // stands down while one runs. So a list with none in it, on a lease no fixer
  // has stamped since the last block, means the pointer was never acted on:
  // charging that turn-end walked a session that never spawned to escalation
  // in four Stops, telling it a fixer it never started was "still running".
  const stuck = [v({ ruleId: 'no-console', file: 'src/a.ts', line: 9 })];

  function unspawned({
    overrides = {},
    session = {},
  }: {
    overrides?: Partial<Parameters<typeof decideGate>[0]>;
    session?: Partial<GateDecision['nextSession']>;
  } = {}) {
    return input({
      violations: stuck,
      isRetry: true,
      isFixerSeen: false,
      session: {
        ...createSession(),
        attempts: 1,
        lastViolationDigest: violationDigest(stuck),
        lastViolationKeys: violationKeys(stuck),
        ...session,
      },
      ...overrides,
    });
  }

  it('re-issues the spawn pointer without charging an attempt', () => {
    const decision = decideGate(unspawned());

    expect(decision.outcome).toBe('delegate');
    expect(decision.block).toBe(true);
    expect(decision.message).toBe(
      'No guardrail-fixer has run since the last block. 1 guardrail ' +
        `violation(s) written to ${manifestPath}. Do NOT read it. Spawn the ` +
        'guardrail-fixer subagent and give it that path to fix. Then try to ' +
        `stop again.${CHECK_NOTE}`,
    );
    expect(decision.message).not.toContain('still running');
    expect(decision.fixerAgent).toBe('guardrail-fixer');
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.nextSession.unchargedBlocks).toBe(1);
    expect(decision.log).toEqual(
      expect.objectContaining({
        outcome: 'delegate',
        fixer: 'guardrail-fixer',
        attempt: 1,
        reissued: true,
        stalled: true,
      }),
    );
  });

  it('counts on from an uncharged block already spent', () => {
    const decision = decideGate(unspawned({ session: { unchargedBlocks: 1 } }));
    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.nextSession.unchargedBlocks).toBe(2);
  });

  it('keeps the tier the last charged attempt reached', () => {
    const decision = decideGate(unspawned({ session: { attempts: 3 } }));

    expect(decision.outcome).toBe('delegate');
    expect(decision.fixerAgent).toBe('guardrail-fixer-thorough');
    expect(decision.message).toContain(
      'No guardrail-fixer-thorough has run since the last block.',
    );
    expect(decision.nextSession.attempts).toBe(3);
  });

  it('says nothing of a regression, since no fixer made one', () => {
    const introduced = v({ ruleId: 'no-alert', file: 'src/a.ts', line: 2 });
    const decision = decideGate(
      unspawned({ overrides: { violations: [...stuck, introduced] } }),
    );

    expect(decision.message).not.toContain('regression');
    expect(decision.message).toContain('No guardrail-fixer has run');
    expect(decision.nextSession.forgivenAttempts).toBe(0);
    expect(decision.log.introduced).toBe(1);
  });

  it('records the new manifest, so the next block compares against it', () => {
    const changed = [v({ ruleId: 'no-alert', file: 'src/b.ts', line: 4 })];
    const decision = decideGate(
      unspawned({ overrides: { violations: changed } }),
    );

    expect(decision.nextSession.lastViolationDigest).toBe(
      violationDigest(changed),
    );
    expect(decision.nextSession.lastViolationKeys).toEqual(
      violationKeys(changed),
    );
  });

  it('charges the block at the cap, still without "still running"', () => {
    const decision = decideGate(unspawned({ session: { unchargedBlocks: 2 } }));

    expect(decision.outcome).toBe('delegate');
    expect(decision.nextSession.attempts).toBe(2);
    expect(decision.nextSession.unchargedBlocks).toBe(2);
    expect(decision.message).toContain('No guardrail-fixer has run');
    expect(decision.message).not.toContain('still running');
    expect(decision.log.attempt).toBe(2);
    expect(decision.log.reissued).toBeUndefined();
  });

  it('escalates at the cap on the last attempt, with no in-flight caveat', () => {
    const decision = decideGate(
      unspawned({ session: { attempts: 3, unchargedBlocks: 2 } }),
    );

    expect(decision.outcome).toBe('escalate');
    expect(decision.message).not.toContain('may still be running');
    expect(decision.nextSession.unchargedBlocks).toBe(0);
  });

  it('charges as today when a fixer was seen since the last block', () => {
    const decision = decideGate(
      unspawned({ overrides: { isFixerSeen: true } }),
    );

    expect(decision.nextSession.attempts).toBe(2);
    expect(decision.message).toContain('still running');
    expect(decision.log.reissued).toBeUndefined();
  });

  it('charges as today when the host cannot say (Codex, Copilot)', () => {
    const decision = decideGate(
      unspawned({ overrides: { isFixerSeen: undefined } }),
    );

    expect(decision.nextSession.attempts).toBe(2);
    expect(decision.message).toContain('still running');
  });

  it('keeps the in-flight caveat when a fixer was seen', () => {
    const decision = decideGate(
      unspawned({
        overrides: { isFixerSeen: true },
        session: { attempts: 3 },
      }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.message).toContain('may still be running');
  });

  it('counts from zero on a session written before the count existed', () => {
    const decision = decideGate(
      unspawned({
        overrides: {
          session: {
            attempts: 1,
            ruleCounts: {},
            corrected: [],
            lastViolationDigest: violationDigest(stuck),
          },
        },
      }),
    );
    expect(decision.nextSession.unchargedBlocks).toBe(1);
  });

  it('is the ordinary first delegate when no attempt has been charged', () => {
    const decision = decideGate(unspawned({ session: { attempts: 0 } }));

    expect(decision.nextSession.attempts).toBe(1);
    expect(decision.nextSession.unchargedBlocks).toBe(0);
    expect(decision.message).not.toContain('No guardrail-fixer has run');
    expect(decision.log.reissued).toBeUndefined();
  });
});

describe('leaseWaitNote', () => {
  it('names the holder, its fixer and the contested files', () => {
    expect(
      leaseWaitNote({
        owner: 'stop:sid',
        manifestPath: '.guardrails/state/sid.last.json',
        fixerAgent: 'guardrail-fixer',
        files: ['src/a.ts'],
      }),
    ).toBe(
      '1 of the file(s) named here are also in .guardrails/state/sid.last.json, ' +
        'which a guardrail-fixer is already working: src/a.ts',
    );
  });

  it('collapses a long file list to a count, staying a pointer not a dump', () => {
    const note = leaseWaitNote({
      owner: 'stop:sid',
      manifestPath: 'm.json',
      fixerAgent: 'guardrail-fixer',
      files: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'],
    });
    expect(note).toContain('6 of the file(s)');
    expect(note).toContain('d.ts, +2 more file(s)');
    expect(note).not.toContain('e.ts');
  });
});

describe('decideGate — clone-reshaped goes to the main agent (#287)', () => {
  const reshaped = v({
    ruleId: 'guardrails/clone-reshaped',
    file: 'src/a.ts',
    tool: 'dupes',
  });

  it('escalates on the first attempt, naming no fixer', () => {
    const decision = decideGate(
      input({ violations: [reshaped, { ...reshaped, file: 'src/b.ts' }] }),
    );

    expect(decision.outcome).toBe('escalate');
    expect(decision.block).toBe(true);
    expect(decision.fixerAgent).toBeUndefined();
    expect(decision.log.fixer).toBeUndefined();
    expect(decision.message).toBe(
      `2 guardrails/clone-reshaped finding(s) written to ${manifestPath}: ` +
        'these blocks were edited until the duplication detector stopped ' +
        'matching, and the copies are still there. Read that manifest and ' +
        'resolve them yourself; do NOT spawn a fixer. Extract the shared ' +
        'code and call it from every copy, make one site call the other, or ' +
        'delete a copy. If the similarity is accidental, restore the ' +
        'original and ask the developer for a sanction; `npx --no-install guardrails-core ' +
        'sanction --from=<manifest>` derives it from the next block’s ' +
        'manifest, not this one. Then try to stop again.',
    );
  });

  it('charges no attempt, and leaves the session unescalated', () => {
    const session = { ...createSession(), attempts: 2 };

    const decision = decideGate(input({ violations: [reshaped], session }));

    expect(decision.nextSession).toEqual(session);
    expect(decision.log).toEqual({
      outcome: 'escalate',
      fixer: undefined,
      attempt: 2,
      violations: 1,
      rules: { 'guardrails/clone-reshaped': 1 },
      introduced: 0,
      resolved: 0,
      stalled: false,
    });
  });

  it('counts the findings it leaves out of the manifest', () => {
    const decision = decideGate(
      input({ violations: [reshaped, v({ ruleId: 'no-console' })] }),
    );

    expect(decision.outcome).toBe('escalate');
    expect(decision.message).toContain(
      'not this one. 1 other finding(s) are not in that manifest. Then try ' +
        'to stop again.',
    );
    expect(decision.log.rules).toEqual({
      'guardrails/clone-reshaped': 1,
      'no-console': 1,
    });
  });

  it('clears an escalation left over from an earlier turn', () => {
    const session = { ...createSession(), attempts: 1, escalated: true };

    const decision = decideGate(input({ violations: [reshaped], session }));

    expect(decision.nextSession).toEqual({ ...session, escalated: false });
  });

  // The findings held back from the manifest are decided on the next
  // attempt, not released with the clone (#287 review).
  it('hands a retry holding only the held-back finding to a fixer', () => {
    const held = v({ ruleId: 'no-console' });
    const first = decideGate(input({ violations: [reshaped, held] }));

    const retry = decideGate(
      input({
        violations: [held],
        session: first.nextSession,
        isRetry: true,
      }),
    );

    expect(retry.outcome).toBe('delegate');
    expect(retry.block).toBe(true);
    expect(retry.fixerAgent).toBe('guardrail-fixer');
    expect(retry.log.attempt).toBe(1);
  });

  it('lets a retry with nothing left stop clean', () => {
    const first = decideGate(
      input({ violations: [reshaped, v({ ruleId: 'no-console' })] }),
    );

    const retry = decideGate(
      input({ violations: [], session: first.nextSession, isRetry: true }),
    );

    expect(retry.outcome).toBe('clean');
    expect(retry.block).toBe(false);
  });
});

/**
#287: a pointer that orders a spawn hands the main agent the one command
line the fixer may run, so it can pass it on. A pointer that says to wait,
or that gives the work to the main agent, has no fixer to hand it to.
*/
describe('decideGate — the fixer-check line rides on spawn pointers (#287)', () => {
  const inherited = v({ ruleId: 'a/one', file: 'src/a.ts', line: 1 });
  const collateral = v({ ruleId: 'tsc/2322', file: 'src/b.ts', line: 7 });

  it('is on the first delegation', () => {
    expect(decideGate(input()).message).toContain(CHECK_NOTE);
  });

  it('is on the regression pointer', () => {
    const decision = afterFixer([inherited], [inherited, collateral]);
    expect(decision.message).toContain('its own regression');
    expect(decision.message).toContain(CHECK_NOTE);
  });

  it('is not on the unchanged pointer', () => {
    const decision = afterFixer([inherited], [inherited]);
    expect(decision.message).toContain('UNCHANGED');
    expect(decision.message).not.toContain('fixer-check');
  });

  it('is not on the leased pointer', () => {
    const decision = decideGate(
      input({
        leaseOverlap: {
          owner: 'commit:sid-commit',
          manifestPath: '.guardrails/state/sid-commit.last.json',
          fixerAgent: 'guardrail-fixer',
          files: ['src/foo.ts'],
        },
      }),
    );
    expect(decision.message).toContain('do NOT spawn a fixer yet');
    expect(decision.message).not.toContain('fixer-check');
  });

  it('is not on the escalation', () => {
    const decision = decideGate(
      input({ session: { ...createSession(), attempts: 3 } }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.message).not.toContain('fixer-check');
  });

  it('is not on the clone-reshaped pointer', () => {
    const decision = decideGate(
      input({
        violations: [v({ ruleId: 'guardrails/clone-reshaped', tool: 'dupes' })],
      }),
    );
    expect(decision.outcome).toBe('escalate');
    expect(decision.message).not.toContain('fixer-check');
  });

  it('is left off when the manifest path would need quoting', () => {
    const decision = decideGate(
      input({ manifestPath: '.guardrails/state/a b.last.json' }),
    );
    expect(decision.message).toMatch(/Then try to stop again\.$/);
  });
});

/**
#287, step 7: at Stop a structural finding goes to the refactorer first,
and the other findings wait (decision 6).
*/
describe('decideGate — a structural finding is sequenced behind the refactorer (#287)', () => {
  const other = v({ ruleId: 'no-console', file: 'src/c.ts', line: 9 });
  const mixed = [...clones, other];
  const opened = { digest: violationDigest(clones), isHandedBack: false };
  const HELD =
    ' 1 other finding(s) are held back and will be reported on a later ' +
    'attempt.';

  function sequenced(
    overrides: Partial<Parameters<typeof decideGate>[0]> = {},
  ): GateDecision {
    return decideGate(
      input({ violations: mixed, config: refactoring, ...overrides }),
    );
  }

  /**
  The structural ladder spent on `violations`: the firing past the last attempt.
  */
  function spent(violations: Violation[] = mixed): GateDecision {
    return sequenced({
      violations,
      isRetry: true,
      structuralLoop: opened,
      session: {
        ...createSession(),
        attempts: 3,
        lastViolationDigest: violationDigest(clones),
        lastViolationKeys: violationKeys(clones),
      },
    });
  }

  it('names the refactorer on attempt 1 for the structural findings only', () => {
    const decision = sequenced();

    expect(decision.outcome).toBe('delegate');
    expect(decision.fixerAgent).toBe('guardrail-refactorer');
    expect(decision.message).toBe(
      `2 guardrail violation(s) written to ${manifestPath}. Do NOT read it. ` +
        'Spawn the guardrail-refactorer subagent and give it that path to ' +
        `fix. Then try to stop again.${CHECK_NOTE}` +
        HELD,
    );
    expect(decision.log).toEqual({
      outcome: 'delegate',
      fixer: 'guardrail-refactorer',
      attempt: 1,
      violations: 2,
      rules: { 'fallow/code-duplication': 2 },
      introduced: 0,
      resolved: 0,
      stalled: false,
      waiting: 1,
    });
    expect(decision.nextSession.lastViolationKeys).toEqual(
      violationKeys(clones),
    );
    expect(decision.nextStructuralLoop).toEqual(opened);
  });

  it.each([1, 2])(
    'names the refactorer at attempt %i + 1, past the fast tier',
    (attempts) => {
      const decision = sequenced({
        structuralLoop: opened,
        session: { ...createSession(), attempts },
      });

      expect(decision.fixerAgent).toBe('guardrail-refactorer');
      expect(decision.log.attempt).toBe(attempts + 1);
    },
  );

  it('says nothing is held back when the structural findings are all there is', () => {
    const decision = sequenced({ violations: clones });

    expect(decision.message).not.toContain('held back');
    expect(decision.log.waiting).toBeUndefined();
  });

  it('asks an unchanged retry to wait for the refactorer', () => {
    const first = sequenced();

    const retry = sequenced({
      isRetry: true,
      session: first.nextSession,
      structuralLoop: first.nextStructuralLoop,
    });

    expect(retry.message).toBe(
      `2 guardrail violation(s) in ${manifestPath} — UNCHANGED since the ` +
        'last block. Do NOT read it, and do NOT spawn another fixer yet: a ' +
        'guardrail-refactorer you already spawned is most likely still ' +
        'running. Wait for it to report, then try to stop again. Only if it ' +
        'has already finished and changed nothing should you spawn a fresh ' +
        `guardrail-refactorer against that path.${HELD}`,
    );
    expect(retry.log.stalled).toBe(true);
    expect(retry.log.attempt).toBe(2);
  });

  it('restarts the ladder when the structural phase opens mid-loop', () => {
    const decision = sequenced({
      isRetry: true,
      session: {
        ...createSession(),
        attempts: 2,
        lastViolationDigest: violationDigest([other]),
        lastViolationKeys: violationKeys([other]),
      },
    });

    expect(decision.log.attempt).toBe(1);
    expect(decision.log.introduced).toBe(0);
    expect(decision.log.resolved).toBe(0);
  });

  it('names the command that derives the sanction, with its manifest (#365)', () => {
    expect(structuralHandBackPointer(2, manifestPath)).toContain(
      'If the similarity is accidental, ask the developer for a sanction: ' +
        `\`npx --no-install guardrails-core sanction --from=${manifestPath}\` derives the ` +
        'directive, the line it goes on and the entry.',
    );
  });

  it('restarts the ladder for changed findings after a hand-back', () => {
    const decision = sequenced({
      structuralLoop: { digest: 'an earlier set', isHandedBack: true },
      session: { ...createSession(), attempts: 2 },
    });

    expect(decision.fixerAgent).toBe('guardrail-refactorer');
    expect(decision.log.attempt).toBe(1);
  });

  it('hands a spent ladder back with no fixer, holding the others', () => {
    const decision = spent();

    expect(decision.outcome).toBe('escalate');
    expect(decision.block).toBe(true);
    expect(decision.fixerAgent).toBeUndefined();
    expect(decision.message).toBe(
      `${structuralHandBackPointer(2, manifestPath)}${HELD} Then try to ` +
        'stop again.',
    );
    expect(decision.nextStructuralLoop).toEqual({
      ...opened,
      isHandedBack: true,
    });
    expect(decision.nextSession).toEqual({
      ...createSession(),
      attempts: 0,
      forgivenAttempts: 0,
      escalated: false,
      lastViolationDigest: undefined,
      lastViolationKeys: undefined,
    });
    expect(decision.log).toEqual({
      outcome: 'escalate',
      fixer: undefined,
      attempt: 4,
      violations: 2,
      rules: { 'fallow/code-duplication': 2 },
      introduced: 0,
      resolved: 0,
      stalled: true,
      waiting: 1,
    });
  });

  it('keeps the recurrence correction on the hand-back', () => {
    // A first Stop of the turn tallies the rule: 2 prior turns + this one.
    const decision = sequenced({
      structuralLoop: opened,
      session: {
        ...createSession(),
        attempts: 3,
        ruleCounts: { 'fallow/code-duplication': 2 },
      },
    });

    expect(decision.outcome).toBe('escalate');
    expect(decision.fixerAgent).toBeUndefined();
    expect(decision.additionalContext).toContain('fallow/code-duplication');
    expect(decision.additionalContext).toContain('3 separate turns');
  });

  it('marks the session escalated when nothing is held', () => {
    expect(spent(clones).nextSession.escalated).toBe(true);
  });

  it('delegates the held findings next, at attempt 1, and does not release', () => {
    const handBack = spent();

    const retry = sequenced({
      isRetry: true,
      session: handBack.nextSession,
      structuralLoop: handBack.nextStructuralLoop,
    });

    expect(retry.outcome).toBe('delegate');
    expect(retry.fixerAgent).toBe('guardrail-fixer');
    expect(retry.message).toBe(
      `1 guardrail violation(s) written to ${manifestPath}. Do NOT read it. ` +
        'Spawn the guardrail-fixer subagent and give it that path to fix. ' +
        `Then try to stop again.${CHECK_NOTE} 2 duplication finding(s) ` +
        'handed over earlier are still open.',
    );
    expect(retry.log).toMatchObject({
      attempt: 1,
      violations: 1,
      introduced: 0,
      resolved: 0,
    });
    expect(retry.log.waiting).toBeUndefined();
    expect(retry.nextStructuralLoop).toEqual(handBack.nextStructuralLoop);
  });

  it('escalates the held findings as usual once their own ladder is spent', () => {
    const handBack = spent();

    const decision = sequenced({
      isRetry: true,
      session: { ...handBack.nextSession, attempts: 3 },
      structuralLoop: handBack.nextStructuralLoop,
    });

    expect(decision.outcome).toBe('escalate');
    expect(decision.message).toContain('1 violation(s) survived the fix loop');
    expect(decision.nextSession.escalated).toBe(true);
    expect(decision.nextStructuralLoop).toEqual(handBack.nextStructuralLoop);
  });

  it('releases the retry after a hand-back that held nothing', () => {
    const handBack = spent(clones);

    const retry = sequenced({
      violations: clones,
      isRetry: true,
      session: handBack.nextSession,
      structuralLoop: handBack.nextStructuralLoop,
    });

    expect(retry.outcome).toBe('release');
    expect(retry.block).toBe(false);
    expect(retry.nextStructuralLoop).toEqual(handBack.nextStructuralLoop);
  });

  it('blocks a later turn once more on a hand-back that held nothing', () => {
    const handBack = spent(clones);

    const later = sequenced({
      violations: clones,
      session: handBack.nextSession,
      structuralLoop: handBack.nextStructuralLoop,
    });

    expect(later.outcome).toBe('escalate');
    expect(later.message).toBe(
      `${structuralHandBackPointer(2, manifestPath)} Then try to stop again.`,
    );
    expect(later.nextSession.escalated).toBe(true);
    expect(later.log.stalled).toBe(true);
  });

  it('ends the phase when the structural findings are gone: no delta, a fresh count', () => {
    const decision = sequenced({
      violations: [other],
      isRetry: true,
      structuralLoop: opened,
      session: {
        ...createSession(),
        attempts: 2,
        lastViolationDigest: violationDigest(clones),
        lastViolationKeys: violationKeys(clones),
      },
    });

    expect(decision.outcome).toBe('delegate');
    expect(decision.fixerAgent).toBe('guardrail-fixer');
    expect(decision.log).toMatchObject({
      attempt: 1,
      introduced: 0,
      resolved: 0,
      stalled: false,
    });
    expect(decision.nextStructuralLoop).toBeUndefined();
  });

  it('forgets the loop on a clean stop', () => {
    expect(
      sequenced({ violations: [], structuralLoop: opened }).nextStructuralLoop,
    ).toBeUndefined();
  });

  it('lets clone-reshaped go first, leaving the loop as it was', () => {
    const decision = sequenced({
      violations: [
        v({ ruleId: 'guardrails/clone-reshaped', tool: 'dupes' }),
        ...clones,
      ],
      structuralLoop: opened,
    });

    expect(decision.outcome).toBe('escalate');
    expect(decision.message).toContain('guardrails/clone-reshaped finding(s)');
    expect(decision.nextStructuralLoop).toEqual(opened);
  });

  it('hands back at once, charging no attempt, where no refactorer is offered', () => {
    const decision = sequenced({
      config,
      session: { ...createSession(), attempts: 2 },
    });

    expect(decision.outcome).toBe('escalate');
    expect(decision.fixerAgent).toBeUndefined();
    expect(decision.message).toBe(
      `${structuralHandBackPointer(2, manifestPath)}${HELD} Then try to ` +
        'stop again.',
    );
    expect(decision.log.attempt).toBe(0);
    expect(decision.log.stalled).toBe(false);
    expect(decision.nextSession.attempts).toBe(0);
    expect(decision.nextStructuralLoop).toEqual({
      ...opened,
      isHandedBack: true,
    });
  });
});

describe('loopAdditionsNote (#287)', () => {
  it('says nothing when the loop added nothing', () => {
    expect(loopAdditionsNote({ created: [], addedTo: [] })).toBe('');
  });

  it('names each group it has, in order', () => {
    expect(loopAdditionsNote({ created: ['a.ts'], addedTo: [] })).toBe(
      ' This fix loop created: a.ts.',
    );
    expect(loopAdditionsNote({ created: [], addedTo: ['b.ts'] })).toBe(
      ' This fix loop added lines to: b.ts.',
    );
  });

  it('caps each list as the wait note caps its files', () => {
    expect(
      loopAdditionsNote({
        created: ['a.ts'],
        addedTo: ['1.ts', '2.ts', '3.ts', '4.ts', '5.ts', '6.ts'],
      }),
    ).toBe(
      ' This fix loop created: a.ts; added lines to: 1.ts, 2.ts, 3.ts, ' +
        '4.ts, +2 more file(s).',
    );
  });
});
