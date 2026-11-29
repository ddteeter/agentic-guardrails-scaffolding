/**
 * One worker of the Swift mutation runner (GR-15): sync, baseline, then
 * each mutant written, built, tested and taken back out. The toolchain is
 * a script of results here; the live suite runs the same loop for real.
 */

import { describe, expect, it } from 'vitest';

import { isUnbuilt, unbuiltReason } from '../src/swift-mutate/report.js';
import type { MutationRequest } from '../src/swift-mutate/request.js';
import type { SpawnResult } from '../src/swift-mutate/sandbox.js';
import type { Mutant } from '../src/swift-mutate/types.js';
import {
  type PlannedFile,
  type WorkerResult,
  SWIFT_RETESTED_REASON,
  retestTimeouts,
  runWorker,
} from '../src/swift-mutate/worker.js';
import { RETESTED_REASON as TYPESCRIPT_RETESTED_REASON } from '../src/verify/timeout-retest.js';

const REQUEST: MutationRequest = {
  packageRoot: 'pkgs/Core',
  localDependencies: [],
  files: [{ path: 'Sources/Core/Tier.swift' }],
  testFilter: ['CoreTests', 'MoreTests'],
  operators: 'default',
  workers: 2,
  sandboxRoot: 'box',
  timeoutFactor: 1.5,
  timeoutMs: 5000,
  buildTimeoutMs: 120_000,
  reportPath: 'report.json',
};

const PACKAGE = '/repo/box/Core/1/pkgs/Core';
const TIER = 'Sources/Core/Tier.swift';
const SOURCE = 'a >= b\nc && d\n';

/**
A mutant replacing columns 3 to 4 of `line` (the two-character operator).
*/
function mutant(line: number, replacement: string): Mutant {
  return {
    id: String(line),
    mutatorName: 'Swap',
    replacement,
    location: { start: { line, column: 3 }, end: { line, column: 5 } },
  };
}

const PLANNED: PlannedFile[] = [
  { path: TIER, source: SOURCE, mutants: [mutant(1, '> '), mutant(2, '||')] },
];

interface Step {
  /**
  What the command took, on the fake clock.
  */
  ms: number;
  code?: number;
  signal?: string;
  timedOut?: true;
  spawnFailed?: true;
  stdout?: string;
  stderr?: string;
}

interface Call {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number | undefined;
  /**
  The file under mutation, as it was on disk when the command started.
  */
  onDisk: string | undefined;
}

const OK: Step = { ms: 10 };

function harness(steps: readonly Step[], env: NodeJS.ProcessEnv = {}) {
  const calls: Call[] = [];
  const held = new Map<string, string>();
  const made: string[] = [];
  let clock = 1000;
  let next = 0;
  const seams = {
    cwd: '/repo',
    env,
    now: () => clock,
    files: {
      read: (file: string) => held.get(file),
      write: (file: string, text: string) => {
        held.set(file, text);
      },
      append: (file: string, text: string) => {
        held.set(file, `${held.get(file) ?? ''}${text}`);
      },
      makeDirectory: (directory: string) => {
        made.push(directory);
      },
    },
    spawn: (
      command: string,
      args: string[],
      options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
    ): Promise<SpawnResult> => {
      calls.push({
        command,
        args,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        onDisk: held.get(`${PACKAGE}/${TIER}`),
      });
      const step = steps[next] ?? OK;
      next += 1;
      clock += step.ms;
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
  return { calls, held, made, seams };
}

const BUILD = ['build', '--build-tests'];
const TEST = [
  'test',
  '--skip-build',
  '--filter',
  'CoreTests',
  '--filter',
  'MoreTests',
];

describe('runWorker', () => {
  it('ends the run, naming the command and the trimmed reason, when swift cannot start', async () => {
    const { seams } = harness([
      { ms: 5 }, // rsync
      { ms: 1, code: 1, spawnFailed: true, stderr: '  EMFILE\n' },
    ]);

    await expect(runWorker(seams, REQUEST, 1, PLANNED)).rejects.toThrow(
      'could not start swift build --build-tests: EMFILE. No verdict',
    );
  });

  it('syncs, takes a baseline, then builds and tests each mutant in the sandbox', async () => {
    const { calls, held, seams } = harness([
      { ms: 5 }, // rsync
      { ms: 6000 }, // baseline build
      { ms: 2000 }, // baseline test
      { ms: 1100 }, // mutant 1 build
      { ms: 900 }, // mutant 1 test: passes, so it survived
      { ms: 1300 }, // mutant 2 build
      { ms: 700, code: 1 }, // mutant 2 test: fails, so it was killed
    ]);

    const result = await runWorker(seams, REQUEST, 1, PLANNED);

    expect(result).toStrictEqual({
      kind: 'done',
      baselineBuildMs: 6000,
      baselineTestMs: 2000,
      testLimitMs: 8000,
      files: [
        {
          path: TIER,
          source: SOURCE,
          ran: [
            {
              mutant: mutant(1, '> '),
              outcome: { status: 'Survived', duration: 2000 },
            },
            {
              mutant: mutant(2, '||'),
              outcome: { status: 'Killed', duration: 2000 },
            },
          ],
        },
      ],
    });
    expect(calls.slice(1)).toStrictEqual([
      {
        command: 'swift',
        args: BUILD,
        cwd: PACKAGE,
        timeoutMs: 120_000,
        onDisk: undefined,
      },
      {
        command: 'swift',
        args: TEST,
        cwd: PACKAGE,
        timeoutMs: 120_000,
        onDisk: undefined,
      },
      {
        command: 'swift',
        args: BUILD,
        cwd: PACKAGE,
        timeoutMs: 120_000,
        onDisk: 'a >  b\nc && d\n',
      },
      // 2000 ms of baseline × 1.5 + 5000.
      {
        command: 'swift',
        args: TEST,
        cwd: PACKAGE,
        timeoutMs: 8000,
        onDisk: 'a >  b\nc && d\n',
      },
      {
        command: 'swift',
        args: BUILD,
        cwd: PACKAGE,
        timeoutMs: 120_000,
        onDisk: 'a >= b\nc || d\n',
      },
      {
        command: 'swift',
        args: TEST,
        cwd: PACKAGE,
        timeoutMs: 8000,
        onDisk: 'a >= b\nc || d\n',
      },
    ]);
    expect(held.get(`${PACKAGE}/${TIER}`)).toBe(SOURCE);
  });

  it('syncs the sandbox first, with the environment it was given', async () => {
    const { calls, made, seams } = harness([], { DEVELOPER_DIR: '/xcode' });

    await runWorker(seams, REQUEST, 1, []);

    expect(made).toStrictEqual([PACKAGE]);
    expect(calls[0]).toStrictEqual({
      command: 'rsync',
      args: [
        '-a',
        '--delete',
        '--exclude',
        '.build',
        '/repo/pkgs/Core/',
        `${PACKAGE}/`,
      ],
      cwd: '/repo',
      timeoutMs: undefined,
      onDisk: undefined,
    });
  });

  it('runs every test when the request names no filter', async () => {
    const { calls, seams } = harness([]);

    await runWorker(seams, { ...REQUEST, testFilter: [] }, 1, []);

    expect(calls[2]?.args).toStrictEqual(['test', '--skip-build']);
  });

  it('rounds a mutant’s limit up to a whole millisecond', async () => {
    const { calls, seams } = harness([OK, OK, { ms: 333 }]);

    await runWorker(seams, { ...REQUEST, timeoutMs: 0 }, 1, PLANNED);

    // 333 × 1.5 = 499.5
    expect(calls[4]?.timeoutMs).toBe(500);
  });

  it('keeps each file’s outcomes under its own path, in order', async () => {
    const planned: PlannedFile[] = [
      {
        path: 'Sources/Core/B.swift',
        source: SOURCE,
        mutants: [mutant(1, '< ')],
      },
      { path: TIER, source: SOURCE, mutants: [mutant(2, '||')] },
    ];
    const { seams } = harness([OK, OK, OK, OK, { ms: 1, code: 1 }, OK, OK]);

    const result = await runWorker(seams, REQUEST, 1, planned);

    expect(result).toMatchObject({
      files: [
        {
          path: 'Sources/Core/B.swift',
          ran: [{ outcome: { status: 'Killed', duration: 11 } }],
        },
        {
          path: TIER,
          ran: [{ outcome: { status: 'Survived', duration: 20 } }],
        },
      ],
    });
  });

  it('stops with an error when the sandbox cannot be synced', async () => {
    const { calls, seams } = harness([{ ms: 1, code: 12, stderr: 'no space' }]);

    const result = await runWorker(seams, REQUEST, 1, PLANNED);

    expect(result).toStrictEqual({
      kind: 'error',
      detail: 'could not mirror pkgs/Core into the sandbox: no space',
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    [
      'exits non-zero',
      { ms: 1, code: 1, stdout: 'one\n\n   \t\ntwo\n', stderr: 'three\n' },
      'the package does not build before any mutant (swift build ' +
        '--build-tests exited 1):\none\ntwo\nthree',
    ],
    [
      'is ended by a signal',
      { ms: 1, signal: 'SIGSEGV', stdout: 'crash\n' },
      'the package does not build before any mutant (swift build ' +
        '--build-tests was ended by SIGSEGV):\ncrash',
    ],
    [
      'runs out of time',
      { ms: 1, signal: 'SIGINT', timedOut: true as const },
      'the package does not build before any mutant (swift build ' +
        '--build-tests did not finish in 120000 ms):\n',
    ],
    [
      'is only flagged as out of time',
      { ms: 1, timedOut: true as const },
      'the package does not build before any mutant (swift build ' +
        '--build-tests did not finish in 120000 ms):\n',
    ],
  ])('fails the baseline when the build %s', async (_name, step, detail) => {
    const { calls, seams } = harness([OK, step]);

    const result = await runWorker(seams, REQUEST, 1, PLANNED);

    expect(result).toStrictEqual({ kind: 'baseline-failed', detail });
    expect(calls).toHaveLength(2);
  });

  it.each([
    [
      'fail',
      { ms: 1, code: 1, stdout: 'x failed\n' },
      'the tests of the package do not pass before any mutant (swift ' +
        'test --skip-build --filter CoreTests --filter MoreTests exited ' +
        '1):\nx failed',
    ],
    [
      'crash',
      { ms: 1, signal: 'SIGTRAP' },
      'the tests of the package do not pass before any mutant (swift ' +
        'test --skip-build --filter CoreTests --filter MoreTests was ' +
        'ended by SIGTRAP):\n',
    ],
    [
      'run out of time',
      { ms: 1, timedOut: true as const },
      'the tests of the package do not pass before any mutant (swift ' +
        'test --skip-build --filter CoreTests --filter MoreTests did not ' +
        'finish in 120000 ms):\n',
    ],
  ])('fails the baseline when the tests %s', async (_name, step, detail) => {
    const { calls, seams } = harness([OK, OK, step]);

    const result = await runWorker(seams, REQUEST, 1, PLANNED);

    expect(result).toStrictEqual({ kind: 'baseline-failed', detail });
    expect(calls).toHaveLength(3);
  });

  it('shows only the last twenty lines of what a failed baseline printed', async () => {
    const lines = Array.from({ length: 25 }, (_, index) => `line ${index}`);
    const { seams } = harness([
      OK,
      { ms: 1, code: 1, stdout: `${lines.join('\n')}\n` },
    ]);

    const result = await runWorker(seams, REQUEST, 1, PLANNED);

    expect(result).toHaveProperty(
      'detail',
      'the package does not build before any mutant (swift build ' +
        `--build-tests exited 1):\n${lines.slice(5).join('\n')}`,
    );
  });

  describe('a mutant', () => {
    const ONE: PlannedFile[] = [
      { path: TIER, source: SOURCE, mutants: [mutant(1, '> ')] },
    ];

    async function outcomeOf(build: Step, test: Step = OK) {
      const run = harness([OK, OK, { ms: 100 }, build, test]);
      const result = await runWorker(run.seams, REQUEST, 1, ONE);
      const [file] = result.kind === 'done' ? result.files : [];
      return { ...run, outcome: file?.ran[0]?.outcome };
    }

    it('is a compile error, with the compiler’s first error, when its build fails', async () => {
      const { outcome, calls } = await outcomeOf({
        ms: 40,
        code: 1,
        stdout:
          '[1/2] Compiling Core Tier.swift\n' +
          '/box/Tier.swift:5:16: error: cannot convert X to Y\n' +
          '/box/Tier.swift:9:1: error: another\n',
      });

      expect(outcome).toStrictEqual({
        status: 'CompileError',
        statusReason: 'error: cannot convert X to Y',
        duration: 40,
      });
      // Not tested: there is nothing to run.
      expect(calls).toHaveLength(4);
    });

    it('gives the error without the white space around it', async () => {
      const { outcome } = await outcomeOf({
        ms: 1,
        code: 1,
        stdout: '/box/Tier.swift:5:16: error: cannot convert X to Y \t\r\n',
      });

      expect(outcome).toHaveProperty(
        'statusReason',
        'error: cannot convert X to Y',
      );
    });

    it('reads the error from stderr too', async () => {
      const { outcome } = await outcomeOf({
        ms: 1,
        code: 1,
        stderr: 'error: no such module\n',
      });

      expect(outcome).toHaveProperty('statusReason', 'error: no such module');
    });

    it('says how the build ended when it printed no error', async () => {
      const { outcome } = await outcomeOf({ ms: 1, signal: 'SIGKILL' });

      expect(outcome).toStrictEqual({
        status: 'CompileError',
        statusReason: 'swift build --build-tests was ended by SIGKILL',
        duration: 1,
      });
    });

    it('is a compile error, not a timeout, when its build runs out of time', async () => {
      const { outcome, calls } = await outcomeOf({
        ms: 120_000,
        timedOut: true,
        stdout: 'error: unrelated\n',
      });

      expect(outcome).toStrictEqual({
        status: 'CompileError',
        statusReason: 'swift build --build-tests did not finish in 120000 ms',
        duration: 120_000,
      });
      expect(calls).toHaveLength(4);
    });

    it('survived when its tests pass', async () => {
      const { outcome } = await outcomeOf({ ms: 30 }, { ms: 12 });

      expect(outcome).toStrictEqual({ status: 'Survived', duration: 42 });
    });

    it('was killed when its tests exit non-zero', async () => {
      const { outcome } = await outcomeOf({ ms: 30 }, { ms: 5, code: 1 });

      expect(outcome).toStrictEqual({ status: 'Killed', duration: 35 });
    });

    it('was killed when its tests die by a signal, whatever the exit code reads', async () => {
      const { outcome } = await outcomeOf(
        { ms: 30 },
        { ms: 5, signal: 'SIGTRAP' },
      );

      expect(outcome).toStrictEqual({ status: 'Killed', duration: 35 });
    });

    it('timed out when its tests run out of time, and what they left running is killed', async () => {
      const { outcome, calls } = await outcomeOf(
        { ms: 30 },
        { ms: 5150, signal: 'SIGINT', timedOut: true },
      );

      // 100 ms of baseline × 1.5 + 5000.
      expect(outcome).toStrictEqual({
        status: 'Timeout',
        statusReason: 'the tests did not finish in 5150 ms',
        duration: 5180,
      });
      expect(calls[5]).toStrictEqual({
        command: 'pkill',
        args: ['-KILL', '-f', '/repo/box/Core/1/'],
        cwd: '/repo',
        timeoutMs: undefined,
        onDisk: 'a >  b\nc && d\n',
      });
    });

    it('kills nothing after tests that ended in time', async () => {
      const { calls } = await outcomeOf({ ms: 30 }, { ms: 5, code: 1 });

      expect(calls).toHaveLength(5);
    });

    it('is put back before the next one is written', async () => {
      const { held, outcome } = await outcomeOf({ ms: 1, code: 1 });

      expect(outcome).toHaveProperty('status', 'CompileError');
      expect(held.get(`${PACKAGE}/${TIER}`)).toBe(SOURCE);
    });
  });

  it('stops with an error when a mutant cannot be taken back out', async () => {
    const { seams, calls } = harness([]);
    const stuck = {
      ...seams,
      files: { ...seams.files, read: () => 'still mutated' },
    };

    const result = await runWorker(stuck, REQUEST, 1, PLANNED);

    expect(result).toStrictEqual({
      kind: 'error',
      detail:
        `could not put ${TIER} back in the sandbox after a mutant ` +
        `(${PACKAGE}/${TIER} is not the original); every later verdict ` +
        'from that sandbox would be about some other source',
    });
    // Sync, the baseline's two, and the first mutant's two: not the second's.
    expect(calls).toHaveLength(5);
  });
});

describe('retestTimeouts', () => {
  type Done = Extract<WorkerResult, { kind: 'done' }>;

  const TIMED_OUT = {
    status: 'Timeout' as const,
    statusReason: 'the tests did not finish in 8000 ms',
    duration: 9000,
  };

  function done(
    outcomes: Done['files'][number]['ran'][number]['outcome'][],
  ): Done {
    return {
      kind: 'done',
      baselineBuildMs: 6000,
      baselineTestMs: 2000,
      testLimitMs: 8000,
      files: [
        {
          path: TIER,
          source: SOURCE,
          ran: outcomes.map((outcome, index) => ({
            mutant: mutant(index + 1, index === 0 ? '> ' : '||'),
            outcome,
          })),
        },
      ],
    };
  }

  it('runs nothing, and answers the same verdicts, when no mutant timed out', async () => {
    const { calls, seams } = harness([]);
    const first = done([
      { status: 'Killed', duration: 5 },
      { status: 'Survived', duration: 6 },
    ]);

    expect(await retestTimeouts(seams, REQUEST, 1, first)).toStrictEqual(first);
    expect(calls).toStrictEqual([]);
  });

  it('builds and tests a timed-out mutant once more in the worker’s sandbox, under the same limit, and takes it back out', async () => {
    const { calls, held, seams } = harness([{ ms: 1200 }, { ms: 800 }]);

    await retestTimeouts(
      seams,
      REQUEST,
      1,
      done([{ status: 'Killed', duration: 5 }, TIMED_OUT]),
    );

    expect(calls).toStrictEqual([
      {
        command: 'swift',
        args: BUILD,
        cwd: PACKAGE,
        timeoutMs: 120_000,
        onDisk: 'a >= b\nc || d\n',
      },
      {
        command: 'swift',
        args: TEST,
        cwd: PACKAGE,
        timeoutMs: 8000,
        onDisk: 'a >= b\nc || d\n',
      },
    ]);
    expect(held.get(`${PACKAGE}/${TIER}`)).toBe(SOURCE);
  });

  it.each([
    ['survived', { ms: 800 }, 'Survived' as const],
    ['was killed', { ms: 800, code: 1 }, 'Killed' as const],
  ])(
    'scores a mutant that %s the second time by that run, and says why',
    async (_name, test, status) => {
      const { seams } = harness([{ ms: 1200 }, test]);

      const result = await retestTimeouts(
        seams,
        REQUEST,
        1,
        done([{ status: 'Killed', duration: 5 }, TIMED_OUT]),
      );

      expect(result).toStrictEqual(
        done([
          { status: 'Killed', duration: 5 },
          {
            status,
            statusReason:
              'it timed out in the full run but not when re-tested alone, ' +
              'so that timeout was the machine’s load, not this mutant',
            duration: 11_000,
          },
        ]),
      );
    },
  );

  it('keeps a mutant that times out again a timeout, and says it did so twice', async () => {
    const { calls, seams } = harness([
      { ms: 1000 },
      { ms: 8000, timedOut: true },
    ]);

    const result = await retestTimeouts(seams, REQUEST, 1, done([TIMED_OUT]));

    expect(result).toStrictEqual(
      done([
        {
          status: 'Timeout',
          statusReason:
            'the tests did not finish in 8000 ms, and again when ' +
            're-tested alone',
          duration: 18_000,
        },
      ]),
    );
    // What the second timeout left running is killed too.
    expect(calls.at(-1)?.command).toBe('pkill');
  });

  it('keeps the compiler’s words when the second build fails', async () => {
    const { seams } = harness([
      { ms: 300, code: 1, stdout: 'x.swift:1:1: error: flaky\n' },
    ]);

    const result = await retestTimeouts(seams, REQUEST, 1, done([TIMED_OUT]));

    expect(result).toStrictEqual(
      done([
        {
          status: 'CompileError',
          statusReason: 'error: flaky',
          duration: 9300,
        },
      ]),
    );
  });

  describe('a mutant whose build ran out of time', () => {
    const OUT_OF_TIME = {
      status: 'CompileError' as const,
      statusReason: 'swift build --build-tests did not finish in 120000 ms',
      duration: 120_000,
    };

    it('is built and tested once more in the worker’s sandbox, under the same limits, and taken back out', async () => {
      const { calls, held, seams } = harness([{ ms: 1200 }, { ms: 800 }]);

      await retestTimeouts(
        seams,
        REQUEST,
        1,
        done([{ status: 'Killed', duration: 5 }, OUT_OF_TIME]),
      );

      expect(calls).toStrictEqual([
        {
          command: 'swift',
          args: BUILD,
          cwd: PACKAGE,
          timeoutMs: 120_000,
          onDisk: 'a >= b\nc || d\n',
        },
        {
          command: 'swift',
          args: TEST,
          cwd: PACKAGE,
          timeoutMs: 8000,
          onDisk: 'a >= b\nc || d\n',
        },
      ]);
      expect(held.get(`${PACKAGE}/${TIER}`)).toBe(SOURCE);
    });

    it('is not built again when its limit was not the request’s', async () => {
      const { calls, seams } = harness([]);
      const first = done([
        {
          ...OUT_OF_TIME,
          statusReason: 'swift build --build-tests did not finish in 9000 ms',
        },
      ]);

      expect(await retestTimeouts(seams, REQUEST, 1, first)).toStrictEqual(
        first,
      );
      expect(calls).toStrictEqual([]);
    });

    it.each([
      ['survived', { ms: 800 }, 'Survived' as const],
      ['was killed', { ms: 800, code: 1 }, 'Killed' as const],
    ])(
      'is scored by its tests when it builds the second time and %s',
      async (_name, test, status) => {
        const { seams } = harness([{ ms: 1200 }, test]);

        const result = await retestTimeouts(
          seams,
          REQUEST,
          1,
          done([OUT_OF_TIME]),
        );

        expect(result).toStrictEqual(
          done([
            {
              status,
              statusReason: SWIFT_RETESTED_REASON,
              duration: 122_000,
            },
          ]),
        );
      },
    );

    it('is unbuilt, and not tested, when its build runs out of time again', async () => {
      const { calls, seams } = harness([{ ms: 120_000, timedOut: true }]);

      const result = await retestTimeouts(
        seams,
        REQUEST,
        1,
        done([OUT_OF_TIME]),
      );

      expect(result).toStrictEqual(
        done([
          {
            status: 'CompileError',
            statusReason: unbuiltReason(120_000),
            duration: 240_000,
          },
        ]),
      );
      expect(calls.map((call) => call.args[0])).toStrictEqual(['build']);
    });

    it('names the request’s own limit when it is unbuilt', async () => {
      const { seams } = harness([{ ms: 9000, timedOut: true }]);
      const request = { ...REQUEST, buildTimeoutMs: 9000 };

      const result = await retestTimeouts(
        seams,
        request,
        1,
        done([
          {
            ...OUT_OF_TIME,
            statusReason: 'swift build --build-tests did not finish in 9000 ms',
          },
        ]),
      );

      const [outcome] =
        result.kind === 'done' ? (result.files[0]?.ran ?? []) : [];
      expect(outcome?.outcome.statusReason).toBe(unbuiltReason(9000));
      expect(outcome && isUnbuilt(outcome.outcome)).toBe(true);
    });

    it('keeps the compiler’s words when the second build fails', async () => {
      const { seams } = harness([
        { ms: 300, code: 1, stdout: 'x.swift:1:1: error: real\n' },
      ]);

      const result = await retestTimeouts(
        seams,
        REQUEST,
        1,
        done([OUT_OF_TIME]),
      );

      expect(result).toStrictEqual(
        done([
          {
            status: 'CompileError',
            statusReason: 'error: real',
            duration: 120_300,
          },
        ]),
      );
    });

    it('stays a timeout, with what its tests did, when its tests run out of time alone', async () => {
      const { seams } = harness([{ ms: 1000 }, { ms: 8000, timedOut: true }]);

      const result = await retestTimeouts(
        seams,
        REQUEST,
        1,
        done([OUT_OF_TIME]),
      );

      expect(result).toStrictEqual(
        done([
          {
            status: 'Timeout',
            statusReason: 'the tests did not finish in 8000 ms',
            duration: 129_000,
          },
        ]),
      );
    });
  });

  it.each([
    ['failed', 'error: cannot convert X to Y'],
    ['was ended by a signal', 'swift build --build-tests was ended by SIGKILL'],
  ])(
    'does not build again a mutant whose build %s',
    async (_name, statusReason) => {
      const { calls, seams } = harness([]);
      const first = done([
        { status: 'CompileError', statusReason, duration: 40 },
      ]);

      expect(await retestTimeouts(seams, REQUEST, 1, first)).toStrictEqual(
        first,
      );
      expect(calls).toStrictEqual([]);
    },
  );

  it('makes a timed-out mutant whose build runs out of time alone unbuilt', async () => {
    const { calls, seams } = harness([{ ms: 120_000, timedOut: true }]);

    const result = await retestTimeouts(seams, REQUEST, 1, done([TIMED_OUT]));

    expect(result).toStrictEqual(
      done([
        {
          status: 'CompileError',
          statusReason: unbuiltReason(120_000),
          duration: 129_000,
        },
      ]),
    );
    expect(calls).toHaveLength(1);
  });

  it('re-tests every timed-out mutant of every file, one after another', async () => {
    const { calls, seams } = harness([]);
    const first: Done = {
      ...done([TIMED_OUT]),
      files: [
        ...done([TIMED_OUT]).files,
        {
          path: 'Sources/Core/B.swift',
          source: SOURCE,
          ran: [
            {
              mutant: mutant(1, '< '),
              outcome: { status: 'Killed', duration: 1 },
            },
            { mutant: mutant(2, '||'), outcome: TIMED_OUT },
          ],
        },
      ],
    };

    const result = await retestTimeouts(seams, REQUEST, 1, first);

    expect(calls.map((call) => call.args[0])).toStrictEqual([
      'build',
      'test',
      'build',
      'test',
    ]);
    expect(
      result.kind === 'done' &&
        result.files.map((file) => file.ran.map((each) => each.outcome.status)),
    ).toStrictEqual([['Survived'], ['Killed', 'Survived']]);
  });

  it('stops with an error when the mutant cannot be taken back out', async () => {
    const { seams } = harness([]);
    const stuck = {
      ...seams,
      files: { ...seams.files, read: () => 'still mutated' },
    };

    expect(
      await retestTimeouts(stuck, REQUEST, 1, done([TIMED_OUT])),
    ).toMatchObject({
      kind: 'error',
      detail: expect.stringContaining(
        `could not put ${TIER} back in the sandbox`,
      ) as string,
    });
  });

  it('gives the reason the TypeScript gate gives for its own re-test', () => {
    // The report's reader looks for these exact words (`stryker-adapter.ts`).
    expect(SWIFT_RETESTED_REASON).toBe(TYPESCRIPT_RETESTED_REASON);
  });
});
