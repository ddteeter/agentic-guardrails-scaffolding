import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  ANALYZER_PATTERNS,
  COOLDOWN_DAYS,
  type Inputs,
  type Io,
  type Moved,
  type Packument,
  analyzerReasons,
  decide,
  isAnalyzer,
  main,
  movedVersions,
  parsePackument,
  parseUpdates,
  processIo,
  semverReason,
  versionReason,
} from './dependabot-classify-core.ts';

const DEPENDABOT_YML = readFileSync(
  path.join(import.meta.dirname, '..', '.github', 'dependabot.yml'),
  'utf8',
);

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-16T12:00:00.000Z');
const daysAgo = (days: number): string =>
  new Date(NOW - days * DAY).toISOString();

const tarball = (name: string, version: string): string =>
  `https://registry.npmjs.org/${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version}.tgz`;

function lock(packages: Record<string, unknown>): string {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: { '': {}, ...packages },
  });
}

const entry = (name: string, version: string) => ({
  version,
  resolved: tarball(name, version),
});

const moved = (name: string, version: string): Moved => ({
  name,
  version,
  resolved: tarball(name, version),
});

/**
A package whose versions were each published `days` ago by `by`.
*/
function packument(
  versions: Record<string, { days: number; by?: string }>,
): Packument {
  const time: Record<string, string> = {};
  const publishers: Record<string, string> = {};
  for (const [version, { days, by }] of Object.entries(versions)) {
    time[version] = daysAgo(days);
    if (by !== undefined) publishers[version] = by;
  }
  return { time, publishers };
}

describe('the cooldown', () => {
  it("is every ecosystem's default-days in dependabot.yml", () => {
    const days = DEPENDABOT_YML.matchAll(/default-days: (\d+)/gu)
      .map((match) => match[1])
      .toArray();
    expect(days.length).toBeGreaterThan(0);
    expect(new Set(days)).toStrictEqual(new Set([String(COOLDOWN_DAYS)]));
  });
});

describe('the analyzers', () => {
  it("are dependabot.yml's analyzers group, pattern for pattern", () => {
    const group = /\n {6}analyzers:\n {8}patterns:\n((?: {10}- .+\n)+)/u.exec(
      DEPENDABOT_YML,
    );
    const patterns = (group?.[1] ?? '')
      .matchAll(/- '([^']+)'/gu)
      .map((match) => match[1])
      .toArray();
    expect(patterns).toStrictEqual(ANALYZER_PATTERNS);
  });

  it.each([
    'eslint',
    '@eslint/js',
    'typescript-eslint',
    'eslint-plugin-unicorn',
    'eslint-config-prettier',
    '@vitest/eslint-plugin',
    '@stryker-mutator/core',
    'knip',
    'fallow',
    'jscpd',
    'dependency-cruiser',
  ])('counts %s as an analyzer', (name) => {
    expect(isAnalyzer(name)).toBe(true);
  });

  it.each([
    'esbuild',
    'eslint-scope',
    '@eslint/core',
    '@typescript-eslint/parser',
    'vitest',
    '@stryker-mutator',
    'knipper',
    'xeslint-plugin-a',
  ])('does not count %s', (name) => {
    expect(isAnalyzer(name)).toBe(false);
  });
});

describe('analyzerReasons', () => {
  it('holds the analyzers group by name', () => {
    expect(analyzerReasons('analyzers', [])).toStrictEqual([
      'the analyzers group: a person reviews loose-rules.ts and audit.ts against it',
    ]);
  });

  it('holds each analyzer the PR moves, once, wherever it is grouped', () => {
    expect(
      analyzerReasons('security', ['vitest', 'knip', 'eslint', 'knip']),
    ).toStrictEqual([
      'knip: an analyzer guardrails-core hardcodes rule ids or suppression syntax from',
      'eslint: an analyzer guardrails-core hardcodes rule ids or suppression syntax from',
    ]);
  });

  it('holds nothing else', () => {
    expect(analyzerReasons('development', ['vitest'])).toStrictEqual([]);
  });
});

describe('parseUpdates', () => {
  it("reads fetch-metadata's list", () => {
    expect(
      parseUpdates(
        JSON.stringify([
          {
            dependencyName: 'a',
            updateType: 'version-update:semver-patch',
            newVersion: '1.0.1',
            extra: 1,
          },
        ]),
      ),
    ).toStrictEqual([
      {
        dependencyName: 'a',
        updateType: 'version-update:semver-patch',
        newVersion: '1.0.1',
      },
    ]);
  });

  it.each([
    ['an empty list', '[]'],
    ['an object', '{}'],
    ['a null entry', '[null]'],
    ['a list entry', '[[]]'],
    ['a missing name', '[{"updateType":"x","newVersion":"1"}]'],
    ['a missing type', '[{"dependencyName":"a","newVersion":"1"}]'],
    ['a missing version', '[{"dependencyName":"a","updateType":"x"}]'],
    [
      'a number for a field',
      '[{"dependencyName":1,"updateType":"x","newVersion":"1"}]',
    ],
  ])('refuses %s', (_case, json) => {
    expect(parseUpdates(json)).toBeUndefined();
  });
});

const update = (updateType: string, newVersion: string) => ({
  dependencyName: 'pkg',
  updateType: `version-update:semver-${updateType}`,
  newVersion,
});

describe('semverReason', () => {
  it.each([
    ['minor', '1.2.0'],
    ['minor', '10.0.0'],
    ['patch', '1.2.3'],
    ['patch', '0.3.1'],
    ['patch', '0.10.1'],
  ])('lets a %s to %s through', (type, version) => {
    expect(semverReason(update(type, version))).toBeUndefined();
  });

  it.each([
    ['minor', '0.3.0'],
    ['minor', '0.10.0'],
    ['patch', '0.0.4'],
    ['patch', '0.0.14'],
    ['major', '2.0.0'],
  ])('holds a %s to %s', (type, version) => {
    expect(semverReason(update(type, version))).toBe(
      `pkg ${version}: version-update:semver-${type} is not a compatible minor or patch`,
    );
  });
});

describe('movedVersions', () => {
  const base = lock({
    'node_modules/a': entry('a', '1.0.0'),
    'node_modules/b': entry('b', '2.0.0'),
    'node_modules/x/node_modules/a': entry('a', '1.0.0'),
  });

  it('lists what the head installs that the base does not, once each', () => {
    const head = lock({
      'node_modules/a': entry('a', '1.1.0'),
      'node_modules/b': entry('b', '2.0.0'),
      'node_modules/x/node_modules/a': entry('a', '1.1.0'),
      'node_modules/@s/c': entry('@s/c', '3.0.0'),
    });
    expect(movedVersions(base, head)).toStrictEqual([
      moved('a', '1.1.0'),
      moved('@s/c', '3.0.0'),
    ]);
  });

  it('counts a changed URL at the same version as moved', () => {
    const head = lock({
      'node_modules/a': {
        version: '1.0.0',
        resolved: 'https://example.com/a.tgz',
      },
      'node_modules/b': entry('b', '2.0.0'),
      'node_modules/x/node_modules/a': entry('a', '1.0.0'),
    });
    expect(movedVersions(base, head)).toStrictEqual([
      { name: 'a', version: '1.0.0', resolved: 'https://example.com/a.tgz' },
    ]);
  });

  it('names an aliased entry by the lockfile name field', () => {
    const head = lock({
      'node_modules/alias': { name: 'real', ...entry('real', '1.0.0') },
    });
    expect(movedVersions(lock({}), head)).toStrictEqual([
      moved('real', '1.0.0'),
    ]);
  });

  it('names a nested entry by the last node_modules in its path', () => {
    const head = lock({
      'node_modules/x/node_modules/@s/d': entry('@s/d', '1.0.0'),
    });
    expect(movedVersions(lock({}), head)).toStrictEqual([
      moved('@s/d', '1.0.0'),
    ]);
  });

  it('skips the root and bundled entries', () => {
    const head = JSON.stringify({
      packages: {
        '': { version: '9.9.9' },
        'node_modules/p/node_modules/q': { version: '1.0.0', inBundle: true },
      },
    });
    expect(movedVersions(lock({}), head)).toStrictEqual([]);
  });

  it('skips workspace links and the workspaces they point at', () => {
    // What npm writes for a workspace: a versionless link in node_modules,
    // and the workspace itself at its own path. Neither is a registry
    // install -- both are this repo's own code.
    const workspaces = (version: string) =>
      lock({
        'node_modules/w': { resolved: 'w', link: true },
        w: { name: 'w', version },
        'w/node_modules/q': entry('q', '1.0.0'),
      });
    expect(
      movedVersions(workspaces('1.0.0'), workspaces('2.0.0')),
    ).toStrictEqual([]);
    expect(movedVersions(lock({}), workspaces('1.0.0'))).toStrictEqual([
      moved('q', '1.0.0'),
    ]);
  });

  it('keeps an entry whose link is anything but true', () => {
    const head = lock({
      'node_modules/q': { ...entry('q', '1.0.0'), link: 'yes' },
    });
    expect(movedVersions(lock({}), head)).toStrictEqual([moved('q', '1.0.0')]);
  });

  it('keeps an entry whose inBundle is anything but true', () => {
    const head = lock({
      'node_modules/q': { ...entry('q', '1.0.0'), inBundle: 'yes' },
    });
    expect(movedVersions(lock({}), head)).toStrictEqual([moved('q', '1.0.0')]);
  });

  it.each([
    ['no packages', JSON.stringify({})],
    ['an entry with no version', lock({ 'node_modules/a': {} })],
    ['an entry that is not an object', lock({ 'node_modules/a': null })],
    ['packages as a list', JSON.stringify({ packages: [] })],
    ['packages as null', JSON.stringify({ packages: null })],
    ['a number', '5'],
    ['null', 'null'],
  ])('refuses a lockfile with %s', (_case, broken) => {
    expect(movedVersions(base, broken)).toBeUndefined();
    expect(movedVersions(broken, base)).toBeUndefined();
  });
});

const trusted = (config: string) => ({
  _npmUser: {
    name: 'GitHub Actions',
    trustedPublisher: { id: 'github', oidcConfigId: config },
  },
});

describe('parsePackument', () => {
  it("keeps the publish times and each version's publisher", () => {
    expect(
      parsePackument(
        JSON.stringify({
          time: { created: 'c', '1.0.0': 't1', '2.0.0': 5 },
          versions: {
            '1.0.0': { _npmUser: { name: 'alice' } },
            '2.0.0': {},
            '3.0.0': { _npmUser: { name: 7 } },
            '4.0.0': null,
            '5.0.0': { _npmUser: 'bob' },
            '6.0.0': { _npmUser: null },
          },
        }),
      ),
    ).toStrictEqual({
      time: { created: 'c', '1.0.0': 't1' },
      publishers: { '1.0.0': 'alice' },
    });
  });

  it('names a trusted publisher by its OIDC configuration too', () => {
    const versions = {
      '1.0.0': trusted('oidc:a'),
      '1.1.0': trusted('a'),
      '1.2.0': trusted('b'),
      '1.3.0': trusted('repo-oidc:c'),
    };
    const document = JSON.stringify({ time: {}, versions });
    expect(parsePackument(document)?.publishers).toStrictEqual({
      '1.0.0': 'GitHub Actions (a)',
      '1.1.0': 'GitHub Actions (a)',
      '1.2.0': 'GitHub Actions (b)',
      '1.3.0': 'GitHub Actions (repo-oidc:c)',
    });
  });

  it('records no publisher for a trusted publish with no account name', () => {
    const versions = {
      '1.0.0': { _npmUser: { trustedPublisher: { oidcConfigId: 'a' } } },
    };
    const document = JSON.stringify({ time: {}, versions });
    expect(parsePackument(document)?.publishers).toStrictEqual({});
  });

  it.each([
    ['no time', { versions: {} }],
    ['no versions', { time: {} }],
    ['a list', []],
    ['null', null],
  ])('refuses a document with %s', (_case, document) => {
    expect(parsePackument(JSON.stringify(document))).toBeUndefined();
  });
});

describe('versionReason', () => {
  const known = packument({
    '1.0.0': { days: 40, by: 'alice' },
    '1.1.0': { days: 10, by: 'alice' },
  });

  it('lets a version through that is old enough, by a known publisher', () => {
    expect(versionReason(moved('p', '1.1.0'), known, NOW)).toBeUndefined();
  });

  it('lets a version through at exactly the cooldown', () => {
    const edge = packument({
      '1.0.0': { days: 40, by: 'alice' },
      '1.1.0': { days: COOLDOWN_DAYS, by: 'alice' },
    });
    expect(versionReason(moved('p', '1.1.0'), edge, NOW)).toBeUndefined();
  });

  it('holds a version younger than the cooldown', () => {
    const young = packument({
      '1.0.0': { days: 40, by: 'alice' },
      '1.1.0': { days: COOLDOWN_DAYS - 0.01, by: 'alice' },
    });
    expect(versionReason(moved('p', '1.1.0'), young, NOW)).toBe(
      `p@1.1.0: published under ${String(COOLDOWN_DAYS)} days ago`,
    );
  });

  it('holds a version from an account new to the package', () => {
    const taken = packument({
      '1.0.0': { days: 40, by: 'alice' },
      '1.1.0': { days: 10, by: 'mallory' },
    });
    expect(versionReason(moved('p', '1.1.0'), taken, NOW)).toBe(
      'p@1.1.0: published by an account new to the package',
    );
  });

  it('lets a version through when any earlier publisher matches', () => {
    const shared = packument({
      '1.0.0': { days: 50, by: 'bob' },
      '1.1.0': { days: 40, by: 'alice' },
      '1.2.0': { days: 10, by: 'alice' },
    });
    expect(versionReason(moved('p', '1.2.0'), shared, NOW)).toBeUndefined();
  });

  it('counts only versions published before it as earlier', () => {
    const later = packument({
      '1.1.0': { days: 10, by: 'mallory' },
      '1.2.0': { days: 8, by: 'mallory' },
    });
    expect(versionReason(moved('p', '1.1.0'), later, NOW)).toBe(
      'p@1.1.0: published by an account new to the package',
    );
  });

  it('holds a package first version', () => {
    const first = packument({ '1.0.0': { days: 30, by: 'alice' } });
    expect(versionReason(moved('p', '1.0.0'), first, NOW)).toBe(
      'p@1.0.0: published by an account new to the package',
    );
  });

  it('does not count a publisher whose version has no publish time', () => {
    const untimed: Packument = {
      time: { '1.1.0': daysAgo(10) },
      publishers: { '1.0.0': 'alice', '1.1.0': 'alice' },
    };
    expect(versionReason(moved('p', '1.1.0'), untimed, NOW)).toBe(
      'p@1.1.0: published by an account new to the package',
    );
  });

  it('holds a version with no publisher recorded', () => {
    const unnamed = packument({
      '1.0.0': { days: 40, by: 'alice' },
      '1.1.0': { days: 10 },
    });
    expect(versionReason(moved('p', '1.1.0'), unnamed, NOW)).toBe(
      'p@1.1.0: no publisher recorded',
    );
  });

  it('holds a version with no publish time', () => {
    expect(versionReason(moved('p', '9.0.0'), known, NOW)).toBe(
      'p@9.0.0: no publish time',
    );
  });

  it('holds a package the registry did not answer for, and says why', () => {
    expect(versionReason(moved('p', '1.1.0'), 'Error: 503', NOW)).toBe(
      'p@1.1.0: the registry could not be read (Error: 503)',
    );
  });

  it('holds an entry from anywhere but its registry tarball', () => {
    const elsewhere = {
      ...moved('p', '1.1.0'),
      resolved: 'https://example.com/p.tgz',
    };
    expect(versionReason(elsewhere, known, NOW)).toBe(
      'p@1.1.0: not resolved from the npm registry',
    );
    expect(
      versionReason({ ...elsewhere, resolved: undefined }, known, NOW),
    ).toBe('p@1.1.0: not resolved from the npm registry');
  });

  it('builds a scoped package tarball from the name after the slash', () => {
    expect(versionReason(moved('@s/p', '1.1.0'), known, NOW)).toBeUndefined();
  });
});

const PATCH = JSON.stringify([
  {
    dependencyName: 'p',
    updateType: 'version-update:semver-patch',
    newVersion: '1.1.0',
  },
]);
const BASE_LOCK = lock({ 'node_modules/p': entry('p', '1.0.0') });
const HEAD_LOCK = lock({
  'node_modules/p': entry('p', '1.1.0'),
  'node_modules/q': entry('q', '2.0.0'),
  'node_modules/z/node_modules/q': entry('q', '2.0.0'),
});
const ONLY_P = lock({ 'node_modules/p': entry('p', '1.1.0') });
const DOCUMENTS: Record<string, Packument> = {
  p: packument({
    '1.0.0': { days: 40, by: 'a' },
    '1.1.0': { days: 9, by: 'a' },
  }),
  q: packument({
    '1.0.0': { days: 40, by: 'b' },
    '2.0.0': { days: 2, by: 'b' },
  }),
};

function inputs(overrides: Partial<Inputs> = {}): Inputs {
  return {
    ecosystem: 'npm_and_yarn',
    group: 'development',
    updatesJson: PATCH,
    baseLock: BASE_LOCK,
    headLock: HEAD_LOCK,
    packument: (name) => Promise.resolve(DOCUMENTS[name] ?? 'unknown'),
    now: NOW,
    ...overrides,
  };
}

describe('decide', () => {
  it('merges when every rule holds', async () => {
    expect(await decide(inputs({ headLock: ONLY_P }))).toStrictEqual({
      merge: true,
      reasons: [],
    });
  });

  it('holds for a version the update list does not name, and says why', async () => {
    expect(await decide(inputs())).toStrictEqual({
      merge: false,
      reasons: [`q@2.0.0: published under ${String(COOLDOWN_DAYS)} days ago`],
    });
  });

  it('lists the semver reasons, then the analyzers, then the lockfile', async () => {
    const major = JSON.stringify([
      {
        dependencyName: 'knip',
        updateType: 'version-update:semver-major',
        newVersion: '2.0.0',
      },
    ]);
    const decision = await decide(inputs({ updatesJson: major }));
    expect(decision.reasons).toStrictEqual([
      'knip 2.0.0: version-update:semver-major is not a compatible minor or patch',
      'knip: an analyzer guardrails-core hardcodes rule ids or suppression syntax from',
      `q@2.0.0: published under ${String(COOLDOWN_DAYS)} days ago`,
    ]);
  });

  it('holds the analyzers group', async () => {
    expect(
      await decide(inputs({ group: 'analyzers', headLock: ONLY_P })),
    ).toStrictEqual({
      merge: false,
      reasons: [
        'the analyzers group: a person reviews loose-rules.ts and audit.ts against it',
      ],
    });
  });

  it('holds an analyzer the lockfile moves that the update list does not name', async () => {
    const withPlugin = lock({
      'node_modules/p': entry('p', '1.1.0'),
      'node_modules/eslint-plugin-x': entry('eslint-plugin-x', '1.0.0'),
    });
    const plugin = packument({
      '0.9.0': { days: 40, by: 'a' },
      '1.0.0': { days: 9, by: 'a' },
    });
    const decision = await decide(
      inputs({
        headLock: withPlugin,
        packument: (name) => Promise.resolve(DOCUMENTS[name] ?? plugin),
      }),
    );
    expect(decision).toStrictEqual({
      merge: false,
      reasons: [
        'eslint-plugin-x: an analyzer guardrails-core hardcodes rule ids or suppression syntax from',
      ],
    });
  });

  it('reads the registry once per package', async () => {
    const asked: string[] = [];
    await decide(
      inputs({
        packument: (name) => {
          asked.push(name);
          return Promise.resolve(DOCUMENTS[name] ?? 'unknown');
        },
      }),
    );
    expect(asked).toStrictEqual(['p', 'q']);
  });

  it('holds anything that is not npm', async () => {
    expect(await decide(inputs({ ecosystem: 'github_actions' }))).toStrictEqual(
      {
        merge: false,
        reasons: ['ecosystem github_actions'],
      },
    );
  });

  it('holds an update list it cannot read', async () => {
    expect(await decide(inputs({ updatesJson: '[]' }))).toStrictEqual({
      merge: false,
      reasons: ['the update list could not be read'],
    });
  });

  it('holds a lockfile it cannot read', async () => {
    expect(await decide(inputs({ headLock: '{}' }))).toStrictEqual({
      merge: false,
      reasons: ['a lockfile could not be read'],
    });
  });
});

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

interface Run {
  readonly calls: Call[];
  readonly output: string;
  readonly stdout: string;
}

const REPO = 'owner/repo';
const contents = (sha: string): string =>
  `https://api.github.com/repos/${REPO}/contents/package-lock.json?ref=${sha}`;

function packumentJson(document: Packument): string {
  const versions: Record<string, unknown> = {};
  for (const [version, name] of Object.entries(document.publishers)) {
    versions[version] = { _npmUser: { name } };
  }
  return JSON.stringify({ time: document.time, versions });
}

const ROUTES: Record<string, string> = {
  [contents('base000')]: BASE_LOCK,
  [contents('head000')]: ONLY_P,
  'https://registry.npmjs.org/p': packumentJson(
    DOCUMENTS.p ?? { time: {}, publishers: {} },
  ),
};

const ENV = {
  ECOSYSTEM: 'npm_and_yarn',
  GROUP: 'development',
  UPDATES: PATCH,
  REPO,
  BASE_SHA: 'base000',
  HEAD_SHA: 'head000',
  GH_TOKEN: 'token000',
  GITHUB_OUTPUT: '/out',
};

async function classify(
  options: {
    readonly env?: Record<string, string | undefined>;
    readonly routes?: Record<string, string>;
    /**
    URLs that answer 500, with their route's body.
    */
    readonly failing?: readonly string[];
  } = {},
): Promise<Run> {
  const calls: Call[] = [];
  let output = '';
  let stdout = '';
  const routes = options.routes ?? ROUTES;
  const io: Io = {
    env: options.env ?? ENV,
    fetch: (url, init) => {
      calls.push({ url, init });
      const body = routes[url];
      return Promise.resolve(
        body === undefined
          ? new Response('missing', { status: 404 })
          : new Response(body, {
              status: options.failing?.includes(url) === true ? 500 : 200,
            }),
      );
    },
    appendFile: (file, text) => {
      expect(file).toBe('/out');
      output += text;
    },
    write: (text) => {
      stdout += text;
    },
    now: () => NOW,
  };
  await main(io);
  return { calls, output, stdout };
}

function delimiter(text: string): string | undefined {
  return /^held<<(\S+)$/mu.exec(text)?.[1];
}

/**
The two outputs a run wrote, read the way the runner reads them.
*/
function outputs(text: string): { merge: string; held: string } {
  const merge = /^merge=(.*)$/mu.exec(text)?.[1] ?? '';
  const held = /^held<<(\S+)\n([\s\S]*?)\n\1$/mu.exec(text)?.[2] ?? '';
  return { merge, held };
}

describe('main', () => {
  it('answers yes for a PR every rule lets through', async () => {
    const run = await classify();
    expect(outputs(run.output)).toStrictEqual({ merge: 'true', held: '' });
    expect(run.stdout).toBe('May merge itself: true\n\n');
  });

  it('reads both lockfiles as data, through the contents API', async () => {
    const run = await classify();
    const github = run.calls.filter((call) =>
      call.url.startsWith('https://api.github.com/'),
    );
    expect(github.map((call) => call.url)).toStrictEqual([
      contents('base000'),
      contents('head000'),
    ]);
    for (const call of github) {
      expect(call.init.headers).toStrictEqual({
        Accept: 'application/vnd.github.raw+json',
        Authorization: 'Bearer token000',
        'X-GitHub-Api-Version': '2022-11-28',
      });
    }
  });

  it('gives every request a timeout', async () => {
    const run = await classify();
    expect(run.calls).toHaveLength(3);
    for (const call of run.calls) {
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('asks the registry for a package by name, with no credential', async () => {
    const run = await classify();
    expect(run.calls[2]).toStrictEqual({
      url: 'https://registry.npmjs.org/p',
      init: { headers: {}, signal: expect.any(AbortSignal) },
    });
  });

  it('asks the registry for a scoped package with its slash encoded', async () => {
    const scoped = lock({ 'node_modules/@s/p': entry('@s/p', '1.1.0') });
    const run = await classify({
      routes: {
        ...ROUTES,
        [contents('head000')]: scoped,
        'https://registry.npmjs.org/@s%2Fp':
          ROUTES['https://registry.npmjs.org/p'] ?? '',
      },
    });
    expect(run.calls[2]?.url).toBe('https://registry.npmjs.org/@s%2Fp');
    expect(outputs(run.output).merge).toBe('true');
  });

  it('holds, and says why, with one held line per reason', async () => {
    const run = await classify({ env: { ...ENV, GROUP: 'analyzers' } });
    expect(outputs(run.output)).toStrictEqual({
      merge: 'false',
      held: '- held: the analyzers group: a person reviews loose-rules.ts and audit.ts against it',
    });
    expect(run.stdout).toBe(
      'May merge itself: false\n- held: the analyzers group: a person reviews loose-rules.ts and audit.ts against it\n',
    );
  });

  it('reads a missing group as no group', async () => {
    const { GROUP: _group, ...noGroup } = ENV;
    const run = await classify({ env: noGroup });
    expect(outputs(run.output).merge).toBe('true');
  });

  it('holds when the contents API answers with an error, whatever the body', async () => {
    const run = await classify({ failing: [contents('head000')] });
    expect(outputs(run.output)).toStrictEqual({
      merge: 'false',
      held: `- held: not read: Error: ${contents('head000')}: 500`,
    });
  });

  it('holds when the registry answers with an error, whatever the body', async () => {
    const run = await classify({ failing: ['https://registry.npmjs.org/p'] });
    expect(outputs(run.output)).toStrictEqual({
      merge: 'false',
      held: '- held: p@1.1.0: the registry could not be read (Error: https://registry.npmjs.org/p: 500)',
    });
  });

  it('holds when the registry body is not a package document', async () => {
    const run = await classify({
      routes: { ...ROUTES, 'https://registry.npmjs.org/p': '{}' },
    });
    expect(outputs(run.output).held).toBe(
      '- held: p@1.1.0: the registry could not be read (not a package document)',
    );
  });

  it('holds when the registry cannot be reached, and says why', async () => {
    const run = await classify({
      routes: {
        [contents('base000')]: BASE_LOCK,
        [contents('head000')]: ONLY_P,
      },
    });
    expect(outputs(run.output).held).toBe(
      '- held: p@1.1.0: the registry could not be read (Error: https://registry.npmjs.org/p: 404)',
    );
  });

  it('holds a registry document that is not JSON', async () => {
    const run = await classify({
      routes: { ...ROUTES, 'https://registry.npmjs.org/p': 'not json' },
    });
    expect(outputs(run.output).held).toMatch(
      /^- held: p@1\.1\.0: the registry could not be read \(SyntaxError: /u,
    );
  });

  it('holds an update list that is not JSON', async () => {
    const run = await classify({ env: { ...ENV, UPDATES: 'not json' } });
    expect(outputs(run.output).merge).toBe('false');
    expect(outputs(run.output).held).toMatch(
      /^- held: not read: SyntaxError: /u,
    );
  });

  it.each(['ECOSYSTEM', 'UPDATES', 'BASE_SHA', 'HEAD_SHA', 'REPO', 'GH_TOKEN'])(
    'holds when %s is missing or empty',
    async (name) => {
      for (const value of [undefined, '']) {
        const run = await classify({ env: { ...ENV, [name]: value } });
        expect(outputs(run.output)).toStrictEqual({
          merge: 'false',
          held: `- held: not read: Error: ${name} is not set`,
        });
      }
    },
  );

  it('fails when it has nowhere to write its answer', async () => {
    await expect(
      classify({ env: { ...ENV, GITHUB_OUTPUT: undefined } }),
    ).rejects.toThrow('GITHUB_OUTPUT is not set');
  });

  it('closes the held list with a delimiter no reason can guess', async () => {
    const first = await classify();
    const second = await classify();
    expect(delimiter(first.output)).toMatch(/^END_OF_HELD_[\da-f-]{36}$/u);
    expect(delimiter(first.output)).not.toBe(delimiter(second.output));
  });

  it('writes merge last, so nothing in the held list can set it', async () => {
    const run = await classify({ env: { ...ENV, GROUP: 'analyzers' } });
    expect(run.output.trimEnd().split('\n').at(-1)).toBe('merge=false');
  });
});

describe('processIo', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is this process's environment and clock", () => {
    expect(processIo.env).toBe(process.env);
    expect(processIo.now).toBe(Date.now);
  });

  it('fetches with the global fetch', async () => {
    const answer = new Response('ok');
    const fetch = vi.fn(() => Promise.resolve(answer));
    vi.stubGlobal('fetch', fetch);
    const init = { headers: { a: 'b' } };
    expect(await processIo.fetch('https://example.test/', init)).toBe(answer);
    expect(fetch).toHaveBeenCalledWith('https://example.test/', init);
  });

  it('writes to stdout', () => {
    const write: MockInstance<typeof process.stdout.write> = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    processIo.write('hello\n');
    expect(write).toHaveBeenCalledWith('hello\n');
  });

  it('appends to a file', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'classify-'));
    const file = path.join(directory, 'output');
    try {
      writeFileSync(file, 'a\n');
      processIo.appendFile(file, 'b\n');
      expect(readFileSync(file, 'utf8')).toBe('a\nb\n');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
