import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Exec } from '../src/exec.js';
import { lockStatusCommand } from '../src/lock-inspect.js';

const MINUTE = 60_000;
const NOW = 100 * MINUTE;

let directory: string;
let lockPath: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'guardrails-lock-inspect-'));
  lockPath = path.join(directory, 'gate.lock');
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/**
The exit code a command gets on a machine with `lockf` (or none) whose
lock is busy or free.
*/
function codeOn(command: string, machine: Machine): number {
  if (command === 'sh') {
    return machine.hasLocker === false ? 1 : 0;
  }
  return command === 'lockf' && machine.isBusy ? 75 : 0;
}

interface Machine {
  isBusy: boolean;
  ps?: string;
  hasLocker?: boolean;
}

function machineOf(machine: Machine): Exec {
  return (command) =>
    Promise.resolve({
      stdout: command === 'ps' ? (machine.ps ?? '') : '',
      stderr: '',
      code: codeOn(command, machine),
    });
}

/**
`ps` with lockf 400 (its group leader) holding the lock for pid 500, and
two others waiting.
*/
function psHolding(): string {
  return [
    `400 300 lockf -k -s -t 10800 ${lockPath} sh -c x`,
    '500 400 npm test',
    `401 301 lockf -k -s -t 60 ${lockPath} stryker run`,
    `402 302 lockf -k -s -t 60 ${lockPath} make`,
  ].join('\n');
}

function writeHolder(holder: Record<string, unknown>): void {
  writeFileSync(`${lockPath}.holder.json`, JSON.stringify(holder));
}

const LOCK_HOLDER = {
  kind: 'lock',
  repo: '/Users/me/dev/app',
  pid: 500,
  startedAt: NOW - 41 * MINUTE,
  command: 'npm',
  capMs: 20 * MINUTE,
};

async function statusOf(machine: Machine, isJson = false, selfPid = 1) {
  const out: string[] = [];
  const code = await lockStatusCommand(
    {
      exec: machineOf(machine),
      cwd: directory,
      env: { GUARDRAILS_GATE_LOCK: lockPath },
      stdout: (text) => {
        out.push(text);
      },
    },
    isJson,
    { now: () => NOW, selfPid },
  );
  return { code, text: out.join('') };
}

describe('guardrails lock --status (#421)', () => {
  it('says the lock is free, and exits 0', async () => {
    expect(await statusOf({ isBusy: false })).toEqual({
      code: 0,
      text: `lock: ${lockPath}\nstate: free\nwaiting: 0\n`,
    });
  });

  it('mentions a leftover holder file on a free lock, still exiting 0', async () => {
    writeHolder(LOCK_HOLDER);
    const { code, text } = await statusOf({ isBusy: false });
    expect(code).toBe(0);
    expect(text).toContain(
      `leftover: ${lockPath}.holder.json (pid 500, dead)\n`,
    );
  });

  it('names a live holder, its group, how long it has held and its cap, and exits 1', async () => {
    writeHolder(LOCK_HOLDER);
    expect(await statusOf({ isBusy: true, ps: psHolding() })).toEqual({
      code: 1,
      text: [
        `lock: ${lockPath}`,
        'state: held',
        'repo: app',
        'command: npm',
        'pid: 500 (alive)',
        'group: 400',
        'held-for: 41m (cap 20m)',
        'waiting: 2',
        '',
      ].join('\n'),
    });
  });

  it('names a stryker holder by its rung and progress', async () => {
    writeHolder({
      repo: '/Users/me/dev/dialed',
      rung: 'push',
      pid: 500,
      startedAt: NOW - 5 * MINUTE,
      phase: 'mutating',
      tested: 62,
      total: 100,
      reused: 0,
      survived: 0,
    });
    const { code, text } = await statusOf({ isBusy: true, ps: psHolding() });
    expect(code).toBe(1);
    expect(text).toContain('command: stryker (push), mutating 62%\n');
    expect(text).toContain('held-for: 5m\n');
  });

  it('exits 3 when the lock is held but no holder file names it', async () => {
    const { code, text } = await statusOf({ isBusy: true, ps: psHolding() });
    expect(code).toBe(3);
    expect(text).toBe(
      `lock: ${lockPath}\nstate: held-unattributed\nwaiting: 2\n`,
    );
  });

  it('exits 3, showing the dead pid, when the holder file is stale', async () => {
    writeHolder({ ...LOCK_HOLDER, pid: 999 });
    expect(await statusOf({ isBusy: true, ps: psHolding() })).toEqual({
      code: 3,
      text: [
        `lock: ${lockPath}`,
        'state: held-unattributed',
        'repo: app',
        'command: npm',
        'pid: 999 (dead)',
        'held-for: 41m (cap 20m)',
        'waiting: 2',
        '',
      ].join('\n'),
    });
  });

  it("leaves out of the queue a run whose locker is this process's child", async () => {
    const { text } = await statusOf(
      { isBusy: true, ps: psHolding() },
      false,
      302,
    );
    expect(text).toContain('waiting: 1\n');
  });

  it('says so, exiting 0, on a machine with no locker', async () => {
    expect(await statusOf({ isBusy: false, hasLocker: false })).toEqual({
      code: 0,
      text: `lock: ${lockPath}\nstate: no-locker\nwaiting: 0\n`,
    });
  });

  it('prints the same as one JSON object with --json', async () => {
    writeHolder(LOCK_HOLDER);
    const { code, text } = await statusOf(
      { isBusy: true, ps: psHolding() },
      true,
    );
    expect(code).toBe(1);
    expect(JSON.parse(text)).toEqual({
      lock: lockPath,
      state: 'held',
      waiting: 2,
      holder: {
        repo: 'app',
        command: 'npm',
        pid: 500,
        isAlive: true,
        group: 400,
        heldForMs: 41 * MINUTE,
        capMs: 20 * MINUTE,
      },
    });
  });
});
