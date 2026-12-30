/**
Which in-repo files a source text imports, answered by the consumer's own
TypeScript (#120).

The covering-test lookup used to find imports with a regex and resolve them
by guessing candidate paths. The regex matched prose -- a `"."` between two
quoted strings in a JSDoc line crashed the commit gate (#118) -- and the
guessing knew nothing of tsconfig `paths`, so a repo that imports through
`@/lib/x` got no `relatedTests` at all, and the scope-lock then kept its
fixer away from the one test that would kill a surviving mutant.

TypeScript parses the file (`import-specifiers.ts`), so a comment or a string
is never an import. `resolveModuleName` is its own resolver, run with the
options of the project the importing file belongs to, so the answer is the one
the compiler would give.

TypeScript is an optional peer, loaded from the CONSUMER's install. Without
it there is no answer (`undefined`), and the lookup adds no hint -- the same
as a repo past the corpus cap, whose fixer searches for itself.
*/

import { statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import type * as Ts from 'typescript';

import { importSpecifiers } from './import-specifiers.js';
import { realPathIfPresent } from './open-once.js';
import { isWithinRepo } from './scope.js';
import { type Typescript, loadFromRepo, loaded } from './typescript-loader.js';
import { isRecord } from './verify/report-shape.js';

/**
The repo-relative POSIX paths of the in-repo files `text` imports, as seen
from `fromFile` (itself repo-relative).
*/
export type ImportResolver = (
  fromFile: string,
  text: string,
) => readonly string[];

interface Project {
  readonly options: Ts.CompilerOptions;
  readonly fileNames: ReadonlySet<string>;
  readonly references: readonly string[];
}

/**
The answer for a repo with no tsconfig, or one TypeScript cannot read:
relative imports in every style a test is written in still resolve; only
aliases, which need the config, are lost.
*/
function defaultOptions(ts: Typescript): Ts.CompilerOptions {
  return {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
  };
}

function isTypescript(value: unknown): value is Typescript {
  return (
    isRecord(value) &&
    typeof value.createSourceFile === 'function' &&
    typeof value.preProcessFile === 'function' &&
    typeof value.resolveModuleName === 'function'
  );
}

function realRootOf(repoRoot: string): string {
  return realPathIfPresent(repoRoot) ?? repoRoot;
}

/**
`load` is injectable so the resolver is testable against this repo's own
TypeScript from a tmp repo that has none installed.
*/
export function createImportResolver(
  repoRoot: string,
  load: () => unknown = () => loadFromRepo(repoRoot),
): ImportResolver | undefined {
  return withTypescript(repoRoot, load, resolverFor);
}

/**
`build` over the repo's TypeScript and real root; `undefined` without one.
*/
function withTypescript<T>(
  repoRoot: string,
  load: () => unknown,
  build: (ts: Typescript, root: string) => T,
): T | undefined {
  const ts = loaded(load);
  return isTypescript(ts) ? build(ts, realRootOf(repoRoot)) : undefined;
}

/**
Answers are kept per file: the lookup asks about every test once per
violated file, and a file's imports do not depend on which file is being
looked for. The text is part of the key, so a caller that hands the same
path new contents gets a fresh answer, not a stale one.
*/
function resolverFor(ts: Typescript, root: string): ImportResolver {
  const imports = importsOf(ts, root);
  const answered = new Map<
    string,
    { readonly text: string; readonly imports: readonly string[] }
  >();
  const resolve = (fromFile: string, text: string): readonly string[] =>
    guarded(() => inRepo(imports(fromFile, text)), []);
  return (fromFile, text) => {
    const cached = answered.get(fromFile);
    if (cached?.text === text) {
      return cached.imports;
    }
    const resolved = resolve(fromFile, text);
    answered.set(fromFile, { text, imports: resolved });
    return resolved;
  };
}

/**
Why a file's imports could not be accounted for (#265): the file, and the
import or the failure, in words a developer can act on.
*/
export interface Untraced {
  readonly untraced: string;
}

/**
The repo-relative POSIX paths of the in-repo files `text` imports, or why
one of its imports cannot be accounted for (#197, #265).

The resolver's answer with its losses turned into a refusal: where it drops
an import nothing resolves and answers "imports nothing" when TypeScript
throws, this answers `Untraced`. A built-in module, an installed package
and a module the runtime provides (`runtimeModules`) are accounted for —
none is the repo's own code.
*/
export type ImportTracer = (
  fromFile: string,
  text: string,
) => readonly string[] | Untraced;

/**
Like `createImportResolver`, but failing closed: for the mutation cache,
which keeps a verdict only when it can name every test a changed helper
reaches, a lost import would keep one nothing re-checked.

`runtimeModules` are specifiers the runtime provides with no file behind
them -- workerd's `cloudflare:workers`, say -- which TypeScript knows only
from an ambient declaration and cannot resolve. Each is matched by its
exact name and passed over like a built-in (#265).
*/
export function createImportTracer(
  repoRoot: string,
  runtimeModules: readonly string[],
  load: () => unknown = () => loadFromRepo(repoRoot),
): ImportTracer | undefined {
  const runtime = new Set(runtimeModules);
  return withTypescript(repoRoot, load, (ts, root) =>
    tracerFor(ts, root, runtime),
  );
}

/**
`scheme:name`, as a runtime names the modules it provides; a one-letter
scheme would be a Windows drive.
*/
const RUNTIME_STYLE = /^[a-z][\d+.a-z-]+:/i;

/**
Why `specifier`, imported by `fromFile`, cannot be accounted for.
*/
function unresolvedImport(fromFile: string, specifier: string): Untraced {
  const hint = RUNTIME_STYLE.test(specifier)
    ? '; if the runtime provides it, list it in mutationCache.runtimeModules'
    : '';
  return {
    untraced: `${fromFile} imports "${specifier}", which resolves to no file${hint}`,
  };
}

function tracerFor(
  ts: Typescript,
  root: string,
  runtime: ReadonlySet<string>,
): ImportTracer {
  const imports = importsOf(ts, root, runtime);
  return (fromFile, text) =>
    guarded(
      () => {
        const each = imports(fromFile, text);
        const lost = each.find(({ files }) => files === undefined);
        return lost === undefined
          ? inRepo(each)
          : unresolvedImport(fromFile, lost.specifier);
      },
      { untraced: `TypeScript could not read ${fromFile}` },
    );
}

/**
`attempt`'s answer, or `fallback` when TypeScript throws.
*/
function guarded<T>(attempt: () => T, fallback: T): T {
  try {
    return attempt();
  } catch {
    return fallback;
  }
}

/**
One import of a file: its specifier as written, and the in-repo files it
names, as `resolvedInRepo` answers them.
*/
interface ResolvedImport {
  readonly specifier: string;
  readonly files: readonly string[] | undefined;
}

/**
The files of the imports that resolved; an unresolved one names none.
*/
function inRepo(each: readonly ResolvedImport[]): readonly string[] {
  return each.flatMap(({ files }) => files ?? []);
}

/**
Each import of `text`.
*/
type ImportsOf = (fromFile: string, text: string) => readonly ResolvedImport[];

function importsOf(
  ts: Typescript,
  root: string,
  runtime: ReadonlySet<string> = new Set(),
): ImportsOf {
  const options = projectOptions(ts, root);
  return (fromFile, text) => {
    // Keep the edge to a data file, but never invent outgoing edges from
    // prose or JSON strings. Unknown loader extensions can still contain code.
    if (/\.(?:md|json|txt)$/i.test(fromFile)) return [];
    const containing = path.join(root, fromFile);
    const compilerOptions = options(containing);
    return importSpecifiers(ts, fromFile, text).map((specifier) => ({
      specifier,
      files: runtime.has(specifier)
        ? []
        : resolvedInRepo(ts, root, specifier, containing, compilerOptions),
    }));
  };
}

/**
The in-repo file `specifier` names, as a one-element list; `[]` for a
built-in module, or a file outside the repo or under `node_modules`; and
`undefined` when nothing resolves.
*/
function resolvedInRepo(
  ts: Typescript,
  root: string,
  specifier: string,
  containing: string,
  options: Ts.CompilerOptions,
): string[] | undefined {
  if (isBuiltin(specifier)) {
    return [];
  }
  const resolve = (
    compilerOptions: Ts.CompilerOptions,
  ): Ts.ResolvedModuleFull | undefined =>
    ts.resolveModuleName(specifier, containing, compilerOptions, ts.sys)
      .resolvedModule;
  const resolved = resolve(options) ?? resolve(bundlerStyle(ts, options));
  const file =
    resolved === undefined
      ? literalFile(specifier, containing)
      : implementationOf(resolved.resolvedFileName);
  if (file === undefined) {
    return undefined;
  }
  const relative = path.relative(root, file);
  // Not `isExternalLibraryImport`: a workspace package is linked through
  // node_modules, so TypeScript flags it external while handing back its
  // real path in the repo. Where the file IS decides, not how it was reached.
  return isWithinRepo(root, relative) &&
    !relative.split(path.sep).includes('node_modules')
    ? [relative.split(path.sep).join('/')]
    : [];
}

/**
The project's options with bundler resolution, for a second try at an
import its own resolution rejected. Classic resolution knows no index
files -- TypeScript 5 picks it for `module: esnext` with no
`moduleResolution` -- and node16 ESM wants extensions, but tests import
barrels and extensionless paths whatever the config says, and vitest runs
them. Aliases are kept.
*/
function bundlerStyle(
  ts: Typescript,
  options: Ts.CompilerOptions,
): Ts.CompilerOptions {
  return {
    ...options,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
}

/**
A relative import TypeScript cannot resolve, taken by its literal name when
that names a file: a `.vue` or `.svelte` component is linted, so it can
carry a violation, and no shim makes TypeScript resolve one. Only a regular
file -- a directory named `lib.d` is #118 again. A bundler's query
(`./terms.md?raw`, `./pre-push?raw`) asks for the file before it in another
form, by its exact name, so that file is the one imported, extension or
not (#265).
*/
function literalFile(
  specifier: string,
  containing: string,
): string | undefined {
  const query = specifier.indexOf('?');
  const name = query === -1 ? specifier : specifier.slice(0, query);
  if (!name.startsWith('.') || (query === -1 && path.extname(name) === '')) {
    return undefined;
  }
  const candidate = path.resolve(path.dirname(containing), name);
  return isRegularFile(candidate) ? candidate : undefined;
}

/**
The JavaScript file behind a hand-written declaration file, when there is
one: TypeScript resolves `./a.js` to `a.d.ts` beside `a.js`, but the
violation is in `a.js`.
*/
function implementationOf(file: string): string {
  const declaration = /\.d\.([cm]?)ts$/.exec(file);
  if (declaration === null) {
    return file;
  }
  const sibling = `${file.slice(0, declaration.index)}.${declaration[1] ?? ''}js`;
  return isRegularFile(sibling) ? sibling : file;
}

function isRegularFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

/**
The compiler options a file is resolved with: those of the nearest tsconfig
above it, or of the project that tsconfig references which includes the
file -- Vite's react-ts root lists projects and configures none of them.
Each config is parsed once.
*/
function projectOptions(
  ts: Typescript,
  root: string,
): (containing: string) => Ts.CompilerOptions {
  const parsed = new Map<string, Project | undefined>();
  const project = (configPath: string): Project | undefined => {
    if (!parsed.has(configPath)) {
      parsed.set(configPath, parseProject(ts, configPath));
    }
    return parsed.get(configPath);
  };
  return (containing) => {
    const configPath = ts.findConfigFile(path.dirname(containing), (file) =>
      ts.sys.fileExists(file),
    );
    const nearest =
      configPath !== undefined && isWithinRepo(root, configPath)
        ? project(configPath)
        : undefined;
    if (nearest === undefined) {
      return defaultOptions(ts);
    }
    const including = [
      nearest,
      ...nearest.references.map((reference) => project(reference)),
    ].find((candidate) => candidate?.fileNames.has(containing) === true);
    return (including ?? nearest).options;
  };
}

function parseProject(ts: Typescript, configPath: string): Project | undefined {
  const read = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  if (read.error !== undefined) {
    return undefined;
  }
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    path.dirname(configPath),
    undefined,
    configPath,
  );
  return {
    options: parsed.options,
    fileNames: new Set(parsed.fileNames.map((file) => path.normalize(file))),
    references: (parsed.projectReferences ?? []).map((reference) =>
      ts.resolveProjectReferencePath(reference),
    ),
  };
}
