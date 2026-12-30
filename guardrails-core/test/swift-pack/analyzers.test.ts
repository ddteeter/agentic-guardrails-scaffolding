/**
The Swift analyzers' runners (GR-07): what each spawns, in what
directory and environment, and what it makes of the answer. The tools'
answers are the recordings under `fixtures/swift-tools/`, read as if the
stack's package were at `/repo/ios`.
*/

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type SwiftAnalyzer,
  type SwiftSeams,
  nodeScratchSeams,
  nodeSwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import { readRecording } from '../swift-tools/recording.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';

const PINS = {
  swiftlint: '0.65.1',
  swiftformat: '0.64.7',
  'ast-grep': '0.51.3',
};

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    developerDir: XCODE,
    tools: PINS,
    ...keys,
  };
}

interface Call {
  command: string;
  args: string[];
  cwd: string | undefined;
  developerDir: string | undefined;
}

type Answer = Partial<ExecResult> | ((args: string[]) => Partial<ExecResult>);

/**
A machine with the pinned tools: each answers its version command with
its pin, and any other command with `answers[command]`.
*/
function machine(answers: Record<string, Answer> = {}): {
  exec: Exec;
  calls: Call[];
  ran: () => string[];
} {
  const calls: Call[] = [];
  const versions: Record<string, string> = {
    'swiftlint version': PINS.swiftlint,
    'swiftformat --version': PINS.swiftformat,
    'ast-grep --version': `ast-grep ${PINS['ast-grep']}`,
  };
  const exec: Exec = (command, args, options) => {
    calls.push({
      command,
      args,
      cwd: options?.cwd,
      developerDir: options?.env?.DEVELOPER_DIR,
    });
    const version = versions[[command, ...args].join(' ')];
    const answer = answers[command] ?? { stdout: version ?? '' };
    const given = typeof answer === 'function' ? answer(args) : answer;
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...given });
  };
  return {
    exec,
    calls,
    ran: () => calls.map(({ command, args }) => [command, ...args].join(' ')),
  };
}

function noFile(): undefined {
  return;
}

function seams(overrides: Partial<SwiftSeams> = {}): SwiftSeams {
  return {
    env: () => ({ PATH: '/bin' }),
    exists: (file) =>
      [
        `${XCODE}/usr/bin/xcodebuild`,
        '/repo/ios/Package.swift',
        '/repo/ios/Packages/Other/Package.swift',
      ].includes(file),
    realpath: (directory) => directory,
    glob: () => [],
    readFile: noFile,
    removeFile: noFile,
    ...overrides,
  };
}

function analyzer(tool: string, given: SwiftSeams = seams()): SwiftAnalyzer {
  const found = swiftAnalyzers({ seams: given }).find(
    (candidate) => candidate.tool === tool,
  );
  if (found === undefined) {
    throw new Error(`no Swift analyzer is named ${tool}`);
  }
  return found;
}

const asIs = (tool: string): string => tool;

function recorded(name: string): Partial<ExecResult> {
  const { exitCode, stdout, stderr } = readRecording(name, '/repo/ios');
  return { code: exitCode, stdout, stderr };
}

describe('swiftlint', () => {
  const files = ['ios/Sources/Demo/Lint.swift', 'ios/Sources/Demo/Tier.swift'];

  it('lints the changed Swift files from the stack root, with the developer directory', async () => {
    const { exec, calls } = machine({
      swiftlint: (args) =>
        args[0] === 'version'
          ? { stdout: PINS.swiftlint }
          : recorded('swiftlint-findings'),
    });
    const violations = await analyzer('swiftlint').run(
      { exec, repoRoot: '/repo' },
      asIs,
      [...files, 'ios/.swiftlint.yml'],
      stack(),
    );
    expect(calls).toStrictEqual([
      {
        command: 'swiftlint',
        args: ['version'],
        cwd: undefined,
        developerDir: XCODE,
      },
      {
        command: 'swiftlint',
        args: [
          'lint',
          '--reporter',
          'json',
          '--quiet',
          '--force-exclude',
          'Sources/Demo/Lint.swift',
          'Sources/Demo/Tier.swift',
        ],
        cwd: '/repo/ios',
        developerDir: XCODE,
      },
    ]);
    expect(violations.map(({ ruleId, file }) => [ruleId, file])).toStrictEqual([
      ['swiftlint/force_cast', 'ios/Sources/Demo/Lint.swift'],
      ['swiftlint/force_unwrapping', 'ios/Sources/Demo/Lint.swift'],
    ]);
  });

  it('keeps the rest of the inherited environment', async () => {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const exec: Exec = (_command, args, options) => {
      seen.push(options?.env);
      return Promise.resolve({
        code: 0,
        stdout: args[0] === 'version' ? PINS.swiftlint : '[]',
        stderr: '',
      });
    };
    await analyzer('swiftlint').run(
      { exec, repoRoot: '/repo' },
      asIs,
      files,
      stack(),
    );
    expect(seen).toStrictEqual([
      { PATH: '/bin', DEVELOPER_DIR: XCODE },
      { PATH: '/bin', DEVELOPER_DIR: XCODE },
    ]);
  });

  it('runs the binary the run resolves', async () => {
    const { exec, ran } = machine({
      '/opt/swiftlint': (args) => ({
        stdout: args[0] === 'version' ? PINS.swiftlint : '[]',
      }),
    });
    await analyzer('swiftlint').run(
      { exec, repoRoot: '/repo' },
      (tool) => `/opt/${tool}`,
      files,
      stack(),
    );
    expect(ran().map((line) => line.split(' ', 1)[0])).toStrictEqual([
      '/opt/swiftlint',
      '/opt/swiftlint',
    ]);
  });

  it('reports a run that exited non-zero having reported nothing', async () => {
    const { exec } = machine({
      swiftlint: (args) =>
        args[0] === 'version'
          ? { stdout: PINS.swiftlint }
          : { code: 2, stderr: 'error: bad config' },
    });
    const violations = await analyzer('swiftlint').run(
      { exec, repoRoot: '/repo' },
      asIs,
      files,
      stack(),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      ruleId: 'guardrails/analyzer-failed',
      message: expect.stringContaining(
        'swiftlint exited with code 2',
      ) as string,
    });
  });

  it('reads paths under the real path of the repository', async () => {
    const { exec } = machine({
      swiftlint: (args) =>
        args[0] === 'version'
          ? { stdout: PINS.swiftlint }
          : {
              code: 2,
              stdout: readRecording('swiftlint-findings', '/real/repo/ios')
                .stdout,
            },
    });
    const violations = await analyzer(
      'swiftlint',
      seams({ realpath: (directory) => `/real${directory}` }),
    ).run({ exec, repoRoot: '/repo' }, asIs, files, stack());
    expect(violations.map(({ file }) => file)).toStrictEqual([
      'ios/Sources/Demo/Lint.swift',
      'ios/Sources/Demo/Lint.swift',
    ]);
  });

  it('lints files of a stack at the repository root by their own paths', async () => {
    const { exec, calls } = machine({
      swiftlint: (args) => ({
        stdout: args[0] === 'version' ? PINS.swiftlint : '[]',
      }),
    });
    await analyzer('swiftlint').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['Sources/Demo/A.swift'],
      stack({ root: '.' }),
    );
    expect(calls[1]).toMatchObject({
      args: expect.arrayContaining(['Sources/Demo/A.swift']) as string[],
      cwd: '/repo',
    });
  });
});

describe.each(['swiftlint', 'swiftformat', 'ast-grep'])('%s', (tool) => {
  it('spawns nothing when no Swift file changed', async () => {
    const { exec, calls } = machine();
    await expect(
      analyzer(tool).run(
        { exec, repoRoot: '/repo' },
        asIs,
        ['ios/.swiftlint.yml', 'ios/project.yml'],
        stack(),
      ),
    ).resolves.toStrictEqual([]);
    expect(calls).toStrictEqual([]);
  });
});

describe('nodeSwiftSeams', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'swift-seams-'));
    mkdirSync(path.join(root, 'Packages', 'A'), { recursive: true });
    mkdirSync(path.join(root, 'Packages', 'B'));
    writeFileSync(path.join(root, 'Packages', 'A', 'Package.swift'), '');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the process environment', () => {
    expect(nodeSwiftSeams.env()).toBe(process.env);
  });

  it('says whether a path exists', () => {
    expect(nodeSwiftSeams.exists(path.join(root, 'Packages', 'A'))).toBe(true);
    expect(nodeSwiftSeams.exists(path.join(root, 'Packages', 'C'))).toBe(false);
  });

  it('resolves a path to its real one', () => {
    expect(nodeSwiftSeams.realpath(root)).toBe(realpathSync(root));
  });

  it('reads a file’s text, and nothing for a file that is not there', () => {
    writeFileSync(path.join(root, 'events.jsonl'), '{"kind":"event"}\n');
    expect(nodeSwiftSeams.readFile(path.join(root, 'events.jsonl'))).toBe(
      '{"kind":"event"}\n',
    );
    expect(
      nodeSwiftSeams.readFile(path.join(root, 'missing.jsonl')),
    ).toBeUndefined();
  });

  it('removes a file, and does not mind one that is not there', () => {
    const file = path.join(root, 'Packages', 'A', 'Package.swift');
    nodeSwiftSeams.removeFile(file);
    expect(nodeSwiftSeams.exists(file)).toBe(false);
    expect(() => {
      nodeSwiftSeams.removeFile(file);
    }).not.toThrow();
  });

  it('globs relative to the directory it is given', () => {
    expect(new Set(nodeSwiftSeams.glob(['Packages/*'], root))).toStrictEqual(
      new Set(['Packages/A', 'Packages/B']),
    );
    expect(nodeSwiftSeams.glob([], root)).toStrictEqual([]);
    expect(
      new Set(nodeSwiftSeams.glob(['Packages/A/*.swift', 'Packages/B'], root)),
    ).toStrictEqual(new Set(['Packages/A/Package.swift', 'Packages/B']));
  });
});

describe('nodeScratchSeams', () => {
  it('lends a new empty directory, and removes it with what was written there', async () => {
    let lent = '';

    const answer = await nodeScratchSeams.withScratch((directory) => {
      lent = directory;
      expect(readdirSync(directory)).toStrictEqual([]);
      writeFileSync(path.join(directory, 'dupes.json'), '{}');
      return Promise.resolve('read');
    });

    expect(answer).toBe('read');
    expect(path.dirname(lent)).toBe(tmpdir());
    expect(path.basename(lent)).toMatch(/^guardrails-scratch-./);
    expect(existsSync(lent)).toBe(false);
  });

  it('lends a different directory each time', async () => {
    const lent: string[] = [];
    const keep = (directory: string): Promise<void> => {
      lent.push(directory);
      return Promise.resolve();
    };

    await nodeScratchSeams.withScratch(keep);
    await nodeScratchSeams.withScratch(keep);

    expect(new Set(lent).size).toBe(2);
  });

  it('removes the directory when what it was lent to fails', async () => {
    let lent = '';

    await expect(
      nodeScratchSeams.withScratch((directory) => {
        lent = directory;
        return Promise.reject(new Error('the scan failed'));
      }),
    ).rejects.toThrow('the scan failed');
    expect(lent).not.toBe('');
    expect(existsSync(lent)).toBe(false);
  });

  it('is not undone by what it was lent to having removed the directory already', async () => {
    const answer = await nodeScratchSeams.withScratch((directory) => {
      rmSync(directory, { recursive: true });
      return Promise.resolve('read');
    });

    expect(answer).toBe('read');
  });
});

describe('before a pinned tool runs', () => {
  const files = ['ios/Sources/Demo/Tier.swift'];

  it('refuses a tool that is not at its pin, and does not run it', async () => {
    const { exec, ran } = machine({ swiftlint: { stdout: '0.60.0' } });
    const violations = await analyzer('swiftlint').run(
      { exec, repoRoot: '/repo' },
      asIs,
      files,
      stack(),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain(
      'swiftlint 0.60.0 is installed, but guardrails.config.json pins 0.65.1',
    );
    expect(ran()).toStrictEqual(['swiftlint version']);
  });

  it('refuses a tool that has no pin, and spawns nothing', async () => {
    const { exec, calls } = machine();
    await expect(
      analyzer('swiftformat').run(
        { exec, repoRoot: '/repo' },
        asIs,
        files,
        stack({ tools: { swiftlint: '0.65.1' } }),
      ),
    ).resolves.toStrictEqual([
      {
        ruleId: 'guardrails/analyzer-failed',
        file: 'guardrails.config.json',
        message:
          'swiftformat is enabled for the Swift stack at "ios" but has no ' +
          'pin, so its checks did NOT run. Add its exact version to the ' +
          'stack’s "tools" in guardrails.config.json (for example ' +
          '"swiftformat": "1.2.3"; `swiftformat --version` prints the ' +
          'installed one): an unpinned tool is a gate whose rules change ' +
          'with whatever is installed.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    ]);
    expect(calls).toStrictEqual([]);
  });

  it('refuses a tool with no pin in a stack with no tools block at all', async () => {
    const { exec } = machine();
    const { tools: _tools, ...unpinned } = stack();
    const violations = await analyzer('ast-grep').run(
      { exec, repoRoot: '/repo' },
      asIs,
      files,
      unpinned,
    );
    expect(violations[0]?.message).toContain('`ast-grep --version` prints');
  });

  it('leaves a tool that could not be started to the orchestrator', async () => {
    const { exec, ran } = machine({
      swiftlint: { spawnFailed: true, code: 1 },
    });
    await expect(
      analyzer('swiftlint').run(
        { exec, repoRoot: '/repo' },
        asIs,
        files,
        stack(),
      ),
    ).resolves.toStrictEqual([]);
    expect(ran()).toStrictEqual(['swiftlint version']);
  });

  it('asks each tool for its version once per run, and again in the next', async () => {
    const answers = {
      swiftlint: (args: string[]) => ({
        stdout: args[0] === 'version' ? PINS.swiftlint : '[]',
      }),
    };
    const first = machine(answers);
    const table = swiftAnalyzers({ seams: seams() });
    const lint = table.find(({ tool }) => tool === 'swiftlint');
    await lint?.run(
      { exec: first.exec, repoRoot: '/repo' },
      asIs,
      files,
      stack(),
    );
    await lint?.run(
      { exec: first.exec, repoRoot: '/repo' },
      asIs,
      files,
      stack(),
    );
    expect(
      first.ran().filter((line) => line === 'swiftlint version'),
    ).toHaveLength(1);
    const second = machine(answers);
    await lint?.run(
      { exec: second.exec, repoRoot: '/repo' },
      asIs,
      files,
      stack(),
    );
    expect(second.ran()).toContain('swiftlint version');
  });

  it('reports a stack with no Xcode once, and runs none of its tools', async () => {
    const { exec, ran } = machine({
      'xcode-select': { stdout: '/Library/CLT\n' },
    });
    const { developerDir: _developerDirectory, ...elsewhere } = stack();
    // Every analyzer but `swift-dupes`, which reads text and needs no
    // Xcode (`swift-dupes-analyzer.test.ts` holds that it runs without one).
    const table = swiftAnalyzers({ seams: seams() }).filter(
      (each) => each.tool !== 'swift-dupes',
    );
    expect(table).toHaveLength(swiftAnalyzers({ seams: seams() }).length - 1);
    const results = [];
    for (const each of table) {
      results.push(
        await each.run(
          { exec, repoRoot: '/repo' },
          asIs,
          ['ios/Sources/Demo/Tier.swift'],
          elsewhere,
        ),
      );
    }
    // The first analyzer of the table says so; none of the others repeats it.
    expect(results[0]).toHaveLength(1);
    expect(results.slice(1).flat()).toStrictEqual([]);
    expect(results[0]?.[0]?.message).toContain(
      '"/Library/CLT" (from `xcode-select -p`) holds no usr/bin/xcodebuild',
    );
    expect(ran()).toStrictEqual(['xcode-select -p']);
  });

  it('reports each stack with no Xcode, and the same stack again in a later run', async () => {
    const lint = analyzer('swiftlint');
    const files2 = ['mac/A.swift'];
    const { developerDir: _one, ...ios } = stack();
    const { developerDir: _two, ...mac } = stack({ root: 'mac' });
    const first = machine({ 'xcode-select': { code: 1 } });
    const options = { exec: first.exec, repoRoot: '/repo' };
    await expect(lint.run(options, asIs, files, ios)).resolves.toHaveLength(1);
    await expect(lint.run(options, asIs, files2, mac)).resolves.toHaveLength(1);
    const second = machine({ 'xcode-select': { code: 1 } });
    await expect(
      lint.run({ exec: second.exec, repoRoot: '/repo' }, asIs, files, ios),
    ).resolves.toHaveLength(1);
  });
});

describe('swiftformat', () => {
  it('checks the changed Swift files, paths first', async () => {
    const { exec, calls } = machine({
      swiftformat: (args) =>
        args[0] === '--version'
          ? { stdout: PINS.swiftformat }
          : recorded('swiftformat-findings'),
    });
    const violations = await analyzer('swiftformat').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['ios/Sources/Demo/Shout.swift', 'ios/Sources/Demo/Tier.swift'],
      stack(),
    );
    expect(calls[1]).toStrictEqual({
      command: 'swiftformat',
      args: [
        'Sources/Demo/Shout.swift',
        'Sources/Demo/Tier.swift',
        '--lint',
        '--reporter',
        'json',
        '--quiet',
      ],
      cwd: '/repo/ios',
      developerDir: XCODE,
    });
    expect(
      new Set(violations.map(({ ruleId, file }) => `${ruleId} ${file}`)),
    ).toStrictEqual(
      new Set(['swiftformat/indent ios/Sources/Demo/Shout.swift']),
    );
  });

  it('reports a run that exited non-zero having reported nothing', async () => {
    const { exec } = machine({
      swiftformat: (args) =>
        args[0] === '--version'
          ? { stdout: PINS.swiftformat }
          : { code: 70, stderr: 'error: Unknown option --nope' },
    });
    const violations = await analyzer('swiftformat').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['ios/A.swift'],
      stack(),
    );
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
    ]);
    expect(violations[0]?.message).toContain('swiftformat exited with code 70');
  });
});

describe('ast-grep', () => {
  it('scans the changed Swift files and reads its stream', async () => {
    const { exec, calls } = machine({
      'ast-grep': (args) =>
        args[0] === '--version'
          ? { stdout: 'ast-grep 0.51.3' }
          : recorded('ast-grep-findings'),
    });
    const violations = await analyzer('ast-grep').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['ios/Sources/Demo/Printing.swift', 'ios/sgconfig.yml'],
      stack(),
    );
    expect(calls[1]).toStrictEqual({
      command: 'ast-grep',
      args: ['scan', '--json=stream', 'Sources/Demo/Printing.swift'],
      cwd: '/repo/ios',
      developerDir: XCODE,
    });
    expect(violations).toHaveLength(6);
    expect(violations[0]?.file).toBe('ios/Sources/Demo/Printing.swift');
  });

  it('reports a project with no sgconfig.yml as a failed analyzer, with what it said', async () => {
    const { exec } = machine({
      'ast-grep': (args) =>
        args[0] === '--version'
          ? { stdout: 'ast-grep 0.51.3' }
          : recorded('ast-grep-no-config'),
    });
    const violations = await analyzer('ast-grep').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['ios/A.swift'],
      stack(),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain(
      'ast-grep exited with code 3 and produced no parseable violations',
    );
    expect(violations[0]?.message).toContain(
      'No ast-grep project configuration is found',
    );
  });
});

/**
`swift`'s answers for a machine whose packages depend on each other by
path: `dump-package` prints a manifest whose local dependencies are
`uses[package]` (absolute), and any other command succeeds quietly. Each
package holds a target but those of `targetless`.
*/
function layers(
  uses: Record<string, string[]>,
  broken: readonly string[] = [],
  iosOnly: readonly string[] = [],
  targetless: readonly string[] = [],
): (args: string[]) => Partial<ExecResult> {
  return (args) => {
    if (args[0] !== 'package') {
      return {};
    }
    const directory = args.at(-1) ?? '';
    if (broken.includes(directory)) {
      return { code: 1, stderr: 'error: Invalid manifest' };
    }
    return {
      stdout: JSON.stringify({
        name: path.basename(directory),
        ...(iosOnly.includes(directory) && {
          platforms: [{ platformName: 'ios', version: '26.0', options: [] }],
        }),
        targets: targetless.includes(directory)
          ? []
          : [{ name: path.basename(directory), type: 'regular' }],
        dependencies: (uses[directory] ?? []).map((used) => ({
          fileSystem: [{ identity: path.basename(used), path: used }],
        })),
      }),
    };
  };
}

/**
The builds among the commands a machine ran.
*/
function builds(ran: readonly string[]): string[] {
  return ran.filter((line) => line.startsWith('swift build'));
}

describe('swift-build', () => {
  const BUILD =
    'swift build --build-tests --enable-code-coverage -Xswiftc -diagnostic-style=llvm --package-path';

  it('builds the package a changed file is in, having read its manifest, and reads its diagnostics', async () => {
    const { exec, calls } = machine({
      swift: (args) =>
        args[0] === 'build' ? recorded('swift-build-type-error') : {},
    });
    const violations = await analyzer('swift-build').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['ios/Sources/Demo/Broken.swift'],
      stack(),
    );
    expect(calls).toStrictEqual([
      {
        command: 'swift',
        args: ['package', 'dump-package', '--package-path', '/repo/ios'],
        cwd: '/repo/ios',
        developerDir: XCODE,
      },
      {
        command: 'swift',
        args: [
          'build',
          '--build-tests',
          '--enable-code-coverage',
          '-Xswiftc',
          '-diagnostic-style=llvm',
          '--package-path',
          '/repo/ios',
        ],
        cwd: '/repo/ios',
        developerDir: XCODE,
      },
    ]);
    expect(
      violations.map(({ ruleId, file, line }) => [ruleId, file, line]),
    ).toStrictEqual([
      ['swift-build/error', 'ios/Sources/Demo/Broken.swift', 2],
    ]);
  });

  it('needs no pin: the toolchain is the stack’s own', async () => {
    const { exec, ran } = machine();
    const { tools: _tools, ...unpinned } = stack();
    await expect(
      analyzer('swift-build').run(
        { exec, repoRoot: '/repo' },
        asIs,
        ['ios/Sources/Demo/Tier.swift'],
        unpinned,
      ),
    ).resolves.toStrictEqual([]);
    expect(builds(ran())).toStrictEqual([`${BUILD} /repo/ios`]);
  });

  it('builds each touched package once, one after another, in the order touched', async () => {
    const { exec, ran } = machine();
    await analyzer('swift-build').run(
      { exec, repoRoot: '/repo' },
      asIs,
      [
        'ios/Packages/Other/Sources/Other/A.swift',
        'ios/Sources/Demo/B.swift',
        'ios/Packages/Other/Package.swift',
      ],
      stack(),
    );
    expect(builds(ran())).toStrictEqual([
      `${BUILD} /repo/ios/Packages/Other`,
      `${BUILD} /repo/ios`,
    ]);
  });

  it('builds nothing for a change in no package', async () => {
    const { exec, calls } = machine();
    await expect(
      analyzer('swift-build').run(
        { exec, repoRoot: '/repo' },
        asIs,
        ['ios/App/Main.swift'],
        stack({ root: 'ios/App' }),
      ),
    ).resolves.toStrictEqual([]);
    expect(calls).toStrictEqual([]);
  });

  it('builds a package whose manifest or lockfile changed', async () => {
    const { exec, ran } = machine();
    await analyzer('swift-build').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['ios/Packages/Other/Package.resolved'],
      stack(),
    );
    expect(builds(ran())).toStrictEqual([`${BUILD} /repo/ios/Packages/Other`]);
  });

  it('reports a build that failed with no located diagnostic, and goes on to the next package', async () => {
    const { exec, ran } = machine({
      swift: (args) =>
        args.at(-1) === '/repo/ios/Packages/Other'
          ? { code: 1, stderr: 'error: link command failed with exit code 1' }
          : recorded('swift-build-warning-as-error'),
    });
    const violations = await analyzer('swift-build').run(
      { exec, repoRoot: '/repo' },
      asIs,
      ['ios/Packages/Other/A.swift', 'ios/Sources/Demo/Unused.swift'],
      stack(),
    );
    expect(builds(ran())).toHaveLength(2);
    expect(violations.map(({ ruleId }) => ruleId)).toStrictEqual([
      'guardrails/analyzer-failed',
      'swift-build/no-usage',
    ]);
    expect(violations[0]?.message).toContain('swift-build exited with code 1');
    expect(violations[0]?.message).toContain('link command failed');
  });

  it('at ci also builds every configured package, each once, touched ones first', async () => {
    const globbed: [readonly string[], string][] = [];
    const given = seams({
      glob: (patterns, cwd) => {
        globbed.push([patterns, cwd]);
        return ['ios/Packages/Other', 'ios/Packages/NoManifest', 'ios'];
      },
    });
    const { exec, ran } = machine();
    await analyzer('swift-build', given).run(
      { exec, repoRoot: '/repo', profile: 'ci' },
      asIs,
      ['ios/Sources/Demo/B.swift'],
      stack({ packages: ['ios', 'ios/Packages/*'] }),
    );
    expect(globbed).toStrictEqual([[['ios', 'ios/Packages/*'], '/repo']]);
    expect(builds(ran())).toStrictEqual([
      `${BUILD} /repo/ios`,
      `${BUILD} /repo/ios/Packages/Other`,
    ]);
  });

  it.each(['stop', 'commit', 'push', undefined] as const)(
    'below ci (%s) builds what was touched, and no package that does not depend on it',
    async (profile) => {
      const { exec, ran } = machine({ swift: layers({}) });
      const given = seams({ glob: () => ['ios/Packages/Other'] });
      await analyzer('swift-build', given).run(
        { exec, repoRoot: '/repo', ...(profile !== undefined && { profile }) },
        asIs,
        ['ios/Sources/Demo/B.swift'],
        stack({ packages: ['ios/Packages/*'] }),
      );
      expect(builds(ran())).toStrictEqual([`${BUILD} /repo/ios`]);
    },
  );

  it('at ci with no packages configured builds what was touched', async () => {
    const { exec, ran } = machine();
    const given = seams({
      glob: (patterns) => (patterns.length > 0 ? ['ios/Packages/Other'] : []),
    });
    await analyzer('swift-build', given).run(
      { exec, repoRoot: '/repo', profile: 'ci' },
      asIs,
      ['ios/Sources/Demo/B.swift'],
      stack(),
    );
    expect(builds(ran())).toStrictEqual([`${BUILD} /repo/ios`]);
  });
});

describe('swift-build and the packages that depend on a changed one (GR-22)', () => {
  const BUILD =
    'swift build --build-tests --enable-code-coverage -Xswiftc -diagnostic-style=llvm --package-path';
  const DUMP = 'swift package dump-package --package-path';
  const PACKAGES = ['ios/Packages/*'];
  const given = seams({
    exists: (file) =>
      [
        `${XCODE}/usr/bin/xcodebuild`,
        '/repo/ios/Packages/Base/Package.swift',
        '/repo/ios/Packages/Feature/Package.swift',
        '/repo/ios/Packages/App/Package.swift',
        '/repo/ios/Packages/Alone/Package.swift',
      ].includes(file),
    glob: () => [
      'ios/Packages/Alone',
      'ios/Packages/App',
      'ios/Packages/Feature',
      'ios/Packages/Base',
    ],
  });
  // App uses Feature, Feature uses Base; Alone uses nothing.
  const USES = {
    '/repo/ios/Packages/App': ['/repo/ios/Packages/Feature'],
    '/repo/ios/Packages/Feature': ['/repo/ios/Packages/Base'],
  };

  async function built(
    files: string[],
    options: {
      stack?: StackConfig;
      broken?: string[];
      profile?: 'stop' | 'commit';
    } = {},
  ): Promise<{ ran: string[]; ruleIds: string[] }> {
    const { exec, ran } = machine({ swift: layers(USES, options.broken) });
    const violations = await analyzer('swift-build', given).run(
      { exec, repoRoot: '/repo', profile: options.profile ?? 'stop' },
      asIs,
      files,
      options.stack ?? stack({ packages: PACKAGES }),
    );
    return { ran: ran(), ruleIds: violations.map(({ ruleId }) => ruleId) };
  }

  it('builds the changed package, then each package that depends on it, nearest layer first', async () => {
    const { ran } = await built(['ios/Packages/Base/Sources/Base/Model.swift']);
    expect(builds(ran)).toStrictEqual([
      `${BUILD} /repo/ios/Packages/Base`,
      `${BUILD} /repo/ios/Packages/Feature`,
      `${BUILD} /repo/ios/Packages/App`,
    ]);
  });

  it('reads every configured manifest once, before any build', async () => {
    const { ran } = await built(['ios/Packages/Base/Sources/Base/Model.swift']);
    const dumps = ran.filter((line) => line.includes('dump-package'));
    expect(dumps).toHaveLength(4);
    expect(new Set(dumps).size).toBe(4);
    expect(ran.slice(0, 4)).toStrictEqual(dumps);
  });

  it('builds a dependent of a manifest change', async () => {
    const { ran } = await built(['ios/Packages/Feature/Package.swift']);
    expect(builds(ran)).toStrictEqual([
      `${BUILD} /repo/ios/Packages/Feature`,
      `${BUILD} /repo/ios/Packages/App`,
    ]);
  });

  it('builds no dependent of a change to tests alone, and reads no other manifest', async () => {
    const { ran } = await built([
      'ios/Packages/Base/Tests/BaseTests/ModelTests.swift',
    ]);
    expect(ran).toStrictEqual([
      `${DUMP} /repo/ios/Packages/Base`,
      `${BUILD} /repo/ios/Packages/Base`,
    ]);
  });

  it('builds no dependent, and reads no other manifest, for a stack with no packages configured', async () => {
    const { ran } = await built(
      ['ios/Packages/Base/Sources/Base/Model.swift'],
      { stack: stack() },
    );
    expect(ran).toStrictEqual([
      `${DUMP} /repo/ios/Packages/Base`,
      `${BUILD} /repo/ios/Packages/Base`,
    ]);
  });

  it('builds a touched dependent once, where the change put it', async () => {
    const { ran } = await built([
      'ios/Packages/App/Tests/AppTests/AppTests.swift',
      'ios/Packages/Base/Sources/Base/Model.swift',
    ]);
    expect(builds(ran)).toStrictEqual([
      `${BUILD} /repo/ios/Packages/App`,
      `${BUILD} /repo/ios/Packages/Base`,
      `${BUILD} /repo/ios/Packages/Feature`,
    ]);
  });

  it('reports a manifest it could not read, and builds the dependents it could find', async () => {
    const { ran, ruleIds } = await built(
      ['ios/Packages/Base/Sources/Base/Model.swift'],
      { broken: ['/repo/ios/Packages/App'] },
    );
    expect(builds(ran)).toStrictEqual([
      `${BUILD} /repo/ios/Packages/Base`,
      `${BUILD} /repo/ios/Packages/Feature`,
    ]);
    expect(ruleIds).toStrictEqual(['guardrails/analyzer-failed']);
  });

  it('leaves an unreadable manifest of a package it builds anyway to the build', async () => {
    const { ruleIds } = await built(
      ['ios/Packages/Base/Sources/Base/Model.swift'],
      { broken: ['/repo/ios/Packages/Base'] },
    );
    expect(ruleIds).toStrictEqual([]);
  });

  it('finds a dependency SwiftPM names by the repository’s real path', async () => {
    const { exec, ran } = machine({
      swift: layers({
        '/repo/ios/Packages/Feature': ['/private/repo/ios/Packages/Base'],
      }),
    });
    await analyzer('swift-build', {
      ...given,
      realpath: () => '/private/repo',
    }).run(
      { exec, repoRoot: '/repo', profile: 'stop' },
      asIs,
      ['ios/Packages/Base/Sources/Base/Model.swift'],
      stack({ packages: PACKAGES }),
    );
    expect(builds(ran())).toStrictEqual([
      `${BUILD} /repo/ios/Packages/Base`,
      `${BUILD} /repo/ios/Packages/Feature`,
    ]);
  });

  it('builds a dependent of a package at the repository root', async () => {
    const { exec, ran } = machine({
      swift: layers({ '/repo/ios/Packages/Feature': ['/repo'] }),
    });
    await analyzer('swift-build', {
      ...given,
      exists: (file) =>
        [
          `${XCODE}/usr/bin/xcodebuild`,
          '/repo/Package.swift',
          '/repo/ios/Packages/Feature/Package.swift',
        ].includes(file),
      glob: () => ['.', 'ios/Packages/Feature'],
    }).run(
      { exec, repoRoot: '/repo', profile: 'stop' },
      asIs,
      ['Sources/Core/Model.swift'],
      stack({ root: '.', packages: ['.', 'ios/Packages/*'] }),
    );
    expect(builds(ran())).toStrictEqual([
      `${BUILD} /repo`,
      `${BUILD} /repo/ios/Packages/Feature`,
    ]);
  });

  it('builds no dependent of a package that a dependency outside the repository names', async () => {
    const { exec, ran } = machine({
      swift: layers({
        '/repo/ios/Packages/Feature': ['/elsewhere/Lib', '/repo2/Base'],
      }),
    });
    await analyzer('swift-build', given).run(
      { exec, repoRoot: '/repo', profile: 'stop' },
      asIs,
      ['ios/Packages/Base/Sources/Base/Model.swift'],
      stack({ packages: PACKAGES }),
    );
    expect(builds(ran())).toStrictEqual([`${BUILD} /repo/ios/Packages/Base`]);
  });
});

/**
`swift-build` at Stop over a stack at `root` whose package at
`targetless` declares no target.
*/
async function stopWithTargetless(
  files: string[],
  over: { root: string; targetless: string; iosOnly?: string[] },
) {
  const said: string[] = [];
  const { exec, ran } = machine({
    swift: layers({}, [], over.iosOnly ?? [], [over.targetless]),
  });
  const violations = await analyzer(
    'swift-build',
    seams({
      exists: (file) =>
        [
          `${XCODE}/usr/bin/xcodebuild`,
          '/repo/ios/Package.swift',
          `${over.targetless}/Package.swift`,
        ].includes(file),
    }),
  ).run(
    {
      exec,
      repoRoot: '/repo',
      profile: 'stop',
      progress: (line) => {
        said.push(line);
      },
    },
    asIs,
    files,
    stack({ root: over.root }),
  );
  return { violations, said, ran: ran() };
}

describe('swift-build and a package with no targets (#433)', () => {
  const PINS = '/repo/ios/Tools/Pins';

  it.each([
    { platforms: 'any platform', iosOnly: [] },
    { platforms: 'only iOS', iosOnly: [PINS] },
  ])(
    'does not build one for $platforms, says so, and builds the package beside it',
    async ({ iosOnly }) => {
      const { violations, said, ran } = await stopWithTargetless(
        ['ios/Tools/Pins/Package.swift', 'ios/Sources/Demo/Tier.swift'],
        { root: 'ios', targetless: PINS, iosOnly },
      );
      expect(violations).toStrictEqual([]);
      expect(
        ran.filter((line) => !line.includes('dump-package')),
      ).toStrictEqual([
        'swift build --build-tests --enable-code-coverage -Xswiftc -diagnostic-style=llvm ' +
          '--package-path /repo/ios',
      ]);
      expect(said).toStrictEqual([
        'guardrails: swift-build: ios/Tools/Pins has no targets, so there is ' +
          'nothing to check (#433).',
      ]);
    },
  );

  it('is named by its name at the repository root', async () => {
    const { said, ran } = await stopWithTargetless(['Package.swift'], {
      root: '.',
      targetless: '/repo',
    });
    expect(builds(ran)).toStrictEqual([]);
    expect(said).toStrictEqual([
      'guardrails: swift-build: repo has no targets, so there is nothing to ' +
        'check (#433).',
    ]);
  });
});

describe('swift-build and an iOS-only package (#415)', () => {
  const BUILD =
    'swift build --build-tests --enable-code-coverage -Xswiftc -diagnostic-style=llvm --package-path';
  const SHELL = '/repo/ios/Packages/Shell';
  const given = seams({
    exists: (file) =>
      [
        `${XCODE}/usr/bin/xcodebuild`,
        '/repo/ios/Package.swift',
        `${SHELL}/Package.swift`,
      ].includes(file),
  });

  /**
  `swift-build` at Stop over `files`, on a machine where `Shell` supports
  only iOS (or each of `iosOnly`) and its build answers `build`.
  */
  async function stop(
    files: string[],
    answers: {
      iosOnly?: string[];
      broken?: string[];
      build?: Partial<ExecResult>;
      results?: Partial<ExecResult>;
    } = {},
  ) {
    const written: string[] = [];
    const { exec, calls, ran } = machine({
      swift: layers({}, answers.broken, answers.iosOnly ?? [SHELL]),
      xcodebuild: answers.build ?? {},
      xcrun: answers.results ?? recorded('ios-package-build-clean'),
    });
    const table = swiftAnalyzers({
      seams: given,
      mutation: {
        writeFile: (file) => {
          written.push(file);
        },
        runner: () => undefined,
        newId: () => 'run-1',
      },
      scratch: { withScratch: (use) => use('/scratch') },
    });
    const build = table.find(({ tool }) => tool === 'swift-build');
    if (build === undefined) {
      throw new Error('no Swift analyzer is named swift-build');
    }
    const violations = await build.run(
      { exec, repoRoot: '/repo', profile: 'stop' },
      asIs,
      files,
      stack(),
    );
    return { violations, calls, ran: ran(), written };
  }

  it('builds an iOS-only package with xcodebuild, in the package, and never with swift build', async () => {
    const { violations, calls, ran, written } = await stop([
      'ios/Packages/Shell/Sources/Shell/Screen.swift',
    ]);
    expect(violations).toStrictEqual([]);
    expect(ran).toStrictEqual([
      `swift package dump-package --package-path ${SHELL}`,
      'xcodebuild build-for-testing -scheme Shell-Package ' +
        'SWIFT_SUPPRESS_WARNINGS=NO ' +
        '-destination generic/platform=iOS ' +
        `-derivedDataPath ${SHELL}/.build/guardrails-ios ` +
        '-resultBundlePath /scratch/Shell-Package.xcresult CODE_SIGNING_ALLOWED=NO',
      'xcrun xcresulttool get build-results --path /scratch/Shell-Package.xcresult ' +
        '--compact',
    ]);
    expect(calls.slice(1).map(({ cwd }) => cwd)).toStrictEqual([SHELL, SHELL]);
    expect(
      new Set(calls.map(({ developerDir }) => developerDir)),
    ).toStrictEqual(new Set([XCODE]));
    expect(written).toStrictEqual([
      `${SHELL}/.build/guardrails-ios/.gitignore`,
    ]);
  });

  it('builds a host package with swift build and an iOS-only one with xcodebuild, in the order touched', async () => {
    const { ran } = await stop([
      'ios/Sources/Demo/Tier.swift',
      'ios/Packages/Shell/Sources/Shell/Screen.swift',
    ]);
    expect(
      ran.filter(
        (line) => line.startsWith('swift build') || line.includes(' -scheme '),
      ),
    ).toStrictEqual([
      `${BUILD} /repo/ios`,
      expect.stringMatching(
        /^xcodebuild build-for-testing -scheme Shell-Package /,
      ),
    ]);
  });

  it('builds every package with swift build when none supports only iOS', async () => {
    const { ran } = await stop(
      [
        'ios/Sources/Demo/Tier.swift',
        'ios/Packages/Shell/Sources/Shell/Screen.swift',
      ],
      { iosOnly: [] },
    );
    expect(builds(ran)).toStrictEqual([
      `${BUILD} /repo/ios`,
      `${BUILD} ${SHELL}`,
    ]);
    expect(ran.some((line) => line.startsWith('xcodebuild'))).toBe(false);
  });

  it('leaves a package whose manifest cannot be read to swift build, whose failure says why', async () => {
    const { ran } = await stop(
      ['ios/Packages/Shell/Sources/Shell/Screen.swift'],
      { broken: [SHELL] },
    );
    expect(builds(ran)).toStrictEqual([`${BUILD} ${SHELL}`]);
    expect(ran.some((line) => line.startsWith('xcodebuild'))).toBe(false);
  });

  it('reports a type error in the iOS-only package at its file and line, as swift-build’s', async () => {
    const { violations } = await stop(
      ['ios/Packages/Shell/Sources/Shell/Broken.swift'],
      {
        build: { code: 65 },
        results: {
          stdout: readRecording('ios-package-build-type-error', SHELL).stdout,
        },
      },
    );
    expect(
      violations.map(({ ruleId, file, line }) => [ruleId, file, line]),
    ).toStrictEqual([
      [
        'swift-build/swift-compiler-error',
        'ios/Packages/Shell/Sources/Shell/Broken.swift',
        4,
      ],
    ]);
  });
});
