import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import {
  VERSION_ARGS,
  pinMismatch,
  probeVersion,
  versionIn,
} from '../../src/swift-pack/tool-versions.js';
import { readRecording } from '../swift-tools/recording.js';
import { TOOL_PINS } from '../swift-tools/pins.js';

describe('versionIn', () => {
  it.each([
    ['swiftlint-version', '0.65.1'],
    ['swiftformat-version', '0.64.7'],
    ['ast-grep-version', '0.51.3'],
    ['periphery-version', '3.8.0'],
    ['xcodegen-version', '2.46.0'],
    ['xcbeautify-version', '3.2.1'],
  ])('reads the recorded %s output as %s', (scenario, version) => {
    expect(versionIn(readRecording(scenario).stdout)).toBe(version);
  });

  it('takes the first x.y.z word, not a longer or shorter one', () => {
    expect(versionIn('tool 1.2 1.2.3.4 v9.9.9 4.5.6 7.8.9')).toBe('4.5.6');
  });

  it('reads a word that ends the output, and one after a tab or newline', () => {
    expect(versionIn('a\t1.0.0')).toBe('1.0.0');
    expect(versionIn('a\n2.0.0\n')).toBe('2.0.0');
  });

  it('finds nothing in output with no version', () => {
    expect(versionIn('command not found')).toBeUndefined();
    expect(versionIn('')).toBeUndefined();
  });

  it('wants digits in every part', () => {
    expect(versionIn('1.x.3 1..3 .1.2 1.2. 10.20.30')).toBe('10.20.30');
  });
});

describe('VERSION_ARGS', () => {
  it('names the recorded version command of every pinned tool', () => {
    for (const tool of Object.keys(TOOL_PINS)) {
      expect([tool, ...(VERSION_ARGS[tool] ?? [])].join(' ')).toBe(
        readRecording(`${tool}-version`).command,
      );
    }
  });
});

function fakeExec(results: Record<string, ExecResult>): {
  exec: Exec;
  calls: string[];
} {
  const calls: string[] = [];
  const exec: Exec = (command, args) => {
    calls.push([command, ...args].join(' '));
    return Promise.resolve(
      results[command] ?? { code: 0, stdout: '', stderr: '' },
    );
  };
  return { exec, calls };
}

describe('probeVersion', () => {
  it('runs the tool with its version arguments and reads the version', async () => {
    const { exec, calls } = fakeExec({
      'ast-grep': { code: 0, stdout: 'ast-grep 0.51.3\n', stderr: '' },
    });
    await expect(
      probeVersion(exec, 'ast-grep', 'ast-grep', { DEVELOPER_DIR: '/x' }),
    ).resolves.toStrictEqual({ isStarted: true, version: '0.51.3' });
    expect(calls).toStrictEqual(['ast-grep --version']);
  });

  it('passes the environment it is given', async () => {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const exec: Exec = (_command, _args, options) => {
      seen.push(options?.env);
      return Promise.resolve({ code: 0, stdout: '1.0.0', stderr: '' });
    };
    await probeVersion(exec, 'swiftlint', 'swiftlint', { DEVELOPER_DIR: '/x' });
    expect(seen).toStrictEqual([{ DEVELOPER_DIR: '/x' }]);
  });

  it('reads a version printed on stderr', async () => {
    const { exec } = fakeExec({
      periphery: { code: 0, stdout: '', stderr: '3.8.0\n' },
    });
    await expect(
      probeVersion(exec, 'periphery', 'periphery', {}),
    ).resolves.toStrictEqual({ isStarted: true, version: '3.8.0' });
  });

  it('runs the binary it is handed, which may be a resolved path', async () => {
    const { exec, calls } = fakeExec({});
    await probeVersion(exec, 'swiftlint', '/opt/bin/swiftlint', {});
    expect(calls).toStrictEqual(['/opt/bin/swiftlint version']);
  });

  it('has no version for a tool that could not be started', async () => {
    const { exec } = fakeExec({
      swiftlint: { code: 1, stdout: '9.9.9', stderr: '', spawnFailed: true },
    });
    await expect(
      probeVersion(exec, 'swiftlint', 'swiftlint', {}),
    ).resolves.toStrictEqual({ isStarted: false });
  });

  it('asks a tool with no known version command for --version', async () => {
    const { exec, calls } = fakeExec({});
    await expect(
      probeVersion(exec, 'mystery', 'mystery', {}),
    ).resolves.toStrictEqual({ isStarted: true });
    expect(calls).toStrictEqual(['mystery --version']);
  });
});

describe('pinMismatch', () => {
  it('is nothing when the running version is the pin', () => {
    expect(pinMismatch('swiftlint', '0.65.1', '0.65.1')).toBeUndefined();
  });

  it('names both versions and how to install the pinned one', () => {
    const violation = pinMismatch('swiftlint', '0.65.1', '0.64.0');
    expect(violation).toStrictEqual({
      ruleId: 'guardrails/analyzer-failed',
      file: 'guardrails.config.json',
      message:
        'swiftlint 0.64.0 is installed, but guardrails.config.json pins ' +
        '0.65.1, so its checks did NOT run: a different version reports ' +
        'differently, and a verdict from it would not be the one the stack ' +
        'agreed to. Install 0.65.1 (`brew install swiftlint`, or the ' +
        'release from the tool’s own page), or move the pin in a change of ' +
        'its own.',
      severity: 'error',
      fixable: false,
      tool: 'guardrails',
    });
  });

  it('says so when no version could be read at all', () => {
    expect(pinMismatch('ast-grep', '0.51.3', undefined)?.message).toContain(
      'ast-grep printed no version',
    );
  });
});
