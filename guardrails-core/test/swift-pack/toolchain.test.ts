import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  type Toolchain,
  resolveToolchain,
} from '../../src/swift-pack/toolchain.js';

const XCODE = '/Applications/Xcode.app/Contents/Developer';
const TOOLS_ONLY = '/Library/Developer/CommandLineTools';

function stack(keys: Partial<StackConfig> = {}): StackConfig {
  return {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
    ...keys,
  };
}

/**
A machine: what `xcode-select -p` answers, and which paths exist.
*/
function machine(selected: Partial<ExecResult>, ...existing: string[]) {
  const calls: string[] = [];
  const exec: Exec = (command, args) => {
    calls.push([command, ...args].join(' '));
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...selected });
  };
  return {
    calls,
    exec,
    exists: (file: string): boolean => existing.includes(file),
  };
}

const XCODEBUILD = `${XCODE}/usr/bin/xcodebuild`;

function messageOf(toolchain: Toolchain): string | undefined {
  return 'missing' in toolchain ? toolchain.missing.message : undefined;
}

describe('resolveToolchain', () => {
  it('hands no tool the git variables a hook inherits (#439)', async () => {
    expect(
      await resolveToolchain(stack({ developerDir: XCODE }), {
        exec: () => Promise.reject(new Error('nothing is run')),
        exists: () => true,
        env: {
          HOME: '/h',
          GIT_DIR: '/repo/.git/worktrees/w',
          GIT_INDEX_FILE: '/repo/.git/worktrees/w/index',
        },
      }),
    ).toStrictEqual({ env: { HOME: '/h', DEVELOPER_DIR: XCODE } });
  });

  it('takes the stack’s developerDir before anything else, and asks nobody', async () => {
    const { exec, exists, calls } = machine({ stdout: TOOLS_ONLY }, XCODEBUILD);
    await expect(
      resolveToolchain(stack({ developerDir: XCODE }), {
        exec,
        exists,
        env: { DEVELOPER_DIR: TOOLS_ONLY, PATH: '/bin' },
      }),
    ).resolves.toStrictEqual({
      env: { DEVELOPER_DIR: XCODE, PATH: '/bin' },
    });
    expect(calls).toStrictEqual([]);
  });

  it('takes the environment’s DEVELOPER_DIR when the stack names none', async () => {
    const { exec, exists, calls } = machine({ stdout: TOOLS_ONLY }, XCODEBUILD);
    await expect(
      resolveToolchain(stack(), {
        exec,
        exists,
        env: { DEVELOPER_DIR: XCODE },
      }),
    ).resolves.toStrictEqual({ env: { DEVELOPER_DIR: XCODE } });
    expect(calls).toStrictEqual([]);
  });

  it('asks xcode-select when neither names one', async () => {
    const { exec, exists, calls } = machine(
      { stdout: `${XCODE}\n` },
      XCODEBUILD,
    );
    await expect(
      resolveToolchain(stack(), { exec, exists, env: { HOME: '/h' } }),
    ).resolves.toStrictEqual({ env: { DEVELOPER_DIR: XCODE, HOME: '/h' } });
    expect(calls).toStrictEqual(['xcode-select -p']);
  });

  it('trims a padded DEVELOPER_DIR', async () => {
    const { exec, exists } = machine({}, XCODEBUILD);
    await expect(
      resolveToolchain(stack(), {
        exec,
        exists,
        env: { DEVELOPER_DIR: ` ${XCODE} ` },
      }),
    ).resolves.toStrictEqual({ env: { DEVELOPER_DIR: XCODE } });
  });

  it('reads a blank DEVELOPER_DIR as none', async () => {
    const { exec, exists, calls } = machine({ stdout: XCODE }, XCODEBUILD);
    await expect(
      resolveToolchain(stack(), { exec, exists, env: { DEVELOPER_DIR: ' ' } }),
    ).resolves.toStrictEqual({ env: { DEVELOPER_DIR: XCODE } });
    expect(calls).toHaveLength(1);
  });

  it('refuses a developer directory with no xcodebuild: the Command Line Tools', async () => {
    const { exec, exists } = machine({ stdout: TOOLS_ONLY }, XCODEBUILD);
    await expect(
      resolveToolchain(stack(), { exec, exists, env: {} }),
    ).resolves.toStrictEqual({
      missing: {
        ruleId: 'guardrails/analyzer-failed',
        file: 'guardrails.config.json',
        message:
          'the Swift stack at "ios" has no Xcode to run its tools with: ' +
          '"/Library/Developer/CommandLineTools" (from `xcode-select -p`) ' +
          'holds no usr/bin/xcodebuild, so none of the stack’s analyzers ' +
          'ran. The Command Line Tools are not enough: SwiftLint cannot ' +
          'load SourceKit from them. Set "developerDir" on the stack in ' +
          'guardrails.config.json to an Xcode’s developer directory (for ' +
          'example /Applications/Xcode.app/Contents/Developer), or export ' +
          'DEVELOPER_DIR. A stack that ran nothing is a failed gate, not a ' +
          'clean one.',
        severity: 'error',
        fixable: false,
        tool: 'guardrails',
      },
    });
  });

  it('says where a refused directory came from', async () => {
    const { exec, exists } = machine({}, XCODEBUILD);
    const fromStack = await resolveToolchain(stack({ developerDir: '/x' }), {
      exec,
      exists,
      env: { DEVELOPER_DIR: XCODE },
    });
    expect(messageOf(fromStack)).toContain(
      '"/x" (from the stack’s developerDir) holds no usr/bin/xcodebuild',
    );
    const fromEnvironment = await resolveToolchain(stack(), {
      exec,
      exists,
      env: { DEVELOPER_DIR: '/y' },
    });
    expect(messageOf(fromEnvironment)).toContain(
      '"/y" (from DEVELOPER_DIR) holds no usr/bin/xcodebuild',
    );
  });

  it.each([
    ['could not be started', { spawnFailed: true as const, code: 1 }],
    ['failed', { code: 2, stdout: XCODE }],
    ['was killed', { signal: 'SIGTERM' as const, stdout: XCODE }],
    ['printed nothing', { stdout: ' \n' }],
  ])('has no Xcode when xcode-select %s', async (_label, selected) => {
    const { exec, exists } = machine(selected, XCODEBUILD);
    const result = await resolveToolchain(stack(), { exec, exists, env: {} });
    expect(messageOf(result)).toContain(
      'has no Xcode to run its tools with: no developer directory is set ' +
        '(`xcode-select -p` named none), so none',
    );
  });
});
