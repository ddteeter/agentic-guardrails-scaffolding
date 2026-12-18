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
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runCommand } from '../src/cli-core.js';
import type { ExecResult } from '../src/exec.js';

const threadId = '00000000-0000-4000-8000-000000000001';
let cwd: string;
let socket: string;
let close: () => void;
const calls: string[] = [];
const turns: unknown[] = [];
let status: string;
let target: string;
let isRefuse: boolean;
let serverCwd: unknown;
let reply: unknown;
let extra: NodeJS.ProcessEnv;
let isRejected: boolean;
const requests: unknown[] = [];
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
    env: { CODEX_THREAD_ID: id, GUARDRAILS_CODEX_SOCKET: socket, ...extra },
    exec,
    readStdin: () => Promise.resolve(''),
    stdout: (text) => {
      output += text;
    },
    stderr: (text) => {
      output += text;
    },
  });
}
beforeEach(async () => {
  cwd = mkdtempSync(path.join(tmpdir(), 'wake-'));
  socket = path.join(cwd, 'rpc');
  calls.length = 0;
  turns.length = 0;
  output = '';
  extra = {};
  isRejected = false;
  requests.length = 0;
  status = 'idle';
  serverCwd = cwd;
  reply = 'turn1';
  target = threadId;
  isRefuse = false;
  exec.mockClear();
  const http = createServer();
  const server = new WebSocketServer({ server: http });
  close = () => {
    server.close();
    http.close();
  };
  server.on('connection', (client) =>
    client.on('message', (data) => {
      const { method, id, params } = JSON.parse(
        Buffer.isBuffer(data) ? data.toString() : '',
      );
      requests.push(params);
      calls.push(method);
      if (isRejected) {
        client.send(JSON.stringify({ id, error: { code: -1 } }));
        return;
      }
      if (method === 'initialized') return;
      if (method === 'turn/start') {
        turns.push(params);
        if (isRefuse) {
          client.close();
          return;
        }
      }
      client.send('null');
      client.send(JSON.stringify({ id: 55, error: { code: -1 } }));
      client.send(
        JSON.stringify({ id, method: 'ignored', error: { code: -1 } }),
      );
      client.send(
        JSON.stringify({
          id,
          result: {
            thread: { id: target, cwd: serverCwd, status: { type: status } },
            turn: reply === undefined ? undefined : { id: reply },
          },
        }),
      );
    }),
  );
  http.listen(socket);
  await once(http, 'listening');
});
afterEach(() => {
  close();
  rmSync(cwd, { recursive: true, force: true });
});
it('probes ownership without running or waking', async () => {
  expect(await invoke(['--check'])).toBe(0);
  expect(output).toContain('thread is connected');
  expect(requests).toEqual([
    { clientInfo: { name: 'guardrails', version: '1' } },
    {},
    { threadId, includeTurns: false },
  ]);
  expect(calls).toEqual(['initialize', 'initialized', 'thread/read']);
  expect(exec).not.toHaveBeenCalled();
});
it.each(['notLoaded', 'systemError', 'unknown'])(
  'rejects %s before running',
  async (value) => {
    status = value;
    expect(await invoke()).toBe(2);
    expect(exec).not.toHaveBeenCalled();
    expect(turns).toEqual([]);
  },
);
it('does not start a command without an originating thread or with the wrong one', async () => {
  expect(await invoke(undefined, '')).toBe(2);
  expect(output).toContain('Missing CODEX_THREAD_ID');
  target = 'other';
  expect(await invoke()).toBe(2);
  expect(exec).not.toHaveBeenCalled();
});
it('preserves argv and exit status, checks ownership twice and only sends a fixed receipt', async () => {
  status = 'active';
  exec.mockResolvedValueOnce({
    code: 7,
    stdout: 'UNTRUSTED',
    stderr: 'SECRET',
  });
  expect(await invoke()).toBe(7);
  expect(exec).toHaveBeenCalledWith(
    'npm',
    ['test', '--', 'two words'],
    expect.objectContaining({ cwd }),
  );
  expect(calls.filter((m) => m === 'thread/read')).toHaveLength(2);
  expect(turns).toEqual([
    {
      threadId,
      input: [{ type: 'text', text: expect.stringContaining('exit 7') }],
    },
  ]);
  expect(JSON.stringify(turns)).not.toMatch(/UNTRUSTED|SECRET|npm/);
  expect(output).toContain('turn1');
  expect(output).toContain('guardrails: result');
  expect(output).not.toContain('SECRET');
  expect(exec.mock.calls).toMatchObject([
    [
      'npm',
      expect.anything(),
      {
        stream: { stdout: expect.any(Function), stderr: expect.any(Function) },
      },
    ],
  ]);
  const directory = path.join(cwd, '.guardrails/state/codex-runs');
  const [file = ''] = readdirSync(directory);
  expect(
    JSON.parse(readFileSync(path.join(directory, file), 'utf8')),
  ).toMatchObject({ code: 7, delivery: 'accepted', turnId: 'turn1' });
});
it('keeps the result and never resends after an ambiguous disconnect', async () => {
  isRefuse = true;
  expect(await invoke()).toBe(1);
  expect(turns).toHaveLength(1);
  const directory = path.join(cwd, '.guardrails/state/codex-runs');
  const [file = ''] = readdirSync(directory);
  expect(statSync(path.join(directory, file)).mode & 0o777).toBe(0o600);
  expect(
    JSON.parse(readFileSync(path.join(directory, file), 'utf8')),
  ).toMatchObject({ code: 0, delivery: 'unconfirmed' });
});
it('does not resume an unloaded session after the command exits', async () => {
  exec.mockImplementationOnce(() => {
    status = 'notLoaded';
    return Promise.resolve({ code: 0, stderr: '', stdout: '' });
  });
  expect(await invoke()).toBe(1);
  expect(turns).toEqual([]);
});
it('rejects missing command before connecting', async () => {
  expect(await invoke(['--'])).toBe(2);
  expect(output).toContain('usage:');
  expect(await invoke(['--check', 'extra'])).toBe(2);
  expect(await invoke(['--background', '--check'])).toBe(2);
  expect(await invoke(['npm', 'test'])).toBe(2);
  expect(calls).toEqual([]);
});

it('starts a detached worker with a private log only after preflight', async () => {
  const args = ['--background', '--', 'tool', 'two words'];
  status = 'notLoaded';
  expect(await invoke(args)).toBe(2);
  status = 'idle';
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
  expect(JSON.stringify(turns)).toContain('exit 1');
});

it('rejects a different checkout even with the right thread', async () => {
  serverCwd = tmpdir();
  expect(await invoke()).toBe(2);
  expect(exec).not.toHaveBeenCalled();
  expect(output).toContain('checkout mismatch');
});
it('requires a turn ID before reporting acceptance', async () => {
  reply = '';
  expect(await invoke()).toBe(1);
  expect(output).toContain('Missing Codex turn acknowledgment');
  expect(turns).toHaveLength(1);
});
it('refuses a remote socket', async () => {
  socket = 'wss://example.invalid';
  expect(await invoke()).toBe(2);
  expect(output).toContain('local absolute');
  expect(exec).not.toHaveBeenCalled();
});

it.each(['relative', '/example/sock:port'])(
  'rejects unsafe socket %s',
  async (value) => {
    socket = value;
    expect(await invoke()).toBe(2);
    expect(output).toContain('local absolute');
  },
);
it('uses the default control socket under CODEX_HOME', async () => {
  extra = { CODEX_HOME: cwd, GUARDRAILS_CODEX_SOCKET: undefined };
  expect(await invoke()).toBe(2);
  expect(output).toContain(
    path.join(cwd, 'app-server-control', 'app-server-control.sock'),
  );
});
it('handles RPC rejection', async () => {
  isRejected = true;
  expect(await invoke()).toBe(2);
  expect(output).toContain('Codex rejected request 1');
  expect(calls).toEqual(['initialize']);
});
it.each([undefined, 17])('refuses malformed turn %s', async (value) => {
  reply = value;
  expect(await invoke()).toBe(1);
  expect(output).toContain('Missing Codex turn acknowledgment');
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
  expect(output).toContain('accepted, receipt update failed');
  expect(readFileSync(file, 'utf8')).toBe('existing');
  expect(turns).toHaveLength(1);
});

it('rejects a malformed working directory before resolving paths', async () => {
  serverCwd = 123;
  expect(await invoke()).toBe(2);
  expect(output).toContain('checkout mismatch');
});

it('preserves an existing receipt and never sends its path as a new result', async () => {
  extra = { GUARDRAILS_CODEX_RUN: runId };
  const folder = path.join(cwd, directoryName);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, runId + '.json');
  writeFileSync(file, 'prior result');
  await expect(invoke()).rejects.toThrow(/EEXIST/);
  expect(readFileSync(file, 'utf8')).toBe('prior result');
  expect(turns).toEqual([]);
});
