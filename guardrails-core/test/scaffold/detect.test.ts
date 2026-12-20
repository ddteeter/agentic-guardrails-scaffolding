import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import { detect } from '../../src/scaffold/detect.js';

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });

/**
A fake git: toplevel, base branch, and core.hooksPath.
*/
function fakeExec(overrides: Record<string, ExecResult> = {}): Exec {
  return (command, args) => {
    const line = [command, ...args].join(' ');
    const override = overrides[line];
    if (override) {
      return Promise.resolve(override);
    }
    if (line.includes('--show-toplevel')) return Promise.resolve(ok('/repo\n'));
    if (line.includes('core.hooksPath')) {
      return Promise.resolve({ stdout: '', stderr: '', code: 1 });
    }
    if (line.includes('symbolic-ref'))
      return Promise.resolve(ok('origin/main\n'));
    return Promise.resolve(ok(''));
  };
}

function facts(files: Record<string, unknown>, exec = fakeExec()) {
  return detect({
    exec,
    cwd: '/repo/packages/api',
    isFilePresent: (filePath) => Object.hasOwn(files, filePath),
    readJson: (filePath) => files[filePath],
  });
}

interface RecordedCall {
  command: string;
  args: string[];
  cwd: string | undefined;
}

/**
A fake git that also records exactly what it was called with, and where.
*/
function recordingFakeExec(): {
  exec: Exec;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const behavior = fakeExec();
  const exec: Exec = (command, args, options) => {
    calls.push({ command, args, cwd: options?.cwd });
    return behavior(command, args, options);
  };
  return { exec, calls };
}

describe('detect', () => {
  it('anchors at the git toplevel, not the working directory', async () => {
    const result = await facts({});
    expect(result.repoRoot).toBe('/repo');
  });

  it('reports which seedable analyzer configs exist', async () => {
    const result = await facts({ '/repo/stryker.conf.json': {} });
    expect(result.hasStrykerConfig).toBe(true);
    expect(result.hasDependencyCruiserConfig).toBe(false);
  });

  it.each([
    'knip.json',
    'knip.jsonc',
    '.knip.json',
    '.knip.jsonc',
    'knip.ts',
    'knip.js',
    'knip.config.ts',
    'knip.config.js',
  ])('reports an existing knip config named %s', async (name) => {
    // Every filename knip itself reads. The seed writes `knip.json` only, so
    // gating on that ONE name would hand a repo configured through any of the
    // others a second config knip silently ignores — the same failure the
    // dependency-cruiser probe already guards against.
    const result = await facts({ [`/repo/${name}`]: {} });
    expect(result.hasKnipConfig).toBe(true);
  });

  it('reports a knip config declared inside package.json', async () => {
    // knip's other supported location. A repo configuring it here would
    // otherwise be handed a `knip.json` that overrides the config they wrote.
    const result = await facts({
      '/repo/package.json': { knip: { entry: [] } },
    });
    expect(result.hasKnipConfig).toBe(true);
  });

  it('reports no knip config when the repo has none', async () => {
    // The negative case is what makes the seed fire at all: a mutant that
    // hardcoded `true` here would silently stop seeding knip.json forever.
    const result = await facts({ '/repo/package.json': { name: 'probe' } });
    expect(result.hasKnipConfig).toBe(false);
  });

  it.each(['.fallowrc.json', '.fallowrc.jsonc', 'fallow.toml', '.fallow.toml'])(
    'reports an existing fallow config named %s',
    async (name) => {
      // Every filename fallow itself reads. The seed writes `.fallowrc.jsonc`
      // only, so gating on that ONE name would hand a repo already configured
      // through any of the others a second config fallow silently ignores.
      const result = await facts({ [`/repo/${name}`]: {} });
      expect(result.hasFallowConfig).toBe(true);
    },
  );

  it('reports no fallow config when the repo has none', async () => {
    // The negative case is what makes the seed fire at all.
    const result = await facts({ '/repo/package.json': { name: 'probe' } });
    expect(result.hasFallowConfig).toBe(false);
  });

  it('does not mistake an unrelated file for a fallow config', async () => {
    const result = await facts({
      '/repo/fallow.json': {},
      '/repo/config/.fallowrc.json': {},
    });
    expect(result.hasFallowConfig).toBe(false);
  });

  it('does not mistake an unrelated file for a knip config', async () => {
    // Kills a widened filename list: `knip-report.json` and a nested
    // `config/knip.json` are not places knip reads from.
    const result = await facts({
      '/repo/knip-report.json': {},
      '/repo/config/knip.json': {},
    });
    expect(result.hasKnipConfig).toBe(false);
  });

  /**
  `guardrails.config.json` is SEED-ONCE: once it exists, `--analyzers` can
  no longer change it, `--force` included. But the flag still drove the
  decisions derived from it, so a re-run with `--analyzers=stryker=required`
  seeded `.dependency-cruiser.cjs` -- for an analyzer the real config says
  is `off`. Combined with "orphan files are never removed", that leaves a
  config in the consumer's repo for a tool that never runs, permanently.
  Once the file exists, the file is the authority.
  */
  it('reads the analyzer policy out of an existing guardrails.config.json', async () => {
    const result = await facts({
      '/repo/guardrails.config.json': {
        analyzers: { eslint: 'required', 'dependency-cruiser': false },
      },
    });
    expect(result.existingAnalyzers).toEqual({
      eslint: 'required',
      'dependency-cruiser': 'off',
    });
  });

  it.each([
    ['a JSON scalar', 'not an object'],
    ['null', null],
    ['an object with no analyzers key', { baseBranch: 'main' }],
  ])(
    'reads an empty policy, not a crash, from a config that is %s',
    async (_label, content) => {
      // The file is consumer-authored, so every shape it can hold has to
      // resolve to a policy. Empty, not `undefined`: the file EXISTS, so the
      // flags no longer decide -- a config that configures nothing is still
      // the authority.
      const result = await facts({ '/repo/guardrails.config.json': content });
      expect(result.existingAnalyzers).toEqual({});
    },
  );

  it('reports no analyzer policy when the config does not exist yet', async () => {
    // Distinct from an empty policy: absent means the flags still decide,
    // because this run is the one that seeds the file.
    const result = await facts({});
    expect(result.existingAnalyzers).toBeUndefined();
  });

  it('reads the fixerTools grant out of an existing guardrails.config.json (#319)', async () => {
    const result = await facts({
      '/repo/guardrails.config.json': {
        fixerTools: [
          { name: 'mcp__docs__read_page', reason: 'Vendored API docs.' },
          { name: 'Bash', reason: 'Dropped: not an MCP tool.' },
        ],
      },
    });
    expect(result.fixerTools).toEqual([
      {
        name: 'mcp__docs__read_page',
        reason: 'Vendored API docs.',
        server: 'docs',
        tool: 'read_page',
      },
    ]);
  });

  it.each([
    ['no config yet', {}],
    [
      'a config that is not an object',
      { '/repo/guardrails.config.json': null },
    ],
    [
      'a config with no grant',
      { '/repo/guardrails.config.json': { baseBranch: 'main' } },
    ],
  ])('grants no fixer tool with %s', async (_label, files) => {
    const result = await facts(files);
    expect(result.fixerTools).toEqual([]);
  });

  it('collects declared providers from package.json', async () => {
    const result = await facts({
      '/repo/package.json': { devDependencies: { eslint: '^9', knip: '^6' } },
    });
    expect(
      [...result.declaredProviders].toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(['eslint', 'knip']);
  });

  it('reports core.hooksPath when git has one configured', async () => {
    const exec = fakeExec({
      'git config --get core.hooksPath': ok('.githooks\n'),
    });
    const result = await facts({}, exec);
    expect(result.hooksPath).toBe('.githooks');
  });

  it('leaves hooksPath undefined when git has none', async () => {
    const result = await facts({});
    expect(result.hooksPath).toBeUndefined();
  });

  it('parses an existing scaffold manifest', async () => {
    const result = await facts({
      '/repo/.guardrails/scaffold.json': {
        guardrailsVersion: '0.1.0',
        files: { 'x.md': 'sha256-a' },
      },
    });
    expect(result.manifest?.files).toEqual({ 'x.md': 'sha256-a' });
  });

  it('leaves the manifest undefined on an unscaffolded repo', async () => {
    const result = await facts({});
    expect(result.manifest).toBeUndefined();
  });

  it('derives the base branch from origin HEAD', async () => {
    const result = await facts({});
    expect(result.baseBranch).toBe('main');
  });

  it('falls back to main when origin HEAD is unknown', async () => {
    const exec = fakeExec({
      'git symbolic-ref --short refs/remotes/origin/HEAD': {
        stdout: '',
        stderr: '',
        code: 1,
      },
    });
    const result = await facts({}, exec);
    expect(result.baseBranch).toBe('main');
  });

  it('recognizes any accepted dependency-cruiser config filename', async () => {
    // `anyExists` accepts several candidate filenames -- only ONE needs to
    // exist. Exercising a non-first candidate proves it is "any of", not "all
    // of" or "the first one only".
    const result = await facts({ '/repo/.dependency-cruiser.json': {} });
    expect(result.hasDependencyCruiserConfig).toBe(true);
  });

  it('runs each git command anchored at the resolved repo root, with the exact argv detect relies on', async () => {
    const { exec, calls } = recordingFakeExec();
    await facts({}, exec);
    expect(calls).toEqual([
      {
        command: 'git',
        args: ['rev-parse', '--show-toplevel'],
        cwd: '/repo/packages/api',
      },
      {
        command: 'git',
        args: ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
        cwd: '/repo',
      },
      {
        command: 'git',
        args: ['config', '--get', 'core.hooksPath'],
        cwd: '/repo',
      },
      {
        command: 'git',
        args: ['ls-files', '--', 'Package.swift', '*/Package.swift'],
        cwd: '/repo',
      },
    ]);
  });

  it('derives a base branch other than main from origin HEAD', async () => {
    // The default fake's `origin/main` collides with the fallback value, so a
    // mutant that always falls back to `main` can hide behind it. A branch
    // name that is NOT `main` proves the real value is actually being read.
    const exec = fakeExec({
      'git symbolic-ref --short refs/remotes/origin/HEAD':
        ok('origin/develop\n'),
    });
    const result = await facts({}, exec);
    expect(result.baseBranch).toBe('develop');
  });

  it('only strips a leading origin/, not one occurring elsewhere in the name', async () => {
    const exec = fakeExec({
      'git symbolic-ref --short refs/remotes/origin/HEAD': ok(
        'quirky-origin/main\n',
      ),
    });
    const result = await facts({}, exec);
    expect(result.baseBranch).toBe('quirky-origin/main');
  });

  it('falls back to main on a non-zero exit even when stdout has stray content', async () => {
    const exec = fakeExec({
      'git symbolic-ref --short refs/remotes/origin/HEAD': {
        stdout: 'origin/develop\n',
        stderr: 'error',
        code: 1,
      },
    });
    const result = await facts({}, exec);
    expect(result.baseBranch).toBe('main');
  });

  it('falls back to main when the branch lookup exits zero but prints nothing', async () => {
    const exec = fakeExec({
      'git symbolic-ref --short refs/remotes/origin/HEAD': ok(''),
    });
    const result = await facts({}, exec);
    expect(result.baseBranch).toBe('main');
  });

  it('leaves hooksPath undefined on a non-zero exit even when stdout has stray content', async () => {
    const exec = fakeExec({
      'git config --get core.hooksPath': {
        stdout: '.githooks\n',
        stderr: 'error',
        code: 1,
      },
    });
    const result = await facts({}, exec);
    expect(result.hooksPath).toBeUndefined();
  });

  it('leaves hooksPath undefined when git exits zero but prints nothing', async () => {
    const exec = fakeExec({
      'git config --get core.hooksPath': ok(''),
    });
    const result = await facts({}, exec);
    expect(result.hooksPath).toBeUndefined();
  });

  it('falls back to the real filesystem and JSON reader when none are injected', async () => {
    // Proves the default `isFilePresent`/`readJson` seams (existsSync,
    // readJsonFile) are wired up, not just the injected fakes every other
    // test uses -- by writing a REAL package.json/stryker.conf.json to a temp
    // directory and asserting their actual content is reflected, not merely
    // that the defaults tolerate a missing file.
    const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'guardrails-detect-'));
    writeFileSync(
      path.join(repoRoot, 'package.json'),
      JSON.stringify({ devDependencies: { eslint: '^9' } }),
    );
    writeFileSync(path.join(repoRoot, 'stryker.conf.json'), '{}');

    const exec = fakeExec({
      'git rev-parse --show-toplevel': ok(`${repoRoot}\n`),
    });
    const result = await detect({ exec, cwd: repoRoot });
    expect(result.hasStrykerConfig).toBe(true);
    expect([...result.declaredProviders]).toEqual(['eslint']);
  });
});

describe('Swift (GR-11)', () => {
  const LIST = 'git ls-files -- Package.swift */Package.swift';

  function listing(stdout: string): Exec {
    return fakeExec({ [LIST]: ok(stdout) });
  }

  it('finds no Swift root in a repository with no package manifest', async () => {
    const found = await facts({});
    expect(found.swift).toStrictEqual({
      roots: [],
      hasStack: false,
      hasConfig: false,
    });
  });

  it('asks git for the tracked manifests, from the repository root', async () => {
    const { exec, calls } = recordingFakeExec();
    await facts({}, exec);
    expect(calls.filter(({ args }) => args[0] === 'ls-files')).toStrictEqual([
      {
        command: 'git',
        args: ['ls-files', '--', 'Package.swift', '*/Package.swift'],
        cwd: '/repo',
      },
    ]);
  });

  it('reads the top-level directory of each manifest as a root, once, in order', async () => {
    const found = await facts(
      {},
      listing(
        [
          'mac/Package.swift',
          'ios/Packages/Core/Package.swift',
          'ios/Packages/UI/Package.swift',
          '',
        ].join('\n'),
      ),
    );
    expect(found.swift.roots).toStrictEqual(['ios', 'mac']);
  });

  it('reads a manifest at the top as the repository itself', async () => {
    const found = await facts(
      {},
      listing('Package.swift\nTools/Lint/Package.swift\n'),
    );
    expect(found.swift.roots).toStrictEqual(['.', 'Tools']);
  });

  it('finds none when git cannot list the files', async () => {
    const failed = await facts(
      {},
      fakeExec({
        [LIST]: { stdout: 'ios/Package.swift\n', stderr: 'fatal', code: 128 },
      }),
    );
    expect(failed.swift.roots).toStrictEqual([]);
  });

  it.each([
    [
      'a swift stack',
      [
        { pack: 'typescript', root: '.' },
        { pack: 'swift', root: 'ios' },
      ],
      true,
    ],
    ['only a typescript stack', [{ pack: 'typescript', root: '.' }], false],
    ['no stacks', undefined, false],
    ['stacks that are not a list', { pack: 'swift' }, false],
    ['a stack that is not an object', ['swift', 3], false],
  ])('reads a config with %s', async (_label, stacks, hasStack) => {
    const found = await facts({
      '/repo/guardrails.config.json': { stacks },
    });
    expect(found.swift.hasStack).toBe(hasStack);
    expect(found.swift.hasConfig).toBe(true);
  });

  it('reads a config that is not an object as having no Swift stack', async () => {
    const found = await facts({ '/repo/guardrails.config.json': 'nope' });
    expect(found.swift.hasStack).toBe(false);
    expect(found.swift.hasConfig).toBe(true);
  });
});
