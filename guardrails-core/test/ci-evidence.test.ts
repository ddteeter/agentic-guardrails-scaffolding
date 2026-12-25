import { describe, expect, it } from 'vitest';

import {
  readEvidence,
  readRuns,
  readWorkflowNames,
} from '../src/ci-evidence.js';
import type { ExecResult } from '../src/exec.js';
import type { GitHub } from '../src/github-rest.js';
import { included } from './github-fixture.js';

type Row = Record<string, unknown>;

const counted = (key: string, rows: unknown[]): ExecResult => ({
  stdout: included(JSON.stringify({ total_count: rows.length, [key]: rows })),
  stderr: '',
  code: 0,
});

/**
A GitHub with these rows on commit `abc`, and the paths it was asked for.
*/
function gitHubWith(rows: {
  checks?: unknown[];
  statuses?: unknown[];
  runs?: unknown[];
  workflows?: unknown[];
}): { github: GitHub; asked: string[] } {
  const asked: string[] = [];
  const answers: [string, ExecResult][] = [
    ['/commits/abc/check-runs?', counted('check_runs', rows.checks ?? [])],
    ['/commits/abc/status?', counted('statuses', rows.statuses ?? [])],
    ['/actions/runs?head_sha=abc&', counted('workflow_runs', rows.runs ?? [])],
    ['/actions/workflows?', counted('workflows', rows.workflows ?? [])],
  ];
  return {
    asked,
    github: {
      repoRoot: '/repo',
      now: () => 0,
      exec: (_command, args) => {
        const line = args.join(' ');
        asked.push(line);
        const answer = answers.find(([path]) => line.includes(path))?.[1];
        return Promise.resolve(answer ?? { stdout: '', stderr: '', code: 1 });
      },
    },
  };
}

const run = (over: Row = {}): Row => ({
  id: 1,
  name: 'A title',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  path: '.github/workflows/ci.yml',
  run_attempt: 1,
  check_suite_id: 10,
  workflow_id: 7,
  ...over,
});

const check = (over: Row = {}): Row => ({
  id: 1,
  name: 'build',
  status: 'completed',
  conclusion: 'success',
  app: { id: 1 },
  check_suite: { id: 10 },
  ...over,
});

const NAMES = new Map([[7, 'CI']]);

async function checksOf(
  checks: unknown[],
  runs: unknown[] = [],
): Promise<unknown> {
  const { github } = gitHubWith({ checks, runs });
  const read = await readEvidence(github, 'abc', NAMES);
  return 'refusal' in read ? read : read.value.checks;
}

describe('readEvidence', () => {
  it('reads the checks, then the statuses, then the runs', async () => {
    const { github, asked } = gitHubWith({
      checks: [check()],
      statuses: [{ context: 'preview', state: 'pending' }],
      runs: [run()],
    });
    expect(await readEvidence(github, 'abc', NAMES)).toEqual({
      value: {
        checks: [
          { name: 'build', outcome: 'pass', workflow: 'CI' },
          { name: 'preview', outcome: 'pending', workflow: '' },
        ],
        runs: [
          expect.objectContaining({ id: 1, name: 'CI', outcome: 'success' }),
        ],
      },
    });
    expect(asked.map((line) => /repo\}\/([^?]+)/.exec(line)?.[1])).toEqual([
      'commits/abc/check-runs',
      'commits/abc/status',
      'actions/runs',
    ]);
  });

  it.each([
    ['success', 'pass'],
    ['skipped', 'skipping'],
    ['neutral', 'skipping'],
    ['cancelled', 'cancel'],
    ['failure', 'fail'],
    ['timed_out', 'fail'],
    ['a word GitHub has yet to invent', 'fail'],
    [null, 'fail'],
  ])('reads a check that ended %s as %s', async (conclusion, outcome) => {
    expect(await checksOf([check({ conclusion })])).toMatchObject([
      { outcome },
    ]);
  });

  it.each(['queued', 'in_progress', 'waiting'])(
    'reads a check that is %s as pending, whatever it concluded before',
    async (status) => {
      expect(await checksOf([check({ status })])).toMatchObject([
        { outcome: 'pending' },
      ]);
    },
  );

  it.each([
    ['success', 'pass'],
    ['pending', 'pending'],
    ['failure', 'fail'],
    ['error', 'fail'],
  ])('reads a status of %s as %s', async (state, outcome) => {
    const { github } = gitHubWith({ statuses: [{ context: 'c', state }] });
    expect(await readEvidence(github, 'abc', NAMES)).toMatchObject({
      value: { checks: [{ name: 'c', outcome, workflow: '' }] },
    });
  });

  it('leaves out the checks of a run that a newer one replaced (#199)', async () => {
    const checks = [
      check({ id: 1, conclusion: 'failure' }),
      check({ id: 2, check_suite: { id: 11 } }),
    ];
    const runs = [run(), run({ id: 2, check_suite_id: 11 })];
    expect(await checksOf(checks, runs)).toEqual([
      { name: 'build', outcome: 'pass', workflow: 'CI' },
    ]);
  });

  it('keeps the failed check of a run for another event', async () => {
    const checks = [
      check({ id: 1, conclusion: 'failure' }),
      check({ id: 2, check_suite: { id: 11 } }),
    ];
    const runs = [
      run(),
      run({ id: 2, check_suite_id: 11, event: 'pull_request' }),
    ];
    expect(await checksOf(checks, runs)).toMatchObject([
      { outcome: 'fail' },
      { outcome: 'pass' },
    ]);
  });

  it('keeps two checks of one name in the same run', async () => {
    const checks = [check({ conclusion: 'failure' }), check({ id: 2 })];
    expect(await checksOf(checks, [run()])).toMatchObject([
      { outcome: 'fail' },
      { outcome: 'pass' },
    ]);
  });

  it('takes the latest of an app’s checks outside any run', async () => {
    const outside = { check_suite: null };
    expect(
      await checksOf([
        check({ ...outside, id: 5 }),
        check({ ...outside, id: 4, conclusion: 'failure' }),
        check({ ...outside, id: 3, app: { id: 2 }, conclusion: 'failure' }),
        check({ id: 2, name: 'lint', check_suite: { id: 99 } }),
      ]),
    ).toEqual([
      { name: 'build', outcome: 'pass', workflow: '' },
      { name: 'build', outcome: 'fail', workflow: '' },
      { name: 'lint', outcome: 'pass', workflow: '' },
    ]);
  });

  it('tells no app from another by an id that is not a number', async () => {
    const outside = { check_suite: null };
    expect(
      await checksOf([
        check({ ...outside, id: 2, app: { id: 'a' } }),
        check({ ...outside, app: { id: 'b' }, conclusion: 'failure' }),
      ]),
    ).toEqual([{ name: 'build', outcome: 'pass', workflow: '' }]);
  });

  it.each<[string, unknown]>([
    ['nothing in it', null],
    ['junk', 'junk'],
    ['no id', check({ id: undefined })],
    ['no name', check({ name: 5 })],
    ['no status', check({ status: null })],
  ])('refuses a check with %s', async (_label, row) => {
    expect(await checksOf([check(), row])).toMatchObject({
      refusal: {
        call: 'gh api repos/{owner}/{repo}/commits/abc/check-runs',
        text: 'GitHub listed one of the check_runs in a shape ship cannot read',
      },
    });
  });

  it.each<[string, unknown]>([
    ['junk', null],
    ['no context', { state: 'success' }],
    ['no state', { context: 'c' }],
  ])('refuses a status with %s', async (_label, row) => {
    const { github } = gitHubWith({ statuses: [row] });
    expect(await readEvidence(github, 'abc', NAMES)).toHaveProperty('refusal');
  });
});

describe('readRuns', () => {
  it('keeps the newest run of each workflow and event', async () => {
    const { github } = gitHubWith({
      runs: [
        run({ id: 3, conclusion: null, status: 'queued', run_attempt: 2 }),
        run({ id: 2, conclusion: 'failure' }),
        run({ id: 1, workflow_id: 8 }),
      ],
    });
    expect(await readRuns(github, 'abc', NAMES)).toMatchObject({
      value: [
        {
          id: 3,
          name: 'CI',
          outcome: '',
          status: 'queued',
          attempt: 2,
          event: 'push',
        },
        // A workflow with no known name goes by its file, not its run's title.
        { id: 1, name: '.github/workflows/ci.yml', outcome: 'success' },
      ],
    });
  });

  it.each([
    'id',
    'event',
    'status',
    'path',
    'run_attempt',
    'check_suite_id',
    'workflow_id',
  ])('refuses the listing over a run with no %s', async (key) => {
    const { github } = gitHubWith({ runs: [run(), run({ [key]: null })] });
    expect(await readRuns(github, 'abc', NAMES)).toMatchObject({
      refusal: {
        call: 'gh api repos/{owner}/{repo}/actions/runs',
        text: 'GitHub listed one of the workflow_runs in a shape ship cannot read',
      },
    });
  });

  it.each(['junk', null])('refuses the listing over %j', async (row) => {
    const { github } = gitHubWith({ runs: [row] });
    expect(await readRuns(github, 'abc', NAMES)).toHaveProperty('refusal');
  });
});

describe('readWorkflowNames', () => {
  it('names the active workflows', async () => {
    const { github } = gitHubWith({
      workflows: [
        { id: 7, name: 'CI', state: 'active' },
        { id: 8, name: 'Old', state: 'disabled_manually' },
      ],
    });
    expect(await readWorkflowNames(github)).toEqual({ value: NAMES });
  });

  it.each<[string, unknown]>([
    ['junk', 5],
    ['no id', { name: 'CI', state: 'active' }],
    ['no name', { id: 7, state: 'active' }],
    ['no state', { id: 7, name: 'CI' }],
  ])('refuses the listing over one with %s', async (_label, row) => {
    const { github } = gitHubWith({ workflows: [row] });
    expect(await readWorkflowNames(github)).toHaveProperty('refusal');
  });
});
