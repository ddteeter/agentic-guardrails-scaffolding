/**
Periphery (GR-08): its adapter, held to `periphery scan --format json`
as recorded from the real tool (the package placed at `/repo/ios`), and
its runner.
*/

import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import { parsePeripheryJson } from '../../src/swift-pack/periphery-adapter.js';
import type { Rung } from '../../src/verify/analyzer-policy.js';
import type { Violation } from '../../src/violation.js';
import { readRecording } from '../swift-tools/recording.js';

const ROOTS = ['/private/repo', '/repo'];
const XCODE = '/Applications/Xcode.app/Contents/Developer';
const SCAN =
  'periphery scan --format json --retain-public --quiet ' +
  '--disable-update-check -- --enable-code-coverage -Xswiftc ' +
  '-diagnostic-style=llvm';

function recorded(name: string): ExecResult {
  const { exitCode, stdout, stderr } = readRecording(name, '/repo/ios');
  return { code: exitCode, stdout, stderr };
}

function result(entry: Record<string, unknown>): string {
  return JSON.stringify([
    {
      kind: 'function.free',
      name: 'helper()',
      hints: ['unused'],
      location: '/repo/A.swift:3:6',
      ...entry,
    },
  ]);
}

describe('parsePeripheryJson', () => {
  it('reads each unused declaration, at its file and line', () => {
    expect(
      parsePeripheryJson(recorded('periphery-findings').stdout, ROOTS),
    ).toStrictEqual({
      isReport: true,
      violations: [
        {
          ruleId: 'periphery/unused',
          file: 'ios/Sources/Core/Core.swift',
          line: 11,
          message:
            'unusedHelper() (function.free) is unused: nothing Periphery ' +
            'indexed in this package refers to it. Remove it, or use it; ' +
            'if it is reached in a way the index cannot see, say how ' +
            'rather than keep it by an ignore comment.',
          severity: 'error',
          fixable: false,
          tool: 'periphery',
        },
        {
          ruleId: 'periphery/unused',
          file: 'ios/Sources/Core/Core.swift',
          line: 15,
          message:
            'UnusedType (struct) is unused: nothing Periphery indexed in ' +
            'this package refers to it. Remove it, or use it; if it is ' +
            'reached in a way the index cannot see, say how rather than ' +
            'keep it by an ignore comment.',
          severity: 'error',
          fixable: false,
          tool: 'periphery',
        },
        {
          ruleId: 'periphery/unused',
          file: 'ios/Sources/Core/Core.swift',
          line: 19,
          message:
            'unusedParameter (var.parameter) is unused: nothing Periphery ' +
            'indexed in this package refers to it. Remove it, or use it; ' +
            'if it is reached in a way the index cannot see, say how ' +
            'rather than keep it by an ignore comment.',
          severity: 'error',
          fixable: false,
          tool: 'periphery',
        },
      ],
    });
  });

  it('reads a clean scan as a report with nothing in it', () => {
    expect(
      parsePeripheryJson(recorded('periphery-clean').stdout, ROOTS),
    ).toStrictEqual({ isReport: true, violations: [] });
  });

  it('does not read anything but a JSON list as a report', () => {
    for (const text of ['', 'Error: index store path does not exist', '{}']) {
      expect(parsePeripheryJson(text, ROOTS)).toStrictEqual({
        isReport: false,
        violations: [],
      });
    }
  });

  it('reports one finding per hint, named for the hint', () => {
    const { violations } = parsePeripheryJson(
      result({ hints: ['redundantProtocol', 'assignOnlyProperty'] }),
      ROOTS,
    );
    expect(
      violations.map(({ ruleId, message }) => [ruleId, message]),
    ).toStrictEqual([
      [
        'periphery/redundantProtocol',
        'helper() (function.free) is reported by Periphery as ' +
          'redundantProtocol. Remove what is redundant; do not keep it by ' +
          'an ignore comment.',
      ],
      [
        'periphery/assignOnlyProperty',
        'helper() (function.free) is reported by Periphery as ' +
          'assignOnlyProperty. Remove what is redundant; do not keep it by ' +
          'an ignore comment.',
      ],
    ]);
  });

  it('skips an entry it cannot read, or one outside the repository', () => {
    for (const entry of [
      { kind: 3 },
      { name: 3 },
      { hints: 'unused' },
      { hints: [3] },
      { hints: [] },
      { location: 3 },
      { location: '/repo/A.swift' },
      { location: '/repo/A.swift:x:6' },
      { location: '/repo/A.swift:3:y' },
      { location: '/repo/A.swift:x3:6' },
      { location: '/repo/A.swift:3x:6' },
      { location: '/repo/A.swift:3:y6' },
      { location: '/repo/A.swift:3:6y' },
      { location: '/elsewhere/A.swift:3:6' },
      { location: '/repo/.build/checkouts/d/A.swift:3:6' },
    ]) {
      expect(parsePeripheryJson(result(entry), ROOTS)).toStrictEqual({
        isReport: true,
        violations: [],
      });
    }
    expect(parsePeripheryJson('[3, null, "x"]', ROOTS)).toStrictEqual({
      isReport: true,
      violations: [],
    });
  });

  it('reads the line of a path that itself holds a colon', () => {
    expect(
      parsePeripheryJson(
        result({ location: '/repo/a:b/A.swift:12:3' }),
        ROOTS,
      ).violations.map(({ file, line }) => [file, line]),
    ).toStrictEqual([['a:b/A.swift', 12]]);
  });

  it('lists findings by file, then line, whatever order the tool printed', () => {
    const entries = [
      ['/repo/B.swift:1:1', 'b1'],
      ['/repo/A.swift:20:1', 'a20'],
      ['/repo/A.swift:3:1', 'a3'],
    ].map(([location, name]) => ({
      kind: 'k',
      name,
      hints: ['unused'],
      location,
    }));
    expect(
      parsePeripheryJson(JSON.stringify(entries), ROOTS).violations.map(
        ({ file, line }) => `${file}:${String(line)}`,
      ),
    ).toStrictEqual(['A.swift:3', 'A.swift:20', 'B.swift:1']);
  });
});

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE,
    tools: { periphery: '3.8.0' },
    ...keys,
  };
}

/**
What `swift package dump-package` answers for the package at `directory`:
the one `manifests` has for it, and for any other no manifest at all,
which keeps the package in.
*/
function dumped(
  directory: string,
  manifests: Readonly<Record<string, object>>,
): ExecResult {
  const manifest = manifests[directory];
  return {
    code: 0,
    stderr: '',
    stdout: manifest === undefined ? '' : JSON.stringify(manifest),
  };
}

const TARGET = { name: 'Core', type: 'regular' };

const IOS_ONLY = {
  name: 'Shell',
  platforms: [{ platformName: 'ios', version: '26.0', options: [] }],
  dependencies: [],
  targets: [TARGET],
};

const HOST = { name: 'Core', dependencies: [], targets: [TARGET] };

/**
A package that only pins a build tool (#433).
*/
const TARGETLESS = { name: 'Pins', dependencies: [], targets: [] };

function scanAt(
  scans: Readonly<Record<string, string>> = {},
  directory = '',
): Partial<ExecResult> {
  const stdout = scans[directory];
  return stdout === undefined ? {} : { stdout };
}

/**
A report of one unused declaration in each of `files`, on line 3.
*/
function unusedIn(...files: string[]): string {
  return JSON.stringify(
    files.map((file) => ({
      kind: 'struct',
      name: 'Unused',
      hints: ['unused'],
      location: `/repo/${file}:3:8`,
    })),
  );
}

async function scan(
  answer: Partial<ExecResult>,
  over: {
    files?: string[];
    profile?: Rung;
    stack?: StackConfig;
    manifests?: Record<string, object>;
    progress?: (line: string) => void;
    /**
    What the scan run in a directory prints, for one that is not to answer
    as the others do.
    */
    scans?: Record<string, string>;
  } = {},
): Promise<{
  violations: Violation[];
  calls: {
    line: string;
    cwd: string | undefined;
    developerDir: string | undefined;
  }[];
  /**
  The manifests read, by package; apart from Periphery's own calls.
  */
  dumps: string[];
}> {
  const calls: {
    line: string;
    cwd: string | undefined;
    developerDir: string | undefined;
  }[] = [];
  const dumps: string[] = [];
  const exec: Exec = (command, args, options) => {
    if (command === 'swift') {
      const directory = args.at(-1) ?? '';
      dumps.push(directory);
      return Promise.resolve(dumped(directory, over.manifests ?? {}));
    }
    calls.push({
      line: [command, ...args].join(' '),
      cwd: options?.cwd,
      developerDir: options?.env?.DEVELOPER_DIR,
    });
    return Promise.resolve({
      code: 0,
      stdout: '',
      stderr: '',
      ...(args[0] === 'version' ? { stdout: '3.8.0\n' } : answer),
      ...scanAt(over.scans, options?.cwd),
    });
  };
  const seams: SwiftSeams = {
    env: () => ({}),
    exists: (file) =>
      [
        `${XCODE}/usr/bin/xcodebuild`,
        '/repo/ios/Package.swift',
        '/repo/ios/Packages/Other/Package.swift',
      ].includes(file),
    realpath: (directory) => directory,
    glob: () => ['ios/Packages/Other'],
    readFile: () => {
      throw new Error('periphery reads no file');
    },
    removeFile: () => {
      throw new Error('periphery removes no file');
    },
  };
  const analyzer = swiftAnalyzers({ seams: seams }).find(
    ({ tool }) => tool === 'periphery',
  );
  if (analyzer === undefined) {
    throw new Error('the Swift pack has no periphery analyzer');
  }
  const violations = await analyzer.run(
    {
      exec,
      repoRoot: '/repo',
      ...(over.profile !== undefined && { profile: over.profile }),
      ...(over.progress !== undefined && { progress: over.progress }),
    },
    (name) => name,
    over.files ?? ['ios/Sources/Core/Core.swift'],
    over.stack ?? stack(),
  );
  return { violations, calls, dumps };
}

function nothing(): undefined {
  return;
}

const NO_DISK: SwiftSeams = {
  env: () => ({}),
  exists: () => false,
  realpath: (directory) => directory,
  glob: () => [],
  readFile: nothing,
  removeFile: nothing,
};

describe('the periphery analyzer', () => {
  it('is a pinned whole-project analyzer at the commit rung', () => {
    const found = swiftAnalyzers({ seams: NO_DISK }).find(
      ({ tool }) => tool === 'periphery',
    );
    expect([found?.provider, found?.minRung, found?.scope]).toStrictEqual([
      'periphery',
      'commit',
      'whole-project',
    ]);
  });

  it('scans the touched package from its own directory, public API retained', async () => {
    const { violations, calls } = await scan(recorded('periphery-findings'));
    expect(calls).toStrictEqual([
      { line: 'periphery version', cwd: undefined, developerDir: XCODE },
      { line: SCAN, cwd: '/repo/ios', developerDir: XCODE },
    ]);
    expect(violations.map(({ ruleId, line }) => [ruleId, line])).toStrictEqual([
      ['periphery/unused', 11],
      ['periphery/unused', 15],
      ['periphery/unused', 19],
    ]);
  });

  it('scans each covered package in its own directory', async () => {
    const { calls } = await scan(recorded('periphery-clean'), {
      profile: 'ci',
      stack: stack({ packages: ['ios/Packages/*'] }),
    });
    expect(calls.slice(1).map(({ cwd }) => cwd)).toStrictEqual([
      '/repo/ios',
      '/repo/ios/Packages/Other',
    ]);
  });

  describe('a dependency’s file in a dependent’s scan (#438)', () => {
    const OWN = 'ios/Sources/Core/Core.swift';
    const DEPENDENCY = 'ios/Packages/Other/Sources/Other/A.swift';
    const OUTSIDE = 'shared/Lib/Sources/Lib/B.swift';

    async function reported(over: {
      profile: Rung;
      files?: string[];
      packages?: string[];
      other?: string;
    }): Promise<string[]> {
      const { violations } = await scan(
        {},
        {
          profile: over.profile,
          files: over.files ?? [OWN],
          stack: stack({ packages: over.packages ?? ['ios/Packages/*'] }),
          manifests: { '/repo/ios': HOST, '/repo/ios/Packages/Other': HOST },
          scans: {
            '/repo/ios': unusedIn(OWN, DEPENDENCY, OUTSIDE),
            '/repo/ios/Packages/Other': over.other ?? unusedIn(DEPENDENCY),
          },
        },
      );
      return violations.map(({ file }) => file);
    }

    it('is left to the change that touches the dependency, below ci', async () => {
      expect(await reported({ profile: 'commit' })).toStrictEqual([OWN]);
      expect(await reported({ profile: 'push' })).toStrictEqual([OWN]);
    });

    it('is reported once when both are touched, by the dependency’s own scan', async () => {
      expect(
        await reported({ profile: 'commit', files: [OWN, DEPENDENCY] }),
      ).toStrictEqual([OWN, DEPENDENCY]);
    });

    it('is not reported when the dependency’s own scan leaves it out', async () => {
      expect(
        await reported({
          profile: 'commit',
          files: [OWN, DEPENDENCY],
          other: '[]',
        }),
      ).toStrictEqual([OWN]);
    });

    it('is reported once at ci, with a file no scanned package owns', async () => {
      expect(await reported({ profile: 'ci' })).toStrictEqual([
        OWN,
        OUTSIDE,
        DEPENDENCY,
      ]);
    });

    it('is reported at ci when no scan of its own covers the dependency', async () => {
      expect(await reported({ profile: 'ci', packages: [] })).toStrictEqual([
        DEPENDENCY,
        OWN,
        OUTSIDE,
      ]);
    });

    it('is reported once at ci when two dependents’ scans find it', async () => {
      expect(
        await reported({ profile: 'ci', other: unusedIn(DEPENDENCY, OUTSIDE) }),
      ).toStrictEqual([OWN, OUTSIDE, DEPENDENCY]);
    });
  });

  it('reports a scan that did not print a report, whatever its exit code', async () => {
    const failed = await scan(recorded('periphery-no-index-store'));
    expect(failed.violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(failed.violations[0]?.message).toContain(
      'periphery exited with code 1',
    );
    expect(failed.violations[0]?.message).toContain(
      'index store path does not exist',
    );
    const silent = await scan({ code: 0, stdout: 'Checking for updates…' });
    expect(silent.violations).toHaveLength(1);
    expect(silent.violations[0]?.message).toContain(
      'periphery exited with code 0 and produced no parseable violations',
    );
  });

  it('reports a scan that was killed, with what it had found', async () => {
    const { violations } = await scan({
      ...recorded('periphery-findings'),
      signal: 'SIGTERM',
    });
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'periphery/unused',
      'periphery/unused',
      'periphery/unused',
      'guardrails/analyzer-failed',
    ]);
  });

  it('leaves a periphery that could not be started to the orchestrator', async () => {
    const { violations, calls } = await scan({
      code: 1,
      spawnFailed: true,
    });
    expect(violations).toStrictEqual([]);
    expect(calls).toHaveLength(2);
  });

  it('scans on a change that holds no Swift file', async () => {
    const { calls } = await scan(recorded('periphery-clean'), {
      files: ['ios/Package.resolved'],
    });
    expect(calls.map(({ line }) => line)).toStrictEqual([
      'periphery version',
      SCAN,
    ]);
  });

  it('refuses to run unpinned', async () => {
    const { tools: _tools, ...unpinned } = stack();
    const { violations, calls } = await scan({}, { stack: unpinned });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain('periphery is enabled');
    expect(calls).toStrictEqual([]);
  });

  it.each([
    {
      profile: 'commit',
      kind: 'an iOS-only package',
      left: IOS_ONLY,
      why: 'supports only iOS, and is not tested (#415)',
    },
    {
      profile: 'ci',
      kind: 'an iOS-only package',
      left: IOS_ONLY,
      why: 'supports only iOS, and is not tested (#415)',
    },
    {
      profile: 'commit',
      kind: 'a package with no targets',
      left: TARGETLESS,
      why: 'has no targets, so there is nothing to check (#433)',
    },
    {
      profile: 'ci',
      kind: 'a package with no targets',
      left: TARGETLESS,
      why: 'has no targets, so there is nothing to check (#433)',
    },
  ] as const)(
    'at $profile leaves $kind out, says so, and scans a host package beside it',
    async ({ profile, left, why }) => {
      const said: string[] = [];
      const { violations, calls, dumps } = await scan(
        recorded('periphery-clean'),
        {
          profile,
          files: [
            'ios/Packages/Other/Sources/Other/A.swift',
            'ios/Sources/Core/Core.swift',
          ],
          stack: stack({ packages: ['ios/Packages/*'] }),
          manifests: {
            '/repo/ios/Packages/Other': left,
            '/repo/ios': HOST,
          },
          progress: (line) => {
            said.push(line);
          },
        },
      );
      expect(violations).toStrictEqual([]);
      expect(calls.slice(1).map(({ cwd }) => cwd)).toStrictEqual(['/repo/ios']);
      expect(dumps).toContain('/repo/ios/Packages/Other');
      expect(said).toStrictEqual([
        `guardrails: periphery: ios/Packages/Other ${why}.`,
      ]);
    },
  );
});
