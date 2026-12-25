import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../src/exec.js';
import { included, pullRow } from './github-fixture.js';
import {
  type BaseReferenceCache,
  type BaseReferenceEntry,
  resolveEffectiveBase,
  BASE_REFERENCE_TTL_MS,
} from '../src/base-reference.js';

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });
const fails = (): ExecResult => ({ stdout: '', stderr: '', code: 1 });

/**
GitHub's list of the branch's open pull requests, one on each of `bases`.
*/
const pulls = (...bases: string[]): ExecResult =>
  ok(
    included(
      JSON.stringify(
        bases.map((base, index) => pullRow({ number: index, url: 'u', base })),
      ),
    ),
  );

/**
An `Exec` that answers by the command it is given and records every call, so
a test can assert that `gh` was NOT reached as easily as that it was.
*/
function fakeExec(answers: Record<string, ExecResult> = {}): {
  exec: Exec;
  calls: string[];
  cwds: (string | undefined)[];
} {
  const calls: string[] = [];
  const cwds: (string | undefined)[] = [];
  const exec: Exec = (command, args, options) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    cwds.push(options?.cwd);
    const key = Object.keys(answers).find((candidate) =>
      line.includes(candidate),
    );
    const answer = key === undefined ? undefined : answers[key];
    if (answer !== undefined) {
      return Promise.resolve(answer);
    }
    if (command === 'git' && args.includes('--abbrev-ref')) {
      return Promise.resolve(ok('feature/child\n'));
    }
    return Promise.resolve(fails());
  };
  return { exec, calls, cwds };
}

function memoryCache(
  seed: Record<string, BaseReferenceEntry> = {},
): BaseReferenceCache & {
  store: Record<string, BaseReferenceEntry>;
} {
  const store = { ...seed };
  return {
    store,
    read: () => store,
    write: (branch, entry) => {
      store[branch] = entry;
    },
  };
}

const NOW = 1_000_000;

const gitCannotStart: Exec = () =>
  Promise.resolve({
    stdout: '',
    stderr: '',
    code: 0,
    spawnFailed: true as const,
  });

const gitExitsNonZero: Exec = () =>
  Promise.resolve({ stdout: 'feature/child\n', stderr: '', code: 1 });

const gitAnswersBlankBranch: Exec = (command, args) =>
  Promise.resolve(
    command === 'git' && args.includes('--abbrev-ref') ? ok('\n') : fails(),
  );

describe('resolveEffectiveBase', () => {
  it('prefers an explicit --base over everything else', async () => {
    const { exec, calls } = fakeExec();
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      explicit: 'feature/parent',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'feature/parent', source: 'flag' });
    // An explicit answer must cost nothing: no branch lookup, no host call.
    expect(calls).toEqual([]);
  });

  it('reads the PR base when the host can answer', async () => {
    const { exec } = fakeExec({
      '/pulls?': pulls('feature/parent'),
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'feature/parent', source: 'pr' });
  });

  it('falls back to the configured base when gh is not installed', async () => {
    // The silent fallback is safe in the direction that matters: the config
    // base is WIDER, so the run verifies more than it needed to, never less.
    const { exec } = fakeExec({
      '/pulls?': { stdout: '', stderr: '', code: 1, spawnFailed: true },
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'main', source: 'config' });
  });

  it('falls back in silence when the branch has no open pull request', async () => {
    const { exec, calls } = fakeExec({ '/pulls?': pulls() });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'main', source: 'config' });
    expect(calls).toContain(
      'gh api --include repos/{owner}/{repo}/pulls?state=open' +
        '&head={owner}:feature%2Fchild&per_page=100&page=1',
    );
  });

  it.each<[string, ExecResult, string]>([
    ['nothing', fails(), 'GitHub gave no usable answer'],
    [
      'a refusal',
      {
        stdout: included('{}', { status: 403 }),
        stderr: 'HTTP 403: no',
        code: 1,
      },
      'HTTP 403: no',
    ],
    [
      'something unparseable',
      ok(included('not json')),
      'GitHub gave no usable answer',
    ],
    [
      'something not a list',
      ok(included('{}')),
      "GitHub's answer is not a list",
    ],
    [
      'a blank base',
      pulls(' '.repeat(3)),
      'GitHub listed a pull request that cannot be read',
    ],
  ])(
    'falls back, and says why, when GitHub answers with %s',
    async (_label, answer, unread) => {
      const { exec } = fakeExec({ '/pulls?': answer });
      const resolved = await resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        cache: memoryCache(),
        now: NOW,
      });
      expect(resolved).toEqual({ base: 'main', source: 'config', unread });
    },
  );

  it.each<[string, Record<string, ExecResult>]>([
    [
      'no remote is on GitHub',
      {
        '/pulls?': {
          stdout: '',
          stderr:
            'unable to expand placeholder in path: none of the git remotes ' +
            'configured for this repository point to a known GitHub host.',
          code: 1,
        },
      },
    ],
    [
      'there is no remote, and gh says only that it is not logged in',
      {
        '/pulls?': { stdout: '', stderr: 'please run: gh auth login', code: 4 },
        'git remote get-url': fails(),
        'git remote': ok('\n'),
      },
    ],
  ])('falls back in silence when %s', async (_label, answers) => {
    const { exec, cwds } = fakeExec(answers);
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'main', source: 'config' });
    expect(new Set(cwds)).toEqual(new Set(['/repo']));
  });

  it('says why when there is a remote and gh is not logged in', async () => {
    const { exec } = fakeExec({
      '/pulls?': { stdout: '', stderr: 'please run: gh auth login', code: 4 },
      'git remote get-url': fails(),
      'git remote': ok('origin\n'),
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved.unread).toBe('please run: gh auth login');
  });

  it('remembers that it could not read the base, and goes on saying so', async () => {
    const cache = memoryCache();
    const first = fakeExec({ '/pulls?': fails() });
    const second = fakeExec();
    const ask = (exec: Exec) =>
      resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        cache,
        now: NOW,
      });
    const asked = await ask(first.exec);
    expect(await ask(second.exec)).toEqual(asked);
    expect(asked.unread).toBe('GitHub gave no usable answer');
    expect(second.calls.some((line) => line.includes('/pulls?'))).toBe(false);
  });

  it('caches a hit, so the next run does not reach the host', async () => {
    // The Stop rung runs every turn. One network call per branch is the budget.
    const cache = memoryCache();
    const first = fakeExec({
      '/pulls?': pulls('feature/parent'),
    });
    await resolveEffectiveBase({
      exec: first.exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW,
    });
    const second = fakeExec();
    const resolved = await resolveEffectiveBase({
      exec: second.exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW + 1000,
    });
    expect(resolved).toEqual({ base: 'feature/parent', source: 'pr' });
    expect(second.calls.some((line) => line.includes('/pulls?'))).toBe(false);
  });

  it('caches a MISS too, so a branch with no PR costs one call, not one per turn', async () => {
    const cache = memoryCache();
    const first = fakeExec({ '/pulls?': pulls() });
    await resolveEffectiveBase({
      exec: first.exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW,
    });
    const second = fakeExec();
    const resolved = await resolveEffectiveBase({
      exec: second.exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW + 1000,
    });
    expect(resolved).toEqual({ base: 'main', source: 'config' });
    expect(second.calls.some((line) => line.includes('/pulls?'))).toBe(false);
  });

  it('re-asks once the cached answer has expired', async () => {
    const cache = memoryCache({
      'feature/child': { base: 'feature/old-parent', at: NOW },
    });
    const { exec, calls } = fakeExec({
      '/pulls?': pulls('feature/new-parent'),
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW + BASE_REFERENCE_TTL_MS + 1,
    });
    expect(resolved).toEqual({ base: 'feature/new-parent', source: 'pr' });
    expect(calls.some((line) => line.includes('/pulls?'))).toBe(true);
  });

  it('keys the cache by branch, so a sibling branch is not served the wrong base', async () => {
    const cache = memoryCache({
      'some/other-branch': { base: 'feature/unrelated', at: NOW },
    });
    const { exec } = fakeExec({
      '/pulls?': pulls('feature/parent'),
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW,
    });
    expect(resolved.base).toBe('feature/parent');
  });

  it('does not consult the host on a detached HEAD', async () => {
    // A detached checkout has no branch to key a cache by and no branch for
    // a pull request to be found by. CI checks a pull request out exactly this way,
    // and there the configured base is already the right answer.
    const calls: string[] = [];
    const recording: Exec = (command, args) => {
      calls.push([command, ...args].join(' '));
      return Promise.resolve(
        command === 'git' && args.includes('--abbrev-ref')
          ? ok('HEAD\n')
          : fails(),
      );
    };
    const resolved = await resolveEffectiveBase({
      exec: recording,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'main', source: 'config' });
    expect(calls.some((line) => line.includes('/pulls?'))).toBe(false);
  });
});

/**
The failure paths, each distinguished from its neighbour. Every one of these
kills a mutant that the happy-path tests above leave alive: a guard that
still returns the right answer for the inputs a test happens to use is not a
guard anyone has checked.
*/
describe('resolveEffectiveBase failure paths', () => {
  it('uses the configured base when git cannot be started', async () => {
    const exec = gitCannotStart;
    expect(
      await resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        cache: memoryCache(),
        now: NOW,
      }),
    ).toEqual({ base: 'main', source: 'config' });
  });

  it('uses the configured base when git exits non-zero', async () => {
    // Distinct from the spawn failure above: `code: 1` with no `spawnFailed`.
    // Together they kill the `||` -> `&&` mutant on the branch-lookup guard,
    // which a single fixture setting BOTH flags cannot.
    const exec = gitExitsNonZero;
    expect(
      await resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        cache: memoryCache(),
        now: NOW,
      }),
    ).toEqual({ base: 'main', source: 'config' });
  });

  it('treats an empty branch name as no branch', async () => {
    const exec = gitAnswersBlankBranch;
    expect(
      await resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        cache: memoryCache(),
        now: NOW,
      }),
    ).toEqual({ base: 'main', source: 'config' });
  });
});

describe('resolveEffectiveBase explicit base', () => {
  it('trims a --base that arrived with whitespace', async () => {
    const { exec } = fakeExec();
    expect(
      await resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        explicit: '  feature/parent  ',
        cache: memoryCache(),
        now: NOW,
      }),
    ).toEqual({ base: 'feature/parent', source: 'flag' });
  });

  it('ignores a --base that is only whitespace', async () => {
    // An empty explicit ref would scope `git diff` to nothing. It must fall
    // through to the other sources rather than be honoured as given.
    const { exec } = fakeExec({
      '/pulls?': pulls('feature/parent'),
    });
    expect(
      await resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        explicit: ' '.repeat(3),
        cache: memoryCache(),
        now: NOW,
      }),
    ).toEqual({ base: 'feature/parent', source: 'pr' });
  });
});

describe('resolveEffectiveBase cache lifetime', () => {
  it('treats an answer exactly at the TTL as expired', async () => {
    // The boundary, because `<` and `<=` are one mutation apart and both look
    // right until something pins which one it is.
    const cache = memoryCache({
      'feature/child': { base: 'feature/stale', at: NOW },
    });
    const { exec } = fakeExec({
      '/pulls?': pulls('feature/fresh'),
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW + BASE_REFERENCE_TTL_MS,
    });
    expect(resolved.base).toBe('feature/fresh');
  });

  it('treats an answer one tick inside the TTL as fresh', async () => {
    const cache = memoryCache({
      'feature/child': { base: 'feature/remembered', at: NOW },
    });
    const { exec, calls } = fakeExec({
      '/pulls?': pulls('feature/fresh'),
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW + BASE_REFERENCE_TTL_MS - 1,
    });
    expect(resolved.base).toBe('feature/remembered');
    expect(calls.some((line) => line.includes('/pulls?'))).toBe(false);
  });

  it('works with no cache at all', async () => {
    // The cache is optional, and every access to it is optional-chained. With
    // none supplied the resolver must still answer, and must still ask.
    const { exec, calls } = fakeExec({
      '/pulls?': pulls('feature/parent'),
    });
    expect(
      await resolveEffectiveBase({
        exec,
        repoRoot: '/repo',
        configBase: 'main',
        now: NOW,
      }),
    ).toEqual({ base: 'feature/parent', source: 'pr' });
    expect(calls.some((line) => line.includes('/pulls?'))).toBe(true);
  });

  it('defaults `now` to the wall clock', async () => {
    // Kills the `??` -> `&&` mutant on the clock default: with `&&`, an absent
    // `now` yields `undefined` and every cached entry reads as expired.
    const cache = memoryCache({
      'feature/child': { base: 'feature/remembered', at: Date.now() },
    });
    const { exec, calls } = fakeExec({
      '/pulls?': pulls('feature/other'),
    });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
    });
    expect(resolved.base).toBe('feature/remembered');
    expect(calls.some((line) => line.includes('/pulls?'))).toBe(false);
  });

  it('writes the answer it found into the cache', async () => {
    const cache = memoryCache();
    const { exec } = fakeExec({
      '/pulls?': pulls('feature/parent'),
    });
    await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache,
      now: NOW,
    });
    expect(cache.store['feature/child']).toEqual({
      base: 'feature/parent',
      at: NOW,
    });
  });
});

/**
The branch-lookup guard, pinned against a host that WOULD answer.

Every one of these needs `gh` able to resolve a base, because that is the
only way skipping the guard produces a different answer. A fixture where git
and gh both fail proves nothing: the run lands on the configured base either
way, and every mutant in the guard survives it.
*/
const ghWouldAnswer =
  (git: ExecResult): Exec =>
  (command, args) =>
    Promise.resolve(
      command === 'git' && args.includes('--abbrev-ref')
        ? git
        : pulls('feature/parent'),
    );

describe('the branch lookup short-circuits before the host is asked', () => {
  it.each([
    [
      'git could not start',
      { stdout: '', stderr: '', code: 0, spawnFailed: true as const },
    ],
    [
      'git could not start but left output behind',
      {
        stdout: 'feature/child\n',
        stderr: '',
        code: 0,
        spawnFailed: true as const,
      },
    ],
    [
      'git exited non-zero with output',
      { stdout: 'feature/child\n', stderr: '', code: 1 },
    ],
    ['git answered a blank branch', ok('\n')],
    ['git answered a detached HEAD', ok('HEAD\n')],
  ])('uses the configured base when %s', async (_label, git) => {
    const resolved = await resolveEffectiveBase({
      exec: ghWouldAnswer(git),
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'main', source: 'config' });
  });
});

describe('the gh guard, pinned against output that would parse', () => {
  it.each<[string, Partial<ExecResult>, string | undefined]>([
    ['gh could not start', { spawnFailed: true }, undefined],
    ['gh exited non-zero', { code: 1 }, 'GitHub gave no usable answer'],
  ])('uses the configured base when %s', async (_label, over, unread) => {
    const answer = { ...pulls('feature/parent'), ...over };
    // Each fixture carries a PARSEABLE base, so dropping either half of the
    // guard would resolve to `feature/parent` instead of falling back.
    const { exec } = fakeExec({ '/pulls?': answer });
    const resolved = await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(resolved).toEqual({ base: 'main', source: 'config', unread });
  });
});

describe('every command runs in the repository', () => {
  it('passes the repo root as the working directory', async () => {
    // Without this, the cwd option is unobserved: a run that resolved the
    // WRONG repository's branch would look identical to a correct one.
    const { exec, cwds } = fakeExec({
      '/pulls?': pulls('feature/parent'),
    });
    await resolveEffectiveBase({
      exec,
      repoRoot: '/repo',
      configBase: 'main',
      cache: memoryCache(),
      now: NOW,
    });
    expect(cwds).toEqual(['/repo', '/repo', '/repo']);
  });
});
