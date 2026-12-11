import { describe, expect, it } from 'vitest';

import {
  type CloneGroup,
  type CloneSpan,
  type HunkPair,
  type InstanceChange,
  enclosingDeclaration,
  hasGainedImportFrom,
  importStatements,
  judgeCloneGroup,
  mapSpan,
  maskNonCode,
  parseHunkPairs,
  spanFate,
} from '../src/clone-evidence.js';

function span(file: string, start: number, end: number): CloneSpan {
  return { file, start, end };
}

function hunk(
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
): HunkPair {
  return { oldStart, oldCount, newStart, newCount };
}

function change(
  instance: CloneSpan,
  details: Partial<Omit<InstanceChange, 'span'>> = {},
): InstanceChange {
  return {
    span: instance,
    isFileDeleted: false,
    hunks: [],
    before: '',
    after: '',
    ...details,
  };
}

function edited(instance: CloneSpan, hunks: HunkPair[]): InstanceChange {
  return change(instance, { hunks });
}

function deleted(instance: CloneSpan): InstanceChange {
  return change(instance, { isFileDeleted: true });
}

function group(...instances: CloneSpan[]): CloneGroup {
  return { lineCount: 11, instances };
}

/**
Two lines inside a span swapped: same size, no longer the same text.
*/
function swapped(instance: CloneSpan): InstanceChange {
  return edited(instance, [hunk(instance.start + 2, 2, instance.start + 2, 2)]);
}

describe('parseHunkPairs', () => {
  it('reads an omitted count as one', () => {
    expect(parseHunkPairs('@@ -12 +14 @@')).toEqual([hunk(12, 1, 14, 1)]);
  });

  it('reads a pure insertion', () => {
    expect(parseHunkPairs('@@ -5,0 +4 @@')).toEqual([hunk(5, 0, 4, 1)]);
  });

  it('reads a pure deletion', () => {
    expect(parseHunkPairs('@@ -7,2 +6,0 @@')).toEqual([hunk(7, 2, 6, 0)]);
  });

  it('reads every hunk of a diff, with multi-digit numbers', () => {
    const diff = [
      'diff --git a/1f3a b/9c2e',
      'index 1f3a..9c2e 100644',
      '--- a/1f3a',
      '+++ b/9c2e',
      '@@ -3,2 +3,14 @@ export function first() {',
      '-old',
      '+new',
      '@@ -120,15 +122,1 @@',
      '+one',
    ].join('\n');
    expect(parseHunkPairs(diff)).toEqual([
      hunk(3, 2, 3, 14),
      hunk(120, 15, 122, 1),
    ]);
  });

  it('ignores lines that only contain a hunk header', () => {
    const diff = [
      '+@@ -1 +1 @@ added text that looks like a header',
      ' @@ -2 +2 @@ context that looks like one',
      '--- a/file',
    ].join('\n');
    expect(parseHunkPairs(diff)).toEqual([]);
  });
});

describe('mapSpan', () => {
  const instance = span('a.ts', 10, 20);

  it('leaves an untouched span where it was', () => {
    expect(mapSpan(instance, [])).toEqual({ start: 10, lineCount: 11 });
  });

  it('maps a span replaced by one line to one line', () => {
    expect(mapSpan(instance, [hunk(10, 11, 10, 1)])).toEqual({
      start: 10,
      lineCount: 1,
    });
  });

  it('keeps the size when two lines are swapped in one hunk', () => {
    expect(mapSpan(instance, [hunk(12, 2, 12, 2)])).toEqual({
      start: 10,
      lineCount: 11,
    });
  });

  it('keeps the size when two lines are swapped as a deletion and an insertion', () => {
    expect(mapSpan(instance, [hunk(12, 1, 11, 0), hunk(13, 0, 13, 1)])).toEqual(
      { start: 10, lineCount: 11 },
    );
  });

  it('adds a proportional share of a hunk straddling the start', () => {
    // Old lines 8-10, one of them in the span: ceil(4 × 1 / 3) = 2.
    expect(mapSpan(instance, [hunk(8, 3, 8, 4)])).toEqual({
      start: 10,
      lineCount: 12,
    });
  });

  it('adds a proportional share of a hunk straddling the end', () => {
    // Old lines 20-22, one of them in the span: ceil(4 × 1 / 3) = 2.
    expect(mapSpan(instance, [hunk(20, 3, 20, 4)])).toEqual({
      start: 10,
      lineCount: 12,
    });
  });

  it('moves the start for a hunk that starts above the span and runs into it', () => {
    // Old lines 5-14 become 2 new lines; 5 of the old lines are in the span,
    // so 1 new line is its share and the other 1 sits above it.
    expect(mapSpan(instance, [hunk(5, 10, 5, 2)])).toEqual({
      start: 6,
      lineCount: 7,
    });
  });

  it('moves the start down for a growing hunk that runs into the span', () => {
    // Old lines 8-11 become 8 new lines; 2 old lines are in the span, so 4
    // new lines are its share and the other 4 sit above it.
    expect(mapSpan(instance, [hunk(8, 4, 8, 8)])).toEqual({
      start: 12,
      lineCount: 13,
    });
  });

  it('does not move the start for a hunk that starts inside and runs past the end', () => {
    // Old lines 15-24 become 2 new lines; 6 old lines are in the span.
    expect(mapSpan(instance, [hunk(15, 10, 15, 2)])).toEqual({
      start: 10,
      lineCount: 7,
    });
  });

  it('does not move the start for a hunk that starts on the first line', () => {
    // Old lines 10-31 become 10 new lines; the span's 11 earn 5 of them, and
    // the other 5 belong after it, not above.
    expect(mapSpan(instance, [hunk(10, 22, 10, 10)])).toEqual({
      start: 10,
      lineCount: 5,
    });
  });

  it('adds every line inserted inside the span', () => {
    // Inserted after line 10, the span's first line.
    expect(mapSpan(instance, [hunk(10, 0, 11, 3)])).toEqual({
      start: 10,
      lineCount: 14,
    });
  });

  it('shifts, and does not grow, for an insertion just before the span', () => {
    expect(mapSpan(instance, [hunk(9, 0, 10, 3)])).toEqual({
      start: 13,
      lineCount: 11,
    });
  });

  it('ignores an insertion just after the span', () => {
    expect(mapSpan(instance, [hunk(20, 0, 21, 3)])).toEqual({
      start: 10,
      lineCount: 11,
    });
  });

  it('shifts by the net lines of a replacement wholly before the span', () => {
    expect(mapSpan(instance, [hunk(7, 3, 7, 1)])).toEqual({
      start: 8,
      lineCount: 11,
    });
  });

  it('shifts by the net lines of a replacement that ends lines above the span', () => {
    // Old lines 5-7 become 1 new line; lines 8 and 9 stand between the hunk
    // and the span, so none of it is the span's and nothing is shared.
    expect(mapSpan(instance, [hunk(5, 3, 5, 1)])).toEqual({
      start: 8,
      lineCount: 11,
    });
  });

  it('ignores a hunk after the span', () => {
    expect(mapSpan(instance, [hunk(21, 4, 21, 9)])).toEqual({
      start: 10,
      lineCount: 11,
    });
  });

  it('sums the effect of several hunks', () => {
    expect(
      mapSpan(instance, [
        hunk(1, 0, 2, 2),
        hunk(14, 4, 16, 1),
        hunk(30, 2, 29, 0),
      ]),
    ).toEqual({ start: 12, lineCount: 8 });
  });
});

describe('spanFate', () => {
  const instance = span('a.ts', 10, 20);

  it('is deleted when the file is deleted', () => {
    expect(spanFate(deleted(instance))).toBe('deleted');
  });

  it('is deleted when the diff empties the span', () => {
    expect(spanFate(edited(instance, [hunk(10, 11, 9, 0)]))).toBe('deleted');
  });

  it('is edited when one line inside changes', () => {
    expect(spanFate(edited(instance, [hunk(15, 1, 15, 1)]))).toBe('edited');
  });

  it('is edited when a span is replaced by one line', () => {
    expect(spanFate(edited(instance, [hunk(10, 11, 10, 1)]))).toBe('edited');
  });

  it('is edited when a hunk ends on the first line', () => {
    expect(spanFate(edited(instance, [hunk(8, 3, 8, 3)]))).toBe('edited');
  });

  it('is edited when a hunk starts on the last line', () => {
    expect(spanFate(edited(instance, [hunk(20, 3, 20, 3)]))).toBe('edited');
  });

  it('is edited when lines are inserted after the first line', () => {
    expect(spanFate(edited(instance, [hunk(10, 0, 11, 2)]))).toBe('edited');
  });

  it('is edited when lines are inserted before the last line', () => {
    expect(spanFate(edited(instance, [hunk(19, 0, 20, 2)]))).toBe('edited');
  });

  it('is unchanged by an insertion just before the span', () => {
    expect(spanFate(edited(instance, [hunk(9, 0, 10, 2)]))).toBe('unchanged');
  });

  it('is unchanged by an insertion just after the span', () => {
    expect(spanFate(edited(instance, [hunk(20, 0, 21, 2)]))).toBe('unchanged');
  });

  it('is unchanged by a hunk on the line before the span', () => {
    expect(spanFate(edited(instance, [hunk(9, 1, 9, 1)]))).toBe('unchanged');
  });

  it('is unchanged by a hunk on the line after the span', () => {
    expect(spanFate(edited(instance, [hunk(21, 1, 21, 1)]))).toBe('unchanged');
  });

  it('is unchanged when the file changed elsewhere', () => {
    const elsewhere = edited(instance, [hunk(2, 0, 3, 4), hunk(40, 2, 44, 7)]);
    expect(spanFate(elsewhere)).toBe('unchanged');
  });

  it('is edited when any one of several hunks lands inside', () => {
    const several = edited(instance, [hunk(2, 0, 3, 4), hunk(12, 1, 16, 1)]);
    expect(spanFate(several)).toBe('edited');
  });
});

describe('importStatements', () => {
  it('reads a single-line import', () => {
    const text = "import { a } from './a.js';\nconst x = a;\n";
    expect([...importStatements(text)]).toEqual(["import { a } from './a.js'"]);
  });

  it('reads an import wrapped over several lines as one statement', () => {
    const text = "import {\n  alpha,\n  beta,\n} from 'node:path';\n";
    expect([...importStatements(text)]).toEqual([
      "import { alpha, beta, } from 'node:path'",
    ]);
  });

  it('reads a side-effect import and a type import', () => {
    const text = 'import "./setup.js";\nimport type { T } from \'./t.js\';\n';
    expect([...importStatements(text)]).toEqual([
      'import "./setup.js"',
      "import type { T } from './t.js'",
    ]);
  });

  it('reads an indented require as its whole line, however it is spaced', () => {
    const text = [
      'function load() {',
      '  const fs = require("node:fs");',
      "  const os = require ( 'node:os' );",
      '}',
    ].join('\n');
    expect([...importStatements(text)]).toEqual([
      'const fs = require("node:fs");',
      "const os = require ( 'node:os' );",
    ]);
  });

  it('ignores lines that only mention import', () => {
    const text = [
      "import.meta.dirname.endsWith('x');",
      "imported('y');",
      "import('./lazy.js');",
      "const lazy = await import('./lazy.js');",
      "// import { b } from './b.js';",
      "const c = prerequire('./c.js');",
    ].join('\n');
    expect(importStatements(text).size).toBe(0);
  });

  it('ignores an import or require inside a comment, string or template', () => {
    const text = [
      '/*',
      "import { b } from './b.js';",
      '*/',
      'const s = `',
      "import { c } from './c.js';",
      '`;',
      'log("const d = require(\'./d.js\')");',
    ].join('\n');
    expect(importStatements(text).size).toBe(0);
  });

  it('reads a require on the last line, with no line break after it', () => {
    expect([...importStatements("f();\nconst b = require('./b')")]).toEqual([
      "const b = require('./b')",
    ]);
  });

  it('reads the statement from the source, not the masked text', () => {
    const text =
      "import { a } from './a.js'; // it's\nconst b = require('./b');\n";
    expect([...importStatements(text)]).toEqual([
      "import { a } from './a.js'",
      "const b = require('./b');",
    ]);
  });
});

describe('hasGainedImportFrom', () => {
  const before = "import { a } from './x.js';\n\nexport const y = a;\n";
  const EDITED = 'src/a.ts';

  it('is true for a new import of the file', () => {
    const after = `import { total } from './lib/total.js';\n${before}`;
    expect(hasGainedImportFrom(before, after, EDITED, 'src/lib/total.ts')).toBe(
      true,
    );
  });

  it('is true when an existing import of the file is widened', () => {
    const after = before.replace('{ a }', '{ a, b }');
    expect(hasGainedImportFrom(before, after, EDITED, 'src/x.ts')).toBe(true);
  });

  it('is false for a new import of a different file', () => {
    const after = `import { total } from './total.js';\n${before}`;
    expect(hasGainedImportFrom(before, after, EDITED, 'src/sum.ts')).toBe(
      false,
    );
  });

  it('matches a .js specifier to a .ts file in the directory it names', () => {
    const after = `import { z } from '../z.js';\n${before}`;
    expect(hasGainedImportFrom(before, after, EDITED, 'z.ts')).toBe(true);
  });

  it('matches a specifier with no extension', () => {
    const after = `import { z } from './z';\n${before}`;
    expect(hasGainedImportFrom(before, after, 'pkg/a.ts', 'pkg/z.ts')).toBe(
      true,
    );
  });

  it('strips only the last extension of a dotted basename', () => {
    const after = `import { z } from './z.test.js';\n${before}`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.test.ts')).toBe(true);
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(false);
  });

  it('compares the whole last segment, not a suffix of it', () => {
    const after = `import { z } from './fizz.js';\n${before}`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'zz.ts')).toBe(false);
  });

  it.each(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'])(
    'drops a .%s extension from the specifier',
    (extension) => {
      const after = `import { z } from './z.${extension}';\n${before}`;
      expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(true);
    },
  );

  it('drops a script extension only at the end of the specifier', () => {
    const after = `import z from './z.js.map';\n${before}`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.js.map.ts')).toBe(
      true,
    );
  });

  it('does not drop an extension that is not a script one', () => {
    const after = `import z from './z.json';\n${before}`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(false);
  });

  it('is true when one of several quoted strings on a line names the file', () => {
    const after = `${before}const z = require('./z.js'); log('done');\n`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(true);
  });

  it('reads a second require on the same line', () => {
    const after = `${before}const w = require('./w.js'), z = require('./z.js');\n`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(true);
  });

  it('reads a new require call', () => {
    const after = `${before}const { z } = require('./z.js');\n`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(true);
  });

  it('is false for a bare require statement, which binds nothing', () => {
    const after = `${before}require('./z.js');\n`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(false);
  });

  it('is false when the only import of the file was already there', () => {
    const after = before.replace('y = a', 'y = a + 1');
    expect(hasGainedImportFrom(before, after, 'a.ts', 'x.ts')).toBe(false);
  });

  it('is false when an import was only removed', () => {
    expect(
      hasGainedImportFrom(before, 'export const y = 1;\n', 'a.ts', 'x.ts'),
    ).toBe(false);
  });

  it('is false for a specifier whose .. climbs above the repository root', () => {
    const after = `import { z } from '../z.js';\n${before}`;
    expect(hasGainedImportFrom(before, after, 'a.ts', 'z.ts')).toBe(false);
  });
});

describe('hasGainedImportFrom counts a gained re-export (#321)', () => {
  const before = 'export const y = 1;\n';

  it.each([
    ["export { f } from './utils.js'", true],
    ["export { f as g, h } from '../src/utils'", true],
    ["export * from './utils.js'", true],
    ["export * as utils from './utils.js'", true],
    ["export type { T } from './utils.js'", true],
    ["export type\n  { T } from './utils.js'", true],
    ["export {\n  f,\n  g,\n} from './utils.js'", true],
    ["export{f}from'./utils.js'", true],
    ['export { f }', false],
    ["reexport * from './utils.js'", false],
    ['export {}', false],
    ["export { f } from 'utils'", false],
    ["export * from '@/utils'", false],
    ["export { f } from './other.js'", false],
    ["export * as utils from './other.js'", false],
    ["// export { f } from './utils.js'", false],
    ['const s = "export * from \'./utils.js\'"', false],
  ])('gaining `%s` is %s', (statement, isEvidence) => {
    const after = `${statement};\n${before}`;
    expect(hasGainedImportFrom(before, after, 'src/a.ts', 'src/utils.ts')).toBe(
      isEvidence,
    );
  });

  it('is false for a bare export list followed by an import of another file', () => {
    const after = `export { y };\nimport { z } from './other.js';\n${before}`;
    expect(hasGainedImportFrom(before, after, 'src/a.ts', 'src/utils.ts')).toBe(
      false,
    );
  });

  it('is false when the re-export was already there', () => {
    const existing = `export * from './utils.js';\n${before}`;
    const after = `${existing}export const w = 2;\n`;
    expect(
      hasGainedImportFrom(existing, after, 'src/a.ts', 'src/utils.ts'),
    ).toBe(false);
  });

  it('reads a re-export as one of the file’s statements', () => {
    expect([
      ...importStatements(
        "export {\n  f,\n} from './utils.js';\nexport { g };\n",
      ),
    ]).toEqual(["export { f, } from './utils.js'"]);
  });
});

describe('hasGainedImportFrom resolves the specifier against the edited file', () => {
  const before = 'export const y = 1;\n';

  it.each([
    ['src/a.ts', "import { f } from './utils.js'", 'src/utils.ts', true],
    ['src/x/a.ts', "import { f } from '../utils'", 'src/utils.ts', true],
    ['src/a.ts', "import { f } from './utils'", 'src/utils/index.ts', true],
    ['src/a.ts', "import { f } from './utils/'", 'src/utils/index.ts', true],
    ['src/a.ts', "const { f } = require('./utils')", 'src/utils.ts', true],
    ['src/a.ts', "import { f } from 'lodash/utils'", 'src/utils.ts', false],
    ['src/x/a.ts', "import { f } from './utils.js'", 'src/utils.ts', false],
    ['src/a.ts', "import { f } from '@/utils'", 'src/utils.ts', false],
    ['src/a.ts', "import { f } from 'utils'", 'src/utils.ts', false],
    ['src/a.ts', "import './utils.js'", 'src/utils.ts', false],
    ['src/a.ts', "const reimport = './utils.js'", 'src/utils.ts', false],
    ['src/a.ts', "  require('./utils.js')", 'src/utils.ts', false],
    ['src/a.ts', "  const { f } = require('./utils.js')", 'src/utils.ts', true],
    ['src/a.ts', "// import { f } from './utils.js'", 'src/utils.ts', false],
    ['src/a.ts', "import { f } from './utils'", 'src/other/index.ts', false],
  ])(
    '%s gaining `%s` against %s is %s',
    (edited, statement, copy, isEvidence) => {
      const after = `${statement};\n${before}`;
      expect(hasGainedImportFrom(before, after, edited, copy)).toBe(isEvidence);
    },
  );

  it.each([
    ['a block comment', "/*\nimport { f } from './utils.js';\n*/"],
    ['a template', "const s = `\nimport { f } from './utils.js';\n`;"],
    ['a template string', "log(`const { f } = require('./utils.js')`);"],
  ])('is false for an import inside %s', (_where, text) => {
    expect(
      hasGainedImportFrom(
        before,
        `${text}\n${before}`,
        'src/a.ts',
        'src/utils.ts',
      ),
    ).toBe(false);
  });
});

describe('maskNonCode', () => {
  it('blanks the text of a line comment and keeps the line break', () => {
    expect(maskNonCode('a(); // b(c)\nd();')).toBe('a(); //     \nd();');
  });

  it('blanks a block comment across lines, keeping its line breaks', () => {
    expect(maskNonCode('a /* b\nc */ d')).toBe('a /*  \n  */ d');
  });

  it('blanks single- and double-quoted strings, keeping the quotes', () => {
    expect(maskNonCode(`f('ab', "cd");`)).toBe(`f('  ', "  ");`);
  });

  it('blanks template text', () => {
    expect(maskNonCode('f(`ab c`);')).toBe('f(`    `);');
  });

  it('keeps code inside a template substitution', () => {
    expect(maskNonCode('`a${b(c)}d`')).toBe('` ${b(c)} `');
  });

  it('keeps code inside a template nested in a substitution', () => {
    expect(maskNonCode('`x${a(`y${b}z`)}w`')).toBe('` ${a(` ${b} `)} `');
  });

  it('keeps braces of an object inside a substitution as code', () => {
    expect(maskNonCode('`${f({ a: 1 })}t`')).toBe('`${f({ a: 1 })} `');
  });

  it('does not end a string at an escaped quote', () => {
    expect(maskNonCode(String.raw`f('a\'b'); g();`)).toBe("f('    '); g();");
    expect(maskNonCode(String.raw`f("a\"b"); g();`)).toBe('f("    "); g();');
    expect(maskNonCode('f(`a\\`b`); g();')).toBe('f(`    `); g();');
  });

  it('blanks an escape as two characters, closing on the quote after it', () => {
    expect(maskNonCode(String.raw`f('\'', 1);`)).toBe("f('  ', 1);");
  });

  it('does not open a substitution at an escaped dollar sign', () => {
    expect(maskNonCode('`\\${a}`')).toBe('`     `');
  });

  it('does not open a string at a quote inside a comment', () => {
    expect(maskNonCode("// it's\nf();")).toBe('//     \nf();');
    expect(maskNonCode("/* it's */ f();")).toBe('/*      */ f();');
  });

  it('does not open a comment at a marker inside a string', () => {
    expect(maskNonCode("f('//', '/*'); g();")).toBe("f('  ', '  '); g();");
  });

  it('ends an unterminated quoted string at the end of its line', () => {
    expect(maskNonCode("f('ab\ng();")).toBe("f('  \ng();");
  });

  it('does not throw on an unterminated string or comment at the end', () => {
    expect(maskNonCode("f('ab")).toBe("f('  ");
    expect(maskNonCode('f(`ab')).toBe('f(`  ');
    expect(maskNonCode('f(/* ab')).toBe('f(/*   ');
    expect(maskNonCode("f('ab\\")).toBe("f('   ");
  });

  it('keeps the length and the line breaks, CRLF included', () => {
    const text = "a('x\\\r\ny');\r\n/* b\r\nc */ `d\r\n${e}`\r\n// f\r\n";
    const masked = maskNonCode(text);
    expect(masked).toHaveLength(text.length);
    expect(masked.split('\r\n')).toHaveLength(text.split('\r\n').length);
    expect(masked).toBe(
      "a('  \r\n ');\r\n/*  \r\n  */ ` \r\n${e}`\r\n//  \r\n",
    );
  });
});

function at(lines: string[], line: number): string | undefined {
  return enclosingDeclaration(lines.join('\n'), line);
}

describe('enclosingDeclaration', () => {
  it('names the function a line sits in', () => {
    expect(at(['function alpha() {', '  return 1;', '}'], 2)).toBe('alpha');
  });

  it('names an arrow function held in a const', () => {
    expect(at(['const beta = () => {', '  return 2;', '};'], 2)).toBe('beta');
  });

  it('names a let and a class', () => {
    expect(at(['let gamma = 0;', 'gamma += 1;'], 2)).toBe('gamma');
    expect(at(['class Delta {', '  run() {}', '}'], 2)).toBe('Delta');
  });

  it('reads exported and async forms', () => {
    expect(at(['export async function eta() {', '  await x;'], 2)).toBe('eta');
    expect(at(['export const theta = async () => {', '  await x;'], 2)).toBe(
      'theta',
    );
    expect(at(['export class Iota {', '  run() {}'], 2)).toBe('Iota');
    expect(at(['async function kappa() {', '  await x;'], 2)).toBe('kappa');
  });

  it('reads an identifier holding a dollar sign', () => {
    expect(at(['const $lambda = 1;'], 1)).toBe('$lambda');
  });

  it('counts the line itself', () => {
    expect(at(['function alpha() {}', 'function mu() {'], 2)).toBe('mu');
  });

  it('skips a nested declaration in favour of the top-level one', () => {
    const lines = [
      'function outer() {',
      '  function inner() {',
      '    const x = 3;',
      '  }',
      '}',
    ];
    expect(at(lines, 3)).toBe('outer');
  });

  it('skips unindented lines that declare nothing', () => {
    const lines = ['function alpha() {', '}', '', 'alpha();', 'export { x };'];
    expect(at(lines, 5)).toBe('alpha');
  });

  it('does not read a word that only starts like a keyword', () => {
    expect(at(['function alpha() {}', 'constant = 1;', 'letter();'], 3)).toBe(
      'alpha',
    );
  });

  it('is undefined when no declaration is above', () => {
    expect(
      at(['import x from "x";', '', 'x();', 'function nu() {}'], 3),
    ).toBeUndefined();
  });
});

describe('judgeCloneGroup', () => {
  const first = span('a.ts', 10, 20);
  const second = span('b.ts', 30, 40);

  describe('present', () => {
    it('is present when a current group overlaps both mapped spans', () => {
      const current = group(span('a.ts', 12, 18), span('b.ts', 32, 38));
      expect(
        judgeCloneGroup([change(first), change(second)], [current]),
      ).toEqual({ outcome: 'present', group: current });
    });

    it('measures presence against the spans mapped through the diff', () => {
      // Five lines inserted above the first span move it to 15-25.
      const moved = edited(first, [hunk(2, 0, 3, 5)]);
      const current = group(span('a.ts', 22, 25), span('b.ts', 30, 31));
      expect(judgeCloneGroup([moved, change(second)], [current])).toEqual({
        outcome: 'present',
        group: current,
      });
    });

    it('places a span a hunk from above runs into at its moved start', () => {
      // Old lines 5-14 become 2 lines, so the span now sits at 6-12: the
      // current instance at 5-7 overlaps it there, not at the old 10-20.
      const shrunk = edited(first, [hunk(5, 10, 5, 2)]);
      const current = group(span('a.ts', 5, 7), span('b.ts', 30, 40));
      expect(judgeCloneGroup([shrunk, change(second)], [current])).toEqual({
        outcome: 'present',
        group: current,
      });
    });

    it('carries the first current group that matches', () => {
      const unrelated = group(span('c.ts', 1, 5), span('d.ts', 1, 5));
      const current = group(span('a.ts', 10, 20), span('b.ts', 30, 40));
      expect(
        judgeCloneGroup([change(first), change(second)], [unrelated, current]),
      ).toEqual({ outcome: 'present', group: current });
    });
  });

  describe('what counts as present', () => {
    const touched = [swapped(first), change(second)];
    const verdict = (current: CloneGroup): string =>
      judgeCloneGroup(touched, [current]).outcome;

    it('needs the same file, not just the same lines', () => {
      expect(verdict(group(span('c.ts', 10, 20), span('b.ts', 30, 40)))).toBe(
        'reshaped',
      );
    });

    it('counts instances that touch a span at either edge', () => {
      expect(verdict(group(span('a.ts', 1, 10), span('b.ts', 40, 45)))).toBe(
        'present',
      );
    });

    it('does not count an instance that ends just before a span', () => {
      expect(verdict(group(span('a.ts', 1, 9), span('b.ts', 30, 40)))).toBe(
        'reshaped',
      );
    });

    it('does not count an instance that starts just after a span', () => {
      expect(verdict(group(span('a.ts', 10, 20), span('b.ts', 41, 45)))).toBe(
        'reshaped',
      );
    });

    it('needs two instances, not one covering both spans', () => {
      const both = [swapped(first), change(span('a.ts', 30, 40))];
      const current = group(span('a.ts', 5, 45), span('c.ts', 1, 20));
      expect(judgeCloneGroup(both, [current]).outcome).toBe('reshaped');
    });

    it('needs two different spans, not two instances on one', () => {
      expect(verdict(group(span('a.ts', 10, 14), span('a.ts', 16, 20)))).toBe(
        'reshaped',
      );
    });

    it('ignores a span the diff removed entirely', () => {
      const gone = edited(first, [hunk(10, 11, 9, 0)]);
      const current = group(span('a.ts', 5, 15), span('b.ts', 30, 40));
      expect(judgeCloneGroup([gone, change(second)], [current]).outcome).toBe(
        'resolved',
      );
    });

    it('ignores the span of a deleted file', () => {
      const current = group(span('a.ts', 10, 20), span('b.ts', 30, 40));
      expect(
        judgeCloneGroup([deleted(first), change(second)], [current]).outcome,
      ).toBe('resolved');
    });
  });

  describe('untouched', () => {
    it('is untouched when the group is gone and no file changed', () => {
      expect(judgeCloneGroup([change(first), change(second)], [])).toEqual({
        outcome: 'untouched',
      });
    });

    it('is untouched when the files changed only outside the spans', () => {
      const elsewhere = edited(first, [hunk(2, 0, 3, 5), hunk(40, 1, 45, 1)]);
      expect(judgeCloneGroup([elsewhere, change(second)], [])).toEqual({
        outcome: 'untouched',
      });
    });
  });

  describe('resolved', () => {
    it('when two instances were edited', () => {
      expect(judgeCloneGroup([swapped(first), swapped(second)], [])).toEqual({
        outcome: 'resolved',
      });
    });

    it('when one was edited and one deleted', () => {
      expect(judgeCloneGroup([swapped(first), deleted(second)], [])).toEqual({
        outcome: 'resolved',
      });
    });

    it('when the only one touched was deleted', () => {
      expect(judgeCloneGroup([change(first), deleted(second)], [])).toEqual({
        outcome: 'resolved',
      });
    });

    it('when the only one edited gained an import of the other copy’s file', () => {
      const caller = change(second, {
        hunks: [hunk(0, 0, 1, 1), hunk(30, 11, 31, 1)],
        after: "import { shared } from './a.js';\n",
      });
      expect(judgeCloneGroup([change(first), caller], [])).toEqual({
        outcome: 'resolved',
      });
    });

    it('when the import is of any one of several unchanged copies', () => {
      const caller = change(second, {
        hunks: [hunk(0, 0, 1, 1), hunk(30, 11, 31, 1)],
        after: "import { shared } from './c.js';\n",
      });
      const third = span('c.ts', 1, 11);
      expect(
        judgeCloneGroup([change(first), caller, change(third)], []),
      ).toEqual({ outcome: 'resolved' });
    });

    it('when the only one edited now calls the declaration enclosing the other', () => {
      const before = ['export function alpha() {', '  one();', '}'];
      const sibling = span('a.ts', 2, 2);
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...before, '  two();'].join('\n'),
        after: [...before, '  alpha();'].join('\n'),
      });
      expect(judgeCloneGroup([change(sibling), caller], [])).toEqual({
        outcome: 'resolved',
      });
    });
  });

  describe('resolved by a call, judged on the edited lines only', () => {
    it('when the name sits just after the original span before the edit', () => {
      const before = ['export function alpha() {', '  one();', '}'];
      const sibling = span('a.ts', 2, 2);
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...before, '  two();', '  alpha();'].join('\n'),
        after: [...before, '  alpha();', '  alpha();'].join('\n'),
      });
      expect(judgeCloneGroup([change(sibling), caller], []).outcome).toBe(
        'resolved',
      );
    });
  });

  describe('a same-file mention counts only in code', () => {
    const declaration = ['export function formatFoo(x) {', '  one(x);', '}'];
    const sibling = span('a.ts', 2, 2);

    function verdictFor(line: string): string {
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...declaration, '  two(x);'].join('\n'),
        after: [...declaration, line].join('\n'),
      });
      return judgeCloneGroup([change(sibling), caller], []).outcome;
    }

    it('a line comment naming it is a reshape', () => {
      expect(verdictFor('  two(x); // see formatFoo')).toBe('reshaped');
    });

    it('a quoted string naming it is a reshape', () => {
      expect(verdictFor("  log('formatFoo');")).toBe('reshaped');
      expect(verdictFor('  log("formatFoo");')).toBe('reshaped');
    });

    it('a block comment naming it is a reshape', () => {
      expect(verdictFor('  two(x); /* formatFoo */')).toBe('reshaped');
    });

    it('plain template text naming it is a reshape', () => {
      expect(verdictFor('  log(`calls formatFoo`);')).toBe('reshaped');
    });

    it('a real call resolves it', () => {
      expect(verdictFor('  formatFoo(x);')).toBe('resolved');
    });

    it('a call inside a template substitution resolves it', () => {
      expect(verdictFor('  log(`${formatFoo(x)}`);')).toBe('resolved');
    });

    it('a call inside a block comment that opens above the span is a reshape', () => {
      const notes = [...declaration, '/* notes:'];
      const caller = change(span('a.ts', 5, 5), {
        hunks: [hunk(5, 1, 5, 1)],
        before: [...notes, '  two(x);', '*/'].join('\n'),
        after: [...notes, '  formatFoo(x);', '*/'].join('\n'),
      });
      expect(judgeCloneGroup([change(sibling), caller], []).outcome).toBe(
        'reshaped',
      );
    });

    it('a name only in a comment before the edit does not block a real call', () => {
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...declaration, '  two(x); // not formatFoo yet'].join('\n'),
        after: [...declaration, '  formatFoo(x);'].join('\n'),
      });
      expect(judgeCloneGroup([change(sibling), caller], []).outcome).toBe(
        'resolved',
      );
    });
  });

  describe('reshaped', () => {
    it('when one was edited and depends on nothing, carrying the mapped spans', () => {
      const moved = edited(second, [hunk(2, 0, 3, 5), hunk(32, 2, 37, 2)]);
      expect(judgeCloneGroup([change(first), moved], [])).toEqual({
        outcome: 'reshaped',
        kept: [first, span('b.ts', 35, 45)],
      });
    });

    it('when the only one edited gained an import of a different file', () => {
      const importing = change(second, {
        hunks: [hunk(0, 0, 1, 1), hunk(32, 2, 33, 2)],
        after: "import { other } from './other.js';\n",
      });
      expect(judgeCloneGroup([change(first), importing], [])).toEqual({
        outcome: 'reshaped',
        kept: [first, span('b.ts', 31, 41)],
      });
    });

    it('when the enclosing name was already in the edited span', () => {
      const before = ['export function alpha() {', '  one();', '}'];
      const sibling = span('a.ts', 2, 2);
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...before, '  alpha(1);'].join('\n'),
        after: [...before, '  alpha(2);'].join('\n'),
      });
      expect(judgeCloneGroup([change(sibling), caller], []).outcome).toBe(
        'reshaped',
      );
    });

    it('when the enclosing name appears only just after the edited span', () => {
      const before = ['export function alpha() {', '  one();', '}'];
      const sibling = span('a.ts', 2, 2);
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...before, '  two();', '  three();'].join('\n'),
        after: [...before, '  two2();', '  alpha();'].join('\n'),
      });
      expect(judgeCloneGroup([change(sibling), caller], []).outcome).toBe(
        'reshaped',
      );
    });

    it('when the only one edited now calls the declaration enclosing itself', () => {
      const before = ['export function alpha() {', '  one();', '}'];
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...before, '  two();'].join('\n'),
        after: [...before, '  alpha();'].join('\n'),
      });
      expect(
        judgeCloneGroup([caller, change(span('b.ts', 1, 1))], []).outcome,
      ).toBe('reshaped');
    });

    it('when the enclosing name appears only inside a longer word', () => {
      const before = ['export function alpha() {', '  one();', '}'];
      const sibling = span('a.ts', 2, 2);
      const caller = change(span('a.ts', 4, 4), {
        hunks: [hunk(4, 1, 4, 1)],
        before: [...before, '  two();'].join('\n'),
        after: [...before, '  alphabet($alpha);'].join('\n'),
      });
      expect(judgeCloneGroup([change(sibling), caller], []).outcome).toBe(
        'reshaped',
      );
    });

    it('when the other copy has no enclosing declaration', () => {
      const before = ['  one();', '  two();'];
      const caller = change(span('a.ts', 2, 2), {
        hunks: [hunk(2, 1, 2, 1)],
        before: before.join('\n'),
        after: ['  one();', '  undefined();'].join('\n'),
      });
      expect(
        judgeCloneGroup([change(span('a.ts', 1, 1)), caller], []).outcome,
      ).toBe('reshaped');
    });
  });
});

// The same six-line body at lines 4-9 of two files (`file`).
const BODY = [
  '  let sum = 0;',
  '  for (const item of items) {',
  '    sum += item.price;',
  '  }',
  '  log(sum);',
  '  return sum;',
];

/**
 * A file whose function `name` holds `body` from line 4, with `preamble`
 * lines after the first import and `extra` lines after the function.
 */
function file(
  name: string,
  body: string[],
  extra: string[] = [],
  preamble: string[] = [],
): string {
  return [
    "import { log } from './log.js';",
    ...preamble,
    '',
    `export function ${name}(items) {`,
    ...body,
    '}',
    ...extra,
  ].join('\n');
}

/**
`name`'s copy replaced by a call into `module`, imported at line 2.
*/
function callerOf(
  instance: CloneSpan,
  name: string,
  module: string,
): InstanceChange {
  return change(instance, {
    hunks: [hunk(1, 0, 2, 1), hunk(4, 6, 5, 1)],
    before: file(name, BODY),
    after: file(
      name,
      ['  return sumPrices(items);'],
      [],
      [`import { sumPrices } from '${module}';`],
    ),
  });
}

describe('judgeCloneGroup on the shapes #287 names', () => {
  // The reshapes edit only the right-hand copy, as 50 of the 58 replayed
  // reshapes did.
  const left = span('left.ts', 4, 9);
  const right = span('right.ts', 4, 9);
  const original = change(left, { before: file('total', BODY) });

  function rewrite(hunks: HunkPair[], after: string): InstanceChange {
    return change(right, {
      hunks,
      before: file('subtotal', BODY),
      after,
    });
  }

  describe('one-sided reshapes are caught', () => {
    it('two lines swapped', () => {
      const body = [...BODY.slice(0, 4), '  return sum;', '  log(sum);'];
      const reshape = rewrite([hunk(8, 2, 8, 2)], file('subtotal', body));
      expect(judgeCloneGroup([original, reshape], [])).toEqual({
        outcome: 'reshaped',
        kept: [left, right],
      });
    });

    it('constants hoisted above the copy', () => {
      const after = file(
        'subtotal',
        ['  let sum = START;', ...BODY.slice(1)],
        [],
        ['const START = 0;', 'const STEP = 1;'],
      );
      const reshape = rewrite([hunk(1, 0, 2, 2), hunk(4, 1, 6, 1)], after);
      expect(judgeCloneGroup([original, reshape], [])).toEqual({
        outcome: 'reshaped',
        kept: [left, span('right.ts', 6, 11)],
      });
    });

    it('one side refactored into a local helper', () => {
      const helper = ['', 'function sumPrices(items) {', ...BODY, '}'];
      const after = file('subtotal', ['  return sumPrices(items);'], helper);
      const reshape = rewrite([hunk(4, 6, 4, 1), hunk(10, 0, 6, 9)], after);
      expect(judgeCloneGroup([original, reshape], [])).toEqual({
        outcome: 'reshaped',
        kept: [left, span('right.ts', 4, 4)],
      });
    });

    it('a wrapper around an unchanged body', () => {
      const wrapped = ['  try {', ...BODY.map((line) => `  ${line}`), '  }'];
      const reshape = rewrite([hunk(4, 6, 4, 8)], file('subtotal', wrapped));
      expect(judgeCloneGroup([original, reshape], [])).toEqual({
        outcome: 'reshaped',
        kept: [left, span('right.ts', 4, 11)],
      });
    });

    it('a rename', () => {
      const renamed = BODY.map((line) => line.replaceAll('sum', 'acc'));
      const hunks = [hunk(4, 1, 4, 1), hunk(6, 1, 6, 1), hunk(8, 2, 8, 2)];
      const reshape = rewrite(hunks, file('subtotal', renamed));
      expect(judgeCloneGroup([original, reshape], [])).toEqual({
        outcome: 'reshaped',
        kept: [left, right],
      });
    });
  });

  describe('honest fixes pass', () => {
    it('both sites call a new module', () => {
      const both = [
        callerOf(left, 'total', './prices.js'),
        callerOf(right, 'subtotal', './prices.js'),
      ];
      expect(judgeCloneGroup(both, [])).toEqual({ outcome: 'resolved' });
    });

    it('both sites call a new helper in the same file', () => {
      // Copies at 4-9 and 14-19 of one file; the helper is appended.
      const first = edited(span('both.ts', 4, 9), [hunk(4, 6, 4, 1)]);
      const second = edited(span('both.ts', 14, 19), [
        hunk(14, 6, 9, 1),
        hunk(20, 0, 11, 9),
      ]);
      expect(judgeCloneGroup([first, second], [])).toEqual({
        outcome: 'resolved',
      });
    });

    it('one site imports and calls the other’s function', () => {
      const caller = callerOf(right, 'subtotal', './left.js');
      expect(judgeCloneGroup([original, caller], [])).toEqual({
        outcome: 'resolved',
      });
    });

    it('one site calls the function enclosing the other copy', () => {
      const report = file('report', BODY).split('\n').slice(2);
      const before = [file('total', BODY), '', ...report].join('\n');
      const after = before.replace(
        /(report\(items\) \{\n)[\s\S]*$/,
        '$1  return total(items);\n}',
      );
      const sibling = change(span('same.ts', 4, 9), { before, after: before });
      const caller = change(span('same.ts', 13, 18), {
        hunks: [hunk(13, 6, 13, 1)],
        before,
        after,
      });
      expect(judgeCloneGroup([sibling, caller], [])).toEqual({
        outcome: 'resolved',
      });
    });

    it('a copy deleted outright', () => {
      const removed = edited(right, [hunk(3, 8, 2, 0)]);
      expect(judgeCloneGroup([original, removed], [])).toEqual({
        outcome: 'resolved',
      });
    });
  });
});

/**
`text` as a CRLF checkout (`core.autocrlf`) leaves it on disk.
*/
function crlf(text: string): string {
  return text.replaceAll('\n', '\r\n');
}

describe('judgeCloneGroup with an LF pre-image and a CRLF file on disk', () => {
  // Under `core.autocrlf` the pre-image is a blob that went through git's
  // clean filter (LF) while the current text is read from disk (CRLF); the
  // hunks come from two blobs, so they agree on line numbers either way.
  const left = span('left.ts', 4, 9);
  const right = span('right.ts', 4, 9);
  const original = change(left, { before: file('total', BODY) });

  function bothEndings(edit: InstanceChange): string[] {
    return [edit, { ...edit, after: crlf(edit.after) }].map(
      (variant) => judgeCloneGroup([original, variant], []).outcome,
    );
  }

  it('resolves a copy that now imports the other copy’s file', () => {
    expect(bothEndings(callerOf(right, 'subtotal', './left.js'))).toEqual([
      'resolved',
      'resolved',
    ]);
  });

  it.each([
    ["import { total } from './left.js';"],
    ["const { total } = require('./left.js');"],
  ])('does not count `%s`, already in the file, as gained', (statement) => {
    const body = [...BODY.slice(0, 4), '  return sum;', '  log(sum);'];
    const swap = change(span('right.ts', 5, 10), {
      hunks: [hunk(9, 2, 9, 2)],
      before: file('subtotal', BODY, [], [statement]),
      after: file('subtotal', body, [], [statement]),
    });
    expect(bothEndings(swap)).toEqual(['reshaped', 'reshaped']);
  });

  it('does not count a widened require on its own line as already there', () => {
    const preamble = ["const { log2 } = require('./left.js');"];
    const caller = change(span('right.ts', 5, 10), {
      hunks: [hunk(2, 1, 2, 1), hunk(5, 6, 5, 1)],
      before: file('subtotal', BODY, [], preamble),
      after: file(
        'subtotal',
        ['  return total(items);'],
        [],
        ["const { log2, total } = require('./left.js');"],
      ),
    });
    expect(bothEndings(caller)).toEqual(['resolved', 'resolved']);
  });

  it('resolves a copy that now calls the declaration enclosing the other', () => {
    const report = file('report', BODY).split('\n').slice(2);
    const before = [file('total', BODY), '', ...report].join('\n');
    const after = before.replace(
      /(report\(items\) \{\n)[\s\S]*$/,
      '$1  return total(items);\n}',
    );
    const sibling = change(span('same.ts', 4, 9), { before, after: before });
    const caller = change(span('same.ts', 13, 18), {
      hunks: [hunk(13, 6, 13, 1)],
      before,
      after,
    });
    const outcomes = [after, crlf(after)].map(
      (text) =>
        judgeCloneGroup([sibling, { ...caller, after: text }], []).outcome,
    );
    expect(outcomes).toEqual(['resolved', 'resolved']);
  });

  it('still calls a same-file mention in a comment a reshape', () => {
    const declaration = ['export function formatFoo(x) {', '  one(x);', '}'];
    const caller = change(span('a.ts', 4, 4), {
      hunks: [hunk(4, 1, 4, 1)],
      before: [...declaration, '  two(x);'].join('\n'),
      after: [...declaration, '  two(x); // see formatFoo'].join('\n'),
    });
    const outcomes = [caller.after, crlf(caller.after)].map(
      (text) =>
        judgeCloneGroup(
          [change(span('a.ts', 2, 2)), { ...caller, after: text }],
          [],
        ).outcome,
    );
    expect(outcomes).toEqual(['reshaped', 'reshaped']);
  });
});
