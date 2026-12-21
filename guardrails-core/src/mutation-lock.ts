/**
The machine-wide mutation lock: held around the stryker run itself, on every
rung that runs it (spec: docs/superpowers/specs/2026-11-01-mutation-lock-design.md).

Concurrent stryker runs are what thrash a machine with several agent
worktrees, so the lock wraps exactly that and nothing else -- not eslint,
not tsc, and not a push that has nothing to mutate. It used to wrap the
whole push gate from the shell hook, which serialized too much there and
nothing at all on the commit rung, where stryker also runs.

The lockers are the OS ones the hook already used -- `lockf` (BSD, macOS)
and `flock` (util-linux) -- so the lock is held on a file descriptor and a
killed holder releases it. Both are told to exit 75 (EX_TEMPFAIL) on a
timeout, which is how a wait that ran out is told apart from a stryker run
that failed.
*/
import { closeSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import type { MutationLockConfig } from './config.js';
import type { Exec, ExecResult } from './exec.js';
import { type HoldCap, heldFor, watchHold } from './hold-cap.js';
import { type JsonFileResult, readJsonFile } from './json-file.js';
import {
  describeHolder,
  holderPath,
  isListed,
  lockQueue,
  readHolder,
} from './lock-holder.js';
import type { Rung } from './verify/analyzer-policy.js';

/**
A locker this machine has, in the order the hook preferred them.
*/
export type Locker = 'lockf' | 'flock';

const LOCKERS: readonly Locker[] = ['lockf', 'flock'];

/**
What a push that gave up waiting says. `ship` classifies on this string, so
it lives here, beside the lock that produces it, and `ship` imports it.
*/
export const LOCK_TIMEOUT_MARKER =
  'guardrails: gave up waiting for the gate lock';

/**
The rule id of a push rung that never got the lock.
*/
export const MUTATION_LOCK_TIMEOUT_RULE = 'guardrails/mutation-lock-timeout';

/**
The exit code both lockers give for a wait that ran out.
*/
export const LOCK_TIMEOUT_EXIT = 75;

/**
Set, to the lock's path, in the environment of a command `guardrails lock`
runs while holding the lock (#201). A gate or a nested `guardrails lock`
that finds its own lock path here already holds it, through its parent,
and must not queue behind itself.
*/
export const LOCK_HELD_VARIABLE = 'GUARDRAILS_GATE_LOCK_HELD';

/**
How one rung waits for the lock, and what a wait that runs out means.
*/
export interface LockWait {
  waitSeconds: number;
  /**
  `defer`: skip mutation testing on this rung -- a later rung re-checks the
  whole branch, so nothing escapes. `block`: fail the gate, because no later
  local rung will.
  */
  onTimeout: 'defer' | 'block';
}

/**
The lock policy per rung. Stop never waits: a busy machine must not hold up
every turn, and a wait there races the hook deadline into "turn not
checked", which is worse than a clean deferral to commit. CI takes no lock --
a runner has no other gates to contend with.
*/
export function waitFor(
  rung: Rung,
  config: MutationLockConfig,
): LockWait | undefined {
  return WAIT_POLICY[rung]?.(config);
}

/**
One entry per rung, `undefined` for the rung that takes no lock. A table
rather than a `switch` with an empty `ci` arm: a `case` that returns nothing
is indistinguishable, to any test, from the fall-off-the-end it would be
without it.
*/
const WAIT_POLICY: Readonly<
  Record<Rung, ((config: MutationLockConfig) => LockWait) | undefined>
> = {
  stop: () => ({ waitSeconds: 0, onTimeout: 'defer' }),
  commit: (config) => ({
    waitSeconds: config.commitWaitSeconds,
    onTimeout: 'defer',
  }),
  push: (config) => ({
    waitSeconds: config.pushWaitSeconds,
    onTimeout: 'block',
  }),
  ci: undefined,
};

/**
`command args` run under `lock`, waiting at most `waitSeconds`.

`lockf -k` keeps the file, which is what keeps waiters on one inode; `-s`
silences lockf's own "already locked" message, since the caller prints its
own. `flock -E 75` makes flock's timeout exit match lockf's default, and
`flock -o` (#421) closes the lock's descriptor before the command runs, as
lockf does: only the locker holds the lock, so a grandchild that escapes a
stopped process group cannot keep it held.
*/
export function lockerArgv(
  locker: Locker,
  lock: string,
  waitSeconds: number,
  command: string,
  args: readonly string[],
): { command: string; args: string[] } {
  const wait = String(waitSeconds);
  const lockArguments =
    locker === 'lockf'
      ? ['-k', '-s', '-t', wait, lock]
      : ['-o', '-w', wait, '-E', String(LOCK_TIMEOUT_EXIT), lock];
  return { command: locker, args: [...lockArguments, command, ...args] };
}

/**
Which locker this machine has, or `undefined` for neither. Asked through
`sh -c 'command -v …'`, as the hook asked, so the answer is the PATH a
spawned locker will actually resolve against.
*/
export async function detectLocker(exec: Exec): Promise<Locker | undefined> {
  for (const locker of LOCKERS) {
    // Sequential on purpose: the first one present wins, as in the hook.
    const result = await exec('sh', ['-c', `command -v ${locker}`]);
    if (result.code === 0 && result.spawnFailed !== true) {
      return locker;
    }
  }
  return undefined;
}

/**
Where the lock lives, and how long each rung waits for it.
*/
export interface MutationLock {
  /**
  Local verify uses the CI analyzer profile with the push lock policy.
  */
  waitAs?: 'push';
  path: string;
  config: MutationLockConfig;
}

/**
How a run that asked for the lock fared with it (#176), epoch
milliseconds: asked at `queuedAt`, done with it (or given up) at
`releasedAt`. Who held it and how many waited are from the first look,
taken only when the lock was busy.
*/
export interface LockTiming {
  queuedAt: number;
  releasedAt: number;
  holderOnArrival?: string;
  depthOnArrival: number;
}

/**
What became of a run offered to `runUnderLock`. `timing` is present
whenever the lock was asked for, and absent on every bare run.
*/
export type LockedRun =
  | HoldCappedRun
  | { kind: 'ran'; result: ExecResult; timing?: LockTiming }
  /**
  The lock stayed busy on a rung that defers: nothing ran.
  */
  | { kind: 'deferred'; holding: string; timing?: LockTiming }
  /**
  The lock stayed busy on a rung that blocks: nothing ran. Carries the lock, so
  the report that names it never has to guess whether there was one.
  */
  | {
      kind: 'timed-out';
      lock: MutationLock;
      holding: string;
      timing?: LockTiming;
    };

/**
The run held the lock past its cap, and its process group was stopped
(#421). Its result is whatever the stop left -- `timedOut`, with stryker's
exit, the locker's, or a SIGKILL -- and says nothing about the mutants: the
run did not finish. `heldMs` is how long it held the lock.
*/
export interface HoldCappedRun {
  kind: 'hold-capped';
  result: ExecResult;
  cap: HoldCap;
  heldMs: number;
  timing: LockTiming;
}

/**
The hold cap of a run that takes `lock`, waiting by `rung`'s policy (#421),
or `undefined` for none.
*/
export type HoldCapReader = (
  lock: MutationLock,
  rung: Rung,
) => Promise<HoldCap | undefined>;

export interface LockedRunOptions {
  exec: Exec;
  rung: Rung;
  /**
  `undefined` means no lock is configured: the command runs bare.
  */
  lock: MutationLock | undefined;
  command: string;
  args: string[];
  cwd: string;
  /**
  Where the lock's own lines go: waiting, unserialized, …
  */
  progress: (line: string) => void;
  /**
  Seam for the lock-file check. Defaults to opening it for append.
  */
  canOpenLock?: (lockPath: string) => boolean;
  /**
  What the command runs with once it HOLDS the lock, in place of `args`, and
  the environment it gets then. Every bare path -- no locker, an unusable lock,
  ci -- keeps `args` and the inherited environment, so whatever these add (the
  progress plugin that writes the holder file) speaks only for the holder.
  */
  locked?: { args: string[]; env: NodeJS.ProcessEnv };
  /**
  Seams for looking at who holds the lock while this run waits.
  */
  watch?: LockWatchSeams;
  /**
  The clock `timing` is read from. Defaults to `Date.now`.
  */
  clock?: () => number;
  /**
  Where `LOCK_HELD_VARIABLE` is read from. Defaults to `process.env`.
  */
  environment?: Readonly<Record<string, string | undefined>>;
  /**
  How long the run may take from now, its wait for the lock included (#317):
  the hook gate's mutation budget. The command is stopped once it runs out,
  and its result says `timedOut`; the wait is cut to it. No budget, no limit.
  */
  timeoutMs?: number | undefined;
  /**
  How long the run may hold the lock once it has it (#421), asked only of a
  run that takes the lock. The run is stopped at it, as `hold-capped`. No
  reader, or no cap, no limit; a run under a `guardrails lock` that holds
  the lock already has that run's cap.
  */
  holdCap?: HoldCapReader;
}

export interface LockWatchSeams {
  /**
  Reads the holder file. Defaults to `readJsonFile`.
  */
  readJson?: (filePath: string) => JsonFileResult;
  now?: () => number;
  /**
  Whose locker is "ours". Defaults to this process.
  */
  selfPid?: number;
  /**
  Calls `tick` every `milliseconds` until the returned function is called.
  */
  every?: (milliseconds: number, tick: () => void) => () => void;
}

/**
What a look at the lock found.
*/
export interface LockSighting {
  /**
  A clause naming the holder and its progress, or `another checkout holds it`.
  */
  holding: string;
  /**
  Runs waiting besides the holder and this process's own.
  */
  waiting: number;
  /**
  This process's own run holds the lock now.
  */
  isHeldBySelf: boolean;
}

const STILL_WAITING_INTERVAL_MS = 60_000;

/**
Who the wait in progress is waiting on, or `undefined` when none is.
*/
const pendingWait = new Map<'holding', string>();

/**
Who this process's mutation-lock wait is waiting on, while one is pending.
Read by the hook deadline, so a gate abandoned mid-wait can say it was
queued rather than slow. One gate per process, so one wait at a time.
*/
export function lockWaitInProgress(): string | undefined {
  return pendingWait.get('holding');
}

/**
Look once at who holds `lockPath` and who queues for it: `ps` for the queue
(see `lockQueue`), the holder file for who and how far. A holder whose pid
`ps` no longer lists is stale -- a killed holder leaves its file behind --
and reads as `another checkout`, as does a gate too old to write one.
*/
export async function lookAtLock(
  exec: Exec,
  lockPath: string,
  seams: LockWatchSeams = {},
): Promise<LockSighting> {
  const ps = await listProcesses(exec);
  const holder = readHolder(
    holderPath(lockPath),
    seams.readJson ?? readJsonFile,
    (pid) => isListed(ps, pid),
  );
  const now = seams.now ?? Date.now;
  return {
    holding:
      holder === undefined
        ? 'another checkout holds it'
        : describeHolder(holder, now()),
    ...lockQueue(ps, lockPath, seams.selfPid ?? process.pid),
  };
}

/**
Every process on the machine as `pid ppid command` lines, for `lockQueue`
and the holder's liveness; empty when `ps` fails.
*/
export async function listProcesses(exec: Exec): Promise<string> {
  const listed = await exec('ps', ['-Ao', 'pid=,ppid=,command=']);
  return listed.code === 0 ? listed.stdout : '';
}

/**
`; 2 others waiting`, `; 1 other waiting`, or nothing when nobody else waits.
*/
function queueClause(waiting: number): string {
  if (waiting === 0) {
    return '';
  }
  return `; ${String(waiting)} ${waiting === 1 ? 'other' : 'others'} waiting`;
}

/**
`setInterval` that never keeps the process alive on its own.
*/
export function everyInterval(
  milliseconds: number,
  tick: () => void,
): () => void {
  const timer = setInterval(tick, milliseconds);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

/**
Run `command` under the mutation lock as the rung's policy says, or report
why it did not run.

Every path that cannot take the lock -- no locker on the machine, a lock
file that cannot be opened -- RUNS the command unserialized and says so. A
broken lock must never read as a failed or blocked mutation run: that would
turn a machine-setup problem into a code violation an agent tries to fix.

KNOWN LIMIT: a locked command that itself exits 75 reads as a timeout.
Stryker does not use 75; the holder file (see the spec) is what will tell
the two apart for certain.
*/
export async function runUnderLock(
  options: LockedRunOptions,
): Promise<LockedRun> {
  const { exec, command, args, cwd, progress, lock } = options;
  const budget = budgetOf(options);
  const runBare = async (): Promise<LockedRun> => ({
    kind: 'ran',
    result: await exec(command, args, { cwd, ...budget }),
  });
  if (lock === undefined) {
    return runBare();
  }
  const wait = waitFor(lock.waitAs ?? options.rung, lock.config);
  if (wait === undefined) {
    return runBare();
  }
  // In whole seconds, as both lockers take it: a wait the budget cannot hold
  // ends before the budget does, as a deferral.
  const waitSeconds = Math.min(
    wait.waitSeconds,
    Math.floor((options.timeoutMs ?? Infinity) / 1000),
  );
  const lockPath = lock.path;
  if (isHeldByParent(options, lockPath)) {
    return runAsHolder(options, lock);
  }
  const locker = await detectLocker(exec);
  if (locker === undefined) {
    progress(NO_LOCKER_NOTE);
    return runBare();
  }
  const canOpen = options.canOpenLock ?? canOpenForAppend;
  if (!canOpen(lockPath)) {
    progress(unusableLockNote(lockPath));
    return runBare();
  }
  const clock = options.clock ?? Date.now;
  const queuedAt = clock();
  // Both lockers are silent while they wait, and a quiet half hour looks like
  // a hang -- so ask once without waiting, and say so before the real wait.
  const isBusy = await isLockBusy(exec, locker, lockPath, cwd);
  const look = (): Promise<LockSighting> =>
    lookAtLock(exec, lockPath, options.watch);
  if (isBusy && waitSeconds === 0) {
    const sighting = await look();
    return {
      kind: 'deferred',
      holding: sighting.holding,
      timing: { queuedAt, releasedAt: clock(), ...arrival(sighting) },
    };
  }
  const watches = await watchesOf(options, lock, {
    isBusy,
    waitSeconds,
    look,
    since: queuedAt,
    clock,
  });
  const holding = options.locked;
  const run = lockerArgv(
    locker,
    lockPath,
    waitSeconds,
    command,
    holding?.args ?? args,
  );
  let result: ExecResult;
  try {
    result = await exec(run.command, run.args, {
      cwd,
      processGroup: true,
      stopGraceSeconds: lock.config.stopGraceSeconds,
      ...(holding !== undefined && { env: holding.env }),
      ...budget,
      abort: watches.hold.signal,
    });
  } finally {
    watches.stop();
  }
  if (isMissingCommand(result, command)) {
    // The locker started but its command did not exist. Re-asked bare so the
    // spawn failure is a real one -- that is what `runVerify`'s tracker reads
    // to report `guardrails/analyzer-missing`, the only honest verdict here.
    return runBare();
  }
  const releasedAt = clock();
  return settleLockedRun({
    result,
    timing: { queuedAt, releasedAt, ...arrival(watches.first) },
    wait,
    lock,
    look,
    capped: watches.hold.capped(releasedAt),
  });
}

/**
The watches of a run about to ask the locker for `lock`: the hold's (#421),
and on a busy lock the wait's, which says who holds it each minute. A free
lock is taken at once. A busy one is taken when the wait's watch first sees
our own locker holding it: up to a minute late, which only lengthens the
cap, and never if `ps` cannot say, which leaves the run uncapped.
*/
async function watchesOf(
  options: LockedRunOptions,
  lock: MutationLock,
  turn: {
    isBusy: boolean;
    waitSeconds: number;
    look: () => Promise<LockSighting>;
    since: number;
    clock: () => number;
  },
): Promise<{ hold: HoldWatch; first?: LockSighting; stop: () => void }> {
  const hold = await holdWatchOf(options, lock, turn);
  if (!turn.isBusy) {
    hold.taken();
    return { hold, stop: hold.stop };
  }
  const waiting = await watchTheWait(
    turn.look,
    turn.waitSeconds,
    options.progress,
    options.watch,
    'mutation lock',
    hold.taken,
  );
  return {
    hold,
    first: waiting.first,
    stop: () => {
      waiting.stop();
      hold.stop();
    },
  };
}

/**
A run's hold watch (#421), started as it asks for the lock.
*/
interface HoldWatch {
  /**
  Aborted once the run has held the lock for its cap.
  */
  signal: AbortSignal;
  /**
  The lock is the run's from now: called once, when it is first seen so.
  */
  taken: () => void;
  stop: () => void;
  /**
  The cap of a run the watch stopped, and how long it held the lock up to
  `releasedAt`; `undefined` for a run it did not stop.
  */
  capped: (
    releasedAt: number,
  ) => Pick<HoldCappedRun, 'cap' | 'heldMs'> | undefined;
}

/**
The hold watch of a run that asks for `lock` at `since`: its cap read, by
the lock's own rung policy, and the watch started. No cap, no watch.

LINUX: the stop is one SIGINT to the run's process group, then a SIGKILL
after `stopGraceSeconds`. `lockf` ignores the SIGINT and holds the lock
until its command exits; util-linux `flock` may not (unmeasured: no flock on
the machine this was written on), and so may free the lock while stryker,
inside its grace, still writes the partial report a stop leaves. That is
safe here: a `hold-capped` run's report is never read for a verdict, and
the incremental cache it writes keeps the unsettled-timeouts marker for the
next run to scrub (#317).
*/
async function holdWatchOf(
  options: LockedRunOptions,
  lock: MutationLock,
  { since, clock }: { since: number; clock: () => number },
): Promise<HoldWatch> {
  const hold = { since, clock };
  const cap = await options.holdCap?.(lock, lock.waitAs ?? options.rung);
  const stopping = new AbortController();
  let stoppedAt: HoldCap | undefined;
  let takenAt: number | undefined;
  const acquiredAt = (): number | undefined => takenAt;
  const stop =
    cap === undefined
      ? noOp
      : watchHold({
          ...hold,
          capMs: cap.ms,
          acquiredAt,
          onExpire: () => {
            stoppedAt = cap;
            stopping.abort();
          },
          every: options.watch?.every ?? everyInterval,
        });
  return {
    signal: stopping.signal,
    taken: () => {
      takenAt = hold.clock();
    },
    stop,
    capped: (releasedAt) =>
      stoppedAt === undefined
        ? undefined
        : {
            cap: stoppedAt,
            heldMs: heldFor({ ...hold, acquiredAt, clock: () => releasedAt }),
          },
  };
}

function noOp(): void {
  // Nothing watched, nothing to stop; nobody to tell.
}

/**
What a run that went through the locker came to: it ran, its hold watch
stopped it at its cap (#421), whatever it exited, or the locker gave up
waiting and the rung's policy says whether that defers or blocks.
*/
async function settleLockedRun(settled: {
  result: ExecResult;
  timing: LockTiming;
  wait: LockWait;
  lock: MutationLock;
  look: () => Promise<LockSighting>;
  capped: Pick<HoldCappedRun, 'cap' | 'heldMs'> | undefined;
}): Promise<LockedRun> {
  const { result, timing, wait, lock, look, capped } = settled;
  if (capped !== undefined) {
    return { kind: 'hold-capped', result, ...capped, timing };
  }
  if (result.code !== LOCK_TIMEOUT_EXIT) {
    return { kind: 'ran', result, timing };
  }
  const { holding } = await look();
  return wait.onTimeout === 'defer'
    ? { kind: 'deferred', holding, timing }
    : { kind: 'timed-out', lock, holding, timing };
}

/**
The arrival fields of a `LockTiming`, from the first look at the lock when
there was one.
*/
function arrival(
  sighting: LockSighting | undefined,
): Pick<LockTiming, 'depthOnArrival' | 'holderOnArrival'> {
  return sighting === undefined
    ? { depthOnArrival: 0 }
    : { holderOnArrival: sighting.holding, depthOnArrival: sighting.waiting };
}

/**
The run's budget as `Exec` takes it: no `timeoutMs` key at all without one.
*/
function budgetOf(options: LockedRunOptions): { timeoutMs?: number } {
  const { timeoutMs } = options;
  return timeoutMs === undefined ? {} : { timeoutMs };
}

/**
Is the lock busy? Asked by taking it for as long as `true` runs, so the ask
never queues.
*/
export async function isLockBusy(
  exec: Exec,
  locker: Locker,
  lockPath: string,
  cwd: string,
): Promise<boolean> {
  const probe = lockerArgv(locker, lockPath, 0, 'true', []);
  const probed = await exec(probe.command, probe.args, { cwd });
  return probed.code === LOCK_TIMEOUT_EXIT;
}

/**
Does the `guardrails lock` this runs under already hold `lockPath`?
*/
function isHeldByParent(options: LockedRunOptions, lockPath: string): boolean {
  const environment = options.environment ?? process.env;
  return environment[LOCK_HELD_VARIABLE] === lockPath;
}

/**
Run the command as the lock's holder, without asking the locker: the
`guardrails lock` this runs under holds the lock already, and a wait for it
would queue behind its own parent until it timed out.
*/
async function runAsHolder(
  options: LockedRunOptions,
  lock: MutationLock,
): Promise<LockedRun> {
  const holding = options.locked;
  options.progress(
    `guardrails: this run already holds the mutation lock (${lock.path}), ` +
      'through the guardrails lock it runs under — mutation testing runs ' +
      'without queueing for it.',
  );
  return {
    kind: 'ran',
    result: await options.exec(options.command, holding?.args ?? options.args, {
      cwd: options.cwd,
      processGroup: true,
      stopGraceSeconds: lock.config.stopGraceSeconds,
      ...(holding !== undefined && { env: holding.env }),
      ...budgetOf(options),
    }),
  };
}

/**
Say who holds the lock before a real wait, then again each minute until our
own run holds it or the wait settles: both lockers are silent while they
wait, and a quiet half hour reads as a hang. Returns the first look and the
stop function.
*/
export async function watchTheWait(
  look: () => Promise<LockSighting>,
  waitSeconds: number,
  progress: (line: string) => void,
  seams: LockWatchSeams = {},
  /**
  What the lines call the lock: the gate's wait is for its mutation run.
  */
  label = 'mutation lock',
  /**
  Called once our own run is first seen holding the lock.
  */
  onHeld: () => void = noOp,
): Promise<{ first: LockSighting; stop: () => void }> {
  const first = await look();
  pendingWait.set('holding', first.holding);
  progress(
    `guardrails: waiting for the ${label} (up to ${String(waitSeconds)}s): ` +
      `${first.holding}${queueClause(first.waiting)}.`,
  );
  let isWatching = true;
  const stop = (seams.every ?? everyInterval)(STILL_WAITING_INTERVAL_MS, () => {
    void look().then((sighting) => {
      if (!isWatching) {
        return;
      }
      if (sighting.isHeldBySelf) {
        isWatching = false;
        pendingWait.clear();
        stop();
        onHeld();
        return;
      }
      pendingWait.set('holding', sighting.holding);
      progress(
        `guardrails: still waiting for the ${label}: ` +
          `${sighting.holding}${queueClause(sighting.waiting)}.`,
      );
    });
  });
  return {
    first,
    stop: () => {
      isWatching = false;
      pendingWait.clear();
      stop();
    },
  };
}

const NO_LOCKER_NOTE =
  'guardrails: no lockf or flock on this machine — mutation testing runs ' +
  'unserialized. Install util-linux (flock) to serialize it.';

function unusableLockNote(lockPath: string): string {
  return (
    `guardrails: could not open the mutation lock at ${lockPath} — running ` +
    `unserialized. Set GUARDRAILS_GATE_LOCK to a writable path.`
  );
}

export function canOpenForAppend(lockPath: string): boolean {
  try {
    closeSync(openSync(lockPath, 'a'));
  } catch {
    return false;
  }
  return true;
}

/**
Did the locker fail to START its command? Measured: `lockf` exits 1 with
`lockf: <command>: No such file or directory`; `flock` reports
`failed to execute <command>`. Both are stderr the locker wrote before the
command existed, so a command's own output cannot produce either.
*/
function isMissingCommand(result: ExecResult, command: string): boolean {
  return (
    result.code !== 0 &&
    (result.stderr.includes(`: ${command}: No such file or directory`) ||
      result.stderr.includes(`failed to execute ${command}`))
  );
}

/**
The lock this machine's gates share: `GUARDRAILS_GATE_LOCK`, or one file in
the home directory. An env var rather than a config key on purpose -- which
lock to share is a fact about the machine, and a per-repo path would split
the one queue the lock exists for.
*/
export function machineLock(
  config: MutationLockConfig,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): MutationLock {
  return { path: machineLockPath(environment), config };
}

/**
The machine's lock path: `GUARDRAILS_GATE_LOCK`, or the home directory's.
*/
export function machineLockPath(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const configured = environment.GUARDRAILS_GATE_LOCK;
  return configured === undefined || configured === ''
    ? path.join(homedir(), '.guardrails-gate.lock')
    : configured;
}

/**
`guardrails lock-status`: whether this machine's mutation lock is free, and
if not, who holds it and how many wait -- one look, as lines to print. The
probe takes the lock for as long as `true` runs, so it never queues.
*/
export async function lockStatus(
  exec: Exec,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  const lockPath = machineLockPath(environment);
  const locker = await detectLocker(exec);
  if (locker === undefined) {
    return [NO_LOCKER_NOTE];
  }
  if (!(await isLockBusy(exec, locker, lockPath, process.cwd()))) {
    return [`guardrails: the mutation lock is free (${lockPath}).`];
  }
  const sighting = await lookAtLock(exec, lockPath);
  return [
    `guardrails: the mutation lock is busy: ` +
      `${sighting.holding}${queueClause(sighting.waiting)}.`,
    'guardrails: run this once for an estimate; do not poll it. A waiting ' +
      'gate prints who holds the lock itself, once a minute.',
  ];
}
