/**
 * `swift-settings` and `spm-lock` (GR-08): what each makes of the manifest
 * recorded from `swift package dump-package`, and of the `Package.resolved`
 * recorded from `swift package resolve`.
 */

import { describe, expect, it } from 'vitest';

import type { Allowance } from '../../src/packs/pack.js';
import {
  type PackageManifest,
  parseDumpPackage,
} from '../../src/swift-pack/manifest.js';
import {
  manifestLockViolations,
  resolvedLockViolations,
} from '../../src/swift-pack/spm-lock.js';
import {
  DEFAULT_REQUIRED_SETTINGS,
  settingsViolations,
} from '../../src/swift-pack/swift-settings.js';
import type { Violation } from '../../src/violation.js';
import { readRecording } from '../swift-tools/recording.js';
import { RESOLVED_FILE } from '../swift-tools/scenarios.js';

const MANIFEST = 'ios/Package.swift';
const RESOLVED = 'ios/Package.resolved';

function rich(): PackageManifest {
  const manifest = parseDumpPackage(
    readRecording('dump-package-rich', '/repo/ios').stdout,
  );
  if (manifest === undefined) {
    throw new Error('the recorded manifest did not parse');
  }
  return manifest;
}

/**
A manifest of one target. `tools` is the tools major; `'none'` for no version.
*/
/**
A package of one target that declares `languageModes` for all its targets.
*/
function declaring(
  languageModes: number[],
  settings: string[] = [],
): PackageManifest {
  return { ...target(settings, 'regular', 6), languageModes };
}

function target(
  settings: string[],
  type = 'regular',
  tools: number | 'none' = 6,
): PackageManifest {
  return {
    name: 'P',
    toolsMajor: tools === 'none' ? undefined : tools,
    remote: [],
    local: [],
    products: [],
    targets: [{ name: 'T', type, dependencies: [], plugins: [], settings }],
  };
}

function downgrades(settings: string[]): number {
  return settingsViolations(target(settings), MANIFEST, []).length;
}

function said(violations: readonly Violation[]): string[] {
  return violations.map(({ ruleId, message }) => `${ruleId}: ${message}`);
}

describe('settingsViolations', () => {
  it('names the plan’s strict set as the default requirement', () => {
    expect(DEFAULT_REQUIRED_SETTINGS).toStrictEqual([
      'treatAllWarnings(error)',
      'strictMemorySafety',
      'enableUpcomingFeature(ExistentialAny)',
      'enableUpcomingFeature(InternalImportsByDefault)',
      'enableUpcomingFeature(MemberImportVisibility)',
      'enableUpcomingFeature(NonisolatedNonsendingByDefault)',
      'enableUpcomingFeature(InferIsolatedConformances)',
    ]);
  });

  it('passes the recorded strict targets, and reports the others', () => {
    const violations = settingsViolations(
      rich(),
      MANIFEST,
      DEFAULT_REQUIRED_SETTINGS,
    );
    expect(
      violations.every(
        (violation) =>
          violation.file === MANIFEST &&
          violation.line === undefined &&
          violation.severity === 'error' &&
          !violation.fixable &&
          violation.tool === 'swift-settings',
      ),
    ).toBe(true);
    expect(
      violations.map(({ ruleId, message }) => [
        ruleId,
        message.split(' ', 2)[1],
      ]),
    ).toStrictEqual([
      ['swift-settings/language-mode', 'Loose'],
      ...DEFAULT_REQUIRED_SETTINGS.map(() => [
        'swift-settings/missing',
        'Loose',
      ]),
      ['swift-settings/downgrade', 'Loose'],
      ...DEFAULT_REQUIRED_SETTINGS.map(() => [
        'swift-settings/missing',
        'Plain',
      ]),
    ]);
  });

  it('says what is wrong, in full', () => {
    expect(
      said(
        settingsViolations(
          target(['swiftLanguageMode(5)', 'treatAllWarnings(warning)']),
          MANIFEST,
          ['strictMemorySafety'],
        ),
      ),
    ).toStrictEqual([
      'swift-settings/language-mode: target T builds in Swift language mode ' +
        '5 (swiftLanguageMode(5)). The stack’s contract is Swift 6: set ' +
        '.swiftLanguageMode(.v6) on the target in Package.swift.',
      'swift-settings/missing: target T lacks the setting ' +
        'strictMemorySafety, which every Swift target of this stack must ' +
        'carry. Add it to the target’s swiftSettings in Package.swift; ' +
        'what the stack requires is its "requiredSettings" in ' +
        'guardrails.config.json, and changing that is the owner’s decision.',
      'swift-settings/downgrade: target T sets treatAllWarnings(warning), ' +
        'which turns a diagnostic the stack treats as an error back into a ' +
        'warning. Remove it and fix what it was hiding.',
    ]);
  });

  it('reads the language mode from the package’s own list before the tools version', () => {
    // `swiftLanguageModes: [.v5]` on the package drops every target that
    // sets no mode of its own to Swift 5, whatever the tools version says.
    expect(
      said(settingsViolations(declaring([5]), MANIFEST, [])),
    ).toStrictEqual([
      'swift-settings/language-mode: target T builds in Swift language mode ' +
        '5 (the newest of the package’s swiftLanguageModes, 5). The ' +
        'stack’s contract is Swift 6: set .swiftLanguageMode(.v6) on the ' +
        'target in Package.swift.',
    ]);
    expect(
      said(settingsViolations(declaring([4, 5]), MANIFEST, [])),
    ).toStrictEqual([
      'swift-settings/language-mode: target T builds in Swift language mode ' +
        '5 (the newest of the package’s swiftLanguageModes, 4 5). The ' +
        'stack’s contract is Swift 6: set .swiftLanguageMode(.v6) on the ' +
        'target in Package.swift.',
    ]);
    // SwiftPM builds in the newest mode of the list.
    expect(
      said(settingsViolations(declaring([5, 6]), MANIFEST, [])),
    ).toStrictEqual([]);
    // A target's own mode stands over the package's.
    expect(
      said(
        settingsViolations(
          declaring([5], ['swiftLanguageMode(6)']),
          MANIFEST,
          [],
        ),
      ),
    ).toStrictEqual([]);
    // A mode that cannot be read is no mode at all.
    expect(
      said(settingsViolations(declaring([6, NaN]), MANIFEST, [])),
    ).toHaveLength(1);
  });

  it('reads the language mode from the tools version when the target sets none', () => {
    expect(
      said(settingsViolations(target([], 'regular', 6), MANIFEST, [])),
    ).toStrictEqual([]);
    expect(
      said(settingsViolations(target([], 'regular', 5), MANIFEST, [])),
    ).toStrictEqual([
      'swift-settings/language-mode: target T builds in Swift language mode ' +
        '5 (the default of swift-tools-version 5). The stack’s contract is ' +
        'Swift 6: set .swiftLanguageMode(.v6) on the target in Package.swift.',
    ]);
    expect(
      said(settingsViolations(target([], 'regular', 'none'), MANIFEST, [])),
    ).toStrictEqual([
      'swift-settings/language-mode: target T builds in an unknown Swift ' +
        'language mode (the manifest names no tools version). The stack’s ' +
        'contract is Swift 6: set .swiftLanguageMode(.v6) on the target in ' +
        'Package.swift.',
    ]);
  });

  it('lets an explicit mode override the tools version, either way', () => {
    expect(
      settingsViolations(
        target(['swiftLanguageMode(6)'], 'regular', 5),
        MANIFEST,
        [],
      ),
    ).toStrictEqual([]);
    expect(
      settingsViolations(
        target(['swiftLanguageMode(7)'], 'regular', 5),
        MANIFEST,
        [],
      ),
    ).toStrictEqual([]);
    expect(
      settingsViolations(
        target(['swiftLanguageMode(4.2)'], 'regular', 6),
        MANIFEST,
        [],
      ),
    ).toHaveLength(1);
    expect(
      said(
        settingsViolations(
          target(['swiftLanguageMode(next)'], 'regular', 6),
          MANIFEST,
          [],
        ),
      ),
    ).toStrictEqual([
      'swift-settings/language-mode: target T builds in an unknown Swift ' +
        'language mode (swiftLanguageMode(next)). The stack’s contract is ' +
        'Swift 6: set .swiftLanguageMode(.v6) on the target in Package.swift.',
    ]);
  });

  it.each(['regular', 'executable', 'test', 'macro'])(
    'holds a %s target',
    (type) => {
      expect(
        settingsViolations(target([], type), MANIFEST, ['strictMemorySafety']),
      ).toHaveLength(1);
    },
  );

  it.each(['plugin', 'binary', 'system'])(
    'does not hold a %s target',
    (type) => {
      expect(
        settingsViolations(target([], type, 5), MANIFEST, [
          'strictMemorySafety',
        ]),
      ).toStrictEqual([]);
    },
  );

  it('calls only a downgrade to a warning a downgrade', () => {
    expect(downgrades(['treatWarning(Deprecated, warning)'])).toBe(1);
    expect(downgrades(['treatAllWarnings(warning)'])).toBe(1);
    expect(downgrades(['treatWarning(Deprecated, error)'])).toBe(0);
    expect(downgrades(['treatAllWarnings(error)'])).toBe(0);
    expect(downgrades(['define(warning)'])).toBe(0);
    expect(downgrades(['mytreatAllWarnings(warning)'])).toBe(0);
  });
});

const TAGGED: Allowance = { identity: 'swift-tagged', version: '0.10.0' };

function lock(
  manifest: PackageManifest,
  allowlist: readonly Allowance[] = [],
  arePluginsAllowed = false,
): string[] {
  return said(
    manifestLockViolations(manifest, {
      manifestFile: MANIFEST,
      allowlist,
      arePluginsAllowed,
    }),
  );
}

function remote(
  identity: string,
  kind: PackageManifest['remote'][number]['requirement']['kind'],
  text: string,
): PackageManifest {
  return {
    name: 'P',
    toolsMajor: 6,
    remote: [
      { identity, url: `https://x/${identity}`, requirement: { kind, text } },
    ],
    local: [],
    products: [],
    targets: [],
  };
}

describe('manifestLockViolations', () => {
  it('judges every dependency, target and setting of the recorded manifest', () => {
    const violations = manifestLockViolations(rich(), {
      manifestFile: MANIFEST,
      allowlist: [TAGGED],
      arePluginsAllowed: false,
    });
    expect(
      violations.every(
        (violation) =>
          violation.file === MANIFEST &&
          violation.severity === 'error' &&
          !violation.fixable &&
          violation.tool === 'spm-lock',
      ),
    ).toBe(true);
    expect(
      violations.map(({ ruleId, message }) => [
        ruleId,
        message.split(' ', 1)[0],
      ]),
    ).toStrictEqual([
      ['spm-lock/not-exact', 'swift-numerics'],
      ['spm-lock/not-allowlisted', 'swift-numerics'],
      ['spm-lock/branch-pin', 'swift-atomics'],
      ['spm-lock/not-allowlisted', 'swift-atomics'],
      ['spm-lock/revision-pin', 'swift-log'],
      ['spm-lock/not-allowlisted', 'swift-log'],
      ['spm-lock/plugin', 'target'],
      ['spm-lock/unsafe-flags', 'target'],
      ['spm-lock/binary-target', 'target'],
      ['spm-lock/plugin', 'target'],
    ]);
  });

  it('says what is wrong with a requirement, in full', () => {
    expect(
      lock(remote('a', 'range', '1.0.0 ..< 2.0.0'), [
        { identity: 'a', version: '1.2.0' },
      ]),
    ).toStrictEqual([
      'spm-lock/not-exact: a is required as a range (1.0.0 ..< 2.0.0). ' +
        'Every Swift dependency of this stack is pinned to one exact ' +
        'version: require it with `exact:`, at the version on the ' +
        'stack’s allowlist.',
    ]);
    expect(
      lock(remote('a', 'branch', 'main'), [
        { identity: 'a', version: '1.2.0' },
      ]),
    ).toStrictEqual([
      'spm-lock/branch-pin: a is required at the branch main, which moves. ' +
        'Every Swift dependency of this stack is pinned to one exact ' +
        'version: require it with `exact:`, at the version on the ' +
        'stack’s allowlist.',
    ]);
    expect(
      lock(remote('a', 'revision', 'abc'), [
        { identity: 'a', version: '1.2.0' },
      ]),
    ).toStrictEqual([
      'spm-lock/revision-pin: a is required at the revision abc, which no ' +
        'version names. Every Swift dependency of this stack is pinned to ' +
        'one exact version: require it with `exact:`, at the version on ' +
        'the stack’s allowlist.',
    ]);
    expect(
      lock(remote('a', 'unknown', ''), [{ identity: 'a', version: '1.2.0' }]),
    ).toStrictEqual([
      'spm-lock/not-exact: a is required in a way this version of ' +
        'guardrails does not read. Every Swift dependency of this stack ' +
        'is pinned to one exact version: require it with `exact:`, at ' +
        'the version on the stack’s allowlist.',
    ]);
  });

  it('holds an exact requirement to the allowlist', () => {
    expect(
      lock(remote('a', 'exact', '1.2.0'), [
        { identity: 'a', version: '1.2.0' },
      ]),
    ).toStrictEqual([]);
    expect(
      lock(remote('a', 'exact', '1.2.0'), [
        { identity: 'b', version: '1.2.0' },
      ]),
    ).toStrictEqual([
      'spm-lock/not-allowlisted: a is not on the stack’s dependency ' +
        'allowlist. Which third-party packages this stack may use is the ' +
        'owner’s decision ("allowlist" in guardrails.config.json): ask, do ' +
        'not add the entry yourself.',
    ]);
    expect(
      lock(remote('a', 'exact', '1.3.0'), [
        { identity: 'a', version: '1.2.0' },
      ]),
    ).toStrictEqual([
      'spm-lock/version-mismatch: a is required at 1.3.0, and the stack’s ' +
        'allowlist approves 1.2.0. Require the approved version, or ask ' +
        'the owner to move the allowlist entry in a change of its own.',
    ]);
  });

  it('compares identities without regard to case', () => {
    expect(
      lock(remote('Swift-Tagged', 'exact', '0.10.0'), [TAGGED]),
    ).toStrictEqual([]);
    expect(
      lock(remote('swift-tagged', 'exact', '0.10.0'), [
        { identity: 'Swift-Tagged', version: '0.10.0' },
      ]),
    ).toStrictEqual([]);
  });

  it('does not report a version mismatch for a requirement that is not exact', () => {
    expect(
      lock(remote('a', 'branch', 'main'), [
        { identity: 'a', version: '1.2.0' },
      ]),
    ).toHaveLength(1);
  });

  it('allows plugins only where the stack says so', () => {
    const plugins: PackageManifest = {
      name: 'P',
      toolsMajor: 6,
      remote: [],
      local: [],
      products: [],
      targets: [
        {
          name: 'A',
          type: 'regular',
          dependencies: [],
          plugins: ['Gen', 'Lint'],
          settings: [],
        },
        {
          name: 'Gen',
          type: 'plugin',
          dependencies: [],
          plugins: [],
          settings: [],
        },
      ],
    };
    expect(lock(plugins, [], true)).toStrictEqual([]);
    expect(lock(plugins)).toStrictEqual([
      'spm-lock/plugin: target A uses the plugin Gen. A plugin runs code ' +
        'at build time, so this stack allows them only in the package ' +
        'directories its "allowPluginsIn" names; that list is the ' +
        'owner’s decision.',
      'spm-lock/plugin: target A uses the plugin Lint. A plugin runs code ' +
        'at build time, so this stack allows them only in the package ' +
        'directories its "allowPluginsIn" names; that list is the ' +
        'owner’s decision.',
      'spm-lock/plugin: target Gen is a plugin. A plugin runs code at ' +
        'build time, so this stack allows them only in the package ' +
        'directories its "allowPluginsIn" names; that list is the ' +
        'owner’s decision.',
    ]);
  });

  it('reports a binary target and unsafe flags wherever the package is', () => {
    const risky: PackageManifest = {
      name: 'P',
      toolsMajor: 6,
      remote: [],
      local: [],
      products: [],
      targets: [
        {
          name: 'A',
          type: 'regular',
          dependencies: [],
          plugins: [],
          settings: [
            'unsafeFlags(-Onone -suppress-warnings)',
            'define(unsafeFlags(x))',
            'linker.unsafeFlags(-Xlinker -undefined)',
            'c.unsafeFlags(-w)',
            'notunsafeFlags(x)',
          ],
        },
        {
          name: 'Blob',
          type: 'binary',
          dependencies: [],
          plugins: [],
          settings: [],
        },
      ],
    };
    expect(lock(risky, [], true)).toStrictEqual([
      'spm-lock/unsafe-flags: target A sets unsafeFlags(-Onone ' +
        '-suppress-warnings), which hands the build flags no gate reads. ' +
        'Remove it.',
      'spm-lock/unsafe-flags: target A sets linker.unsafeFlags(-Xlinker ' +
        '-undefined), which hands the build flags no gate reads. Remove it.',
      'spm-lock/unsafe-flags: target A sets c.unsafeFlags(-w), which hands ' +
        'the build flags no gate reads. Remove it.',
      'spm-lock/binary-target: target Blob is a binary target: code this ' +
        'repository cannot read, build or audit. Depend on the source ' +
        'package instead, or ask the owner.',
    ]);
  });
});

function resolved(
  text: string | undefined,
  allowlist: readonly Allowance[],
  hasRemoteDependencies = true,
): string[] {
  return resolvedLockViolations(text, {
    resolvedFile: RESOLVED,
    manifestFile: MANIFEST,
    allowlist,
    hasRemoteDependencies,
  }).map(({ ruleId, file, message }) => `${ruleId} ${file}: ${message}`);
}

function pins(...entries: unknown[]): string {
  return JSON.stringify({ pins: entries, version: 3 });
}

describe('resolvedLockViolations', () => {
  it('passes the recorded lockfile when its pin is on the allowlist at that version', () => {
    expect(resolved(RESOLVED_FILE, [TAGGED])).toStrictEqual([]);
  });

  it('reports a pin that is not on the allowlist, or is at another version', () => {
    expect(resolved(RESOLVED_FILE, [])).toStrictEqual([
      `spm-lock/not-allowlisted ${RESOLVED}: swift-tagged is pinned at ` +
        '0.10.0 and is not on the stack’s dependency allowlist. A package ' +
        'that arrives through another one needs an entry too, with "via" ' +
        'naming the allowlisted package that brings it. The list is the ' +
        'owner’s decision: ask, do not add the entry yourself.',
    ]);
    expect(
      resolved(RESOLVED_FILE, [{ identity: 'swift-tagged', version: '0.9.0' }]),
    ).toStrictEqual([
      `spm-lock/version-mismatch ${RESOLVED}: swift-tagged is pinned at ` +
        '0.10.0, and the stack’s allowlist approves 0.9.0. Resolve to the ' +
        'approved version, or ask the owner to move the allowlist entry in ' +
        'a change of its own.',
    ]);
  });

  it('allows a transitive pin through an allowlisted parent, and not through another', () => {
    const lockfile = pins(
      { identity: 'parent', state: { version: '2.0.0' } },
      { identity: 'child', state: { version: '1.0.0' } },
    );
    const parent = { identity: 'parent', version: '2.0.0' };
    expect(
      resolved(lockfile, [
        parent,
        { identity: 'child', version: '1.0.0', via: 'Parent' },
      ]),
    ).toStrictEqual([]);
    expect(
      resolved(lockfile, [
        parent,
        { identity: 'child', version: '1.0.0', via: 'stranger' },
      ]).map((line) => line.split(':', 1)[0]),
    ).toStrictEqual([`spm-lock/not-allowlisted ${RESOLVED}`]);
  });

  it('reports a pin with no version: a branch or a revision', () => {
    expect(
      resolved(
        pins(
          { identity: 'a', state: { branch: 'main', revision: 'abc' } },
          { identity: 'b', state: { revision: 'def' } },
          { identity: 'c' },
        ),
        [
          { identity: 'a', version: '1.0.0' },
          { identity: 'b', version: '1.0.0' },
          { identity: 'c', version: '1.0.0' },
        ],
      ),
    ).toStrictEqual(
      ['a', 'b', 'c'].map(
        (identity) =>
          `spm-lock/unversioned-pin ${RESOLVED}: ${identity} is pinned to ` +
          'a branch or a revision, not to a version. Require it with ' +
          '`exact:` in Package.swift and resolve again.',
      ),
    );
  });

  it('skips a pin with no identity', () => {
    expect(
      resolved(pins({ state: { version: '1.0.0' } }, 3), []),
    ).toStrictEqual([]);
  });

  it('reports a package with remote dependencies and no lockfile, against its manifest', () => {
    expect(resolved(undefined, [TAGGED])).toStrictEqual([
      `spm-lock/unresolved ${MANIFEST}: this package has remote ` +
        'dependencies and no Package.resolved beside it, so nothing pins ' +
        'what they resolve to. Run `swift package resolve` and commit the ' +
        'file.',
    ]);
    expect(resolved(undefined, [TAGGED], false)).toStrictEqual([]);
  });

  it('reports a lockfile it cannot read', () => {
    for (const text of ['', 'nope', '[]', '{}', '{"pins":3}']) {
      expect(resolved(text, [TAGGED], false)).toStrictEqual([
        `spm-lock/unreadable-lockfile ${RESOLVED}: Package.resolved is ` +
          'not a pins file this version of guardrails reads, so its pins ' +
          'were NOT checked. Run `swift package resolve` to rewrite it.',
      ]);
    }
  });

  it('passes a lockfile with no pins, whatever the manifest requires', () => {
    expect(resolved(pins(), [])).toStrictEqual([]);
  });
});
