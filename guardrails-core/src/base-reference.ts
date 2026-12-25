/**
Which ref a branch is verified AGAINST (#104).

The scope of every diff-scoped analyzer is `merge-base(base, HEAD)..HEAD`,
and `base` was a single repo-wide `baseBranch`. On a **stacked** branch — one
whose pull request targets another open pull request rather than `main` —
that range contains the parent branch's entire diff as well as the child's,
so every analyzer re-runs over work that is already verified and already
green in the parent's own PR. Measured on an adopting repo: ~3 changed files
mutation-tested in 27-39s, the same branch stacked (55 parent files + 15 of
its own) still running when it was killed at 33 minutes. Stryker's cost is
dominated by a fixed per-invocation dry run, so the scope size decides
everything, and `verify` stops being usable as an inner-loop check exactly
when a stack makes it most valuable.

Three sources, in this order:

  1. `--base <ref>`, when the caller says so. Explicit, costs nothing, and is
     the answer for any situation the other two get wrong.
  2. The open pull request's own base, read from GitHub. A stacked PR knows what it
     targets; nothing in the local repository does.
  3. The configured `baseBranch`. Today's behaviour, and the fallback for
     everything else.

**The upstream tracking branch (`@{u}`) is deliberately NOT one of them**,
although it was the first suggestion. For a pushed branch `@{u}` is
`origin/<that same branch>`, so `merge-base(@{u}, HEAD)` is the branch's own
pushed tip and the scope collapses to unpushed commits only — on a branch
that is pushed and current, to nothing at all. That is fast because it checks
nothing, which is the precise failure this package exists to prevent.

The fallback never narrows. Every failure path here — no `gh`, no
authentication, no pull request, a detached HEAD, an unparseable answer —
lands on the configured base, which is WIDER than the PR base. A wrong
answer therefore costs time, never coverage. The one thing this must never
do is return a ref that scopes to less than the truth, which is why a pull
request with a blank or missing base is one that could not be read.

Having no pull request is an answer; a question GitHub did not answer is
not. The first falls back in silence. The second is carried as `unread`, so
the commands a person or a git hook runs can say that a stacked branch may
be verified against more than its own work. A `gh` that is not installed is
the first kind, and so is a repository that is not on GitHub: neither ever
had a pull request base to read.

Cost is bounded by caching, because the Stop rung runs this on every turn.
One host call per branch per TTL, and a MISS is cached too: a branch with no
pull request must not pay a network round-trip once a turn to rediscover
that.
*/

import type { Exec } from './exec.js';
import { type GitHub, pullRequestsOf, type Refusal } from './github-rest.js';

/**
A resolved base, and which of the three sources answered.
*/
type BaseSource = 'flag' | 'pr' | 'config';

export interface EffectiveBase {
  base: string;
  source: BaseSource;
  /**
  Why the pull request's base could not be read, when it could not: `base`
  is then the configured one, and may be wider than it need be.
  */
  unread?: string | undefined;
}

/**
One remembered answer. `base: null` is a remembered MISS — this branch has no
pull request base — which is as worth caching as a hit.
*/
export interface BaseReferenceEntry {
  base: string | null;
  at: number;
  /**
  Why there is no answer, when GitHub gave none. Remembered like a miss, so
  a host that cannot be reached is not asked every turn, and said each time.
  */
  unread?: string | undefined;
}

export interface BaseReferenceCache {
  read: () => Readonly<Record<string, BaseReferenceEntry>>;
  write: (branch: string, entry: BaseReferenceEntry) => void;
}

/**
How long a remembered base stays good. A pull request's base changes rarely
(a retarget), and the cost of being an hour stale is one over-wide run, so
this is tuned for the Stop rung's every-turn cadence rather than for freshness.
*/
export const BASE_REFERENCE_TTL_MS = 60 * 60 * 1000;

/**
The environment variable `ship --base` hands its push gates the base in
(#262). Both gates are processes of their own -- ship's, and the pre-push
hook's under `git push` -- spawned with no flags, so a flag cannot reach
them; the environment both inherit can. A gate run with no `--base` takes
it as it would the flag.
*/
export const BASE_ENVIRONMENT_VARIABLE = 'GUARDRAILS_BASE';

export interface EffectiveBaseOptions {
  exec: Exec;
  repoRoot: string;
  configBase: string;
  /**
  `--base <ref>`; wins outright when present.
  
  Typed `| undefined` and passed straight through rather than conditionally
  spread at the call site: a conditional spread there is a provably
  equivalent mutant, since `{ explicit: undefined }` and no key at all are
  indistinguishable to the guard below. Same reasoning, and the same fix, as
  `StopGateOptions.analyzerRungs`.
  */
  explicit?: string | undefined;
  cache?: BaseReferenceCache;
  now?: number;
}

/**
The current branch, or `undefined` on a detached HEAD (where git answers the
literal string `HEAD`).

Detached is not an error case to report: a CI checkout of a pull request is
detached by design, and there the configured base is already correct.
*/
async function currentBranch(
  exec: Exec,
  repoRoot: string,
): Promise<string | undefined> {
  const result = await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot,
  });
  if (result.spawnFailed === true || result.code !== 0) {
    return undefined;
  }
  const branch = result.stdout.trim();
  return branch === '' || branch === 'HEAD' ? undefined : branch;
}

/**
How gh begins when none of the remotes is a repository on GitHub.
*/
const NO_GITHUB_REPOSITORY = 'unable to expand placeholder';

/**
Whether there was nothing to ask: no `gh`, or no repository on GitHub. The
remotes are read as well, because a gh that is not logged in says only that.
*/
async function hasNothingToAsk(
  { exec, repoRoot }: GitHub,
  refusal: Refusal,
): Promise<boolean> {
  if (refusal.isMissing || refusal.text.startsWith(NO_GITHUB_REPOSITORY)) {
    return true;
  }
  const remotes = await exec('git', ['remote'], { cwd: repoRoot });
  return remotes.code === 0 && remotes.stdout.trim() === '';
}

/**
What the branch's open pull request says its base is: `null` when it has no
open pull request, or there is nowhere to ask for one.
*/
async function pullRequestBase(
  github: GitHub,
  branch: string,
): Promise<Omit<BaseReferenceEntry, 'at'>> {
  const open = await pullRequestsOf(github, branch, 'open');
  if (!('refusal' in open)) {
    return { base: open.value[0]?.base ?? null };
  }
  return (await hasNothingToAsk(github, open.refusal))
    ? { base: null }
    : { base: null, unread: open.refusal.text };
}

/**
A remembered or fresh answer as the base to use.
*/
function effective(
  { base, unread }: Omit<BaseReferenceEntry, 'at'>,
  configBase: string,
): EffectiveBase {
  if (base !== null) {
    return { base, source: 'pr' };
  }
  return unread === undefined
    ? { base: configBase, source: 'config' }
    : { base: configBase, source: 'config', unread };
}

function isFresh(entry: BaseReferenceEntry, now: number): boolean {
  return now - entry.at < BASE_REFERENCE_TTL_MS;
}

export async function resolveEffectiveBase(
  options: EffectiveBaseOptions,
): Promise<EffectiveBase> {
  const { exec, repoRoot, configBase, explicit, cache } = options;
  if (explicit !== undefined && explicit.trim() !== '') {
    return { base: explicit.trim(), source: 'flag' };
  }
  const now = options.now ?? Date.now();
  const branch = await currentBranch(exec, repoRoot);
  if (branch === undefined) {
    return { base: configBase, source: 'config' };
  }
  const remembered = cache?.read()[branch];
  if (remembered !== undefined && isFresh(remembered, now)) {
    return effective(remembered, configBase);
  }
  const found = await pullRequestBase(
    { exec, repoRoot, now: () => now },
    branch,
  );
  cache?.write(branch, { ...found, at: now });
  return effective(found, configBase);
}
