/**
A Swift package's manifest, as `swift package dump-package` prints it
(GR-08), reduced to what the manifest-reading analyzers judge: the
package's dependencies with their requirements, and each target's type,
declared dependencies, plugin usages and Swift settings.

`dump-package` evaluates `Package.swift` and resolves nothing, so reading
it needs the toolchain and no network. Its JSON spells Swift enums as
single-key objects whose value is the payload: `{ "exact": ["1.0.0"] }`,
`{ "product": ["Name", "package", null, null] }`,
`{ "treatAllWarnings": { "_0": "error" } }`.
*/

import path from 'node:path';

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';

/**
How a remote dependency is required. `text` is the version, the range
(`1.0.0 ..< 2.0.0`), the branch or the revision; `unknown` is a
requirement this reader does not know, which nothing may treat as exact.
*/
interface Requirement {
  kind: 'exact' | 'range' | 'branch' | 'revision' | 'unknown';
  text: string;
}

export interface RemoteDependency {
  /**
  SwiftPM's identity for the package: the URL's last component, lowercased.
  */
  identity: string;
  url: string;
  requirement: Requirement;
}

interface LocalDependency {
  identity: string;
  /**
  The dependency's directory, absolute, as SwiftPM resolved it.
  */
  path: string;
}

export interface ManifestTarget {
  name: string;
  /**
  `regular`, `executable`, `test`, `macro`, `plugin`, `binary`, `system`.
  */
  type: string;
  /**
  The modules it declares: products, sibling targets, by-name entries.
  */
  dependencies: string[];
  /**
  The plugins it uses, by name.
  */
  plugins: string[];
  /**
  Its Swift settings, each as `name` or `name(value, value)`:
  `swiftLanguageMode(6)`, `strictMemorySafety`,
  `treatWarning(DeprecatedDeclaration, warning)`,
  `unsafeFlags(-suppress-warnings)`. And the `unsafeFlags` of its C, C++
  and linker settings, each under its tool's name:
  `linker.unsafeFlags(-Xlinker -undefined)`.
  */
  settings: string[];
  /**
  Its directory relative to the package, when the manifest sets one.
  */
  path?: string;
}

/**
Where a target's sources are, relative to its package: where the
manifest says, else SwiftPM's default for its type.
*/
export function sourcesOf(target: ManifestTarget): string {
  return (
    target.path ??
    path.posix.join(target.type === 'test' ? 'Tests' : 'Sources', target.name)
  );
}

/**
A product: the name a dependent declares, and the targets it then may import.
*/
interface ManifestProduct {
  name: string;
  targets: string[];
}

export interface PackageManifest {
  name: string;
  /**
  The major of `swift-tools-version`, which sets the default language mode.
  */
  toolsMajor: number | undefined;
  /**
  The language modes the package declares for all its targets
  (`swiftLanguageModes: [.v5]`), each by its major version, `NaN` for one
  that cannot be read. Absent when the manifest declares none.
  */
  languageModes?: number[];
  /**
  The platforms the package declares (`platforms: [.iOS(.v26)]`), each by
  its lower-cased name (`ios`, `macos`, `watchos`). Absent when the
  manifest declares none.
  */
  platforms?: string[];
  remote: RemoteDependency[];
  local: LocalDependency[];
  products: ManifestProduct[];
  targets: ManifestTarget[];
}

/**
The payload of a Swift enum case spelt as a single-key object: the list
under `name`, and an empty list when `value` is not that case.
*/
function payloadOf(value: unknown, name: string): unknown[] {
  const payload = isRecord(value) ? value[name] : undefined;
  return Array.isArray(payload) ? payload : [];
}

const UNKNOWN: Requirement = { kind: 'unknown', text: '' };

function rangeOf(payload: unknown): Requirement {
  return isRecord(payload) &&
    typeof payload.lowerBound === 'string' &&
    typeof payload.upperBound === 'string'
    ? { kind: 'range', text: `${payload.lowerBound} ..< ${payload.upperBound}` }
    : UNKNOWN;
}

const NAMED_REQUIREMENTS = ['exact', 'branch', 'revision'] as const;

function requirementOf(value: unknown): Requirement {
  for (const kind of NAMED_REQUIREMENTS) {
    const [text] = payloadOf(value, kind);
    if (typeof text === 'string') {
      return { kind, text };
    }
  }
  const [range] = payloadOf(value, 'range');
  return rangeOf(range);
}

function urlOf(location: unknown): string {
  const [remote] = payloadOf(location, 'remote');
  return isRecord(remote) && typeof remote.urlString === 'string'
    ? remote.urlString
    : '';
}

/**
A dependency fetched from somewhere else: from source control, or from a
package registry (`.package(id: "scope.name", …)`), which `dump-package`
writes as the same shape under `registry`, with no location. Left out,
a registry dependency was required by no rule: any range, and on no
allowlist.
*/
function remoteOf(dependency: unknown): RemoteDependency | undefined {
  const [entry] = [
    ...payloadOf(dependency, 'sourceControl'),
    ...payloadOf(dependency, 'registry'),
  ];
  return isRecord(entry) && typeof entry.identity === 'string'
    ? {
        identity: entry.identity,
        url: urlOf(entry.location),
        requirement: requirementOf(entry.requirement),
      }
    : undefined;
}

function localOf(dependency: unknown): LocalDependency | undefined {
  const [entry] = payloadOf(dependency, 'fileSystem');
  return isRecord(entry) &&
    typeof entry.identity === 'string' &&
    typeof entry.path === 'string'
    ? { identity: entry.identity, path: entry.path }
    : undefined;
}

const DEPENDENCY_CASES = ['product', 'byName', 'target'] as const;

/**
The module a target dependency names: the first of the case's payload.
*/
function dependencyNameOf(dependency: unknown): string | undefined {
  for (const name of DEPENDENCY_CASES) {
    const [module] = payloadOf(dependency, name);
    if (typeof module === 'string') {
      return module;
    }
  }
  return undefined;
}

/**
A setting's kind as `name` or `name(value, value)`. A value that is a list
(`unsafeFlags`) is its strings joined by spaces; a value that is neither
a string nor a list of them is left out.
*/
function kindOf(kind: unknown): { name: string; text: string } | undefined {
  const [first] = Object.entries(isRecord(kind) ? kind : {});
  if (first === undefined) {
    return undefined;
  }
  const [name, payload] = first;
  const values = Object.values(isRecord(payload) ? payload : {}).flatMap(
    (value: unknown) => {
      const words: unknown[] = Array.isArray(value) ? value : [value];
      const text = words.filter((word) => typeof word === 'string').join(' ');
      return text === '' ? [] : text;
    },
  );
  return {
    name,
    text: values.length === 0 ? name : `${name}(${values.join(', ')})`,
  };
}

/**
One setting of a target. Swift's own is its kind as it stands. Of another
tool's (`c`, `cxx`, `linker`: `dump-package`'s names) only `unsafeFlags`
is kept, under the tool's name (`linker.unsafeFlags(-Xlinker …)`): flags
handed to the linker or the C compiler are read by no gate either, and
the rest of those tools' settings are not Swift's to judge.
*/
function settingOf(setting: unknown): string | undefined {
  // `kindOf` reads a kind that is no record as none.
  if (!isRecord(setting)) {
    return undefined;
  }
  const kind = kindOf(setting.kind);
  if (kind === undefined || setting.tool === 'swift') {
    return kind?.text;
  }
  return typeof setting.tool === 'string' && kind.name === 'unsafeFlags'
    ? `${setting.tool}.${kind.text}`
    : undefined;
}

/**
`list`, each entry read by `read`, without the ones it could not read.
*/
function readAll<Read>(
  list: unknown,
  read: (entry: unknown) => Read | undefined,
): Read[] {
  return Array.isArray(list)
    ? list.flatMap((entry: unknown) => {
        const value = read(entry);
        return value === undefined ? [] : [value];
      })
    : [];
}

function productOf(product: unknown): ManifestProduct | undefined {
  return isRecord(product) && typeof product.name === 'string'
    ? {
        name: product.name,
        targets: readAll(product.targets, (target) =>
          typeof target === 'string' ? target : undefined,
        ),
      }
    : undefined;
}

function targetOf(target: unknown): ManifestTarget | undefined {
  if (
    !isRecord(target) ||
    typeof target.name !== 'string' ||
    typeof target.type !== 'string'
  ) {
    return undefined;
  }
  return {
    name: target.name,
    type: target.type,
    dependencies: readAll(target.dependencies, dependencyNameOf),
    plugins: readAll(target.pluginUsages, (usage) => {
      const [plugin] = payloadOf(usage, 'plugin');
      return typeof plugin === 'string' ? plugin : undefined;
    }),
    settings: readAll(target.settings, settingOf),
    ...(typeof target.path === 'string' && { path: target.path }),
  };
}

const WHOLE_NUMBER = /^\d+$/;

function toolsMajorOf(toolsVersion: unknown): number | undefined {
  const version = isRecord(toolsVersion) ? toolsVersion._version : undefined;
  const major =
    typeof version === 'string' ? version.split('.', 1).join('') : '';
  return WHOLE_NUMBER.test(major) ? Number(major) : undefined;
}

/**
The package's own language modes, which `dump-package` writes as
`swiftLanguageVersions`, a list of strings (`["5"]`, `["4.2", "6"]`), and
as `null` when the manifest declares none.
*/
function languageModesOf(versions: unknown): number[] | undefined {
  return !Array.isArray(versions) || versions.length === 0
    ? undefined
    : versions.map((version: unknown) =>
        typeof version === 'string'
          ? Number(version.split('.', 1).join(''))
          : NaN,
      );
}

function platformOf(platform: unknown): string | undefined {
  return isRecord(platform) && typeof platform.platformName === 'string'
    ? platform.platformName.toLowerCase()
    : undefined;
}

/**
Does the package support iOS and not macOS (#415)? Then SwiftPM cannot
build it on the host, which is macOS, and `swift-build` builds it for iOS.
*/
export function isIosOnly(manifest: PackageManifest): boolean {
  const { platforms } = manifest;
  return (
    platforms !== undefined &&
    platforms.includes('ios') &&
    !platforms.includes('macos')
  );
}

/**
The manifest, or `undefined` when `stdout` is not a `dump-package`.
*/
export function parseDumpPackage(stdout: string): PackageManifest | undefined {
  const { parsed } = parseJsonText(stdout);
  if (
    !isRecord(parsed) ||
    typeof parsed.name !== 'string' ||
    !Array.isArray(parsed.targets) ||
    !Array.isArray(parsed.dependencies)
  ) {
    return undefined;
  }
  const languageModes = languageModesOf(parsed.swiftLanguageVersions);
  const platforms = readAll(parsed.platforms, platformOf);
  return {
    name: parsed.name,
    toolsMajor: toolsMajorOf(parsed.toolsVersion),
    ...(languageModes !== undefined && { languageModes }),
    ...(platforms.length > 0 && { platforms }),
    remote: readAll(parsed.dependencies, remoteOf),
    local: readAll(parsed.dependencies, localOf),
    products: readAll(parsed.products, productOf),
    targets: readAll(parsed.targets, targetOf),
  };
}
