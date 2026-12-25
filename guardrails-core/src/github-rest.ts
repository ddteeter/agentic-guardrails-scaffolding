/**
Reading GitHub through its REST API, by way of `gh api`.

`gh pr` asks GitHub's GraphQL API. A Claude cloud session refuses GraphQL,
and every session of an account shares one GraphQL allowance, so what ship
and the gates ask goes through REST instead.

An answer here is whole or it is a refusal: a list GitHub cut short, or an
answer that does not parse, is never returned as if it were all there was.
*/

import type { Exec, ExecResult } from './exec.js';
import { isRecord } from './is-record.js';
import { parseJsonText } from './json-file.js';

/**
The repository gh finds from the checkout, as it fills it in for `gh api`.
*/
export const REPOSITORY_API = 'repos/{owner}/{repo}';

const PAGE_SIZE = 100;
const MINUTE_MS = 60_000;

export interface GitHub {
  exec: Exec;
  repoRoot: string;
  /**
  The time now, in epoch milliseconds.
  */
  now: () => number;
}

/**
A call GitHub did not answer in full.
*/
export interface Refusal {
  /**
  The call as a reader knows it: `gh api <path>`, without its query.
  */
  call: string;
  /**
  What gh or GitHub said, never a header.
  */
  text: string;
  /**
  The HTTP status, or `undefined` when no response came back.
  */
  status: number | undefined;
  /**
  How long GitHub asked to be left alone, when it refused for a rate limit.
  */
  waitMs: number | undefined;
  /**
  Whether there was no `gh` to make the call with.
  */
  isMissing: boolean;
}

export type Answer<Value> = { value: Value } | { refusal: Refusal };

/**
What `gh api --include` prints: the status line and headers, a blank line,
then the body.
*/
function responseOf(stdout: string): {
  status: number | undefined;
  headers: ReadonlyMap<string, string>;
  body: string;
} {
  const lines = stdout.replaceAll('\r', '').split('\n');
  const blank = lines.indexOf('');
  const head = blank === -1 ? lines : lines.slice(0, blank);
  const status = /^HTTP\/[\d.]+ (\d{3})/.exec(head[0] ?? '')?.[1];
  const headers = head.slice(1).map((line): [string, string] => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
  });
  return {
    status: status === undefined ? undefined : Number(status),
    headers: new Map(headers),
    body: blank === -1 ? '' : lines.slice(blank + 1).join('\n'),
  };
}

/**
How long a rate limit asks for, or `undefined` when the response is not
one. GitHub's rules, in its order: `retry-after`, else the reset of a spent
allowance, else a minute.
*/
function waitOf(
  { status, headers }: ReturnType<typeof responseOf>,
  text: string,
  now: number,
): number | undefined {
  const after = Number(headers.get('retry-after')) * 1000;
  const isSpent = headers.get('x-ratelimit-remaining') === '0';
  const isLimited =
    status === 429 ||
    (status === 403 && (after > 0 || isSpent || /rate limit/i.test(text)));
  if (!isLimited) {
    return undefined;
  }
  if (after > 0) {
    return after;
  }
  const untilReset = Number(headers.get('x-ratelimit-reset')) * 1000 - now;
  return isSpent && untilReset > 0 ? untilReset : MINUTE_MS;
}

/**
What to say of a response that is not an answer: gh's own words, else the
body's message, else that there were none.
*/
function refusalText(result: ExecResult, body: unknown): string {
  const message = isRecord(body) ? body.message : undefined;
  const said = [result.stderr.trim(), message].find(
    (text) => typeof text === 'string' && text !== '',
  );
  return typeof said === 'string' ? said : 'GitHub gave no usable answer';
}

/**
Call the API at `path`, with `fields` as further arguments to `gh api`.
*/
export async function callGitHub(
  github: GitHub,
  path: string,
  fields: readonly string[] = [],
): Promise<Answer<unknown>> {
  const result = await github.exec(
    'gh',
    ['api', '--include', path, ...fields],
    { cwd: github.repoRoot },
  );
  const response = responseOf(result.stdout);
  const { parsed } = parseJsonText(response.body);
  const didAnswer =
    result.code === 0 &&
    result.signal === undefined &&
    result.spawnFailed !== true &&
    parsed !== undefined;
  if (didAnswer) {
    return { value: parsed };
  }
  const text = refusalText(result, parsed);
  return {
    refusal: {
      call: callName(path),
      text,
      status: response.status,
      waitMs: waitOf(response, text, github.now()),
      isMissing: result.spawnFailed === true,
    },
  };
}

function callName(path: string): string {
  return `gh api ${path.split('?', 1).join('')}`;
}

/**
An answer that came back but cannot be believed.
*/
function unusable(path: string, text: string): { refusal: Refusal } {
  return {
    refusal: {
      call: callName(path),
      text,
      status: 200,
      waitMs: undefined,
      isMissing: false,
    },
  };
}

function pageOf(path: string, page: number): string {
  const join = path.includes('?') ? '&' : '?';
  return `${path}${join}per_page=${String(PAGE_SIZE)}&page=${String(page)}`;
}

/**
The pages of a listing, asked for in turn. `add` puts a page's rows in `rows`
and says whether that was the last page.
*/
async function readPages(
  github: GitHub,
  path: string,
  add: (body: unknown, rows: unknown[]) => Answer<boolean>,
): Promise<Answer<unknown[]>> {
  const rows: unknown[] = [];
  for (let page = 1; ; page += 1) {
    const answer = await callGitHub(github, pageOf(path, page));
    if ('refusal' in answer) {
      return answer;
    }
    const added = add(answer.value, rows);
    if ('refusal' in added) {
      return added;
    }
    if (added.value) {
      return { value: rows };
    }
  }
}

/**
Every row of a listing whose body counts them: `{total_count, <key>: []}`.
Fewer rows than the count is a refusal, so a page that went missing cannot
hide a failure.
*/
export function readCounted(
  github: GitHub,
  path: string,
  key: string,
): Promise<Answer<unknown[]>> {
  return readPages(github, path, (value, rows) => {
    const body = isRecord(value) ? value : {};
    const total = body.total_count;
    const listed = body[key];
    if (typeof total !== 'number' || !Array.isArray(listed)) {
      return unusable(path, `GitHub's answer has no list of ${key}`);
    }
    rows.push(...(listed as unknown[]));
    if (rows.length >= total) {
      return { value: true };
    }
    return listed.length === 0
      ? unusable(
          path,
          `GitHub listed ${String(rows.length)} of ${String(total)} ${key}`,
        )
      : { value: false };
  });
}

/**
Every row of a listing that is a bare array: a page that is not full is the
last.
*/
export function readList(
  github: GitHub,
  path: string,
): Promise<Answer<unknown[]>> {
  return readPages(github, path, (value, rows) => {
    if (!Array.isArray(value)) {
      return unusable(path, "GitHub's answer is not a list");
    }
    rows.push(...(value as unknown[]));
    return { value: value.length < PAGE_SIZE };
  });
}

/**
Each row of a listing, read by `read`. A row it cannot read refuses the whole
listing, with `text` to say so.
*/
export function readRows<Row>(
  listed: Answer<unknown[]>,
  path: string,
  read: (row: unknown) => Row | undefined,
  text: string,
): Answer<Row[]> {
  if ('refusal' in listed) {
    return listed;
  }
  const rows = listed.value.map((row) => read(row));
  return rows.every((row) => row !== undefined)
    ? { value: rows }
    : unusable(path, text);
}

export interface PullRequest {
  number: number;
  url: string;
  /**
  The branch it targets.
  */
  base: string;
  isMerged: boolean;
}

export function pullRequestOf(row: unknown): PullRequest | undefined {
  if (!isRecord(row) || !isRecord(row.base)) {
    return undefined;
  }
  const { number, html_url: url } = row;
  const { ref } = row.base;
  return typeof number === 'number' &&
    typeof url === 'string' &&
    typeof ref === 'string' &&
    ref.trim() !== ''
    ? {
        number,
        url,
        base: ref.trim(),
        isMerged: typeof row.merged_at === 'string',
      }
    : undefined;
}

/**
Who owns the repository a branch is pushed to, which is not the owner gh
finds when `origin` is a fork: the last name but one in origin's URL.
`undefined` when origin has no such name.
*/
export async function headOwner(github: GitHub): Promise<string | undefined> {
  const remote = await github.exec(
    'git',
    ['remote', 'get-url', '--push', 'origin'],
    { cwd: github.repoRoot },
  );
  const names = remote.stdout
    .trim()
    .split(/[/:]/)
    .filter((name) => name !== '');
  return names.at(-2);
}

/**
The branch's pull requests in `state`, newest first.
*/
export async function pullRequestsOf(
  github: GitHub,
  branch: string,
  state: 'open' | 'closed',
): Promise<Answer<PullRequest[]>> {
  // gh fills in its own `{owner}` in a path.
  const owner = (await headOwner(github)) ?? '{owner}';
  const path = `${REPOSITORY_API}/pulls`;
  const listed = await readList(
    github,
    `${path}?state=${state}&head=${owner}:${encodeURIComponent(branch)}`,
  );
  return readRows(
    listed,
    path,
    pullRequestOf,
    'GitHub listed a pull request that cannot be read',
  );
}
