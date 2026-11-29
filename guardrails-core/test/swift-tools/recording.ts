/**
 * Recorded Swift tool output: how a scenario is run through the real tool,
 * how what it printed is made machine-independent, and how a recording is
 * read back by a unit test.
 */

import {
  existsSync,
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

import { type ExecResult, spawnExec } from '../../src/exec.js';
import { XCODE_DEVELOPER_DIR } from './pins.js';
import type { Scenario, Step } from './scenarios.js';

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
  /**
  The files the scenario asked to keep, by path; one it did not write is absent.
  */
  files?: Record<string, string>;
  /**
  How each of the scenario's `setup` commands exited, in order, as one
  string (`0 65`), for the reason `command` is one.
  */
  setupExitCodes?: string;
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
  /**
  The scenario's `captures` that exist after the run, as written.
  */
  files: Record<string, string>;
  /**
  How each `setup` command exited; empty for a scenario with none.
  */
  setupExitCodes: number[];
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
    // Swift Testing's event stream is JSON with its slashes escaped
    // (`\/private\/tmp`), so each path is looked for in that form too.
    normalised = normalised
      .replaceAll(from, () => to)
      .replaceAll(from.replaceAll('/', String.raw`\/`), () => to);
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
      // What a test run says about when and how long: XCTest's timestamps,
      // both libraries' durations, and the event stream's instants.
      .replaceAll(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+/g, '<time>')
      // Anchored on the left so a match cannot start inside a number.
      .replaceAll(/(?<![\d.])[\d.]+(\)?) seconds/g, '<seconds>$1 seconds')
      .replaceAll(/(?<![\d.])[\d.]+(?= \(<seconds>\) seconds)/g, '<seconds>')
      .replaceAll(/"(absolute|since1970)":[\d.]+/g, '"$1":0')
      // A result bundle's own instants, and the one in each issue's URL.
      .replaceAll(/"(startTime|endTime)"\s*:\s*[\d.]+/g, '"$1":0')
      .replaceAll(/Timestamp=[\d.]+/g, 'Timestamp=0')
      // `xcodebuild[<pid>:<thread>]`, before a line it logs on stderr.
      .replaceAll(/xcodebuild\[\d+:\d+\]/g, 'xcodebuild[<pid>]')
  );
}

/**
Write each of `files` (relative path to content) under `directory`, making
the directories between.
*/
export function writeFiles(
  directory: string,
  files: Readonly<Record<string, string>>,
): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), content);
  }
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
    writeFiles(root, scenario.files);
    mkdirSync(emptyDeveloperDirectory);
    const developerDirectory =
      scenario.developerDir === 'no-xcode'
        ? emptyDeveloperDirectory
        : XCODE_DEVELOPER_DIR;
    const run = async (step: Step): Promise<ExecResult> => {
      const stepped = await spawnExec(step.tool, [...step.args], {
        cwd: root,
        env: { ...process.env, DEVELOPER_DIR: developerDirectory },
      });
      if (stepped.spawnFailed === true) {
        throw new Error(`${step.tool} could not be started`);
      }
      return stepped;
    };
    const setupExitCodes: number[] = [];
    const setup = scenario.setup ?? [];
    for (const step of setup) {
      const stepped = await run(step);
      setupExitCodes.push(stepped.code);
    }
    const result = await run(scenario);
    const files: Record<string, string> = {};
    const captures = scenario.captures ?? [];
    for (const file of captures) {
      if (existsSync(path.join(root, file))) {
        files[file] = readFileSync(path.join(root, file), 'utf8');
      }
    }
    return inspect({
      root,
      files,
      setupExitCodes,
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

function withSortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => withSortedKeys(entry));
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const entries = Object.entries(value).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  return Object.fromEntries(
    entries.map(([key, entry]) => [key, withSortedKeys(entry)]),
  );
}

/**
 * `text`, a JSON document, with every object's keys sorted and a top-level
 * list's entries in a fixed order; `text` itself when it is not JSON.
 */
export function canonicalJson(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const sorted = withSortedKeys(parsed);
  const ordered = Array.isArray(sorted)
    ? sorted
        .map((entry) => JSON.stringify(entry))
        .toSorted((left, right) => left.localeCompare(right))
        .map((entry) => JSON.parse(entry) as unknown)
    : sorted;
  return `${JSON.stringify(ordered, undefined, 2)}\n`;
}
