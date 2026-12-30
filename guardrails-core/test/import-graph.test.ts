/**
Which in-repo files a source text imports, answered by TypeScript (#120).

The covering-test lookup used to find imports with a regex and resolve them
by guessing paths. The regex matched prose (#118), and the guessing never
knew about tsconfig `paths`, so an alias-heavy repo got no `relatedTests` at
all. These tests run the consumer-shaped path: a real tsconfig in a tmp repo,
resolved by the real `typescript`.
*/

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createImportResolver,
  createImportTracer,
  type ImportTracer,
} from '../src/import-graph.js';
import { withoutGlobalModules } from './without-global-modules.js';

// Some tests here need a repository with no `typescript` to find, which a
// `NODE_PATH` that holds one would defeat.
withoutGlobalModules();

let root: string;

function write(file: string, contents: string): void {
  const full = path.join(root, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

function importsOf(
  fromFile: string,
  text: string,
): readonly string[] | undefined {
  return createImportResolver(root, () => ts)?.(fromFile, text);
}

beforeEach(() => {
  // `tmpdir()` is a symlink on macOS (/var -> /private/var), which is the
  // shape a resolver that returns real paths has to cope with.
  root = mkdtempSync(path.join(tmpdir(), 'import-graph-'));
  write('src/a.ts', 'export const a = 1;\n');
  write('src/lib/index.ts', `export * from '../a.js';\n`);
  write('src/legacy.cjs', 'module.exports = 1;\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('createImportResolver — import forms', () => {
  beforeEach(() => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'nodenext',
          moduleResolution: 'nodenext',
          allowJs: true,
        },
      }),
    );
  });

  it('resolves a .js specifier to the .ts file it means', () => {
    expect(
      importsOf('test/x.test.ts', `import { a } from '../src/a.js';`),
    ).toEqual(['src/a.ts']);
  });

  it('resolves an extensionless specifier', () => {
    expect(
      importsOf('test/x.test.ts', `import { a } from '../src/a';`),
    ).toEqual(['src/a.ts']);
  });

  it('resolves a barrel directory to its index', () => {
    expect(
      importsOf('test/x.test.ts', `import { a } from '../src/lib';`),
    ).toEqual(['src/lib/index.ts']);
  });

  it('resolves require, dynamic import and export-from', () => {
    expect(
      importsOf(
        'test/x.test.ts',
        [
          `const legacy = require('../src/legacy.cjs');`,
          `await import('../src/lib/index.js');`,
          `export { a } from '../src/a.js';`,
        ].join('\n'),
      ),
    ).toEqual(['src/legacy.cjs', 'src/lib/index.ts', 'src/a.ts']);
  });

  it('resolves .js, .jsx, .mjs and .cjs specifiers to their TypeScript sources', () => {
    // ESM TypeScript names the EMITTED file. One of each ending, so a repo
    // writing `.mjs` specifiers is not silently left without hints.
    write('src/w.tsx', 'export const w = 1;\n');
    write('src/x.tsx', 'export const x = 1;\n');
    write('src/m.mts', 'export const m = 1;\n');
    write('src/c.cts', 'export const c = 1;\n');
    expect(
      importsOf(
        'test/x.test.ts',
        [
          `import { w } from '../src/w.js';`,
          `import { x } from '../src/x.jsx';`,
          `import { m } from '../src/m.mjs';`,
          `import c = require('../src/c.cjs');`,
        ].join('\n'),
      ),
    ).toEqual(['src/w.tsx', 'src/x.tsx', 'src/m.mts', 'src/c.cts']);
  });

  it('drops a node: builtin even where a repo file shares its name', () => {
    // A substring matcher would be fooled by `node:path` and `src/path.ts`.
    write('src/path.ts', 'export const p = 1;\n');
    expect(
      importsOf('test/x.test.ts', `import path from 'node:path';`),
    ).toEqual([]);
  });

  it('ignores import-shaped text in comments, strings and templates', () => {
    // #118's input among them: a `"."` between two quoted strings in prose.
    expect(
      importsOf(
        'test/x.test.ts',
        [
          `// import { a } from '../src/a.js';`,
          `/* cards in data-part="rail". "The harness */`,
          `const s = "import '../src/a.js'";`,
          'const t = `import { a } from "../src/a.js"`;',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('keeps the repo imports that sit beside unresolvable and package ones', () => {
    // Paired with a good import so a guard that throws or wrongly accepts is
    // seen: either loses `src/a.ts` or adds the node_modules file.
    write(
      'node_modules/pkg/package.json',
      JSON.stringify({ name: 'pkg', types: 'index.d.ts' }),
    );
    write('node_modules/pkg/index.d.ts', 'export declare const p: number;\n');
    expect(
      importsOf(
        'test/x.test.ts',
        [
          `import { gone } from '../src/gone.js';`,
          `import { p } from 'pkg';`,
          `import { a } from '../src/a.js';`,
        ].join('\n'),
      ),
    ).toEqual(['src/a.ts']);
  });

  it('drops a package import and an unresolvable one', () => {
    expect(
      importsOf(
        'test/x.test.ts',
        `import { it } from 'vitest';\nimport { gone } from '../src/gone.js';`,
      ),
    ).toEqual([]);
  });
});

describe('createImportResolver — configuration', () => {
  it('follows a tsconfig paths alias', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '@/*': ['./src/*'] },
        },
      }),
    );
    expect(importsOf('test/x.test.ts', `import { a } from '@/a';`)).toEqual([
      'src/a.ts',
    ]);
  });

  it('follows an alias declared only in a referenced project', () => {
    // Vite's react-ts starter: the root lists projects and checks nothing.
    write(
      'tsconfig.json',
      JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.app.json' }],
      }),
    );
    write(
      'tsconfig.app.json',
      JSON.stringify({
        compilerOptions: {
          composite: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '@/*': ['./src/*'] },
        },
        include: ['src', 'test'],
      }),
    );
    write('test/x.test.ts', '');
    expect(importsOf('test/x.test.ts', `import { a } from '@/a';`)).toEqual([
      'src/a.ts',
    ]);
  });

  it('uses the nearest tsconfig, so a workspace package keeps its alias', () => {
    write('tsconfig.json', JSON.stringify({ compilerOptions: {} }));
    write(
      'packages/app/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '~/*': ['./src/*'] },
        },
      }),
    );
    write('packages/app/src/b.ts', 'export const b = 1;\n');
    expect(
      importsOf('packages/app/test/b.test.ts', `import { b } from '~/b';`),
    ).toEqual(['packages/app/src/b.ts']);
  });

  it('resolves relative imports in a repo with no tsconfig', () => {
    expect(
      importsOf('test/x.test.ts', `import { a } from '../src/a.js';`),
    ).toEqual(['src/a.ts']);
  });

  it('resolves relative imports past a tsconfig it cannot parse', () => {
    write('tsconfig.json', '{ "compilerOptions": ');
    expect(
      importsOf('test/x.test.ts', `import { a } from '../src/a';`),
    ).toEqual(['src/a.ts']);
  });

  it('falls back to the defaults, which read JavaScript, with no tsconfig', () => {
    expect(
      importsOf('test/x.test.ts', `import legacy from '../src/legacy.cjs';`),
    ).toEqual(['src/legacy.cjs']);
  });

  it('falls back to the defaults, which read JavaScript, past an unparseable tsconfig', () => {
    write('tsconfig.json', '{ "compilerOptions": ');
    expect(
      importsOf('test/x.test.ts', `import legacy from '../src/legacy.cjs';`),
    ).toEqual(['src/legacy.cjs']);
  });

  describe('the options the resolver is handed when no config applies', () => {
    // Resolution results alone cannot tell these defaults from an empty
    // option set (TypeScript 6 resolves the same either way), so the options
    // themselves are observed at the resolver call. They still matter: the
    // peer range is `>=5`, and TypeScript 5's defaults for an empty set are
    // CommonJS and node10, which ignore `package.json` `imports` -- the
    // explicit set keeps every supported version resolving alike.
    function optionsSeen(): ts.CompilerOptions | undefined {
      let seen: ts.CompilerOptions | undefined;
      createImportResolver(root, () => ({
        ...ts,
        resolveModuleName: (
          ...parameters: Parameters<typeof ts.resolveModuleName>
        ) => {
          seen = parameters[2];
          return ts.resolveModuleName(...parameters);
        },
      }))?.('test/x.test.ts', `import { a } from '../src/a.js';`);
      return seen;
    }

    const defaults = {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowJs: true,
    };

    it('are the JavaScript-reading defaults with no tsconfig', () => {
      expect(optionsSeen()).toStrictEqual(defaults);
    });

    it('are the same defaults past a tsconfig it cannot parse', () => {
      write('tsconfig.json', '{ "compilerOptions": ');
      expect(optionsSeen()).toStrictEqual(defaults);
    });
  });

  it('keeps the nearest config when a referenced project cannot be read', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        files: [],
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '@/*': ['./src/*'] },
        },
        references: [{ path: './missing.json' }],
      }),
    );
    expect(importsOf('test/x.test.ts', `import { a } from '@/a';`)).toEqual([
      'src/a.ts',
    ]);
  });

  it('answers for a repo root that does not exist', () => {
    const missing = path.join(root, 'not-there');
    expect(
      createImportResolver(missing, () => ts)?.(
        'test/x.test.ts',
        `import { a } from '../src/a.js';`,
      ),
    ).toEqual([]);
  });

  it('answers for a repo root reached through a symlink', () => {
    const link = `${root}-link`;
    symlinkSync(root, link);
    try {
      expect(
        createImportResolver(link, () => ts)?.(
          'test/x.test.ts',
          `import { a } from '../src/a.js';`,
        ),
      ).toEqual(['src/a.ts']);
    } finally {
      rmSync(link, { force: true });
    }
  });

  it('follows a workspace package from a repo root reached through a symlink', () => {
    // TypeScript answers a package linked into node_modules by its real path,
    // which is inside the repo only when the root is a real path too. The link
    // is made here because only some systems have one in their temporary path.
    write(
      'packages/shared/package.json',
      JSON.stringify({ name: 'shared', types: './index.ts' }),
    );
    write('packages/shared/index.ts', 'export const s = 1;\n');
    mkdirSync(path.join(root, 'node_modules'));
    symlinkSync(
      path.join(root, 'packages', 'shared'),
      path.join(root, 'node_modules', 'shared'),
    );
    const link = `${root}-link`;
    symlinkSync(root, link);
    try {
      expect(
        createImportResolver(link, () => ts)?.(
          'test/x.test.ts',
          `import { s } from 'shared';`,
        ),
      ).toEqual(['packages/shared/index.ts']);
    } finally {
      rmSync(link, { force: true });
    }
  });

  it('drops a file the import resolves to outside the repo', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '@out/*': ['../*'] },
        },
      }),
    );
    writeFileSync(`${root}-outside.ts`, 'export const o = 1;\n');
    try {
      expect(
        importsOf(
          'test/x.test.ts',
          `import { o } from '@out/${path.basename(root)}-outside';`,
        ),
      ).toEqual([]);
    } finally {
      rmSync(`${root}-outside.ts`, { force: true });
    }
  });
});

/**
TypeScript with its parser counted.
*/
function counting(): { typescript: typeof ts; parses: () => number } {
  let parses = 0;
  return {
    typescript: {
      ...ts,
      createSourceFile: (
        ...parameters: Parameters<typeof ts.createSourceFile>
      ) => {
        parses += 1;
        return ts.createSourceFile(...parameters);
      },
    },
    parses: () => parses,
  };
}

describe('createImportResolver — what the old lookup matched (PR #121 review)', () => {
  it('resolves a barrel directory and "." under Classic resolution', () => {
    // TS 5 defaults `module: esnext` with no `moduleResolution` to Classic,
    // which knows no index files. Tests sit outside `include` often enough
    // that tsc never objects to the barrel imports vitest accepts.
    write(
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { moduleResolution: 'classic' } }),
    );
    write('src/lib/b.test.ts', '');
    expect(
      importsOf('test/x.test.ts', `import { a } from '../src/lib';`),
    ).toEqual(['src/lib/index.ts']);
    expect(importsOf('src/lib/b.test.ts', `import { a } from '.';`)).toEqual([
      'src/lib/index.ts',
    ]);
  });

  it('keeps a relative import of a file TypeScript cannot resolve, by its name', () => {
    // A `.vue` or `.svelte` component is linted, so it can carry a violation,
    // and no `declare module '*.vue'` shim makes TypeScript resolve it.
    write('src/Comp.vue', '<template />\n');
    write('src/Card.svelte', '<div />\n');
    // A directory whose name has an extension: #118's EISDIR, by another road.
    write('src/lib.d/keep.ts', '');
    expect(
      importsOf(
        'test/x.test.ts',
        [
          `import Comp from '../src/Comp.vue';`,
          `import Card from '../src/Card.svelte';`,
          `import Gone from '../src/Gone.vue';`,
          `import Dir from '../src/lib.d';`,
        ].join('\n'),
      ),
    ).toEqual(['src/Comp.vue', 'src/Card.svelte']);
  });

  it('names the JavaScript file behind a hand-written declaration file', () => {
    write('src/js.js', 'export const j = 1;\n');
    write('src/js.d.ts', 'export declare const j: number;\n');
    write('src/types-only.d.ts', 'export declare const t: number;\n');
    expect(
      importsOf(
        'test/x.test.ts',
        `import { j } from '../src/js.js';\nimport { t } from '../src/types-only';`,
      ),
    ).toEqual(['src/js.js', 'src/types-only.d.ts']);
  });

  it('keeps the config aliases when it retries a barrel under bundler resolution', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          moduleResolution: 'classic',
          paths: { '@/*': ['./src/*'] },
        },
      }),
    );
    expect(importsOf('test/x.test.ts', `import { a } from '@/lib';`)).toEqual([
      'src/lib/index.ts',
    ]);
  });

  it('takes only a relative specifier with an extension by its literal name', () => {
    write('src/LICENSE', 'text\n');
    write('test/vendor/thing.vue', '<template />\n');
    write('src/Comp.vue', '<template />\n');
    // None of these is a relative path with an extension: a bare specifier
    // that happens to name a file beside the importer, and an extensionless
    // file. The positive control is the one that is.
    expect(
      importsOf(
        'test/x.test.ts',
        [
          `import Bare from 'vendor/thing.vue';`,
          `import Bare from '../src/LICENSE';`,
        ].join('\n'),
      ),
    ).toEqual([]);
    expect(
      importsOf('test/x.test.ts', `import Comp from '../src/Comp.vue';`),
    ).toEqual(['src/Comp.vue']);
  });

  it('names the module file behind a .d.mts or .d.cts declaration', () => {
    write('src/m.mjs', 'export const m = 1;\n');
    write('src/m.d.mts', 'export declare const m: number;\n');
    write('src/c.cjs', 'module.exports = 1;\n');
    write('src/c.d.cts', 'export declare const c: number;\n');
    expect(
      importsOf(
        'test/x.test.ts',
        `import { m } from '../src/m.mjs';\nimport c from '../src/c.cjs';`,
      ),
    ).toEqual(['src/m.mjs', 'src/c.cjs']);
  });

  it('leaves a source file whose name only starts like a declaration file', () => {
    write('src/x.js', 'export const x = 1;\n');
    write('src/x.d.tsx', 'export const x = 1;\n');
    expect(
      importsOf('test/x.test.ts', `import { x } from '../src/x.d';`),
    ).toEqual(['src/x.d.tsx']);
  });

  it('follows a workspace package to its source in the repo', () => {
    // npm and pnpm link a workspace package into node_modules. TypeScript
    // reports the real, in-repo path but flags it external, from the link.
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { module: 'esnext', moduleResolution: 'bundler' },
      }),
    );
    write(
      'packages/shared/package.json',
      JSON.stringify({ name: '@acme/shared', types: './src/index.ts' }),
    );
    write('packages/shared/src/index.ts', 'export const s = 1;\n');
    write(
      'node_modules/vendor/package.json',
      JSON.stringify({ name: 'vendor', types: './index.d.ts' }),
    );
    write('node_modules/vendor/index.d.ts', 'export declare const v: 1;\n');
    mkdirSync(path.join(root, 'node_modules', '@acme'), { recursive: true });
    symlinkSync(
      path.join(root, 'packages', 'shared'),
      path.join(root, 'node_modules', '@acme', 'shared'),
    );
    expect(
      importsOf(
        'test/x.test.ts',
        `import { s } from '@acme/shared';\nimport { v } from 'vendor';`,
      ),
    ).toEqual(['packages/shared/src/index.ts']);
  });

  it('ignores a tsconfig above the repo root', () => {
    // The repo is `root/repo`; `root/tsconfig.json` belongs to something else
    // and its alias must not reach in.
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '@/*': ['./repo/src/*'] },
        },
      }),
    );
    write('repo/src/a.ts', 'export const a = 1;\n');
    expect(
      createImportResolver(path.join(root, 'repo'), () => ts)?.(
        'test/x.test.ts',
        `import { a } from '@/a';\nimport { b } from '../src/a.js';`,
      ),
    ).toEqual(['src/a.ts']);
  });
});

describe('createImportResolver — cost', () => {
  /**
  The lookup asks about every test file once per violated file. Without
  this, a manifest naming ten files scanned and resolved the whole corpus
  ten times: 2.2 s against the regex's 93 ms, on this repo's 535 tests.
  */
  it('parses a file once, however often it is asked about', () => {
    const { typescript, parses } = counting();
    const imports = createImportResolver(root, () => typescript);
    const text = `import { a } from '../src/a.js';`;
    expect(imports?.('test/x.test.ts', text)).toEqual(['src/a.ts']);
    expect(imports?.('test/x.test.ts', text)).toEqual(['src/a.ts']);
    expect(parses()).toBe(1);
  });

  it('parses again when the same file is asked about with other text', () => {
    const { typescript, parses } = counting();
    const imports = createImportResolver(root, () => typescript);
    imports?.('test/x.test.ts', `import { a } from '../src/a.js';`);
    expect(
      imports?.('test/x.test.ts', `import { a } from '../src/lib';`),
    ).toEqual(['src/lib/index.ts']);
    expect(parses()).toBe(2);
  });
});

describe('createImportResolver — configuration cost', () => {
  it('reads a tsconfig once, however many files it is asked about', () => {
    write('tsconfig.json', JSON.stringify({ compilerOptions: {} }));
    let reads = 0;
    const imports = createImportResolver(root, () => ({
      ...ts,
      readConfigFile: (...parameters: Parameters<typeof ts.readConfigFile>) => {
        reads += 1;
        return ts.readConfigFile(...parameters);
      },
    }));
    imports?.('test/x.test.ts', `import { a } from '../src/a.js';`);
    imports?.('test/y.test.ts', `import { a } from '../src/a.js';`);
    expect(reads).toBe(1);
  });
});

describe('createImportResolver — what counts as typescript', () => {
  it.each([
    ['null', null],
    ['an empty object', {}],
    ['one with no parser', { ...ts, createSourceFile: undefined }],
    ['one with no scanner', { ...ts, preProcessFile: undefined }],
    ['one with no resolver', { ...ts, resolveModuleName: undefined }],
  ])('is undefined for %s', (_name, candidate) => {
    expect(createImportResolver(root, () => candidate)).toBeUndefined();
  });

  it('is defined for something with a parser, a scanner and a resolver', () => {
    expect(createImportResolver(root, () => ts)).toBeTypeOf('function');
  });
});

describe('createImportResolver — without typescript', () => {
  it('is undefined when typescript cannot be loaded', () => {
    expect(
      createImportResolver(root, () => {
        throw new Error('Cannot find module typescript');
      }),
    ).toBeUndefined();
  });

  it('loads typescript from the repo it was given, not from guardrails-core', () => {
    // A tmp dir has no node_modules on the way up, so the default loader
    // finds nothing. Asserted rather than assumed, so this cannot pass
    // vacuously on a machine with a stray /tmp/node_modules.
    const ancestors = [root];
    for (
      let parent = path.dirname(root);
      parent !== ancestors.at(-1);
      parent = path.dirname(parent)
    ) {
      ancestors.push(parent);
    }
    expect(
      ancestors.filter((directory) =>
        existsSync(path.join(directory, 'node_modules', 'typescript')),
      ),
    ).toEqual([]);
    expect(createImportResolver(root)).toBeUndefined();
  });

  it('answers "imports nothing" when typescript throws mid-call', () => {
    const throwing = {
      ...ts,
      createSourceFile: () => {
        throw new Error('boom');
      },
    };
    expect(
      createImportResolver(root, () => throwing)?.(
        'test/x.test.ts',
        `import { a } from '../src/a.js';`,
      ),
    ).toEqual([]);
  });
});

/**
The tracer the mutation cache asks which tests a changed helper reaches
(#197). The resolver above may lose an import and only miss a hint; a lost
import there would keep a verdict nothing re-checked, so the tracer answers
`undefined` wherever the resolver answers less.
*/
function traced(
  text: string,
  runtimeModules: readonly string[] = [],
): ReturnType<ImportTracer> | undefined {
  return createImportTracer(
    root,
    runtimeModules,
    () => ts,
  )?.('test/x.test.ts', text);
}

describe('createImportTracer — fails closed', () => {
  it.each(['md', 'MD', 'json', 'txt'])(
    'treats .%s data as a leaf even when it quotes an import',
    (extension) => {
      const trace = createImportTracer(root, [], () => ts);
      expect(
        trace?.('docs/notes.' + extension, 'import "missing-package";'),
      ).toEqual([]);
    },
  );

  it.each(['mts', 'js', 'vue', 'mdx'])(
    'still refuses an unresolved import in .%s',
    (extension) => {
      const trace = createImportTracer(root, [], () => ts);
      expect(
        trace?.('src/code.' + extension, 'import "missing-package";'),
      ).toHaveProperty('untraced');
    },
  );

  it('answers the in-repo files an import names, as the resolver does', () => {
    expect(
      traced(
        [
          `import { a } from '../src/a.js';`,
          `import { readFile } from 'node:fs';`,
          `import path from 'path';`,
        ].join('\n'),
      ),
    ).toEqual(['src/a.ts']);
  });

  it('answers an import the resolver takes by its literal name', () => {
    write('src/view.vue', '<template></template>\n');
    expect(traced(`import view from '../src/view.vue';`)).toEqual([
      'src/view.vue',
    ]);
  });

  it('drops an installed package, which is not the repo’s own code', () => {
    write('node_modules/pkg/package.json', '{"name":"pkg","main":"i.js"}');
    write('node_modules/pkg/i.js', 'module.exports = 1;\n');
    write('node_modules/pkg/i.d.ts', 'export {};\n');
    expect(
      traced(`import pkg from 'pkg';\nimport { a } from '../src/a.js';`),
    ).toEqual(['src/a.ts']);
  });

  // #265: Vite's `?raw`, `?url` and the like ask for a file's text or URL;
  // the file is the one before the query.
  it('answers a query import by the file before its query (#265)', () => {
    write('docs/terms.md', '# Terms\n');
    expect(
      traced(
        `import terms from '../docs/terms.md?raw';\nimport { a } from '../src/a.js';`,
      ),
    ).toEqual(['docs/terms.md', 'src/a.ts']);
  });

  it('answers a query import of a file with no extension (#265)', () => {
    write('hooks/pre-push', '#!/bin/sh\n');
    expect(traced(`import hook from '../hooks/pre-push?raw';`)).toEqual([
      'hooks/pre-push',
    ]);
  });

  it('still names a query import whose file is missing (#265)', () => {
    expect(traced(`import gone from './gone.md?raw';`)).toEqual({
      untraced:
        'test/x.test.ts imports "./gone.md?raw", which resolves to no file',
    });
  });

  it('names a relative import that resolves to nothing (#265)', () => {
    expect(
      traced(
        `import { a } from '../src/a.js';\nimport { gone } from './gone.js';`,
      ),
    ).toEqual({
      untraced: 'test/x.test.ts imports "./gone.js", which resolves to no file',
    });
  });

  it('names a package import that resolves to nothing (#265)', () => {
    expect(traced(`import { thing } from 'not-installed';`)).toEqual({
      untraced:
        'test/x.test.ts imports "not-installed", which resolves to no file',
    });
  });

  // #265: `cloudflare:workers` is provided by the workerd runtime, with no
  // file behind it, so TypeScript cannot resolve it. One module importing it
  // made every trace through it fail, and every seed with it.
  it('points a runtime-style import that resolves to nothing at runtimeModules (#265)', () => {
    expect(traced(`import { env } from 'cloudflare:workers';`)).toEqual({
      untraced:
        'test/x.test.ts imports "cloudflare:workers", which resolves to no ' +
        'file; if the runtime provides it, list it in ' +
        'mutationCache.runtimeModules',
    });
  });

  it('hints at runtimeModules for a scheme containing a digit (#265)', () => {
    expect(traced(`import { w } from 'web3:wallet';`)).toEqual({
      untraced:
        'test/x.test.ts imports "web3:wallet", which resolves to no ' +
        'file; if the runtime provides it, list it in ' +
        'mutationCache.runtimeModules',
    });
  });

  it('gives no runtimeModules hint when the name: part is not at the start (#265)', () => {
    expect(traced(`import { x } from './ab:x';`)).toEqual({
      untraced: 'test/x.test.ts imports "./ab:x", which resolves to no file',
    });
  });

  it('counts a listed runtime module as no in-repo file, like a built-in (#265)', () => {
    expect(
      traced(
        `import { env } from 'cloudflare:workers';\nimport { a } from '../src/a.js';`,
        ['cloudflare:workers'],
      ),
    ).toEqual(['src/a.ts']);
  });

  it('matches a runtime module by its exact name only (#265)', () => {
    expect(
      traced(`import { x } from 'cloudflare:sockets';`, ['cloudflare:workers']),
    ).toHaveProperty('untraced');
  });

  it('names the file when typescript throws mid-call (#265)', () => {
    const throwing = {
      ...ts,
      createSourceFile: () => {
        throw new Error('boom');
      },
    };
    expect(
      createImportTracer(
        root,
        [],
        () => throwing,
      )?.('test/x.test.ts', `import { a } from '../src/a.js';`),
    ).toEqual({ untraced: 'TypeScript could not read test/x.test.ts' });
  });

  it('is itself undefined when typescript cannot be loaded', () => {
    expect(
      createImportTracer(root, [], () => {
        throw new Error('Cannot find module typescript');
      }),
    ).toBeUndefined();
  });

  it('loads typescript from the repo by default, and has none to find', () => {
    expect(createImportTracer(root, [])).toBeUndefined();
  });

  it('uses the typescript installed in the repo when none is injected', () => {
    const installed = path.dirname(
      path.dirname(createRequire(import.meta.url).resolve('typescript')),
    );
    mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    symlinkSync(installed, path.join(root, 'node_modules', 'typescript'));
    expect(
      createImportTracer(root, [])?.(
        'test/x.test.ts',
        `import { a } from '../src/a.js';`,
      ),
    ).toEqual(['src/a.ts']);
  });

  it('follows a tsconfig paths alias', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '@/*': ['./src/*'] },
        },
      }),
    );
    expect(traced(`import { a } from '@/a';`)).toEqual(['src/a.ts']);
  });
});
