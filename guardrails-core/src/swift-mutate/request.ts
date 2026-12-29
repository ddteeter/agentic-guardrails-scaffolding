/**
The request a caller hands the Swift mutation runner (GR-15): which
package, which files and lines, where the sandbox and the report go. It
is the whole of the runner's input, a JSON file, so that the runner can
be another process and, one day, another project.

Every path is relative to the runner's working directory unless it says
otherwise. The package, its local dependencies and its files must be
inside that directory: the sandbox mirrors each at its relative path, so
the paths between them stay the ones their manifests name.
*/

import path from 'node:path';

import { OPERATOR_NAMES } from './operators.js';

/**
One file to mutate.
*/
interface RequestFile {
  /**
  Relative to the package.
  */
  readonly path: string;
  /**
  Inclusive 1-indexed line ranges; absent means the whole file.
  */
  readonly ranges?: readonly (readonly [number, number])[];
}

/**
The gate run a request is part of. One run asks for a request a package,
so the id is what ties their ledger rows together (#395).
*/
export interface GateRun {
  readonly id: string;
  /**
  The rung the gate ran at: `push`, `ci`.
  */
  readonly rung: string;
  /**
  Whether the run mutated the lines a change touched, or whole files.
  */
  readonly scope: 'changed' | 'whole';
}

/**
What a request file may hold. Only the first four are required.
*/
export interface RequestInput {
  readonly packageRoot: string;
  readonly files: readonly RequestFile[];
  /**
  Where the workers' sandboxes are kept, from run to run.
  */
  readonly sandboxRoot: string;
  readonly reportPath: string;
  /**
  The directories of the package's local `.package(path:)` dependencies, its
  dependencies' own included: each is mirrored beside the package.
  */
  readonly localDependencies?: readonly string[];
  /**
  One `--filter` each for `swift test`; none runs every test of the package.
  */
  readonly testFilter?: readonly string[];
  readonly operators?: 'default' | readonly string[];
  readonly workers?: number;
  /**
  A mutant's tests may take `baseline × timeoutFactor + timeoutMs`.
  */
  readonly timeoutFactor?: number;
  readonly timeoutMs?: number;
  /**
  What one build, and the baseline test run, may take.
  */
  readonly buildTimeoutMs?: number;
  /**
  `DEVELOPER_DIR` for every tool; absent, the environment's.
  */
  readonly developerDir?: string;
  /**
  The ledger a row is appended to; absent, none is.
  */
  readonly metricsPath?: string;
  /**
  Copied to the ledger row; the runner makes nothing of it.
  */
  readonly run?: GateRun;
}

/**
A request with its defaults filled in.
*/
export type MutationRequest = RequestInput &
  Required<
    Pick<
      RequestInput,
      | 'localDependencies'
      | 'testFilter'
      | 'operators'
      | 'workers'
      | 'timeoutFactor'
      | 'timeoutMs'
      | 'buildTimeoutMs'
    >
  >;

export function isRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPath(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
A path that stays inside the working directory: relative, with no `..`.
*/
function isInside(value: unknown): boolean {
  return (
    isPath(value) &&
    !path.posix.isAbsolute(value) &&
    !value.split('/').includes('..')
  );
}

function isListOf(
  value: unknown,
  isEntry: (entry: unknown) => boolean,
): value is unknown[] {
  return Array.isArray(value) && value.every((entry) => isEntry(entry));
}

function isLine(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isRange(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 2) {
    return false;
  }
  const [from, to] = value as unknown[];
  return isLine(from) && isLine(to) && to >= from;
}

function isFile(value: unknown): boolean {
  return (
    isRecord(value) &&
    isInside(value.path) &&
    (value.ranges === undefined || isListOf(value.ranges, isRange))
  );
}

function isOperatorName(value: unknown): boolean {
  const names: readonly unknown[] = OPERATOR_NAMES;
  return names.includes(value);
}

function isAtLeast(value: unknown, least: number): boolean {
  // `Number.isFinite` does not coerce, so it is the type check too.
  return Number.isFinite(value) && (value as number) >= least;
}

function isGateRun(value: unknown): boolean {
  return (
    isRecord(value) &&
    isPath(value.id) &&
    isPath(value.rung) &&
    (value.scope === 'changed' || value.scope === 'whole')
  );
}

const INSIDE = 'a path inside the working directory';

interface Rule {
  readonly key: keyof RequestInput;
  readonly isRequired?: true;
  readonly isValid: (value: unknown) => boolean;
  readonly expected: string;
}

/**
The fields of a request, in the order their problems are listed.
*/
const RULES: readonly Rule[] = [
  { key: 'packageRoot', isRequired: true, isValid: isInside, expected: INSIDE },
  {
    key: 'localDependencies',
    isValid: (value) => isListOf(value, isInside),
    expected: `a list, each ${INSIDE}`,
  },
  {
    key: 'files',
    isRequired: true,
    isValid: (value) => isListOf(value, isFile) && value.length > 0,
    expected: 'a list of one or more { path, ranges? }',
  },
  {
    key: 'testFilter',
    isValid: (value) => isListOf(value, isPath),
    expected: 'a list of names',
  },
  {
    key: 'operators',
    isValid: (value) =>
      value === 'default' ||
      (isListOf(value, isOperatorName) && value.length > 0),
    expected: '"default" or a list of one or more operator names',
  },
  {
    key: 'workers',
    isValid: (value) => Number.isSafeInteger(value) && isAtLeast(value, 1),
    expected: 'a whole number, 1 or more',
  },
  { key: 'sandboxRoot', isRequired: true, isValid: isPath, expected: 'a path' },
  {
    key: 'timeoutFactor',
    isValid: (value) => isAtLeast(value, 1),
    expected: 'a number, 1 or more',
  },
  {
    key: 'timeoutMs',
    isValid: (value) => isAtLeast(value, 0),
    expected: 'a number, 0 or more',
  },
  {
    key: 'buildTimeoutMs',
    isValid: (value) => isAtLeast(value, 0) && value !== 0,
    expected: 'a number above 0',
  },
  { key: 'developerDir', isValid: isPath, expected: 'a path' },
  { key: 'reportPath', isRequired: true, isValid: isPath, expected: 'a path' },
  { key: 'metricsPath', isValid: isPath, expected: 'a path' },
  {
    key: 'run',
    isValid: isGateRun,
    expected: '{ id, rung, scope }, the scope "changed" or "whole"',
  },
];

function problemOf(
  rule: Rule,
  raw: Readonly<Record<string, unknown>>,
): string[] {
  const value = raw[rule.key];
  if (value === undefined) {
    return rule.isRequired === true ? [`${rule.key} is required`] : [];
  }
  return rule.isValid(value) ? [] : [`${rule.key} must be ${rule.expected}`];
}

/**
Is `raw` a request? Answered by the rules alone, so the type it narrows
to is exactly what they checked.
*/
function isRequestInput(
  raw: Readonly<Record<string, unknown>>,
  problems: readonly string[],
): raw is Readonly<Record<string, unknown>> & RequestInput {
  return problems.length === 0;
}

/**
The request fields that say how to run, rather than what to run on.
*/
export type RunnerSettings = Pick<
  RequestInput,
  'operators' | 'workers' | 'timeoutFactor' | 'timeoutMs' | 'buildTimeoutMs'
>;

const SETTING_KEYS: ReadonlySet<string> = new Set([
  'operators',
  'workers',
  'timeoutFactor',
  'timeoutMs',
  'buildTimeoutMs',
] satisfies (keyof RunnerSettings)[]);

/**
The runner settings `raw` holds, for a caller that keeps them in a
config of its own: each one that is valid, and a problem for each that is
not, by the rules a request is read with. Every other key is left out.
*/
export function parseSettings(raw: Readonly<Record<string, unknown>>): {
  settings: RunnerSettings;
  problems: string[];
} {
  const rules = RULES.filter((rule) => SETTING_KEYS.has(rule.key));
  // No rule of a setting accepts `undefined`, so an absent key is not kept.
  const valid = rules.filter((rule) => rule.isValid(raw[rule.key]));
  return {
    // Narrowed by the rules, one key at a time, as `isRequestInput` is.
    settings: Object.fromEntries(
      valid.map((rule) => [rule.key, raw[rule.key]]),
    ),
    problems: rules.flatMap((rule) => problemOf(rule, raw)),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON: answered below, as nothing.
  }
  return undefined;
}

/**
The request `text` holds, with its defaults; or every problem with it. A
key the contract does not name is left out.
*/
export function parseRequest(
  text: string,
): { request: MutationRequest } | { problems: string[] } {
  const raw = parseJson(text);
  if (!isRecord(raw)) {
    return { problems: ['the request is not a JSON object'] };
  }
  const problems = RULES.flatMap((rule) => problemOf(rule, raw));
  if (!isRequestInput(raw, problems)) {
    return { problems };
  }
  return {
    request: {
      packageRoot: raw.packageRoot,
      localDependencies: raw.localDependencies ?? [],
      files: raw.files,
      testFilter: raw.testFilter ?? [],
      operators: raw.operators ?? 'default',
      workers: raw.workers ?? 2,
      sandboxRoot: raw.sandboxRoot,
      timeoutFactor: raw.timeoutFactor ?? 1.5,
      timeoutMs: raw.timeoutMs ?? 5000,
      buildTimeoutMs: raw.buildTimeoutMs ?? 120_000,
      ...(raw.developerDir !== undefined && { developerDir: raw.developerDir }),
      reportPath: raw.reportPath,
      ...(raw.metricsPath !== undefined && { metricsPath: raw.metricsPath }),
      ...(raw.run !== undefined && { run: raw.run }),
    },
  };
}
