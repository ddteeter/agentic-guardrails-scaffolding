import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  computeFingerprint,
  serializeFingerprint,
} from '../../src/verify/cache-fingerprint.js';
import type { ImportersOf } from '../../src/verify/importing-tests.js';
import { parseIncrementalCache } from '../../src/verify/incremental-cache.js';
import {
  prepareIncrementalCache,
  staleCacheNotice,
  type CacheRun,
} from '../../src/verify/prepare-cache.js';

const ROOT = '/repo';
const CACHE = path.join(ROOT, 'reports', 'stryker-incremental.json');
const SIDECAR = path.join(
  ROOT,
  'reports',
  'stryker-incremental.fingerprint.json',
);
const STRYKER_MANIFEST = path.join(
  ROOT,
  'node_modules',
  '@stryker-mutator',
  'core',
  'package.json',
);
const CONFIG = '{"testRunner":"vitest"}';
const LOCK = '{"lockfileVersion":3}';

function missing(file: string): Error {
  return new Error(`ENOENT: ${file}`);
}

interface Entry {
  contents: string;
  mtime: number;
}

/**
An in-memory filesystem behind the four seams, recording every write.
*/
function memoryFs(initial: Record<string, string | Entry>) {
  const files = new Map<string, Entry>(
    Object.entries(initial).map(([file, value]) => [
      file,
      typeof value === 'string' ? { contents: value, mtime: 1000 } : value,
    ]),
  );
  const stats: string[] = [];
  return {
    files,
    stats,
    seams: {
      repoRoot: ROOT,
      readFile: (file: string) => {
        const entry = files.get(file);
        return entry === undefined
          ? Promise.reject(missing(file))
          : Promise.resolve(entry.contents);
      },
      writeFile: (file: string, contents: string) => {
        files.set(file, { contents, mtime: 9999 });
        return Promise.resolve();
      },
      removeFile: (file: string) => {
        files.delete(file);
        return Promise.resolve();
      },
      fileModifiedTime: (file: string) => {
        stats.push(file);
        const entry = files.get(file);
        return entry === undefined
          ? Promise.reject(missing(file))
          : Promise.resolve(entry.mtime);
      },
    },
  };
}

function sidecar(config = CONFIG): string {
  const fingerprint = computeFingerprint({
    strykerVersion: '10.0.0',
    config,
    dependencies: {
      lockfiles: [{ name: 'package-lock.json', contents: LOCK }],
    },
  });
  if (fingerprint === undefined) {
    throw new Error('no fingerprint');
  }
  return serializeFingerprint(fingerprint);
}

function pinnedSidecar(pins: readonly string[]): string {
  const fingerprint = computeFingerprint({
    strykerVersion: '10.0.0',
    config: CONFIG,
    dependencies: { pins },
  });
  if (fingerprint === undefined) {
    throw new Error('no fingerprint');
  }
  return serializeFingerprint(fingerprint);
}

function mutant(status: string, killedBy: string[], line = 1): unknown {
  return {
    id: String(line),
    mutatorName: 'ConditionalExpression',
    status,
    location: { start: { line, column: 1 }, end: { line, column: 5 } },
    killedBy,
    coveredBy: killedBy.length > 0 ? killedBy : ['0'],
  };
}

/** A cache over `src/a.ts` (killed by a.test.ts, plus one survivor) and
`src/b.ts` (killed by b.test.ts). */
function cacheJson(): string {
  return JSON.stringify({
    schemaVersion: '1.0',
    files: {
      'src/a.ts': {
        language: 'typescript',
        source: 'a',
        mutants: [mutant('Killed', ['0']), mutant('Survived', [], 2)],
      },
      'src/b.ts': {
        language: 'typescript',
        source: 'b',
        mutants: [mutant('Killed', ['1'])],
      },
    },
    testFiles: {
      'a.test.ts': { tests: [{ id: '0', name: 'a' }] },
      'b.test.ts': { tests: [{ id: '1', name: 'b' }] },
    },
  });
}

/**
A repo whose cache, sidecar and inputs all agree; tests older than it.
*/
function healthyRepo(overrides: Record<string, string | Entry> = {}) {
  return memoryFs({
    [CACHE]: { contents: cacheJson(), mtime: 5000 },
    [SIDECAR]: sidecar(),
    [STRYKER_MANIFEST]: '{"version":"10.0.0"}',
    [path.join(ROOT, 'package-lock.json')]: LOCK,
    [path.join(ROOT, 'a.test.ts')]: { contents: '', mtime: 1000 },
    [path.join(ROOT, 'b.test.ts')]: { contents: '', mtime: 1000 },
    ...overrides,
  });
}

/**
Why the seed is off in a repo that configures none (#236).
*/
const SEED_NOT_SET = 'mutationCache.seedFrom is not set';

const run: CacheRun = {
  mutateFiles: ['src/a.ts', 'src/b.ts'],
  changedFiles: ['src/a.ts', 'src/b.ts'],
  strykerConfig: CONFIG,
  canThisRunReportCoverage: true,
  invalidation: 'targeted',
};

/**
What is left in the cache file, as `file → statuses`, or `undefined`.
*/
function kept(files: Map<string, Entry>): Record<string, string[]> | undefined {
  const entry = files.get(CACHE);
  const cache = entry && parseIncrementalCache(entry.contents);
  if (cache === undefined) {
    return undefined;
  }
  return Object.fromEntries(
    [...cache.files].map(([file, { mutants }]) => [
      file,
      mutants.map((each) => each.status),
    ]),
  );
}

/**
A fresh worktree: no cache, no sidecar, and a seed on offer.
*/
function freshWorktree(seedJson: string | undefined) {
  const fs = healthyRepo();
  fs.files.delete(CACHE);
  fs.files.delete(SIDECAR);
  // As the seed's own test file is in a checkout that contains CI's commit.
  fs.files.set(path.join(ROOT, 'c.test.ts'), { contents: 'ci', mtime: 1000 });
  const fingerprints: unknown[] = [];
  const seams = {
    ...fs.seams,
    seed: (fingerprint: unknown) => {
      fingerprints.push(fingerprint);
      return Promise.resolve(
        seedJson === undefined ? { why: 'none on offer' } : { seed: seedJson },
      );
    },
  };
  return {
    ...fs,
    seams,
    seedCalls: () => fingerprints.length,
    fingerprints,
  };
}

/**
An old checkout: its own healthy cache, and a seed on offer too.
*/
function oldCheckout(seedJson: string) {
  const fresh = freshWorktree(seedJson);
  fresh.files.set(CACHE, { contents: cacheJson(), mtime: 5000 });
  fresh.files.set(SIDECAR, { contents: sidecar(), mtime: 5000 });
  return fresh;
}

/**
A CI seed over `src/a.ts`, `src/b.ts` and `src/c.ts`, each with one kill
per line in `lines`, all by `c.test.ts` unless `killer` says otherwise.
*/
function ciSeed(lines: number[], killer = 'c.test.ts'): string {
  const mutants = lines.map((line) => mutant('Killed', ['0'], line));
  return JSON.stringify({
    schemaVersion: '1.0',
    files: Object.fromEntries(
      ['src/a.ts', 'src/b.ts', 'src/c.ts'].map((file) => [
        file,
        { language: 'typescript', source: file, mutants },
      ]),
    ),
    testFiles: { [killer]: { source: 'ci', tests: [{ id: '0', name: 'c' }] } },
  });
}

describe('prepareIncrementalCache', () => {
  it('keeps every kill and drops every survivor when no test changed', async () => {
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(seams, run);
    expect(kept(files)).toEqual({
      'src/a.ts': ['Killed'],
      'src/b.ts': ['Killed'],
    });
  });

  it('drops only the kills whose test file this branch changed (#156)', async () => {
    // The re-ship loop: tests added to a.test.ts to kill the survivor. Its
    // kills go back to stryker; b.test.ts's are reused.
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(seams, {
      ...run,
      changedFiles: [...run.changedFiles, 'a.test.ts'],
    });
    expect(kept(files)).toEqual({ 'src/a.ts': [], 'src/b.ts': ['Killed'] });
  });

  it('treats any changed file the cache names as a test file as changed', async () => {
    // A suite whose files do not follow `*.test.*` naming (a vitest `include`
    // of `*.check.ts`): the cache's own `testFiles` is what says it is a test.
    const { files, seams } = healthyRepo({
      [CACHE]: {
        contents: cacheJson().replaceAll('b.test.ts', 'b.check.ts'),
        mtime: 5000,
      },
      [path.join(ROOT, 'b.check.ts')]: { contents: '', mtime: 1000 },
    });
    await prepareIncrementalCache(seams, {
      ...run,
      changedFiles: [...run.changedFiles, 'b.check.ts'],
    });
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'], 'src/b.ts': [] });
  });

  it('treats a cached test file edited after the cache as changed', async () => {
    // Outside this run's changed set — an unstaged edit under commit scope —
    // but newer than the cache, so the cache was not measured against it.
    const { files, seams } = healthyRepo({
      [path.join(ROOT, 'b.test.ts')]: { contents: '', mtime: 5000 },
    });
    await prepareIncrementalCache(seams, run);
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'], 'src/b.ts': [] });
  });

  it('treats a cached test file that no longer exists as changed', async () => {
    const { files, seams } = healthyRepo();
    files.delete(path.join(ROOT, 'b.test.ts'));
    await prepareIncrementalCache(seams, run);
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'], 'src/b.ts': [] });
  });

  it('treats every cached test as changed when the cache cannot be stat-ed', async () => {
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(
      {
        ...seams,
        fileModifiedTime: (file) =>
          file === CACHE
            ? Promise.reject(new Error('EACCES'))
            : seams.fileModifiedTime(file),
      },
      run,
    );
    expect(kept(files)).toEqual({ 'src/a.ts': [], 'src/b.ts': [] });
  });

  it('stats each cached test file against the repo root', async () => {
    const { stats, seams } = healthyRepo();
    await prepareIncrementalCache(seams, run);
    expect(stats.toSorted((a, b) => a.localeCompare(b))).toEqual([
      path.join(ROOT, 'a.test.ts'),
      path.join(ROOT, 'b.test.ts'),
      CACHE,
    ]);
  });

  it('drops the files this run does not mutate and keeps the rest', async () => {
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(seams, { ...run, mutateFiles: ['src/a.ts'] });
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'] });
  });

  it.each([
    ['a test helper', 'test/helpers.ts'],
    ['a setup file', 'vitest.setup.ts'],
    ['a snapshot', 'src/__snapshots__/a.test.ts.snap'],
  ])('discards the whole cache when %s changed', async (_label, file) => {
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(seams, {
      ...run,
      changedFiles: [...run.changedFiles, file],
    });
    expect(files.has(CACHE)).toBe(false);
  });

  it.each([
    [
      'the stryker config',
      { strykerConfig: '{"testRunner":"vitest","timeoutMS":1}' },
    ],
  ])('discards the whole cache when %s changed', async (_label, overrides) => {
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(seams, { ...run, ...overrides });
    expect(files.has(CACHE)).toBe(false);
  });

  it.each([
    ['the stryker version', { [STRYKER_MANIFEST]: '{"version":"10.1.1"}' }],
    ['the lockfile', { [path.join(ROOT, 'package-lock.json')]: '{}' }],
    ['the sidecar is malformed', { [SIDECAR]: 'nope' }],
    ['the stryker version is unreadable', { [STRYKER_MANIFEST]: '{}' }],
  ])('discards the whole cache when %s changes', async (_label, overrides) => {
    const { files, seams } = healthyRepo(overrides);
    await prepareIncrementalCache(seams, run);
    expect(files.has(CACHE)).toBe(false);
  });

  it('keeps the cache when only options that judge no mutant changed (#177)', async () => {
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(seams, {
      ...run,
      strykerConfig:
        '{"testRunner":"vitest","mutate":["src/other.ts"],"reporters":["html"]}',
    });
    expect(kept(files)).toEqual({
      'src/a.ts': ['Killed'],
      'src/b.ts': ['Killed'],
    });
  });

  describe('with the dependency pins readable (#177)', () => {
    const PINS = ['vitest@4.1.10', 'zod@4.1.0'];

    it('keeps the cache across a lockfile change the pins do not see', async () => {
      const { files, seams } = healthyRepo({
        [SIDECAR]: pinnedSidecar(PINS),
        [path.join(ROOT, 'package-lock.json')]: '{"prettier":"bumped"}',
      });
      await prepareIncrementalCache(
        { ...seams, dependencyPins: () => Promise.resolve(PINS) },
        run,
      );
      expect(files.has(CACHE)).toBe(true);
    });

    it('discards the whole cache when a pinned version changed', async () => {
      const { files, seams } = healthyRepo({ [SIDECAR]: pinnedSidecar(PINS) });
      await prepareIncrementalCache(
        {
          ...seams,
          dependencyPins: () => Promise.resolve(['vitest@4.2.0', 'zod@4.1.0']),
        },
        run,
      );
      expect(files.has(CACHE)).toBe(false);
    });

    it('stamps the pins, not the lockfile, on the sidecar it writes', async () => {
      const { files, seams } = healthyRepo();
      await prepareIncrementalCache(
        { ...seams, dependencyPins: () => Promise.resolve(PINS) },
        run,
      );
      expect(files.get(SIDECAR)?.contents).toBe(pinnedSidecar(PINS));
    });

    it('falls back to the lockfile when the pins cannot be read', async () => {
      const { files, seams } = healthyRepo();
      await prepareIncrementalCache(
        { ...seams, dependencyPins: () => Promise.resolve(undefined) },
        run,
      );
      expect(files.has(CACHE)).toBe(true);
      expect(files.get(SIDECAR)?.contents).toBe(sidecar());
    });
  });

  it('discards the whole cache when its sidecar is missing', async () => {
    const { files, seams } = healthyRepo();
    files.delete(SIDECAR);
    await prepareIncrementalCache(seams, run);
    expect(files.has(CACHE)).toBe(false);
  });

  it('finds stryker installed in a parent directory, as a workspace hoists it', async () => {
    const { files, seams } = healthyRepo();
    files.delete(STRYKER_MANIFEST);
    files.set(
      path.join(
        '/',
        'node_modules',
        '@stryker-mutator',
        'core',
        'package.json',
      ),
      { contents: '{"version":"10.0.0"}', mtime: 0 },
    );
    await prepareIncrementalCache(seams, run);
    expect(kept(files)).toEqual({
      'src/a.ts': ['Killed'],
      'src/b.ts': ['Killed'],
    });
  });

  it('writes the fingerprint of this run beside the cache', async () => {
    // A cold run writes no sidecar of its own, so without this the NEXT run
    // would find none and discard the cache this one is about to write.
    const { files, seams } = healthyRepo();
    files.delete(SIDECAR);
    await prepareIncrementalCache(seams, run);
    expect(files.get(SIDECAR)?.contents).toBe(sidecar());
  });

  it('removes the sidecar when this run has no fingerprint', async () => {
    const { files, seams } = healthyRepo({ [STRYKER_MANIFEST]: '{}' });
    await prepareIncrementalCache(seams, run);
    expect(files.has(SIDECAR)).toBe(false);
  });

  it('deletes the cache when this run cannot report per-test coverage', async () => {
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(seams, {
      ...run,
      canThisRunReportCoverage: false,
    });
    expect(files.has(CACHE)).toBe(false);
  });

  it('deletes a cache that recorded no per-test coverage in this run’s files', async () => {
    const { files, seams } = healthyRepo({
      [CACHE]: JSON.stringify({
        files: {
          'src/a.ts': {
            mutants: [
              {
                mutatorName: 'BlockStatement',
                status: 'Survived',
                location: { start: { line: 1, column: 1 } },
              },
            ],
          },
        },
      }),
    });
    await prepareIncrementalCache(seams, run);
    expect(files.has(CACHE)).toBe(false);
  });

  it('deletes a cache that does not parse', async () => {
    const { files, seams } = healthyRepo({ [CACHE]: '{"files":"nope"}' });
    await prepareIncrementalCache(seams, run);
    expect(files.has(CACHE)).toBe(false);
  });

  it('writes no cache when there is none to read', async () => {
    const { files, seams } = healthyRepo();
    files.delete(CACHE);
    await prepareIncrementalCache(seams, run);
    expect(files.has(CACHE)).toBe(false);
    // ...but still stamps the fingerprint for the cache the run will write.
    expect(files.has(SIDECAR)).toBe(true);
  });

  it('deletes the cache when the rewrite cannot be written', async () => {
    // Left in place, the UNFILTERED cache would be reused whole.
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(
      {
        ...seams,
        writeFile: (file, contents) =>
          file === CACHE
            ? Promise.reject(new Error('ENOSPC'))
            : seams.writeFile(file, contents),
      },
      run,
    );
    expect(files.has(CACHE)).toBe(false);
  });

  it('survives a sidecar that cannot be written', async () => {
    // The next run then finds no matching sidecar and goes cold — safe.
    const { files, seams } = healthyRepo();
    await prepareIncrementalCache(
      {
        ...seams,
        writeFile: (file, contents) =>
          file === SIDECAR
            ? Promise.reject(new Error('ENOSPC'))
            : seams.writeFile(file, contents),
      },
      run,
    );
    expect(kept(files)).toEqual({
      'src/a.ts': ['Killed'],
      'src/b.ts': ['Killed'],
    });
  });

  describe('under invalidation: any-test-change', () => {
    const anyChange: CacheRun = { ...run, invalidation: 'any-test-change' };

    it('discards the whole cache once a changed test is newer than it', async () => {
      const { files, seams } = healthyRepo({
        [path.join(ROOT, 'a.test.ts')]: { contents: '', mtime: 6000 },
      });
      const outcome = await prepareIncrementalCache(seams, {
        ...anyChange,
        changedFiles: [...run.changedFiles, 'a.test.ts'],
      });
      expect(files.has(CACHE)).toBe(false);
      expect(outcome).toEqual({
        local: 'discarded',
        seed: 'off',
        seedWhy: SEED_NOT_SET,
        why: 'this change set invalidates it',
      });
    });

    it('keeps the whole cache, survivors included, while no test changed', async () => {
      // The behaviour before #156, kept as-is for a consumer who opts into it.
      const { files, seams } = healthyRepo();
      await prepareIncrementalCache(seams, {
        ...anyChange,
        changedFiles: [...run.changedFiles, 'a.test.ts'],
      });
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed', 'Survived'],
        'src/b.ts': ['Killed'],
      });
    });

    it('still drops the files this run does not mutate', async () => {
      const { files, seams } = healthyRepo();
      await prepareIncrementalCache(seams, {
        ...anyChange,
        mutateFiles: ['src/b.ts'],
      });
      expect(kept(files)).toEqual({ 'src/b.ts': ['Killed'] });
    });

    it('still discards the cache when a setup file changed', async () => {
      const { files, seams } = healthyRepo();
      await prepareIncrementalCache(seams, {
        ...anyChange,
        changedFiles: [...run.changedFiles, 'vitest.setup.ts'],
      });
      expect(files.has(CACHE)).toBe(false);
    });
  });

  describe('seeding a missing cache (#157)', () => {
    it('writes the seed as the cache, and rewrites it like a local one', async () => {
      // Survivors dropped: the seed passes the same targeted rule.
      const { files, seams } = freshWorktree(cacheJson());
      await prepareIncrementalCache(seams, run);
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed'],
        'src/b.ts': ['Killed'],
      });
    });

    it('stamps the seed with this checkout’s fingerprint', async () => {
      // So the NEXT run reads it as its own local cache.
      const { files, seams } = freshWorktree(cacheJson());
      await prepareIncrementalCache(seams, run);
      expect(files.get(SIDECAR)?.contents).toBe(sidecar());
    });

    it('reuses a seed whatever sidecar was lying around', async () => {
      const { files, seams } = freshWorktree(cacheJson());
      files.set(SIDECAR, { contents: sidecar('{"other":true}'), mtime: 0 });
      await prepareIncrementalCache(seams, run);
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed'],
        'src/b.ts': ['Killed'],
      });
    });

    it('drops a seeded kill whose test this branch changed', async () => {
      const { files, seams } = freshWorktree(cacheJson());
      await prepareIncrementalCache(seams, {
        ...run,
        changedFiles: [...run.changedFiles, 'a.test.ts'],
      });
      expect(kept(files)).toEqual({ 'src/a.ts': [], 'src/b.ts': ['Killed'] });
    });

    it('cuts a seed to this run’s files', async () => {
      const { files, seams } = freshWorktree(cacheJson());
      await prepareIncrementalCache(seams, {
        ...run,
        mutateFiles: ['src/a.ts'],
      });
      expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'] });
    });

    it('runs cold when no seed came back', async () => {
      const { files, seams } = freshWorktree(undefined);
      await prepareIncrementalCache(seams, run);
      expect(files.has(CACHE)).toBe(false);
      expect(files.get(SIDECAR)?.contents).toBe(sidecar());
    });

    it('runs cold when the seed cannot be written', async () => {
      const { files, seams } = freshWorktree(cacheJson());
      await prepareIncrementalCache(
        {
          ...seams,
          writeFile: (file, contents) =>
            file === CACHE
              ? Promise.reject(new Error('ENOSPC'))
              : seams.writeFile(file, contents),
        },
        run,
      );
      expect(files.has(CACHE)).toBe(false);
    });

    it('does not fetch a seed while the local cache holds every in-scope file', async () => {
      // The download is the cost: nothing to seed, nothing to fetch.
      const { files, seams, seedCalls } = oldCheckout(ciSeed([1]));
      await prepareIncrementalCache(seams, run);
      expect(seedCalls()).toBe(0);
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed'],
        'src/b.ts': ['Killed'],
      });
    });

    it('seeds only the in-scope files the local cache lacks — a new branch in an old checkout', async () => {
      const { files, seams, seedCalls } = oldCheckout(ciSeed([1, 2]));
      await prepareIncrementalCache(seams, {
        ...run,
        mutateFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      });
      expect(seedCalls()).toBe(1);
      // a and b stay as the local cache had them (one kill each); c is the
      // seed's (two kills).
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed'],
        'src/b.ts': ['Killed'],
        'src/c.ts': ['Killed', 'Killed'],
      });
    });

    it('keeps every seeded kill traceable to its own test once merged', async () => {
      const { files, seams } = oldCheckout(ciSeed([1]));
      await prepareIncrementalCache(seams, {
        ...run,
        mutateFiles: ['src/a.ts', 'src/c.ts'],
      });
      const cache = parseIncrementalCache(files.get(CACHE)?.contents ?? '');
      const killers = ['src/a.ts', 'src/c.ts'].map((file) =>
        cache?.testFileOf.get(
          cache.files.get(file)?.mutants[0]?.killedBy[0] ?? '',
        ),
      );
      expect(killers).toEqual(['a.test.ts', 'c.test.ts']);
    });

    it('passes this checkout’s fingerprint to the seed', async () => {
      const { seams, fingerprints } = freshWorktree(cacheJson());
      await prepareIncrementalCache(seams, run);
      expect(fingerprints).toEqual([
        computeFingerprint({
          strykerVersion: '10.0.0',
          config: CONFIG,
          dependencies: {
            lockfiles: [{ name: 'package-lock.json', contents: LOCK }],
          },
        }),
      ]);
    });

    it('seeds every file of a local cache just discarded for its fingerprint', async () => {
      const { files, seams } = oldCheckout(ciSeed([1, 2]));
      files.set(SIDECAR, { contents: sidecar('{"other":true}'), mtime: 0 });
      await prepareIncrementalCache(seams, run);
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed', 'Killed'],
        'src/b.ts': ['Killed', 'Killed'],
      });
    });

    it('keeps a local file whose kills were all dropped, rather than seeding it', async () => {
      // The local entry still exists, so the seed is not asked for it.
      const { files, seams, seedCalls } = oldCheckout(ciSeed([1, 2]));
      await prepareIncrementalCache(seams, {
        ...run,
        changedFiles: [...run.changedFiles, 'a.test.ts'],
      });
      expect(seedCalls()).toBe(0);
      expect(kept(files)).toEqual({ 'src/a.ts': [], 'src/b.ts': ['Killed'] });
    });

    it('does not trust a seeded kill by a test file the local cache holds at another source', async () => {
      const { files, seams } = oldCheckout(ciSeed([1], 'a.test.ts'));
      await prepareIncrementalCache(seams, {
        ...run,
        mutateFiles: ['src/a.ts', 'src/c.ts'],
      });
      expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'], 'src/c.ts': [] });
    });

    it('does not judge a seeded kill by the local cache’s timestamp', async () => {
      // c.test.ts is newer than the local cache, but this branch did not
      // change it: the seed was measured at CI, not when the cache was written.
      const { files, seams } = oldCheckout(ciSeed([1]));
      files.set(path.join(ROOT, 'c.test.ts'), {
        contents: 'ci',
        mtime: 8000,
      });
      await prepareIncrementalCache(seams, {
        ...run,
        mutateFiles: ['src/a.ts', 'src/c.ts'],
      });
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed'],
        'src/c.ts': ['Killed'],
      });
    });

    it('keeps the local cache alone when the seed cannot be merged into it', async () => {
      // One test id declared twice in one report: no merge can vouch for it.
      const seed = JSON.parse(ciSeed([1])) as Record<string, unknown>;
      seed.testFiles = {
        'c.test.ts': {
          tests: [
            { id: '0', name: 'c' },
            { id: '0', name: 'd' },
          ],
        },
      };
      const { files, seams } = oldCheckout(JSON.stringify(seed));
      const outcome = await prepareIncrementalCache(seams, {
        ...run,
        mutateFiles: ['src/a.ts', 'src/c.ts'],
      });
      expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'] });
      expect(outcome).toEqual({
        local: 'kept',
        seed: 'refused',
        why: 'it could not be merged into the local cache',
      });
    });

    it('drops a seed whose own scope shows no per-test coverage', async () => {
      const seed = JSON.parse(ciSeed([1])) as {
        files: Record<string, { mutants: Record<string, unknown>[] }>;
      };
      for (const entry of Object.values(seed.files)) {
        for (const each of entry.mutants) {
          each.coveredBy = [];
        }
      }
      const { files, seams } = freshWorktree(JSON.stringify(seed));
      const outcome = await prepareIncrementalCache(seams, run);
      expect(files.has(CACHE)).toBe(false);
      expect(outcome).toEqual({
        local: 'none',
        seed: 'refused',
        why: 'it holds no per-test coverage',
      });
    });

    it('under any-test-change, drops a seed once this branch changed any test', async () => {
      const { files, seams, seedCalls } = freshWorktree(cacheJson());
      await prepareIncrementalCache(seams, {
        ...run,
        invalidation: 'any-test-change',
        changedFiles: [...run.changedFiles, 'a.test.ts'],
      });
      expect(seedCalls()).toBe(0);
      expect(files.has(CACHE)).toBe(false);
    });

    it('under any-test-change, keeps a seed when this branch changed no test', async () => {
      const { files, seams } = freshWorktree(cacheJson());
      await prepareIncrementalCache(seams, {
        ...run,
        invalidation: 'any-test-change',
      });
      // Whole, survivor included, as a local cache is kept under this rule.
      expect(kept(files)).toEqual({
        'src/a.ts': ['Killed', 'Survived'],
        'src/b.ts': ['Killed'],
      });
    });

    it('fetches a seed in place of an empty cache file', async () => {
      const { files, seams, seedCalls } = freshWorktree(cacheJson());
      files.set(CACHE, { contents: '', mtime: 5000 });
      await prepareIncrementalCache(seams, run);
      expect(seedCalls()).toBe(1);
    });

    it('does not fetch a seed this run could not use', async () => {
      // No coverage, or no fingerprint to stamp it with: the seed would be
      // discarded unread, so the download is not worth waiting on.
      const noCoverage = freshWorktree(cacheJson());
      await prepareIncrementalCache(noCoverage.seams, {
        ...run,
        canThisRunReportCoverage: false,
      });
      const noStryker = freshWorktree(cacheJson());
      noStryker.files.delete(STRYKER_MANIFEST);
      await prepareIncrementalCache(noStryker.seams, run);
      const supportChanged = freshWorktree(cacheJson());
      await prepareIncrementalCache(supportChanged.seams, {
        ...run,
        changedFiles: [...run.changedFiles, 'test/setup.ts'],
      });
      expect([
        noCoverage.seedCalls(),
        noStryker.seedCalls(),
        supportChanged.seedCalls(),
      ]).toEqual([0, 0, 0]);
      expect(noStryker.files.has(CACHE)).toBe(false);
    });
  });
});

describe('prepareIncrementalCache says what it did (#176)', () => {
  it('kept the local cache, with no seed configured', async () => {
    const { seams } = healthyRepo();
    expect(await prepareIncrementalCache(seams, run)).toEqual({
      local: 'kept',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
    });
  });

  it('had no local cache', async () => {
    const { files, seams } = healthyRepo();
    files.delete(CACHE);
    expect(await prepareIncrementalCache(seams, run)).toEqual({
      local: 'none',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
    });
  });

  it.each<[string, Record<string, string>, string]>([
    [
      'a stryker upgrade',
      { [STRYKER_MANIFEST]: '{"version":"10.1.1"}' },
      'it was measured under a different stryker version (10.0.0, here 10.1.1)',
    ],
    ['an empty sidecar', { [SIDECAR]: '' }, 'its fingerprint is missing'],
    [
      'a sidecar that is not JSON',
      { [SIDECAR]: 'nope' },
      'its fingerprint is not valid JSON',
    ],
    [
      'a sidecar another guardrails-core version wrote (#203)',
      { [SIDECAR]: '{"stryker":"10.0.0","config":"c","lockfile":"l"}' },
      "its fingerprint was written by another guardrails-core version; it clears once main's mutation workflow completes a run on this version",
    ],
    [
      'no installed stryker',
      { [STRYKER_MANIFEST]: '{}' },
      'no installed stryker to fingerprint this checkout',
    ],
  ])(
    'discarded the local cache after %s, and says why',
    async (_label, overrides, why) => {
      const { seams } = healthyRepo(overrides);
      expect(await prepareIncrementalCache(seams, run)).toEqual({
        local: 'discarded',
        seed: 'off',
        seedWhy: SEED_NOT_SET,
        why,
      });
    },
  );

  it('discarded the local cache this change set invalidates', async () => {
    const { seams } = healthyRepo();
    expect(
      await prepareIncrementalCache(seams, {
        ...run,
        invalidation: 'any-test-change',
        changedFiles: [...run.changedFiles, 'test/helpers.ts'],
      }),
    ).toEqual({
      local: 'discarded',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
      why: 'this change set invalidates it',
    });
  });

  it('discarded a local cache a run that cannot report coverage cannot use', async () => {
    const { seams } = healthyRepo();
    expect(
      await prepareIncrementalCache(seams, {
        ...run,
        canThisRunReportCoverage: false,
      }),
    ).toEqual({
      local: 'discarded',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
      why: 'this change set invalidates it',
    });
  });

  it('used a seed in a fresh worktree', async () => {
    const { seams } = freshWorktree(cacheJson());
    expect(await prepareIncrementalCache(seams, run)).toEqual({
      local: 'none',
      seed: 'used',
    });
  });

  it('was refused a seed, and says why', async () => {
    const { seams } = freshWorktree(undefined);
    expect(await prepareIncrementalCache(seams, run)).toEqual({
      local: 'none',
      seed: 'refused',
      why: 'none on offer',
    });
  });

  it('needed no seed when the local cache covers every file', async () => {
    const { seams, seedCalls } = oldCheckout(cacheJson());
    expect(await prepareIncrementalCache(seams, run)).toEqual({
      local: 'kept',
      seed: 'not-needed',
    });
    expect(seedCalls()).toBe(0);
  });

  it('skipped a seed this run could not use', async () => {
    const { seams, seedCalls } = freshWorktree(cacheJson());
    expect(
      await prepareIncrementalCache(seams, {
        ...run,
        changedFiles: [...run.changedFiles, 'test/helpers.ts'],
      }),
    ).toEqual({
      local: 'none',
      seed: 'skipped',
      seedWhy:
        'a test-support file changed, and there is no import graph to trace it',
    });
    expect(seedCalls()).toBe(0);
  });

  it('skipped a seed a run that cannot report coverage would discard, and says why (#236)', async () => {
    const { seams, seedCalls } = freshWorktree(cacheJson());
    expect(
      await prepareIncrementalCache(seams, {
        ...run,
        canThisRunReportCoverage: false,
      }),
    ).toEqual({
      local: 'none',
      seed: 'skipped',
      seedWhy: 'this run cannot report per-test coverage',
    });
    expect(seedCalls()).toBe(0);
  });

  it('turned the seed off with no installed stryker, and says why (#236)', async () => {
    const { seams, files, seedCalls } = freshWorktree(cacheJson());
    files.set(STRYKER_MANIFEST, { contents: '{}', mtime: 1000 });
    expect(await prepareIncrementalCache(seams, run)).toEqual({
      local: 'none',
      seed: 'off',
      seedWhy: 'no installed stryker to fingerprint this checkout',
    });
    expect(seedCalls()).toBe(0);
  });

  it('gives no seed reason for a seed it used, refused or did not need', async () => {
    const used = await prepareIncrementalCache(
      freshWorktree(cacheJson()).seams,
      run,
    );
    const refused = await prepareIncrementalCache(
      freshWorktree(undefined).seams,
      run,
    );
    const notNeeded = await prepareIncrementalCache(
      oldCheckout(cacheJson()).seams,
      run,
    );
    for (const outcome of [used, refused, notNeeded]) {
      expect(outcome).not.toHaveProperty('seedWhy');
    }
  });
});

/**
An `importersOf` seam answering `answer`, recording what it was asked.
*/
function importersSeam(
  answer: Record<string, string[]> | Error | { untraced: string },
): {
  importersOf: ImportersOf;
  asked: { supportFiles: string[]; testFiles: string[] }[];
} {
  const asked: { supportFiles: string[]; testFiles: string[] }[] = [];
  return {
    asked,
    importersOf: (supportFiles, testFiles) => {
      asked.push({
        supportFiles: [...supportFiles],
        testFiles: [...testFiles].toSorted((a, b) => a.localeCompare(b)),
      });
      if (answer instanceof Error) {
        return Promise.reject(answer);
      }
      return Promise.resolve(
        'untraced' in answer
          ? { untraced: String(answer.untraced) }
          : new Map(
              Object.entries(answer).map(([file, tests]) => [
                file,
                new Set(tests),
              ]),
            ),
      );
    },
  };
}

describe('a changed test-support file under targeted invalidation (#197)', () => {
  const helperChanged: CacheRun = {
    ...run,
    changedFiles: [...run.changedFiles, 'test/helpers.ts'],
  };

  it('drops only the kills of the tests that import it', async () => {
    const { files, seams } = healthyRepo();
    const graph = importersSeam({ 'test/helpers.ts': ['a.test.ts'] });
    const outcome = await prepareIncrementalCache(
      { ...seams, importersOf: graph.importersOf },
      helperChanged,
    );
    expect(kept(files)).toEqual({ 'src/a.ts': [], 'src/b.ts': ['Killed'] });
    expect(outcome).toEqual({
      local: 'kept',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
    });
  });

  it('asks about the changed support files against the cached tests', async () => {
    const { seams } = healthyRepo();
    const graph = importersSeam({ 'test/helpers.ts': ['a.test.ts'] });
    await prepareIncrementalCache(
      { ...seams, importersOf: graph.importersOf },
      {
        ...helperChanged,
        changedFiles: [...helperChanged.changedFiles, 'src/c.ts'],
      },
    );
    expect(graph.asked).toEqual([
      {
        supportFiles: ['test/helpers.ts'],
        testFiles: ['a.test.ts', 'b.test.ts'],
      },
    ]);
  });

  it('counts a spec file this branch changed among the tests asked about', async () => {
    // A helper only a new test imports is not "imported by nothing".
    const { files, seams } = healthyRepo();
    const graph = importersSeam({ 'test/helpers.ts': ['new.test.ts'] });
    await prepareIncrementalCache(
      { ...seams, importersOf: graph.importersOf },
      {
        ...helperChanged,
        changedFiles: [...helperChanged.changedFiles, 'new.test.ts'],
      },
    );
    expect(graph.asked[0]?.testFiles).toEqual([
      'a.test.ts',
      'b.test.ts',
      'new.test.ts',
    ]);
    expect(kept(files)).toEqual({
      'src/a.ts': ['Killed'],
      'src/b.ts': ['Killed'],
    });
  });

  it('drops every kill, and keeps the cache, when every test imports it', async () => {
    const { files, seams } = healthyRepo();
    const graph = importersSeam({
      'test/helpers.ts': ['a.test.ts', 'b.test.ts'],
    });
    const outcome = await prepareIncrementalCache(
      { ...seams, importersOf: graph.importersOf },
      helperChanged,
    );
    expect(kept(files)).toEqual({ 'src/a.ts': [], 'src/b.ts': [] });
    expect(outcome.local).toBe('kept');
  });

  it.each([
    ['a setup file', 'test/setup.ts'],
    ['a vitest setup file', 'vitest.setup.ts'],
    ['a runner config', 'vitest.config.ts'],
    ['a snapshot', 'src/__snapshots__/a.test.ts.snap'],
    ['a manual mock', 'src/__mocks__/fs.ts'],
    ['a data fixture', 'test/fixtures/user.json'],
  ])(
    'discards the whole cache for %s, without tracing it',
    async (_label, file) => {
      const { files, seams } = healthyRepo();
      const graph = importersSeam({ [file]: ['a.test.ts', 'b.test.ts'] });
      const outcome = await prepareIncrementalCache(
        { ...seams, importersOf: graph.importersOf },
        { ...run, changedFiles: [...run.changedFiles, file] },
      );
      expect(files.has(CACHE)).toBe(false);
      expect(graph.asked).toEqual([]);
      expect(outcome).toEqual({
        local: 'discarded',
        seed: 'off',
        seedWhy: SEED_NOT_SET,
        why: `${file} changed, and it reaches tests without an import`,
      });
    },
  );

  it('discards the whole cache for a support file no test imports', async () => {
    // It reaches tests some way the graph cannot see.
    const { files, seams } = healthyRepo();
    const graph = importersSeam({ 'test/helpers.ts': [] });
    const outcome = await prepareIncrementalCache(
      { ...seams, importersOf: graph.importersOf },
      helperChanged,
    );
    expect(files.has(CACHE)).toBe(false);
    expect(outcome).toEqual({
      local: 'discarded',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
      why: 'test/helpers.ts changed, and no test imports it',
    });
  });

  // #265: the reason names what could not be traced, not only the helper.
  it.each<[string, Error | { untraced: string }, string]>([
    [
      'cannot be traced',
      { untraced: 'src/env.ts imports "x:y", which resolves to no file' },
      'src/env.ts imports "x:y", which resolves to no file',
    ],
    ['fails', new Error('boom'), 'boom'],
  ])(
    'discards the whole cache when the import graph %s, and says why',
    async (_label, answer, reason) => {
      const { files, seams } = healthyRepo();
      const graph = importersSeam(answer);
      const outcome = await prepareIncrementalCache(
        { ...seams, importersOf: graph.importersOf },
        helperChanged,
      );
      expect(files.has(CACHE)).toBe(false);
      expect(outcome).toEqual({
        local: 'discarded',
        seed: 'off',
        seedWhy: SEED_NOT_SET,
        why: `the tests that import test/helpers.ts could not be traced: ${reason}`,
      });
    },
  );

  it('discards the whole cache when there is no import graph to ask', async () => {
    const { files, seams } = healthyRepo();
    const outcome = await prepareIncrementalCache(seams, helperChanged);
    expect(files.has(CACHE)).toBe(false);
    expect(outcome).toEqual({
      local: 'discarded',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
      why: 'test/helpers.ts changed, and there is no import graph to trace what imports it',
    });
  });

  it('discards the whole cache when the graph omits a changed support file', async () => {
    const { files, seams } = healthyRepo();
    const graph = importersSeam({ 'test/helpers.ts': ['a.test.ts'] });
    const outcome = await prepareIncrementalCache(
      { ...seams, importersOf: graph.importersOf },
      {
        ...run,
        changedFiles: [...run.changedFiles, 'test/helpers.ts', 'test/other.ts'],
      },
    );
    expect(files.has(CACHE)).toBe(false);
    expect(outcome).toEqual({
      local: 'discarded',
      seed: 'off',
      seedWhy: SEED_NOT_SET,
      why: 'test/other.ts changed, and no test imports it',
    });
  });

  it('under any-test-change, still discards the cache without asking', async () => {
    const { files, seams } = healthyRepo();
    const graph = importersSeam({ 'test/helpers.ts': ['a.test.ts'] });
    await prepareIncrementalCache(
      { ...seams, importersOf: graph.importersOf },
      { ...helperChanged, invalidation: 'any-test-change' },
    );
    expect(files.has(CACHE)).toBe(false);
    expect(graph.asked).toEqual([]);
  });

  describe('seeding', () => {
    it('fetches a seed and drops only the seeded kills of importing tests', async () => {
      const { files, seams, seedCalls } = freshWorktree(cacheJson());
      const graph = importersSeam({ 'test/helpers.ts': ['b.test.ts'] });
      const outcome = await prepareIncrementalCache(
        { ...seams, importersOf: graph.importersOf },
        helperChanged,
      );
      expect(seedCalls()).toBe(1);
      expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'], 'src/b.ts': [] });
      expect(outcome).toEqual({ local: 'none', seed: 'used' });
    });

    it('asks about the seed’s own tests', async () => {
      const { seams } = freshWorktree(ciSeed([1]));
      const graph = importersSeam({ 'test/helpers.ts': ['c.test.ts'] });
      await prepareIncrementalCache(
        { ...seams, importersOf: graph.importersOf },
        helperChanged,
      );
      expect(graph.asked).toEqual([
        { supportFiles: ['test/helpers.ts'], testFiles: ['c.test.ts'] },
      ]);
    });

    it('refuses a seed when the support file cannot be traced, and says why', async () => {
      const { files, seams } = freshWorktree(cacheJson());
      const graph = importersSeam({
        untraced: 'src/env.ts imports "x:y", which resolves to no file',
      });
      const outcome = await prepareIncrementalCache(
        { ...seams, importersOf: graph.importersOf },
        helperChanged,
      );
      expect(files.has(CACHE)).toBe(false);
      expect(outcome).toEqual({
        local: 'none',
        seed: 'refused',
        why:
          'the tests that import test/helpers.ts could not be traced: ' +
          'src/env.ts imports "x:y", which resolves to no file',
      });
    });

    it('skips the seed for a support file wired to every test', async () => {
      const { seams, seedCalls } = freshWorktree(cacheJson());
      const graph = importersSeam({});
      const outcome = await prepareIncrementalCache(
        { ...seams, importersOf: graph.importersOf },
        { ...run, changedFiles: [...run.changedFiles, 'vitest.setup.ts'] },
      );
      expect(seedCalls()).toBe(0);
      expect(outcome).toEqual({
        local: 'none',
        seed: 'skipped',
        seedWhy: 'a test-support file wired to every test changed',
      });
    });

    it.each<[string, string]>([
      ['a support file', 'test/helpers.ts'],
      ['a test', 'a.test.ts'],
    ])(
      'skips the seed under any-test-change when %s changed, and says why',
      async (_label, file) => {
        const { seams, seedCalls } = freshWorktree(cacheJson());
        const graph = importersSeam({ 'test/helpers.ts': ['a.test.ts'] });
        const outcome = await prepareIncrementalCache(
          { ...seams, importersOf: graph.importersOf },
          {
            ...run,
            changedFiles: [...run.changedFiles, file],
            invalidation: 'any-test-change',
          },
        );
        expect(seedCalls()).toBe(0);
        expect(outcome).toEqual({
          local: 'none',
          seed: 'skipped',
          seedWhy: 'a test or test-support file changed under any-test-change',
        });
      },
    );
  });
});

const A_TEST = path.join(ROOT, 'a.test.ts');

/**
One report: `src/a.ts` at `source`, with a kill by `a.test.ts` (whose text
is `testText`) on each of `lines`.
*/
function report(lines: number[], testText: string, source: string): string {
  return JSON.stringify({
    schemaVersion: '1.0',
    files: {
      'src/a.ts': {
        language: 'typescript',
        source,
        mutants: lines.map((line) => mutant('Killed', ['0'], line)),
      },
    },
    testFiles: {
      'a.test.ts': { source: testText, tests: [{ id: '0', name: 'a' }] },
    },
  });
}

const SOURCE = 'one\ntwo\nthree';
const onlyA: CacheRun = {
  ...run,
  mutateFiles: ['src/a.ts'],
  changedFiles: ['src/a.ts'],
};

/**
A checkout whose cache holds two kills by `a.test.ts`, which a merge has
since rewritten to `new`, and a seed on offer.
*/
function merged(seedJson: string | undefined) {
  const fresh = freshWorktree(seedJson);
  fresh.files.set(CACHE, {
    contents: report([1, 2], 'old', SOURCE),
    mtime: 5000,
  });
  fresh.files.set(SIDECAR, { contents: sidecar(), mtime: 5000 });
  fresh.files.set(A_TEST, { contents: 'new', mtime: 6000 });
  fresh.files.set(path.join(ROOT, 'src/a.ts'), {
    contents: SOURCE,
    mtime: 1000,
  });
  return fresh;
}

/**
`src/a.ts` as this checkout has it, a local cache of it that is current
(two kills), and a seed holding `seedLines` at `seedSource`. An
in-scope file the cache lacks makes the seed worth fetching.
*/
async function choose(seedLines: number[], seedSource: string) {
  const fresh = merged(report(seedLines, 'new', seedSource));
  fresh.files.set(CACHE, {
    contents: report([1, 2], 'new', SOURCE),
    mtime: 7000,
  });
  const outcome = await prepareIncrementalCache(fresh.seams, {
    ...onlyA,
    mutateFiles: ['src/a.ts', 'src/new.ts'],
  });
  return { outcome, statuses: kept(fresh.files)?.['src/a.ts'] };
}

describe('a local cache the base outdated', () => {
  it('takes the results of a changed test from the seed that ran it', async () => {
    const { files, seams } = merged(report([1, 2, 3], 'new', SOURCE));
    const outcome = await prepareIncrementalCache(seams, onlyA);
    expect(outcome).toEqual({
      local: 'kept',
      seed: 'used',
      stale: 2,
      replaced: 1,
    });
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed', 'Killed', 'Killed'] });
  });

  it('leaves the kept kills pointing at tests the cache declares', async () => {
    const { files, seams } = merged(report([1], 'new', SOURCE));
    await prepareIncrementalCache(seams, onlyA);
    const cache = parseIncrementalCache(files.get(CACHE)?.contents ?? '');
    const [only] = cache?.files.get('src/a.ts')?.mutants ?? [];
    expect(only?.killedBy.map((id) => cache?.testFileOf.get(id))).toEqual([
      'a.test.ts',
    ]);
    expect(cache?.testFiles.get('a.test.ts')?.raw.source).toBe('new');
  });

  it('does not fetch for a test this branch changed itself', async () => {
    const { seams, seedCalls } = merged(report([1, 2], 'new', SOURCE));
    const outcome = await prepareIncrementalCache(seams, {
      ...onlyA,
      changedFiles: ['src/a.ts', 'a.test.ts'],
    });
    expect(seedCalls()).toBe(0);
    expect(outcome).toEqual({ local: 'kept', seed: 'not-needed' });
  });

  it('leaves a seeded kill by a test the base changed later to stryker', async () => {
    // Neither copy is the checkout's. Stryker compares each test's own text.
    const { files, seams } = merged(report([1, 2], 'between', SOURCE));
    await prepareIncrementalCache(seams, onlyA);
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed', 'Killed'] });
  });

  it('keeps its own copy of a test file it ran as the checkout has it', async () => {
    const { files, seams } = merged(report([1, 2, 3], 'old', SOURCE));
    files.set(CACHE, { contents: report([1], 'new', SOURCE), mtime: 7000 });
    const outcome = await prepareIncrementalCache(seams, {
      ...onlyA,
      mutateFiles: ['src/a.ts', 'src/new.ts'],
    });
    expect(outcome).toEqual({ local: 'kept', seed: 'used' });
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'] });
  });

  it('replaces nothing under any-test-change', async () => {
    const { files, seams } = merged(report([1, 2, 3], 'new', SOURCE));
    files.set(CACHE, { contents: report([1], 'new', SOURCE), mtime: 7000 });
    const outcome = await prepareIncrementalCache(seams, {
      ...onlyA,
      mutateFiles: ['src/a.ts', 'src/new.ts'],
      invalidation: 'any-test-change',
    });
    expect(outcome).toEqual({ local: 'kept', seed: 'used' });
    expect(kept(files)).toEqual({ 'src/a.ts': ['Killed'] });
  });

  it('says why no seed replaced what was dropped', async () => {
    const { seams } = merged(undefined);
    expect(await prepareIncrementalCache(seams, onlyA)).toEqual({
      local: 'kept',
      seed: 'refused',
      why: 'none on offer',
      stale: 2,
    });
  });

  it('fetches for a file an earlier rewrite left empty', async () => {
    const { files, seams } = merged(report([1, 2], 'new', SOURCE));
    files.set(CACHE, { contents: report([], 'old', SOURCE), mtime: 7000 });
    // A kill elsewhere, so the cache still shows per-test coverage.
    const other = JSON.parse(report([1], 'b', 'b')) as {
      files: Record<string, unknown>;
    };
    const base = JSON.parse(report([], 'old', SOURCE)) as {
      files: Record<string, unknown>;
    };
    files.set(CACHE, {
      contents: JSON.stringify({
        ...base,
        files: { ...base.files, 'src/b.ts': other.files['src/a.ts'] },
      }),
      mtime: 7000,
    });
    const outcome = await prepareIncrementalCache(seams, run);
    expect(outcome).toMatchObject({ seed: 'used', replaced: 1 });
    expect(kept(files)?.['src/a.ts']).toEqual(['Killed', 'Killed']);
  });

  describe('chooses per file', () => {
    it('keeps the local entry when the two are level', async () => {
      const { outcome } = await choose([1, 2], SOURCE);
      expect(outcome).toEqual({ local: 'kept', seed: 'used' });
    });

    it('takes the seed when it has one more', async () => {
      const { outcome, statuses } = await choose([1, 2, 3], SOURCE);
      expect(outcome.replaced).toBe(1);
      expect(statuses).toHaveLength(3);
    });

    it('does not count results for lines this checkout no longer has', async () => {
      const { outcome, statuses } = await choose([1, 2, 3], 'one\nx\ny');
      expect(outcome.replaced).toBeUndefined();
      expect(statuses).toHaveLength(2);
    });

    it('counts a result by its own lines, whatever else changed', async () => {
      const { outcome } = await choose([1, 2, 1], 'one\ntwo\ngone');
      expect(outcome.replaced).toBe(1);
    });

    it('counts a result only when every line of it is still there', async () => {
      const fresh = merged(undefined);
      const spanning = {
        ...(mutant('Killed', ['0']) as Record<string, unknown>),
        location: {
          start: { line: 1, column: 1 },
          end: { line: 3, column: 2 },
        },
      };
      const seed = JSON.parse(report([], 'new', 'one\ngone\nthree')) as {
        files: Record<string, { mutants: unknown[] }>;
      };
      seed.files['src/a.ts']?.mutants.push(spanning, spanning, spanning);
      fresh.files.set(CACHE, {
        contents: report([1], 'new', SOURCE),
        mtime: 7000,
      });
      const outcome = await prepareIncrementalCache(
        {
          ...fresh.seams,
          seed: () => Promise.resolve({ seed: JSON.stringify(seed) }),
        },
        { ...onlyA, mutateFiles: ['src/a.ts', 'src/new.ts'] },
      );
      expect(outcome.replaced).toBeUndefined();
    });
  });
});

describe('staleCacheNotice', () => {
  it('says nothing when the local cache was as good as any', () => {
    expect(
      staleCacheNotice({ local: 'kept', seed: 'not-needed' }),
    ).toBeUndefined();
  });

  it('says what was dropped and what the seed replaced', () => {
    expect(
      staleCacheNotice({ local: 'kept', seed: 'used', stale: 9, replaced: 2 }),
    ).toBe(
      "guardrails: mutation cache: dropped 9 of this checkout's cached result(s), whose tests changed on the base branch since; used the seed's results for 2 file(s), where it has more to reuse than this checkout.",
    );
  });

  it('says only what the seed replaced when nothing was dropped', () => {
    expect(staleCacheNotice({ local: 'kept', seed: 'used', replaced: 1 })).toBe(
      "guardrails: mutation cache: used the seed's results for 1 file(s), where it has more to reuse than this checkout.",
    );
  });

  it.each([
    [{ seedWhy: 'not set', why: 'other' }, 'not set'],
    [{ why: 'timed out' }, 'timed out'],
    [{}, 'refused'],
  ])('says why nothing replaced them (%o)', (reasons, said) => {
    expect(
      staleCacheNotice({
        local: 'kept',
        seed: 'refused',
        stale: 1,
        ...reasons,
      }),
    ).toBe(
      `guardrails: mutation cache: dropped 1 of this checkout's cached result(s), whose tests changed on the base branch since; no seed to replace them (${said}), so they are tested again.`,
    );
  });
});
