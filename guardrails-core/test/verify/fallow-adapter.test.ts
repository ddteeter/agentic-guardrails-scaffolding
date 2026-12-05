import { describe, expect, it } from 'vitest';

import {
  parseFallowCloneGroups,
  parseFallowDupesJson,
  parseFallowHealthJson,
} from '../../src/verify/fallow-adapter.js';

/**
 * A minimal `fallow dupes --format json` envelope. Only the fields the adapter
 * reads are modelled; the real report carries `stats`, `next_steps` and a
 * `fragment` per instance, all deliberately ignored (see the adapter header).
 */
function report(
  groups: {
    instances: { file: string; start_line: number; end_line?: number }[];
    line_count?: number;
  }[],
): string {
  return JSON.stringify({
    kind: 'dupes',
    schema_version: 7,
    clone_groups: groups.map((group) => ({
      line_count: group.line_count ?? 5,
      token_count: 55,
      fingerprint: 'dup:a61775a0',
      instances: group.instances.map((instance) => ({
        ...instance,
        end_line: instance.end_line ?? instance.start_line + 4,
        fragment: 'irrelevant',
      })),
    })),
  });
}

const crossFile = report([
  {
    instances: [
      { file: 'src/a.ts', start_line: 1 },
      { file: 'src/b.ts', start_line: 1 },
    ],
  },
]);

describe('parseFallowDupesJson', () => {
  it('reports every instance of a group when one side is in the changed set', () => {
    // The whole point of the scoping rule: a fixer shown only the changed half
    // of a clone pair has no way to deduplicate it.
    const violations = parseFallowDupesJson(crossFile, ['src/b.ts']);

    expect(violations.map((violation) => violation.file)).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
  });

  it('drops a group that touches nothing in the changed set', () => {
    // Without this, every commit re-reports every pre-existing clone in the
    // repository -- the failure --mode=commit already solves for the others.
    expect(parseFallowDupesJson(crossFile, ['src/unrelated.ts'])).toEqual([]);
  });

  it('reports nothing when nothing changed', () => {
    expect(parseFallowDupesJson(crossFile, [])).toEqual([]);
  });

  it('names the sibling sites, so one violation is actionable alone', () => {
    const [first] = parseFallowDupesJson(crossFile, ['src/a.ts']);

    expect(first?.message).toContain('src/b.ts:1');
    expect(first?.message).not.toContain('src/a.ts:1');
  });

  it('carries the line, the rule id and the loose-class metadata', () => {
    const [first] = parseFallowDupesJson(crossFile, ['src/a.ts']);

    expect(first).toMatchObject({
      ruleId: 'fallow/code-duplication',
      file: 'src/a.ts',
      line: 1,
      severity: 'error',
      fixable: false,
      tool: 'dupes',
    });
  });

  it('states the size of the duplication', () => {
    const [first] = parseFallowDupesJson(
      report([
        {
          line_count: 11,
          instances: [
            { file: 'src/a.ts', start_line: 1 },
            { file: 'src/b.ts', start_line: 40 },
          ],
        },
      ]),
      ['src/a.ts'],
    );

    expect(first?.message).toContain('11 lines');
  });

  it('handles a group with three instances', () => {
    const violations = parseFallowDupesJson(
      report([
        {
          instances: [
            { file: 'src/a.ts', start_line: 1 },
            { file: 'src/b.ts', start_line: 2 },
            { file: 'src/c.ts', start_line: 3 },
          ],
        },
      ]),
      ['src/c.ts'],
    );

    expect(violations).toHaveLength(3);
    expect(violations[0]?.message).toContain('src/b.ts:2, src/c.ts:3');
  });

  it('keeps groups independent of one another', () => {
    const violations = parseFallowDupesJson(
      report([
        {
          instances: [
            { file: 'src/a.ts', start_line: 1 },
            { file: 'src/b.ts', start_line: 1 },
          ],
        },
        {
          instances: [
            { file: 'src/x.ts', start_line: 9 },
            { file: 'src/y.ts', start_line: 9 },
          ],
        },
      ]),
      ['src/x.ts'],
    );

    expect(violations.map((violation) => violation.file)).toEqual([
      'src/x.ts',
      'src/y.ts',
    ]);
  });

  it('returns nothing for output that is not JSON', () => {
    // A crashed analyzer must never read as a clean one; the orchestrator's
    // spawn tracker owns that signal, so the adapter just stays quiet.
    expect(parseFallowDupesJson('not json at all', ['src/a.ts'])).toEqual([]);
  });

  it('returns nothing for JSON of the wrong shape', () => {
    expect(parseFallowDupesJson('{"clone_groups":"nope"}', ['a.ts'])).toEqual(
      [],
    );
    expect(parseFallowDupesJson('[]', ['a.ts'])).toEqual([]);
    expect(parseFallowDupesJson('null', ['a.ts'])).toEqual([]);
  });

  it('skips a group whose instances are not the documented shape', () => {
    // A schema change upstream must degrade to "no findings", not to a throw
    // that takes the whole verify run down.
    const malformed = JSON.stringify({
      clone_groups: [
        { instances: [{ file: 'src/a.ts' }, { file: 'src/b.ts' }] },
        {
          instances: [
            { file: 'src/x.ts', start_line: 1 },
            { file: 'src/y.ts', start_line: 1 },
          ],
        },
      ],
    });

    expect(parseFallowDupesJson(malformed, ['src/a.ts', 'src/x.ts'])).toEqual([
      expect.objectContaining({ file: 'src/x.ts' }),
      expect.objectContaining({ file: 'src/y.ts' }),
    ]);
  });

  it('omits the size when the report carries no line count', () => {
    // The size is decoration; a report that drops the field must still yield an
    // actionable violation rather than an "(undefined lines)" one.
    const sizeless = JSON.stringify({
      clone_groups: [
        {
          instances: [
            { file: 'src/a.ts', start_line: 1 },
            { file: 'src/b.ts', start_line: 1 },
          ],
        },
      ],
    });
    const [first] = parseFallowDupesJson(sizeless, ['src/a.ts']);

    expect(first?.message).toContain('Duplicated code, also at src/b.ts:1');
  });

  it('ends the message by saying a reshape is not a fix', () => {
    // The gate's clone evidence check (clone-check.ts) re-blocks a group that
    // stops matching while both copies remain, so the finding says so up
    // front rather than leaving the fixer to learn it from a second block.
    const [first] = parseFallowDupesJson(
      report([
        {
          instances: [
            { file: 'src/a.ts', start_line: 1 },
            { file: 'src/b.ts', start_line: 1 },
          ],
        },
      ]),
      ['src/a.ts'],
    );

    expect(first?.message).toMatch(
      /likely to diverge\. Editing a copy until the match breaks is not a fix: the gate checks that a copy was removed\.$/,
    );
  });

  it('caps how many sibling sites one message names', () => {
    // A generated file matching itself dozens of times must not become the
    // whole manifest.
    const instances = Array.from({ length: 12 }, (_, index) => ({
      file: `src/f${index}.ts`,
      start_line: index + 1,
    }));
    const [first] = parseFallowDupesJson(report([{ instances }]), [
      'src/f0.ts',
    ]);

    expect(first?.message).toContain('src/f8.ts:9');
    expect(first?.message).not.toContain('src/f9.ts:10');
  });

  it('skips an instance missing its file, rather than reporting a nameless site', () => {
    const nameless = JSON.stringify({
      clone_groups: [
        {
          instances: [{ start_line: 1 }, { file: 'src/b.ts', start_line: 1 }],
        },
      ],
    });

    expect(parseFallowDupesJson(nameless, ['src/b.ts'])).toEqual([]);
  });

  it('skips an instance whose file is not a string', () => {
    const wrongType = JSON.stringify({
      clone_groups: [
        {
          instances: [
            { file: 42, start_line: 1 },
            { file: 'src/b.ts', start_line: 1 },
          ],
        },
      ],
    });

    expect(parseFallowDupesJson(wrongType, ['src/b.ts'])).toEqual([]);
  });

  it('drops a group where only SOME instances parse', () => {
    // The all-or-nothing rule, stated as its own case. Reporting the readable
    // half of a group would name fewer sites than the clone actually has,
    // which is the one thing a duplication finding must not do -- a fixer that
    // deduplicates two of three copies has left the bug in.
    const partial = JSON.stringify({
      clone_groups: [
        {
          instances: [
            { file: 'src/a.ts', start_line: 1 },
            { file: 'src/b.ts' },
          ],
        },
      ],
    });

    expect(parseFallowDupesJson(partial, ['src/a.ts'])).toEqual([]);
  });

  it('skips a group whose instances field is not an array', () => {
    const notArray = JSON.stringify({
      clone_groups: [{ instances: { file: 'src/a.ts', start_line: 1 } }],
    });

    expect(parseFallowDupesJson(notArray, ['src/a.ts'])).toEqual([]);
  });

  it('skips a group that is not an object at all', () => {
    expect(parseFallowDupesJson('{"clone_groups":[null,7]}', ['a.ts'])).toEqual(
      [],
    );
  });

  it('reports a clean tree as no violations', () => {
    expect(parseFallowDupesJson(report([]), ['src/a.ts'])).toEqual([]);
  });
});

describe('parseFallowCloneGroups', () => {
  it('hands back every usable group, in scope or not, with its spans', () => {
    const groups = parseFallowCloneGroups(
      report([
        {
          line_count: 7,
          instances: [
            { file: 'src/a.ts', start_line: 3, end_line: 9 },
            { file: 'src/b.ts', start_line: 20, end_line: 26 },
          ],
        },
        {
          instances: [
            { file: 'src/x.ts', start_line: 1 },
            { file: 'src/y.ts', start_line: 11 },
          ],
        },
      ]),
    );

    expect(groups).toEqual([
      {
        lineCount: 7,
        instances: [
          { file: 'src/a.ts', start: 3, end: 9 },
          { file: 'src/b.ts', start: 20, end: 26 },
        ],
      },
      {
        lineCount: 5,
        instances: [
          { file: 'src/x.ts', start: 1, end: 5 },
          { file: 'src/y.ts', start: 11, end: 15 },
        ],
      },
    ]);
  });

  it('ends a span at start_line + line_count - 1 when end_line is absent', () => {
    const groups = parseFallowCloneGroups(
      JSON.stringify({
        clone_groups: [
          {
            line_count: 6,
            instances: [
              { file: 'src/a.ts', start_line: 10 },
              { file: 'src/b.ts', start_line: 30, end_line: 'late' },
            ],
          },
        ],
      }),
    );

    expect(groups?.[0]?.instances).toEqual([
      { file: 'src/a.ts', start: 10, end: 15 },
      { file: 'src/b.ts', start: 30, end: 35 },
    ]);
  });

  it('ends a span at its start when neither end_line nor line_count is there', () => {
    const groups = parseFallowCloneGroups(
      JSON.stringify({
        clone_groups: [
          {
            instances: [
              { file: 'src/a.ts', start_line: 10 },
              { file: 'src/b.ts', start_line: 30, end_line: 33 },
            ],
          },
        ],
      }),
    );

    // Without line_count, the group's size is its longest instance.
    expect(groups).toEqual([
      {
        lineCount: 4,
        instances: [
          { file: 'src/a.ts', start: 10, end: 10 },
          { file: 'src/b.ts', start: 30, end: 33 },
        ],
      },
    ]);
  });

  it('takes the size from the instances when line_count is not a number', () => {
    const groups = parseFallowCloneGroups(
      JSON.stringify({
        clone_groups: [
          {
            line_count: 'seven',
            instances: [
              { file: 'src/a.ts', start_line: 3, end_line: 9 },
              { file: 'src/b.ts', start_line: 20, end_line: 26 },
            ],
          },
        ],
      }),
    );

    expect(groups?.[0]?.lineCount).toBe(7);
  });

  it('skips a group whose instances do not all parse', () => {
    const groups = parseFallowCloneGroups(
      JSON.stringify({
        clone_groups: [
          { instances: [{ file: 'src/a.ts' }, { file: 'src/b.ts' }] },
          null,
        ],
      }),
    );

    expect(groups).toEqual([]);
  });

  it('is undefined for output that is not a dupes report', () => {
    // "No report" must never read as "every group is gone".
    expect(parseFallowCloneGroups('not json at all')).toBeUndefined();
    expect(parseFallowCloneGroups('{"clone_groups":"nope"}')).toBeUndefined();
  });

  it('is empty for a clean report', () => {
    expect(parseFallowCloneGroups(report([]))).toEqual([]);
  });
});

/**
 * A minimal `fallow health --complexity --format json` envelope. Only the
 * fields the adapter reads are modelled, plus `severity` and `actions` so the
 * fixture looks like what fallow actually prints; `vital_signs`,
 * `large_functions` and `next_steps` are deliberately ignored.
 */
function healthReport(
  findings: {
    path: string;
    name: string;
    line?: number;
    cyclomatic?: number;
    cognitive?: number;
    exceeded: string;
  }[],
): string {
  return JSON.stringify({
    kind: 'health',
    schema_version: 7,
    findings: findings.map((finding) => ({
      col: 0,
      line_count: 40,
      severity: 'moderate',
      actions: [],
      line: 10,
      cyclomatic: 22,
      cognitive: 17,
      ...finding,
    })),
    summary: {
      functions_above_threshold: findings.length,
      max_cyclomatic_threshold: 20,
      max_cognitive_threshold: 15,
      max_crap_threshold: 30,
    },
  });
}

function healthRuleIdsFor(exceeded: string): string[] {
  const { violations } = parseFallowHealthJson(
    healthReport([{ path: 'src/a.ts', name: 'big', exceeded }]),
    ['src/a.ts'],
  );
  return violations.map((violation) => violation.ruleId);
}

describe('parseFallowHealthJson', () => {
  it.each([
    ['cyclomatic', 'fallow/high-cyclomatic-complexity'],
    ['cognitive', 'fallow/high-cognitive-complexity'],
    ['both', 'fallow/high-complexity'],
    ['all', 'fallow/high-complexity'],
    // The *_crap values report only their complexity half: CRAP needs fresh
    // coverage, which the commit rung does not have.
    ['cyclomatic_crap', 'fallow/high-cyclomatic-complexity'],
    ['cognitive_crap', 'fallow/high-cognitive-complexity'],
  ])('maps exceeded=%s to %s', (exceeded, ruleId) => {
    expect(healthRuleIdsFor(exceeded)).toEqual([ruleId]);
  });

  it('drops a CRAP-only finding', () => {
    expect(healthRuleIdsFor('crap')).toEqual([]);
  });

  it('drops a finding whose exceeded value it does not know', () => {
    // Includes a prototype key, so a plain-object lookup table would be wrong.
    expect(healthRuleIdsFor('something_new')).toEqual([]);
    expect(healthRuleIdsFor('constructor')).toEqual([]);
  });

  it('drops a finding outside the changed set', () => {
    const { violations } = parseFallowHealthJson(
      healthReport([
        { path: 'src/a.ts', name: 'inScope', exceeded: 'cognitive' },
        { path: 'src/untouched.ts', name: 'outOfScope', exceeded: 'cognitive' },
      ]),
      ['src/a.ts'],
    );

    expect(violations.map((violation) => violation.file)).toEqual(['src/a.ts']);
  });

  it('reports nothing when nothing changed, but still reads the report', () => {
    expect(
      parseFallowHealthJson(
        healthReport([{ path: 'src/a.ts', name: 'big', exceeded: 'both' }]),
        [],
      ),
    ).toEqual({ violations: [], isReport: true });
  });

  it('locates the violation at the function and carries the loose-class metadata', () => {
    const { violations } = parseFallowHealthJson(
      healthReport([
        { path: 'src/a.ts', name: 'big', line: 42, exceeded: 'cognitive' },
      ]),
      ['src/a.ts'],
    );

    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: 'fallow/high-cognitive-complexity',
        file: 'src/a.ts',
        line: 42,
        severity: 'error',
        fixable: false,
        tool: 'complexity',
      }),
    ]);
  });

  it('names the function, both scores and both thresholds, and says not to suppress', () => {
    const { violations } = parseFallowHealthJson(
      healthReport([
        {
          path: 'src/a.ts',
          name: 'runCommitGate',
          cyclomatic: 18,
          cognitive: 16,
          exceeded: 'cognitive',
        },
      ]),
      ['src/a.ts'],
    );

    expect(violations[0]?.message).toBe(
      '`runCommitGate` is over the complexity threshold: cyclomatic 18 ' +
        '(limit 20), cognitive 16 (limit 15). Extract helper functions to ' +
        'split it; do not suppress it with a fallow-ignore comment.',
    );
  });

  it('skips a malformed finding and keeps the rest', () => {
    const malformed = JSON.stringify({
      findings: [
        { path: 'src/a.ts', line: 1, cyclomatic: 30, cognitive: 30 },
        null,
        {
          path: 'src/a.ts',
          name: 'big',
          line: '1',
          cyclomatic: 30,
          cognitive: 30,
          exceeded: 'both',
        },
        {
          path: 42,
          name: 'big',
          line: 1,
          cyclomatic: 30,
          cognitive: 30,
          exceeded: 'both',
        },
        {
          path: 'src/a.ts',
          name: 7,
          line: 1,
          cyclomatic: 30,
          cognitive: 30,
          exceeded: 'both',
        },
        {
          path: 'src/a.ts',
          name: 'big',
          line: 1,
          cyclomatic: '30',
          cognitive: 30,
          exceeded: 'both',
        },
        {
          path: 'src/a.ts',
          name: 'big',
          line: 1,
          cyclomatic: 30,
          cognitive: '30',
          exceeded: 'both',
        },
        {
          path: 'src/a.ts',
          name: 'kept',
          line: 5,
          cyclomatic: 30,
          cognitive: 30,
          exceeded: 'both',
        },
      ],
      summary: { max_cyclomatic_threshold: 20, max_cognitive_threshold: 15 },
    });

    const { violations, isReport } = parseFallowHealthJson(malformed, [
      'src/a.ts',
    ]);

    expect(isReport).toBe(true);
    expect(violations.map((violation) => violation.line)).toEqual([5]);
  });

  it('reads a clean tree as a report with no violations', () => {
    expect(parseFallowHealthJson(healthReport([]), ['src/a.ts'])).toEqual({
      violations: [],
      isReport: true,
    });
  });

  it.each([
    ['not JSON', 'not json at all'],
    ['an array', '[]'],
    ['null', 'null'],
    ['findings not an array', '{"findings":{},"summary":{}}'],
    [
      'no summary',
      '{"findings":[{"path":"src/a.ts","name":"big","line":1,"cyclomatic":30,"cognitive":30,"exceeded":"both"}]}',
    ],
    [
      'a summary without thresholds',
      '{"findings":[],"summary":{"max_cognitive_threshold":15}}',
    ],
    [
      'a non-numeric cognitive threshold',
      '{"findings":[],"summary":{"max_cyclomatic_threshold":20,"max_cognitive_threshold":"15"}}',
    ],
  ])('reads %s as no report at all', (_, stdout) => {
    // The runner turns `isReport: false` plus a non-zero exit into
    // analyzer-failed, so a crash or a schema change upstream is loud rather
    // than a clean complexity check.
    expect(parseFallowHealthJson(stdout, ['src/a.ts'])).toEqual({
      violations: [],
      isReport: false,
    });
  });
});
