/**
The Xcode a Swift stack's tools run with (GR-07).

Every Swift tool is run with `DEVELOPER_DIR` set. SwiftLint needs it: it
loads SourceKit from the developer directory, and under the Command Line
Tools it dies with SIGTRAP having checked nothing (recorded,
`swiftlint-no-xcode`). So the directory is resolved and checked before
any tool is spawned, and a stack with no Xcode is one reported failure,
not a crash per analyzer.
*/

import path from 'node:path';

import { CONFIG_FILE_NAME } from '../config.js';
import type { Exec } from '../exec.js';
import type { StackConfig } from '../packs/pack.js';
import { withoutGitVariables } from '../tree-fingerprint.js';
import type { Violation } from '../violation.js';

export interface ToolchainSeams {
  exec: Exec;
  /**
  Does this file exist?
  */
  exists: (file: string) => boolean;
  /**
  The environment the run inherited.
  */
  env: NodeJS.ProcessEnv;
}

/**
Either the environment every tool of the stack is run with, or the one
violation that says why none of them ran.
*/
export type Toolchain = { env: NodeJS.ProcessEnv } | { missing: Violation };

interface Candidate {
  directory: string;
  source: string;
}

function isNamed(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

async function selectedDirectory(exec: Exec): Promise<Candidate | undefined> {
  const result = await exec('xcode-select', ['-p']);
  const directory = result.stdout.trim();
  // A command that could not be started exits non-zero too, so the exit
  // code covers it.
  const isAnswer =
    result.signal === undefined && result.code === 0 && directory !== '';
  return isAnswer ? { directory, source: '`xcode-select -p`' } : undefined;
}

/**
The developer directory to use: the stack's own, else the environment's,
else the one `xcode-select` has active.
*/
async function candidate(
  stack: StackConfig,
  seams: ToolchainSeams,
): Promise<Candidate | undefined> {
  if (stack.developerDir !== undefined) {
    return {
      directory: stack.developerDir,
      source: 'the stack’s developerDir',
    };
  }
  const inherited = seams.env.DEVELOPER_DIR;
  return isNamed(inherited)
    ? { directory: inherited.trim(), source: 'DEVELOPER_DIR' }
    : selectedDirectory(seams.exec);
}

const XCODEBUILD = path.join('usr', 'bin', 'xcodebuild');

function noXcodeViolation(
  stack: StackConfig,
  found: Candidate | undefined,
): Violation {
  const what =
    found === undefined
      ? 'no developer directory is set (`xcode-select -p` named none)'
      : `"${found.directory}" (from ${found.source}) holds no ${XCODEBUILD}`;
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: CONFIG_FILE_NAME,
    message:
      `the Swift stack at "${stack.root}" has no Xcode to run its tools ` +
      `with: ${what}, so none of the stack’s analyzers ran. The Command ` +
      `Line Tools are not enough: SwiftLint cannot load SourceKit from ` +
      `them. Set "developerDir" on the stack in ${CONFIG_FILE_NAME} to an ` +
      `Xcode’s developer directory (for example ` +
      `/Applications/Xcode.app/Contents/Developer), or export ` +
      `DEVELOPER_DIR. A stack that ran nothing is a failed gate, not a ` +
      `clean one.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

export async function resolveToolchain(
  stack: StackConfig,
  seams: ToolchainSeams,
): Promise<Toolchain> {
  const found = await candidate(stack, seams);
  return found === undefined ||
    !seams.exists(path.join(found.directory, XCODEBUILD))
    ? { missing: noXcodeViolation(stack, found) }
    : {
        // SwiftPM fetches packages with git, which a hook's `GIT_DIR` would
        // point at the repository being committed to (#439).
        env: {
          ...withoutGitVariables(seams.env),
          DEVELOPER_DIR: found.directory,
        },
      };
}
