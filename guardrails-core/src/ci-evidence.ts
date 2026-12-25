/**
What CI says about a commit: its checks, its commit statuses and its
workflow runs, read together through REST.

A look is whole or it is a refusal. A row that cannot be read, or a page
that is missing, may be the one that failed, so neither is ever dropped.
*/

import {
  type Answer,
  type GitHub,
  readCounted,
  readRows,
  REPOSITORY_API,
} from './github-rest.js';
import { isRecord } from './is-record.js';

type Outcome = 'pass' | 'skipping' | 'fail' | 'cancel' | 'pending';

/**
One check, or one commit status, with the name of the workflow whose run it
is part of: `''` when no workflow ran it.
*/
interface Check {
  // fallow-ignore-next-line code-duplication
  name: string;
  outcome: Outcome;
  workflow: string;
}

/**
One workflow run: its workflow, its conclusion (`''` while it has none), the
event that started it, its id, which grows with each run, whether it is
still going, and which attempt it is on. A re-run keeps the id and bumps the
attempt.
*/
export interface Run {
  name: string;
  outcome: string;
  event: string;
  id: number;
  status: string;
  attempt: number;
}

export interface Listing {
  checks: readonly Check[];
  runs: readonly Run[];
}

/**
The repository's workflows by id. A run's own name is not its workflow's
when the workflow sets `run-name`.
*/
type WorkflowNames = ReadonlyMap<number, string>;

const CONCLUSIONS: ReadonlyMap<unknown, Outcome> = new Map([
  ['success', 'pass'],
  ['skipped', 'skipping'],
  ['neutral', 'skipping'],
  ['cancelled', 'cancel'],
]);

/**
A finished check that did not pass, was not skipped and was not cancelled
failed, whatever word GitHub has for it.
*/
function outcomeOf(status: string, conclusion: unknown): Outcome {
  return status === 'completed'
    ? (CONCLUSIONS.get(conclusion) ?? 'fail')
    : 'pending';
}

const STATES: ReadonlyMap<string, Outcome> = new Map([
  ['success', 'pass'],
  ['pending', 'pending'],
]);

/**
A run, with the check suite its jobs' checks are in and its workflow's id.
*/
interface SuiteRun extends Run {
  suite: number;
  workflowId: number;
}

function runOf(row: unknown, names: WorkflowNames): SuiteRun | undefined {
  if (!isRecord(row)) {
    return undefined;
  }
  const {
    id,
    event,
    status,
    conclusion,
    path,
    run_attempt: attempt,
    check_suite_id: suite,
    workflow_id: workflowId,
  } = row;
  return typeof id === 'number' &&
    typeof event === 'string' &&
    typeof status === 'string' &&
    typeof path === 'string' &&
    typeof attempt === 'number' &&
    typeof suite === 'number' &&
    typeof workflowId === 'number'
    ? {
        id,
        event,
        status,
        attempt,
        suite,
        workflowId,
        name: names.get(workflowId) ?? path,
        outcome: typeof conclusion === 'string' ? conclusion : '',
      }
    : undefined;
}

/**
A check as listed, with what tells it from another of its name.
*/
interface ListedCheck {
  id: number;
  name: string;
  outcome: Outcome;
  suite: number | undefined;
  app: number | undefined;
}

function idIn(value: unknown): number | undefined {
  return isRecord(value) && typeof value.id === 'number' ? value.id : undefined;
}

function checkOf(row: unknown): ListedCheck | undefined {
  if (!isRecord(row)) {
    return undefined;
  }
  const { id, name, status, conclusion, check_suite: suite, app } = row;
  return typeof id === 'number' &&
    typeof name === 'string' &&
    typeof status === 'string'
    ? {
        id,
        name,
        outcome: outcomeOf(status, conclusion),
        suite: idIn(suite),
        app: idIn(app),
      }
    : undefined;
}

function statusOf(row: unknown): Check | undefined {
  return isRecord(row) &&
    typeof row.context === 'string' &&
    typeof row.state === 'string'
    ? {
        name: row.context,
        outcome: STATES.get(row.state) ?? 'fail',
        workflow: '',
      }
    : undefined;
}

/**
The rows of a counted listing, each read by `read`; a refusal when one
cannot be.
*/
async function rowsOf<Row>(
  github: GitHub,
  path: string,
  key: string,
  read: (row: unknown) => Row | undefined,
): Promise<Answer<Row[]>> {
  return readRows(
    await readCounted(github, path, key),
    path,
    read,
    `GitHub listed one of the ${key} in a shape ship cannot read`,
  );
}

/**
The rows with the highest id of each `key`, in listed order.
*/
function latestBy<Row extends { id: number }>(
  rows: readonly Row[],
  key: (row: Row) => string,
): Row[] {
  const latest = new Map<string, number>();
  for (const row of rows) {
    const known = latest.get(key(row)) ?? 0;
    latest.set(key(row), Math.max(known, row.id));
  }
  return rows.filter((row) => latest.get(key(row)) === row.id);
}

/**
The checks that say how the commit went. A check in a workflow run counts
when its run is the latest of its workflow and event (#199); any other, when
it is its app's latest of that name.
*/
function checksOf(
  listed: readonly ListedCheck[],
  runs: readonly SuiteRun[],
  latest: readonly SuiteRun[],
): Check[] {
  // A check outside every suite has none, and so is in neither of these.
  const suites = new Set<number | undefined>(runs.map((run) => run.suite));
  const current = new Map<number | undefined, string>(
    latest.map((run) => [run.suite, run.name]),
  );
  const outside = latestBy(
    listed.filter((check) => !suites.has(check.suite)),
    (check) => `${String(check.app)}\n${check.name}`,
  );
  const inRuns = listed.filter((check) => current.has(check.suite));
  return [...inRuns, ...outside].map(({ name, outcome, suite }) => ({
    name,
    outcome,
    workflow: current.get(suite) ?? '',
  }));
}

/**
The latest run of each workflow and event on the commit, in listed order
(#199). A re-triggered workflow leaves its older run on the commit, and the
newer run is the one that says how the workflow went.
*/
function latestRuns(runs: readonly SuiteRun[]): SuiteRun[] {
  return latestBy(runs, (run) => `${String(run.workflowId)}\n${run.event}`);
}

function allRuns(
  github: GitHub,
  sha: string,
  names: WorkflowNames,
): Promise<Answer<SuiteRun[]>> {
  return rowsOf(
    github,
    `${REPOSITORY_API}/actions/runs?head_sha=${sha}`,
    'workflow_runs',
    (row) => runOf(row, names),
  );
}

export async function readRuns(
  github: GitHub,
  sha: string,
  names: WorkflowNames,
): Promise<Answer<Run[]>> {
  const runs = await allRuns(github, sha, names);
  return 'refusal' in runs ? runs : { value: latestRuns(runs.value) };
}

/**
One look at the commit. The runs are read last: a run that started while the
checks were being read is then seen, still going, and not missed.
*/
export async function readEvidence(
  github: GitHub,
  sha: string,
  names: WorkflowNames,
): Promise<Answer<Listing>> {
  const commit = `${REPOSITORY_API}/commits/${sha}`;
  const checks = await rowsOf(
    github,
    `${commit}/check-runs`,
    'check_runs',
    checkOf,
  );
  if ('refusal' in checks) {
    return checks;
  }
  const statuses = await rowsOf(
    github,
    `${commit}/status`,
    'statuses',
    statusOf,
  );
  if ('refusal' in statuses) {
    return statuses;
  }
  const runs = await allRuns(github, sha, names);
  if ('refusal' in runs) {
    return runs;
  }
  const latest = latestRuns(runs.value);
  return {
    value: {
      checks: [
        ...checksOf(checks.value, runs.value, latest),
        ...statuses.value,
      ],
      runs: latest,
    },
  };
}

/**
The repository's active workflows, by id.
*/
export async function readWorkflowNames(
  github: GitHub,
): Promise<Answer<WorkflowNames>> {
  const rows = await rowsOf(
    github,
    `${REPOSITORY_API}/actions/workflows`,
    'workflows',
    (row) =>
      isRecord(row) &&
      typeof row.id === 'number' &&
      typeof row.name === 'string' &&
      typeof row.state === 'string'
        ? { id: row.id, name: row.name, isActive: row.state === 'active' }
        : undefined,
  );
  return 'refusal' in rows
    ? rows
    : {
        value: new Map(
          rows.value
            .filter((workflow) => workflow.isActive)
            .map((workflow) => [workflow.id, workflow.name]),
        ),
      };
}
