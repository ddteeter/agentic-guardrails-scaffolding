/**
 * The rule itself, and its list of files held to what the files do.
 *
 * The rule is run here over every shipped file, not only those `eslint .`
 * reads: the `.mjs` scripts are outside every tsconfig, so ESLint's own run
 * leaves them out.
 */
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

import { MAY_LOOK, oneLook } from './one-look.mjs';

const root = path.resolve(import.meta.dirname, '..');
const HOME = 'guardrails-core/src/open-once.ts';
const linter = new Linter();

/** The looks the rule finds in `text`, by name. */
function looksIn(text, filename = 'a.ts') {
  const found = linter.verify(
    text,
    [
      {
        files: ['**/*.{ts,mts,js,mjs,cjs}'],
        languageOptions: { parser: tseslint.parser },
        linterOptions: { noInlineConfig: true },
        plugins: { repo: { rules: { 'one-look': oneLook } } },
        rules: { 'repo/one-look': 'error' },
      },
    ],
    { filename },
  );
  const broken = found.filter(({ ruleId }) => ruleId !== 'repo/one-look');
  expect(broken).toEqual([]);
  return found.map(({ message }) => /`(.*?)`/.exec(message)?.[1]);
}

/** Every file this repository ships or runs, tests aside. */
function shippedFiles() {
  return globSync(
    [
      '.agents/*.mts',
      'guardrails-core/*.mts',
      'guardrails-core/src/**/*.ts',
      'scripts/**/*.{ts,mjs}',
    ],
    { cwd: root, exclude: ['**/node_modules/**', '**/*.test.*'] },
  );
}

describe('one-look', () => {
  it.each([
    ["import { existsSync } from 'node:fs';", ['existsSync']],
    ["import { statSync as look } from 'fs';", ['statSync']],
    ["import { 'lstatSync' as look } from 'fs';", ['lstatSync']],
    ["import fs from 'node:fs'; fs.accessSync('a');", ['accessSync']],
    ["import * as fs from 'fs'; fs.existsSync('a');", ['existsSync']],
    ["import * as fs from 'fs'; fs['existsSync']('a');", ['existsSync']],
    ["import * as fs from 'fs'; fs.default.statSync('a');", ['statSync']],
    ["import * as fs from 'fs'; const { statSync } = fs;", ['statSync']],
    ["import { default as fs } from 'fs'; fs.statSync('a');", ['statSync']],
    ["export { existsSync } from 'node:fs';", ['existsSync']],
    ["export * from 'node:fs';", ['*']],
    ["const { existsSync: is } = require('fs');", ['existsSync']],
    ["const fs = require('node:fs'); fs.statSync('a');", ['statSync']],
    ["require('fs').statSync('a');", ['statSync']],
    ["const { lstatSync } = await import('node:fs');", ['lstatSync']],
    ["(await import('node:fs')).existsSync('a');", ['existsSync']],
    ["import { stat, access } from 'node:fs/promises';", ['stat', 'access']],
    ["import * as fs from 'fs/promises'; fs.lstat('a');", ['lstat']],
    ["import { promises } from 'fs'; promises.stat('a');", ['stat']],
    ["import { promises as p } from 'fs'; p.access('a');", ['access']],
    ["import fs from 'fs'; fs.promises.stat('a');", ['stat']],
    ["const { promises: { stat } } = require('fs');", ['stat']],
    ["const p = require('fs').promises; p.stat('a');", ['stat']],
  ])('finds %s', (text, looks) => {
    expect(looksIn(text)).toEqual(looks);
  });

  it.each([
    "import { readFileSync, stat } from 'node:fs';",
    "import { readFile, open } from 'node:fs/promises';",
    "import { existsSync } from './mine.js'; existsSync('a');",
    "import { open } from 'fs/promises'; const h = await open('a'); h.stat();",
    'const fs = seams(); fs.existsSync("a");',
    "import fs from 'fs'; function f(fs) { return fs.existsSync('a'); }",
  ])('leaves %s alone', (text) => {
    expect(looksIn(text)).toEqual([]);
  });

  it('says what to use instead', () => {
    expect(oneLook.meta.messages.look).toContain(HOME);
  });

  it('is why the code before this rule would not pass', () => {
    const before = [
      'function text(file) {',
      '  return existsSync(file) ? readFileSync(file, "utf8") : undefined;',
      '}',
    ].join('\n');
    expect(
      looksIn(`import { existsSync, readFileSync } from 'node:fs';\n${before}`),
    ).toEqual(['existsSync']);
  });
});

describe('the files that may look', () => {
  it('are exactly the ones that do', () => {
    const looking = shippedFiles().filter(
      (file) => looksIn(readFileSync(path.join(root, file), 'utf8'), file)[0],
    );
    expect(looking.toSorted()).toEqual(Object.keys(MAY_LOOK).toSorted());
  }, 30_000);

  it('each say why', () => {
    for (const reason of Object.values(MAY_LOOK)) {
      expect(reason.length).toBeGreaterThan(10);
    }
  });
});
