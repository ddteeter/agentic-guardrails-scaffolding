/**
The manifest-reading analyzers' runners (GR-08): `swift-settings` and
`spm-lock`. What they spawn and read, which packages they cover, and what
they make of `swift package dump-package` as recorded from the real tool
(the package placed at `/repo/ios`).
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftAnalyzer,
  type SwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import type { Violation } from '../../src/violation.js';
import { readRecording } from '../swift-tools/recording.js';
import { RESOLVED_FILE } from '../swift-tools/scenarios.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';
const DUMP = 'swift package dump-package --package-path';

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE,
    ...keys,
  };
}

function recorded(name: string, root = '/repo/ios'): ExecResult {
  const { exitCode, stdout, stderr } = readRecording(name, root);
  return { code: exitCode, stdout, stderr };
}

interface World {
  /**
  What `dump-package` answers for each package directory (absolute).
  */
  manifests?: Record<string, ExecResult>;
  disk?: Record<string, string>;
  globbed?: string[];
}

function world(given: World) {
  const log: string[] = [];
  const options: {
    cwd: string | undefined;
    developerDir: string | undefined;
  }[] = [];
  const exec: Exec = (command, args, execOptions) => {
    log.push([command, ...args].join(' '));
    options.push({
      cwd: execOptions?.cwd,
      developerDir: execOptions?.env?.DEVELOPER_DIR,
    });
    return Promise.resolve(
      given.manifests?.[args.at(-1) ?? ''] ??
        recorded('dump-package-minimal', args.at(-1)),
    );
  };
  const globs: (readonly string[])[] = [];
  const seams: SwiftSeams = {
    env: () => ({}),
    exists: (file) =>
      [
        `${XCODE}/usr/bin/xcodebuild`,
        '/repo/ios/Package.swift',
        '/repo/ios/Packages/Other/Package.swift',
        '/repo/ios/Tools/Lint/Package.swift',
      ].includes(file),
    realpath: (directory) => directory,
    glob: (patterns) => {
      globs.push(patterns);
      return given.globbed ?? [];
    },
    readFile: (file) => {
      log.push(`read ${file}`);
      return given.disk?.[file];
    },
    removeFile: () => {
      throw new Error('no manifest analyzer removes a file');
    },
  };
  return { exec, seams, log, options, globs };
}

function analyzer(tool: string, seams: SwiftSeams): SwiftAnalyzer {
  const found = swiftAnalyzers({ seams: seams }).find(
    (candidate) => candidate.tool === tool,
  );
  if (found === undefined) {
    throw new Error(`the Swift pack has no ${tool} analyzer`);
  }
  return found;
}

async function run(
  tool: string,
  given: World,
  over: { stack?: StackConfig; files?: string[]; profile?: Rung } = {},
): Promise<{ violations: Violation[]; made: ReturnType<typeof world> }> {
  const made = world(given);
  const violations = await analyzer(tool, made.seams).run(
    {
      exec: made.exec,
      repoRoot: '/repo',
      ...(over.profile !== undefined && { profile: over.profile }),
    },
    (name) => name,
    over.files ?? ['ios/Package.swift'],
    over.stack ?? stack(),
  );
  return { violations, made };
}

function rules(violations: readonly Violation[]): string[] {
  return violations.map(({ ruleId, file }) => `${ruleId} ${file}`);
}

/**
The recorded manifest's one local dependency, `../Core`: a package of
nothing, so that it adds no finding of its own.
*/
const CORE: ExecResult = {
  code: 0,
  stdout: JSON.stringify({ name: 'Core', dependencies: [], targets: [] }),
  stderr: '',
};

const RICH = {
  '/repo/ios': recorded('dump-package-rich'),
  '/repo/ios/Core': CORE,
};

/**
How many plugin findings the recorded manifest gets under `allowPluginsIn`.
*/
async function pluginRules(allowPluginsIn: string[]): Promise<number> {
  const { violations } = await run(
    'spm-lock',
    { manifests: RICH },
    { stack: stack({ allowPluginsIn }) },
  );
  return violations.filter(({ ruleId }) => ruleId === 'spm-lock/plugin').length;
}

describe('the manifest analyzers in the Swift table', () => {
  it('are whole-project analyzers of the toolchain, at the commit rung, and the two app analyzers are the only other ones', () => {
    const table = swiftAnalyzers({ seams: world({}).seams });
    expect(
      table
        .filter(({ scope }) => scope === 'whole-project')
        .map(({ tool, provider, minRung }) =>
          [tool, provider, minRung].join(' '),
        ),
    ).toStrictEqual([
      'swift-settings swift commit',
      'spm-lock swift commit',
      'swift-imports swift commit',
      'periphery periphery commit',
      'swift-app-build xcodegen push',
      'swift-bundle xcodegen ci',
    ]);
  });
});

describe('swift-settings', () => {
  it('dumps the touched package’s manifest from the stack root, and reports its targets', async () => {
    const { violations, made } = await run('swift-settings', {
      manifests: RICH,
    });
    // The manifest's local dependency is read after it.
    expect(made.log).toStrictEqual([
      `${DUMP} /repo/ios`,
      `${DUMP} /repo/ios/Core`,
    ]);
    expect(made.options).toStrictEqual([
      { cwd: '/repo/ios', developerDir: XCODE },
      { cwd: '/repo/ios', developerDir: XCODE },
    ]);
    expect(new Set(rules(violations))).toStrictEqual(
      new Set([
        'swift-settings/language-mode ios/Package.swift',
        'swift-settings/missing ios/Package.swift',
        'swift-settings/downgrade ios/Package.swift',
      ]),
    );
    // Loose and Plain each lack the seven default settings.
    expect(
      violations.filter(({ ruleId }) => ruleId === 'swift-settings/missing'),
    ).toHaveLength(14);
  });

  it('holds targets to the stack’s own required settings when it names them', async () => {
    const { violations } = await run(
      'swift-settings',
      { manifests: RICH },
      { stack: stack({ requiredSettings: ['define(DEBUG_MENU)'] }) },
    );
    expect(
      violations
        .filter(({ ruleId }) => ruleId === 'swift-settings/missing')
        .map(({ message }) => message.split(' ', 2)[1]),
    ).toStrictEqual(['App', 'Plain', 'AppTests']);
  });

  it('requires nothing but the language mode when the stack’s list is empty', async () => {
    const { violations } = await run(
      'swift-settings',
      {},
      { stack: stack({ requiredSettings: [] }) },
    );
    expect(violations).toStrictEqual([]);
  });

  it('reports a manifest that could not be read as a failed analyzer', async () => {
    const { violations } = await run('swift-settings', {
      manifests: { '/repo/ios': recorded('dump-package-broken') },
    });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain(
      'swift-settings exited with code 1',
    );
    expect(violations[0]?.message).toContain('Invalid manifest');
  });

  it('reports output that is not a manifest, even from a clean exit', async () => {
    const { violations } = await run('swift-settings', {
      manifests: { '/repo/ios': { code: 0, stdout: '{}', stderr: '' } },
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain(
      'swift-settings exited with code 0 and produced no parseable violations',
    );
  });

  it('covers each touched package below ci, and every configured one at ci', async () => {
    const files = [
      'ios/Packages/Other/Sources/Other/A.swift',
      'ios/Sources/B.swift',
    ];
    const scoped = stack({ packages: ['ios/Tools/*'], requiredSettings: [] });
    const below = await run('swift-settings', {}, { files, stack: scoped });
    expect(below.made.log).toStrictEqual([
      `${DUMP} /repo/ios/Packages/Other`,
      `${DUMP} /repo/ios`,
    ]);
    const ci = await run(
      'swift-settings',
      { globbed: ['ios/Tools/Lint', 'ios/Tools/NoManifest', 'ios'] },
      { files, stack: scoped, profile: 'ci' },
    );
    expect(ci.made.log).toStrictEqual([
      `${DUMP} /repo/ios/Packages/Other`,
      `${DUMP} /repo/ios`,
      `${DUMP} /repo/ios/Tools/Lint`,
    ]);
    expect(ci.made.globs).toStrictEqual([['ios/Tools/*']]);
  });

  it('covers every configured package when the import rules file is in the change', async () => {
    const globbed = ['ios/Tools/Lint'];
    const scoped = stack({ packages: ['ios/Tools/*'], requiredSettings: [] });
    const byDefault = await run(
      'swift-settings',
      { globbed },
      { files: ['ios/guardrails-imports.json'], stack: scoped },
    );
    // The rules file sits in the root package, which is therefore touched.
    expect(byDefault.made.log).toStrictEqual([
      `${DUMP} /repo/ios`,
      `${DUMP} /repo/ios/Tools/Lint`,
    ]);
    const named = await run(
      'swift-settings',
      { globbed },
      {
        files: ['config/imports.json'],
        stack: { ...scoped, importRules: 'config/imports.json' },
      },
    );
    expect(named.made.log).toStrictEqual([`${DUMP} /repo/ios/Tools/Lint`]);
    const other = await run(
      'swift-settings',
      { globbed },
      {
        files: ['ios/guardrails-imports.json'],
        stack: { ...scoped, importRules: 'config/imports.json' },
      },
    );
    expect(other.made.log).toStrictEqual([`${DUMP} /repo/ios`]);
    expect(other.made.globs).toStrictEqual([]);
  });

  it('spawns nothing for a change in no package', async () => {
    const { violations, made } = await run(
      'swift-settings',
      {},
      { files: ['ios/App/Main.swift'], stack: stack({ root: 'ios/App' }) },
    );
    expect(violations).toStrictEqual([]);
    expect(made.log).toStrictEqual([]);
  });
});

describe('spm-lock', () => {
  it('judges the manifest and the lockfile beside it', async () => {
    const { violations, made } = await run(
      'spm-lock',
      {
        manifests: RICH,
        disk: { '/repo/ios/Package.resolved': RESOLVED_FILE },
      },
      {
        stack: stack({
          allowlist: [{ identity: 'swift-tagged', version: '0.10.0' }],
        }),
      },
    );
    expect(made.log).toStrictEqual([
      `${DUMP} /repo/ios`,
      'read /repo/ios/Package.resolved',
      `${DUMP} /repo/ios/Core`,
      'read /repo/ios/Core/Package.resolved',
    ]);
    expect(rules(violations)).toStrictEqual([
      'spm-lock/not-exact ios/Package.swift',
      'spm-lock/not-allowlisted ios/Package.swift',
      'spm-lock/branch-pin ios/Package.swift',
      'spm-lock/not-allowlisted ios/Package.swift',
      'spm-lock/revision-pin ios/Package.swift',
      'spm-lock/not-allowlisted ios/Package.swift',
      'spm-lock/plugin ios/Package.swift',
      'spm-lock/unsafe-flags ios/Package.swift',
      'spm-lock/binary-target ios/Package.swift',
      'spm-lock/plugin ios/Package.swift',
    ]);
  });

  it('allows nothing remote for a stack with no allowlist', async () => {
    const { violations } = await run('spm-lock', {
      manifests: RICH,
      disk: { '/repo/ios/Package.resolved': RESOLVED_FILE },
    });
    expect(
      rules(violations).filter((rule) => rule.includes('not-allowlisted')),
    ).toStrictEqual([
      'spm-lock/not-allowlisted ios/Package.swift',
      'spm-lock/not-allowlisted ios/Package.swift',
      'spm-lock/not-allowlisted ios/Package.swift',
      'spm-lock/not-allowlisted ios/Package.swift',
      'spm-lock/not-allowlisted ios/Package.resolved',
    ]);
  });

  it('reports a package with remote dependencies and no lockfile', async () => {
    const { violations } = await run(
      'spm-lock',
      { manifests: RICH },
      {
        stack: stack({
          allowlist: [{ identity: 'swift-tagged', version: '0.10.0' }],
        }),
      },
    );
    expect(rules(violations)).toContain(
      'spm-lock/unresolved ios/Package.swift',
    );
  });

  it('asks for no lockfile of a package with no remote dependency', async () => {
    const { violations } = await run('spm-lock', {});
    expect(violations).toStrictEqual([]);
  });

  it('allows plugins in a package directory the stack names, and nowhere else', async () => {
    await expect(pluginRules([])).resolves.toBe(2);
    await expect(pluginRules(['ios/Tools/*'])).resolves.toBe(2);
    await expect(pluginRules(['ios/Tools/*', 'ios'])).resolves.toBe(0);
    await expect(pluginRules(['i*'])).resolves.toBe(0);
  });

  it('reports a manifest that could not be read, and reads no lockfile for it', async () => {
    const { violations, made } = await run('spm-lock', {
      manifests: { '/repo/ios': recorded('dump-package-broken') },
    });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('spm-lock exited with code 1');
    expect(made.log).toStrictEqual([`${DUMP} /repo/ios`]);
  });

  it('runs on a change that holds no Swift file at all', async () => {
    const { made } = await run(
      'spm-lock',
      {},
      { files: ['ios/Package.resolved'] },
    );
    expect(made.log).toStrictEqual([
      `${DUMP} /repo/ios`,
      'read /repo/ios/Package.resolved',
    ]);
  });

  it('reads each covered package’s own manifest and lockfile', async () => {
    const { made } = await run(
      'spm-lock',
      {},
      { files: ['ios/Packages/Other/Package.resolved', 'ios/Sources/B.swift'] },
    );
    expect(made.log).toStrictEqual([
      `${DUMP} /repo/ios/Packages/Other`,
      'read /repo/ios/Packages/Other/Package.resolved',
      `${DUMP} /repo/ios`,
      'read /repo/ios/Package.resolved',
    ]);
  });
});

describe('one manifest, read once per run', () => {
  it('is dumped once however many analyzers read it, and again in the next run', async () => {
    const first = world({ manifests: RICH });
    const table = swiftAnalyzers({ seams: first.seams });
    const options = { exec: first.exec, repoRoot: '/repo' };
    for (const tool of ['swift-settings', 'spm-lock']) {
      const found = table.find((candidate) => candidate.tool === tool);
      await found?.run(options, (name) => name, ['ios/Package.swift'], stack());
    }
    // Two manifests, the package's and its local dependency's, once each.
    expect(first.log.filter((line) => line.startsWith(DUMP))).toHaveLength(2);
    const second = world({ manifests: RICH });
    await table
      .find((candidate) => candidate.tool === 'spm-lock')
      ?.run(
        { exec: second.exec, repoRoot: '/repo' },
        (name) => name,
        ['ios/Package.swift'],
        stack(),
      );
    expect(second.log.filter((line) => line.startsWith(DUMP))).toHaveLength(2);
  });
});

/**
`dump-package` for a package with `targets` that depends on the local
packages at `local` (absolute paths).
*/
function dumpOf(targets: unknown[], local: string[] = []): ExecResult {
  return {
    code: 0,
    stdout: JSON.stringify({
      name: 'P',
      toolsVersion: { _version: '6.0.0' },
      dependencies: local.map((directory) => ({
        fileSystem: [{ identity: 'x', path: directory }],
      })),
      targets,
    }),
    stderr: '',
  };
}

describe('a local dependency (`.package(path:)`)', () => {
  // Built into the package whether or not the change touched it, and
  // wherever in the repository it lies.
  const BLOB = [{ name: 'Blob', type: 'binary' }];

  it('is held to spm-lock like the package that depends on it, and its own after it', async () => {
    const { violations, made } = await run('spm-lock', {
      manifests: {
        '/repo/ios': dumpOf([], ['/repo/vendor/Kit']),
        '/repo/vendor/Kit': dumpOf([], ['/repo/vendor/Blob']),
        '/repo/vendor/Blob': dumpOf(BLOB),
      },
    });
    expect(rules(violations)).toStrictEqual([
      'spm-lock/binary-target vendor/Blob/Package.swift',
    ]);
    expect(made.log.filter((line) => line.startsWith(DUMP))).toStrictEqual([
      `${DUMP} /repo/ios`,
      `${DUMP} /repo/vendor/Kit`,
      `${DUMP} /repo/vendor/Blob`,
    ]);
  });

  it('is held to swift-settings too', async () => {
    const { violations } = await run('swift-settings', {
      manifests: {
        '/repo/ios': dumpOf([], ['/repo/vendor/Kit']),
        '/repo/vendor/Kit': dumpOf([{ name: 'Kit', type: 'regular' }]),
      },
    });
    expect(
      violations.every(({ file }) => file === 'vendor/Kit/Package.swift'),
    ).toBe(true);
    expect(violations.map(({ ruleId }) => ruleId)).toContain(
      'swift-settings/missing',
    );
  });

  it('is read once, however many packages depend on it and whichever way round', async () => {
    const { violations, made } = await run('spm-lock', {
      manifests: {
        '/repo/ios': dumpOf([], ['/repo/vendor/A', '/repo/vendor/B']),
        '/repo/vendor/A': dumpOf([], ['/repo/vendor/B', '/repo/ios']),
        '/repo/vendor/B': dumpOf(BLOB, ['/repo/vendor/A']),
      },
    });
    expect(rules(violations)).toStrictEqual([
      'spm-lock/binary-target vendor/B/Package.swift',
    ]);
    expect(made.log.filter((line) => line.startsWith(DUMP))).toHaveLength(3);
  });

  it('outside the repository is an spm-lock finding, said once', async () => {
    const manifests = { '/repo/ios': dumpOf([], ['/elsewhere/Blob']) };
    const lock = await run('spm-lock', { manifests });
    expect(lock.violations).toStrictEqual([
      {
        ruleId: 'spm-lock/outside-repository',
        file: 'ios/Package.swift',
        message:
          'the package depends on the local package at /elsewhere/Blob, ' +
          'which is outside this repository: it is built into the product, ' +
          'and no gate here can read its manifest or its code. Bring it ' +
          'into the repository, or depend on a released version on the ' +
          'allowlist.',
        severity: 'error',
        fixable: false,
        tool: 'spm-lock',
      },
    ]);
    expect(lock.made.log).toStrictEqual([
      `${DUMP} /repo/ios`,
      'read /repo/ios/Package.resolved',
    ]);
    const settings = await run('swift-settings', { manifests });
    expect(settings.violations).toStrictEqual([]);
  });

  it('whose manifest cannot be read says so', async () => {
    const { violations } = await run('spm-lock', {
      manifests: {
        '/repo/ios': dumpOf([], ['/repo/vendor/Kit']),
        '/repo/vendor/Kit': recorded('dump-package-broken', '/repo/vendor/Kit'),
      },
    });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
  });
});
