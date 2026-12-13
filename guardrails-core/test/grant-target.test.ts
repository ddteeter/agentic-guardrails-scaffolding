import { describe, expect, it } from 'vitest';

import { grantTargetProblem } from '../src/grant-target.js';

const TYPESCRIPT: ReadonlySet<string> = new Set(['.ts']);

interface Target {
  relativePath: string;
  isExisting?: boolean;
  siblingNames?: readonly string[];
  parentNames?: readonly string[];
}

function problem(
  target: Target,
  extensions: ReadonlySet<string> = TYPESCRIPT,
): string | undefined {
  return grantTargetProblem(
    {
      isExisting: false,
      siblingNames: [],
      parentNames: [],
      ...target,
    },
    extensions,
  );
}

describe('grantTargetProblem (#287)', () => {
  it.each([
    ['a new source file', { relativePath: 'src/shared.ts' }],
    ['a new test file', { relativePath: 'test/shared.test.ts' }],
    [
      'a new test beside the module it tests',
      { relativePath: 'src/shared.test.ts', siblingNames: ['shared.ts'] },
    ],
    [
      'an existing file, whatever its siblings',
      {
        relativePath: 'src/util.ts',
        isExisting: true,
        siblingNames: ['util.ts', 'util.tsx', 'util'],
      },
    ],
    [
      'an existing index beside a file of its directory name',
      {
        relativePath: 'src/util/index.ts',
        isExisting: true,
        parentNames: ['util', 'util.ts'],
      },
    ],
    ['a module named config', { relativePath: 'src/config.ts' }],
    ['a name that only contains a dot-word', { relativePath: 'src/rcfile.ts' }],
  ])('allows %s', (_name, target) => {
    expect(problem(target)).toBeUndefined();
  });

  it.each([
    ['a dot directory at the root', '.github/x.ts'],
    ['a dot file', 'src/.hidden.ts'],
    ['the state directory', '.guardrails/state/x.ts'],
    ['a parent segment', 'src/../x.ts'],
    ['node_modules', 'node_modules/pkg/x.ts'],
    ['a nested node_modules', 'src/Node_Modules/x.ts'],
    ['__mocks__', '__mocks__/x.ts'],
    ['__snapshots__', 'src/__snapshots__/x.ts'],
    ['package.json', 'package.json'],
    ['Package.json', 'Package.json'],
    ['guardrails.config.json', 'guardrails.config.json'],
    ['a .d.ts', 'src/types.d.ts'],
    ['a .d.mts', 'src/types.d.mts'],
    ['a .d.cts', 'src/types.D.CTS'],
    ['markdown', 'notes.md'],
    ['JSON', 'data.json'],
    ['an extension the manifest does not hold', 'src/x.mjs'],
    ['no extension', 'src/x'],
    ['a trailing dot', 'src/x.'],
    ['a config file', 'vitest.config.ts'],
    ['a conf file', 'stryker.conf.ts'],
    ['an rc file', 'src/app.rc.ts'],
    ['an upper-case config file', 'src/App.Config.ts'],
    ['a setup file', 'src/vitest.setup.ts'],
    ['a setup name', 'src/setupRoutes.ts'],
    ['a bare tool stem', 'knip.ts'],
    ['a bare tool stem in a directory', 'src/eslint.ts'],
    ['an upper-case tool stem', 'Prettier.ts'],
  ])('denies %s', (_name, relativePath) => {
    expect(problem({ relativePath })).toEqual(expect.any(String));
  });

  it('denies a JavaScript file in a TypeScript-only manifest', () => {
    expect(problem({ relativePath: 'src/x.js' })).toEqual(expect.any(String));
    expect(
      problem({ relativePath: 'src/x.js' }, new Set(['.ts', '.js'])),
    ).toBeUndefined();
  });

  it('matches the manifest extensions without regard to case', () => {
    expect(problem({ relativePath: 'src/Shared.ts' })).toBeUndefined();
    expect(
      problem({ relativePath: 'src/x.ts' }, new Set(['.TS'])),
    ).toBeUndefined();
  });

  it.each([
    [
      'a sibling with the same stem and another extension',
      { relativePath: 'src/a.tsx', siblingNames: ['a.ts', 'b.ts'] },
      new Set(['.ts', '.tsx']),
    ],
    [
      'a sibling with the same stem in another case',
      { relativePath: 'src/a.tsx', siblingNames: ['A.TS'] },
      new Set(['.ts', '.tsx']),
    ],
    [
      'a sibling directory of that stem',
      { relativePath: 'src/util.ts', siblingNames: ['util'] },
      TYPESCRIPT,
    ],
    [
      'an index in a directory whose parent holds the directory as a file',
      { relativePath: 'src/util/index.ts', parentNames: ['util', 'util.ts'] },
      TYPESCRIPT,
    ],
    [
      'an index shadowed by a file of another extension',
      { relativePath: 'src/util/Index.ts', parentNames: ['util.tsx'] },
      TYPESCRIPT,
    ],
  ])('denies a new file that shadows: %s', (_name, target, extensions) => {
    expect(problem(target, extensions)).toEqual(expect.any(String));
  });

  it('allows a new index whose parent holds only the directory', () => {
    expect(
      problem({
        relativePath: 'src/util/index.ts',
        parentNames: ['util', 'utility.ts'],
      }),
    ).toBeUndefined();
  });

  it('allows a new file whose siblings share only a prefix', () => {
    expect(
      problem({
        relativePath: 'src/a.ts',
        siblingNames: ['ab.ts', 'a.test.ts', 'b'],
      }),
    ).toBeUndefined();
  });

  it('allows a new file with a declaration’s name only in the middle', () => {
    expect(problem({ relativePath: 'src/x.d.ts.ts' })).toBeUndefined();
  });

  it.each([
    ['src/types.d.ts', '.ts'],
    ['src/types.d.mts', '.mts'],
    ['src/types.d.cts', '.cts'],
  ])(
    'calls %s a type declaration even when the manifest has %s',
    (file, extension) => {
      expect(problem({ relativePath: file }, new Set([extension]))).toBe(
        `${file.slice('src/'.length)} is a type declaration`,
      );
    },
  );

  it('ignores a sibling that is the file itself', () => {
    expect(
      problem({ relativePath: 'src/a.ts', siblingNames: ['a.ts'] }),
    ).toBeUndefined();
  });

  it('looks for a shadowed directory only from an index', () => {
    expect(
      problem({ relativePath: 'src/util/helper.ts', parentNames: ['util.ts'] }),
    ).toBeUndefined();
  });

  it('names the reason it denies', () => {
    expect(problem({ relativePath: 'package.json' }, new Set(['.json']))).toBe(
      'package.json is never editable',
    );
    expect(problem({ relativePath: 'src/x' })).toBe(
      "no extension is not an extension the manifest's files have",
    );
    expect(problem({ relativePath: 'src/x.mjs' })).toBe(
      ".mjs is not an extension the manifest's files have",
    );
    expect(problem({ relativePath: 'src/x.mjs' })).toContain('.mjs');
    expect(
      problem(
        { relativePath: 'src/a.tsx', siblingNames: ['a.ts'] },
        new Set(['.ts', '.tsx']),
      ),
    ).toContain('a.ts');
  });
});

describe('grantTargetProblem: extension kinds (#287, decision 33)', () => {
  const TSX: ReadonlySet<string> = new Set(['.tsx']);
  const JSX: ReadonlySet<string> = new Set(['.jsx']);

  it('lets a .tsx manifest insert into an existing .ts file', () => {
    expect(
      problem({ relativePath: 'src/x.ts', isExisting: true }, TSX),
    ).toBeUndefined();
  });

  it('lets a .tsx manifest create a .ts module', () => {
    expect(problem({ relativePath: 'src/shared.ts' }, TSX)).toBeUndefined();
  });

  it('still calls a .d.ts a type declaration under a .tsx manifest', () => {
    expect(problem({ relativePath: 'src/types.d.ts' }, TSX)).toBe(
      'types.d.ts is a type declaration',
    );
  });

  it('lets a .ts manifest create a .tsx module', () => {
    expect(problem({ relativePath: 'src/view.tsx' })).toBeUndefined();
  });

  it.each([
    ['src/x.js', '.js'],
    ['src/x.jsx', '.jsx'],
    ['src/x.mts', '.mts'],
  ])('keeps %s out of a .ts manifest', (relativePath, extension) => {
    expect(problem({ relativePath })).toBe(
      `${extension} is not an extension the manifest's files have`,
    );
  });

  it('still denies a new a.tsx beside a.ts, as a shadow', () => {
    expect(problem({ relativePath: 'src/a.tsx', siblingNames: ['a.ts'] })).toBe(
      'it would shadow a.ts, which has the same stem',
    );
  });

  it('lets a .jsx manifest create a .js module', () => {
    expect(problem({ relativePath: 'src/shared.js' }, JSX)).toBeUndefined();
  });

  it('keeps .ts out of a .jsx manifest', () => {
    expect(problem({ relativePath: 'src/shared.ts' }, JSX)).toBe(
      ".ts is not an extension the manifest's files have",
    );
  });
});
