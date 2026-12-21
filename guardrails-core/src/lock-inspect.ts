/**
`guardrails lock --status [--json]` (#421): one look at the machine-wide
gate lock -- free or held, by whom, for how long against its cap, and how
many wait -- with an exit code a script can branch on.

`guardrails lock-status` predates it and always exits 0; this says the same
things one `key: value` per line, and exits by state.
*/
import path from 'node:path';
import process from 'node:process';

import type { Exec } from './exec.js';
import { type JsonFileResult, readJsonFile } from './json-file.js';
import {
  type AnyHolder,
  holderCommandOf,
  holderIn,
  holderPath,
  isListed,
  type LockCommandHolder,
  lockQueue,
  minutesText,
  parentOf,
} from './lock-holder.js';
import {
  detectLocker,
  isLockBusy,
  listProcesses,
  machineLockPath,
} from './mutation-lock.js';

/**
`free`; `held` by a holder its file names and whose pid is alive;
`held-unattributed` when nothing names a live holder; `no-locker` when this
machine has neither `lockf` nor `flock`, so nothing is serialized.
*/
type LockState = 'free' | 'held' | 'held-unattributed' | 'no-locker';

interface LockInspection {
  lock: string;
  state: LockState;
  waiting: number;
  /**
  What the holder file names, live or stale; absent when it names nothing.
  */
  holder: HolderView | undefined;
}

/**
A holder as the status shows it: what its file says, `repo` by its
basename and `command` as `holderCommandOf` words it, and what `ps` adds.
`group` is the holder's parent, the locker that leads its process group,
for a live holder only.
*/
type HolderView = Pick<LockCommandHolder, 'repo' | 'command' | 'pid'> & {
  capMs: number | undefined;
  isAlive: boolean;
  group: number | undefined;
  heldForMs: number;
};

export interface InspectSeams {
  readJson?: (filePath: string) => JsonFileResult;
  now?: () => number;
  /**
  Whose locker is "ours", left out of the queue. Defaults to this process.
  */
  selfPid?: number;
}

function viewOf(holder: AnyHolder, ps: string, now: number): HolderView {
  const isAlive = isListed(ps, holder.pid);
  const group = isAlive ? parentOf(ps, holder.pid) : undefined;
  return {
    repo: path.basename(holder.repo),
    command: holderCommandOf(holder),
    pid: holder.pid,
    isAlive,
    group,
    heldForMs: now - holder.startedAt,
    capMs: holder.capMs,
  };
}

/**
Look once: probe the lock without queueing, list the processes once, and
read the holder file.
*/
async function inspectLock(
  exec: Exec,
  lockPath: string,
  cwd: string,
  seams: InspectSeams,
): Promise<LockInspection> {
  const locker = await detectLocker(exec);
  if (locker === undefined) {
    return {
      lock: lockPath,
      state: 'no-locker',
      waiting: 0,
      holder: undefined,
    };
  }
  const isBusy = await isLockBusy(exec, locker, lockPath, cwd);
  const ps = await listProcesses(exec);
  const named = holderIn(holderPath(lockPath), seams.readJson ?? readJsonFile);
  const holder =
    named === undefined
      ? undefined
      : viewOf(named, ps, (seams.now ?? Date.now)());
  return {
    lock: lockPath,
    state: stateOf(isBusy, holder?.isAlive === true),
    waiting: lockQueue(ps, lockPath, seams.selfPid ?? process.pid).waiting,
    holder,
  };
}

function stateOf(isBusy: boolean, isNamed: boolean): LockState {
  if (!isBusy) {
    return 'free';
  }
  return isNamed ? 'held' : 'held-unattributed';
}

const EXIT_CODES: Readonly<Record<LockState, number>> = {
  free: 0,
  held: 1,
  'held-unattributed': 3,
  'no-locker': 0,
};

function holderLines(holder: HolderView): string[] {
  const cap =
    holder.capMs === undefined ? '' : ` (cap ${minutesText(holder.capMs)})`;
  return [
    `repo: ${holder.repo}`,
    `command: ${holder.command}`,
    `pid: ${String(holder.pid)} (${holder.isAlive ? 'alive' : 'dead'})`,
    ...(holder.group === undefined ? [] : [`group: ${String(holder.group)}`]),
    `held-for: ${minutesText(holder.heldForMs)}${cap}`,
  ];
}

/**
The holder's lines on a held lock; on a free one, only a mention of the
file it left behind.
*/
function holderPart(inspection: LockInspection): string[] {
  const { holder } = inspection;
  if (holder === undefined) {
    return [];
  }
  return inspection.state === 'free'
    ? [
        `leftover: ${holderPath(inspection.lock)} (pid ${String(holder.pid)}, ` +
          `${holder.isAlive ? 'alive' : 'dead'})`,
      ]
    : holderLines(holder);
}

function inspectionLines(inspection: LockInspection): string[] {
  return [
    `lock: ${inspection.lock}`,
    `state: ${inspection.state}`,
    ...holderPart(inspection),
    `waiting: ${String(inspection.waiting)}`,
  ];
}

/**
What `--status` needs of the CLI.
*/
export interface StatusDependencies {
  exec: Exec;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
}

/**
Print the lock's status, as lines or one JSON object, and exit by state: 0
free (or no locker), 1 held by a named live holder, 3 held by nothing a
holder file names.
*/
export async function lockStatusCommand(
  dependencies: StatusDependencies,
  isJson: boolean,
  seams: InspectSeams = {},
): Promise<number> {
  const lockPath = machineLockPath(dependencies.env ?? process.env);
  const inspection = await inspectLock(
    dependencies.exec,
    lockPath,
    dependencies.cwd,
    seams,
  );
  dependencies.stdout(
    isJson
      ? `${JSON.stringify(inspection)}\n`
      : `${inspectionLines(inspection).join('\n')}\n`,
  );
  return EXIT_CODES[inspection.state];
}
