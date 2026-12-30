/**
The modules a source text names, in every form an import takes (#481).
*/

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { importSpecifiers } from '../src/import-specifiers.js';

function named(text: string, fileName = 'x.test.ts'): readonly string[] {
  return importSpecifiers(ts, fileName, text);
}

describe('a backtick inside a regular expression', () => {
  const quote = 'const quote = /`/;';

  // The unsafe direction: a test that reaches a changed helper would keep
  // results nothing had checked again.
  it.each([
    ['an import', `import { a } from './real';`],
    ['a dynamic import', `await import('./real');`],
    ['a require', `const a = require('./real');`],
  ])('hides no real one: %s', (_form, real) => {
    expect(named(`${quote}\n${real}`)).toEqual(['./real']);
  });

  it('makes sample text in a template string no import', () => {
    expect(
      named(`${quote}\nconst sample = \`import { a } from "./sample";\`;`),
    ).toEqual([]);
  });
});

describe('each form of import', () => {
  it.each([
    ['for effect', `import './m';`],
    ['default', `import a from './m';`],
    ['type only', `import type { A } from './m';`],
    ['export from', `export { a } from './m';`],
    ['export all', `export * from './m';`],
    ['import equals', `import a = require('./m');`],
    ['dynamic', `void import('./m');`],
    ['dynamic, in a template string', 'void import(`./m`);'],
    [
      'dynamic, inside a template string',
      'const t = `${await import("./m")}`;',
    ],
    ['a type', `let a: import('./m').A;`],
    ['typeof', `type M = typeof import('./m');`],
    ['require', `const a = require('./m');`],
    ['module.require', `const a = module.require('./m');`],
    ['an addition to a module', `declare module './m' {}\nexport {};`],
    ['define', `define(['./m'], () => 0);`],
    ['a named define', `define('me', ['./m'], () => 0);`],
    ['inside a function', `function f() { return import('./m'); }`],
  ])('is found: %s', (_form, text) => {
    expect(named(text)).toEqual(['./m']);
  });

  it('is found in order, once for each time it is written', () => {
    expect(
      named(
        `import './b';\nconst a = [require('./a'), import('./b')];\ndefine(['./c', './d']);`,
      ),
    ).toEqual(['./b', './a', './b', './c', './d']);
  });
});

describe('what names no module', () => {
  it.each([
    ['a comment', `// import './m';\n/* require('./m') */`],
    ['a string', `const s = "import './m'";`],
    ['an export of its own', `export const a = 1;\nexport { a as b };`],
    ['a name known only when it runs', `import(name); require(name);`],
    ['a call with nothing in it', `require(); define();`],
    ['another function', `load('./m'); resolve(['./m']); (() => 0)('./m');`],
    ['a module a script declares', `declare module './m' {}`],
    ['a namespace', `namespace M {}\nexport {};`],
    ['a list define does not take', `define('me', f, ['./m']);`],
    ['a name in define', `define('./m', () => 0);`],
    ['a type that is no string', `let a: import(A).B;`],
    ['a string that is called', `'require'('./m');`],
  ])('is not found: %s', (_what, text) => {
    expect(named(text)).toEqual([]);
  });
});

describe('which files are parsed', () => {
  const text = 'const quote = /`/;\nconst s = `import "./sample";`;';

  it.each(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'TS'])(
    'is every script: .%s',
    (extension) => {
      expect(named(text, `x.${extension}`)).toEqual([]);
    },
  );

  it('reads markup in a .jsx and a .tsx file', () => {
    const markup = `const a = <p>it's</p>;\nimport './m';`;
    expect(named(markup, 'x.jsx')).toEqual(['./m']);
    expect(named(markup, 'x.tsx')).toEqual(['./m']);
  });

  it('reads the script inside a file that is not one', () => {
    expect(
      named(
        `<template><p /></template>\n<script>import './m';</script>`,
        'x.vue',
      ),
    ).toEqual(['./m']);
    expect(
      named(`<script>const a = require('./m');</script>`, 'x.vue'),
    ).toEqual(['./m']);
  });
});
