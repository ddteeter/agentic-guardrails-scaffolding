/**
The Swift mutation runner from its command line to its exit code
(GR-15): a request file in, a report file and a ledger row out. The
toolchain is a function of what is on the sandbox's disk; the live suite
runs the same entry point against the real one.
*/

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { nodeFiles, requestPathIn } from '../src/swift-mutate/cli.js';
import { unbuiltReason } from '../src/swift-mutate/report.js';
import { swiftMutate } from '../src/swift-mutate/run.js';
import type { Files, SpawnResult } from '../src/swift-mutate/sandbox.js';

const TIER = 'Sources/Core/Tier.swift';
const VERDICT = 'Sources/Core/Verdict.swift';

const REQUEST = {
  packageRoot: 'pkgs/Core',
  files: [{ path: TIER }],
  workers: 1,
  sandboxRoot: 'box',
  reportPath: 'out/report.json',
  metricsPath: 'out/ledger.jsonl',
};

/**
Two mutants: `>=` to `>` (boundary) and to `<` (negation).
*/
const COMPARE = 'let big = a >= b\n';

interface Call {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

interface Step {
  code?: number;
  signal?: string;
  timedOut?: true;
  spawnFailed?: true;
  stdout?: string;
  stderr?: string;
}

/**
What the fake toolchain answers: by the command, and by what is in the
sandbox's copy of the file under mutation when it starts.
*/
type Toolchain = (call: Call, onDisk: (file: string) => string) => Step;

const PASSING: Toolchain = () => ({});

/**
Tests that fail whenever the sandbox holds `a < b`.
*/
const KILLS_NEGATION: Toolchain = (call, onDisk) =>
  call.args[0] === 'test' && onDisk(TIER).includes('a < b') ? { code: 1 } : {};

const PLAIN_ENVIRONMENT: NodeJS.ProcessEnv = { PATH: '/bin' };

function harness(
  files: Record<string, string>,
  {
    toolchain = PASSING,
    env = PLAIN_ENVIRONMENT,
  }: { toolchain?: Toolchain; env?: NodeJS.ProcessEnv } = {},
) {
  const held = new Map(
    Object.entries(files).map(([file, text]) => [`/repo/${file}`, text]),
  );
  const calls: Call[] = [];
  const lines: string[] = [];
  let clock = Date.UTC(2026, 10, 27, 10, 0, 0);
  const memory: Files = {
    read: (file) => held.get(file),
    write: (file, text) => {
      held.set(file, text);
    },
    append: (file, text) => {
      held.set(file, `${held.get(file) ?? ''}${text}`);
    },
    makeDirectory: (directory) => {
      held.set(`${directory}/`, '');
    },
  };
  const seams = {
    cwd: '/repo',
    env,
    log: (line: string) => {
      lines.push(line);
    },
    files: memory,
    now: () => clock,
    spawn: (
      command: string,
      args: string[],
      options: { cwd: string; env: NodeJS.ProcessEnv },
    ): Promise<SpawnResult> => {
      const call = { command, args, cwd: options.cwd, env: options.env };
      calls.push(call);
      clock += 1000;
      const step = toolchain(
        call,
        (file) => held.get(`${options.cwd}/${file}`) ?? '',
      );
      return Promise.resolve({
        code: step.code ?? 0,
        ...(step.signal !== undefined && { signal: step.signal }),
        ...(step.timedOut !== undefined && { timedOut: step.timedOut }),
        ...(step.spawnFailed !== undefined && {
          spawnFailed: step.spawnFailed,
        }),
        stdout: step.stdout ?? '',
        stderr: step.stderr ?? '',
      });
    },
  };
  const read = (file: string) => held.get(`/repo/${file}`);
  return { seams, calls, lines, read, held };
}

function withRequest(
  request: unknown,
  sources: Record<string, string>,
): Record<string, string> {
  return { 'request.json': JSON.stringify(request), ...sources };
}

const ARGS = ['--request', 'request.json'];

describe('requestPathIn', () => {
  it.each([
    [['--request', 'a.json'], 'a.json'],
    [['--verbose', '--request', 'a.json', 'more'], 'a.json'],
    [['--request=b.json'], 'b.json'],
    [['x', '--request=dir/b.json'], 'dir/b.json'],
    [['--request=a=b.json'], 'a=b.json'],
  ])('reads %j as %s', (args, expected) => {
    expect(requestPathIn(args)).toBe(expected);
  });

  it.each([
    [[]],
    [['a.json']],
    [['--request']],
    [['--request', '']],
    [['--request=']],
    [['--requested=a.json']],
    [['--other', '--request']],
  ])('finds none in %j', (args) => {
    expect(requestPathIn(args)).toBeUndefined();
  });
});

describe('swiftMutate', () => {
  it('runs the request’s mutants and writes the report, the ledger row and a summary', async () => {
    const { seams, calls, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      { toolchain: KILLS_NEGATION },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    expect(read('out/report.json')).toBe(
      `${JSON.stringify(
        {
          schemaVersion: '1',
          thresholds: { high: 100, low: 100 },
          files: {
            [`pkgs/Core/${TIER}`]: {
              language: 'swift',
              source: COMPARE,
              mutants: [
                {
                  id: '0',
                  mutatorName: 'RelationalBoundary',
                  replacement: '>',
                  location: {
                    start: { line: 1, column: 13 },
                    end: { line: 1, column: 15 },
                  },
                  status: 'Survived',
                  duration: 2000,
                },
                {
                  id: '1',
                  mutatorName: 'RelationalNegation',
                  replacement: '<',
                  location: {
                    start: { line: 1, column: 13 },
                    end: { line: 1, column: 15 },
                  },
                  status: 'Killed',
                  duration: 2000,
                },
              ],
            },
          },
        },
        undefined,
        2,
      )}\n`,
    );
    // One rsync, the baseline's build and test, and a build and a test per
    // mutant: seven commands of a second each on the fake clock.
    expect(read('out/ledger.jsonl')).toBe(
      `${JSON.stringify({
        at: '2026-11-27T10:00:00.000Z',
        packageRoot: 'pkgs/Core',
        workers: 1,
        baselineBuildMs: 1000,
        baselineTestMs: 1000,
        retested: 0,
        rescored: 0,
        rebuilt: 0,
        rebuiltAgain: 0,
        totalMs: 7000,
        files: 1,
        mutants: 2,
        killed: 1,
        survived: 1,
        timeout: 0,
        compileError: 0,
        buildTimeout: 0,
        ignored: 0,
      })}\n`,
    );
    expect(lines).toStrictEqual([
      'swift-mutate: pkgs/Core: 2 mutant(s): 1 killed, 1 survived, 0 timed ' +
        'out, 0 did not compile, 0 did not build in time, 0 ignored (7.0 s)',
    ]);
    expect(
      calls.map((call) => [call.command, call.args[0], call.cwd]),
    ).toStrictEqual([
      ['rsync', '-a', '/repo'],
      ['swift', 'build', '/repo/box/Core/0/pkgs/Core'],
      ['swift', 'test', '/repo/box/Core/0/pkgs/Core'],
      ['swift', 'build', '/repo/box/Core/0/pkgs/Core'],
      ['swift', 'test', '/repo/box/Core/0/pkgs/Core'],
      ['swift', 'build', '/repo/box/Core/0/pkgs/Core'],
      ['swift', 'test', '/repo/box/Core/0/pkgs/Core'],
    ]);
  });

  it('runs a timed-out mutant once more after the workers finish, and scores it by that run', async () => {
    let timeouts = 0;
    const { seams, calls, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      {
        // The boundary mutant times out the first time it is tested, and
        // passes the second: the load's timeout, not the mutant's.
        toolchain: (call, onDisk) => {
          if (call.args[0] !== 'test' || !onDisk(TIER).includes('a > b')) {
            return {};
          }
          timeouts += 1;
          return timeouts === 1 ? { timedOut: true } : {};
        },
      },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    const report = JSON.parse(read('out/report.json') ?? '{}') as {
      files: Record<string, { mutants: Record<string, unknown>[] }>;
    };
    expect(report.files[`pkgs/Core/${TIER}`]?.mutants[0]).toMatchObject({
      status: 'Survived',
      statusReason:
        'it timed out in the full run but not when re-tested alone, so ' +
        'that timeout was the machine’s load, not this mutant',
      duration: 4000,
    });
    expect(JSON.parse(read('out/ledger.jsonl') ?? '{}')).toMatchObject({
      retested: 1,
      rescored: 1,
      survived: 2,
      timeout: 0,
    });
    // The re-test comes last, after the second mutant's build and test and
    // the kill of what the timeout may have left.
    expect(calls.map((call) => call.args[0])).toStrictEqual([
      '-a',
      'build',
      'test',
      'build',
      'test',
      '-KILL',
      'build',
      'test',
      'build',
      'test',
    ]);
    expect(lines).toStrictEqual([
      'swift-mutate: re-tested 1 timed-out mutant(s) alone: 0 timed out ' +
        'again (killed), 1 re-scored.',
      'swift-mutate: pkgs/Core: 2 mutant(s): 0 killed, 2 survived, 0 timed ' +
        'out, 0 did not compile, 0 did not build in time, 0 ignored (10.0 s)',
    ]);
  });

  it('counts a mutant that times out both times as timed out, and says so', async () => {
    const { seams, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      {
        toolchain: (call, onDisk) =>
          call.args[0] === 'test' && onDisk(TIER).includes('a > b')
            ? { timedOut: true }
            : {},
      },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    expect(JSON.parse(read('out/ledger.jsonl') ?? '{}')).toMatchObject({
      retested: 1,
      rescored: 0,
      timeout: 1,
      survived: 1,
    });
    expect(lines[0]).toBe(
      'swift-mutate: re-tested 1 timed-out mutant(s) alone: 1 timed out ' +
        'again (killed), 0 re-scored.',
    );
  });

  it('builds a mutant whose build ran out of time once more after the workers finish, and leaves it unbuilt when it runs out again', async () => {
    const { seams, calls, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      {
        // The boundary mutant's build never finishes in time.
        toolchain: (call, onDisk) =>
          call.args[0] === 'build' && onDisk(TIER).includes('a > b')
            ? { timedOut: true }
            : {},
      },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    const report = JSON.parse(read('out/report.json') ?? '{}') as {
      files: Record<string, { mutants: Record<string, unknown>[] }>;
    };
    expect(report.files[`pkgs/Core/${TIER}`]?.mutants[0]).toMatchObject({
      status: 'CompileError',
      statusReason: unbuiltReason(120_000),
      duration: 2000,
    });
    expect(JSON.parse(read('out/ledger.jsonl') ?? '{}')).toMatchObject({
      retested: 0,
      rescored: 0,
      rebuilt: 1,
      rebuiltAgain: 1,
      compileError: 0,
      buildTimeout: 1,
      survived: 1,
    });
    // Built again last, and never tested.
    expect(calls.map((call) => call.args[0])).toStrictEqual([
      '-a',
      'build',
      'test',
      'build',
      'build',
      'test',
      'build',
    ]);
    expect(lines).toStrictEqual([
      'swift-mutate: built 1 mutant(s) whose build ran out of time once ' +
        'more, alone: 1 ran out of time again (failing the gate), 0 ' +
        're-scored.',
      'swift-mutate: pkgs/Core: 2 mutant(s): 0 killed, 1 survived, 0 timed ' +
        'out, 0 did not compile, 1 did not build in time, 0 ignored (7.0 s)',
    ]);
  });

  it('scores a mutant whose build ran out of time by its tests when it builds alone', async () => {
    let builds = 0;
    const { seams, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      {
        toolchain: (call, onDisk) => {
          if (call.args[0] !== 'build' || !onDisk(TIER).includes('a > b')) {
            return {};
          }
          builds += 1;
          return builds === 1 ? { timedOut: true } : {};
        },
      },
    );

    expect(await swiftMutate(ARGS, seams)).toBe(0);
    const report = JSON.parse(read('out/report.json') ?? '{}') as {
      files: Record<string, { mutants: Record<string, unknown>[] }>;
    };
    expect(report.files[`pkgs/Core/${TIER}`]?.mutants[0]).toMatchObject({
      status: 'Survived',
      statusReason:
        'it timed out in the full run but not when re-tested alone, so ' +
        'that timeout was the machine’s load, not this mutant',
    });
    expect(JSON.parse(read('out/ledger.jsonl') ?? '{}')).toMatchObject({
      rebuilt: 1,
      rebuiltAgain: 0,
      buildTimeout: 0,
      survived: 2,
    });
    expect(lines[0]).toBe(
      'swift-mutate: built 1 mutant(s) whose build ran out of time once ' +
        'more, alone: 0 ran out of time again (failing the gate), 1 ' +
        're-scored.',
    );
  });

  it('never builds a mutant a disable directive names, however its build would end', async () => {
    const source =
      '// guardrails-mutate:disable-next-line RelationalBoundary -- the ' +
      'type checker cannot finish this one in time\n' +
      COMPARE;
    const { seams, calls, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: source }),
      {
        toolchain: (call, onDisk) =>
          call.args[0] === 'build' && onDisk(TIER).includes('a > b')
            ? { timedOut: true }
            : {},
      },
    );

    expect(await swiftMutate(ARGS, seams)).toBe(0);
    const report = JSON.parse(read('out/report.json') ?? '{}') as {
      files: Record<string, { mutants: Record<string, unknown>[] }>;
    };
    expect(report.files[`pkgs/Core/${TIER}`]?.mutants).toMatchObject([
      {
        mutatorName: 'RelationalBoundary',
        status: 'Ignored',
        statusReason: 'the type checker cannot finish this one in time',
      },
      { mutatorName: 'RelationalNegation', status: 'Survived' },
    ]);
    expect(JSON.parse(read('out/ledger.jsonl') ?? '{}')).toMatchObject({
      rebuilt: 0,
      buildTimeout: 0,
      ignored: 1,
    });
    // The baseline's build, and the one mutant's: nothing built again.
    expect(calls.filter((call) => call.args[0] === 'build')).toHaveLength(2);
  });

  it('exits 3 when a re-tested mutant cannot be taken back out of its sandbox', async () => {
    const { seams, lines, read, held } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      {
        toolchain: (call, onDisk) =>
          call.args[0] === 'test' && onDisk(TIER).includes('a > b')
            ? { timedOut: true }
            : {},
      },
    );
    // The sandbox stops taking writes once the workers are done: the fifth
    // write is the re-test's own mutant, the sixth its restore.
    let writes = 0;
    const jamming = {
      ...seams,
      files: {
        ...seams.files,
        write: (file: string, text: string) => {
          writes += 1;
          if (writes < 6) {
            held.set(file, text);
          }
        },
      },
    };

    const code = await swiftMutate(ARGS, jamming);

    expect(code).toBe(3);
    expect(read('out/report.json')).toBeUndefined();
    expect(lines[0]).toContain(`could not put ${TIER} back in the sandbox`);
  });

  it('says in the row which gate run the request is of, and nothing when it does not say (#395)', async () => {
    const run = { id: 'r1', rung: 'ci', scope: 'whole' };
    const files = { [`pkgs/Core/${TIER}`]: COMPARE };
    const named = harness(withRequest({ ...REQUEST, run }, files));
    const unnamed = harness(withRequest(REQUEST, files));

    await swiftMutate(ARGS, named.seams);
    await swiftMutate(ARGS, unnamed.seams);

    expect(JSON.parse(named.read('out/ledger.jsonl') ?? '')).toMatchObject({
      run,
    });
    expect(unnamed.read('out/ledger.jsonl')).not.toContain('"run"');
  });

  it('adds a row to a ledger that already has some', async () => {
    const { seams, read } = harness(
      withRequest(REQUEST, {
        [`pkgs/Core/${TIER}`]: COMPARE,
        'out/ledger.jsonl': '{"earlier":true}\n',
      }),
    );

    await swiftMutate(ARGS, seams);

    expect(read('out/ledger.jsonl')?.split('\n')).toHaveLength(3);
    expect(read('out/ledger.jsonl')).toMatch(/^\{"earlier":true\}\n\{"at":/);
  });

  it('reads the request named with an equals sign, relative to the working directory', async () => {
    const { seams, read } = harness({
      'dir/r.json': JSON.stringify(REQUEST),
      [`pkgs/Core/${TIER}`]: COMPARE,
    });

    const code = await swiftMutate(['--request=dir/r.json'], seams);

    expect(code).toBe(0);
    expect(read('out/report.json')).toContain('"Survived"');
  });

  it('hands every command the environment it was given', async () => {
    const { seams, calls } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      { toolchain: PASSING, env: { PATH: '/bin', DEVELOPER_DIR: '/clt' } },
    );

    await swiftMutate(ARGS, seams);

    expect(
      new Set(calls.map((call) => JSON.stringify(call.env))),
    ).toStrictEqual(
      new Set([JSON.stringify({ PATH: '/bin', DEVELOPER_DIR: '/clt' })]),
    );
  });

  it('puts the request’s developer directory over the environment’s', async () => {
    const { seams, calls } = harness(
      withRequest(
        { ...REQUEST, developerDir: '/Applications/Xcode.app/D' },
        { [`pkgs/Core/${TIER}`]: COMPARE },
      ),
      { toolchain: PASSING, env: { PATH: '/bin', DEVELOPER_DIR: '/clt' } },
    );

    await swiftMutate(ARGS, seams);

    expect(
      new Set(calls.map((call) => JSON.stringify(call.env))),
    ).toStrictEqual(
      new Set([
        JSON.stringify({
          PATH: '/bin',
          DEVELOPER_DIR: '/Applications/Xcode.app/D',
        }),
      ]),
    );
  });

  it('builds nothing when there is no mutant to run, and still reports', async () => {
    const source =
      '// guardrails-mutate:disable-next-line all -- equivalent\n' + COMPARE;
    const { seams, calls, read, lines } = harness(
      withRequest(
        { ...REQUEST, files: [{ path: TIER }, { path: VERDICT }] },
        {
          [`pkgs/Core/${TIER}`]: source,
          [`pkgs/Core/${VERDICT}`]: '// nothing to mutate\n',
        },
      ),
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    expect(calls).toStrictEqual([]);
    const report = JSON.parse(read('out/report.json') ?? '{}') as {
      files: Record<string, { mutants: { status: string }[] }>;
    };
    expect(
      Object.entries(report.files).map(([file, { mutants }]) => [
        file,
        mutants.map((mutant) => mutant.status),
      ]),
    ).toStrictEqual([
      [`pkgs/Core/${TIER}`, ['Ignored', 'Ignored']],
      [`pkgs/Core/${VERDICT}`, []],
    ]);
    expect(JSON.parse(read('out/ledger.jsonl') ?? '{}')).toMatchObject({
      workers: 0,
      baselineBuildMs: 0,
      baselineTestMs: 0,
      totalMs: 0,
      mutants: 2,
      ignored: 2,
    });
    expect(lines).toStrictEqual([
      'swift-mutate: pkgs/Core: 2 mutant(s): 0 killed, 0 survived, 0 timed ' +
        'out, 0 did not compile, 0 did not build in time, 2 ignored (0.0 s)',
    ]);
  });

  it('shares files between workers, each in its own sandbox, and reports them in the request’s order', async () => {
    const { seams, calls, read } = harness(
      withRequest(
        {
          ...REQUEST,
          workers: 2,
          files: [{ path: TIER }, { path: VERDICT }],
        },
        {
          [`pkgs/Core/${TIER}`]: COMPARE,
          [`pkgs/Core/${VERDICT}`]: 'let both = c && d\nlet more = e >= f\n',
        },
      ),
      {
        // The second worker's baseline test is the slow one.
        toolchain: (call) =>
          call.cwd.includes('/1/') ? { stdout: 'slow' } : {},
      },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    const sandboxes = new Set(
      calls.filter((call) => call.command === 'swift').map((call) => call.cwd),
    );
    expect(sandboxes).toStrictEqual(
      new Set(['/repo/box/Core/0/pkgs/Core', '/repo/box/Core/1/pkgs/Core']),
    );
    const report = JSON.parse(read('out/report.json') ?? '{}') as {
      files: Record<string, { mutants: { id: string }[] }>;
    };
    expect(
      Object.entries(report.files).map(([file, { mutants }]) => [
        file,
        mutants.map((mutant) => mutant.id),
      ]),
    ).toStrictEqual([
      [`pkgs/Core/${TIER}`, ['0', '1']],
      [`pkgs/Core/${VERDICT}`, ['2', '3', '4']],
    ]);
    expect(JSON.parse(read('out/ledger.jsonl') ?? '{}')).toMatchObject({
      workers: 2,
      files: 2,
      mutants: 5,
      survived: 5,
    });
  });

  it('records the slowest worker’s baseline', async () => {
    const { seams, read, held } = harness(
      withRequest(
        { ...REQUEST, workers: 2, files: [{ path: TIER }, { path: VERDICT }] },
        {
          [`pkgs/Core/${TIER}`]: COMPARE,
          [`pkgs/Core/${VERDICT}`]: COMPARE,
        },
      ),
    );
    // Two workers on one fake clock: each command of either advances it, so
    // a worker's baseline spans the other's commands too, and the two differ.
    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    const row = JSON.parse(read('out/ledger.jsonl') ?? '{}') as {
      baselineBuildMs: number;
      baselineTestMs: number;
    };
    expect(row.baselineBuildMs).toBe(2000);
    expect(row.baselineTestMs).toBe(2000);
    expect(held.has('/repo/box/Core/1/pkgs/Core/')).toBe(true);
  });

  it('keys a package at the working directory by the file’s own path', async () => {
    const { seams, read } = harness(
      withRequest({ ...REQUEST, packageRoot: '.' }, { [TIER]: COMPARE }),
    );

    await swiftMutate(ARGS, seams);

    expect(read('out/report.json')).toContain(`"${TIER}": {`);
  });

  it('writes no ledger row when the request names no ledger', async () => {
    const { seams, held } = harness(
      withRequest(
        { ...REQUEST, metricsPath: undefined },
        { [`pkgs/Core/${TIER}`]: COMPARE },
      ),
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(0);
    expect(
      held
        .keys()
        .filter((file) => file.includes('ledger'))
        .toArray(),
    ).toStrictEqual([]);
  });

  it('says so, and still succeeds, when the ledger row cannot be written', async () => {
    const { seams, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
    );
    const failing = {
      ...seams,
      files: {
        ...seams.files,
        append: () => {
          throw new Error('disk full');
        },
      },
    };

    const code = await swiftMutate(ARGS, failing);

    expect(code).toBe(0);
    expect(read('out/report.json')).toContain('"Survived"');
    expect(lines[0]).toBe(
      'swift-mutate: could not add the run to out/ledger.jsonl: Error: ' +
        'disk full',
    );
    expect(lines).toHaveLength(2);
  });

  it('exits 2 with what the tool said when the baseline fails, and writes no report', async () => {
    const { seams, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      {
        toolchain: (call) =>
          call.args[0] === 'test' ? { code: 1, stdout: 'gold() failed\n' } : {},
      },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(2);
    expect(read('out/report.json')).toBeUndefined();
    expect(read('out/ledger.jsonl')).toBeUndefined();
    expect(lines).toStrictEqual([
      'swift-mutate: the tests of the package do not pass before any ' +
        'mutant (swift test --skip-build exited 1):\ngold() failed',
    ]);
  });

  it('exits 3 when a sandbox cannot be synced', async () => {
    const { seams, lines, read } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
      {
        toolchain: (call) =>
          call.command === 'rsync' ? { code: 1, stderr: 'denied' } : {},
      },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(3);
    expect(read('out/report.json')).toBeUndefined();
    expect(lines).toStrictEqual([
      'swift-mutate: could not mirror pkgs/Core into the sandbox: denied',
    ]);
  });

  it('reports an error over a failed baseline when workers disagree', async () => {
    const { seams, lines } = harness(
      withRequest(
        { ...REQUEST, workers: 2, files: [{ path: TIER }, { path: VERDICT }] },
        {
          [`pkgs/Core/${TIER}`]: COMPARE,
          [`pkgs/Core/${VERDICT}`]: COMPARE,
        },
      ),
      {
        toolchain: (call) => {
          // Worker 0's baseline fails; worker 1 cannot sync.
          if (call.command === 'rsync') {
            return call.args.at(-1)?.includes('/1/') === true
              ? { code: 1, stderr: 'denied' }
              : {};
          }
          return { code: 1 };
        },
      },
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(3);
    expect(lines).toStrictEqual([
      'swift-mutate: could not mirror pkgs/Core into the sandbox: denied',
    ]);
  });

  it.each([
    ['test', 'swift test --skip-build'],
    ['build', 'swift build --build-tests'],
  ])(
    'exits 3, with no report, when a mutant’s swift %s could not be started',
    async (step, command) => {
      // A command that never ran exits "1" like a failed test run, and a
      // failed test run is a kill: the mutant would count as caught by
      // tests that were never started.
      const { seams, lines, read } = harness(
        withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: COMPARE }),
        {
          toolchain: (call, onDisk) =>
            call.args[0] === step && onDisk(TIER) !== COMPARE
              ? { code: 1, spawnFailed: true, stderr: 'spawn swift EAGAIN' }
              : {},
        },
      );

      const code = await swiftMutate(ARGS, seams);

      expect(code).toBe(3);
      expect(read(REQUEST.reportPath)).toBeUndefined();
      expect(lines).toStrictEqual([
        `swift-mutate: Error: could not start ${command}: spawn swift ` +
          `EAGAIN. No verdict can be trusted from a run whose commands do ` +
          `not start.`,
      ]);
    },
  );

  it('exits 3 naming a source file it cannot read', async () => {
    const { seams, lines, calls } = harness(withRequest(REQUEST, {}));

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(3);
    expect(calls).toStrictEqual([]);
    expect(lines).toStrictEqual([
      `swift-mutate: cannot read pkgs/Core/${TIER}`,
    ]);
  });

  it('exits 3, having built nothing, for a source file whose brackets do not balance', async () => {
    const { seams, lines, calls } = harness(
      withRequest(REQUEST, { [`pkgs/Core/${TIER}`]: 'func f() {\n' }),
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(3);
    expect(calls).toStrictEqual([]);
    expect(lines).toStrictEqual([
      `swift-mutate: no mutant of pkgs/Core was tested: the brackets of ` +
        `pkgs/Core/${TIER} do not balance as the runner reads them, so a ` +
        `mutant could land anywhere. Either the code does not compile, or ` +
        `it holds Swift the runner misreads (a regex literal is the usual ` +
        `one). Rewrite that code, or have the owner take the file out of ` +
        `the scope ("mutateExclude").`,
    ]);
  });

  it.each([[[]], [['request.json']]])(
    'exits 3 with the usage for %j',
    async (args) => {
      const { seams, lines } = harness(withRequest(REQUEST, {}));

      const code = await swiftMutate(args, seams);

      expect(code).toBe(3);
      expect(lines).toStrictEqual([
        'usage: npx --no-install guardrails-core swift-mutate --request <file> | --all',
      ]);
    },
  );

  it('exits 3 when the request file cannot be read', async () => {
    const { seams, lines } = harness({});

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(3);
    expect(lines).toStrictEqual([
      'swift-mutate: cannot read the request request.json',
    ]);
  });

  it('exits 3 listing every problem of a request that does not parse', async () => {
    const { seams, lines, calls } = harness(
      withRequest({ ...REQUEST, workers: 0, packageRoot: '/abs' }, {}),
    );

    const code = await swiftMutate(ARGS, seams);

    expect(code).toBe(3);
    expect(calls).toStrictEqual([]);
    expect(lines).toStrictEqual([
      'swift-mutate: request.json is not a request:',
      '  packageRoot must be a path inside the working directory',
      '  workers must be a whole number, 1 or more',
    ]);
  });

  it('exits 3 on anything thrown, saying what', async () => {
    const { seams, lines } = harness(withRequest(REQUEST, {}));
    const throwing = {
      ...seams,
      files: {
        ...seams.files,
        read: () => {
          throw new Error('the disk went away');
        },
      },
    };

    const code = await swiftMutate(ARGS, throwing);

    expect(code).toBe(3);
    expect(lines).toStrictEqual(['swift-mutate: Error: the disk went away']);
  });
});

describe('swiftMutate on the real file system and clock', () => {
  let root = '';

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the request and the sources from disk and writes the report and the ledger under directories it makes', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-mutate-'));
    const files = nodeFiles();
    files.write(path.join(root, 'pkgs/Core', TIER), '// nothing to mutate\n');
    writeFileSync(path.join(root, 'request.json'), JSON.stringify(REQUEST));
    const lines: string[] = [];
    const seams = {
      cwd: root,
      env: {},
      log: (line: string) => {
        lines.push(line);
      },
      spawn: () => Promise.reject(new Error('nothing should be spawned')),
    };
    const before = Date.now();

    const first = await swiftMutate(ARGS, seams);
    const second = await swiftMutate(ARGS, seams);

    expect([first, second]).toStrictEqual([0, 0]);
    expect(
      JSON.parse(readFileSync(path.join(root, 'out/report.json'), 'utf8')),
    ).toStrictEqual({
      schemaVersion: '1',
      thresholds: { high: 100, low: 100 },
      files: {
        [`pkgs/Core/${TIER}`]: {
          language: 'swift',
          source: '// nothing to mutate\n',
          mutants: [],
        },
      },
    });
    const rows = readFileSync(path.join(root, 'out/ledger.jsonl'), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { at: string; totalMs: number });
    expect(rows).toHaveLength(2);
    const at = Date.parse(rows[0]?.at ?? '');
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(rows[0]?.totalMs).toBeLessThan(5000);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^swift-mutate: pkgs\/Core: 0 mutant\(s\)/);
  });
});

describe('nodeFiles', () => {
  let root = '';

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads, writes, appends and makes directories, and answers undefined for a file that is not there', () => {
    root = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-mutate-'));
    const files = nodeFiles();
    const nested = path.join(root, 'a/b/c.txt');
    const log = path.join(root, 'd/e/log.txt');

    expect(files.read(nested)).toBeUndefined();

    files.write(nested, 'one');
    files.write(nested, 'two');
    files.append(log, 'x\n');
    files.append(log, 'y\n');
    files.makeDirectory(path.join(root, 'f/g'));
    files.makeDirectory(path.join(root, 'f/g'));

    expect(files.read(nested)).toBe('two');
    expect(files.read(log)).toBe('x\ny\n');
    expect(existsSync(path.join(root, 'f/g'))).toBe(true);
  });
});
