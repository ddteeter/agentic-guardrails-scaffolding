/**
 * The runner's command line (GR-15): `swift-mutate --request <file>`, and
 * the three ways a run ends. Also the file operations the runner uses when
 * its caller hands it none.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import type { Files } from './sandbox.js';

export const USAGE = 'usage: guardrails swift-mutate --request <file>';

/**
A report was written, whatever is in it.
*/
export const EXIT_REPORTED = 0;

/**
The package does not build, or its tests do not pass, before any mutant.
*/
export const EXIT_BASELINE_FAILED = 2;

/**
Anything else: no report, and not the package's fault.
*/
export const EXIT_ERROR = 3;

const FLAG = '--request';

/**
 * The request file the arguments name, as `--request <file>` or
 * `--request=<file>`; `undefined` when they name none.
 */
export function requestPathIn(args: readonly string[]): string | undefined {
  const at = args.indexOf(FLAG);
  const named =
    at === -1
      ? args
          .find((argument) => argument.startsWith(`${FLAG}=`))
          ?.slice(FLAG.length + 1)
      : args[at + 1];
  return named === '' ? undefined : named;
}

function makeDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true });
}

/**
The real file system.
*/
export function nodeFiles(): Files {
  return {
    read: (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined),
    write: (file, text) => {
      makeDirectory(path.dirname(file));
      writeFileSync(file, text);
    },
    append: (file, text) => {
      makeDirectory(path.dirname(file));
      appendFileSync(file, text);
    },
    makeDirectory,
  };
}
