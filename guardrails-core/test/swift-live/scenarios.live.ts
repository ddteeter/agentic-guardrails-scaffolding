/**
 * The live Swift guard (`npm run test:swift-live`; the Swift pack design,
 * Owner decisions 18).
 *
 * Runs every scenario in `swift-tools/scenarios.ts` through the REAL tool
 * and holds what it did to the committed recording. With `SWIFT_RECORD=1` it
 * writes the recordings instead. It is a separate suite because the Ubuntu
 * CI job has no Swift toolchain, and it FAILS rather than skips on a machine
 * without the pinned Xcode and tools: a live guard that quietly passes is
 * the failure the drift rule exists for. A tool bump and the macOS CI job
 * run it (`guardrails-core/docs/releasing.md`).
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { beforeAll, describe, expect, it } from 'vitest';

import { spawnExec } from '../../src/exec.js';
import { VERSION_ARGS, versionIn } from '../../src/swift-pack/tool-versions.js';
import {
  SWIFT_VERSION,
  TOOL_PINS,
  XCODE_DEVELOPER_DIR,
  type PinnedTool,
} from '../swift-tools/pins.js';
import {
  type Recording,
  canonicalJson,
  normaliseRecorded,
  readRecording,
  runScenario,
  sortedLines,
  writeRecording,
} from '../swift-tools/recording.js';
import { SCENARIOS, type ScenarioTool } from '../swift-tools/scenarios.js';

const isRecording = process.env.SWIFT_RECORD === '1';

const environment = { ...process.env, DEVELOPER_DIR: XCODE_DEVELOPER_DIR };

async function firstLine(
  command: string,
  args: readonly string[],
): Promise<string> {
  const result = await spawnExec(command, [...args], { env: environment });
  return `${result.stdout}${result.stderr}`.trim().split('\n', 1)[0] ?? '';
}

const versionLines = new Map<ScenarioTool, string>();

beforeAll(async () => {
  versionLines.set('swift', await firstLine('swift', ['--version']));
  for (const tool of Object.keys(TOOL_PINS) as PinnedTool[]) {
    versionLines.set(tool, await firstLine(tool, VERSION_ARGS[tool] ?? []));
  }
  // The two that come with Xcode are at Xcode's version.
  const xcode = await firstLine('xcodebuild', ['-version']);
  versionLines.set('xcodebuild', xcode);
  versionLines.set('xcrun', xcode);
});

describe('the toolchain is the pinned one', () => {
  it('has an Xcode developer directory', () => {
    expect(
      existsSync(path.join(XCODE_DEVELOPER_DIR, 'usr', 'bin', 'xcodebuild')),
    ).toBe(true);
  });

  it(`runs Swift ${SWIFT_VERSION}`, () => {
    expect(versionLines.get('swift')).toContain(
      `Swift version ${SWIFT_VERSION} `,
    );
  });

  it.each(Object.entries(TOOL_PINS))('runs %s %s', (tool, pin) => {
    expect(versionIn(versionLines.get(tool as PinnedTool) ?? '')).toBe(pin);
  });
});

describe.each(SCENARIOS)('$name', (scenario) => {
  it(isRecording ? 'is recorded' : 'exits as recorded', async () => {
    const live = await runScenario(scenario, (run) => {
      const tidy = (text: string): string => {
        const normalised = normaliseRecorded(text, run.root);
        if (scenario.hasUnorderedJson === true) {
          return canonicalJson(normalised);
        }
        return scenario.hasUnorderedOutput === true
          ? sortedLines(normalised)
          : normalised;
      };
      const files = Object.fromEntries(
        Object.entries(run.files).map(([file, text]) => [file, tidy(text)]),
      );
      return {
        ...(run.setupExitCodes.length > 0 && {
          setupExitCodes: run.setupExitCodes.join(' '),
        }),
        exitCode: run.exitCode,
        ...(run.signal !== undefined && { signal: run.signal }),
        stdout: tidy(run.stdout),
        stderr: normaliseRecorded(run.stderr, run.root),
        ...(Object.keys(files).length > 0 && { files }),
      };
    });
    if (isRecording) {
      const recording: Recording = {
        scenario: scenario.name,
        recordedWith: {
          tool: versionLines.get(scenario.tool) ?? '',
          swift: versionLines.get('swift') ?? '',
          developerDir: XCODE_DEVELOPER_DIR,
        },
        command: [scenario.tool, ...scenario.args].join(' '),
        ...live,
      };
      writeRecording(recording);
    }
    const recorded = readRecording(scenario.name);
    expect([live.setupExitCodes, live.exitCode, live.signal]).toStrictEqual([
      recorded.setupExitCodes,
      recorded.exitCode,
      recorded.signal,
    ]);
  });
});
