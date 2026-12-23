/**
The keys only a Swift stack has (`guardrails.config.json` `stacks`),
parsed in the config's house style: a value of the wrong shape is left
out and named in a warning, and never fails the load.

Each key is absent from the result when the entry does not set it, so a
stack that sets none reads exactly as it did before these keys existed.
*/

import path from 'node:path';

import { isRecord } from '../is-record.js';
import { fromList, parseEntryList } from '../parse-list.js';
import { type RunnerSettings, parseSettings } from '../swift-mutate/request.js';
import { namesIn } from './names.js';
import type {
  Allowance,
  AppTarget,
  BundleContract,
  ImportCounts,
  SwiftStackKeys,
} from './pack.js';

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

/**
Every tool a Swift stack pins in `tools`. The toolchain comes with Xcode
and jscpd with guardrails-core's own pin, so neither is a stack's to pin.
`swift-pack/tool-versions.ts` says how to ask each for its version, and
the compiler holds the two lists to the same names.
*/
const PINNED_TOOLS = [
  'ast-grep',
  'periphery',
  'swiftformat',
  'swiftlint',
  'xcbeautify',
  'xcodegen',
] as const;

export type PinnedTool = (typeof PINNED_TOOLS)[number];

const PINNED: ReadonlySet<string> = new Set(PINNED_TOOLS);

interface Parsed<Value> {
  value: Value | undefined;
  warnings: string[];
}

/**
A key whose value must be an object, read by `read`: absent leaves it
out silently, any other shape leaves it out and is named by `problem`.
*/
function fromObject<Value>(
  value: unknown,
  problem: string,
  read: (record: Readonly<Record<string, unknown>>) => Parsed<Value>,
): Parsed<Value> {
  if (value === undefined) {
    return { value: undefined, warnings: [] };
  }
  return isRecord(value)
    ? read(value)
    : { value: undefined, warnings: [problem] };
}

function parseDeveloperDirectory(
  value: unknown,
  label: string,
): Parsed<string> {
  if (value === undefined) {
    return { value: undefined, warnings: [] };
  }
  if (typeof value === 'string' && path.posix.isAbsolute(value.trim())) {
    return { value: value.trim(), warnings: [] };
  }
  return {
    value: undefined,
    warnings: [`${label}: developerDir is not an absolute path; ignored`],
  };
}

/**
`tools`: each tool's exact pinned version. A range, a prefix or a
pre-release tag is not a pin: the check is equality with what the tool
prints, and a pin that can never equal it would fail every run.
*/
function parseTools(
  value: unknown,
  label: string,
): Parsed<Record<string, string>> {
  return fromObject(
    value,
    `${label}: tools is not an object of tool to version; ignored`,
    (record) => {
      const pins: Record<string, string> = {};
      const warnings: string[] = [];
      for (const [name, version] of Object.entries(record)) {
        const tool = name.trim();
        if (tool === '') {
          warnings.push(`${label}: tools has a pin with no tool name; ignored`);
        } else if (!PINNED.has(tool)) {
          // A renamed or misspelled pin is no pin at all: the tool it was
          // meant for runs unpinned, so the stack is refused, not read.
          warnings.push(
            `${label}: tools.${tool} is not a tool a Swift stack pins ` +
              `(${PINNED_TOOLS.join(', ')}), so the tool it was meant for ` +
              `runs unpinned; ignored`,
          );
        } else if (
          typeof version === 'string' &&
          EXACT_VERSION.test(version.trim())
        ) {
          pins[tool] = version.trim();
        } else {
          warnings.push(
            `${label}: tools.${tool} is not an exact x.y.z version; ignored`,
          );
        }
      }
      return { value: pins, warnings };
    },
  );
}

/**
A list of names or globs: the strings of `value` that are not blank.
*/
function parseNames(value: unknown): string[] | undefined {
  return Array.isArray(value) ? namesIn(value) : undefined;
}

function nameOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function allowanceOf(entry: unknown): Allowance | undefined {
  if (!isRecord(entry)) {
    return undefined;
  }
  const identity = nameOf(entry.identity);
  const version = nameOf(entry.version);
  const via = nameOf(entry.via);
  return identity !== '' && EXACT_VERSION.test(version)
    ? { identity, version, ...(via !== '' && { via }) }
    : undefined;
}

/**
`allowlist`: the approved packages. An entry with no identity, or with a
version that is not exact, approves nothing and is named by its position.
*/
function parseAllowlist(value: unknown, label: string): Parsed<Allowance[]> {
  return fromList(
    value,
    `${label}: allowlist is not a list; ignored`,
    (list) => {
      const { values, malformed } = parseEntryList(list, (entry, position) => {
        const allowance = allowanceOf(entry);
        return allowance === undefined
          ? {
              malformed:
                `${label}: allowlist entry ${String(position)} needs an ` +
                `identity and an exact x.y.z version; ignored`,
            }
          : { value: allowance };
      });
      return { value: values, warnings: malformed };
    },
  );
}

/**
`mutation`: how the mutation runner is run, read by the runner's own
rules. A setting of the wrong shape is left out, so the runner's default
stands; for `operators` that default is every operator, which is the
more-checking direction.
*/
function parseMutation(value: unknown, label: string): Parsed<RunnerSettings> {
  return fromObject(
    value,
    `${label}: mutation is not an object of settings; ignored`,
    (record) => {
      const { settings, problems } = parseSettings(record);
      return {
        value: settings,
        warnings: problems.map(
          (problem) =>
            `${label}: mutation.${problem}; ignored` +
            (problem.startsWith('operators ') ? ' (every operator runs)' : ''),
        ),
      };
    },
  );
}

const COUNTED = ['rules', 'names'] as const;

/**
A whole number, zero or more. `Number.isSafeInteger` does not coerce, so it
is the type check too.
*/
function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
`importCounts`: how many rules and names the import rules file is held to
hold. A count that is not a whole number of zero or more is left out, and
the check then holds the file to none: a stack whose file has rules is
told so, which is the more-checking direction.
*/
function parseImportCounts(
  value: unknown,
  label: string,
): Parsed<ImportCounts> {
  return fromObject(
    value,
    `${label}: importCounts is not an object of counts; ignored`,
    (record) => {
      const counts: ImportCounts = {};
      const warnings: string[] = [];
      for (const what of COUNTED) {
        const count = record[what];
        if (isCount(count)) {
          counts[what] = count;
        } else if (count !== undefined) {
          warnings.push(
            `${label}: importCounts.${what} is not a whole number, 0 or ` +
              `more; ignored`,
          );
        }
      }
      return { value: counts, warnings };
    },
  );
}

/**
An app's `bundle`: what the archived app is held to. A part of the wrong shape is
left out, and so is the whole of a `bundle` that is not an object: the
check then expects nothing and fails, where a dropped key would turn it off.
*/
function parseBundle(value: unknown, label: string): Parsed<BundleContract> {
  if (value === undefined) {
    return { value: undefined, warnings: [] };
  }
  if (!isRecord(value)) {
    return {
      value: {},
      warnings: [`${label}: app.bundle is not an object; read as an empty one`],
    };
  }
  const { entitlements, maxMegabytes } = value;
  const libraries = parseNames(value.libraries);
  const debugStubs = parseNames(value.debugStubs);
  const hasBudget = typeof maxMegabytes === 'number' && maxMegabytes > 0;
  const problems = [
    libraries === undefined &&
      value.libraries !== undefined &&
      'libraries is not a list',
    !isRecord(entitlements) &&
      entitlements !== undefined &&
      'entitlements is not an object',
    !hasBudget &&
      maxMegabytes !== undefined &&
      'maxMegabytes is not a number above 0',
    debugStubs === undefined &&
      value.debugStubs !== undefined &&
      'debugStubs is not a list',
  ].filter((problem) => problem !== false);
  return {
    value: {
      ...(libraries !== undefined && { libraries }),
      ...(isRecord(entitlements) && { entitlements }),
      ...(hasBudget && { maxMegabytes }),
      ...(debugStubs !== undefined && { debugStubs }),
    },
    warnings: problems.map(
      (problem) => `${label}: app.bundle.${problem}; ignored`,
    ),
  };
}

/**
`app`: the XcodeGen spec and the scheme `swift-app-build` builds. Half an
app builds nothing, so one without both names is dropped whole.
*/
function parseApp(value: unknown, label: string): Parsed<AppTarget> {
  return fromObject(
    value,
    `${label}: app is not an object; ignored`,
    (record) => {
      const xcodegen = nameOf(record.xcodegen);
      const scheme = nameOf(record.scheme);
      const bundle = parseBundle(record.bundle, label);
      return xcodegen === '' || scheme === ''
        ? {
            value: undefined,
            warnings: [
              `${label}: app needs an "xcodegen" spec and a "scheme"; ignored`,
            ],
          }
        : {
            value: {
              xcodegen,
              scheme,
              ...(bundle.value !== undefined && { bundle: bundle.value }),
            },
            warnings: bundle.warnings,
          };
    },
  );
}

/**
The keys that are plain lists of names, each present only when the entry
sets it to a list.
*/
function parseNameLists(
  entry: Readonly<Record<string, unknown>>,
): Pick<
  SwiftStackKeys,
  | 'packages'
  | 'mutate'
  | 'mutateExclude'
  | 'dupesExclude'
  | 'allowPluginsIn'
  | 'requiredSettings'
> {
  const packages = parseNames(entry.packages);
  const mutate = parseNames(entry.mutate);
  const mutateExclude = parseNames(entry.mutateExclude);
  const dupesExclude = parseNames(entry.dupesExclude);
  const allowPluginsIn = parseNames(entry.allowPluginsIn);
  const requiredSettings = parseNames(entry.requiredSettings);
  return {
    ...(packages !== undefined && { packages }),
    ...(mutate !== undefined && { mutate }),
    ...(mutateExclude !== undefined && { mutateExclude }),
    ...(dupesExclude !== undefined && { dupesExclude }),
    ...(allowPluginsIn !== undefined && { allowPluginsIn }),
    ...(requiredSettings !== undefined && { requiredSettings }),
  };
}

/**
The Swift keys of one `stacks` entry, and what was dropped from them.
`label` names the entry in a warning (`stacks entry 2`).
*/
export function parseSwiftStackKeys(
  entry: Readonly<Record<string, unknown>>,
  label: string,
): { keys: SwiftStackKeys; warnings: string[] } {
  const developerDirectory = parseDeveloperDirectory(entry.developerDir, label);
  const tools = parseTools(entry.tools, label);
  const mutation = parseMutation(entry.mutation, label);
  const allowlist = parseAllowlist(entry.allowlist, label);
  const importRules = nameOf(entry.importRules);
  const importCounts = parseImportCounts(entry.importCounts, label);
  const app = parseApp(entry.app, label);
  return {
    keys: {
      ...(developerDirectory.value !== undefined && {
        developerDir: developerDirectory.value,
      }),
      ...(tools.value !== undefined && { tools: tools.value }),
      ...parseNameLists(entry),
      ...(mutation.value !== undefined && { mutation: mutation.value }),
      ...(allowlist.value !== undefined && { allowlist: allowlist.value }),
      ...(importRules !== '' && { importRules }),
      ...(importCounts.value !== undefined && {
        importCounts: importCounts.value,
      }),
      ...(app.value !== undefined && { app: app.value }),
    },
    warnings: [
      ...developerDirectory.warnings,
      ...tools.warnings,
      ...mutation.warnings,
      ...allowlist.warnings,
      ...importCounts.warnings,
      ...app.warnings,
    ],
  };
}
