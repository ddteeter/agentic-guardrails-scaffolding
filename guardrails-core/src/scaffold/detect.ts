/**
Reads the world `guardrails init` will act on: what the target repo already
has, so `planScaffold` (pure) can decide what to do with it without ever
touching a filesystem or a spawn itself.

Every probe is injectable (`isFilePresent`, `readJson`) precisely so this
module's own tests build a fake world instead of touching the real
filesystem — the same reasoning that keeps `planScaffold` pure applies here
one layer up: I/O is a seam, not a detail buried inside the function.
*/
import { existsSync } from 'node:fs';
import path from 'node:path';

import { type FixerTool, pickAnalyzers, pickFixerTools } from '../config.js';
import { isRecord } from '../is-record.js';
import type { Exec } from '../exec.js';
import { readJsonFile } from '../json-file.js';
import { resolveRepoRoot } from '../repo-root.js';
import type { AnalyzerMode } from '../verify/analyzer-policy.js';
import { declaredProviders } from '../verify/analyzer-policy.js';
import { parseManifest, type ScaffoldManifest } from './manifest.js';

/**
Every field here has a production reader, and that is the rule rather than
an accident: a fact nothing consults is an `existsSync` per `init` and a
line of fixture boilerplate in four test files, bought for a decision no
code makes. Five such fields were removed once (`hasTypeScriptConfig`,
`hasEslintConfig`, `hasGuardrailsConfig`, `prepareScript`, and, until it was
wired up, `hooksPath`) — they are invisible to knip, because the tests
assert them directly, so nothing but this rule catches them. Detect the fact
when something needs it.
*/
export interface RepoFacts {
  readonly repoRoot: string;
  readonly baseBranch: string;
  /**
  Read by `templates.ts` — which analyzer configs to offer to seed.
  */
  readonly declaredProviders: ReadonlySet<string>;
  readonly hasDependencyCruiserConfig: boolean;
  readonly hasStrykerConfig: boolean;
  readonly hasKnipConfig: boolean;
  readonly hasFallowConfig: boolean;
  readonly manifest: ScaffoldManifest | undefined;
  /**
  Read by `hooks-path.ts` — the one config entry we refuse to overwrite.
  */
  readonly hooksPath: string | undefined;
  /**
  The `analyzers` block of an existing `guardrails.config.json`, or
  `undefined` when the repo has none yet. Read by `effectiveAnalyzers`.
  
  The distinction is the point: absent means this run is the one that seeds
  the file, so the CLI flags decide. Present means the file exists, and
  `guardrails.config.json` is SEED-ONCE -- `--analyzers` can no longer
  change it, `--force` included -- so the file, not the flags, is the
  authority for everything derived from it.
  */
  readonly existingAnalyzers:
    Readonly<Record<string, AnalyzerMode>> | undefined;
  /**
  What the repository holds of Swift (GR-11).
  */
  readonly swift: SwiftFacts; /**
   * The MCP tools `guardrails.config.json` grants fixers (#319), valid entries
   * only. Read by `templates.ts`, which writes them into each fixer's tools
   * list. Empty when the repo has no config yet.
   */
  readonly fixerTools: readonly FixerTool[];
}

interface SwiftFacts {
  /**
  The top-level directory of each tracked `Package.swift`, sorted; `.` for
  a manifest at the top of the repository. Empty when there is none.
  */
  readonly roots: readonly string[];
  /**
  Does `guardrails.config.json` already configure a `swift` stack?
  */
  readonly hasStack: boolean;
  /**
  Is there a `guardrails.config.json` at all? With none, the one `init`
  seeds has a `swift` stack for each root.
  */
  readonly hasConfig: boolean;
}

/**
The analyzer policy in force, which is the repo's own config once it has
one and the CLI flags only until then.

Without this, `--analyzers=stryker=required` on an already-configured repo
left every unnamed analyzer at `auto`, so `init` seeded a
`.dependency-cruiser.cjs` for an analyzer the real config had set `off` --
and orphan files are never removed, so it stayed. The same mismatch would
make the silent-skip warning describe a policy the repo does not have.
*/
export function effectiveAnalyzers(
  facts: RepoFacts,
  flagged: Readonly<Record<string, AnalyzerMode>>,
): Readonly<Record<string, AnalyzerMode>> {
  return facts.existingAnalyzers ?? flagged;
}

export interface DetectOptions {
  readonly exec: Exec;
  readonly cwd: string;
  /**
  Existence probe, injected in tests. Defaults to node:fs existsSync.
  */
  readonly isFilePresent?: (filePath: string) => boolean;
  /**
  File reader seam, injected in tests. Defaults to readJsonFile.
  */
  readonly readJson?: (filePath: string) => unknown;
}

/**
One field of a parsed `guardrails.config.json`, narrowed rather
than cast. The file is consumer-authored JSON -- a trust boundary -- so an
`as` here would assert a shape nothing checked. `isRecord` is `config.ts`'s
own predicate, reused rather than restated: `pickAnalyzers` and
`pickFixerTools` are already total over `unknown`, so all this has to do is
reach the field.
*/
function configField(config: unknown, key: string): unknown {
  return isRecord(config) ? config[key] : undefined;
}

/**
True when any of `candidates` (repo-root-relative) exists.
*/
function hasAny(
  repoRoot: string,
  candidates: readonly string[],
  isFilePresent: (filePath: string) => boolean,
): boolean {
  return candidates.some((candidate) =>
    isFilePresent(path.join(repoRoot, candidate)),
  );
}

/**
The Swift roots of the repository: where its tracked package manifests
are, by top-level directory. Asked of git, so an ignored `.build`
checkout's manifests are not found. A git that cannot answer finds none.
*/
async function detectSwiftRoots(exec: Exec, cwd: string): Promise<string[]> {
  const result = await exec(
    'git',
    ['ls-files', '--', 'Package.swift', '*/Package.swift'],
    { cwd },
  );
  if (result.code !== 0) {
    return [];
  }
  const roots = result.stdout
    .split('\n')
    .filter((file) => file !== '')
    .map((file) =>
      file.includes('/') ? file.slice(0, file.indexOf('/')) : '.',
    );
  return [...new Set(roots)].toSorted((left, right) =>
    left.localeCompare(right),
  );
}

/**
Does the config's `stacks` hold an entry whose pack is `swift`?
*/
function hasSwiftStack(config: unknown): boolean {
  const stacks: unknown = isRecord(config) ? config.stacks : undefined;
  return (
    Array.isArray(stacks) &&
    stacks.some((stack) => isRecord(stack) && stack.pack === 'swift')
  );
}

async function detectBaseBranch(exec: Exec, cwd: string): Promise<string> {
  const result = await exec(
    'git',
    ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
    { cwd },
  );
  if (result.code !== 0) {
    return 'main';
  }
  const trimmed = result.stdout.trim();
  return trimmed === '' ? 'main' : trimmed.replace(/^origin\//, '');
}

async function detectHooksPath(
  exec: Exec,
  cwd: string,
): Promise<string | undefined> {
  const result = await exec('git', ['config', '--get', 'core.hooksPath'], {
    cwd,
  });
  if (result.code !== 0) {
    return undefined;
  }
  const trimmed = result.stdout.trim();
  return trimmed === '' ? undefined : trimmed;
}

export async function detect(options: DetectOptions): Promise<RepoFacts> {
  const { exec, cwd } = options;
  const isFilePresent = options.isFilePresent ?? existsSync;
  const readJson =
    options.readJson ?? ((filePath) => readJsonFile(filePath).parsed);

  const repoRoot = await resolveRepoRoot(exec, cwd, isFilePresent);
  const [baseBranch, hooksPath, swiftRoots] = await Promise.all([
    detectBaseBranch(exec, repoRoot),
    detectHooksPath(exec, repoRoot),
    detectSwiftRoots(exec, repoRoot),
  ]);

  const packageJson = readJson(path.join(repoRoot, 'package.json'));
  const configPath = path.join(repoRoot, 'guardrails.config.json');
  const manifest = parseManifest(
    readJson(path.join(repoRoot, '.guardrails', 'scaffold.json')),
  );

  return {
    repoRoot,
    baseBranch,
    hooksPath,
    declaredProviders: declaredProviders(packageJson),
    hasDependencyCruiserConfig: hasAny(
      repoRoot,
      [
        '.dependency-cruiser.cjs',
        '.dependency-cruiser.js',
        '.dependency-cruiser.json',
      ],
      isFilePresent,
    ),
    hasStrykerConfig: hasAny(repoRoot, ['stryker.conf.json'], isFilePresent),
    // knip reads its config from any of these filenames OR from a `knip` key in
    // package.json, so the fact — not the seed's filename — is what gates
    // seeding. A second config would be silently ignored by knip, which is the
    // failure the dependency-cruiser probe above already guards against.
    hasKnipConfig:
      hasAny(
        repoRoot,
        [
          'knip.json',
          'knip.jsonc',
          '.knip.json',
          '.knip.jsonc',
          'knip.ts',
          'knip.js',
          'knip.config.ts',
          'knip.config.js',
        ],
        isFilePresent,
      ) ||
      (isRecord(packageJson) && 'knip' in packageJson),
    // fallow reads its config from any of these four filenames. The seed
    // writes `.fallowrc.jsonc` only, so gating on that one name would hand a
    // repo already configured through another a second config fallow silently
    // ignores -- the same fact-not-filename rule as the two probes above.
    hasFallowConfig: hasAny(
      repoRoot,
      ['.fallowrc.json', '.fallowrc.jsonc', 'fallow.toml', '.fallow.toml'],
      isFilePresent,
    ),
    existingAnalyzers: isFilePresent(configPath)
      ? pickAnalyzers(configField(readJson(configPath), 'analyzers'))
      : undefined,
    manifest,
    swift: {
      roots: swiftRoots,
      hasStack: hasSwiftStack(readJson(configPath)),
      hasConfig: isFilePresent(configPath),
    },
    fixerTools: pickFixerTools(configField(readJson(configPath), 'fixerTools'))
      .tools,
  };
}
