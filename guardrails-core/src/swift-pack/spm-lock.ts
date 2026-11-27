/**
 * `spm-lock` (GR-08): the supply-chain gate for a Swift stack. Every remote
 * package is on the stack's allowlist at one exact version, in the manifest
 * and in `Package.resolved`; nothing is pinned to a branch or a revision;
 * and the three ways a package can bring in code no gate reads (a binary
 * target, a build plugin, `unsafeFlags`) are refused.
 *
 * guardrails-core ships no allowlist. Which packages a stack may use is its
 * owner's decision, and every message here says so, because the cheapest
 * green fix of each finding is to add the entry.
 */

import { CONFIG_FILE_NAME } from '../config.js';
import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { Allowance } from '../packs/pack.js';
import type { Violation } from '../violation.js';
import type {
  ManifestTarget,
  PackageManifest,
  RemoteDependency,
} from './manifest.js';

function violation(rule: string, file: string, message: string): Violation {
  return {
    ruleId: `spm-lock/${rule}`,
    file,
    message,
    severity: 'error',
    fixable: false,
    tool: 'spm-lock',
  };
}

/**
SwiftPM compares package identities without regard to case.
*/
function isSameIdentity(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * The entry that approves `identity`, if one does: an entry for it whose
 * `via` parent, when it names one, is on the list too.
 */
function allowanceOf(
  identity: string,
  allowlist: readonly Allowance[],
): Allowance | undefined {
  return allowlist.find(
    (entry) =>
      isSameIdentity(entry.identity, identity) &&
      (entry.via === undefined ||
        allowlist.some((parent) =>
          isSameIdentity(parent.identity, entry.via ?? ''),
        )),
  );
}

const EXACT_ONLY =
  'Every Swift dependency of this stack is pinned to one exact version: ' +
  'require it with `exact:`, at the version on the stack’s allowlist.';

function requirementViolation(
  dependency: RemoteDependency,
  file: string,
): Violation[] {
  const { kind, text } = dependency.requirement;
  const name = dependency.identity;
  switch (kind) {
    case 'exact': {
      return [];
    }
    case 'branch': {
      return [
        violation(
          'branch-pin',
          file,
          `${name} is required at the branch ${text}, which moves. ${EXACT_ONLY}`,
        ),
      ];
    }
    case 'revision': {
      return [
        violation(
          'revision-pin',
          file,
          `${name} is required at the revision ${text}, which no version ` +
            `names. ${EXACT_ONLY}`,
        ),
      ];
    }
    case 'range': {
      return [
        violation(
          'not-exact',
          file,
          `${name} is required as a range (${text}). ${EXACT_ONLY}`,
        ),
      ];
    }
    case 'unknown': {
      return [
        violation(
          'not-exact',
          file,
          `${name} is required in a way this version of guardrails does ` +
            `not read. ${EXACT_ONLY}`,
        ),
      ];
    }
  }
}

function allowlistViolation(
  dependency: RemoteDependency,
  allowlist: readonly Allowance[],
  file: string,
): Violation[] {
  const allowance = allowanceOf(dependency.identity, allowlist);
  if (allowance === undefined) {
    return [
      violation(
        'not-allowlisted',
        file,
        `${dependency.identity} is not on the stack’s dependency ` +
          `allowlist. Which third-party packages this stack may use is the ` +
          `owner’s decision ("allowlist" in ${CONFIG_FILE_NAME}): ask, do ` +
          `not add the entry yourself.`,
      ),
    ];
  }
  const { kind, text } = dependency.requirement;
  return kind === 'exact' && text !== allowance.version
    ? [
        violation(
          'version-mismatch',
          file,
          `${dependency.identity} is required at ${text}, and the stack’s ` +
            `allowlist approves ${allowance.version}. Require the approved ` +
            `version, or ask the owner to move the allowlist entry in a ` +
            `change of its own.`,
        ),
      ]
    : [];
}

const PLUGINS_RUN_CODE =
  'A plugin runs code at build time, so this stack allows them only in ' +
  'the package directories its "allowPluginsIn" names; that list is the ' +
  'owner’s decision.';

/**
`unsafeFlags(…)`, Swift's own or another tool's (`linker.unsafeFlags(…)`).
*/
const UNSAFE_FLAGS = /^(?:\w+\.)?unsafeFlags\(/;

function targetViolations(
  target: ManifestTarget,
  file: string,
  arePluginsAllowed: boolean,
): Violation[] {
  const used = arePluginsAllowed
    ? []
    : target.plugins.map((plugin) =>
        violation(
          'plugin',
          file,
          `target ${target.name} uses the plugin ${plugin}. ${PLUGINS_RUN_CODE}`,
        ),
      );
  const flags = target.settings
    .filter((setting) => UNSAFE_FLAGS.test(setting))
    .map((setting) =>
      violation(
        'unsafe-flags',
        file,
        `target ${target.name} sets ${setting}, which hands the build ` +
          `flags no gate reads. Remove it.`,
      ),
    );
  const binary =
    target.type === 'binary'
      ? [
          violation(
            'binary-target',
            file,
            `target ${target.name} is a binary target: code this ` +
              `repository cannot read, build or audit. Depend on the ` +
              `source package instead, or ask the owner.`,
          ),
        ]
      : [];
  const plugin =
    !arePluginsAllowed && target.type === 'plugin'
      ? [
          violation(
            'plugin',
            file,
            `target ${target.name} is a plugin. ${PLUGINS_RUN_CODE}`,
          ),
        ]
      : [];
  return [...used, ...flags, ...binary, ...plugin];
}

export interface ManifestLockScope {
  /**
  The package's `Package.swift`, repo-relative.
  */
  manifestFile: string;
  allowlist: readonly Allowance[];
  /**
  Is the package in a directory the stack's `allowPluginsIn` names?
  */
  arePluginsAllowed: boolean;
}

/**
What a manifest declares that the stack does not allow.
*/
export function manifestLockViolations(
  manifest: PackageManifest,
  scope: ManifestLockScope,
): Violation[] {
  return [
    ...manifest.remote.flatMap((dependency) => [
      ...requirementViolation(dependency, scope.manifestFile),
      ...allowlistViolation(dependency, scope.allowlist, scope.manifestFile),
    ]),
    ...manifest.targets.flatMap((target) =>
      targetViolations(target, scope.manifestFile, scope.arePluginsAllowed),
    ),
  ];
}

export interface ResolvedLockScope {
  /**
  The package's `Package.resolved`, repo-relative.
  */
  resolvedFile: string;
  manifestFile: string;
  allowlist: readonly Allowance[];
  /**
  Does the manifest declare a remote dependency?
  */
  hasRemoteDependencies: boolean;
}

function pinViolation(
  pin: unknown,
  scope: ResolvedLockScope,
): Violation | undefined {
  if (!isRecord(pin) || typeof pin.identity !== 'string') {
    return undefined;
  }
  const { identity } = pin;
  const version = isRecord(pin.state) ? pin.state.version : undefined;
  if (typeof version !== 'string') {
    return violation(
      'unversioned-pin',
      scope.resolvedFile,
      `${identity} is pinned to a branch or a revision, not to a version. ` +
        `Require it with \`exact:\` in Package.swift and resolve again.`,
    );
  }
  const allowance = allowanceOf(identity, scope.allowlist);
  if (allowance === undefined) {
    return violation(
      'not-allowlisted',
      scope.resolvedFile,
      `${identity} is pinned at ${version} and is not on the stack’s ` +
        `dependency allowlist. A package that arrives through another one ` +
        `needs an entry too, with "via" naming the allowlisted package that ` +
        `brings it. The list is the owner’s decision: ask, do not add the ` +
        `entry yourself.`,
    );
  }
  return version === allowance.version
    ? undefined
    : violation(
        'version-mismatch',
        scope.resolvedFile,
        `${identity} is pinned at ${version}, and the stack’s allowlist ` +
          `approves ${allowance.version}. Resolve to the approved version, ` +
          `or ask the owner to move the allowlist entry in a change of its ` +
          `own.`,
      );
}

/**
 * What a package's `Package.resolved` pins that the stack does not allow.
 * `text` is the file's content, or `undefined` when the package has none.
 */
export function resolvedLockViolations(
  text: string | undefined,
  scope: ResolvedLockScope,
): Violation[] {
  if (text === undefined) {
    return scope.hasRemoteDependencies
      ? [
          violation(
            'unresolved',
            scope.manifestFile,
            'this package has remote dependencies and no Package.resolved ' +
              'beside it, so nothing pins what they resolve to. Run `swift ' +
              'package resolve` and commit the file.',
          ),
        ]
      : [];
  }
  const { parsed } = parseJsonText(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.pins)) {
    return [
      violation(
        'unreadable-lockfile',
        scope.resolvedFile,
        'Package.resolved is not a pins file this version of guardrails ' +
          'reads, so its pins were NOT checked. Run `swift package resolve` ' +
          'to rewrite it.',
      ),
    ];
  }
  return parsed.pins.flatMap((pin: unknown) => {
    const found = pinViolation(pin, scope);
    return found === undefined ? [] : [found];
  });
}
