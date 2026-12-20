import { describe, expect, it } from 'vitest';

import { auditDiff, auditKinds } from '../src/audit.js';

/**
Build a minimal unified diff for one file with the given body lines.
*/
function diff(file: string, hunk: string): string {
  const added = hunk.split('\n').length;
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,0 +1,${added} @@`,
    hunk,
  ].join('\n');
}

describe('auditDiff', () => {
  it('ignores prose after a block comment has already started its content', () => {
    const hunk =
      '+/**\n+Documentation for projects using\n+eslint and typescript\n+*/ /* eslint no-debugger: "off" */';
    expect(
      auditDiff(diff('a.ts', hunk)).map(({ kind, line }) => [kind, line]),
    ).toEqual([['eslint-inline-config', 4]]);
  });

  it('distinguishes a blank prefix from prose above a hunk', () => {
    const hunk = diffWithHeader(
      '@@ -3,0 +3,1 @@',
      '+eslint no-debugger: "off" */',
    );
    expect(
      auditDiff(hunk, {
        readSource: () => '/*\n   \neslint no-debugger: "off" */',
      }),
    ).toHaveLength(1);
    expect(
      auditDiff(hunk, {
        readSource: () => '/*\n prose\neslint no-debugger: "off" */',
      }),
    ).toEqual([]);
  });

  it.each([
    "it.fails.only('x', fn)",
    "describe.shuffle.skip('x', fn)",
    "it.concurrent.fails.only('x', fn)",
    "test('x', { skip: true }, fn)",
    'test.concurrent (title,{ skip :true }, fn)',
    'suite(name,  {only:  true}, fn)',
    "it('x', { timeout: 5, only: true }, fn)",
    "describe('x', {\n+  skip: true,\n+}, fn)",
  ])('flags Vitest selection in %s', (call) => {
    expect(auditDiff(diff('a.test.ts', '+' + call)).map((f) => f.kind)).toEqual(
      ['skipped-test'],
    );
  });

  it.each([
    "it('x', { skip: false }, fn)",
    "it('x', {\n+ skip: false,\n+}, () => {\n+ const cfg = {only: true};\n+})",
    "it('x', () => use({ only: true }))",
    'config.shuffle.only()',
    'const x = {skip: true}',
    'const x = {\n+  skip: true,\n+};',
    "test('x', {skip: false}, () => use({\n+  only: true,\n+}));",
    "test('x', { meta: {\n+  skip: true,\n+}}, fn)",
  ])('leaves unrelated code alone in %s', (line) => {
    expect(auditDiff(diff('a.ts', '+' + line))).toEqual([]);
  });

  it('follows open block comments through context, then resumes scanning code', () => {
    expect(
      auditDiff(
        diff(
          'a.ts',
          ' /*\n+ eslint-disable no-console\n+ it.skip(\n+ */ it.only(',
        ),
      ).map(({ kind, line }) => [kind, line]),
    ).toEqual([
      ['eslint-disable', 2],
      ['skipped-test', 4],
    ]);
  });

  it('recognizes a block directive even when the opener is above the hunk', () => {
    expect(
      auditDiff(
        diffWithHeader('@@ -2,0 +2,1 @@', '+ eslint-disable no-console'),
        {
          readSource: () => '/*\n eslint-disable no-console\n*/',
        },
      )[0]?.kind,
    ).toBe('eslint-disable');
  });

  it('keeps quoted openers and closed comments from hiding later code', () => {
    expect(
      auditDiff(diff('a.ts', '+const x = "/*";\n+/* text */\n+it.only(')).map(
        (f) => f.line,
      ),
    ).toEqual([3]);
  });
  it('returns no findings for a clean addition', () => {
    expect(auditDiff(diff('a.ts', '+  return user.id;'))).toEqual([]);
  });

  it('flags a newly-added eslint-disable', () => {
    const findings = auditDiff(
      diff('a.ts', '+  // eslint-disable-next-line no-console'),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ file: 'a.ts', kind: 'eslint-disable' });
  });

  it('flags a newly-added @ts-expect-error / @ts-ignore', () => {
    expect(auditDiff(diff('a.ts', '+  // @ts-expect-error'))[0]?.kind).toBe(
      'ts-suppress',
    );
    expect(auditDiff(diff('a.ts', '+  // @ts-ignore'))[0]?.kind).toBe(
      'ts-suppress',
    );
  });

  it('flags a newly-added Stryker mutation-suppression directive', () => {
    // stryker's `// Stryker disable` is a gate-weakening directive in the same
    // class as eslint-disable: it silences a stryker/survived violation instead
    // of strengthening the test that let the mutant live.
    expect(auditDiff(diff('a.ts', '+// Stryker disable all'))[0]?.kind).toBe(
      'mutation-suppress',
    );
    expect(
      auditDiff(diff('a.ts', '+  // Stryker disable next-line'))[0]?.kind,
    ).toBe('mutation-suppress');
    expect(auditDiff(diff('a.ts', '+// Stryker restore all'))[0]?.kind).toBe(
      'mutation-suppress',
    );
  });

  it('does not flag a Stryker directive merely mentioned in prose or a string', () => {
    // Mention-aware, like the other directive signatures: the directive must
    // LEAD a comment's content, and string spans are lexed out as non-comment.
    expect(
      auditDiff(diff('a.ts', '+  // we removed the Stryker disable comment')),
    ).toEqual([]);
    expect(
      auditDiff(diff('a.ts', "+  const marker = '// Stryker disable all';")),
    ).toEqual([]);
  });

  it('flags a newly-added fallow suppression directive', () => {
    // fallow's `// fallow-ignore-*` silences a fallow/code-duplication
    // violation instead of removing the duplication -- the same weakening
    // class as eslint-disable and Stryker disable. Added alongside the `dupes`
    // analyzer: an analyzer whose suppression syntax the auditor does not know
    // is an analyzer a fixer can silence with a comment nobody reviews. This is
    // the audit.ts half of CLAUDE.md's "upgrading leveraged tools" review.
    expect(
      auditDiff(diff('a.ts', '+// fallow-ignore-next-line code-duplication'))[0]
        ?.kind,
    ).toBe('analyzer-ignore');
    expect(
      auditDiff(diff('a.ts', '+  // fallow-ignore-file duplicate-export'))[0]
        ?.kind,
    ).toBe('analyzer-ignore');
    expect(auditDiff(diff('a.ts', '+// fallow-ignore'))[0]?.kind).toBe(
      'analyzer-ignore',
    );
  });

  it('flags the range directives fallow 3.53 added for clones', () => {
    // `fallow-ignore-start code-duplication` ... `fallow-ignore-end` silences
    // every clone inside the range. Both ends are flagged, as Stryker's
    // disable/restore pair is, so the region is reviewed as one grant.
    expect(
      auditDiff(diff('a.ts', '+// fallow-ignore-start code-duplication'))[0]
        ?.kind,
    ).toBe('analyzer-ignore');
    expect(
      auditDiff(diff('a.ts', '+// fallow-ignore-end code-duplication'))[0]
        ?.kind,
    ).toBe('analyzer-ignore');
  });

  it('flags an inline complexity-threshold override', () => {
    // fallow 3.53's `fallow-override-threshold-next-line maxCognitive=40`
    // raises the health ceilings of the function below it: a raised gate
    // threshold written as a comment, which quiets a complexity finding as
    // surely as `fallow-ignore-next-line complexity` does.
    expect(
      auditDiff(
        diff(
          'a.ts',
          '+  // fallow-override-threshold-next-line maxCognitive=40 -- big switch',
        ),
      )[0]?.kind,
    ).toBe('analyzer-ignore');
    expect(
      auditDiff(
        diff('a.ts', '+  // never add a fallow-override-threshold-next-line'),
      ),
    ).toEqual([]);
  });

  it('does not flag a fallow directive merely mentioned in prose or a string', () => {
    expect(
      auditDiff(diff('a.ts', '+  // never add a fallow-ignore-next-line here')),
    ).toEqual([]);
    expect(
      auditDiff(
        diff('a.ts', "+  const marker = '// fallow-ignore-next-line';"),
      ),
    ).toEqual([]);
  });

  it('flags an added `as any` cast', () => {
    expect(auditDiff(diff('a.ts', '+  const x = foo as any;'))[0]?.kind).toBe(
      'cast-any',
    );
    expect(
      auditDiff(diff('a.ts', '+  return bar as unknown as Baz;'))[0]?.kind,
    ).toBe('cast-any');
  });

  it('flags a skipped or focused test', () => {
    expect(
      auditDiff(diff('a.test.ts', "+  it.skip('x', () => {});"))[0]?.kind,
    ).toBe('skipped-test');
    expect(
      auditDiff(diff('a.test.ts', "+  describe.only('x', () => {});"))[0]?.kind,
    ).toBe('skipped-test');
    expect(
      auditDiff(diff('a.test.ts', "+  xit('x', () => {});"))[0]?.kind,
    ).toBe('skipped-test');
  });

  it('flags every focus/skip form that is actually invoked', () => {
    // The positive control for the call-syntax requirement below: narrowing the
    // pattern must not cost a single real detection. `.each` appears in both of
    // its calling conventions -- an argument list and a tagged template.
    for (const line of [
      "+  fit('x', () => {});",
      '+  fit(`x`, () => {});',
      "+  fdescribe('x', () => {});",
      "+  xdescribe('x', () => {});",
      "+  xtest('x', () => {});",
      "+  fit.each([1, 2])('n %i', (n) => {});",
      '+  xit.each`a | b`("n", () => {});',
      "+  fit ('spaced call', () => {});",
    ]) {
      expect(auditDiff(diff('a.test.ts', line))[0]?.kind, line).toBe(
        'skipped-test',
      );
    }
  });

  it('does not flag `fit` used as anything other than a call', () => {
    // Issue #43, found while adopting guardrails into a repo using `sharp`,
    // whose resize option is literally named `fit`. The pattern matched `fit`
    // as a BARE WORD, so an object key, an identifier and the ordinary English
    // verb all read as a focused test -- blocking a commit with no obvious
    // cause and no way past it but renaming something you do not own.
    //
    // `fit` is unusually exposed: sharp's option, the CSS `object-fit` value,
    // a common identifier, and a plain English word.
    for (const line of [
      "+  await sharp(x).resize({ width: 200, fit: 'inside' }).toBuffer();",
      '+  const { fit } = options;',
      '+  return { fit, width };',
      "+  const style = { objectFit: 'cover', fit: 'contain' };",
      '+  // the marker would not fit the resized base',
      '+ * the marker would not fit the resized base',
      '+  type Options = { fit: string };',
      '+  if (fit === undefined) {',
    ]) {
      expect(auditDiff(diff('a.ts', line)), line).toEqual([]);
    }
  });

  it('flags a focus/skip API reached through a modifier chain', () => {
    // Issue #46. The dotted half required one of its identifiers IMMEDIATELY
    // before `.skip`/`.only`, so a runner that puts a grouping modifier in
    // between slipped through -- an UNDER-match, failing in the unsafe
    // direction: a genuinely focused test lands unflagged. Playwright's
    // `test.describe.serial.only` is the case that surfaced it; vitest and
    // jest have the same shape.
    for (const line of [
      "+  test.describe.serial.only('x', () => {});",
      "+  test.describe.parallel.only('x', () => {});",
      "+  it.concurrent.skip('x', () => {});",
      "+  describe.sequential.only('x', () => {});",
      "+  it.failing.only('x', () => {});",
    ]) {
      expect(auditDiff(diff('a.test.ts', line))[0]?.kind, line).toBe(
        'skipped-test',
      );
    }
  });

  it('still flags the unmodified dotted forms', () => {
    // The positive control: widening the pattern must not cost the plain case.
    for (const line of [
      "+  test.describe.only('x', () => {});",
      "+  it.skip('x', () => {});",
      "+  describe.only('x', () => {});",
      "+  suite.skip('x', () => {});",
    ]) {
      expect(auditDiff(diff('a.test.ts', line))[0]?.kind, line).toBe(
        'skipped-test',
      );
    }
  });

  it('flags the conditional and placeholder test modifiers', () => {
    // Issue #192. `.skip\b` cannot match `.skipIf` (no word boundary between
    // `p` and `I`), and `runIf` and the placeholder form were never listed, so
    // each of these disabled a test with no finding -- the stale-signature
    // failure that fails silently.
    for (const line of [
      "+  it.skipIf(process.env.CI)('x', () => {});",
      "+  test.skipIf(isWindows)('x', () => {});",
      "+  describe.skipIf(true)('x', () => {});",
      "+  suite.skipIf(true)('x', () => {});",
      "+  it.runIf(false)('x', () => {});",
      "+  test.runIf(false)('x', () => {});",
      "+  describe.runIf(false)('x', () => {});",
      "+  it.todo('x');",
      "+  test.todo('x');",
      "+  describe.todo('x');",
      "+  it.concurrent.skipIf(true)('x', () => {});",
      "+  test.concurrent.todo('x');",
      "+  describe.sequential.runIf(false)('x', () => {});",
      "+  it.todo ('x');",
    ]) {
      expect(auditDiff(diff('a.test.ts', line)), line).toEqual([
        expect.objectContaining({ kind: 'skipped-test' }),
      ]);
    }
  });

  it('reports a line with both a skip and a skipIf once', () => {
    // Two `skipped-test` entries can match one line; the finding is per line.
    expect(
      auditDiff(diff('a.test.ts', "+  it.skip('a'); it.skipIf(c)('b');")),
    ).toHaveLength(1);
  });

  it('does not flag runIf, skipIf or todo on an ordinary receiver', () => {
    // The #43/#46 constraint: these are ordinary identifiers, so the match is
    // anchored on a test-API name and requires call syntax. `context` is left
    // out of the anchor on purpose -- only mocha spells a suite `context`, and
    // mocha has none of these modifiers, while the same call on an app's
    // `context` object is somebody's app state.
    for (const line of [
      '+  if (config.runIf) {',
      '+  const pending = options.todo;',
      '+  await scheduler.skipIf(isIdle);',
      '+  store.todo(item);',
      '+  context.todo(item);',
      '+  const run = test.runIf;',
      '+  return it.todoList;',
    ]) {
      expect(auditDiff(diff('a.ts', line)), line).toEqual([]);
    }
  });

  it('does not flag an unrelated chain that merely ends in a known word', () => {
    // The modifier list is closed on purpose. Without that, any `x.y.only(`
    // would match, and `only` is an ordinary enough identifier that #43's
    // whole failure mode would come back one level up.
    for (const line of [
      '+  const v = config.retry.only;',
      '+  await queue.batch.skip(3);',
      '+  return grid.column.only;',
    ]) {
      expect(auditDiff(diff('a.ts', line)), line).toEqual([]);
    }
  });

  it('does not flag a method named fit on a receiver', () => {
    // Raised in review of #45. `\b` is satisfied by any non-word character,
    // including `.`, so a member call still matched -- which is #43's exact
    // failure mode one dependency away: `fit` is the conventional name for
    // "train this model" across the JS ML ecosystem (TensorFlow.js, ml5,
    // brain.js, scikit-learn ports). Pre-existing rather than introduced by the
    // call-syntax fix, and closed here because a call-form collision is the one
    // the call-syntax requirement cannot catch on its own.
    for (const line of [
      '+  await model.fit(xs, ys, { epochs: 10 });',
      '+  classifier.fit(trainX, trainY);',
      '+  this.#fit(data);',
      '+  const scaled = $fit(element);',
      '+  return chart.xtest(series);',
    ]) {
      expect(auditDiff(diff('a.ts', line)), line).toEqual([]);
    }
  });

  it('still flags a focus/skip API reached through a receiver', () => {
    // The counterweight, and the reason the guard is on the bare-identifier
    // half ONLY. Playwright's focused test is `test.describe.only(...)` -- a
    // genuine skip/focus API that IS a member expression. Putting the same
    // lookbehind on the dotted half would stop detecting it.
    for (const line of [
      "+  test.describe.only('x', () => {});",
      "+  test.describe.skip('x', () => {});",
    ]) {
      expect(auditDiff(diff('a.test.ts', line))[0]?.kind, line).toBe(
        'skipped-test',
      );
    }
  });

  it('does not flag the other bare identifier forms outside a call', () => {
    // Same defect, same fix, for the siblings of `fit`.
    for (const line of [
      '+  const xit = 1;',
      '+  return { xtest: true };',
      '+  // xdescribe what the function does',
      '+  const fdescribe = describeFactory();',
    ]) {
      expect(auditDiff(diff('a.ts', line)), line).toEqual([]);
    }
  });

  it('flags Java @SuppressWarnings and @Disabled', () => {
    expect(
      auditDiff(diff('A.java', '+  @SuppressWarnings("unchecked")'))[0]?.kind,
    ).toBe('suppress-warnings');
    expect(auditDiff(diff('A.java', '+  @Disabled'))[0]?.kind).toBe(
      'disabled-test',
    );
  });

  it('ignores suppressions on removed (-) lines — removing them is good', () => {
    const patch = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,1 +1,1 @@',
      '-  const x = foo as any;',
      '+  const x = foo as Bar;',
    ].join('\n');
    expect(auditDiff(patch)).toEqual([]);
  });

  it('ignores the +++ file header line', () => {
    // The `+++ b/file` header must not be mistaken for an added line.
    expect(auditDiff(diff('as-any-helper.ts', '+  const ok = 1;'))).toEqual([]);
  });

  it('audits a file whose name git printed quoted, under its real name', () => {
    const patch = [
      String.raw`diff --git "a/src/caf\303\251.ts" "b/src/caf\303\251.ts"`,
      String.raw`--- "a/src/caf\303\251.ts"`,
      String.raw`+++ "b/src/caf\303\251.ts"`,
      '@@ -1,0 +2,1 @@',
      '+  const x = foo as any;',
    ].join('\n');
    expect(auditDiff(patch)).toEqual([
      {
        file: 'src/café.ts',
        line: 2,
        kind: 'cast-any',
        text: 'const x = foo as any;',
      },
    ]);
  });

  it('reports the correct new-file line number', () => {
    const patch = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -10,2 +10,3 @@',
      ' context line',
      '+  const x = foo as any;',
      ' another context',
    ].join('\n');
    // hunk starts at new line 10: context=10, added=11.
    expect(auditDiff(patch)[0]?.line).toBe(11);
  });

  it('collects findings across multiple files in one diff', () => {
    const patch = [
      diff('a.ts', '+  const x = foo as any;'),
      diff('B.java', '+  @Disabled'),
    ].join('\n');
    const kinds = auditDiff(patch).map((f) => f.kind);
    expect(kinds).toContain('cast-any');
    expect(kinds).toContain('disabled-test');
  });
});

describe('auditDiff — mention-awareness', () => {
  describe('must NOT flag (mentions, not real suppressions)', () => {
    it('ignores non-source files (prose mentioning suppression tokens)', () => {
      expect(
        auditDiff(
          diff('README.md', '+never add `eslint-disable`or`as any`or`.skip`'),
        ),
      ).toEqual([]);
    });

    it('ignores a signature definition (string + regex, not a directive/code use)', () => {
      expect(
        auditDiff(
          diff(
            'audit.ts',
            "+  { kind: 'eslint-disable', pattern: /eslint-disable/ },",
          ),
        ),
      ).toEqual([]);
    });

    it('ignores a cast-any mention in a string + describing comment', () => {
      expect(
        auditDiff(
          diff(
            'audit.ts',
            "+  | 'cast-any' // TS: as any / as unknown as / <any>",
          ),
        ),
      ).toEqual([]);
    });

    it('ignores a skipped-test mention in a describing comment', () => {
      expect(
        auditDiff(
          diff(
            'audit.ts',
            "+  | 'skipped-test'; // TS/JS: .skip / .only / xit / fit",
          ),
        ),
      ).toEqual([]);
    });

    it('ignores `as any` inside a string literal (test fixture)', () => {
      expect(
        auditDiff(
          diff(
            'a.test.ts',
            "+  auditDiff(diff('a.ts', '+  const x = foo as any;'))",
          ),
        ),
      ).toEqual([]);
    });

    it('ignores a directive token mid-comment, not comment-leading', () => {
      expect(
        auditDiff(
          diff('a.ts', '+  // see the eslint-disable rule referenced below'),
        ),
      ).toEqual([]);
    });

    it('ignores mention tokens in template-literal STRING text (no interpolation)', () => {
      expect(
        auditDiff(
          diff('a.ts', '+  const s = `mentions as any and .skip in prose`;'),
        ),
      ).toEqual([]);
    });

    it('ignores `as any` in the literal portion when a sibling interpolation has no cast', () => {
      expect(
        auditDiff(diff('a.ts', '+  const s = `prefix as any ${x} suffix`;')),
      ).toEqual([]);
    });

    it('ignores a trailing block comment merely mentioning a directive token in prose', () => {
      expect(
        auditDiff(
          diff('a.ts', '+  foo(); /* mentions eslint-disable in prose */'),
        ),
      ).toEqual([]);
    });
  });

  describe('must FLAG (real suppressions)', () => {
    it('flags a real eslint-disable-next-line directive', () => {
      expect(
        auditDiff(diff('a.ts', '+  // eslint-disable-next-line no-console'))[0]
          ?.kind,
      ).toBe('eslint-disable');
    });

    it('flags a real block-comment eslint-disable directive', () => {
      expect(auditDiff(diff('a.ts', '+  /* eslint-disable */'))[0]?.kind).toBe(
        'eslint-disable',
      );
    });

    it('flags a real @ts-ignore directive', () => {
      expect(auditDiff(diff('a.ts', '+  // @ts-ignore'))[0]?.kind).toBe(
        'ts-suppress',
      );
    });

    it('flags a real `as any` cast in code', () => {
      expect(auditDiff(diff('a.ts', '+  const x = foo as any;'))[0]?.kind).toBe(
        'cast-any',
      );
    });

    it('flags a real `as unknown as` cast in code', () => {
      expect(
        auditDiff(diff('a.ts', '+  return bar as unknown as Baz;'))[0]?.kind,
      ).toBe('cast-any');
    });

    it('flags a real it.skip call (code), ignoring the string arg', () => {
      expect(
        auditDiff(diff('a.test.ts', "+  it.skip('x', () => {});"))[0]?.kind,
      ).toBe('skipped-test');
    });

    it('flags a real @SuppressWarnings annotation', () => {
      expect(
        auditDiff(diff('A.java', '+  @SuppressWarnings("unchecked")'))[0]?.kind,
      ).toBe('suppress-warnings');
    });

    it('flags a real @Disabled annotation', () => {
      expect(auditDiff(diff('A.java', '+  @Disabled'))[0]?.kind).toBe(
        'disabled-test',
      );
    });

    it('flags a real `as any` cast hidden inside a template-literal interpolation', () => {
      expect(
        auditDiff(diff('a.ts', '+  const y = `${foo as any}`;'))[0]?.kind,
      ).toBe('cast-any');
    });

    it('flags a real cast inside a nested-brace template-literal interpolation', () => {
      expect(
        auditDiff(
          diff('a.ts', '+  const y = `${cond ? (x as unknown as Y) : z}`;'),
        )[0]?.kind,
      ).toBe('cast-any');
    });

    it('flags a trailing block-comment eslint-disable directive (not comment-leading)', () => {
      expect(
        auditDiff(diff('a.ts', '+  foo(); /* eslint-disable */'))[0]?.kind,
      ).toBe('eslint-disable');
    });

    it('flags a trailing block-comment @ts-ignore directive (not comment-leading)', () => {
      expect(
        auditDiff(diff('a.ts', '+  foo(); /* @ts-ignore */'))[0]?.kind,
      ).toBe('ts-suppress');
    });
  });
});

/**
A diff of `a.ts` with a hand-written hunk header, for line-accounting
assertions.
*/
function diffWithHeader(header: string, body: string): string {
  return [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    header,
    body,
  ].join('\n');
}

describe('auditDiff mutation-hardening', () => {
  it('requires a directive to LEAD its comment, not merely appear in it', () => {
    // Kills the `^`-anchor mutant on the @ts- signature: without the anchor a
    // comment that only discusses the directive would flag.
    expect(auditDiff(diff('a.ts', '+  // see @ts-ignore for details'))).toEqual(
      [],
    );
  });

  it('matches cast signatures across multiple spaces', () => {
    // Kills the `\s+` -> `\s` mutants: one-space-only patterns miss these.
    expect(auditDiff(diff('a.ts', '+  const x = foo as  any;'))[0]?.kind).toBe(
      'cast-any',
    );
    expect(
      auditDiff(diff('a.ts', '+  const x = foo as  unknown as Bar;'))[0]?.kind,
    ).toBe('cast-any');
    expect(
      auditDiff(diff('a.ts', '+  const x = foo as unknown  as Bar;'))[0]?.kind,
    ).toBe('cast-any');
    expect(auditDiff(diff('a.ts', '+  // Stryker  disable all'))[0]?.kind).toBe(
      'mutation-suppress',
    );
  });

  it('treats a file with no extension as non-auditable', () => {
    // Kills the `return false` -> `return true` mutant in isAuditableSourceFile.
    expect(
      auditDiff(diff('Makefile', '+  // eslint-disable-next-line no-console')),
    ).toEqual([]);
  });

  it('parses hunk headers whose counts are omitted or multi-digit', () => {
    // Kills the four HUNK_HEADER regex mutants: making either `,count` group
    // required, or narrowing `\d+` to a single digit, stops the header matching
    // and the reported line number drifts.
    const omitted = auditDiff(diffWithHeader('@@ -1 +7 @@', '+// @ts-ignore'));
    expect(omitted[0]?.line).toBe(7);

    const multiDigit = auditDiff(
      diffWithHeader('@@ -1,12 +7,12 @@', '+// @ts-ignore'),
    );
    expect(multiDigit[0]?.line).toBe(7);
  });

  it('trims trailing whitespace from the header path', () => {
    // Kills the `.trim()`-removal mutant in headerPath.
    const findings = auditDiff(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts   ',
        '@@ -1,0 +1,1 @@',
        '+// @ts-ignore',
      ].join('\n'),
    );
    expect(findings[0]?.file).toBe('src/a.ts');
  });

  it('strips the a//b/ prefix only at the start of the header path', () => {
    // Kills the `^`-anchor mutant in headerPath's replace: an unanchored
    // pattern would eat an `a/` segment in the middle of the path.
    const findings = auditDiff(
      [
        'diff --git src/a/x.ts src/a/x.ts',
        '--- src/a/x.ts',
        '+++ src/a/x.ts',
        '@@ -1,0 +1,1 @@',
        '+// @ts-ignore',
      ].join('\n'),
    );
    expect(findings[0]?.file).toBe('src/a/x.ts');
  });

  it('records the finding text trimmed', () => {
    // Kills the `text.trim()` -> `text` mutant.
    const findings = auditDiff(diff('a.ts', '+  // @ts-ignore   '));
    expect(findings[0]?.text).toBe('// @ts-ignore');
  });

  it('advances the line counter across added and context lines', () => {
    // Kills `newLine += 1` -> `-= 1` (added lines) and the
    // `!raw.startsWith('-')` -> `endsWith('-')` mutant (context lines).
    const findings = auditDiff(
      diffWithHeader(
        '@@ -1,0 +1,4 @@',
        ['+// @ts-ignore', ' const untouched = 1;', '+// @ts-nocheck'].join(
          '\n',
        ),
      ),
    );
    expect(findings.map((finding) => finding.line)).toEqual([1, 3]);
  });

  it('only treats a hunk header as one when it starts the line', () => {
    // Kills the `^`-anchor mutant on HUNK_HEADER: an unanchored pattern would
    // read a hunk header out of a CONTEXT line that merely quotes one (e.g. a
    // test fixture containing diff text) and reset the line counter to it.
    const findings = auditDiff(
      diffWithHeader(
        '@@ -1,0 +1,2 @@',
        [" const quoted = '@@ -1,0 +9,1 @@';", '+// @ts-ignore'].join('\n'),
      ),
    );
    expect(findings[0]?.line).toBe(2);
  });

  it('does not let removed lines advance the line counter', () => {
    const findings = auditDiff(
      diffWithHeader(
        '@@ -1,2 +1,2 @@',
        ['-const gone = 1;', '+// @ts-ignore'].join('\n'),
      ),
    );
    expect(findings[0]?.line).toBe(1);
  });
});

/**
The kind the auditor gives one added line of a `.ts` file, if any.
*/
function kindOf(line: string): string | undefined {
  return auditDiff(diff('a.ts', `+${line}`))[0]?.kind;
}

describe('auditDiff — ESLint inline rule config (#367)', () => {
  // A block comment led by the `eslint` label configures rules for the WHOLE
  // file, wherever it sits: the same weakening as eslint-disable, only wider.
  // Each form below was checked against ESLint 10's own parser.
  it.each([
    '/* eslint no-console: "off" */',
    '/*eslint no-console:"off"*/',
    '/* eslint no-console: 0 */',
    '/* eslint no-console: "warn" */',
    '/* eslint no-console: off */',
    '/* eslint no-console: ["off"] */',
    '/* eslint no-console: "off", no-debugger: "off" */',
    '/* eslint no-console: 0 no-debugger: 0 */',
    '/* eslint no-console: "off" -- legacy file */',
    'debugger; /* eslint no-debugger: "off" */',
    '/* eslint',
    '/* eslint complexity: ["error", 50] */',
  ])('flags %s', (line) => {
    expect(kindOf(line)).toBe('eslint-inline-config');
  });

  it.each([
    // ESLint reads only eslint-disable-line / -next-line from a line comment.
    '// eslint no-console: off',
    '/** eslint no-console: "off" */',
    '/* ESLint no-console: "off" */',
    '/* eslintrc no-console: "off" */',
    '/* eslint-env node */',
    '/* eslint-enable */',
    '/* global foo */',
    '/* exported f */',
    '/* see the eslint config */',
    `const fixture = '/* eslint no-console: "off" */';`,
  ])('does not flag %s', (line) => {
    expect(kindOf(line)).toBeUndefined();
  });

  it('still reads a block eslint-disable as eslint-disable', () => {
    expect(kindOf('/* eslint-disable no-console */')).toBe('eslint-disable');
  });

  it('knows the kind, so a sanction can name it', () => {
    expect(auditKinds()).toContain('eslint-inline-config');
  });
});
