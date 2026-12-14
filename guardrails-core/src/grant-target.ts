/**
 * May the refactorer add to this path outside its manifest (#287)? Pure: the
 * scope-check hook gathers the facts from disk and asks.
 *
 * The add-only grant lets the structural fixer create a shared module and
 * insert lines into existing files. Some paths must stay out of reach however
 * small the change, because a line added there changes what every tool or
 * every import sees: tool configs, setup files, mocks, type declarations, and
 * a new file that would shadow how an existing import resolves. Every list
 * here fails closed (decision 10): a module that merely looks like a config
 * goes back to the main agent.
 */

import path from 'node:path';

import { isConfigFile } from './packs/typescript-files.js';
import { isDeniedFile } from './scope.js';
import { isWiredToEveryTest } from './verify/git.js';

/**
What the hook knows about one target path.
*/
interface GrantTarget {
  /**
  The path from the checkout's root, with `/`.
  */
  readonly relativePath: string;
  readonly isExisting: boolean;
  /**
  The names in the target's directory.
  */
  readonly siblingNames: readonly string[];
  /**
  The names in the directory above the target's directory.
  */
  readonly parentNames: readonly string[];
}

/**
Directory names no added file may sit under.
*/
const DENIED_SEGMENTS: ReadonlySet<string> = new Set([
  'node_modules',
  '__mocks__',
  '__snapshots__',
]);

const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/**
A dot-word after the first that marks a tool's config: `app.config.ts`.
*/
const CONFIG_WORDS: ReadonlySet<string> = new Set(['config', 'conf', 'rc']);

/**
 * Tools that read a bare `<tool>.<ext>` file as their config, so `knip.ts` is
 * one even with no `config` in its name.
 */
const TOOL_STEMS: ReadonlySet<string> = new Set([
  'babel',
  'commitlint',
  'cypress',
  'dangerfile',
  'depcruise',
  'dependency-cruiser',
  'eslint',
  'fallow',
  'jest',
  'jsconfig',
  'karma',
  'knip',
  'lint-staged',
  'mocha',
  'nodemon',
  'playwright',
  'postcss',
  'prettier',
  'renovate',
  'rollup',
  'stryker',
  'tailwind',
  'tsconfig',
  'tsup',
  'vite',
  'vitest',
  'webpack',
]);

/**
 * Extensions that count as one kind (decision 33): a file with JSX in it is
 * the same language as one without. Every other extension is its own kind,
 * since `.mts`, `.cts`, `.mjs` and `.cjs` change module semantics, and
 * TypeScript and JavaScript stay apart.
 */
const EXTENSION_KINDS: ReadonlyMap<string, string> = new Map([
  ['.tsx', '.ts'],
  ['.jsx', '.js'],
]);

/**
The kind of a lowercased extension.
*/
function kindOf(extension: string): string {
  return EXTENSION_KINDS.get(extension) ?? extension;
}

/**
The name without its last extension: `a.test.ts` -> `a.test`.
*/
function stemOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? name : name.slice(0, dot);
}

function segmentProblem(segments: readonly string[]): string | undefined {
  const dotted = segments.find((segment) => segment.startsWith('.'));
  if (dotted !== undefined) {
    return `${dotted} starts with a dot`;
  }
  const denied = segments.find((segment) => DENIED_SEGMENTS.has(segment));
  return denied === undefined ? undefined : `it is under ${denied}`;
}

/**
 * `file` is lowercased; `original` keeps its case, which the setup-name check
 * reads words from (`setupRoutes.ts`).
 */
function kindProblem(
  file: string,
  original: string,
  manifestExtensions: ReadonlySet<string>,
): string | undefined {
  const name = path.posix.basename(file);
  if (isDeniedFile(file)) {
    return `${name} is never editable`;
  }
  if (DECLARATION_FILE.test(name)) {
    return `${name} is a type declaration`;
  }
  const extension = path.posix.extname(name);
  const allowed = new Set(
    [...manifestExtensions].map((entry) => kindOf(entry.toLowerCase())),
  );
  if (!allowed.has(kindOf(extension))) {
    return `${extension === '' ? 'no extension' : extension} is not an extension the manifest's files have`;
  }
  return configProblem(file, original);
}

function configProblem(file: string, original: string): string | undefined {
  const name = path.posix.basename(file);
  const [stem = '', ...words] = name.split('.');
  if (
    isConfigFile(file) ||
    isWiredToEveryTest(original) ||
    words.some((word) => CONFIG_WORDS.has(word)) ||
    TOOL_STEMS.has(stem)
  ) {
    return `${name} reads as a config or setup file`;
  }
  return undefined;
}

/**
 * A new file that would change how an existing import resolves: a sibling
 * with its stem (`a.ts` beside a new `a.tsx`, or a directory `a`), or an
 * `index` whose directory's name is also a file beside that directory.
 */
function shadowProblem(
  file: string,
  siblingNames: readonly string[],
  parentNames: readonly string[],
): string | undefined {
  const name = path.posix.basename(file);
  const stem = stemOf(name);
  const sibling = siblingNames.find(
    (entry) => entry !== name && stemOf(entry) === stem,
  );
  if (sibling !== undefined) {
    return `it would shadow ${sibling}, which has the same stem`;
  }
  if (stem !== 'index') {
    return undefined;
  }
  const directory = path.posix.basename(path.posix.dirname(file));
  const shadowed = parentNames.find(
    (entry) => entry !== directory && stemOf(entry) === directory,
  );
  return shadowed === undefined
    ? undefined
    : `it would shadow ${shadowed}, which an import of ${directory} resolves to`;
}

/**
 * The reason the grant may not add to `target`, or `undefined` when it may.
 * All comparisons are lowercased: macOS and Windows resolve a path in any
 * case to the same file.
 */
export function grantTargetProblem(
  target: GrantTarget,
  manifestExtensions: ReadonlySet<string>,
): string | undefined {
  const file = target.relativePath.toLowerCase();
  const segments = file.split('/');
  const problem =
    segmentProblem(segments) ??
    kindProblem(file, target.relativePath, manifestExtensions);
  if (problem !== undefined || target.isExisting) {
    return problem;
  }
  return shadowProblem(
    file,
    target.siblingNames.map((entry) => entry.toLowerCase()),
    target.parentNames.map((entry) => entry.toLowerCase()),
  );
}
