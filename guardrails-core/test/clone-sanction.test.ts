import { describe, expect, it } from 'vitest';

import { auditSource, findingKey } from '../src/audit.js';
import type { CloneGroup } from '../src/clone-evidence.js';
import {
  CLONE_DIRECTIVE,
  type CloneDerivation,
  directiveFor,
  entriesFor,
  formatSanctionReport,
  namedGroups,
  proposeCloneSanctions,
  withDirectives,
  withoutCloneReport,
} from '../src/clone-sanction.js';
import type { SanctionedSuppression } from '../src/config.js';
import type { SanctionProposalContext } from '../src/sanction-proposal.js';
import {
  ADDED_SUPPRESSION_RULE,
  CLONE_RESHAPED_RULE,
  DUPLICATION_RULE,
  type Violation,
} from '../src/violation.js';

/**
The `hook-io.ts` shape: one directive already above the declaration, and a
second clone that starts at the first field.
*/
const HOOK_SHAPE = [
  CLONE_DIRECTIVE,
  'export interface HookInput {',
  '  sessionId?: string;',
  '  cwd?: string;',
  '}',
].join('\n');

const HOOK_KEY = `src/hook.ts|analyzer-ignore|${CLONE_DIRECTIVE}`;

const PLAIN = ['export interface Plain {', '  alpha?: string;', '}'].join('\n');

function site(
  file: string,
  line: number,
  ruleId = DUPLICATION_RULE,
): Violation {
  return {
    ruleId,
    file,
    line,
    message: 'Duplicated code',
    severity: 'error',
    fixable: false,
    tool: 'dupes',
  };
}

function pair(first = 'src/a.ts', second = 'src/b.ts'): CloneGroup {
  return {
    lineCount: 2,
    instances: [
      { file: first, start: 2, end: 3 },
      { file: second, start: 2, end: 3 },
    ],
  };
}

function context(
  sources: Record<string, string>,
  sanctions: SanctionedSuppression[] = [],
): SanctionProposalContext {
  return {
    readSource: (file) => sources[file],
    sanctions,
    files: [],
  };
}

describe('directiveFor', () => {
  it('goes directly above a clone that starts at its declaration', () => {
    expect(directiveFor('src/a.ts', PLAIN, 1)).toEqual({
      file: 'src/a.ts',
      line: 1,
      text: 'export interface Plain {',
      directive: CLONE_DIRECTIVE,
    });
  });

  it('goes above the field a clone starts at, indented like it', () => {
    // fallow's next-line marker covers only the line below it: above the
    // declaration it hides nothing and is reported stale (#365).
    expect(directiveFor('src/hook.ts', HOOK_SHAPE, 3)).toEqual({
      file: 'src/hook.ts',
      line: 3,
      text: 'sessionId?: string;',
      directive: `  ${CLONE_DIRECTIVE}`,
    });
  });

  it('keeps a tab indent as it is', () => {
    const source = 'export interface T {\n\talpha?: string;\n}';

    expect(directiveFor('src/a.ts', source, 2)).toMatchObject({
      directive: `\t${CLONE_DIRECTIVE}`,
    });
  });

  it('refuses a line under another suppression, naming it', () => {
    // Between the two, the other directive would cover ours instead of its
    // code; above it, ours would cover the other directive and hide nothing.
    const source = [
      'export interface T {',
      '  // eslint-disable-next-line some/rule',
      '  alpha?: string;',
      '}',
    ].join('\n');

    expect(directiveFor('src/a.ts', source, 3)).toEqual({
      file: 'src/a.ts',
      line: 3,
      blocked:
        'the line above it holds `// eslint-disable-next-line some/rule`, ' +
        'and a directive between them would break it',
    });
  });

  it('does not take a doc comment above the line as a suppression', () => {
    const source = [
      'interface T {',
      '  /**',
      '   * Documented.',
      '   */',
      '  alpha?: string;',
      '}',
    ].join('\n');

    expect(directiveFor('src/a.ts', source, 5)).toMatchObject({
      directive: `  ${CLONE_DIRECTIVE}`,
    });
  });

  it('reads a line past the end of the file as empty', () => {
    expect(directiveFor('src/a.ts', 'const a = 1;', 3)).toMatchObject({
      text: '',
      directive: CLONE_DIRECTIVE,
    });
  });
});

describe('withDirectives', () => {
  it('puts each directive directly above its own line', () => {
    const source = ['one', '  two', 'three', '    four'].join('\n');

    expect(withDirectives(source, [2, 4]).split('\n')).toEqual(
      withDirectives(source, [4, 2]).split('\n'),
    );
    expect(withDirectives(source, [2, 4]).split('\n')).toEqual([
      'one',
      `  ${CLONE_DIRECTIVE}`,
      '  two',
      'three',
      `    ${CLONE_DIRECTIVE}`,
      '    four',
    ]);
  });
});

describe('entriesFor', () => {
  it('derives the key the auditor gives the inserted line', () => {
    const expected = auditSource(
      'src/a.ts',
      `${CLONE_DIRECTIVE}\n${PLAIN}`,
    ).map((finding) => findingKey(finding));

    expect(entriesFor('src/a.ts', PLAIN, [1])).toEqual([
      { key: expected[0], count: 1 },
    ]);
    expect(expected).toEqual([`src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}`]);
  });

  it('counts a directive already in the file under the same key', () => {
    expect(entriesFor('src/hook.ts', HOOK_SHAPE, [3])).toEqual([
      { key: HOOK_KEY, count: 2 },
    ]);
  });

  it('counts two inserts in one file together', () => {
    expect(entriesFor('src/a.ts', PLAIN, [1, 2])).toEqual([
      { key: `src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}`, count: 2 },
    ]);
  });

  it('reads the key off the inserted lines only, not a suppression below them', () => {
    // Inserted above lines 1 and 4, the directives land on lines 1 and 5.
    // Line 3 holds another suppression, which is not part of the grant.
    const source = ['x', '// eslint-disable-next-line r', 'y', 'z'].join('\n');

    expect(entriesFor('src/a.ts', source, [1, 4])).toEqual([
      { key: `src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}`, count: 2 },
    ]);
  });

  it('does not count a directive with another key', () => {
    const source = `// fallow-ignore-next-line complexity\n${PLAIN}`;

    expect(entriesFor('src/a.ts', source, [3])).toEqual([
      { key: `src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}`, count: 1 },
    ]);
  });
});

describe('namedGroups', () => {
  it('names each group a manifest site starts, once', () => {
    const group = pair();
    const other = pair('src/c.ts', 'src/d.ts');

    expect(
      namedGroups([site('src/a.ts', 2), site('src/b.ts', 2)], [other, group]),
    ).toEqual({ groups: [group], missing: [], reshaped: 0 });
  });

  it('ignores other rules, and a site in a file with no clone starting there', () => {
    const group = pair();

    expect(
      namedGroups(
        [
          site('src/a.ts', 2, ADDED_SUPPRESSION_RULE),
          site('src/a.ts', 3),
          site('src/c.ts', 2),
        ],
        [group],
      ),
    ).toEqual({
      groups: [],
      missing: [site('src/a.ts', 3), site('src/c.ts', 2)],
      reshaped: 0,
    });
  });

  it('counts clone-reshaped findings without naming a group', () => {
    expect(
      namedGroups([site('src/a.ts', 2, CLONE_RESHAPED_RULE)], [pair()]),
    ).toEqual({ groups: [], missing: [], reshaped: 1 });
  });
});

describe('withoutCloneReport', () => {
  it('derives no group and no missing site, only the reshaped count', () => {
    expect(
      withoutCloneReport([
        site('src/a.ts', 2, CLONE_RESHAPED_RULE),
        site('src/b.ts', 2, ADDED_SUPPRESSION_RULE),
      ]),
    ).toEqual({ proposals: [], missing: [], reshaped: 1 });
  });
});

describe('proposeCloneSanctions', () => {
  const sources = { 'src/a.ts': PLAIN, 'src/b.ts': PLAIN };

  it('suggests the first instance fallow lists, and offers the other', () => {
    const group = pair();
    const derived = proposeCloneSanctions(
      { groups: [group], missing: [], reshaped: 0 },
      [group],
      context(sources),
    );

    const [proposal] = derived.proposals;
    expect(proposal?.placements.map((placement) => placement.bare)).toEqual([
      group.instances[1],
      group.instances[0],
    ]);
    expect(proposal?.placements[0]?.anchors).toEqual([
      {
        file: 'src/a.ts',
        line: 2,
        text: 'alpha?: string;',
        directive: `  ${CLONE_DIRECTIVE}`,
      },
    ]);
    expect(proposal?.placements[0]?.grants).toEqual([
      {
        file: 'src/a.ts',
        key: `src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}`,
        count: 1,
        budget: 0,
        entry: {
          key: `src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}`,
          reason: '',
        },
        mechanismNote: 'counted and re-derived against the source every run.',
        precedent: 0,
        includesEarlier: false,
      },
    ]);
    expect(proposal?.placements[1]?.anchors[0]?.file).toBe('src/b.ts');
    expect(proposal?.blocked).toEqual([]);
    expect(proposal?.coveredBy).toEqual([]);
  });

  it('annotates all but one of a triple, counting a shared file together', () => {
    const source = ['a', 'b', 'c', 'd', 'e'].join('\n');
    const group: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/a.ts', start: 2, end: 2 },
        { file: 'src/a.ts', start: 4, end: 4 },
        { file: 'src/b.ts', start: 2, end: 2 },
      ],
    };

    const [proposal] = proposeCloneSanctions(
      { groups: [group], missing: [], reshaped: 0 },
      [group],
      context({ 'src/a.ts': source, 'src/b.ts': source }),
    ).proposals;

    expect(proposal?.placements).toHaveLength(3);
    const [suggested] = proposal?.placements ?? [];
    expect(suggested?.anchors.map((anchor) => anchor.line)).toEqual([2, 4]);
    expect(suggested?.grants.map((grant) => grant.count)).toEqual([2]);
    expect(suggested?.grants[0]?.entry.count).toBe(2);
  });

  it('derives one entry per file, counting only that file’s directives', () => {
    const group: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/a.ts', start: 2, end: 2 },
        { file: 'src/b.ts', start: 3, end: 3 },
        { file: 'src/c.ts', start: 2, end: 2 },
      ],
    };
    const neighbor: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/b.ts', start: 3, end: 3 },
        { file: 'src/d.ts', start: 1, end: 1 },
      ],
    };
    const source = ['a', 'b', 'c', 'd'].join('\n');

    const [proposal] = proposeCloneSanctions(
      { groups: [group], missing: [], reshaped: 0 },
      [group, neighbor],
      context({ 'src/a.ts': source, 'src/b.ts': source, 'src/c.ts': source }),
    ).proposals;

    const [suggested] = proposal?.placements ?? [];
    expect(suggested?.grants.map((grant) => [grant.file, grant.count])).toEqual(
      [
        ['src/a.ts', 1],
        ['src/b.ts', 1],
      ],
    );
    // Only the b.ts directive touches the neighbor; a.ts's does not.
    expect(suggested?.alsoHides).toEqual([neighbor.instances[0]]);
  });

  it('raises an existing grant rather than proposing a second (hook-io)', () => {
    const group: CloneGroup = {
      lineCount: 2,
      instances: [
        { file: 'src/hook.ts', start: 3, end: 4 },
        { file: 'src/config.ts', start: 2, end: 3 },
      ],
    };
    const sanctions = [
      { key: HOOK_KEY, reason: 'one false clone' },
      { key: 'src/x.ts|analyzer-ignore|// fallow-ignore-file', reason: 'r' },
    ];

    const [proposal] = proposeCloneSanctions(
      { groups: [group], missing: [], reshaped: 0 },
      [group],
      context({ 'src/hook.ts': HOOK_SHAPE, 'src/config.ts': PLAIN }, sanctions),
    ).proposals;

    const grant = proposal?.placements[0]?.grants[0];
    expect(grant?.count).toBe(2);
    expect(grant?.budget).toBe(1);
    expect(grant?.entry).toEqual({ key: HOOK_KEY, reason: '', count: 2 });
    expect(grant?.mechanismNote).toContain(
      'Raise its count from 1 to 2 rather than adding a second entry.',
    );
    // Its own entry is not precedent for it; the other grant is.
    expect(grant?.precedent).toBe(1);
  });

  it('leaves out a placement that needs a blocked line, and says why', () => {
    const blocked = '// eslint-disable-next-line x\nalpha;';
    const group: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/a.ts', start: 2, end: 2 },
        { file: 'src/b.ts', start: 2, end: 2 },
      ],
    };

    const [proposal] = proposeCloneSanctions(
      { groups: [group], missing: [], reshaped: 0 },
      [group],
      context({ 'src/a.ts': blocked, 'src/b.ts': PLAIN }),
    ).proposals;

    expect(proposal?.placements.map((placement) => placement.bare)).toEqual([
      group.instances[0],
    ]);
    expect(proposal?.blocked).toEqual([
      expect.objectContaining({ file: 'src/a.ts', line: 2 }),
    ]);
  });

  it('blocks an instance whose file it cannot read', () => {
    const group = pair();

    const [proposal] = proposeCloneSanctions(
      { groups: [group], missing: [], reshaped: 0 },
      [group],
      context({ 'src/b.ts': PLAIN }),
    ).proposals;

    expect(proposal?.blocked).toEqual([
      { file: 'src/a.ts', line: 2, blocked: 'its file cannot be read' },
    ]);
    expect(proposal?.placements).toHaveLength(1);
  });

  it('names a neighbor clone the directive would also hide', () => {
    const group = pair();
    const neighbor: CloneGroup = {
      lineCount: 2,
      instances: [
        { file: 'src/a.ts', start: 1, end: 2 },
        { file: 'src/c.ts', start: 1, end: 2 },
      ],
    };
    const far: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/a.ts', start: 3, end: 3 },
        { file: 'src/b.ts', start: 1, end: 1 },
      ],
    };

    const [proposal] = proposeCloneSanctions(
      { groups: [group], missing: [], reshaped: 0 },
      [group, neighbor, far],
      context(sources),
    ).proposals;

    expect(proposal?.placements[0]?.alsoHides).toEqual([neighbor.instances[0]]);
  });

  it('clears a group sharing a copy with one above, adding nothing (live #365)', () => {
    // fallow reports overlapping groups: gate.ts's options matched two spans
    // of run-log.ts. One directive on the shared copy clears both, and a
    // second one on the same line would be counted twice.
    const shared = { file: 'src/a.ts', start: 2, end: 3 };
    const first: CloneGroup = {
      lineCount: 2,
      instances: [shared, { file: 'src/b.ts', start: 2, end: 3 }],
    };
    const second: CloneGroup = {
      lineCount: 2,
      instances: [shared, { file: 'src/b.ts', start: 1, end: 2 }],
    };

    const [, proposal] = proposeCloneSanctions(
      { groups: [first, second], missing: [], reshaped: 0 },
      [first, second],
      context(sources),
    ).proposals;

    expect(proposal?.placements).toEqual([]);
    expect(proposal?.blocked).toEqual([]);
    expect(proposal?.coveredBy).toEqual([
      expect.objectContaining({ file: 'src/a.ts', line: 2 }),
    ]);
  });

  it('takes a group as cleared when one of several directives above clears it', () => {
    const shared = { file: 'src/a.ts', start: 2, end: 3 };
    const first: CloneGroup = {
      lineCount: 2,
      instances: [
        shared,
        { file: 'src/e.ts', start: 2, end: 3 },
        { file: 'src/b.ts', start: 2, end: 3 },
      ],
    };
    const second: CloneGroup = {
      lineCount: 2,
      instances: [shared, { file: 'src/f.ts', start: 1, end: 2 }],
    };

    const [one, two] = proposeCloneSanctions(
      { groups: [first, second], missing: [], reshaped: 0 },
      [first, second],
      context({ 'src/a.ts': PLAIN, 'src/b.ts': PLAIN, 'src/e.ts': PLAIN }),
    ).proposals;

    expect(one?.placements[0]?.anchors.map((anchor) => anchor.file)).toEqual([
      'src/a.ts',
      'src/e.ts',
    ]);
    expect(two?.coveredBy).toEqual([
      expect.objectContaining({ file: 'src/a.ts', line: 2 }),
    ]);
  });

  it('does not take a group as cleared while two of its copies stay bare', () => {
    const shared = { file: 'src/a.ts', start: 2, end: 3 };
    const first: CloneGroup = {
      lineCount: 2,
      instances: [shared, { file: 'src/b.ts', start: 2, end: 3 }],
    };
    const second: CloneGroup = {
      lineCount: 2,
      instances: [
        shared,
        { file: 'src/c.ts', start: 2, end: 3 },
        { file: 'src/d.ts', start: 2, end: 3 },
      ],
    };

    const [, proposal] = proposeCloneSanctions(
      { groups: [first, second], missing: [], reshaped: 0 },
      [first, second],
      context({
        'src/a.ts': PLAIN,
        'src/b.ts': PLAIN,
        'src/c.ts': PLAIN,
        'src/d.ts': PLAIN,
      }),
    ).proposals;

    expect(proposal?.coveredBy).toEqual([]);
    expect(proposal?.placements).toHaveLength(3);
  });

  it('counts a file’s directives across groups, and says which entry wins', () => {
    const source = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n');
    const first: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/a.ts', start: 2, end: 2 },
        { file: 'src/b.ts', start: 2, end: 2 },
      ],
    };
    const second: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/a.ts', start: 5, end: 5 },
        { file: 'src/c.ts', start: 5, end: 5 },
      ],
    };

    const [one, two] = proposeCloneSanctions(
      { groups: [first, second], missing: [], reshaped: 0 },
      [first, second],
      context({ 'src/a.ts': source, 'src/b.ts': source, 'src/c.ts': source }),
    ).proposals;

    expect(one?.placements[0]?.grants[0]).toMatchObject({
      count: 1,
      includesEarlier: false,
    });
    expect(two?.coveredBy).toEqual([]);
    expect(two?.placements[0]?.grants[0]).toMatchObject({
      count: 2,
      includesEarlier: true,
    });
    // The alternative adds to c.ts, which nothing above touched.
    expect(two?.placements[1]?.grants[0]).toMatchObject({
      file: 'src/c.ts',
      count: 1,
      includesEarlier: false,
    });
  });

  it('passes the missing sites and reshaped count through', () => {
    const derived = proposeCloneSanctions(
      { groups: [], missing: [site('src/a.ts', 9)], reshaped: 2 },
      [],
      context(sources),
    );

    expect(derived).toEqual({
      proposals: [],
      missing: [site('src/a.ts', 9)],
      reshaped: 2,
    });
  });
});

function derive(sanctions: SanctionedSuppression[] = []): CloneDerivation {
  const group = pair();
  return proposeCloneSanctions(
    { groups: [group], missing: [], reshaped: 0 },
    [group],
    context({ 'src/a.ts': PLAIN, 'src/b.ts': PLAIN }, sanctions),
  );
}

describe('formatSanctionReport', () => {
  const nothing = { proposals: [], granted: 0 };

  it('prints where the directive goes, the line itself and the entry', () => {
    const printed = formatSanctionReport(nothing, derive());

    expect(printed.slice(0, 7)).toEqual([
      'guardrails: 1 clone group(s) would need a grant.',
      '',
      '  clone group: src/a.ts:2-3, src/b.ts:2-3',
      '    cost:      the analyzer finding this line names stops being ' +
        'reported here, and nothing re-checks that it is still the same ' +
        'finding. If this clone later stops matching, fallow reports the ' +
        'directive as a stale suppression and fails: remove it then, and ' +
        'lower the count.',
      '    suggested: annotate src/a.ts:2, leave src/b.ts:2 bare.',
      '      put this on its own line directly above src/a.ts:2 ' +
        '(`alpha?: string;`):',
      `          ${CLONE_DIRECTIVE}`,
    ]);
    const joined = printed.join('\n');
    expect(joined).toContain(
      `      src/a.ts:\n` +
        `        mechanism: sanctionedSuppressions — counted and ` +
        `re-derived against the source every run.\n` +
        `        precedent: this repo already holds 0 analyzer-ignore ` +
        `grant(s); this would be number 1.\n` +
        `        entry:\n` +
        `          {\n` +
        `            "key": "src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}",\n` +
        `            "reason": ""\n` +
        `          }`,
    );
    expect(joined).toContain(
      '    alternative: annotate src/b.ts:2, leave src/a.ts:2 bare.',
    );
    expect(joined.indexOf('suggested:')).toBeLessThan(
      joined.indexOf('alternative:'),
    );
    expect(printed.at(-1)).toBe('That session writes it.');
    expect(joined).toContain('NOTHING HAS BEEN WRITTEN');
  });

  it('says to keep the existing directive when a count rises', () => {
    const joined = formatSanctionReport(
      nothing,
      derive([
        {
          key: `src/a.ts|analyzer-ignore|${CLONE_DIRECTIVE}`,
          reason: 'r',
          count: 1,
        },
      ]),
    ).join('\n');

    expect(joined).toContain(
      'Keep the existing directive(s) where they are; this adds to them.',
    );
  });

  it('says nothing about keeping directives when nothing is raised', () => {
    expect(formatSanctionReport(nothing, derive()).join('\n')).not.toContain(
      'Keep the existing',
    );
  });

  it('names a neighbor the directive also hides', () => {
    const group = pair();
    const neighbor: CloneGroup = {
      lineCount: 2,
      instances: [
        { file: 'src/a.ts', start: 1, end: 2 },
        { file: 'src/c.ts', start: 1, end: 2 },
      ],
    };
    const joined = formatSanctionReport(
      nothing,
      proposeCloneSanctions(
        { groups: [group], missing: [], reshaped: 0 },
        [group, neighbor],
        context({ 'src/a.ts': PLAIN, 'src/b.ts': PLAIN }),
      ),
    ).join('\n');

    expect(joined).toContain(
      '      it also hides src/a.ts:1-2, another clone that touches that line.',
    );
  });

  it('says why an instance cannot carry a directive, and the way left', () => {
    const group = pair();
    const joined = formatSanctionReport(
      nothing,
      proposeCloneSanctions(
        { groups: [group], missing: [], reshaped: 0 },
        [group],
        context({}),
      ),
    ).join('\n');

    expect(joined).toContain(
      '    blocked:   src/a.ts:2: its file cannot be read.',
    );
    expect(joined).toContain(
      '    no line-directive placement: put a ' +
        '`// fallow-ignore-start code-duplication` / ' +
        '`// fallow-ignore-end code-duplication` range around one copy by ' +
        'hand, and ask.',
    );
    expect(joined).toContain('NOTHING HAS BEEN WRITTEN');
  });

  it('says a group is cleared by a directive above, and what replaces what', () => {
    const shared = { file: 'src/a.ts', start: 2, end: 3 };
    const first: CloneGroup = {
      lineCount: 2,
      instances: [shared, { file: 'src/b.ts', start: 2, end: 3 }],
    };
    const second: CloneGroup = {
      lineCount: 2,
      instances: [shared, { file: 'src/b.ts', start: 1, end: 2 }],
    };
    const third: CloneGroup = {
      lineCount: 1,
      instances: [
        { file: 'src/a.ts', start: 1, end: 1 },
        { file: 'src/c.ts', start: 1, end: 1 },
      ],
    };
    const joined = formatSanctionReport(
      nothing,
      proposeCloneSanctions(
        { groups: [first, second, third], missing: [], reshaped: 0 },
        [first, second, third],
        context({ 'src/a.ts': PLAIN, 'src/b.ts': PLAIN, 'src/c.ts': PLAIN }),
      ),
    ).join('\n');

    expect(joined).toContain(
      '    covered:   the suggested directive at src/a.ts:2 above clears ' +
        'this group too. Add nothing for it.',
    );
    expect(joined).not.toContain('no line-directive placement');
    expect(joined).toContain(
      'This entry counts the directive(s) suggested above for this file ' +
        'too, and replaces the entry printed with them.',
    );
  });

  it('prints a missing site and a reshaped redirect, and nothing to grant', () => {
    const printed = formatSanctionReport(nothing, {
      proposals: [],
      missing: [site('src/a.ts', 9)],
      reshaped: 2,
    });

    expect(printed).toEqual([
      'guardrails: src/a.ts:9 is no longer where fallow reports a clone. ' +
        'Re-run the gate and derive from its new manifest.',
      'guardrails: 2 clone-reshaped finding(s) name no clone to derive from. ' +
        'Restore the original copy first; the next block names a ' +
        'duplication manifest to derive from.',
      'guardrails: no suppression in scope needs a grant. Nothing to derive.',
    ]);
  });

  it('is the suppression report alone when no clone is in scope', () => {
    expect(
      formatSanctionReport(nothing, {
        proposals: [],
        missing: [],
        reshaped: 0,
      }),
    ).toEqual([
      'guardrails: no suppression in scope needs a grant. Nothing to derive.',
    ]);
  });
});
