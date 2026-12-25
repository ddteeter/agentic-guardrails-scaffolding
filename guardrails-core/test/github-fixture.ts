/**
A stand-in for GitHub's REST API behind `gh api --include`. A test names an
answer by what it is of (`'GitHub checks'`) and writes its rows short; what
the code reads is the shape GitHub sends.
*/

import type { ExecResult } from '../src/exec.js';
import { isRecord } from '../src/is-record.js';

export type Answers = Record<string, ExecResult | ExecResult[]>;

const API = 'gh api --include repos/{owner}/{repo}';

/**
Which answer each call reads, the first that matches.
*/
const CALLS: readonly [RegExp, string][] = [
  [/^\/pulls --method POST /, 'GitHub new pull'],
  [/^\/pulls\?state=open&/, 'GitHub open pulls'],
  [/^\/pulls\?state=closed&/, 'GitHub closed pulls'],
  [/^\/commits\/\w+\/check-runs\?/, 'GitHub checks'],
  [/^\/commits\/\w+\/status\?/, 'GitHub statuses'],
  [/^\/actions\/runs\?/, 'GitHub runs'],
  [/^\/actions\/workflows\?/, 'GitHub workflows'],
  [/^\/rules\/branches\//, 'GitHub rules'],
  [/^\/branches\//, 'GitHub branch'],
];

/**
The workflows of the repository, each with its place as its id.
*/
const WORKFLOWS = [
  'CI',
  'Docs',
  'Review',
  'E2E',
  'Mutation',
  'Deploy',
  'Protected paths',
  'Dependabot PR',
];

function workflowId(name: unknown): number {
  const index = WORKFLOWS.indexOf(String(name));
  if (index === -1) {
    throw new Error(`the GitHub stand-in has no workflow ${String(name)}`);
  }
  return index + 1;
}

const CONCLUSIONS: Record<string, string> = {
  pass: 'success',
  skipping: 'skipped',
  fail: 'failure',
  cancel: 'cancelled',
};

function checkRow(row: unknown, index: number): unknown {
  if (!isRecord(row)) {
    return row;
  }
  const { name, bucket, workflow } = row;
  const isInRun = typeof workflow === 'string' && workflow !== '';
  return {
    id: index + 1,
    name,
    ...(bucket !== undefined && {
      status: bucket === 'pending' ? 'in_progress' : 'completed',
    }),
    conclusion: CONCLUSIONS[String(bucket)] ?? null,
    app: { id: 1 },
    // The suite of a workflow's run, which `runRow` gives it too.
    check_suite: isInRun ? { id: 100 + workflowId(workflow) } : null,
  };
}

function runRow(row: unknown): unknown {
  if (!isRecord(row)) {
    return row;
  }
  const { workflowName, conclusion, event, databaseId, status, attempt } = row;
  const id = workflowId(workflowName);
  return {
    id: databaseId,
    // A run's own name is its title, never what ship should call it.
    name: `Run of ${String(workflowName)}`,
    event,
    status,
    conclusion: conclusion === '' ? null : conclusion,
    path: `.github/workflows/${String(workflowName)}.yml`,
    run_attempt: attempt,
    check_suite_id: 100 + id,
    workflow_id: id,
  };
}

export function pullRow(row: unknown): unknown {
  return isRecord(row)
    ? {
        number: row.number,
        html_url: row.url,
        base: { ref: row.base ?? 'main' },
        merged_at: row.isMerged === true ? '2026-10-12T12:00:00Z' : null,
      }
    : row;
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

function counted(name: string, list: unknown[]): Record<string, unknown> {
  return { total_count: list.length, [name]: list };
}

/**
The answers whose short form is a list of check names, one a line.
*/
const PROTECTIONS: Record<string, (contexts: string[]) => unknown> = {
  'GitHub rules': (contexts) => [
    { type: 'deletion' },
    {
      type: 'required_status_checks',
      parameters: {
        required_status_checks: contexts.map((context) => ({ context })),
      },
    },
  ],
  'GitHub branch': (contexts) => ({
    protection: { required_status_checks: { contexts } },
  }),
};

/**
The answers that are not a list of pull requests, by their rows.
*/
const LISTINGS: Record<string, (rows: unknown[]) => unknown> = {
  'GitHub new pull': ([row]) => pullRow(row),
  'GitHub checks': (rows) =>
    counted(
      'check_runs',
      rows.map((row, index) => checkRow(row, index)),
    ),
  'GitHub statuses': (rows) => counted('statuses', rows),
  'GitHub runs': (rows) =>
    counted(
      'workflow_runs',
      rows.map((row) => runRow(row)),
    ),
  'GitHub workflows': (rows) =>
    counted(
      'workflows',
      rows.map((name) => ({ id: workflowId(name), name, state: 'active' })),
    ),
};

function pullRows(rows: unknown[]): unknown[] {
  return rows.map((row) => pullRow(row));
}

/**
The body of an answer whose short form is `text`.
*/
function bodyOf(key: string, text: string): unknown {
  const protection = PROTECTIONS[key];
  if (protection !== undefined) {
    // JSON is written out in full, for a shape the short form cannot say.
    return /^[[{]/.test(text) ? JSON.parse(text) : protection(lines(text));
  }
  const parsed: unknown = JSON.parse(text);
  const listing = LISTINGS[key] ?? pullRows;
  return listing(Array.isArray(parsed) ? parsed : [parsed]);
}

const DEFAULTS: Record<string, string> = {
  'GitHub new pull': JSON.stringify({
    number: 42,
    url: 'https://github.com/o/r/pull/42',
  }),
  'GitHub workflows': JSON.stringify(WORKFLOWS),
  'GitHub rules': '',
  'GitHub branch': '',
};

/**
What `gh api --include` prints: the head, a blank line, the body.
*/
export function included(
  body: string,
  {
    status = 200,
    headers = {},
  }: { status?: number; headers?: Record<string, string> } = {},
): string {
  const head = Object.entries({
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  }).map(([name, value]) => `${name}: ${value}`);
  return [`HTTP/2.0 ${String(status)} Said`, ...head, '', body].join('\n');
}

function dressed(key: string, result: ExecResult): ExecResult {
  if (result.code !== 0) {
    // gh names the status it was refused with; without one, none came back.
    const status = /HTTP (\d{3})/.exec(result.stderr)?.[1];
    return {
      ...result,
      stdout:
        status === undefined ? '' : included('{}', { status: Number(status) }),
    };
  }
  if (result.stdout === 'not json') {
    return { ...result, stdout: included(result.stdout) };
  }
  const body = JSON.stringify(bodyOf(key, result.stdout));
  return { ...result, stdout: included(body) };
}

/**
What the stand-in says to `line`, or `undefined` when it is no call to the
API. An answer that is a list is used up one a call, its last one staying:
GitHub does not forget what it said.
*/
export function answerGitHub(
  line: string,
  answers: Answers,
): ExecResult | undefined {
  if (!line.startsWith(API)) {
    return undefined;
  }
  const path = line.slice(API.length);
  const key = CALLS.find(([pattern]) => pattern.test(path))?.[1];
  if (key === undefined) {
    throw new Error(`the GitHub stand-in does not know ${line}`);
  }
  const answer = answers[key];
  const list = Array.isArray(answer) ? answer : [answer];
  const next = list.length > 1 ? list.shift() : list[0];
  return dressed(
    key,
    next ?? { stdout: DEFAULTS[key] ?? '[]', stderr: '', code: 0 },
  );
}
