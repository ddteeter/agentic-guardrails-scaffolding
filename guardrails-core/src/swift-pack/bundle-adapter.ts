/**
What the tools say of an archived app (GR-20), as `swift-bundle` reads it:
the libraries `otool -L` lists, the modules a demangled symbol list names,
the entitlements file the build settings name, and how what was found
differs from what the stack's `bundle` expects.
*/

import path from 'node:path';

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import { withSortedKeys } from '../sorted-keys.js';

/**
What the compiler links into every Swift app, and nobody asks for.
*/
const RUNTIME = /^\/usr\/lib\/(?:swift\/|lib(?:System|objc)\.)/;

/**
One library of `otool -L`: a tab, its path, and its versions in brackets.
*/
const LINKED = /^\t(.+) \(compatibility version /;

/**
The end of a dynamic library's file name: `.dylib`, and the version before it.
*/
const DYLIB = /(?:\.[A-Z\d]+)*\.dylib$/;

/**
The libraries `otool -L` listed for one binary or several, each once, by
name (`SwiftUI`, `libsqlite3`), the runtime left out. An embedded
framework is among them although nothing links it: a library's own name is
the first thing listed for it.
*/
export function librariesIn(otool: string): string[] {
  const names = otool
    .split('\n')
    .map((line) => LINKED.exec(line)?.[1])
    .filter((library) => library !== undefined && !RUNTIME.test(library))
    .map((library) => path.posix.basename(String(library)).replace(DYLIB, ''));
  return [...new Set(names)].toSorted((left, right) =>
    left.localeCompare(right),
  );
}

/**
The Swift symbols of `nm -j`'s output, one a line, for `swift-demangle`.
*/
export function swiftSymbolsIn(nm: string): string {
  return nm
    .split('\n')
    .filter((name) => name.startsWith('_$s'))
    .join('\n');
}

/**
A name in a demangled symbol: `DialedDebugHooks` in
`(extension in DialedDebugHooks):Core.Thing.probe() -> Swift.Int`.
*/
const NAMES = /[\w$]+/g;

/**
The first symbol that names each of `modules`, for those that one does.
*/
export function modulesNamed(
  demangled: string,
  modules: readonly string[],
): Map<string, string> {
  const wanted = new Set(modules);
  const found = new Map<string, string>();
  for (const symbol of demangled.split('\n')) {
    for (const [name] of symbol.matchAll(NAMES)) {
      if (wanted.has(name) && !found.has(name)) {
        found.set(name, symbol);
      }
    }
  }
  return found;
}

/**
The entitlements file of the target that builds the bundle named `app`, by
`xcodebuild -showBuildSettings -json`: its absolute path, `''` when the
target names none, or `undefined` when the text does not say.
*/
export function entitlementsFileOf(
  text: string,
  app: string,
): string | undefined {
  const { parsed } = parseJsonText(text);
  const settings = (Array.isArray(parsed) ? parsed : [])
    .map((target: unknown) =>
      isRecord(target) ? target.buildSettings : undefined,
    )
    .find((entry) => isRecord(entry) && entry.WRAPPER_NAME === app);
  if (!isRecord(settings) || typeof settings.SRCROOT !== 'string') {
    return undefined;
  }
  const file = settings.CODE_SIGN_ENTITLEMENTS;
  return typeof file === 'string' && file !== ''
    ? path.resolve(settings.SRCROOT, file)
    : '';
}

function shown(value: unknown): string {
  return JSON.stringify(withSortedKeys(value, () => true));
}

/**
How the entitlements asked for differ from the ones expected, a sentence each.
*/
export function entitlementDifferences(
  expected: Readonly<Record<string, unknown>>,
  actual: Readonly<Record<string, unknown>>,
): string[] {
  const extra = Object.keys(actual)
    .filter((key) => !Object.hasOwn(expected, key))
    .map((key) => `${key} is ${shown(actual[key])}, and is not expected`);
  const missing = Object.keys(expected)
    .filter((key) => !Object.hasOwn(actual, key))
    .map((key) => `${key} is expected, and the app does not ask for it`);
  const changed = Object.keys(expected)
    .filter(
      (key) =>
        Object.hasOwn(actual, key) &&
        shown(actual[key]) !== shown(expected[key]),
    )
    .map(
      (key) =>
        `${key} is ${shown(actual[key])}, and ${shown(expected[key])} is ` +
        `expected`,
    );
  return [...extra, ...missing, ...changed];
}
