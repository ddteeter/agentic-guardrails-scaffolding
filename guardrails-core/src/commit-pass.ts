/**
What a complete pass of the commit gate is remembered by (#452).

A hook gives the gate a few minutes, and a merge that brings in another
stack takes longer, so such a commit could not be made from a session even
after the same commit had passed. `gate --mode=commit`, run with no
deadline, now leaves a record, and the next gate of exactly the same commit
accepts it.

The key covers everything the verdict was drawn from. Whatever part cannot
be read makes the whole key `undefined`, which means "no memo": the gate
then runs, as it always did.
*/

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import type { Exec, ExecResult } from './exec.js';
import { packageVersion } from './package-root.js';
import type { StackConfig } from './packs/pack.js';
import { resolveToolchain } from './swift-pack/toolchain.js';
import { withoutGitVariables, workingTreeId } from './tree-fingerprint.js';
import { resolveBaseReference } from './verify/git.js';

/**
How long a pass counts. It bounds what the key cannot see, such as a file
git ignores.
*/
const COMMIT_PASS_MAX_AGE_MS = 4 * 60 * 60 * 1000;

/**
Is a pass recorded at `at` still young enough? One from the future is not:
the clock moved, so its age is unknown.
*/
export function isFreshPass(at: number, now: number): boolean {
  return at <= now && now - at <= COMMIT_PASS_MAX_AGE_MS;
}

export interface CommitPassInput {
  exec: Exec;
  repoRoot: string;
  baseBranch: string;
  stacks?: readonly StackConfig[] | undefined;
  /**
  The environment the gate inherited; `process.env` by default.
  */
  environment?: NodeJS.ProcessEnv | undefined;
}

/**
What npm, pnpm, Yarn 1 and Yarn write in `node_modules` about what they
installed: the versions that are there, not those the lockfile asks for.
*/
const INSTALL_RECORDS = [
  '.package-lock.json',
  path.join('.pnpm', 'lock.yaml'),
  '.yarn-integrity',
  '.yarn-state.yml',
];

function hashOf(file: string): string {
  return existsSync(file)
    ? createHash('sha256').update(readFileSync(file)).digest('hex')
    : 'none';
}

/**
A command's answer, or `undefined` when it did not give one.
*/
function answerOf(result: ExecResult): string | undefined {
  const answer = result.stdout.trim();
  return answer !== '' && result.code === 0 && result.signal === undefined
    ? answer
    : undefined;
}

/**
The staged tree, when it is also what is on disk. The analyzers read the
working tree, so with an unstaged edit or a stray untracked file they did
not check what the commit holds. Nor does the index they saw matter when
git commits from another one (`git commit <path>`).
*/
async function stagedTree(
  input: CommitPassInput,
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const { exec, repoRoot } = input;
  const git = async (...arguments_: string[]): Promise<string | undefined> =>
    answerOf(
      await exec('git', arguments_, {
        cwd: repoRoot,
        env: withoutGitVariables(environment),
      }),
    );
  const index = await git('rev-parse', '--git-path', 'index');
  if (index === undefined) {
    return undefined;
  }
  const used = environment.GIT_INDEX_FILE ?? index;
  if (path.resolve(repoRoot, used) !== path.resolve(repoRoot, index)) {
    return undefined;
  }
  const staged = await git('write-tree');
  return staged === (await workingTreeId(exec, repoRoot)) ? staged : undefined;
}

/**
`HEAD`, every commit being merged into it, and the base the branch's diff is
read against.
*/
async function parentsOf(
  input: CommitPassInput,
  environment: NodeJS.ProcessEnv,
): Promise<string[] | undefined> {
  const { exec, repoRoot } = input;
  const options = { cwd: repoRoot, env: withoutGitVariables(environment) };
  const resolved = await resolveBaseReference(exec, repoRoot, input.baseBranch);
  const base = resolved.ref ?? input.baseBranch;
  const head = answerOf(await exec('git', ['rev-parse', 'HEAD'], options));
  const fork = answerOf(
    await exec('git', ['merge-base', base, 'HEAD'], options),
  );
  const merging = answerOf(
    await exec('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], options),
  );
  return head === undefined || fork === undefined || merging === undefined
    ? undefined
    : [head, hashOf(path.resolve(repoRoot, merging)), base, fork];
}

/**
What `swift --version` says under each Swift stack's own Xcode.
*/
async function swiftVersions(
  input: CommitPassInput,
  environment: NodeJS.ProcessEnv,
): Promise<string[] | undefined> {
  const versions: string[] = [];
  const stacks = (input.stacks ?? []).filter((stack) => stack.pack === 'swift');
  for (const stack of stacks) {
    const toolchain = await resolveToolchain(stack, {
      exec: input.exec,
      exists: existsSync,
      env: environment,
    });
    if ('missing' in toolchain) {
      return undefined;
    }
    const version = answerOf(
      await input.exec('xcrun', ['swift', '--version'], { env: toolchain.env }),
    );
    if (version === undefined) {
      return undefined;
    }
    versions.push(version);
  }
  return versions;
}

/**
The packages installed at the root, where guardrails-core itself is, and in
any stack's own directory. `undefined` when a `node_modules` has none of the
records: which tools are in it is then unknown.
*/
function installedPackages(input: CommitPassInput): string[] | undefined {
  const below = (input.stacks ?? [])
    .map((stack) => path.join(input.repoRoot, stack.root, 'node_modules'))
    .filter((directory) => existsSync(directory));
  const directories = new Set([
    path.join(input.repoRoot, 'node_modules'),
    ...below,
  ]);
  const records = [...directories].map((directory) =>
    INSTALL_RECORDS.map((name) => path.join(directory, name)),
  );
  return records.every((files) => files.some((file) => existsSync(file)))
    ? records.flat().map((file) => hashOf(file))
    : undefined;
}

/**
The key of the commit about to be gated, or `undefined` for "no memo". It
never throws: a file or a scratch directory that cannot be used means the
gate runs, not that it fails.
*/
export async function commitPassKey(
  input: CommitPassInput,
): Promise<string | undefined> {
  try {
    return await keyOf(input);
  } catch {
    return undefined;
  }
}

async function keyOf(input: CommitPassInput): Promise<string | undefined> {
  const environment = input.environment ?? process.env;
  const tree = await stagedTree(input, environment);
  if (tree === undefined) {
    return undefined;
  }
  const parents = await parentsOf(input, environment);
  const swift = await swiftVersions(input, environment);
  const packages = installedPackages(input);
  return parents === undefined || swift === undefined || packages === undefined
    ? undefined
    : JSON.stringify([
        tree,
        ...parents,
        packageVersion(),
        process.version,
        ...packages,
        ...swift,
      ]);
}
