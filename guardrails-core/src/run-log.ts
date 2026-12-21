/**
The machine-wide log of gate and ship runs (#176): one JSON line per run,
beside the gate lock, so every checkout on the machine writes to one file
and `guardrails stats` can read a whole wave's timings back.

Writing never throws: a gate or a ship must not fail over its own
bookkeeping, so `appendRun` answers an error for the caller to print.
Reading is defensive line by line, as the decision log's is: a writer may
be killed mid-line, and one bad line must not cost the history.
*/
import { appendFileSync } from 'node:fs';
import { freemem, loadavg } from 'node:os';

import { isRecord } from './is-record.js';
import { parseJsonText } from './json-file.js';
import { parseList } from './parse-list.js';
import {
  type TimeoutCosts,
  timeoutCostsOf,
  type TimeoutSettings,
  timeoutSettingsOf,
} from './lock-holder.js';
import {
  type DryRunCounts,
  dryRunCountsOf,
  type MutantRuns,
  mutantRunsOf,
} from './mutant-work.js';
import { isSkipReason, type SkipReason } from './verify/analyzer-policy.js';

export interface MachineSample {
  load1: number;
  freeMb: number;
}

interface MachinePart {
  cores: number;
  /**
  Stryker's configured `concurrency`, or `default`.
  */
  concurrency: string;
  start: MachineSample;
  end: MachineSample;
}

interface LockPart {
  queuedMs: number;
  heldMs: number;
  /**
  Who held the lock when this run arrived; absent when it was free.
  */
  holderOnArrival?: string | undefined;
  /**
  Runs waiting ahead of this one when it arrived.
  */
  depthOnArrival: number;
}

interface CachePart {
  local: string;
  seed: string;
  /**
  Why the local cache was discarded or the seed refused.
  */
  why?: string | undefined;
  /**
  Why the seed was skipped or off (#236); absent on older rows.
  */
  seedWhy?: string | undefined;
}

interface StrykerPart {
  /**
  Changed files in mutation scope.
  */
  files: number;
  cache?: CachePart | undefined;
  dryRunMs?: number | undefined;
  mutatingMs?: number | undefined;
  mutants?: number | undefined;
  reused?: number | undefined;
  timeouts?: number | undefined;
  survivors?: number | undefined;
  noCoverage?: number | undefined;
  /**
  Timed-out mutants re-tested alone after the run (#202).
  */
  retested?: number | undefined;
  /**
  Of those, the ones that did not time out again.
  */
  rescored?: number | undefined;
  /**
  Timed-out mutants the re-test cap left unexamined, and not killed (#254).
  */
  unexamined?: number | undefined;
  /**
  The re-test's mutating time, alone, at concurrency 1 (#236).
  */
  retestMutatingMs?: number | undefined;
  /**
  The timeout budget of the re-test's wall-clock timeouts, added up.
  */
  retestBudgetMs?: number | undefined;
  /**
  The re-test's wall-clock timeouts.
  */
  retestTimedOut?: number | undefined;
  /**
  What the run's timeouts cost, from the progress plugin (#236).
  */
  timeoutCost?: TimeoutCosts | undefined;
  /**
  The settings its timeout budgets were made of (#236).
  */
  timeoutSettings?: TimeoutSettings | undefined;
  /**
  How many tests the dry run ran, and in how many files (#200).
  */
  dryRunCounts?: DryRunCounts | undefined;
  /**
  What the mutants stryker ran amounted to (#200).
  */
  mutantRuns?: MutantRuns | undefined;
  /**
  The hook budget the run had (#317).
  */
  budgetMs?: number | undefined;
  /**
  What its budget cut: the run, or only the timeout re-test (#317).
  */
  overBudget?: 'run' | 'retest' | undefined;
  /**
  Tested mutants whose verdict the cache held as stryker started (#379).
  */
  fromCache?: number | undefined;
  /**
  Whether `mutationTimeouts.retestLimit` applied, and why not (#379).
  */
  retestCap?: 'limit' | 'cold' | 'all' | undefined;
  /**
  Whether stryker's JSON report could be read for the counts.
  */
  report: 'read' | 'missing';
}

interface RowBase {
  v: 1;
  /**
  The checkout's folder name: a lane worktree's own, not its clone's.
  */
  repo: string;
  /**
  The clone the checkout belongs to (#236), shared by all its worktrees.
  Absent on a row written before it was recorded; read it with `projectOf`.
  */
  project?: string | undefined;
  branch?: string | undefined;
  /**
  The ship that ran this gate, or this ship's own id.
  */
  ship?: string | undefined;
  startedAt: string;
  finishedAt: string;
  machine?: MachinePart | undefined;
}

/**
The size of a rung's own change set (#284).
*/
export interface DiffPart {
  files: number;
  /**
  Of `files`, the TypeScript ones (`isTypeScriptFile`).
  */
  tsFiles: number;
  added: number;
  removed: number;
}

/**
An analyzer as the log names it: its tool, and the package that provides it.
*/
interface AnalyzerName {
  tool: string;
  provider: string;
}

export interface AnalyzerRun extends AnalyzerName {
  ms: number;
}

export interface AnalyzerSkip extends AnalyzerName {
  why: SkipReason;
}

/**
The analyzers a gate ran, in run order, and the ones it skipped (#284).
*/
export interface AnalyzersPart {
  ran: AnalyzerRun[];
  skipped: AnalyzerSkip[];
}

/**
What a gate's clone evidence check (#287) found, counted (#296): recorded
groups no longer reported and given a verdict, `clone-reshaped` findings
raised, and those released.
*/
export interface ClonesPart {
  judged: number;
  reshaped: number;
  released: number;
}

export interface GateRow extends RowBase {
  kind: 'gate';
  rung: string;
  outcome: string;
  lock?: LockPart | undefined;
  stryker?: StrykerPart | undefined;
  /**
  Whether the gate answered from a remembered pass, and ran nothing: the
  stop rung's clean-tree fingerprint, the push rung's memo (#284).
  */
  cached?: boolean | undefined;
  /**
  The commit the gate ran on; `null` on an unborn branch.
  */
  head?: string | null | undefined;
  diff?: DiffPart | undefined;
  /**
  Absent on a cached row: nothing ran.
  */
  analyzers?: AnalyzersPart | undefined;
  /**
  Present only when the gate had a clone record with a group to check.
  */
  clones?: ClonesPart | undefined;
  /**
  What an abandoned gate was doing when its hook deadline came (#317).
  */
  phase?: string | undefined;
  /**
  The cap its stryker run held the lock to and was stopped at, on a
  `hold-capped` row (#421), as on a lock row.
  */
  capMs?: number | undefined;
}

export interface ShipRow extends RowBase {
  kind: 'ship';
  pr: number | null;
  state: string;
  /**
  `git push`'s wall time, the pre-push gate included.
  */
  pushMs: number;
  gateMs?: number | undefined;
  /**
  From the pull request found to its checks settled.
  */
  ciMs?: number | undefined;
}

/**
A `guardrails lock -- <cmd>` run (#201). `command` is the program's
basename and `commandHash` the sha256 of the whole argv, so the log names
what held the lock without recording an argument's value.
*/
export interface LockRow extends RowBase {
  kind: 'lock';
  command: string;
  commandHash: string;
  exitCode: number;
  signal?: string | undefined;
  /**
  `ran`, `lock-timeout`, `no-start-mark`, `unserialized`, `already-held`,
  `killed` or `hold-capped` (#421).
  */
  outcome: string;
  /**
  Absent when no lock was taken.
  */
  lock?: LockPart | undefined;
  /**
  The cap the hold was stopped at, on a `hold-capped` row (#421).
  */
  capMs?: number | undefined;
}

export type RunRow = GateRow | ShipRow | LockRow;

/**
The project a row belongs to: its recorded one, or -- for a row written
before projects were -- its folder name, the best the row can say.
*/
export function projectOf(row: RunRow): string {
  return row.project ?? row.repo;
}

/**
The slice of `node:os` a machine sample reads.
*/
interface MachineSeams {
  loadavg: () => number[];
  freemem: () => number;
}

const BYTES_PER_MB = 1024 * 1024;

/**
The machine's 1-minute load average and free memory, now.
*/
const NODE_OS: MachineSeams = { loadavg, freemem };

export function sampleMachine(seams: MachineSeams = NODE_OS): MachineSample {
  const [load1 = 0] = seams.loadavg();
  return {
    load1: Math.round(load1 * 100) / 100,
    freeMb: Math.round(seams.freemem() / BYTES_PER_MB),
  };
}

/**
Stryker's configured `concurrency` as text, or `default` when it sets none.
*/
export function concurrencyOf(strykerConfig: string): string {
  const { parsed } = parseJsonText(strykerConfig);
  const value = isRecord(parsed) ? parsed.concurrency : undefined;
  return typeof value === 'number' || typeof value === 'string'
    ? String(value)
    : 'default';
}

/**
Where the run log for `lockPath` lives: beside the lock.
*/
export function runLogPath(lockPath: string): string {
  return `${lockPath}.runs.jsonl`;
}

/**
Append `row` as one line, or answer why it could not be. One `appendFile`
call writes the whole line with `O_APPEND`, so rows from concurrent gates
do not interleave on a local filesystem.
*/
export function appendRun(file: string, row: RunRow): string | undefined {
  try {
    appendFileSync(file, `${JSON.stringify(row)}\n`);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

type Fields = Record<string, unknown>;

function isFiniteNumber(value: unknown): value is number {
  // `Number.isFinite` does not coerce, so it is false for every non-number.
  return Number.isFinite(value);
}

function numberOf(fields: Fields, key: string): number | undefined {
  const value = fields[key];
  return isFiniteNumber(value) ? value : undefined;
}

function stringOf(fields: Fields, key: string): string | undefined {
  const value = fields[key];
  return typeof value === 'string' ? value : undefined;
}

type FieldKind = 'number' | 'string';

/**
What `required` reads, per field: `number` for a finite number, `string`.
*/
type Required<Spec extends Record<string, FieldKind>> = {
  [Key in keyof Spec]: Spec[Key] extends 'number' ? number : string;
};

/**
The fields `spec` names, each of its kind, or `undefined` when `value` is
not an object or any of them is missing or of another kind. The one place
a row's required fields are checked.
*/
function required<Spec extends Record<string, FieldKind>>(
  value: unknown,
  spec: Spec,
): Required<Spec> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const read: Fields = {};
  for (const [key, kind] of Object.entries(spec)) {
    const field =
      kind === 'number' ? numberOf(value, key) : stringOf(value, key);
    if (field === undefined) {
      return undefined;
    }
    read[key] = field;
  }
  // Every key of `spec` was read above as the kind it names.
  return read as Required<Spec>;
}

/**
An optional string field of `value`, when `value` is an object.
*/
function optionalString(value: unknown, key: string): string | undefined {
  return isRecord(value) ? stringOf(value, key) : undefined;
}

function sampleOf(value: unknown): MachineSample | undefined {
  return required(value, { load1: 'number', freeMb: 'number' });
}

function machineOf(value: unknown): MachinePart | undefined {
  const fields = required(value, { cores: 'number', concurrency: 'string' });
  if (fields === undefined || !isRecord(value)) {
    return undefined;
  }
  const start = sampleOf(value.start);
  const end = sampleOf(value.end);
  return start === undefined || end === undefined
    ? undefined
    : { ...fields, start, end };
}

function lockOf(value: unknown): LockPart | undefined {
  const fields = required(value, {
    queuedMs: 'number',
    heldMs: 'number',
    depthOnArrival: 'number',
  });
  return (
    fields && {
      ...fields,
      holderOnArrival: optionalString(value, 'holderOnArrival'),
    }
  );
}

function cacheOf(value: unknown): CachePart | undefined {
  const fields = required(value, { local: 'string', seed: 'string' });
  return (
    fields && {
      ...fields,
      why: optionalString(value, 'why'),
      seedWhy: optionalString(value, 'seedWhy'),
    }
  );
}

const STRYKER_COUNTS = [
  'dryRunMs',
  'mutatingMs',
  'mutants',
  'reused',
  'timeouts',
  'survivors',
  'noCoverage',
  'retested',
  'rescored',
  'unexamined',
  'fromCache',
  'retestMutatingMs',
  'retestBudgetMs',
  'retestTimedOut',
  'budgetMs',
] as const;

/**
What a hook budget cut, when the value is one of the two parts it can cut.
*/
const RETEST_CAPS = ['limit', 'cold', 'all'] as const;

/**
Why a re-test was capped or not (#379), when the value is one of the three.
*/
function retestCapOf(value: unknown): (typeof RETEST_CAPS)[number] | undefined {
  return RETEST_CAPS.find((cap) => cap === value);
}

function overBudgetOf(value: unknown): 'run' | 'retest' | undefined {
  return value === 'run' || value === 'retest' ? value : undefined;
}

function strykerOf(value: unknown): StrykerPart | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const files = numberOf(value, 'files');
  const { report } = value;
  if (files === undefined || (report !== 'read' && report !== 'missing')) {
    return undefined;
  }
  return {
    files,
    cache: cacheOf(value.cache),
    ...Object.fromEntries(
      STRYKER_COUNTS.map((key) => [key, numberOf(value, key)]),
    ),
    timeoutCost: timeoutCostsOf(value.timeoutCost),
    timeoutSettings: timeoutSettingsOf(value.timeoutSettings),
    dryRunCounts: dryRunCountsOf(value.dryRunCounts),
    mutantRuns: mutantRunsOf(value.mutantRuns),
    overBudget: overBudgetOf(value.overBudget),
    retestCap: retestCapOf(value.retestCap),
    report,
  };
}

/**
The fields every row has, or `undefined` when one is missing. Optional
parts that are malformed are dropped, not the row.
*/
function baseOf(fields: Fields): RowBase | undefined {
  const repo = stringOf(fields, 'repo');
  const startedAt = stringOf(fields, 'startedAt');
  const finishedAt = stringOf(fields, 'finishedAt');
  if (
    repo === undefined ||
    startedAt === undefined ||
    finishedAt === undefined ||
    fields.v !== 1
  ) {
    return undefined;
  }
  return {
    v: 1,
    repo,
    project: stringOf(fields, 'project'),
    branch: stringOf(fields, 'branch'),
    ship: stringOf(fields, 'ship'),
    startedAt,
    finishedAt,
    machine: machineOf(fields.machine),
  };
}

function diffOf(value: unknown): DiffPart | undefined {
  return required(value, {
    files: 'number',
    tsFiles: 'number',
    added: 'number',
    removed: 'number',
  });
}

function runOf(value: unknown): AnalyzerRun | undefined {
  return required(value, { tool: 'string', provider: 'string', ms: 'number' });
}

function skipOf(value: unknown): AnalyzerSkip | undefined {
  const fields = required(value, { tool: 'string', provider: 'string' });
  const why = optionalString(value, 'why');
  return fields && isSkipReason(why) ? { ...fields, why } : undefined;
}

function analyzersOf(value: unknown): AnalyzersPart | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const ran = parseList(value.ran, runOf);
  const skipped = parseList(value.skipped, skipOf);
  return ran && skipped && { ran, skipped };
}

function clonesOf(value: unknown): ClonesPart | undefined {
  return required(value, {
    judged: 'number',
    reshaped: 'number',
    released: 'number',
  });
}

function headOf(value: unknown): string | null | undefined {
  return typeof value === 'string' || value === null ? value : undefined;
}

function gateOf(fields: Fields, base: RowBase): GateRow | undefined {
  const rung = stringOf(fields, 'rung');
  const outcome = stringOf(fields, 'outcome');
  const { cached } = fields;
  return rung === undefined || outcome === undefined
    ? undefined
    : {
        ...base,
        kind: 'gate',
        rung,
        outcome,
        lock: lockOf(fields.lock),
        stryker: strykerOf(fields.stryker),
        cached: typeof cached === 'boolean' ? cached : undefined,
        head: headOf(fields.head),
        diff: diffOf(fields.diff),
        analyzers: analyzersOf(fields.analyzers),
        clones: clonesOf(fields.clones),
        phase: stringOf(fields, 'phase'),
        capMs: numberOf(fields, 'capMs'),
      };
}

function shipOf(fields: Fields, base: RowBase): ShipRow | undefined {
  const state = stringOf(fields, 'state');
  const pushMs = numberOf(fields, 'pushMs');
  const pr = numberOf(fields, 'pr') ?? null;
  return state === undefined || pushMs === undefined
    ? undefined
    : {
        ...base,
        kind: 'ship',
        pr,
        state,
        pushMs,
        gateMs: numberOf(fields, 'gateMs'),
        ciMs: numberOf(fields, 'ciMs'),
      };
}

function lockRowOf(fields: Fields, base: RowBase): LockRow | undefined {
  const read = required(fields, {
    command: 'string',
    commandHash: 'string',
    exitCode: 'number',
    outcome: 'string',
  });
  return (
    read && {
      ...base,
      kind: 'lock',
      ...read,
      signal: stringOf(fields, 'signal'),
      lock: lockOf(fields.lock),
      capMs: numberOf(fields, 'capMs'),
    }
  );
}

/**
How each kind of row is read. A kind not here is skipped.
*/
const READERS: ReadonlyMap<
  unknown,
  (fields: Fields, base: RowBase) => RunRow | undefined
> = new Map<unknown, (fields: Fields, base: RowBase) => RunRow | undefined>([
  ['gate', gateOf],
  ['ship', shipOf],
  ['lock', lockRowOf],
]);

function rowOf(line: string): RunRow | undefined {
  const { parsed } = parseJsonText(line);
  if (!isRecord(parsed)) {
    return undefined;
  }
  const base = baseOf(parsed);
  const read = READERS.get(parsed.kind);
  return base === undefined || read === undefined
    ? undefined
    : read(parsed, base);
}

/**
Every well-formed row in the log's text, oldest first.
*/
export function parseRuns(text: string): RunRow[] {
  return text.split('\n').flatMap((line) => {
    const row = rowOf(line);
    return row === undefined ? [] : [withoutUndefined(row) as RunRow];
  });
}

/**
`value` without its undefined fields, at any depth, as JSON would leave it.
*/
function withoutUndefined(value: unknown): unknown {
  return isRecord(value)
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([, field]) => field !== undefined)
          .map(([key, field]) => [key, withoutUndefined(field)]),
      )
    : value;
}
