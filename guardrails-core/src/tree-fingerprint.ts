/**
A content fingerprint of the working tree, so the Stop gate can tell "nothing
changed since the last clean verify" without running verify (F5 in the
2026-10-09 worktree plan).

The Stop gate runs at the end of EVERY turn, including the many turns that
edit nothing: an orchestrating session in the dialed.run adoption ran it
about 750 times at a median of 26 seconds, and 583 of the 586 decisions it
logged were clean.

The fingerprint is the tree git WOULD commit if everything were staged:
tracked edits, untracked files, and nothing `.gitignore` excludes -- exactly
the set the Stop gate verifies. It is built in a throwaway copy of the index
(`GIT_INDEX_FILE`), so the real index -- what the developer has staged -- is
never touched. `git add` does write loose blobs into the object store; that
is the same footprint as `git stash create`, and `git gc` collects them.

The merge-base is part of the key because the gate's changed set is a diff
against it, and the package version because a new guardrails-core can find
what an old one did not. Any failure yields `undefined`, which means "no
cache": the gate then runs verify, as it always did.
*/

import {
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import type { Exec } from './exec.js';
import { withRegularFile } from './open-once.js';
import { packageVersion } from './package-root.js';
import { resolveBaseReference } from './verify/git.js';

/**
`environment` minus every `GIT_*` variable. A hook process can inherit
`GIT_DIR`/`GIT_INDEX_FILE` from git itself, which would point git -- run
here, or by a command a hook runs -- at whatever repository invoked the
hook rather than at the one it is working in.
*/
export function withoutGitVariables(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith('GIT_')),
  );
}

/**
The inherited environment, without its `GIT_*` variables.
*/
function cleanEnvironment(): NodeJS.ProcessEnv {
  return withoutGitVariables(process.env);
}

/**
Build the tree git WOULD commit in a private copy of the index, then hand
its id, and the environment that points git at that index, to `then`.
`undefined` when the tree could not be built. The copy is removed after
`then` settles.
*/
async function withWorkingTree(
  exec: Exec,
  repoRoot: string,
  then: (
    treeId: string,
    environment: NodeJS.ProcessEnv,
  ) => Promise<string | undefined>,
): Promise<string | undefined> {
  const scratch = mkdtempSync(path.join(tmpdir(), 'guardrails-tree-'));
  try {
    const temporaryIndex = path.join(scratch, 'index');
    // Asked WITHOUT the private index in the environment: `--git-path index`
    // honours GIT_INDEX_FILE, and would answer with the private index itself.
    const indexPath = await exec('git', ['rev-parse', '--git-path', 'index'], {
      cwd: repoRoot,
      env: cleanEnvironment(),
    });
    const indexName = indexPath.stdout.trim();
    if (indexName === '' || indexPath.code !== 0) {
      return undefined;
    }
    const realIndex = path.resolve(repoRoot, indexName);
    // Read and dated through one descriptor: git replaces the index by a
    // rename, so two looks at its path can be at two different files.
    withRegularFile(realIndex, (descriptor, { atime, mtime }) => {
      // A copy, not a fresh index: starting from the real one keeps git's stat
      // cache, so `add -A` only hashes what actually changed.
      writeFileSync(temporaryIndex, readFileSync(descriptor));
      // And the copy keeps the real index's mtime. Git re-hashes a "racy"
      // entry -- one stamped no earlier than the index -- because a same-size
      // edit in that tick matches its stat. A copy stamped NOW un-races every
      // entry, and such an edit then left the fingerprint unchanged.
      utimesSync(temporaryIndex, atime, mtime);
    });
    const environment = {
      ...cleanEnvironment(),
      GIT_INDEX_FILE: temporaryIndex,
    };
    const added = await exec('git', ['add', '-A'], {
      cwd: repoRoot,
      env: environment,
    });
    const tree = await exec('git', ['write-tree'], {
      cwd: repoRoot,
      env: environment,
    });
    const treeId = tree.stdout.trim();
    return treeId === '' || added.code !== 0 || tree.code !== 0
      ? undefined
      : await then(treeId, environment);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
The tree, the merge-base with `baseBranch`, and the package version: the
key for a check whose scope is the diff against the base (see the header).
*/
export async function treeFingerprint(
  exec: Exec,
  repoRoot: string,
  baseBranch: string,
): Promise<string | undefined> {
  return withWorkingTree(exec, repoRoot, async (treeId, environment) => {
    const base = await exec('git', ['merge-base', baseBranch, 'HEAD'], {
      cwd: repoRoot,
      env: environment,
    });
    return [treeId, base.stdout.trim(), packageVersion()].join('|');
  });
}

/**
The id of the tree git WOULD commit, with no base in it (#263): the key for
a check that reads the working tree alone, whose verdict cannot change when
the base branch moves. A lagging local `main` that fast-forwards past the
branch's fork point moves the merge-base, and so `treeFingerprint`, while
this stays put.
*/
export async function workingTreeId(
  exec: Exec,
  repoRoot: string,
): Promise<string | undefined> {
  return withWorkingTree(exec, repoRoot, (treeId) => Promise.resolve(treeId));
}

/**
The tree fingerprint taken against the RESOLVED base ref (`origin/main` in a
checkout with no local `main`), with that ref. `undefined` when the tree
could not be fingerprinted, which means "no memo". The push gate's pass
memo; the preflight record keys on `workingTreeId` instead (#263).
*/
export async function fingerprintAgainstBase(
  exec: Exec,
  repoRoot: string,
  baseBranch: string,
): Promise<{ fingerprint: string; base: string } | undefined> {
  const resolved = await resolveBaseReference(exec, repoRoot, baseBranch);
  const base = resolved.ref ?? baseBranch;
  const fingerprint = await treeFingerprint(exec, repoRoot, base);
  return fingerprint === undefined ? undefined : { fingerprint, base };
}
