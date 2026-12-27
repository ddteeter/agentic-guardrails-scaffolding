/**
`swift-bundle` (GR-20): the stack's app, archived as it ships and checked
against its `bundle` in the config: what it links, whether a debug module is in
it, its privacy manifest, the entitlements it asks for and its size.

The archive is not signed, so it carries no entitlements (measured): what
is compared is the file the signing will read. The app's binary is
stripped, so what is in it is read from its debug symbols.

A built file is in no source file, so every finding is filed against the
XcodeGen spec.
*/

import path from 'node:path';

import { CONFIG_FILE_NAME } from '../config.js';
import type { ExecResult } from '../exec.js';
import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { AppTarget, BundleContract } from '../packs/pack.js';
import { analyzerFailedViolation } from '../verify/analyzer-failure.js';
import type { Violation } from '../violation.js';
import { type ProjectRun, generateProject } from './app-project.js';
import {
  entitlementDifferences,
  entitlementsFileOf,
  librariesIn,
  moduleNameOf,
  modulesNamed,
  swiftSymbolsIn,
} from './bundle-adapter.js';
import { buildForDevice } from './device-build.js';

const BUNDLE = 'swift-bundle';

/**
Where the gate keeps what an archive build leaves, under the stack root:
apart from the app build's, since two xcodebuilds cannot share one.
*/
const BUILD_HOME = path.join('.build', 'guardrails-bundle');

/**
Where the archive of the app under the stack root `cwd` keeps its derived
data.
*/
export function bundleDerivedData(cwd: string): string {
  return path.join(cwd, BUILD_HOME, 'DerivedData');
}

const PRIVACY_MANIFEST = 'PrivacyInfo.xcprivacy';

const BYTES_IN_A_MEGABYTE = 1_000_000;

/**
One file of an archive.
*/
export interface ArchivedFile {
  /**
  Its path in the archive, POSIX-style.
  */
  file: string;
  bytes: number;
  /**
  Is it Mach-O: an executable, a library, or their debug symbols?
  */
  isBinary: boolean;
}

export interface BundleRun extends ProjectRun {
  app: AppTarget;
  bundle: BundleContract;
  /**
  The modules that a shipped app may hold no code of.
  */
  debugTargets: readonly string[];
  /**
  Every absolute form of the repository root.
  */
  roots: readonly string[];
  /**
  An empty directory of this run's own, for the archive.
  */
  scratch: string;
  /**
  Write a file, making its directory first.
  */
  writeFile: (file: string, text: string) => void;
  /**
  Every file under a directory; none when it is not there.
  */
  filesUnder: (directory: string) => ArchivedFile[];
}

/**
An archive that was built, and the app in it.
*/
interface Archived {
  run: BundleRun;
  project: string;
  /**
  The archive, absolute.
  */
  archive: string;
  files: readonly ArchivedFile[];
  /**
  The app's directory in the archive.
  */
  bundle: string;
}

function finding(rule: string, spec: string, message: string): Violation {
  return {
    ruleId: `${BUNDLE}/${rule}`,
    file: spec,
    message,
    severity: 'error',
    fixable: false,
    tool: BUNDLE,
  };
}

function notChecked(file: string, message: string): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file,
    message:
      `${message} A check that did not happen is a failed gate, not a ` +
      `clean one.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
What `command` printed, or the violations that say why there is nothing
to read (none when it could not be started: the orchestrator's to report).
*/
async function printed(
  run: BundleRun,
  command: string,
  args: string[],
  input?: string,
): Promise<string | Violation[]> {
  const result: ExecResult = await run.exec(command, args, {
    cwd: run.cwd,
    env: run.env,
    ...(input !== undefined && { input }),
  });
  if (result.spawnFailed === true) {
    return [];
  }
  return result.signal === undefined && result.code === 0
    ? result.stdout
    : [analyzerFailedViolation(BUNDLE, result)];
}

function plistAsJson(
  run: BundleRun,
  file: string,
): Promise<string | Violation[]> {
  return printed(run, 'plutil', ['-convert', 'json', '-o', '-', '--', file]);
}

function inApp({ files, bundle }: Archived): ArchivedFile[] {
  return files.filter(({ file }) => file.startsWith(`${bundle}/`));
}

function binaries(
  { archive }: Archived,
  files: readonly ArchivedFile[],
): string[] {
  return files
    .filter(({ isBinary }) => isBinary)
    .map(({ file }) => path.join(archive, file));
}

async function checkLibraries(archived: Archived): Promise<Violation[]> {
  const { run } = archived;
  const { app } = run;
  const listed = await printed(run, 'xcrun', [
    'otool',
    '-L',
    ...binaries(archived, inApp(archived)),
  ]);
  if (typeof listed !== 'string') {
    return listed;
  }
  const found = librariesIn(listed);
  const expected = run.bundle.libraries ?? [];
  return [
    ...found
      .filter((library) => !expected.includes(library))
      .map((library) =>
        finding(
          'unexpected-library',
          app.xcodegen,
          `the app links or embeds ${library}, which the stack’s ` +
            `app.bundle.libraries does not list. If it belongs in the app, ask ` +
            `the developer to add it to ${CONFIG_FILE_NAME}; if not, find ` +
            `what brings it in.`,
        ),
      ),
    ...expected
      .filter((library) => !found.includes(library))
      .map((library) =>
        finding(
          'stale-library',
          app.xcodegen,
          `the stack’s app.bundle.libraries lists ${library}, which the app ` +
            `neither links nor embeds. Ask the developer to take it out of ` +
            `${CONFIG_FILE_NAME}, so that it cannot come back unseen.`,
        ),
      ),
  ];
}

const EXECUTABLE_HOLDER = /\.app(?:ex)?$/;

/**
The app, and each app or extension in it, that has an executable and no
debug symbols: a stripped executable names nothing, so what it holds cannot
be read. A framework still names what it exports.
*/
function withoutSymbols({ files, bundle }: Archived): string[] {
  const executables = files
    .filter(({ file, isBinary }) => isBinary && file.startsWith(`${bundle}/`))
    .map(({ file }) => path.posix.basename(path.posix.dirname(file)))
    .filter((name) => EXECUTABLE_HOLDER.test(name));
  const names = new Set([path.posix.basename(bundle), ...executables]);
  return [...names].filter((name) =>
    files.every(
      ({ file, isBinary }) =>
        !isBinary || !file.startsWith(`dSYMs/${name}.dSYM/`),
    ),
  );
}

/**
The debug modules whose code is in the app. The symbols read are those of
every dSYM, and of the app's own binaries for a framework that came without.
*/
async function checkDebugModules(archived: Archived): Promise<Violation[]> {
  const { run, files } = archived;
  const { app } = run;
  if (run.debugTargets.length === 0) {
    return [];
  }
  const modules = run.debugTargets.map((target) => moduleNameOf(target));
  const unread = withoutSymbols(archived);
  if (unread.length > 0) {
    return [
      finding(
        'no-symbols',
        app.xcodegen,
        `the archive has no debug symbols for ${unread.join(', ')}, so the ` +
          `debug modules (${modules.join(', ')}) could NOT be looked for. Set ` +
          `DEBUG_INFORMATION_FORMAT to dwarf-with-dsym for the archived ` +
          `configuration.`,
      ),
    ];
  }
  const symbols = await printed(run, 'xcrun', [
    'nm',
    '-jU',
    ...binaries(archived, files),
  ]);
  if (typeof symbols !== 'string') {
    return symbols;
  }
  const demangled = await printed(
    run,
    'xcrun',
    ['swift-demangle', '--compact'],
    swiftSymbolsIn(symbols),
  );
  return typeof demangled === 'string'
    ? Array.from(
        modulesNamed(demangled, modules, run.bundle.debugStubs),
        ([module, symbol]) =>
          finding(
            'debug-module',
            app.xcodegen,
            `the archived app holds code of the debug module ${module}: ` +
              `${symbol}. Put the code inside \`#if DEBUG\`, or take the ` +
              `module out of the app. If it is an inert Release stub, ask ` +
              `the developer to list it in app.bundle.debugStubs.`,
          ),
      )
    : demangled;
}

async function checkPrivacyManifest(archived: Archived): Promise<Violation[]> {
  const { run, archive, bundle } = archived;
  const { app } = run;
  const manifest = `${bundle}/${PRIVACY_MANIFEST}`;
  if (archived.files.every(({ file }) => file !== manifest)) {
    return [
      finding(
        'no-privacy-manifest',
        app.xcodegen,
        `the archived app has no ${PRIVACY_MANIFEST} at its top level. Add ` +
          `the file to the app target’s resources.`,
      ),
    ];
  }
  const text = await plistAsJson(run, path.join(archive, manifest));
  if (typeof text !== 'string') {
    return text;
  }
  return isRecord(parseJsonText(text).parsed)
    ? []
    : [
        finding(
          'no-privacy-manifest',
          app.xcodegen,
          `the archived app’s ${PRIVACY_MANIFEST} is not a property list ` +
            `with a dictionary at its top, so it declares nothing.`,
        ),
      ];
}

/**
The entitlements the app asks for, or the violations that say why they
are not known.
*/
async function entitlementsAskedFor({
  run,
  project,
  bundle,
}: Archived): Promise<Record<string, unknown> | Violation[]> {
  const { app } = run;
  const settings = await printed(run, 'xcodebuild', [
    'archive',
    '-showBuildSettings',
    '-json',
    '-project',
    project,
    '-scheme',
    app.scheme,
    '-destination',
    'generic/platform=iOS',
    '-derivedDataPath',
    bundleDerivedData(run.cwd),
  ]);
  if (typeof settings !== 'string') {
    return settings;
  }
  const name = path.posix.basename(bundle);
  const file = entitlementsFileOf(settings, name);
  if (file === undefined) {
    return [
      notChecked(
        app.xcodegen,
        `xcodebuild’s build settings name no target that builds ${name}, so ` +
          `its entitlements were NOT checked.`,
      ),
    ];
  }
  if (file === '') {
    return {};
  }
  const text = await plistAsJson(run, file);
  if (typeof text !== 'string') {
    return text;
  }
  const { parsed } = parseJsonText(text);
  return isRecord(parsed)
    ? parsed
    : [
        notChecked(
          app.xcodegen,
          `the entitlements file ${path.basename(file)} is not a dictionary, ` +
            `so the app’s entitlements were NOT checked.`,
        ),
      ];
}

async function checkEntitlements(archived: Archived): Promise<Violation[]> {
  const { run } = archived;
  const { app } = run;
  const asked = await entitlementsAskedFor(archived);
  return Array.isArray(asked)
    ? asked
    : entitlementDifferences(run.bundle.entitlements ?? {}, asked).map(
        (difference) =>
          finding(
            'entitlements',
            app.xcodegen,
            `the entitlement ${difference} (the stack’s app.bundle.entitlements ` +
              `in ${CONFIG_FILE_NAME}, which is the developer’s to change).`,
          ),
      );
}

function checkSize(archived: Archived): Violation[] {
  const { run } = archived;
  const { app } = run;
  const { maxMegabytes } = run.bundle;
  const bytes = inApp(archived).reduce((sum, file) => sum + file.bytes, 0);
  // With no budget this is NaN, which no size is within.
  if (bytes <= Number(maxMegabytes) * BYTES_IN_A_MEGABYTE) {
    return [];
  }
  const size =
    `the archived app’s files add up to ${String(bytes)} bytes ` +
    `(${(bytes / BYTES_IN_A_MEGABYTE).toFixed(2)} MB)`;
  return [
    finding(
      'size',
      app.xcodegen,
      maxMegabytes === undefined
        ? `${size}, and the stack has no budget for it. Ask the developer ` +
            `for one, as app.bundle.maxMegabytes in ${CONFIG_FILE_NAME}.`
        : `${size}, over the budget of ${String(maxMegabytes)} MB ` +
            `(app.bundle.maxMegabytes).`,
    ),
  ];
}

const APP_IN_ARCHIVE = /^Products\/Applications\/[^/]+\.app(?=\/)/;

/**
Archive the app: what was built, or the violations that say why nothing
was. One that was built with a warning is both.
*/
async function archive(
  run: BundleRun,
  project: string,
): Promise<{ archived?: Archived; violations: Violation[] }> {
  const { app } = run;
  const home = path.join(run.cwd, BUILD_HOME);
  const directory = path.join(run.scratch, 'app.xcarchive');
  const notStarted: ExecResult[] = [];
  run.writeFile(path.join(home, '.gitignore'), '*\n');
  const violations = await buildForDevice({
    exec: async (...command) => {
      const result = await run.exec(...command);
      if (result.spawnFailed === true) {
        notStarted.push(result);
      }
      return result;
    },
    env: run.env,
    cwd: run.cwd,
    tool: BUNDLE,
    action: [
      'archive',
      '-project',
      project,
      '-scheme',
      app.scheme,
      '-archivePath',
      directory,
    ],
    derivedData: bundleDerivedData(run.cwd),
    bundle: path.join(run.scratch, 'archive.xcresult'),
    roots: run.roots,
    fallbackFile: app.xcodegen,
  });
  const files = run.filesUnder(directory);
  const bundle = files
    .map(({ file }) => APP_IN_ARCHIVE.exec(file)?.[0])
    .find((found) => found !== undefined);
  if (bundle !== undefined) {
    return {
      archived: { run, project, archive: directory, files, bundle },
      violations,
    };
  }
  return {
    violations:
      notStarted.length > 0 || violations.length > 0
        ? violations
        : [
            notChecked(
              app.xcodegen,
              `the archive of the scheme ${app.scheme} holds no app, so ` +
                `nothing in it was checked.`,
            ),
          ],
  };
}

export async function swiftBundleOver(run: BundleRun): Promise<Violation[]> {
  const project = await generateProject(run, BUNDLE, run.app.xcodegen);
  if (typeof project !== 'string') {
    return project;
  }
  const { archived, violations } = await archive(run, project);
  if (archived === undefined) {
    return violations;
  }
  const checked = await Promise.all([
    checkLibraries(archived),
    checkDebugModules(archived),
    checkPrivacyManifest(archived),
    checkEntitlements(archived),
  ]);
  return [...violations, ...checked.flat(), ...checkSize(archived)];
}
