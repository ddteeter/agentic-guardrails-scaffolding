import { describe, expect, it } from 'vitest';

import type { Exec, ExecResult } from '../src/exec.js';
import {
  callGitHub,
  type GitHub,
  headOwner,
  pullRequestsOf,
  readCounted,
  readList,
} from '../src/github-rest.js';
import { included, pullRow } from './github-fixture.js';

const NOW = 1_000_000_000;

const said = (
  body: unknown,
  {
    status = 200,
    headers = {},
  }: { status?: number; headers?: Record<string, string> } = {},
): ExecResult => ({
  stdout: included(JSON.stringify(body), { status, headers }),
  stderr: '',
  code: status < 400 ? 0 : 1,
});

/**
A GitHub that gives `results` in order, and the calls it was asked.
*/
function gitHubSaying(...results: ExecResult[]): {
  github: GitHub;
  calls: { line: string; cwd: string | undefined }[];
} {
  const calls: { line: string; cwd: string | undefined }[] = [];
  const exec: Exec = (command, args, options) => {
    calls.push({ line: [command, ...args].join(' '), cwd: options?.cwd });
    const result = results.shift();
    if (result === undefined) {
      throw new Error('asked more than expected');
    }
    return Promise.resolve(result);
  };
  return { github: { exec, repoRoot: '/repo', now: () => NOW }, calls };
}

const numbers = (count: number) => Array.from({ length: count }, (_, n) => n);

describe('callGitHub', () => {
  it('gives the body, asking from the repository with the fields after the path', async () => {
    const { github, calls } = gitHubSaying(said({ a: 1 }));
    expect(await callGitHub(github, 'x', ['--method', 'POST'])).toEqual({
      value: { a: 1 },
    });
    expect(calls).toEqual([
      { line: 'gh api --include x --method POST', cwd: '/repo' },
    ]);
  });

  it('reads a body of several lines after CRLF headers', async () => {
    const { github } = gitHubSaying({
      stdout: 'HTTP/1.1 200 OK\r\nA: b\r\n\r\n{\n\n"a": 1\n}',
      stderr: '',
      code: 0,
    });
    expect(await callGitHub(github, 'x')).toEqual({ value: { a: 1 } });
  });

  it.each<[string, Partial<ExecResult>]>([
    ['exited with a failure', { code: 1 }],
    ['was killed', { signal: 'SIGTERM' }],
    ['could not start', { spawnFailed: true }],
  ])('takes no answer from a gh that %s', async (_label, over) => {
    const { github } = gitHubSaying({ ...said({ a: 1 }), ...over });
    expect(await callGitHub(github, 'x')).toHaveProperty('refusal');
  });

  it('takes no answer from output with no head', async () => {
    const { github } = gitHubSaying({
      stdout: '{"message":"HTTP/2.0 500"}',
      stderr: '',
      code: 0,
    });
    expect(await callGitHub(github, 'x')).toMatchObject({
      refusal: { status: undefined, text: 'GitHub gave no usable answer' },
    });
  });

  it('tells a missing gh from a refusal', async () => {
    const { github } = gitHubSaying(
      { stdout: '', stderr: 'ENOENT', code: 1, spawnFailed: true },
      { stdout: '', stderr: 'offline', code: 1 },
    );
    expect(await callGitHub(github, 'x')).toMatchObject({
      refusal: { isMissing: true, status: undefined, text: 'ENOENT' },
    });
    expect(await callGitHub(github, 'x')).toEqual({
      refusal: {
        call: 'gh api x',
        text: 'offline',
        status: undefined,
        waitMs: undefined,
        isMissing: false,
      },
    });
  });

  it.each<[string, ExecResult, string]>([
    [
      "gh's words",
      {
        ...said({ message: 'no' }, { status: 404 }),
        stderr: 'gh: no (HTTP 404)\n',
      },
      'gh: no (HTTP 404)',
    ],
    ["the body's message", said({ message: 'no' }, { status: 404 }), 'no'],
    [
      'that there were none',
      said({ message: '' }, { status: 404 }),
      'GitHub gave no usable answer',
    ],
    [
      'the same of a message that is not text',
      said({ message: 5 }, { status: 404 }),
      'GitHub gave no usable answer',
    ],
    [
      'the same of a list',
      said([], { status: 404 }),
      'GitHub gave no usable answer',
    ],
  ])('refuses with %s', async (_label, result, text) => {
    const { github } = gitHubSaying(result);
    expect(await callGitHub(github, 'x?a=1?b')).toMatchObject({
      refusal: { call: 'gh api x', status: 404, text },
    });
  });

  it.each<[string, number, Record<string, string>, string, number | undefined]>(
    [
      ['retry-after', 429, { 'Retry-After': '30' }, '', 30_000],
      ['a 429 with no header', 429, {}, '', 60_000],
      ['a forbidden retry-after', 403, { 'Retry-After': '5' }, '', 5000],
      [
        'the reset of a spent allowance',
        403,
        {
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(NOW / 1000 + 90),
        },
        '',
        90_000,
      ],
      [
        'a reset already past',
        403,
        {
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(NOW / 1000),
        },
        '',
        60_000,
      ],
      [
        'a reset of an allowance not spent',
        403,
        {
          'X-RateLimit-Remaining': '9',
          'X-RateLimit-Reset': String(NOW / 1000 + 90),
        },
        'secondary rate limit',
        60_000,
      ],
      ['a 429 that asks for no wait', 429, { 'Retry-After': '0' }, '', 60_000],
      [
        'a 403 that asks for no wait',
        403,
        { 'Retry-After': '0' },
        'no',
        undefined,
      ],
      ['a plain 403', 403, { 'X-RateLimit-Remaining': '9' }, 'no', undefined],
      ['a 404', 404, { 'Retry-After': '30' }, 'rate limit', undefined],
    ],
  )('waits for %s', async (_label, status, headers, message, waitMs) => {
    const { github } = gitHubSaying(said({ message }, { status, headers }));
    expect(await callGitHub(github, 'x')).toMatchObject({
      refusal: { waitMs },
    });
  });
});

describe('readCounted', () => {
  it('reads every page', async () => {
    const { github, calls } = gitHubSaying(
      said({ total_count: 150, rows: numbers(100) }),
      said({ total_count: 150, rows: numbers(50) }),
    );
    expect(await readCounted(github, 'x?a=1', 'rows')).toEqual({
      value: [...numbers(100), ...numbers(50)],
    });
    expect(calls.map((call) => call.line)).toEqual([
      'gh api --include x?a=1&per_page=100&page=1',
      'gh api --include x?a=1&per_page=100&page=2',
    ]);
  });

  it('asks a path with no query for its first page with one', async () => {
    const { github, calls } = gitHubSaying(said({ total_count: 0, rows: [] }));
    expect(await readCounted(github, 'x', 'rows')).toEqual({ value: [] });
    expect(calls[0]?.line).toBe('gh api --include x?per_page=100&page=1');
  });

  it('refuses a listing with a page missing', async () => {
    const { github } = gitHubSaying(
      said({ total_count: 150, rows: numbers(100) }),
      said({ total_count: 150, rows: [] }),
    );
    expect(await readCounted(github, 'x', 'rows')).toEqual({
      refusal: {
        call: 'gh api x',
        text: 'GitHub listed 100 of 150 rows',
        status: 200,
        waitMs: undefined,
        isMissing: false,
      },
    });
  });

  it('refuses when a later page is refused', async () => {
    const { github } = gitHubSaying(
      said({ total_count: 150, rows: numbers(100) }),
      said({ message: 'no' }, { status: 500 }),
    );
    expect(await readCounted(github, 'x', 'rows')).toMatchObject({
      refusal: { status: 500, text: 'no' },
    });
  });

  it.each([
    ['no count', { rows: [] }],
    ['no list', { total_count: 0 }],
    ['a list for a body', []],
  ])('refuses an answer with %s', async (_label, body) => {
    const { github } = gitHubSaying(said(body));
    expect(await readCounted(github, 'x', 'rows')).toMatchObject({
      refusal: { text: "GitHub's answer has no list of rows", status: 200 },
    });
  });
});

describe('readList', () => {
  it('reads until a page is not full', async () => {
    const { github, calls } = gitHubSaying(said(numbers(100)), said([]));
    expect(await readList(github, 'x')).toEqual({ value: numbers(100) });
    expect(calls).toHaveLength(2);
  });

  it('stops at a page that is not full', async () => {
    const { github, calls } = gitHubSaying(said(numbers(99)));
    expect(await readList(github, 'x')).toEqual({ value: numbers(99) });
    expect(calls).toHaveLength(1);
  });

  it('refuses what is not a list, and a page that is refused', async () => {
    const { github } = gitHubSaying(
      said({}),
      said(numbers(100)),
      said({ message: 'no' }, { status: 500 }),
    );
    expect(await readList(github, 'x')).toMatchObject({
      refusal: { text: "GitHub's answer is not a list" },
    });
    expect(await readList(github, 'x')).toMatchObject({
      refusal: { status: 500 },
    });
  });
});

describe('headOwner', () => {
  it.each([
    ['git@github.com:me/r.git', 'me'],
    ['https://github.com/me/r.git', 'me'],
    ['https://github.com/me/r/', 'me'],
    ['http://proxy@127.0.0.1:4000/git/me/r', 'me'],
    ['r.git', undefined],
    ['', undefined],
  ])('reads %j', async (url, owner) => {
    const { github, calls } = gitHubSaying({
      stdout: `${url}\n`,
      stderr: '',
      code: 0,
    });
    expect(await headOwner(github)).toBe(owner);
    expect(calls).toEqual([
      { line: 'git remote get-url --push origin', cwd: '/repo' },
    ]);
  });
});

const remote = (stdout: string): ExecResult => ({
  stdout,
  stderr: '',
  code: 0,
});

describe('pullRequestsOf', () => {
  it('asks for the branch by its owner, and reads each pull request', async () => {
    const { github, calls } = gitHubSaying(
      remote('git@github.com:me/r.git\n'),
      said([
        pullRow({ number: 2, url: 'u2', base: ' dev ' }),
        pullRow({ number: 1, url: 'u1', isMerged: true }),
      ]),
    );
    expect(await pullRequestsOf(github, 'feat/x&y', 'closed')).toEqual({
      value: [
        { number: 2, url: 'u2', base: 'dev', isMerged: false },
        { number: 1, url: 'u1', base: 'main', isMerged: true },
      ],
    });
    expect(calls[1]?.line).toBe(
      'gh api --include repos/{owner}/{repo}/pulls?state=closed' +
        '&head=me:feat%2Fx%26y&per_page=100&page=1',
    );
  });

  it.each<[string, unknown]>([
    ['junk', 'junk'],
    ['no base', { number: 1, html_url: 'u' }],
    ['a base with no name', { number: 1, html_url: 'u', base: {} }],
    ['a blank base', pullRow({ number: 1, url: 'u', base: ' ' })],
    ['no number', pullRow({ url: 'u' })],
    ['no url', pullRow({ number: 1 })],
  ])('refuses the whole list over one with %s', async (_label, row) => {
    const { github } = gitHubSaying(
      remote(''),
      said([pullRow({ number: 2, url: 'u' }), row]),
    );
    expect(await pullRequestsOf(github, 'x', 'open')).toMatchObject({
      refusal: {
        call: 'gh api repos/{owner}/{repo}/pulls',
        text: 'GitHub listed a pull request that cannot be read',
      },
    });
  });

  it('passes on a refusal', async () => {
    const { github } = gitHubSaying(
      remote(''),
      said({ message: 'no' }, { status: 404 }),
    );
    expect(await pullRequestsOf(github, 'x', 'open')).toMatchObject({
      refusal: { status: 404, text: 'no' },
    });
  });
});
