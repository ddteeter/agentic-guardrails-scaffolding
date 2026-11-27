/**
 * `swift-settings` (GR-08): the strict compiler settings stay strict.
 *
 * Read from the manifest (`dump-package`), not from the text of
 * `Package.swift`, so a setting applied through a shared constant, a loop
 * or a helper function counts, and one that is only mentioned does not.
 * Every finding is against the package's `Package.swift` and names the
 * target.
 */

import { CONFIG_FILE_NAME } from '../config.js';
import type { Violation } from '../violation.js';
import type { ManifestTarget, PackageManifest } from './manifest.js';

/**
 * What every Swift target must carry unless the stack's `requiredSettings`
 * says otherwise: warnings as errors, strict memory safety and the five
 * upcoming features. (The language mode is checked on its own, because it
 * has a default.)
 */
export const DEFAULT_REQUIRED_SETTINGS: readonly string[] = [
  'treatAllWarnings(error)',
  'strictMemorySafety',
  'enableUpcomingFeature(ExistentialAny)',
  'enableUpcomingFeature(InternalImportsByDefault)',
  'enableUpcomingFeature(MemberImportVisibility)',
  'enableUpcomingFeature(NonisolatedNonsendingByDefault)',
  'enableUpcomingFeature(InferIsolatedConformances)',
];

/**
The target types that hold Swift source this stack compiles.
*/
const SWIFT_TARGET_TYPES: ReadonlySet<string> = new Set([
  'regular',
  'executable',
  'test',
  'macro',
]);

/**
The language mode the stack's contract asks for.
*/
const REQUIRED_MODE = 6;

function violation(rule: string, file: string, message: string): Violation {
  return {
    ruleId: `swift-settings/${rule}`,
    file,
    message,
    severity: 'error',
    fixable: false,
    tool: 'swift-settings',
  };
}

const MODE_SETTING = 'swiftLanguageMode(';

/**
 * The language mode a target builds in, and where that comes from: its own
 * `swiftLanguageMode`; else the newest of the modes the package declares
 * for all its targets (`swiftLanguageModes`), which is the one SwiftPM
 * builds in; else the default of the manifest's tools version. A mode that
 * cannot be read is `NaN`, which is at least no mode at all.
 */
function languageModeOf(
  target: ManifestTarget,
  { toolsMajor, languageModes }: PackageManifest,
): { mode: number; from: string } {
  const explicit = target.settings.find((setting) =>
    setting.startsWith(MODE_SETTING),
  );
  if (explicit !== undefined) {
    return {
      mode: Number(explicit.slice(MODE_SETTING.length, -1)),
      from: explicit,
    };
  }
  if (languageModes !== undefined) {
    return {
      mode: Math.max(...languageModes),
      from:
        `the newest of the package’s swiftLanguageModes, ` +
        languageModes.join(' '),
    };
  }
  return toolsMajor === undefined
    ? { mode: NaN, from: 'the manifest names no tools version' }
    : {
        mode: toolsMajor,
        from: `the default of swift-tools-version ${String(toolsMajor)}`,
      };
}

function languageModeViolation(
  target: ManifestTarget,
  manifest: PackageManifest,
  file: string,
): Violation[] {
  const { mode, from } = languageModeOf(target, manifest);
  if (mode >= REQUIRED_MODE) {
    return [];
  }
  const found = Number.isNaN(mode)
    ? 'an unknown Swift language mode'
    : `Swift language mode ${String(mode)}`;
  return [
    violation(
      'language-mode',
      file,
      `target ${target.name} builds in ${found} (${from}). The stack’s ` +
        `contract is Swift ${String(REQUIRED_MODE)}: set ` +
        `.swiftLanguageMode(.v${String(REQUIRED_MODE)}) on the target in ` +
        `Package.swift.`,
    ),
  ];
}

/**
A setting that turns an error back into a warning.
*/
function isDowngrade(setting: string): boolean {
  return (
    setting === 'treatAllWarnings(warning)' ||
    (setting.startsWith('treatWarning(') && setting.endsWith(', warning)'))
  );
}

/**
 * What `manifest`'s Swift targets are short of: the language mode, each
 * setting of `required` a target lacks, and each downgrade it carries.
 */
export function settingsViolations(
  manifest: PackageManifest,
  manifestFile: string,
  required: readonly string[],
): Violation[] {
  const targets = manifest.targets.filter((target) =>
    SWIFT_TARGET_TYPES.has(target.type),
  );
  return targets.flatMap((target) => [
    ...languageModeViolation(target, manifest, manifestFile),
    ...required
      .filter((setting) => !target.settings.includes(setting))
      .map((setting) =>
        violation(
          'missing',
          manifestFile,
          `target ${target.name} lacks the setting ${setting}, which ` +
            `every Swift target of this stack must carry. Add it to the ` +
            `target’s swiftSettings in Package.swift; what the stack ` +
            `requires is its "requiredSettings" in ${CONFIG_FILE_NAME}, ` +
            `and changing that is the owner’s decision.`,
        ),
      ),
    ...target.settings
      .filter((setting) => isDowngrade(setting))
      .map((setting) =>
        violation(
          'downgrade',
          manifestFile,
          `target ${target.name} sets ${setting}, which turns a ` +
            `diagnostic the stack treats as an error back into a ` +
            `warning. Remove it and fix what it was hiding.`,
        ),
      ),
  ]);
}
