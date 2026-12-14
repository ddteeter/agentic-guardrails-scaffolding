/**
 * `guardrails stats` (#176): what the machine-wide run log says about a
 * window of gates and ships. Pure: the command reads the log and the clock,
 * and this turns rows into a summary and a summary into text.
 *
 * What it answers is what the dialed.run throughput review had to rebuild
 * from transcripts: how long gates queue for the lock and hold it, how often
 * stryker runs seeded and why it runs cold, where a ship's time goes, and
 * whether dry runs slow down as more runs queue or the machine loads up.
 */
import {
  type CheckedSummary,
  checkedLines,
  summarizeChecked,
} from './checked-stats.js';
import {
  type GateRow,
  type LockRow,
  projectOf,
  type RunRow,
  type ShipRow,
} from './run-log.js';
import { type Spread, spreadOf } from './spread.js';
import {
  summarizeTimeouts,
  type TimeoutSummary,
  timeoutLines,
} from './timeout-stats.js';
import { summarizeWork, type WorkSummary, workLines } from './work-stats.js';

type StrykerPart = NonNullable<GateRow['stryker']>;

interface RungSummary {
  runs: number;
  outcomes: Record<string, number>;
  queuedMs?: Spread | undefined;
  heldMs?: Spread | undefined;
  dryRunMs?: Spread | undefined;
  mutatingMs?: Spread | undefined;
  /**
  Runs that mutated anything, and how many of those started warm.
  */
  mutated: number;
  warm: number;
  /**
  Why runs went cold, most common first.
  */
  coldReasons: [string, number][];
  /**
  Of the cold runs, those whose seed was skipped or off, and why (#236).
  */
  seedNotTried: SeedNotTried[];
  /**
  What the runs' timeouts cost, when any run measured them (#236).
  */
  timeouts?: TimeoutSummary | undefined;
  /**
  What the dry runs and mutant runs did, when any run says (#200).
  */
  work?: WorkSummary | undefined;
  /**
  What the runs checked, when any run says (#284).
  */
  checked?: CheckedSummary | undefined;
  /**
  Runs the hook's budget stopped, and how many of those at the re-test
  (#317), when the budget stopped any.
  */
  overBudget?: OverBudgetSummary | undefined;
}

interface OverBudgetSummary {
  runs: number;
  atRetest: number;
}

interface SeedNotTried {
  seed: string;
  runs: number;
  /**
  Why, most common first.
  */
  reasons: [string, number][];
}

interface ShipSummary {
  runs: number;
  states: Record<string, number>;
  pushMs?: Spread | undefined;
  gateMs?: Spread | undefined;
  ciMs?: Spread | undefined;
}

/**
`guardrails lock -- <cmd>` runs (#201): what held the lock besides gates.
*/
interface LockSummary {
  runs: number;
  outcomes: Record<string, number>;
  queuedMs?: Spread | undefined;
  heldMs?: Spread | undefined;
  /**
  Each command's basename and its runs, most runs first.
  */
  commands: [string, number][];
}

interface Bucket {
  bucket: string;
  runs: number;
  dryRunMs?: Spread | undefined;
}

export interface RunStats {
  from: string;
  to: string;
  rows: number;
  rungs: Record<string, RungSummary>;
  ships: ShipSummary;
  locks: LockSummary;
  /**
  Dry-run time by how many runs were queued ahead on arrival.
  */
  byDepth: Bucket[];
  /**
  Dry-run time by the 1-minute load per core at the start.
  */
  byLoad: Bucket[];
  /**
  Each project's runs and dry-run tables, most runs first (#236): a large
  suite and a small one mixed in one table look like contention.
  */
  projects: ProjectSummary[];
}

interface ProjectSummary {
  project: string;
  runs: number;
  /**
  Of those, the rows from before projects, named by their folder.
  */
  legacy: number;
  byDepth: Bucket[];
  byLoad: Bucket[];
}

export interface StatsWindow {
  now: Date;
  sinceMs: number;
  /**
  A checkout's folder name: one lane worktree, not its whole clone.
  */
  repo?: string | undefined;
  /**
  A clone, every lane of it (#236): `projectOf` each row.
  */
  project?: string | undefined;
}

function present<T>(values: readonly (T | undefined)[]): T[] {
  return values.filter((value): value is T => value !== undefined);
}

function tally(keys: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) {
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
Did this gate's stryker start from a usable cache?
*/
function isWarm({ cache }: StrykerPart): boolean {
  return cache?.local === 'kept' || cache?.seed === 'used';
}

function coldReason({ cache }: StrykerPart): string {
  if (cache?.why !== undefined) {
    return cache.why;
  }
  const states = `local cache ${cache?.local ?? 'unknown'}, seed ${cache?.seed ?? 'unknown'}`;
  return cache?.seedWhy === undefined ? states : `${states}: ${cache.seedWhy}`;
}

/**
The seed states that mean no seed was tried.
*/
const SEED_NOT_TRIED = ['skipped', 'off'];

/**
 * The cold runs whose seed was never tried, per seed state, with why (#236).
 * A row from before the reason was recorded says so.
 */
function seedNotTried(cold: readonly StrykerPart[]): SeedNotTried[] {
  const caches = present(cold.map((stryker) => stryker.cache));
  return SEED_NOT_TRIED.flatMap((seed) => {
    const reasons = caches
      .filter((cache) => cache.seed === seed)
      .map((cache) => cache.seedWhy ?? 'reason not recorded');
    return reasons.length === 0
      ? []
      : [{ seed, runs: reasons.length, reasons: ranked(reasons) }];
  }).toSorted((left, right) => right.runs - left.runs);
}

/**
`keys` tallied, most common first.
*/
function ranked(keys: readonly string[]): [string, number][] {
  return Object.entries(tally(keys)).toSorted(
    ([, left], [, right]) => right - left,
  );
}

/**
What every row that takes the lock has: its runs, their outcomes, and how
long they queued for the lock and held it.
*/
function lockedRuns(
  rows: readonly (GateRow | LockRow)[],
): Pick<RungSummary, 'runs' | 'outcomes' | 'queuedMs' | 'heldMs'> {
  return {
    runs: rows.length,
    outcomes: tally(rows.map((row) => row.outcome)),
    queuedMs: spreadOf(present(rows.map((row) => row.lock?.queuedMs))),
    heldMs: spreadOf(present(rows.map((row) => row.lock?.heldMs))),
  };
}

function overBudgetSummary(
  mutated: readonly StrykerPart[],
): OverBudgetSummary | undefined {
  const stopped = present(mutated.map((stryker) => stryker.overBudget));
  return stopped.length === 0
    ? undefined
    : {
        runs: stopped.length,
        atRetest: stopped.filter((where) => where === 'retest').length,
      };
}

function rungSummary(rows: readonly GateRow[]): RungSummary {
  const mutated = present(rows.map((row) => row.stryker));
  const cold = mutated.filter((stryker) => !isWarm(stryker));
  const overBudget = overBudgetSummary(mutated);
  return {
    ...lockedRuns(rows),
    dryRunMs: spreadOf(present(rows.map((row) => row.stryker?.dryRunMs))),
    mutatingMs: spreadOf(present(rows.map((row) => row.stryker?.mutatingMs))),
    mutated: mutated.length,
    warm: mutated.length - cold.length,
    coldReasons: ranked(cold.map((stryker) => coldReason(stryker))),
    seedNotTried: seedNotTried(cold),
    timeouts: summarizeTimeouts(mutated),
    work: summarizeWork(rows),
    checked: summarizeChecked(rows),
    ...(overBudget !== undefined && { overBudget }),
  };
}

function shipSummary(rows: readonly ShipRow[]): ShipSummary {
  return {
    runs: rows.length,
    states: tally(rows.map((row) => row.state)),
    pushMs: spreadOf(rows.map((row) => row.pushMs)),
    gateMs: spreadOf(present(rows.map((row) => row.gateMs))),
    ciMs: spreadOf(present(rows.map((row) => row.ciMs))),
  };
}

function lockSummary(rows: readonly LockRow[]): LockSummary {
  return {
    ...lockedRuns(rows),
    commands: ranked(rows.map((row) => row.command)),
  };
}

const DEPTHS = ['0', '1', '2', '3+'] as const;

function depthBucket({ lock }: GateRow): string | undefined {
  if (lock === undefined) {
    return undefined;
  }
  const depth = lock.depthOnArrival;
  return depth >= 3 ? '3+' : String(depth);
}

const LOADS = ['under 0.5 per core', '0.5–1 per core', 'over 1 per core'];

function loadBucket(row: GateRow): string | undefined {
  const machine = row.machine;
  if (machine === undefined || machine.cores <= 0) {
    return undefined;
  }
  const perCore = machine.start.load1 / machine.cores;
  if (perCore < 0.5) {
    return LOADS[0];
  }
  return perCore <= 1 ? LOADS[1] : LOADS[2];
}

function buckets(
  rows: readonly GateRow[],
  names: readonly string[],
  bucketOf: (row: GateRow) => string | undefined,
): Bucket[] {
  return names.map((bucket) => {
    const dryRuns = present(
      rows
        .filter((row) => bucketOf(row) === bucket)
        .map((row) => row.stryker?.dryRunMs),
    );
    return { bucket, runs: dryRuns.length, dryRunMs: spreadOf(dryRuns) };
  });
}

function isGate(row: RunRow): row is GateRow {
  return row.kind === 'gate';
}

/**
Each project among `rows`, most runs first, then by name.
*/
function projectSummaries(
  rows: readonly RunRow[],
  gates: readonly GateRow[],
): ProjectSummary[] {
  const names = [...new Set(rows.map((row) => projectOf(row)))];
  return names
    .map((project) => {
      const own = rows.filter((row) => projectOf(row) === project);
      const ownGates = gates.filter((row) => projectOf(row) === project);
      return {
        project,
        runs: own.length,
        legacy: own.filter((row) => row.project === undefined).length,
        byDepth: buckets(ownGates, DEPTHS, depthBucket),
        byLoad: buckets(ownGates, LOADS, loadBucket),
      };
    })
    .toSorted(
      (left, right) =>
        right.runs - left.runs || left.project.localeCompare(right.project),
    );
}

/**
Is `row` of the project and the folder the window names, if it names them?
*/
function isNamed(row: RunRow, window: StatsWindow): boolean {
  return (
    (window.repo === undefined || row.repo === window.repo) &&
    (window.project === undefined || projectOf(row) === window.project)
  );
}

/**
What the rows inside the window say.
*/
export function summarizeRuns(
  rows: readonly RunRow[],
  window: StatsWindow,
): RunStats {
  const to = window.now.getTime();
  const from = to - window.sinceMs;
  const inWindow = rows.filter((row) => {
    const at = Date.parse(row.startedAt);
    return at >= from && at <= to && isNamed(row, window);
  });
  const gates = inWindow.filter((row) => isGate(row));
  const ships = inWindow.filter((row): row is ShipRow => row.kind === 'ship');
  const locks = inWindow.filter((row): row is LockRow => row.kind === 'lock');
  const rungs: Record<string, RungSummary> = {};
  const rungNames = new Set(gates.map((row) => row.rung));
  for (const rung of rungNames) {
    rungs[rung] = rungSummary(gates.filter((row) => row.rung === rung));
  }
  return {
    from: new Date(from).toISOString(),
    to: window.now.toISOString(),
    rows: inWindow.length,
    rungs,
    ships: shipSummary(ships),
    locks: lockSummary(locks),
    byDepth: buckets(gates, DEPTHS, depthBucket),
    byLoad: buckets(gates, LOADS, loadBucket),
    projects: projectSummaries(inWindow, gates),
  };
}

/**
`ms` as minutes and seconds, or seconds alone under a minute.
*/
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${String(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)}m${String(seconds % 60).padStart(2, '0')}s`;
}

function spreadText(label: string, spread: Spread | undefined): string[] {
  return spread === undefined
    ? []
    : [
        `  ${label}: median ${duration(spread.median)}, p90 ${duration(spread.p90)}`,
      ];
}

function countsText(counts: Record<string, number>): string {
  return Object.entries(counts)
    .map(([key, count]) => `${key} ${String(count)}`)
    .join(', ');
}

function overBudgetLines(overBudget: OverBudgetSummary | undefined): string[] {
  return overBudget === undefined
    ? []
    : [
        `  stryker over its hook budget: ${String(overBudget.runs)} run(s) (${String(overBudget.atRetest)} at the re-test)`,
      ];
}

function rungText(rung: string, summary: RungSummary): string[] {
  return [
    `${rung}: ${String(summary.runs)} run(s) (${countsText(summary.outcomes)})`,
    ...overBudgetLines(summary.overBudget),
    ...checkedLines(summary.checked, duration),
    ...spreadText('queued for the lock', summary.queuedMs),
    ...spreadText('held the lock', summary.heldMs),
    ...spreadText('dry run', summary.dryRunMs),
    ...spreadText('mutating', summary.mutatingMs),
    ...workLines(summary.work),
    ...(summary.mutated === 0
      ? []
      : [
          `  started warm: ${String(summary.warm)} of ${String(summary.mutated)}`,
          ...summary.coldReasons.map(
            ([why, count]) => `    cold ${String(count)}×: ${why}`,
          ),
          ...summary.seedNotTried.map(
            ({ seed, runs, reasons }) =>
              `    seed ${seed} ${String(runs)}×: ${countsText(Object.fromEntries(reasons))}`,
          ),
        ]),
    ...timeoutLines(summary.timeouts, duration),
  ];
}

function bucketText(title: string, rows: readonly Bucket[]): string[] {
  const lines = rows.flatMap(({ bucket, runs, dryRunMs }) =>
    dryRunMs === undefined
      ? []
      : [
          `  ${bucket}: ${String(runs)} run(s), median ${duration(dryRunMs.median)}`,
        ],
  );
  return lines.length === 0 ? [] : [title, ...lines];
}

/**
Each project and its runs, and how many rows predate project identity.
*/
function projectsLine(projects: readonly ProjectSummary[]): string {
  const counts = projects
    .map(({ project, runs }) => `${project} ${String(runs)}`)
    .join(', ');
  const legacy = projects.reduce((total, { legacy }) => total + legacy, 0);
  return legacy === 0
    ? `projects: ${counts}`
    : `projects: ${counts} (${String(legacy)} row(s) predate project identity)`;
}

/**
 * The dry-run tables: one pair for the window with a single project in it,
 * else one per project -- a mix of suites in one table reads as contention.
 * `--json` keeps the mixed pair either way.
 */
function bucketTables(stats: RunStats): string[] {
  if (stats.projects.length <= 1) {
    return [
      ...bucketText('dry run by queue depth on arrival:', stats.byDepth),
      ...bucketText('dry run by load at start:', stats.byLoad),
    ];
  }
  return stats.projects.flatMap(({ project, byDepth, byLoad }) => [
    ...bucketText(`dry run by queue depth on arrival, ${project}:`, byDepth),
    ...bucketText(`dry run by load at start, ${project}:`, byLoad),
  ]);
}

/**
The summary as the lines `guardrails stats` prints.
*/
export function formatStats(stats: RunStats): string {
  if (stats.rows === 0) {
    return `guardrails stats: no gate, ship or lock runs logged from ${stats.from} to ${stats.to}.\n`;
  }
  const { ships, locks } = stats;
  const lines = [
    `guardrails stats: ${String(stats.rows)} run(s) from ${stats.from} to ${stats.to}`,
    projectsLine(stats.projects),
    ...Object.entries(stats.rungs).flatMap(([rung, summary]) =>
      rungText(rung, summary),
    ),
    ...(ships.runs === 0
      ? []
      : [
          `ship: ${String(ships.runs)} run(s) (${countsText(ships.states)})`,
          ...spreadText('push, gate included', ships.pushMs),
          ...spreadText('gate', ships.gateMs),
          ...spreadText('CI', ships.ciMs),
        ]),
    ...(locks.runs === 0
      ? []
      : [
          `lock: ${String(locks.runs)} run(s) (${countsText(locks.outcomes)})`,
          ...spreadText('queued for the lock', locks.queuedMs),
          ...spreadText('held the lock', locks.heldMs),
          `  commands: ${countsText(Object.fromEntries(locks.commands))}`,
        ]),
    ...bucketTables(stats),
  ];
  return `${lines.join('\n')}\n`;
}

/**
`7d`, `24h` or `90m` as milliseconds, or `undefined` for anything else.
*/
export function parseSince(text: string): number | undefined {
  const match = /^(\d+)([dhm])$/.exec(text);
  if (match === null) {
    return undefined;
  }
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 }[
    match[2] as 'd' | 'h' | 'm'
  ];
  return Number(match[1]) * unit;
}
