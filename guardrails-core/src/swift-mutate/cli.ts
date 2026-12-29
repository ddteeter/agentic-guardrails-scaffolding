/**
The runner's command line (GR-15): `swift-mutate --request <file>`, and
the three ways a run ends. `--all` (`swift-mutate-all.ts`) is not the
runner: it starts one for each package. Also the file operations the runner uses when
its caller hands it none.
*/

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { isRecord } from './request.js';
import type { Files } from './sandbox.js';

export const USAGE =
  'usage: npx --no-install guardrails-core swift-mutate --request <file> | --all';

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
The request file the arguments name, as `--request <file>` or
`--request=<file>`; `undefined` when they name none, or name `--all`
beside it: a request is one package's run and `--all` is every one's.
*/
export function requestPathIn(args: readonly string[]): string | undefined {
  if (args.includes('--all')) {
    return undefined;
  }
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
What reading a path that is not there answers: missing, through something that
is not a directory, or a link that leads round to itself. `open-once.ts` has
the same list; this runner imports nothing from outside its own folder.
*/
const NOT_THERE: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/**
The file's text, or `undefined` when nothing is there, from one look: a check
before the read could be out of date by the time of it.
*/
function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (isRecord(error) && NOT_THERE.has(error.code)) {
      return undefined;
    }
    throw error;
  }
}

/**
The real file system.
*/
export function nodeFiles(): Files {
  return {
    read,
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
