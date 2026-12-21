import { ChildProcess, spawn } from 'node:child_process';
import { fstatSync } from 'node:fs';
vi.mock('node:child_process', { spy: true });
import {
  mkdirSync,
  writeFileSync,
  statSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCommand } from '../src/cli-core.js';
import type { Exec, ExecResult } from '../src/exec.js';

const threadId = '00000000-0000-4000-8000-000000000001';
let cwd: string;
let extra: NodeJS.ProcessEnv;
const ok = { code: 0, stdout: '', stderr: '' };
const help = vi.fn((): Promise<ExecResult> =>
  Promise.resolve({
    ...ok,
    stdout: 'codex queue --thread <THREAD> --message <TEXT>',
  }),
);
const queue = vi.fn((): Promise<ExecResult> => Promise.resolve(ok));
const runId = '12345678-1234-1234-1234-123456abcdef';
const directoryName = '.guardrails/state/codex-runs';

const exec = vi.fn((): Promise<ExecResult> =>
  Promise.resolve({
    code: 0,
    stdout: 'do not forward',
    stderr: '',
  }),
);
let output: string;
function invoke(
  args = ['--', 'npm', 'test', '--', 'two words'],
  id = threadId,
) {
  return runCommand('codex-run', args, {
    cwd,
    selfPath: path.join(cwd, 'node_modules/guardrails-core/dist/cli.mjs'),
    env: { CODEX_THREAD_ID: id, ...extra },
    exec: dispatch,
    readStdin: () => Promise.resolve(''),
    stdout: (text) => {
      output += text;
    },
    stderr: (text) => {
      output += text;
    },
  });
}

const dispatch = vi.fn<Exec>((program, args) => {
  if (program === 'codex') return args.includes('--help') ? help() : queue();
  return exec();
});
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'wake-'));
  output = '';
  extra = {};
  vi.clearAllMocks();
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});
it('checks native queue support without enqueueing', async () => {
  expect(await invoke(['--check'])).toBe(0);
  expect(dispatch.mock.calls).toEqual([
    ['codex', ['queue', '--help'], { cwd, timeoutMs: 10_000 }],
  ]);
  expect(output).toContain('queue is available');
  expect(queue).not.toHaveBeenCalled();
});
it('requires an inherited ID', async () => {
  extra = { CODEX_THREAD_ID: undefined };
  expect(await invoke()).toBe(2);
  expect(output).toContain('CODEX_THREAD_ID');
  expect(dispatch).not.toHaveBeenCalled();
});
it('allows hexadecimal UUIDs from Codex', async () => {
  expect(
    await invoke(['--check'], '12345ABC-1234-1234-abcd-000000000000'),
  ).toBe(0);
});
it.each([
  '',
  'session name',
  '--help',
  'x' + threadId,
  threadId + 'x',
  threadId.replace('0', 'z'),
  threadId.replaceAll('-', '0'),
])('refuses invalid thread %s', async (id) => {
  expect(await invoke(undefined, id)).toBe(2);
  expect(output).toContain('CODEX_THREAD_ID');
  expect(dispatch).not.toHaveBeenCalled();
});
it.each([
  { code: 1 },
  { code: 2, stdout: '--thread --message' },
  { signal: 'SIGTERM', stdout: '--thread --message' },
  { stdout: '--thread' },
  { stdout: '--message' },
] as const)('fails closed on unsupported queue %j', async (result) => {
  help.mockResolvedValueOnce({ ...ok, ...result });
  expect(await invoke()).toBe(2);
  expect(output).toContain('codex queue');
  expect(dispatch).toHaveBeenCalledOnce();
});
it('preserves argv and queues one fixed message to the originating thread after failure', async () => {
  extra = { GUARDRAILS_CODEX_RUN: runId };
  exec.mockResolvedValueOnce({
    code: 7,
    stdout: 'UNTRUSTED',
    stderr: 'SECRET',
  });
  expect(await invoke()).toBe(7);
  expect(dispatch.mock.calls).toEqual([
    ['codex', ['queue', '--help'], { cwd, timeoutMs: 10_000 }],
    [
      'npm',
      ['test', '--', 'two words'],
      {
        cwd,
        stream: { stdout: expect.any(Function), stderr: expect.any(Function) },
      },
    ],
    [
      'codex',
      [
        'queue',
        '--thread',
        threadId,
        '--message',
        expect.stringContaining('exit 7'),
      ],
      { cwd, timeoutMs: 10_000 },
    ],
  ]);
  const message = dispatch.mock.calls[2]?.[1][4];
  expect(message).toContain(directoryName + '/' + runId + '.json');
  expect(message).not.toMatch(/SECRET|UNTRUSTED|npm/);
  expect(output).toContain('guardrails: result');
  expect(output).toContain('queued');
  expect(output).not.toContain('SECRET');
  expect(
    JSON.parse(
      readFileSync(path.join(cwd, directoryName, runId + '.json'), 'utf8'),
    ),
  ).toEqual({ threadId, code: 7, delivery: 'queued' });
});
it.each([
  { code: 1 },
  { signal: 'SIGTERM' },
  { timedOut: true, signal: 'SIGKILL' },
] as const)(
  'retains result without retrying a failed queue %j',
  async (failure) => {
    queue.mockResolvedValueOnce({
      ...ok,
      ...failure,
      stderr: 'queue unavailable',
    });
    expect(await invoke()).toBe(1);
    expect(queue).toHaveBeenCalledOnce();
    expect(output).toContain('delivery unconfirmed');
    const directory = path.join(cwd, directoryName);
    const [file = ''] = readdirSync(directory);
    expect(statSync(path.join(directory, file)).mode & 0o777).toBe(0o600);
    expect(
      JSON.parse(readFileSync(path.join(directory, file), 'utf8')),
    ).toEqual({ threadId, code: 0, delivery: 'unconfirmed' });
  },
);
it('preserves a nonzero exit on queue failure', async () => {
  queue.mockResolvedValueOnce({ ...ok, code: 1 });
  exec.mockResolvedValueOnce({ ...ok, code: 9 });
  expect(await invoke()).toBe(9);
});
it('rejects missing command before connecting', async () => {
  expect(await invoke(['--'])).toBe(2);
  expect(output).toContain('usage:');
  expect(await invoke(['--check', 'extra'])).toBe(2);
  expect(await invoke(['--background', '--check'])).toBe(2);
  expect(await invoke(['npm', 'test'])).toBe(2);
  expect(dispatch).not.toHaveBeenCalled();
});

it('starts a detached worker with a private log only after preflight', async () => {
  const args = ['--background', '--', 'tool', 'two words'];
  help.mockResolvedValueOnce({ ...ok, code: 1 });
  expect(await invoke(args)).toBe(2);

  const folder = path.join(cwd, 'node_modules/guardrails-core/dist');
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, 'cli.mjs'),
    'console.log(JSON.stringify([...process.argv.slice(2),process.env.CODEX_THREAD_ID,process.env.GUARDRAILS_CODEX_RUN]))',
  );
  const unref = vi.spyOn(ChildProcess.prototype, 'unref');
  expect(await invoke(args)).toBe(0);
  expect(unref).toHaveBeenCalledOnce();
  unref.mockRestore();
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    expect.anything(),
    expect.objectContaining({ detached: true, shell: false, cwd }),
  );
  const options = vi.mocked(spawn).mock.lastCall?.[2];
  const fd = options?.stdio?.[1];
  if (typeof fd !== 'number') throw new TypeError('missing log descriptor');
  expect(() => fstatSync(fd)).toThrow(/EBADF/);

  expect(exec).not.toHaveBeenCalled();
  const directory = path.join(cwd, '.guardrails/state/codex-runs');
  const [log = ''] = readdirSync(directory);
  expect(log).toMatch(/\.log$/);
  expect(output).toContain(log);
  const file = path.join(directory, log);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  await vi.waitFor(() => {
    expect(readFileSync(file, 'utf8').trim()).toBe(
      JSON.stringify([
        'codex-run',
        '--',
        'tool',
        'two words',
        threadId,
        log.slice(0, -4),
      ]),
    );
  });
});
it('reports a killed command as failure', async () => {
  exec.mockResolvedValueOnce({
    signal: 'SIGTERM',
    code: 0,
    stdout: '',
    stderr: '',
  });
  expect(await invoke()).toBe(1);
  expect(JSON.stringify(dispatch.mock.calls)).toContain('exit 1');
});

it('handles missing programs and preserves worker ID and receipt permissions', async () => {
  extra = { GUARDRAILS_CODEX_RUN: runId };
  exec.mockResolvedValueOnce({
    code: 1,
    spawnFailed: true,
    stderr: 'missing program',
    stdout: '',
  });
  expect(await invoke()).toBe(1);
  expect(output).toContain('missing program');
  const folder = path.join(cwd, directoryName);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(path.join(folder, runId + '.json')).mode & 0o777).toBe(0o600);
});
it.each(['x' + runId, runId + 'x', 'a', 'x'.repeat(36)])(
  'never trusts malformed worker ID %s',
  async (value) => {
    extra = { GUARDRAILS_CODEX_RUN: value };
    expect(await invoke()).toBe(0);
    expect(output).not.toContain('/' + value + '.json');
  },
);
it('reports a receipt update conflict without losing the acknowledgment or overwriting data', async () => {
  extra = { GUARDRAILS_CODEX_RUN: runId };
  const folder = path.join(cwd, directoryName);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, runId + '.json.tmp');
  writeFileSync(file, 'existing');
  expect(await invoke()).toBe(0);
  expect(output).toContain('queued, receipt update failed');
  expect(readFileSync(file, 'utf8')).toBe('existing');
  expect(queue).toHaveBeenCalledOnce();
});

it('preserves an existing receipt and never sends its path as a new result', async () => {
  extra = { GUARDRAILS_CODEX_RUN: runId };
  const folder = path.join(cwd, directoryName);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, runId + '.json');
  writeFileSync(file, 'prior result');
  await expect(invoke()).rejects.toThrow(/EEXIST/);
  expect(readFileSync(file, 'utf8')).toBe('prior result');
  expect(queue).not.toHaveBeenCalled();
});
