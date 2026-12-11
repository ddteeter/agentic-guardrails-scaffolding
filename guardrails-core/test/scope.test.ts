import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fixerCheckLine } from '../src/fixer-check-line.js';
import {
  collectManifestScope,
  collectSessionScope,
  isWithinRepo,
  manifestRung,
} from '../src/scope.js';
import { LEASE_TTL_MS } from '../src/state.js';
import {
  saveLoopAdditions,
  stateDirectory,
  writeViolations,
} from '../src/state-store.js';
import type { Violation } from '../src/violation.js';

let root: string;
let directory: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-scope-'));
  directory = stateDirectory(root);
  mkdirSync(directory, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function v(file: string, ruleId = 'x'): Violation {
  return {
    ruleId,
    file,
    message: 'm',
    severity: 'error',
    fixable: false,
    tool: 'eslint',
  };
}

function activate(sessionId: string): void {
  writeFileSync(path.join(directory, `${sessionId}.pre-fix.json`), '[]');
}

function writeActiveViolations(
  sessionId: string,
  violations: readonly Violation[],
): void {
  writeViolations(directory, sessionId, violations);
  activate(sessionId);
}

describe('collectManifestScope', () => {
  it('selects only the exact session manifest', () => {
    writeActiveViolations('s1', [v('src/a.ts'), v('src/b.ts')]);
    writeActiveViolations('s2', [v('src/c.ts')]);
    expect(
      [...collectManifestScope(directory, 's2').files].toSorted((a, b) =>
        a.localeCompare(b),
      ),
    ).toEqual(['src/c.ts']);
  });

  it('fails closed when several manifests exist and no session id is available', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    expect([...collectManifestScope(directory).files]).toEqual(['src/a.ts']);
    writeActiveViolations('s2', [v('src/b.ts')]);
    const scope = collectManifestScope(directory);
    expect(scope.active).toBe(true);
    expect(scope.files.size).toBe(0);
  });

  it('is empty and INACTIVE when there are no manifests', () => {
    const scope = collectManifestScope(directory);
    expect(scope.files.size).toBe(0);
    // `active` is what the scope-lock keys on: no manifest means no fixer is
    // running, so the lock stands aside.
    expect(scope.active).toBe(false);
  });

  it('ignores a stale manifest after its fix-loop marker is removed', () => {
    writeViolations(directory, 'old', [v('src/stale.ts')]);
    const scope = collectManifestScope(directory, 'old');
    expect(scope.active).toBe(false);
    expect(scope.files.size).toBe(0);
  });

  it('does not confine an exact session because another session is active', () => {
    writeActiveViolations('other', [v('src/other.ts')]);
    const scope = collectManifestScope(directory, 'current');
    expect(scope.active).toBe(false);
    expect(scope.files.size).toBe(0);
  });

  it('is empty and inactive when the state directory does not exist', () => {
    const scope = collectManifestScope(path.join(root, 'absent'));
    expect(scope.files.size).toBe(0);
    expect(scope.active).toBe(false);
    expect(scope.isStructuralOnly).toBe(false);
  });

  it('is not structural-only when no manifest is selected, however structural the open ones are', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    writeActiveViolations('s2-commit', [v('src/b.ts', CLONE)]);
    for (const scope of [
      collectManifestScope(directory),
      collectManifestScope(directory, 's3'),
    ]) {
      expect(scope.manifestIds).toEqual([]);
      expect(scope.isStructuralOnly).toBe(false);
    }
  });

  it('is ACTIVE with no editable files when every violation names a denied file', () => {
    // The two empty cases must stay distinguishable: this one denies every
    // write, where "no manifest" allows them all.
    writeActiveViolations('s1', [
      v('package.json', 'guardrails/analyzer-missing'),
      v('guardrails.config.json', 'guardrails/analyzer-unknown'),
    ]);
    const scope = collectManifestScope(directory);
    expect(scope.files.size).toBe(0);
    expect(scope.active).toBe(true);
  });

  it('is active for a manifest that names editable files', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    expect(collectManifestScope(directory).active).toBe(true);
  });

  it('is not active for a state directory holding no manifest', () => {
    // A stray non-manifest file must not switch the lock on.
    writeFileSync(path.join(directory, 'notes.json'), '[]');
    expect(collectManifestScope(directory).active).toBe(false);
  });

  it('denies a denied filename whatever its casing', () => {
    writeActiveViolations('s1', [
      v('Package.json'),
      v('GUARDRAILS.CONFIG.JSON'),
      v('packages/a/PACKAGE.JSON'),
    ]);
    expect(collectManifestScope(directory).files.size).toBe(0);
  });

  it('never makes package.json editable, whatever names it', () => {
    // guardrails/analyzer-missing points at package.json. Letting the fixer
    // edit it would let it delete the provider dependency, which flips the
    // analyzer to auto+undeclared and makes the violation vanish.
    writeActiveViolations('s1', [
      v('package.json', 'guardrails/analyzer-missing'),
    ]);
    expect(collectManifestScope(directory).files.size).toBe(0);
  });

  it('never makes guardrails.config.json editable, whatever names it', () => {
    // guardrails/analyzer-unknown points at the config, which holds
    // sanctionedSuppressions, maxAttempts, analyzers and enforcement.
    writeActiveViolations('s1', [
      v('guardrails.config.json', 'guardrails/analyzer-unknown'),
    ]);
    expect(collectManifestScope(directory).files.size).toBe(0);
  });

  it('denies a workspace member package.json at any depth', () => {
    writeActiveViolations('s1', [
      v('packages/a/package.json', 'guardrails/analyzer-missing'),
    ]);
    expect(collectManifestScope(directory).files.size).toBe(0);
  });

  it.each([
    'ios/.swiftlint.yml',
    '.swiftlint.yml',
    'ios/.swiftformat',
    'ios/.periphery.yml',
    'ios/sgconfig.yml',
    'ios/guardrails-imports.json',
    'ios/.jscpd.json',
    'ios/.config/jscpd.json',
    'ios/Packages/DialedDomain/.SwiftLint.yml',
  ])(
    'never makes the Swift tool config %s editable, whatever names it',
    (file) => {
      // A finding filed against a tool's own config (tool-config-escape, or
      // an analyzer naming it) must not hand a fixer the file that switches
      // the tool's rules off.
      writeActiveViolations('s1', [v(file), v('ios/App/Model.swift')]);
      expect([...collectManifestScope(directory).files]).toEqual([
        'ios/App/Model.swift',
      ]);
    },
  );

  it('reads only `.last.json` manifests, not other state files', () => {
    // The state directory also holds session tallies and recurrence counts, and
    // a consumer may leave anything else there. Without the suffix filter this
    // array-shaped stray would widen the fixer's allowlist.
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeFileSync(
      path.join(directory, 'notes.json'),
      JSON.stringify([v('src/stray.ts')]),
    );
    expect([...collectManifestScope(directory).files]).toEqual(['src/a.ts']);
  });

  it('yields nothing for a manifest that is not a JSON array', () => {
    writeFileSync(path.join(directory, 's1.last.json'), '{"not":"an array"}');
    activate('s1');
    expect(collectManifestScope(directory).files.size).toBe(0);
  });

  it('ignores manifest entries that are not violations', () => {
    writeFileSync(
      path.join(directory, 's1.last.json'),
      JSON.stringify([{ nonsense: true }, v('src/a.ts')]),
    );
    activate('s1');
    expect([...collectManifestScope(directory).files]).toEqual(['src/a.ts']);
  });

  it('keeps every non-denied file editable alongside a denied one', () => {
    writeActiveViolations('s1', [
      v('src/foo.ts'),
      v('package.json', 'guardrails/analyzer-missing'),
    ]);
    expect([...collectManifestScope(directory).files]).toEqual(['src/foo.ts']);
  });
});

describe('isWithinRepo', () => {
  it('accepts paths inside the repo, including node_modules', () => {
    expect(isWithinRepo('/repo', '/repo/src/a.ts')).toBe(true);
    expect(isWithinRepo('/repo', '/repo/node_modules/x/rule.js')).toBe(true);
    expect(isWithinRepo('/repo', '/repo/.claude/state/g/sid.last.json')).toBe(
      true,
    );
  });

  it('accepts the repo root itself', () => {
    expect(isWithinRepo('/repo', '/repo')).toBe(true);
  });

  it('rejects paths outside the repo (e.g. ~/.claude project memory)', () => {
    expect(
      isWithinRepo('/repo', '/home/u/.claude/projects/x/memory/y.md'),
    ).toBe(false);
    expect(isWithinRepo('/repo', '/repo-sibling/file.ts')).toBe(false);
  });
});

describe('collectManifestScope normalization', () => {
  it('stores normalized manifest paths', () => {
    writeActiveViolations('s1', [v('src/nested/../a.ts')]);
    expect(collectManifestScope(directory).files.has('src/a.ts')).toBe(true);
  });
});

describe('collectManifestScope across rungs (commit-rung fixers)', () => {
  it('treats the session commit-rung manifest as active once marked', () => {
    // The commit gate delegates to a fixer too (#49). Before this, only the
    // stop rung's `<session>.last.json` could activate the lock, so a fixer
    // spawned from a commit block could edit anything -- guardrails.config.json
    // included.
    writeActiveViolations('s1-commit', [v('src/a.ts')]);
    const scope = collectManifestScope(directory, 's1');
    expect(scope.active).toBe(true);
    expect([...scope.files]).toEqual(['src/a.ts']);
  });

  it('unions the stop and commit manifests of one session', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeActiveViolations('s1-commit', [v('src/b.ts')]);
    expect(
      [...collectManifestScope(directory, 's1').files].toSorted((a, b) =>
        a.localeCompare(b),
      ),
    ).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('ignores an unmarked commit-rung manifest', () => {
    writeViolations(directory, 's1-commit', [v('src/a.ts')]);
    expect(collectManifestScope(directory, 's1').active).toBe(false);
  });

  it('does not treat an arbitrary suffix as a rung of the session', () => {
    writeActiveViolations('s1-other', [v('src/a.ts')]);
    expect(collectManifestScope(directory, 's1').active).toBe(false);
  });

  it('expires a commit-rung marker older than the lease TTL', () => {
    // On hosts that cannot name the calling agent (Codex, Copilot) an active
    // marker confines the whole session, so one left by an abandoned commit
    // must not outlive the fixer it was written for.
    writeActiveViolations('s1-commit', [v('src/a.ts')]);
    const marker = path.join(directory, 's1-commit.pre-fix.json');
    const now = Date.now();
    const old = (now - LEASE_TTL_MS - 1000) / 1000;
    utimesSync(marker, old, old);
    expect(collectManifestScope(directory, 's1', now).active).toBe(false);
  });

  it('expires a commit-rung marker exactly at the lease TTL, not after it', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts')]);
    const marker = path.join(directory, 's1-commit.pre-fix.json');
    const written = 1_700_000_000;
    utimesSync(marker, written, written);
    const at = written * 1000 + LEASE_TTL_MS;
    expect(collectManifestScope(directory, 's1', at).active).toBe(false);
    expect(collectManifestScope(directory, 's1', at - 1000).active).toBe(true);
  });

  it('ignores a stray file that only looks like a manifest by length', () => {
    // Without the suffix filter, `s1.stray.txt` loses its last ten characters
    // and reads as session `s1`, whose marker below would open the loop.
    activate('s1');
    writeFileSync(path.join(directory, 's1.stray.txt'), '[]');
    expect(collectManifestScope(directory, 's1').active).toBe(false);
  });

  it('keeps a fresh commit-rung marker active', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts')]);
    expect(collectManifestScope(directory, 's1', Date.now()).active).toBe(true);
  });

  it('never expires the stop-rung marker, which every stop refreshes or clears', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    const marker = path.join(directory, 's1.pre-fix.json');
    const now = Date.now();
    const old = (now - LEASE_TTL_MS - 1000) / 1000;
    utimesSync(marker, old, old);
    expect(collectManifestScope(directory, 's1', now).active).toBe(true);
  });
});

function activateIn(repoRoot: string, id: string, files: string[]): void {
  const state = stateDirectory(repoRoot);
  writeViolations(
    state,
    id,
    files.map((file) => v(file)),
  );
  writeFileSync(path.join(state, `${id}.pre-fix.json`), '[]');
}

describe('collectSessionScope (several checkouts)', () => {
  let nested: string;

  beforeEach(() => {
    nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    mkdirSync(stateDirectory(nested), { recursive: true });
  });

  it('is inactive when no root holds an active manifest', () => {
    const scope = collectSessionScope([root, nested], 's1', Date.now());
    expect(scope.active).toBe(false);
  });

  it('confines to a nested worktree manifest from a parent cwd', () => {
    // A fixer spawned by a lane agent can run with the PARENT checkout as its
    // cwd while the manifest it was handed lives in the lane's worktree.
    activateIn(nested, 's1-commit', ['src/a.ts']);
    const scope = collectSessionScope([root, nested], 's1', Date.now());
    expect(scope.active).toBe(true);
    expect(scope.allowsEdit(path.join(nested, 'src/a.ts'))).toBe(true);
    expect(scope.allowsEdit(path.join(nested, 'guardrails.config.json'))).toBe(
      false,
    );
    expect(scope.allowsEdit(path.join(root, 'src/a.ts'))).toBe(false);
  });

  it('reads within the first root or any active root, nowhere else', () => {
    activateIn(nested, 's1', ['src/a.ts']);
    const scope = collectSessionScope([root, nested], 's1', Date.now());
    expect(scope.allowsRead(path.join(root, 'README.md'))).toBe(true);
    expect(scope.allowsRead(path.join(nested, 'src/b.ts'))).toBe(true);
    expect(scope.allowsRead('/home/u/.claude/projects/x/memory/y.md')).toBe(
      false,
    );
  });

  it('does not let a target root without a manifest widen the read scope', () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-other-'));
    try {
      activateIn(root, 's1', ['src/a.ts']);
      const scope = collectSessionScope([root, elsewhere], 's1', Date.now());
      expect(scope.allowsRead(path.join(elsewhere, 'secret.ts'))).toBe(false);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe('collectManifestScope — tests the manifest names', () => {
  it('makes a violation’s related tests editable', () => {
    // A surviving mutant is filed against the SOURCE file, but it is killed
    // by strengthening a test. Once the lock engaged at the commit rung, a
    // fixer handed mutants could edit nothing that would kill them -- found
    // dogfooding this very change.
    writeActiveViolations('s1-commit', [
      {
        ...v('src/a.ts', 'stryker/survived'),
        relatedTests: ['test/a.test.ts'],
      },
    ]);
    expect(
      [...collectManifestScope(directory, 's1').files].toSorted((a, b) =>
        a.localeCompare(b),
      ),
    ).toEqual(['src/a.ts', 'test/a.test.ts']);
  });

  it('still never makes a denied file editable through relatedTests', () => {
    writeActiveViolations('s1', [
      { ...v('src/a.ts'), relatedTests: ['package.json'] },
    ]);
    expect([...collectManifestScope(directory, 's1').files]).toEqual([
      'src/a.ts',
    ]);
  });
});

describe('the rule ids of the open manifests (#287)', () => {
  it('collects every rule id the session’s open manifests hold', () => {
    // The refusal log records which findings a fixer was handed when it was
    // refused, so the report can say which rule ids push fixers out of scope.
    writeActiveViolations('s1', [
      v('src/a.ts', 'fallow/code-duplication'),
      v('src/b.ts', 'no-console'),
    ]);
    writeActiveViolations('s1-commit', [v('src/c.ts', 'stryker/survived')]);
    expect(
      [...collectManifestScope(directory, 's1').ruleIds].toSorted((a, b) =>
        a.localeCompare(b),
      ),
    ).toEqual(['fallow/code-duplication', 'no-console', 'stryker/survived']);
  });

  it('keeps the rule id of a violation filed against a denied file', () => {
    // The file is not editable, but the finding was still handed over.
    writeActiveViolations('s1', [v('package.json', 'npm-peers/missing')]);
    expect([...collectManifestScope(directory, 's1').ruleIds]).toEqual([
      'npm-peers/missing',
    ]);
  });

  it('has no rule ids when no manifest is open', () => {
    writeViolations(directory, 's1', [v('src/a.ts', 'no-console')]);
    expect([...collectManifestScope(directory, 's1').ruleIds]).toEqual([]);
  });

  it('has no rule ids when several manifests are ambiguous', () => {
    writeActiveViolations('s1', [v('src/a.ts', 'no-console')]);
    writeActiveViolations('s2', [v('src/b.ts', 'no-console')]);
    expect([...collectManifestScope(directory).ruleIds]).toEqual([]);
  });

  it('has no rule ids when the state directory does not exist', () => {
    expect([
      ...collectManifestScope(path.join(root, 'missing'), 's1').ruleIds,
    ]).toEqual([]);
  });

  it('unions and sorts the rule ids across checkouts, once each', () => {
    const nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    mkdirSync(stateDirectory(nested), { recursive: true });
    writeActiveViolations('s1', [
      v('src/a.ts', 'stryker/survived'),
      v('src/b.ts', 'no-console'),
    ]);
    writeViolations(stateDirectory(nested), 's1-commit', [
      v('src/c.ts', 'no-console'),
      v('src/d.ts', 'fallow/code-duplication'),
    ]);
    writeFileSync(
      path.join(stateDirectory(nested), 's1-commit.pre-fix.json'),
      '[]',
    );
    const scope = collectSessionScope([root, nested], 's1', Date.now());
    expect(scope.ruleIds).toEqual([
      'fallow/code-duplication',
      'no-console',
      'stryker/survived',
    ]);
  });

  it('leaves out the rule ids of a checkout with no open loop', () => {
    const nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    mkdirSync(stateDirectory(nested), { recursive: true });
    writeActiveViolations('s1', [v('src/a.ts', 'no-console')]);
    writeViolations(stateDirectory(nested), 's1', [
      v('src/b.ts', 'stryker/survived'),
    ]);
    const scope = collectSessionScope([root, nested], 's1', Date.now());
    expect(scope.ruleIds).toEqual(['no-console']);
  });
});

describe('the open manifest ids (#287)', () => {
  it('names the selected open manifests, sorted', () => {
    writeActiveViolations('s1-commit', [v('src/b.ts')]);
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeActiveViolations('s2', [v('src/c.ts')]);
    expect(collectManifestScope(directory, 's1').manifestIds).toEqual([
      's1',
      's1-commit',
    ]);
  });

  it('names the one open manifest when there is no session id', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    expect(collectManifestScope(directory).manifestIds).toEqual(['s1']);
  });

  it('names none when several are open and there is no session id', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeActiveViolations('s2', [v('src/b.ts')]);
    expect(collectManifestScope(directory).manifestIds).toEqual([]);
  });

  it('names none when the state directory does not exist', () => {
    expect(
      collectManifestScope(path.join(root, 'missing'), 's1').manifestIds,
    ).toEqual([]);
  });

  it('names a manifest whose violations all name denied files', () => {
    writeActiveViolations('s1', [v('package.json')]);
    expect(collectManifestScope(directory, 's1').manifestIds).toEqual(['s1']);
  });
});

function lineFor(id: string): string | undefined {
  return fixerCheckLine(path.join('.guardrails', 'state', `${id}.last.json`));
}

describe('the check lines of the open manifests (#287)', () => {
  it('gives one line for one open Stop manifest', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    expect(collectSessionScope([root], 's1', Date.now()).checkLines).toEqual([
      lineFor('s1'),
    ]);
  });

  it('gives two lines for an open Stop and commit manifest', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeActiveViolations('s1-commit', [v('src/b.ts')]);
    expect(collectSessionScope([root], 's1', Date.now()).checkLines).toEqual([
      lineFor('s1'),
      lineFor('s1-commit'),
    ]);
  });

  it('does not list another session’s open manifest', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeActiveViolations('s2', [v('src/b.ts')]);
    writeActiveViolations('s2-commit', [v('src/b.ts')]);
    expect(collectSessionScope([root], 's1', Date.now()).checkLines).toEqual([
      lineFor('s1'),
    ]);
  });

  it('does not list a manifest with no marker', () => {
    writeViolations(directory, 's1', [v('src/a.ts')]);
    expect(collectSessionScope([root], 's1', Date.now()).checkLines).toEqual(
      [],
    );
  });

  it('does not list a rung manifest whose marker is past the TTL', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts')]);
    const marker = path.join(directory, 's1-commit.pre-fix.json');
    const now = Date.now();
    const old = (now - LEASE_TTL_MS - 1000) / 1000;
    utimesSync(marker, old, old);
    expect(collectSessionScope([root], 's1', now).checkLines).toEqual([]);
  });

  it('gives none with no session id and two open manifests', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeActiveViolations('s2', [v('src/b.ts')]);
    expect(
      collectSessionScope([root], undefined, Date.now()).checkLines,
    ).toEqual([]);
  });

  it('gives none for a loop open only in a second root', () => {
    // A line for another checkout names a path relative to THAT checkout,
    // which would be wrong when run from this cwd.
    const nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    mkdirSync(stateDirectory(nested), { recursive: true });
    activateIn(nested, 's1', ['src/a.ts']);
    const scope = collectSessionScope([root, nested], 's1', Date.now());
    expect(scope.active).toBe(true);
    expect(scope.checkLines).toEqual([]);
  });

  it('gives only the first root’s line when both roots hold a loop', () => {
    const nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    mkdirSync(stateDirectory(nested), { recursive: true });
    activateIn(nested, 's1-commit', ['src/a.ts']);
    activateIn(root, 's1', ['src/b.ts']);
    expect(
      collectSessionScope([root, nested], 's1', Date.now()).checkLines,
    ).toEqual([lineFor('s1')]);
  });

  it('gives none for an id holding an unsafe character', () => {
    writeActiveViolations('s 1', [v('src/a.ts')]);
    const scope = collectSessionScope([root], 's 1', Date.now());
    expect(scope.active).toBe(true);
    expect(scope.checkLines).toEqual([]);
  });

  it('gives none when no loop is open', () => {
    expect(collectSessionScope([root], 's1', Date.now()).checkLines).toEqual(
      [],
    );
  });
});

/**
The line naming manifest `id` of checkout `checkout` by its absolute path.
*/
function absoluteLineFor(checkout: string, id: string): string | undefined {
  return fixerCheckLine(
    path.join(checkout, '.guardrails', 'state', `${id}.last.json`),
  );
}

describe('the absolute check lines (#287, decision 11)', () => {
  it('names each open manifest of every root by its absolute path', () => {
    const nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    mkdirSync(stateDirectory(nested), { recursive: true });
    activateIn(nested, 's1-commit', ['src/a.ts']);
    activateIn(root, 's1', ['src/b.ts']);
    const scope = collectSessionScope([root, nested], 's1', Date.now());
    expect(scope.absoluteCheckLines).toEqual([
      absoluteLineFor(root, 's1'),
      absoluteLineFor(nested, 's1-commit'),
    ]);
    expect(scope.checkLines).toEqual([lineFor('s1')]);
  });

  it('does not list another session’s open manifest', () => {
    writeActiveViolations('s1', [v('src/a.ts')]);
    writeActiveViolations('s2-commit', [v('src/b.ts')]);
    expect(
      collectSessionScope([root], 's1', Date.now()).absoluteCheckLines,
    ).toEqual([absoluteLineFor(root, 's1')]);
  });

  it('gives none for an id holding an unsafe character', () => {
    writeActiveViolations('s 1', [v('src/a.ts')]);
    expect(
      collectSessionScope([root], 's 1', Date.now()).absoluteCheckLines,
    ).toEqual([]);
  });

  it('gives none when no loop is open', () => {
    expect(
      collectSessionScope([root], 's1', Date.now()).absoluteCheckLines,
    ).toEqual([]);
  });
});

describe('manifestRung (#287)', () => {
  it.each([
    ['s1-commit', 'commit'],
    ['s1-push', 'push'],
    ['s1-ci', 'ci'],
    ['nosession-commit', 'commit'],
    ['123e4567-e89b-12d3-a456-426614174000', 'stop'],
    ['123e4567-e89b-12d3-a456-426614174000-commit', 'commit'],
    ['s1', 'stop'],
    ['s1-other', 'stop'],
    ['s1commit', 'stop'],
  ] as const)('reads %s as the %s rung', (id, rung) => {
    expect(manifestRung(id)).toBe(rung);
  });
});

const CLONE = 'fallow/code-duplication';

function grantsOf(sessionId = 's1', now = Date.now()) {
  return collectSessionScope([root], sessionId, now).grants;
}

describe('the add-only grant each root offers (#287)', () => {
  it('is structural-only for a manifest of clone findings', () => {
    writeActiveViolations('s1-commit', [
      v('src/a.ts', CLONE),
      v('src/b.tsx', CLONE),
    ]);
    expect(grantsOf()).toEqual([
      {
        root: path.resolve(root),
        isStructuralOnly: true,
        manifestIds: ['s1-commit'],
        extensions: new Set(['.ts', '.tsx']),
        record: { kind: 'absent' },
      },
    ]);
  });

  it('lowercases the extensions', () => {
    writeActiveViolations('s1-commit', [v('src/A.TS', CLONE)]);
    expect(grantsOf()[0]?.extensions).toEqual(new Set(['.ts']));
  });

  it('is not structural-only for a mixed manifest', () => {
    writeActiveViolations('s1-commit', [
      v('src/a.ts', CLONE),
      v('src/b.ts', 'ts/2322'),
    ]);
    expect(grantsOf()[0]?.isStructuralOnly).toBe(false);
  });

  it('is not structural-only beside a second open manifest of another rule', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    writeActiveViolations('s1', [v('src/b.ts', 'ts/2322')]);
    const [grant] = grantsOf();
    expect(grant?.isStructuralOnly).toBe(false);
    expect(grant?.manifestIds).toEqual(['s1', 's1-commit']);
  });

  it('is not structural-only for an empty manifest', () => {
    writeActiveViolations('s1-commit', []);
    expect(grantsOf()[0]?.isStructuralOnly).toBe(false);
  });

  it('reads no record where the grant cannot apply', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', 'ts/2322')]);
    saveLoopAdditions(directory, 's1-commit', {
      created: ['src/x.ts'],
      addedTo: [],
      isClosed: false,
    });
    expect(grantsOf()[0]?.record).toBeUndefined();
  });

  it('reads no record when two structural manifests are open', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    writeActiveViolations('s1', [v('src/b.ts', CLONE)]);
    const [grant] = grantsOf();
    expect(grant?.isStructuralOnly).toBe(true);
    expect(grant?.record).toBeUndefined();
  });

  it('gives no loop for a rung marker past the TTL', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    const marker = path.join(directory, 's1-commit.pre-fix.json');
    const now = Date.now();
    const old = (now - LEASE_TTL_MS - 1000) / 1000;
    utimesSync(marker, old, old);
    expect(grantsOf('s1', now)).toEqual([]);
  });

  it("does not read another session's record", () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    writeActiveViolations('s2-commit', [v('src/a.ts', CLONE)]);
    saveLoopAdditions(directory, 's2-commit', {
      created: ['src/x.ts'],
      addedTo: [],
      isClosed: false,
    });
    expect(grantsOf()[0]?.record).toEqual({ kind: 'absent' });
  });

  it('reads the open record of its own manifest', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    const record = {
      created: ['src/x.ts'],
      addedTo: ['src/util.ts'],
      isClosed: false,
    };
    saveLoopAdditions(directory, 's1-commit', record);
    expect(grantsOf()[0]?.record).toEqual({ kind: 'record', record });
  });

  it('reads a closed record as an empty open one', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    saveLoopAdditions(directory, 's1-commit', {
      created: ['src/x.ts'],
      addedTo: ['src/util.ts'],
      isClosed: true,
    });
    expect(grantsOf()[0]?.record).toEqual({
      kind: 'record',
      record: { created: [], addedTo: [], isClosed: false },
    });
  });

  it('passes an unreadable record on as unreadable', () => {
    writeActiveViolations('s1-commit', [v('src/a.ts', CLONE)]);
    writeFileSync(path.join(directory, 's1-commit.added.json'), '{');
    expect(grantsOf()[0]?.record).toEqual({ kind: 'unreadable' });
  });

  it('lists one entry per root with an open loop', () => {
    const nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    activateIn(nested, 's1-commit', ['src/a.ts']);
    const grants = collectSessionScope([root, nested], 's1', Date.now()).grants;
    expect(grants.map((grant) => grant.root)).toEqual([path.resolve(nested)]);
  });
});
