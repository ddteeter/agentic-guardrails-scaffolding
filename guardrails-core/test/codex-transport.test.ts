import process from 'node:process';
import { afterEach, expect, it, vi } from 'vitest';
import { codexRun } from '../src/codex-run.js';

const opened = vi.fn();
const closed = vi.fn();
const handlers = new Map<string, (value?: unknown) => void>();
function listen(name: string, handler: (value?: unknown) => void) {
  handlers.set(name, handler);
}
vi.mock('ws', () => ({
  WebSocket: vi.fn(function (url: string, options: unknown) {
    opened(url, options);
    handlers.clear();
    return {
      on: listen,
      once: listen,
      terminate() {
        closed();
        handlers.get('close')?.();
      },
    };
  }),
}));
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});
it.each([
  ['timeout', 'response timed out'],
  ['frame', 'Invalid Codex response'],
  ['error', 'transport unavailable'],
])('cleans up after %s', async (kind, message) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const stderr = vi.fn();
  const result = codexRun(
    {
      cwd: process.cwd(),
      env: {
        CODEX_THREAD_ID: 'owner',
        GUARDRAILS_CODEX_SOCKET: '/local/socket',
      },
      exec: vi.fn(),
      stdout: vi.fn(),
      stderr,
    },
    ['--check'],
  );
  await vi.dynamicImportSettled();
  expect(opened).toHaveBeenCalledWith('ws+unix:/local/socket:/', {
    handshakeTimeout: 5000,
  });
  expect(handlers.has('error')).toBe(true);
  if (kind === 'frame') handlers.get('message')?.([]);
  else if (kind === 'error')
    handlers.get('error')?.(new Error('transport unavailable'));
  else await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toBe(2);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(message));
  expect(closed).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
