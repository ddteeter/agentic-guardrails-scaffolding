import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  liveEditedWorktrees,
  recordEditedWorktrees,
} from '../src/session-worktrees.js';
import {
  loadEditedWorktrees,
  saveEditedWorktrees,
  stateDirectory,
} from '../src/state-store.js';

/**
 * The layouts are written by hand, the way git writes them: a linked
 * worktree's `.git` is a file naming its git directory, and that directory's
 * `commondir` names the shared one, relative to itself. The module reads the
 * filesystem only, so no git is spawned here.
 */
let base: string;
let main: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'guardrails-wt-')));
  main = path.join(base, 'main');
  mkdirSync(path.join(main, '.git'), { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/**
Write a linked worktree of the repository whose `.git` directory is `gitDirectory`.
*/
function linkWorktree(
  gitDirectory: string,
  checkout: string,
  name: string,
): string {
  const own = path.join(gitDirectory, 'worktrees', name);
  mkdirSync(own, { recursive: true });
  writeFileSync(path.join(own, 'commondir'), '../..\n');
  mkdirSync(checkout, { recursive: true });
  writeFileSync(path.join(checkout, '.git'), `gitdir: ${own}\n`);
  return checkout;
}

function nestedLane(): string {
  return linkWorktree(
    path.join(main, '.git'),
    path.join(main, '.claude', 'worktrees', 'lane'),
    'lane',
  );
}

function siblingLane(): string {
  return linkWorktree(path.join(main, '.git'), path.join(base, 'gr-x'), 'gr-x');
}

/**
A checkout whose `.git` names a git directory with no `commondir`, as a submodule's does.
*/
function unsharedCheckout(): string {
  mkdirSync(path.join(main, '.git', 'modules', 'sub'), { recursive: true });
  const submodule = path.join(main, 'sub');
  mkdirSync(submodule);
  writeFileSync(path.join(submodule, '.git'), 'gitdir: ../.git/modules/sub\n');
  return submodule;
}

const OLD = new Date(1_000_000_000_000);

function recordFile(sessionRoot: string = main): string {
  return path.join(stateDirectory(sessionRoot), 'sid.worktrees.json');
}

function recorded(sessionRoot: string = main): string[] {
  return loadEditedWorktrees(stateDirectory(sessionRoot), 'sid');
}

describe('recordEditedWorktrees (#334)', () => {
  it('records a nested and a sibling worktree, each once', () => {
    const nested = nestedLane();
    const sibling = siblingLane();

    recordEditedWorktrees(main, 'sid', [
      path.join(nested, 'src', 'a.ts'),
      path.join(sibling, 'b.ts'),
    ]);
    recordEditedWorktrees(main, 'sid', [path.join(nested, 'c.ts')]);

    expect(recorded()).toEqual([sibling, nested]);
  });

  it('records nothing for an edit in the session root', () => {
    recordEditedWorktrees(main, 'sid', [path.join(main, 'src', 'a.ts')]);

    expect(existsSync(recordFile())).toBe(false);
  });

  it("ignores another repository's worktree", () => {
    const other = path.join(base, 'other');
    mkdirSync(path.join(other, '.git'), { recursive: true });
    const foreign = linkWorktree(
      path.join(other, '.git'),
      path.join(base, 'other-lane'),
      'lane',
    );

    recordEditedWorktrees(main, 'sid', [path.join(foreign, 'a.ts')]);

    expect(recorded()).toEqual([]);
  });

  it('ignores a submodule, whose git directory shares nothing', () => {
    recordEditedWorktrees(main, 'sid', [path.join(unsharedCheckout(), 'a.ts')]);

    expect(recorded()).toEqual([]);
  });

  it('ignores a .git file with no gitdir line', () => {
    const odd = path.join(main, 'odd');
    mkdirSync(odd);
    writeFileSync(path.join(odd, '.git'), 'nothing here\n');

    recordEditedWorktrees(main, 'sid', [path.join(odd, 'a.ts')]);

    expect(recorded()).toEqual([]);
  });

  it('ignores a gitdir that no longer exists', () => {
    const gone = path.join(main, 'gone');
    mkdirSync(gone);
    writeFileSync(path.join(gone, '.git'), `gitdir: ${path.join(base, 'x')}\n`);

    recordEditedWorktrees(main, 'sid', [path.join(gone, 'a.ts')]);

    expect(recorded()).toEqual([]);
  });

  it('records a sibling of a session root that is itself a linked worktree, never the root', () => {
    const sessionRoot = siblingLane();
    const other = linkWorktree(
      path.join(main, '.git'),
      path.join(base, 'gr-y'),
      'gr-y',
    );

    recordEditedWorktrees(sessionRoot, 'sid', [
      path.join(sessionRoot, 'a.ts'),
      path.join(other, 'b.ts'),
    ]);

    expect(recorded(sessionRoot)).toEqual([other]);
  });

  it('records nothing when the session root is no repository', () => {
    // A checkout whose git directory has no `commondir` shares nothing, which
    // must not read as matching a root that shares nothing either.
    const loose = path.join(base, 'loose');
    mkdirSync(loose);

    recordEditedWorktrees(loose, 'sid', [
      path.join(unsharedCheckout(), 'a.ts'),
    ]);

    expect(recorded(loose)).toEqual([]);
  });

  it('reads a gitdir line that ends in a carriage return', () => {
    const lane = nestedLane();
    writeFileSync(
      path.join(lane, '.git'),
      `gitdir: ${path.join(main, '.git', 'worktrees', 'lane')}\r\n`,
    );

    recordEditedWorktrees(main, 'sid', [path.join(lane, 'a.ts')]);

    expect(recorded()).toEqual([lane]);
  });

  it('leaves the record untouched when it gains nothing', () => {
    const lane = nestedLane();
    recordEditedWorktrees(main, 'sid', [path.join(lane, 'a.ts')]);
    const record = recordFile();
    utimesSync(record, OLD, OLD);

    recordEditedWorktrees(main, 'sid', [path.join(lane, 'b.ts')]);

    expect(statSync(record).mtimeMs).toBe(OLD.getTime());
  });

  it('records a worktree by its real path', () => {
    const lane = nestedLane();
    const link = path.join(base, 'link');
    symlinkSync(lane, link, 'dir');

    recordEditedWorktrees(main, 'sid', [path.join(link, 'a.ts')]);

    expect(recorded()).toEqual([lane]);
  });
});

describe('liveEditedWorktrees (#334)', () => {
  it('returns the recorded worktrees that are still linked', () => {
    const nested = nestedLane();
    const sibling = siblingLane();
    recordEditedWorktrees(main, 'sid', [
      path.join(nested, 'a.ts'),
      path.join(sibling, 'b.ts'),
    ]);

    expect(liveEditedWorktrees(main, 'sid')).toEqual([sibling, nested]);
  });

  it('drops a removed worktree and rewrites the record', () => {
    const nested = nestedLane();
    const sibling = siblingLane();
    recordEditedWorktrees(main, 'sid', [
      path.join(nested, 'a.ts'),
      path.join(sibling, 'b.ts'),
    ]);
    rmSync(sibling, { recursive: true, force: true });

    expect(liveEditedWorktrees(main, 'sid')).toEqual([nested]);
    expect(recorded()).toEqual([nested]);
  });

  it('drops an entry that is not a worktree of this repository', () => {
    const nested = nestedLane();
    saveEditedWorktrees(stateDirectory(main), 'sid', [nested, main]);

    expect(liveEditedWorktrees(main, 'sid')).toEqual([nested]);
    expect(recorded()).toEqual([nested]);
  });

  it('leaves the record untouched when every entry is live', () => {
    const lane = nestedLane();
    recordEditedWorktrees(main, 'sid', [path.join(lane, 'a.ts')]);
    utimesSync(recordFile(), OLD, OLD);

    expect(liveEditedWorktrees(main, 'sid')).toEqual([lane]);
    expect(statSync(recordFile()).mtimeMs).toBe(OLD.getTime());
  });

  it('drops every entry once the session root is no repository', () => {
    const loose = path.join(base, 'loose');
    saveEditedWorktrees(stateDirectory(loose), 'sid', [unsharedCheckout()]);

    expect(liveEditedWorktrees(loose, 'sid')).toEqual([]);
    expect(existsSync(recordFile(loose))).toBe(false);
  });

  it('is empty, and writes nothing, when nothing was recorded', () => {
    expect(liveEditedWorktrees(main, 'sid')).toEqual([]);
    expect(existsSync(stateDirectory(main))).toBe(false);
  });
});
