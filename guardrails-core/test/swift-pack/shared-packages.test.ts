/**
The machine's one unpacked copy of a build's packages, over real
directories. The clone itself is `cp -Rc`, which only macOS has, so a
plain copy stands in for it here; the live suite runs the real one.
*/

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  type RmOptions,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import { swiftAnalyzers } from '../../src/swift-pack/analyzers.js';
import {
  type PackageShare,
  sharedPackagesPath,
  withSharedPackages,
} from '../../src/swift-pack/shared-packages.js';

const MARKER = '.made-by-guardrails';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 23);
/**
The directories that `statSync` says are on a volume of their own.
*/
const elsewhere = vi.hoisted(() => new Set<string>());
/**
The directories that `rmSync` cannot remove.
*/
const stuck = vi.hoisted(() => new Set<string>());
/**
The directories that are gone by the time `lstatSync` looks.
*/
const vanishing = vi.hoisted(() => new Set<string>());
/**
The directories that are gone just after `statSync` read a file in them.
*/
const leaving = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (load) => {
  const real = await load<typeof import('node:fs')>();
  return {
    ...real,
    statSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
      const stats = real.statSync(file, options);
      if (stats !== undefined && elsewhere.has(file)) {
        stats.dev = -1;
      }
      const directory = path.dirname(file);
      if (leaving.has(directory)) {
        real.rmSync(directory, { recursive: true, force: true });
      }
      return stats;
    },
    lstatSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
      if (vanishing.has(file)) {
        real.rmSync(file, { recursive: true, force: true });
      }
      return real.lstatSync(file, options);
    },
    rmSync: (file: string, options?: RmOptions) => {
      if (stuck.has(file)) {
        throw new Error(`EACCES: ${file}`);
      }
      real.rmSync(file, options);
    },
  };
});

const FRAMEWORK = 'sentry/Sentry/Sentry.xcframework';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'shared-packages-'));
  put('store/.keep', '');
});

afterEach(() => {
  elsewhere.clear();
  stuck.clear();
  vanishing.clear();
  leaving.clear();
  rmSync(root, { recursive: true, force: true });
});

function at(...parts: string[]): string {
  return path.join(root, ...parts);
}

function put(file: string, text: string): void {
  mkdirSync(path.dirname(at(file)), { recursive: true });
  writeFileSync(at(file), text);
}

function copies(): string[] {
  return readdirSync(at('store')).filter((name) => name !== '.keep');
}

/**
What Xcode leaves in `folder`: one artifact at `checksum`, unpacked.
*/
function unpack(folder: string, checksum = 'one'): void {
  const packages = `${folder}/SourcePackages`;
  put(`${packages}/artifacts/${FRAMEWORK}/Info.plist`, checksum);
  put(
    `${packages}/workspace-state.json`,
    JSON.stringify({
      object: {
        artifacts: [
          {
            path: at(packages, 'artifacts', FRAMEWORK),
            source: { checksum, type: 'remote' },
            targetName: 'Sentry',
          },
        ],
        dependencies: ['kept as it was'],
      },
      version: 7,
    }),
  );
}

/**
What Xcode does with `b`: it takes the word of a state file that is
there, and unpacks nothing that file says is unpacked, there or not.
*/
function resolve(): void {
  if (!existsSync(at('b', 'SourcePackages/workspace-state.json'))) {
    unpack('b');
  }
}

/**
Add a second artifact to what `a` says it unpacked.
*/
function addArtifact(artifact: unknown): void {
  const file = 'a/SourcePackages/workspace-state.json';
  const [before = '', after = ''] = readFileSync(at(file), 'utf8').split(
    '],"dependencies"',
    2,
  );
  put(file, `${before},${JSON.stringify(artifact)}],"dependencies"${after}`);
}

/**
A folder whose build had no binary artifact.
*/
function resolveNothing(folder: 'a' | 'b'): void {
  put(
    `${folder}/SourcePackages/workspace-state.json`,
    JSON.stringify({ object: { artifacts: [] }, version: 7 }),
  );
}

function stateOf(folder: string): unknown {
  return JSON.parse(
    readFileSync(at(folder, 'SourcePackages/workspace-state.json'), 'utf8'),
  );
}

function plistOf(folder: string): string {
  return readFileSync(
    at(folder, 'SourcePackages/artifacts', FRAMEWORK, 'Info.plist'),
    'utf8',
  );
}

/**
Build into `folder` with its packages shared, and say what was cloned,
what was said, and whether the folder had its artifact when the build began.
*/
async function build(
  folder: string,
  {
    act = () => undefined,
    pins = ['Package.resolved'],
    cp,
  }: {
    act?: () => void;
    pins?: string[];
    cp?: Partial<ExecResult> | 'nothing';
  } = {},
) {
  const clones: string[][] = [];
  const said: string[] = [];
  const exec: Exec = (command, args) => {
    clones.push([command, ...args]);
    const [, from, to] = args;
    if (from === undefined || to === undefined) {
      throw new Error('cp was given no paths');
    }
    const done = { code: 0, stdout: '', stderr: '' };
    if (cp === 'nothing') {
      return Promise.resolve(done);
    }
    cpSync(from, to, { recursive: true });
    return Promise.resolve({ ...done, ...cp });
  };
  const share: PackageShare = {
    exec,
    store: at('store'),
    derivedData: at(folder),
    pins: pins.map((pin) => at(pin)),
    progress: (line) => {
      said.push(line);
    },
    now: () => NOW,
  };
  let wasSeeded = false;
  const result = await withSharedPackages(share, () => {
    wasSeeded = existsSync(at(folder, 'SourcePackages/artifacts', FRAMEWORK));
    act();
    return Promise.resolve('built');
  });
  return { result, clones, said, wasSeeded };
}

/**
A directory in the store, last used `ms` before now; `isMarked` false for
one that was not made here.
*/
function putCopy(name: string, ms: number, isMarked = true): void {
  put(`store/${name}/SourcePackages/x`, '');
  const time = new Date(NOW - ms);
  if (isMarked) {
    put(`store/${name}/${MARKER}`, '');
    utimesSync(at('store', name, MARKER), time, time);
  }
  utimesSync(at('store', name), time, time);
}

/**
Make a new copy, which is when old ones are removed.
*/
async function keepOne(): Promise<string> {
  const before = new Set(copies());
  unpack('a');
  await build('a');
  return copies().find((name) => !before.has(name)) ?? '';
}

describe('sharedPackagesPath', () => {
  it('is one directory in the home directory, or the one the environment names', () => {
    const home = path.join(homedir(), '.guardrails-swift-packages');
    expect(sharedPackagesPath({})).toBe(home);
    expect(sharedPackagesPath({ GUARDRAILS_SWIFT_PACKAGES: '' })).toBe(home);
    expect(sharedPackagesPath({ GUARDRAILS_SWIFT_PACKAGES: '/big' })).toBe(
      '/big',
    );
  });
});

describe('withSharedPackages', () => {
  beforeEach(() => {
    put('Package.resolved', 'pins');
  });

  it('keeps what the first build unpacked, and starts the next folder from it', async () => {
    const first = await build('a', {
      act: () => {
        unpack('a');
      },
    });
    expect(first).toMatchObject({
      result: 'built',
      wasSeeded: false,
      said: [],
    });
    expect(first.clones.map((line) => line.slice(0, 3))).toStrictEqual([
      ['cp', '-Rc', at('a/SourcePackages')],
    ]);

    const second = await build('b');
    expect(second).toMatchObject({
      result: 'built',
      wasSeeded: true,
      said: [],
    });
    expect(second.clones).toHaveLength(1);
    expect(plistOf('b')).toBe('one');
    expect(stateOf('b')).toStrictEqual({
      object: {
        artifacts: [
          {
            path: at('b/SourcePackages/artifacts', FRAMEWORK),
            source: { checksum: 'one', type: 'remote' },
            targetName: 'Sentry',
          },
        ],
        dependencies: ['kept as it was'],
      },
      version: 7,
    });
    expect(readdirSync(at('b'))).toStrictEqual(['SourcePackages']);
  });

  it('starts a folder that has packages but not the artifact from the copy', async () => {
    unpack('a');
    await build('a');
    resolveNothing('b');
    await expect(build('b')).resolves.toHaveProperty('wasSeeded', true);
    expect(plistOf('b')).toBe('one');
  });

  it('replaces the artifacts of an older pin', async () => {
    unpack('a', 'two');
    await build('a');
    unpack('b', 'one');
    await build('b');
    expect(plistOf('b')).toBe('two');
  });

  it('clones nothing into a folder that has the artifacts already', async () => {
    unpack('a');
    await build('a');
    await expect(build('a')).resolves.toHaveProperty('clones', []);
  });

  it('gives two builds with the same pins the same copy, and other pins another', async () => {
    put('other/Package.resolved', 'pins');
    put('third/Package.resolved', 'other pins');
    unpack('a');
    await build('a');
    const same = await build('b', {
      pins: ['Package.resolved', 'other/Package.resolved', 'none'],
    });
    expect(same.wasSeeded).toBe(true);
    const other = await build('c', { pins: ['third/Package.resolved'] });
    expect(other.wasSeeded).toBe(false);
  });

  it('reads the pins in any order', async () => {
    put('other/Package.resolved', 'more pins');
    unpack('a');
    await build('a', { pins: ['Package.resolved', 'other/Package.resolved'] });
    const turned = await build('b', {
      pins: ['other/Package.resolved', 'Package.resolved'],
    });
    expect(turned.wasSeeded).toBe(true);
  });

  it('only builds when nothing is pinned', async () => {
    unpack('a');
    const { result, clones } = await build('a', { pins: ['none'] });
    expect({ result, clones }).toStrictEqual({ result: 'built', clones: [] });
    expect(copies()).toStrictEqual([]);
  });

  it.each([
    [
      'has no binary artifact',
      () => {
        resolveNothing('a');
      },
    ],
    [
      'left an artifact half unpacked',
      () => {
        unpack('a');
        rmSync(at('a/SourcePackages/artifacts'), { recursive: true });
      },
    ],
    [
      'left a state that is not JSON',
      () => {
        unpack('a');
        put('a/SourcePackages/workspace-state.json', '{');
      },
    ],
    [
      'left a state with no object',
      () => {
        unpack('a');
        put('a/SourcePackages/workspace-state.json', '{"version":7}');
      },
    ],
    [
      'left a state that is no record',
      () => {
        unpack('a');
        put('a/SourcePackages/workspace-state.json', 'null');
      },
    ],
    [
      'changed its pins',
      () => {
        unpack('a');
        put('Package.resolved', 'new pins');
      },
    ],
  ])('keeps nothing of a build that %s', async (_, act) => {
    const { clones, said } = await build('a', { act });
    expect({ clones, said }).toStrictEqual({ clones: [], said: [] });
    expect(copies()).toStrictEqual([]);
  });

  it.each([
    ['is no record', () => 7],
    ['has no source', (unpacked: string) => ({ path: unpacked })],
    ['has no checksum', (unpacked: string) => ({ path: unpacked, source: {} })],
    ['has no path', () => ({ source: { checksum: 'one' } })],
    [
      'is somewhere else',
      () => ({ path: '/local/a', source: { checksum: 'one' } }),
    ],
  ])(
    'keeps nothing when an artifact %s, whatever the others are',
    async (_, artifact) => {
      unpack('a');
      addArtifact(artifact(at('a/SourcePackages/artifacts', FRAMEWORK)));
      const { clones, said } = await build('a');
      expect({ clones, said }).toStrictEqual({ clones: [], said: [] });
    },
  );

  it('keeps nothing when one of the artifacts is not unpacked', async () => {
    unpack('a');
    addArtifact({
      path: at('a/SourcePackages/artifacts/sentry/Missing'),
      source: { checksum: 'two' },
    });
    const { clones, said } = await build('a');
    expect({ clones, said }).toStrictEqual({ clones: [], said: [] });
  });

  it('starts from the copy a folder that has only some of its artifacts', async () => {
    unpack('a');
    addArtifact({
      path: at('a/SourcePackages/artifacts', FRAMEWORK, 'Info.plist'),
      source: { checksum: 'two' },
    });
    await build('a');
    unpack('b');
    const { clones } = await build('b');
    expect(clones).toHaveLength(1);
  });

  it('makes the store when there is none, and dates the copy', async () => {
    rmSync(at('store'), { recursive: true });
    unpack('a');
    const { said } = await build('a');
    expect(said).toStrictEqual([]);
    const [name = ''] = copies();
    expect(statSync(at('store', name, MARKER)).mtimeMs).toBe(NOW);
  });

  it('copies nothing from one volume to another, and says so', async () => {
    unpack('a');
    elsewhere.add(at('a/SourcePackages'));
    const { result, clones, said } = await build('a');
    expect({ result, clones }).toStrictEqual({ result: 'built', clones: [] });
    expect(said).toStrictEqual([
      expect.stringMatching(/ are on different volumes\)$/),
    ]);
  });

  it('says so when cp left nothing', async () => {
    unpack('a');
    const { said } = await build('a', { cp: 'nothing' });
    expect(said).toStrictEqual([
      expect.stringMatching(/cp could not clone .*: \)$/),
    ]);
  });

  it('still builds when the clone fails, says so, and leaves no part of one', async () => {
    unpack('a');
    await build('a');
    const { result, said } = await build('b', {
      cp: { code: 1, stderr: 'No space left on device\n' },
    });
    expect(result).toBe('built');
    expect(said).toStrictEqual([
      expect.stringMatching(
        /^guardrails: the build's unpacked packages were not shared, .*cp could not clone .*: No space left on device\)$/,
      ),
    ]);
    expect(readdirSync(at('b'))).toStrictEqual([]);
  });

  it('makes the copy again when a stopped run left its folder empty', async () => {
    unpack('a');
    await build('a');
    const [name = ''] = copies();
    rmSync(at('store', name, 'SourcePackages'), { recursive: true });
    await build('a');
    await expect(build('b')).resolves.toHaveProperty('wasSeeded', true);
  });

  it.each([
    [
      'says nothing that can be read',
      (kept: string) => {
        writeFileSync(path.join(kept, 'workspace-state.json'), '{');
      },
    ],
    [
      'lost what it unpacked',
      (kept: string) => {
        rmSync(path.join(kept, 'artifacts'), { recursive: true });
      },
    ],
  ])('makes the copy again when it %s', async (_, damage) => {
    const name = await keepOne();
    damage(at('store', name, 'SourcePackages'));
    const mended = await build('b', {
      act: () => {
        resolve();
      },
    });
    expect(mended.said).toStrictEqual([]);
    expect(copies()).toStrictEqual([name]);
    await expect(build('c')).resolves.toHaveProperty('wasSeeded', true);
    expect(plistOf('c')).toBe('one');
  });

  it('keeps a copy it made again, however long ago the first was used', async () => {
    const name = await keepOne();
    rmSync(at('store', name, 'SourcePackages/artifacts'), { recursive: true });
    const old = new Date(NOW - 15 * DAY);
    utimesSync(at('store', name, MARKER), old, old);
    await build('b', {
      act: () => {
        resolve();
      },
    });
    await expect(build('c')).resolves.toHaveProperty('wasSeeded', true);
  });

  it('says which old copy it could not remove, and still removes the others', async () => {
    putCopy('0123456789abcdef', 15 * DAY);
    putCopy('1123456789abcdef', 15 * DAY);
    stuck.add(at('store/0123456789abcdef'));
    unpack('a');
    const { said } = await build('a');
    expect(said).toStrictEqual([
      `guardrails: an unused copy of a build's packages could not be ` +
        `removed, so it still takes room (Error: EACCES: ` +
        `${at('store/0123456789abcdef')})`,
    ]);
    expect(copies()).toContain('0123456789abcdef');
    expect(copies()).not.toContain('1123456789abcdef');
    await expect(build('b')).resolves.toHaveProperty('wasSeeded', true);
  });

  it.each([
    ['they were listed', vanishing],
    ['its age was read', leaving],
  ])(
    'passes over a copy another build removed since %s',
    async (_when, gone) => {
      putCopy('0123456789abcdef', 15 * DAY);
      putCopy('1123456789abcdef', 15 * DAY);
      gone.add(at('store/0123456789abcdef'));
      unpack('a');
      const { said } = await build('a');
      expect(said).toStrictEqual([]);
      expect(copies()).not.toContain('1123456789abcdef');
    },
  );

  it('removes a copy no build started from for over two weeks', async () => {
    putCopy('0123456789abcdef', 14 * DAY + 1);
    putCopy('fedcba9876543210', 14 * DAY);
    const made = await keepOne();
    expect(new Set(copies())).toStrictEqual(
      new Set(['fedcba9876543210', made]),
    );
  });

  it('keeps a copy that a build started from since', async () => {
    const used = await keepOne();
    const old = new Date(NOW - 15 * DAY);
    utimesSync(at('store', used, MARKER), old, old);
    await build('b');
    put('Package.resolved', 'new pins');
    await keepOne();
    expect(copies()).toContain(used);
  });

  it('never removes anything it did not make, however old', async () => {
    // Named as a copy is, but with no marker.
    putCopy('0123456789abcdef', 90 * DAY, false);
    // Marked, but not named as a copy is.
    putCopy('my-files', 90 * DAY);
    putCopy('0123456789abcdef0', 90 * DAY);
    putCopy('x0123456789abcdef', 90 * DAY);
    // A file, and a link to a directory that looks like a copy.
    put('store/aaaaaaaaaaaaaaaa', 'a file');
    put(`elsewhere/${MARKER}`, '');
    const old = new Date(NOW - 90 * DAY);
    utimesSync(at('elsewhere', MARKER), old, old);
    symlinkSync(at('elsewhere'), at('store/bbbbbbbbbbbbbbbb'));
    const theirs = copies();

    const made = await keepOne();
    expect(new Set(copies())).toStrictEqual(new Set([...theirs, made]));
    expect(existsSync(at('elsewhere', MARKER))).toBe(true);
    expect(existsSync(at('store/0123456789abcdef/SourcePackages/x'))).toBe(
      true,
    );
  });

  it('neither fills nor starts from a directory of the copy’s name that it did not make', async () => {
    const name = await keepOne();
    rmSync(at('store', name), { recursive: true });
    put(`store/${name}/theirs`, '');
    const filled = await build('a');
    expect(filled.clones).toStrictEqual([]);
    expect(filled.said).toStrictEqual([
      expect.stringContaining('was not made by guardrails'),
    ]);
    expect(readdirSync(at('store', name))).toStrictEqual(['theirs']);

    unpack(`store/${name}`);
    const started = await build('b');
    expect(started.wasSeeded).toBe(false);
    expect(started.said).toHaveLength(1);
  });
});

describe('the analyzers that build with Xcode', () => {
  const XCODE = '/Applications/Xcode.app/Contents/Developer';
  const DERIVED = {
    'swift-build': 'ios/Packages/Shell/.build/guardrails-ios',
    'swift-app-build': 'ios/.build/guardrails-app-build/DerivedData',
    'swift-bundle': 'ios/.build/guardrails-bundle/DerivedData',
  };

  /**
  Run `tool` after a change to `Shell`, an iOS-only package, in a stack
  whose app has another one too. Says whether the build folder had packages when Xcode started, and
  what was said.
  */
  async function run(tool: keyof typeof DERIVED, cp: Partial<ExecResult> = {}) {
    const said: string[] = [];
    const seeded: boolean[] = [];
    const exec: Exec = (command, args) => {
      const line = [command, ...args].join(' ');
      let stdout = '';
      if (line.startsWith('swift package dump-package')) {
        stdout = JSON.stringify({
          name: 'Shell',
          platforms: [{ platformName: 'ios', version: '26.0', options: [] }],
          targets: [{ name: 'Shell', type: 'regular' }],
          dependencies: [],
        });
      } else if (line === 'xcodegen --version') {
        stdout = 'Version: 2.49.0';
      } else if (line.startsWith('xcodegen generate')) {
        stdout = `Created project at ${at('ios/Demo.xcodeproj')}`;
      } else if (command === 'cp') {
        const [, from = '', to = ''] = args;
        cpSync(from, to, { recursive: true });
        return Promise.resolve({ code: 0, stdout, stderr: '', ...cp });
      } else if (command === 'xcodebuild') {
        seeded.push(existsSync(at(DERIVED[tool], 'SourcePackages')));
      }
      return Promise.resolve({ code: 0, stdout, stderr: '' });
    };
    const table = swiftAnalyzers({
      seams: {
        env: () => ({ GUARDRAILS_SWIFT_PACKAGES: at('store') }),
        exists: (file) =>
          file === `${XCODE}/usr/bin/xcodebuild` || existsSync(file),
        realpath: (directory) => directory,
        glob: () => ['ios/Packages/Crash', 'ios/Packages/Shell'],
        readFile: () => undefined,
        removeFile: () => undefined,
      },
    });
    await table
      .find((candidate) => candidate.tool === tool)
      ?.run(
        {
          exec,
          repoRoot: root,
          profile: 'commit',
          progress: (line) => {
            said.push(line);
          },
        },
        (name) => name,
        ['ios/Packages/Shell/Sources/Shell/Screen.swift'],
        {
          pack: 'swift',
          root: 'ios',
          exclude: [],
          wholeProjectTrigger: 'stack-changes',
          debugTargets: [],
          developerDir: XCODE,
          tools: { xcodegen: '2.49.0' },
          packages: ['ios/Packages/*'],
          app: { xcodegen: 'ios/project.yml', scheme: 'Demo', bundle: {} },
        },
      );
    return { said, seeded };
  }

  beforeEach(() => {
    put('ios/Packages/Shell/Package.swift', '');
    put('ios/Packages/Crash/Package.swift', '');
  });

  it.each([
    ['swift-build', 'ios/Packages/Shell/Package.resolved'],
    ['swift-app-build', 'ios/Packages/Crash/Package.resolved'],
    ['swift-bundle', 'ios/Packages/Crash/Package.resolved'],
  ] as const)('%s starts from the machine’s copy', async (tool, pin) => {
    put(pin, 'pins');
    unpack('a');
    await build('a', { pins: [pin] });
    await expect(run(tool)).resolves.toStrictEqual({
      said: [],
      seeded: [true],
    });
    expect(plistOf(DERIVED[tool])).toBe('one');
  });

  it('say so when the packages could not be shared', async () => {
    put('ios/Packages/Shell/Package.resolved', 'pins');
    unpack('a');
    await build('a', { pins: ['ios/Packages/Shell/Package.resolved'] });
    const { said, seeded } = await run('swift-build', { code: 1 });
    expect(said).toStrictEqual([expect.stringContaining('were not shared')]);
    expect(seeded).toStrictEqual([false]);
  });
});
