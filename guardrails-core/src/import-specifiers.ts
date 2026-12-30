/**
The modules a source text names in its imports, read from the parsed file
(#481).

TypeScript's own import scanner, `preProcessFile`, reads tokens with no
parser behind it, so it cannot tell a regular expression from a division. A
backtick inside one looks like the start of a template string, and from there
the scan has the inside and the outside of every string the wrong way round:
it finds imports in sample text, and misses real ones. The parser knows.

The scan still reads a file that is not a script -- a `.vue` component, say --
because the parser cannot: its script is one part of something else.
*/

import path from 'node:path';

import type * as Ts from 'typescript';

import type { Typescript } from './typescript-loader.js';

const SCRIPTS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

/**
Each module `text` names, as written and in order, once per import.
*/
export function importSpecifiers(
  ts: Typescript,
  fileName: string,
  text: string,
): readonly string[] {
  return SCRIPTS.has(path.extname(fileName).toLowerCase())
    ? parsedSpecifiers(ts, fileName, text)
    : ts
        .preProcessFile(text, true, true)
        .importedFiles.map((imported) => imported.fileName);
}

function parsedSpecifiers(
  ts: Typescript,
  fileName: string,
  text: string,
): readonly string[] {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
  const isModule = ts.isExternalModule(file);
  const specifiers: string[] = [];
  const add: AddName = (name) => {
    if (name !== undefined && ts.isStringLiteralLike(name)) {
      specifiers.push(name.text);
    }
  };
  const visit = (node: Ts.Node): void => {
    addNamesIn(ts, node, isModule, add);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specifiers;
}

/**
Takes what stands where an import names its module. That may be nothing, or no
string: `import(name)` names a module only when it runs.
*/
type AddName = (name: Ts.Node | undefined) => void;

/**
Hands `add` the place where `node` itself names a module, if it is an import
of any form.
*/
function addNamesIn(
  ts: Typescript,
  node: Ts.Node,
  isModule: boolean,
  add: AddName,
): void {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    add(node.moduleSpecifier);
  } else if (ts.isExternalModuleReference(node)) {
    add(node.expression);
  } else if (ts.isImportTypeNode(node)) {
    add(
      ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined,
    );
  } else if (ts.isModuleDeclaration(node)) {
    // In a module this adds to the one named; in a script it declares it.
    add(isModule ? node.name : undefined);
  } else if (ts.isCallExpression(node)) {
    addNamesInCall(ts, node, add);
  }
}

/**
The same for a call: `import(…)`, `require(…)`, `module.require(…)`, and the
list AMD's `define` takes, first or after a name.
*/
function addNamesInCall(
  ts: Typescript,
  { expression, arguments: given }: Ts.CallExpression,
  add: AddName,
): void {
  const callee = ts.isPropertyAccessExpression(expression)
    ? expression.name
    : expression;
  const called = ts.isIdentifier(callee) ? callee.text : undefined;
  if (called === 'require' || expression.kind === ts.SyntaxKind.ImportKeyword) {
    add(given[0]);
  } else if (called === 'define') {
    for (const list of given.slice(0, 2)) {
      if (ts.isArrayLiteralExpression(list)) {
        for (const name of list.elements) {
          add(name);
        }
      }
    }
  }
}
