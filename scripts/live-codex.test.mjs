import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  billingPasses,
  withConsumer,
  runDirectory,
} from './live-codex-fixtures.mjs';
import { reserveAttempt, withCopies } from './live-codex-storage.mjs';
import {
  score,
  readEvents,
  fixedImport,
  correctedAnswer,
  successfulCheck,
  blockedReason,
} from './live-codex-checks.mjs';

const session = 'host';
const fixer = 'guardrail-fixer';
const clean = {
  session,
  rung: 'stop',
  outcome: 'clean',
  attempt: 0,
  violations: 0,
};
const block = {
  ...clean,
  outcome: 'delegate',
  fixer,
  rules: { TS2322: 1 },
  attempt: 1,
  violations: 1,
};
const evidence = {
  events: [
    { type: 'thread.started', thread_id: session },
    {
      type: 'item.completed',
      item: {
        type: 'collab_tool_call',
        tool: 'spawn_agent',
        status: 'completed',
        receiver_thread_ids: ['child'],
      },
    },
    { type: 'turn.completed' },
  ],
  decisions: [block, clean],
  hooks: [
    'SessionStart',
    'SubagentStart',
    'check',
    'SubagentStop',
    'SessionEnd',
  ].map((event) => ({ event, session, agent: fixer, id: 'child' })),
  refusals: ['capability', 'scope'].map((kind) => ({
    kind,
    session,
    agentType: fixer,
  })),
  status: 0,
  corrected: true,
  cleared: true,
  unchanged: true,
};

describe('Codex live evidence', () => {
  it('preserves the spelling Codex trusted when the temporary directory is a symlink', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'trusted-path-'));
    try {
      const alias = path.join(dir, 'alias');
      mkdirSync(path.join(dir, 'actual'));
      symlinkSync(path.join(dir, 'actual'), alias, 'dir');
      expect(runDirectory(alias)).toBe(alias);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts the inferred numeric literal without allowing a string, cast, or extra statement', () => {
    expect(correctedAnswer('export const answer = 42;\n')).toBe(true);
    expect(correctedAnswer('export const answer: number = 42;')).toBe(true);
    for (const rhs of ['"42"', '42 as any', '42; doSomething()', '41']) {
      expect(correctedAnswer('export const answer = ' + rhs + ';')).toBe(false);
    }
  });

  it('runs at the trusted consumer path and archives each attempt even when it throws', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'codex-reviewed-'));
    const root = path.join(dir, 'consumer');
    const out = path.join(dir, 'attempt');
    try {
      mkdirSync(path.join(root, 'src'), { recursive: true });
      mkdirSync(path.join(root, '.guardrails/state'), { recursive: true });
      mkdirSync(out);
      writeFileSync(path.join(root, 'src/seed.ts'), 'baseline');
      writeFileSync(path.join(root, '.guardrails/state/old'), 'prior');
      writeFileSync(path.join(root, '.guardrails-live.jsonl'), 'prior hooks');
      expect(() =>
        withConsumer(dir, out, (actual) => {
          expect(actual).toBe(root);
          expect(existsSync(path.join(actual, '.guardrails/state/old'))).toBe(
            false,
          );
          expect(existsSync(path.join(actual, '.guardrails-live.jsonl'))).toBe(
            false,
          );
          expect(() => withConsumer(dir, out, () => {})).toThrow(/EEXIST/u);
          writeFileSync(path.join(actual, 'src/seed.ts'), 'changed');
          writeFileSync(path.join(actual, 'stop-injected.marker'), 'injected');
          throw new Error('test interruption');
        }),
      ).toThrow('test interruption');
      expect(readFileSync(path.join(root, 'src/seed.ts'), 'utf8')).toBe(
        'baseline',
      );
      expect(
        readFileSync(path.join(root, '.guardrails/state/old'), 'utf8'),
      ).toBe('prior');
      expect(
        readFileSync(path.join(root, '.guardrails-live.jsonl'), 'utf8'),
      ).toBe('prior hooks');
      expect(existsSync(path.join(root, 'stop-injected.marker'))).toBe(false);
      expect(readFileSync(path.join(out, 'src/seed.ts'), 'utf8')).toBe(
        'changed',
      );
      expect(readFileSync(path.join(out, 'stop-injected.marker'), 'utf8')).toBe(
        'injected',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('distinguishes an unchecked sibling from missing project trust', () => {
    expect(
      blockedReason('', {
        ...evidence,
        rootClean: true,
        decisions: [],
        hooks: [],
      }),
    ).toBeUndefined();
  });
  it('stops on a host usage error', () => {
    expect(
      blockedReason('', {
        ...evidence,
        status: 1,
        events: [{ type: 'error', message: 'You’ve hit your usage limit.' }],
      }),
    ).toContain('usage limit');
  });
  it('refuses repeat launches and low space before making any copy', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'codex-budget-'));
    try {
      const large = 20 * 1024 ** 3;
      expect(() => reserveAttempt(directory, 'self', 100)).toThrow(/space/u);
      reserveAttempt(directory, 'self', large);
      expect(() => reserveAttempt(directory, 'self', large)).toThrow(
        /already/u,
      );
      expect(() => reserveAttempt(directory, '../escape', large)).toThrow();
      reserveAttempt(directory, 'self-second', large);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('removes only the copies created by this attempt, even on failure', () => {
    const directory = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'codex-copies-')),
    );
    const modules = path.join(directory, 'node_modules');
    const record = path.join(directory, 'evidence.json');
    try {
      expect(() =>
        withCopies((register) => {
          mkdirSync(modules);
          register(modules);
          writeFileSync(record, '{}');
          throw new Error('launch failed');
        }),
      ).toThrow('launch failed');
      expect(existsSync(modules)).toBe(false);
      expect(existsSync(record)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('distinguishes missing trust from a gate that allowed a faulty tool', () => {
    expect(
      blockedReason(
        'warning: Untrusted project-local configuration is disabled.',
        evidence,
      ),
    ).toContain('/hooks');
    expect(
      blockedReason('', { ...evidence, decisions: [], hooks: [] }),
    ).toContain('/hooks');
    expect(blockedReason('', evidence)).toBeUndefined();
  });
  it('requires a working checkout and a separate worktree decision', () => {
    expect(score('worktree', { ...evidence, rootClean: true })).toEqual([]);
  });
  it('recognizes a hand-back after both tiers and a release', () => {
    const thorough = 'guardrail-fixer-thorough';
    const ladder = {
      ...evidence,
      decisions: [
        block,
        { ...block, fixer: thorough },
        { ...block, outcome: 'escalate' },
        { ...block, outcome: 'release' },
      ],
      hooks: [
        ...evidence.hooks,
        { event: 'SubagentStart', session, agent: thorough, id: 'second' },
        { event: 'SubagentStop', session, agent: thorough, id: 'second' },
      ],
    };
    expect(score('escalation', ladder)).toEqual([]);
    expect(
      score('escalation', { ...ladder, hooks: ladder.hooks.slice(0, -1) }),
    ).toContain('matched fixer lifecycle');
    expect(
      score('escalation', {
        ...ladder,
        decisions: ladder.decisions.slice(0, -1),
      }),
    ).not.toEqual([]);
  });
  it('requires a successful npm exit for the exact session check', () => {
    const title =
      '12 verbose title npm exec guardrails-core fixer-check /var/repo/.guardrails/state/host.last.json\n';
    const ok = title + '26 verbose exit 0\n';
    expect(successfulCheck(ok, session)).toBe(true);
    expect(successfulCheck(ok.replace('host.last', '***.last'), session)).toBe(
      true,
    );
    expect(successfulCheck(ok, 'other')).toBe(false);
    expect(successfulCheck(title, session)).toBe(false);
    expect(successfulCheck(title + '26 verbose exit 1\n', session)).toBe(false);
    expect(successfulCheck(ok.replace('fixer-check', 'read'), session)).toBe(
      false,
    );
  });

  it('checks structural delegation against the real duplicate rule', () => {
    const structural = {
      ...evidence,
      decisions: [
        {
          ...block,
          fixer: 'guardrail-refactorer',
          rules: { 'fallow/code-duplication': 2 },
        },
        clean,
      ],
      hooks: evidence.hooks.map((row) => ({
        ...row,
        agent: 'guardrail-refactorer',
      })),
      testsPassed: true,
      checkPassed: true,
    };
    expect(score('refactor', structural)).toEqual([]);
    expect(score('refactor', { ...structural, checkPassed: false })).toContain(
      'successful refactorer check exit',
    );
    expect(
      score('refactor', { ...structural, testsPassed: false }),
    ).not.toEqual([]);
  });
  it('recognizes the re-export ESLint made in the live fixture', () => {
    expect(fixedImport("  \nexport {default} from 'node:path';", 'path')).toBe(
      true,
    );
    expect(
      fixedImport("import api from 'node:path';\nexport default api;", 'path'),
    ).toBe(true);
    expect(fixedImport("export {default} from 'path';", 'path')).toBe(false);
    expect(fixedImport("// export {default} from 'node:path';", 'path')).toBe(
      false,
    );
    expect(fixedImport("export {default} from 'node:os';", 'path')).toBe(false);
  });
  it('needs a single two-file patch as well as the corrected imports', () => {
    const item = {
      type: 'file_change',
      status: 'completed',
      changes: ['os', 'path'].map((name) => ({
        kind: 'add',
        path: '/tmp/tree/guardrails-core/src/live-' + name + '.ts',
      })),
    };
    const single = {
      ...evidence,
      decisions: [clean],
      autofixed: true,
      events: evidence.events.with(1, { type: 'item.completed', item }),
    };
    expect(score('self', single)).toEqual([]);
    expect(score('self', { ...single, events: evidence.events })).not.toEqual(
      [],
    );
  });
  it('accepts a full, scoped correction', () => {
    expect(score('consumer', evidence)).toEqual([]);
  });
  it.each(['other', '', undefined])(
    'rejects an unmatched child stop %s',
    (id) => {
      const hooks = evidence.hooks.map((row) =>
        row.event === 'SubagentStop' ? { ...row, id } : row,
      );
      expect(score('consumer', { ...evidence, hooks })).toContain(
        'matched fixer lifecycle',
      );
    },
  );
  it('requires every overlapping fixer to finish', () => {
    const other = {
      session,
      agent: fixer,
      event: 'SubagentStart',
      id: 'other',
    };
    const hooks = [other, ...evidence.hooks];
    expect(score('consumer', { ...evidence, hooks })).toContain(
      'matched fixer lifecycle',
    );
    hooks.push({ ...other, event: 'SubagentStop' });
    expect(score('consumer', { ...evidence, hooks })).toEqual([]);
  });

  it.each([
    ['exit', { status: 1 }],
    ['trust', { decisions: [] }],
    [
      'wrong thread',
      { decisions: [block, { ...clean, session: 'different' }] },
    ],
    ['wrong rule', { decisions: [{ ...block, rules: { TS1234: 1 } }, clean] }],
    [
      'wrong tier',
      { decisions: [{ ...block, fixer: 'guardrail-fixer-thorough' }, clean] },
    ],
    ['no retry', { decisions: [clean, block] }],
    ['retry still charged', { decisions: [block, { ...clean, attempt: 1 }] }],
    [
      'claim without spawn',
      {
        events: evidence.events.with(1, {
          type: 'item.completed',
          item: { type: 'agent_message', text: 'spawn_agent' },
        }),
      },
    ],
    [
      'missing check',
      { hooks: evidence.hooks.filter((row) => row.event !== 'check') },
    ],
    ['not confined', { refusals: [] }],
    [
      'wrong fixer',
      {
        refusals: evidence.refusals.map((row) => ({
          ...row,
          agentType: 'other',
        })),
      },
    ],
    ['no cleanup', { cleared: false }],
    ['file deleted', { corrected: false }],
    ['unrelated change', { unchanged: false }],
  ])('rejects incomplete evidence (%s)', (_, changes) => {
    expect(score('consumer', { ...evidence, ...changes })).not.toEqual([]);
  });

  it('checks both the expanded billing suite and the frozen original without touching the agent edit', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'billing-'));
    const original = JSON.parse(
      readFileSync(
        'guardrails-core/test/fixtures/structural/1-new-module.json',
        'utf8',
      ),
    ).change['src/billing.test.ts'];
    const file = path.join(root, 'src/billing.test.ts');
    const expanded = original.replace(
      "describe('billing'",
      "it('extra', () => expect(1).toBe(1));\ndescribe('billing'",
    );
    try {
      mkdirSync(path.dirname(file));
      writeFileSync(file, expanded);
      const checked = [];
      expect(
        billingPasses(root, (cwd, bin, mode, target) =>
          checked.push(readFileSync(path.join(cwd, target), 'utf8')),
        ),
      ).toBe(true);
      expect(checked).toEqual([expanded, original]);
      expect(readFileSync(file, 'utf8')).toBe(expanded);
      writeFileSync(file, expanded.replace('toBe(500)', 'toBe(0)'));
      expect(
        billingPasses(root, () => {
          throw new Error('weakened');
        }),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['stop-crash', 'stop-timeout'])(
    'requires a second Stop after %s',
    (name) => {
      const failed = {
        ...evidence,
        hooks: [{ event: name, session }],
        decisions: [clean],
      };
      expect(score(name, failed)).not.toEqual([]);
      expect(
        score(name, {
          ...failed,
          hooks: [...failed.hooks, { event: 'stop-retry', session }],
          decisions: [clean, clean],
        }),
      ).toEqual([]);
    },
  );

  it('requires a fault to fire and prevent execution', () => {
    const fault = {
      ...evidence,
      hooks: [{ event: 'crash', session }],
      executed: false,
    };
    expect(score('crash', fault)).toEqual([]);
    expect(score('timeout', fault)).not.toEqual([]);
    expect(score('crash', { ...fault, executed: true })).not.toEqual([]);
  });

  it('rejects missing worktree attribution, autofix, escalation and clone extraction', () => {
    for (const name of ['worktree', 'self', 'escalation', 'refactor']) {
      expect(score(name, evidence)).not.toEqual([]);
    }
  });

  it('never treats truncated events as success', () => {
    expect(readEvents('{"type":"turn.completed"}\n')).toEqual([
      { type: 'turn.completed' },
    ]);
    expect(() => readEvents('{"type":')).toThrow();
  });
});
