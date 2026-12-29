/**
The pure core of `guardrails init`: decides what to do with each file
guardrails wants to scaffold, without ever touching a filesystem.

`detect()` reads the world and `applyScaffold()` (a later piece) writes to
it; this module sits between them and does neither. Both the desired
content and the on-disk content are handed in as plain data, which is what
lets the whole decision table (spec §6.4) be proven by fast unit tests
instead of filesystem integration tests -- this repo gates mutation testing
at zero tolerance on changed production files, and `init` is exactly the
string-and-path-heavy shape that produces hundreds of mutants. If a rule in
here ever needs to read a file, that need belongs in `detect()` instead.
*/
import {
  silentlySkippedAnalyzers,
  silentSkipWarning,
} from '../verify/index.js';
import { CONFIG_FILE_NAME } from '../config.js';
import { effectiveAnalyzers, type RepoFacts } from './detect.js';
import { foreignHooksPath, foreignHooksPathWarning } from './hooks-path.js';
import { isSharedPath } from './merge.js';
import { modificationOf, type ScaffoldManifest } from './manifest.js';

export type FileClass = 'owned' | 'shared' | 'seed-once';

export type ActionKind =
  | 'create' // absent -> write it
  | 'update' // owned, matches its recorded checksum -> rewrite
  | 'drift' // owned, edited by the consumer -> leave alone, report
  | 'merge' // shared -> merge guardrails' entries into their file
  | 'unchanged'; // already correct, nothing to do

export interface PlannedAction {
  readonly path: string; // repo-relative, POSIX separators
  readonly fileClass: FileClass;
  readonly kind: ActionKind;
  readonly reason: string; // one line, shown by --plan
}

export interface ScaffoldDecisions {
  readonly analyzers: Readonly<Record<string, 'off' | 'auto' | 'required'>>;
  readonly enforcement: 'warn' | 'block';
  readonly distribution: 'solo' | 'team';
  readonly shouldForce: boolean;
}

export interface ScaffoldPlan {
  readonly actions: readonly PlannedAction[];
  readonly warnings: readonly string[];
}

export interface PlanInput {
  readonly facts: RepoFacts;
  readonly decisions: ScaffoldDecisions;
  /**
  Repo-relative path -> the content init would write.
  */
  readonly desired: Readonly<Record<string, string>>;
  /**
  Repo-relative path -> the content on disk, `undefined` or absent when the
  file is missing.
  */
  readonly current: Readonly<Record<string, string | undefined>>;
  /**
  Recorded checksum -> fingerprint, for manifests written before fingerprints
  were (see `modificationOf`). Defaults to none.
  */
  readonly legacyFingerprints?: Readonly<Record<string, string>>;
}

/**
Paths guardrails seeds once and never rewrites again -- spec §6.4 SEED-ONCE.
`guardrails.config.json` holds the consumer's policy and their sanctioned
suppressions; losing it would be the worst thing this command could do, so
it is never overwritten, not even with `--force`.
*/
const SEED_ONCE_PATHS: ReadonlySet<string> = new Set([
  'guardrails.config.json',
  '.dependency-cruiser.cjs',
  'stryker.conf.json',
  'knip.json',
  '.fallowrc.jsonc',
  // The macOS CI job's Xcode and Swift tool pins (#393): the adopter moves
  // them with the stack's `tools`.
  '.github/guardrails/swift-ci-setup.sh',
]);

/**
Seeded once wherever it sits: a Swift root's SwiftLint config (GR-11),
which lives under the root rather than at a path known in advance.
*/
function isSeedOnceByName(path: string): boolean {
  return path.slice(path.lastIndexOf('/') + 1) === '.swiftlint.yml';
}

/**
Paths where init merges only its own entries, leaving the rest of the file
untouched -- spec §6.4 SHARED. The consumer is expected to own these files,
so they never produce `drift`. `isSharedPath` (from `merge.ts`) is the
single source of truth for this set: a path is shared precisely because a
merger there knows how to touch only guardrails' own part of it, so
classification and merging are read off the same table instead of two
lists that could drift apart.
*/
export function classifyFile(path: string): FileClass {
  if (SEED_ONCE_PATHS.has(path) || isSeedOnceByName(path)) {
    return 'seed-once';
  }
  if (isSharedPath(path)) {
    return 'shared';
  }
  return 'owned';
}

interface FileDecision {
  readonly kind: ActionKind;
  readonly reason: string;
  /**
  Set only for `drift`: the warning text a consumer must see.
  */
  readonly warning?: string;
}

/**
OWNED: unmodified -> rewritten on upgrade; modified -> left alone and
reported as drift; `--force` overwrites. Identical-to-desired is checked
before the manifest checksum so a file that happens to already be correct
never reports drift or update, regardless of manifest state.
*/
function decideOwned(
  path: string,
  desiredContent: string,
  currentContent: string | undefined,
  manifest: ScaffoldManifest | undefined,
  legacyFingerprints: Readonly<Record<string, string>>,
  shouldForce: boolean,
): FileDecision {
  if (currentContent === undefined) {
    return {
      kind: 'create',
      reason: `${path} does not exist yet; creating it`,
    };
  }
  if (currentContent === desiredContent) {
    return {
      kind: 'unchanged',
      reason: `${path} already matches the current template`,
    };
  }
  const modification = modificationOf(
    path,
    currentContent,
    manifest,
    legacyFingerprints,
  );
  if (modification === 'unmodified') {
    return {
      kind: 'update',
      reason: `${path} is unmodified since it was scaffolded; upgrading it`,
    };
  }
  if (modification === 'reformatted') {
    return {
      kind: 'update',
      reason: `${path} was only reformatted since it was scaffolded; upgrading it`,
    };
  }
  if (shouldForce) {
    return {
      kind: 'update',
      reason: `${path} was edited, but --force overwrites it`,
    };
  }
  return {
    kind: 'drift',
    reason: `${path} was edited after scaffolding; leaving it alone`,
    warning: `${path} has drifted from what guardrails scaffolded and was left alone (rerun with --force to overwrite)`,
  };
}

/**
`package.json` gets its own reason text because `mergePackageJsonScripts`
re-serialises the whole file via `JSON.stringify` whenever anything
actually changed (see `merge.ts`'s `mergePackageJsonScripts`) -- a
consumer whose formatter disagrees with ours (4-space, tabs) needs `--plan`
to say a merge here can change formatting, not just add guardrails'
entries, or the reformat reads as `--plan` lying about what a merge does.
*/
function sharedMergeReason(path: string): string {
  return path === 'package.json'
    ? `${path} is shared; merging in guardrails' entries and re-serialising ` +
        `the file (formatting may change)`
    : `${path} is shared; merging in guardrails' entries`;
}

/**
SHARED: absent -> create; present -> merge, always. Never `drift` -- the
consumer owns these files, and merging touches only guardrails' own
entries, so `--force` changes nothing about this decision.
*/
function decideShared(
  path: string,
  currentContent: string | undefined,
): FileDecision {
  if (currentContent === undefined) {
    return {
      kind: 'create',
      reason: `${path} does not exist yet; creating it`,
    };
  }
  return {
    kind: 'merge',
    reason: sharedMergeReason(path),
  };
}

/**
SEED-ONCE: absent -> create; present -> unchanged, always, even with
`--force`. `guardrails.config.json` holds the consumer's policy and their
sanctioned suppressions.
*/
function decideSeedOnce(
  path: string,
  currentContent: string | undefined,
): FileDecision {
  if (currentContent === undefined) {
    return { kind: 'create', reason: `${path} does not exist yet; seeding it` };
  }
  return {
    kind: 'unchanged',
    reason: `${path} is seed-once and is never overwritten`,
  };
}

function decideFile(
  path: string,
  fileClass: FileClass,
  desiredContent: string,
  currentContent: string | undefined,
  manifest: ScaffoldManifest | undefined,
  legacyFingerprints: Readonly<Record<string, string>>,
  shouldForce: boolean,
): FileDecision {
  if (fileClass === 'seed-once') {
    return decideSeedOnce(path, currentContent);
  }
  if (fileClass === 'shared') {
    return decideShared(path, currentContent);
  }
  return decideOwned(
    path,
    desiredContent,
    currentContent,
    manifest,
    legacyFingerprints,
    shouldForce,
  );
}

const SWIFT_STACK_NEEDS =
  'A Swift stack needs macOS with Xcode ("developerDir" on the stack when ' +
  '`xcode-select -p` is the Command Line Tools). SwiftLint, SwiftFormat, ' +
  'Periphery and ast-grep each run only once the stack’s "tools" pins its ' +
  'exact version, so until then the stack builds and tests and lints ' +
  'nothing. Set "mutate" to hold code to the coverage floor. With the ' +
  'stack in the config, init writes a CI workflow with a Linux job ' +
  '(`--stack=typescript`) and a macOS job (`--stack=swift`), and seeds ' +
  '.github/guardrails/swift-ci-setup.sh: keep its Xcode version and tool ' +
  'pins in step with "tools".';

/**
What a repository with Swift packages and no `swift` stack is told
(GR-11): that the config init is about to seed has the stack, or, for a
config that is already there and so never edited, what to add to it; and
either way what a Swift stack needs that init can neither install nor
decide.
*/
function swiftNote(
  swift: RepoFacts['swift'],
  isSeedingConfig: boolean,
): string | undefined {
  if (swift.roots.length === 0 || swift.hasStack) {
    return undefined;
  }
  const found = `Swift packages were found under ${swift.roots.join(', ')}`;
  return isSeedingConfig
    ? `${found}, and the ${CONFIG_FILE_NAME} this seeds has a "swift" ` +
        `stack for each. ${SWIFT_STACK_NEEDS}`
    : `${found}, and ${CONFIG_FILE_NAME} has no "swift" stack, so nothing ` +
        `gates them. init never edits an existing config: add a "stacks" ` +
        `entry { "pack": "swift", "root": "<root>" } for each, and exclude ` +
        `"<root>/**" from the typescript stack. ${SWIFT_STACK_NEEDS}`;
}

export function planScaffold(input: PlanInput): ScaffoldPlan {
  // `Object.entries` (rather than `Object.keys` + index access) keeps
  // `desiredContent` typed as `string`, not `string | undefined` -- with
  // `noUncheckedIndexedAccess` an index-access guard here would be
  // unreachable for any input that actually satisfies `PlanInput`, which is
  // exactly the kind of dead defensive branch a mutation test cannot
  // distinguish from `if (true)`.
  const sortedEntries = Object.entries(input.desired).toSorted(([a], [b]) =>
    a.localeCompare(b),
  );

  const actions: PlannedAction[] = [];
  const warnings: string[] = [];

  for (const [path, desiredContent] of sortedEntries) {
    const fileClass = classifyFile(path);
    const currentContent = input.current[path];
    const decision = decideFile(
      path,
      fileClass,
      desiredContent,
      currentContent,
      input.facts.manifest,
      input.legacyFingerprints ?? {},
      input.decisions.shouldForce,
    );
    actions.push({
      path,
      fileClass,
      kind: decision.kind,
      reason: decision.reason,
    });
    if (decision.warning !== undefined) {
      warnings.push(decision.warning);
    }
  }

  // Not a per-file decision, so it is not an action: `core.hooksPath` lives in
  // git config, not in the tree. It belongs in the PLAN all the same -- a
  // consumer whose existing hooks mean our gate will not fire has to learn
  // that from `--plan`, before `--apply`, not from a gate that never runs.
  // `printApply` re-emits `plan.warnings`, so stating it once covers both.
  const existingHooksPath = foreignHooksPath(input.facts.hooksPath);
  if (existingHooksPath !== undefined) {
    warnings.push(foreignHooksPathWarning(existingHooksPath));
  }

  const swift = swiftNote(
    input.facts.swift,
    input.current[CONFIG_FILE_NAME] === undefined,
  );
  if (swift !== undefined) {
    warnings.push(swift);
  }

  const silent = silentlySkippedAnalyzers(
    effectiveAnalyzers(input.facts, input.decisions.analyzers),
    input.facts.declaredProviders,
  );
  if (silent.length > 0) {
    warnings.push(silentSkipWarning(silent));
  }

  return { actions, warnings };
}
