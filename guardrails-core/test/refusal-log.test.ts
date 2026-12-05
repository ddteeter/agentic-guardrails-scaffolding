import { describe, expect, it } from 'vitest';

import {
  type RefusalRecord,
  formatRefusalReport,
  isRefusalRecord,
  refusalRecord,
  summarizeRefusals,
} from '../src/refusal-log.js';

function record(partial: Partial<RefusalRecord> = {}): RefusalRecord {
  return {
    at: '2026-12-04T10:00:00.000Z',
    session: 'sid',
    kind: 'scope',
    path: 'src/b.ts',
    agentType: 'guardrail-fixer',
    rules: ['fallow/code-duplication'],
    ...partial,
  };
}

describe('refusalRecord', () => {
  it('carries every field it is given', () => {
    expect(
      refusalRecord({
        at: '2026-12-04T10:00:00.000Z',
        session: 'sid',
        kind: 'read',
        path: '/home/u/.claude/x.md',
        agentType: 'guardrail-fixer-thorough',
        rules: ['no-console'],
      }),
    ).toEqual({
      at: '2026-12-04T10:00:00.000Z',
      session: 'sid',
      kind: 'read',
      path: '/home/u/.claude/x.md',
      agentType: 'guardrail-fixer-thorough',
      rules: ['no-console'],
    });
  });

  it('leaves out a path and an agent type it does not have', () => {
    // A capability refusal names a tool, not a path, and Codex and Copilot
    // callers may report no agent type. An absent key, not an undefined one,
    // keeps the row the same shape a later reader validates.
    const row = refusalRecord({
      at: '2026-12-04T10:00:00.000Z',
      session: 'sid',
      kind: 'capability',
      path: undefined,
      agentType: undefined,
      rules: [],
    });
    expect(Object.keys(row)).toEqual(['at', 'session', 'kind', 'rules']);
  });

  it('copies the rule ids rather than sharing the caller’s array', () => {
    const rules = ['no-console'];
    const row = refusalRecord({
      at: 'a',
      session: 's',
      kind: 'scope',
      path: undefined,
      agentType: undefined,
      rules,
    });
    rules.push('later');
    expect(row.rules).toEqual(['no-console']);
  });
});

describe('isRefusalRecord', () => {
  it('accepts a well-formed row', () => {
    expect(isRefusalRecord(record())).toBe(true);
  });

  it('accepts a row with no path and no agent type', () => {
    const { path: _path, agentType: _agentType, ...bare } = record();
    expect(isRefusalRecord(bare)).toBe(true);
  });

  it.each(['capability', 'read', 'scope', 'suppression'])(
    'accepts the %s kind',
    (kind) => {
      expect(isRefusalRecord({ ...record(), kind })).toBe(true);
    },
  );

  it('rejects a kind the hook does not produce', () => {
    expect(isRefusalRecord({ ...record(), kind: 'other' })).toBe(false);
  });

  it('rejects a non-object', () => {
    expect(isRefusalRecord('row')).toBe(false);
    expect(isRefusalRecord(undefined)).toBe(false);
  });

  it.each([
    ['at', 1],
    ['session', 1],
    ['path', 1],
    ['agentType', 1],
    ['rules', 'no-console'],
    ['rules', [1]],
    ['rules', ['no-console', 1]],
  ])('rejects a row whose %s is %j', (field, value) => {
    expect(isRefusalRecord({ ...record(), [field]: value })).toBe(false);
  });

  it.each(['at', 'session', 'kind', 'rules'])(
    'rejects a row missing %s',
    (field) => {
      const row = Object.fromEntries(
        Object.entries(record()).filter(([key]) => key !== field),
      );
      expect(isRefusalRecord(row)).toBe(false);
    },
  );
});

describe('summarizeRefusals', () => {
  it('counts refusals by kind, most frequent first', () => {
    const summary = summarizeRefusals([
      record({ kind: 'read' }),
      record({ kind: 'scope' }),
      record({ kind: 'scope' }),
    ]);
    expect(summary.kinds).toEqual([
      ['scope', 2],
      ['read', 1],
    ]);
  });

  it('counts each rule id once per refusal that carried it', () => {
    const summary = summarizeRefusals([
      record({ rules: ['fallow/code-duplication', 'no-console'] }),
      record({ rules: ['fallow/code-duplication'] }),
    ]);
    expect(summary.rules).toEqual([
      ['fallow/code-duplication', 2],
      ['no-console', 1],
    ]);
  });

  it('counts distinct sessions and the span the log covers', () => {
    const summary = summarizeRefusals([
      record({ session: 'a', at: '2026-12-04T12:00:00.000Z' }),
      record({ session: 'b', at: '2026-12-04T09:00:00.000Z' }),
      record({ session: 'a', at: '2026-12-04T10:00:00.000Z' }),
    ]);
    expect(summary).toMatchObject({
      total: 3,
      sessions: 2,
      first: '2026-12-04T09:00:00.000Z',
      last: '2026-12-04T12:00:00.000Z',
    });
  });

  it('summarizes an empty log without inventing a span', () => {
    expect(summarizeRefusals([])).toEqual({
      total: 0,
      sessions: 0,
      first: undefined,
      last: undefined,
      kinds: [],
      rules: [],
    });
  });
});

describe('formatRefusalReport', () => {
  it('prints nothing for an empty log', () => {
    // `guardrails report` prints this after the decision report, and a repo
    // whose fixers were never refused should see no extra section at all.
    expect(formatRefusalReport(summarizeRefusals([]))).toBe('');
  });

  it('prints the refusals by kind and by rule id', () => {
    const text = formatRefusalReport(
      summarizeRefusals([
        record({
          kind: 'scope',
          session: 'a',
          rules: ['fallow/code-duplication'],
        }),
        record({
          kind: 'scope',
          session: 'b',
          at: '2026-12-04T11:00:00.000Z',
          rules: ['fallow/code-duplication', 'no-console'],
        }),
        record({ kind: 'read', session: 'a', rules: ['no-console'] }),
      ]),
    );
    expect(text).toBe(
      [
        '',
        'guardrails refusal log — 3 refusal(s) across 2 session(s), ' +
          '2026-12-04T10:00:00.000Z .. 2026-12-04T11:00:00.000Z',
        '',
        'by kind',
        '  scope  2',
        '  read  1',
        '',
        'by rule (the rule ids in the open manifests when the fixer was refused)',
        '  fallow/code-duplication  2',
        '  no-console  2',
        '',
      ].join('\n'),
    );
  });

  it('stops listing rules after the top 10', () => {
    const rules = Array.from(
      { length: 11 },
      (_, index) => `rule-${String(index).padStart(2, '0')}`,
    );
    const text = formatRefusalReport(summarizeRefusals([record({ rules })]));
    expect(text).toContain('rule-09');
    expect(text).not.toContain('rule-10');
  });
});
