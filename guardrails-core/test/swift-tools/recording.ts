/**
 * Recorded Swift tool output: how a scenario is run through the real tool,
 * how what it printed is made machine-independent, and how a recording is
 * read back by a unit test.
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { spawnExec } from '../../src/exec.js';
import { XCODE_DEVELOPER_DIR } from './pins.js';
import type { Scenario } from './scenarios.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const RECORDING_DIRECTORY = path.resolve(here, '../fixtures/swift-tools');

/**
Where a recording's package was, in every recorded string.
*/
const ROOT_TOKEN = '<root>';

export interface Recording {
  scenario: string;
  recordedWith: {
    /**
    The recorded tool's own version line.
    */
    tool: string;
    /**
    `swift --version`'s first line.
    */
    swift: string;
    developerDir: string;
  };
  /**
  The command line, as one string (a JSON list would be re-wrapped by the
  formatter, and a re-recording would then differ for no reason).
  */
  command: string;
  exitCode: number;
  /**
  The signal that ended the tool, when one did (its exit code then reads 0).
  */
  signal?: NodeJS.Signals;
  stdout: string;
  stderr: string;
}

interface LiveRun {
  /**
  Where the scenario's files were written; gone once the run returns.
  */
  root: string;
  exitCode: number;
  signal?: NodeJS.Signals;
  stdout: string;
  stderr: string;
}

/**
 * `text` with everything that names this machine or this run replaced: the
 * package's directory (in its real-path form first, which is the longer),
 * the temporary directory, the home directory, the package directory's
 * own name, SwiftPM's build progress lines, its per-run temporary
 * directory names, and the build's elapsed time.
 */
export function normaliseRecorded(text: string, root: string): string {
  const pairs: [string, string][] = [
    [realpathSync(root), ROOT_TOKEN],
    [root, ROOT_TOKEN],
    [realpathSync(tmpdir()), '<tmp>'],
    [tmpdir(), '<tmp>'],
    [homedir(), '<home>'],
  ];
  let normalised = text;
  for (const [from, to] of pairs) {
    normalised = normalised.replaceAll(from, () => to);
  }
  // SwiftPM names a package by its directory, lowercased, when it reports a
  // broken manifest. The name is `guardrails-swift-` and word characters.
  return (
    normalised
      .replaceAll(new RegExp(path.basename(root), 'gi'), '<root-name>')
      // SwiftPM's build progress (`[3/7] Compiling Demo Tier.swift`): its
      // order and counts differ from run to run, and no adapter reads it.
      .replaceAll(/^\[\d+\/\d+\] .*\n/gm, '')
      .replaceAll(/TemporaryDirectory\.\w+/g, 'TemporaryDirectory.<id>')
      .replaceAll(/\(\d+(?:\.\d+)?s\)/g, '(<seconds>)')
  );
}

/**
 * Run `scenario` through the real tool in a fresh directory, which is
 * removed afterwards (a Swift build leaves a `.build` of some megabytes).
 * `inspect` sees the run while its directory still exists.
 */
export async function runScenario<Result>(
  scenario: Scenario,
  inspect: (run: LiveRun) => Result,
): Promise<Result> {
  const root = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-'));
  const emptyDeveloperDirectory = path.join(root, '.no-xcode');
  try {
    for (const [file, content] of Object.entries(scenario.files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), content);
    }
    mkdirSync(emptyDeveloperDirectory);
    const developerDirectory =
      scenario.developerDir === 'no-xcode'
        ? emptyDeveloperDirectory
        : XCODE_DEVELOPER_DIR;
    const result = await spawnExec(scenario.tool, [...scenario.args], {
      cwd: root,
      env: { ...process.env, DEVELOPER_DIR: developerDirectory },
    });
    if (result.spawnFailed === true) {
      throw new Error(`${scenario.tool} could not be started`);
    }
    return inspect({
      root,
      exitCode: result.code,
      ...(result.signal !== undefined && { signal: result.signal }),
      stdout: result.stdout,
      stderr: result.stderr,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function recordingPath(name: string): string {
  return path.join(RECORDING_DIRECTORY, `${name}.json`);
}

export function writeRecording(recording: Recording): void {
  mkdirSync(RECORDING_DIRECTORY, { recursive: true });
  writeFileSync(
    recordingPath(recording.scenario),
    `${JSON.stringify(recording, undefined, 2)}\n`,
  );
}

/**
 * The recording of scenario `name`, with its package placed at `root`: the
 * absolute paths in it then read as if the tool had run there.
 */
export function readRecording(name: string, root = '/repo'): Recording {
  const text = readFileSync(recordingPath(name), 'utf8');
  return JSON.parse(text.replaceAll(ROOT_TOKEN, () => root)) as Recording;
}

/**
`text`'s lines in a fixed order, for output whose own order is arbitrary.
*/
export function sortedLines(text: string): string {
  const lines = text.split('\n').filter((line) => line !== '');
  return lines
    .toSorted((left, right) => left.localeCompare(right))
    .map((line) => `${line}\n`)
    .join('');
}
