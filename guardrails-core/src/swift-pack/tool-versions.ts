/**
 * Tool pins (GR-07). A Swift stack's `tools` block names the exact version
 * of each tool it was set up with; a run reads what is installed and refuses
 * to take a verdict from any other version. Linters change what they report
 * between releases, so an unpinned tool is a gate whose rules move under it.
 */

import { CONFIG_FILE_NAME } from '../config.js';
import type { Exec } from '../exec.js';
import type { PinnedTool } from '../packs/swift-stack-keys.js';
import type { Violation } from '../violation.js';

/**
 * How each tool reports its version, as measured (the recordings under
 * `test/fixtures/swift-tools/*-version.json`). A tool not listed is asked
 * for `--version`.
 */
export const VERSION_ARGS: Readonly<Record<string, readonly string[]>> = {
  swiftlint: ['version'],
  swiftformat: ['--version'],
  'ast-grep': ['--version'],
  periphery: ['version'],
  xcodegen: ['--version'],
  xcbeautify: ['--version'],
} satisfies Record<PinnedTool, readonly string[]>;

/**
 * The one jscpd version `swift-dupes` runs with. It is guardrails-core's
 * pin, not a stack's: the diff auditor's rules for jscpd were measured
 * against it, so the two move together. `package.json` names the same
 * version as an optional peer (`test/peer-dependencies.test.ts`).
 */
export const JSCPD_VERSION = '5.4.3';

const VERSION_WORD = /^\d+\.\d+\.\d+$/;

/**
 * The first whitespace-separated word of `output` that is exactly
 * `major.minor.patch`. Every pinned tool prints its version as such a word
 * (`0.65.1`, `ast-grep 0.51.3`, `Version: 2.49.0`).
 */
export function versionIn(output: string): string | undefined {
  return output.split(/\s/).find((word) => VERSION_WORD.test(word));
}

/**
 * What asking a tool for its version came to: whether it started at all,
 * and the version it printed, when it printed one.
 */
export interface ProbedVersion {
  isStarted: boolean;
  version?: string;
}

/**
 * Ask the binary `bin` of `tool` for its version. A tool that could not be
 * started is not a pin mismatch: the orchestrator reports it missing.
 */
export async function probeVersion(
  exec: Exec,
  tool: string,
  bin: string,
  env: NodeJS.ProcessEnv,
): Promise<ProbedVersion> {
  const result = await exec(bin, [...(VERSION_ARGS[tool] ?? ['--version'])], {
    env,
  });
  if (result.spawnFailed === true) {
    return { isStarted: false };
  }
  const version = versionIn(`${result.stdout}\n${result.stderr}`);
  return { isStarted: true, ...(version !== undefined && { version }) };
}

/**
 * The violation for a tool that is not at its pin, or `undefined` when it
 * is. Filed against the config, where the pin is: moving it is a decision,
 * not a fix.
 */
export function pinMismatch(
  tool: string,
  pin: string,
  installed: string | undefined,
): Violation | undefined {
  if (installed === pin) {
    return undefined;
  }
  const found =
    installed === undefined
      ? `${tool} printed no version`
      : `${tool} ${installed} is installed`;
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: CONFIG_FILE_NAME,
    message:
      `${found}, but ${CONFIG_FILE_NAME} pins ${pin}, so its checks did ` +
      `NOT run: a different version reports differently, and a verdict ` +
      `from it would not be the one the stack agreed to. Install ${pin} ` +
      `(\`brew install ${tool}\`, or the release from the tool’s own page), ` +
      `or move the pin in a change of its own.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}
