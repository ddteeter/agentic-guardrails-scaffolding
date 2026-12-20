/**
The CI recipe `guardrails init` writes for a repository with a Swift stack
(#393), applied to a small adopter: the macOS job's gate step, read from
the two-stack workflow template and run as written, against a git
repository whose branch changed one Swift file and which has the built
package installed in its own `node_modules` (the CLI refuses one from
outside the repository it gates). On the hosted
`macos-26` runner the `swift-live` job runs this after the seeded setup
script, so the recipe is proven where an adopter runs it.
*/

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { describe, expect, it } from 'vitest';

import { templatesRoot } from '../../src/scaffold/templates.js';
import { TOOL_PINS, XCODE_DEVELOPER_DIR } from '../swift-tools/pins.js';
import { itHasTheBuiltCli, onDisk } from '../swift-tools/live-fixture.js';
import { writeFiles } from '../swift-tools/recording.js';
import { RECIPE_ADOPTER } from '../swift-tools/scenarios.js';

const PACKAGE = path.resolve(import.meta.dirname, '../..');
const INSTALLED_CLI = 'node ./node_modules/guardrails-core/dist/cli.mjs';

/**
Install the built package into `root` as `npm ci` would leave it: its
manifest and the directories it ships. Its bundle imports only Node's own
modules.
*/
function install(root: string): void {
  const installed = path.join(root, 'node_modules', 'guardrails-core');
  for (const entry of ['package.json', 'dist', 'templates', 'guidance']) {
    cpSync(path.join(PACKAGE, entry), path.join(installed, entry), {
      recursive: true,
    });
  }
}

/**
The `guardrails-swift` job's gate step, as the template writes it.
*/
function swiftJobGate(): string {
  const workflow = readFileSync(
    path.join(templatesRoot(), 'workflows', 'guardrails-two-stacks.yml'),
    'utf8',
  );
  const [, job = ''] = workflow.split('\n  guardrails-swift:\n', 2);
  const gate = job
    .matchAll(/run: (.+)$/gmu)
    .map(([, line = '']) => line)
    .find((line) => line.startsWith(`${INSTALLED_CLI} gate`));
  if (gate === undefined) {
    throw new Error('the two-stack workflow has no Swift gate step');
  }
  return gate;
}

/**
The environment a git hook would not leak into the fixture: no GIT_*.
*/
const environment: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

function git(root: string, ...args: string[]): void {
  const result = spawnSync(
    'git',
    ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { encoding: 'utf8', env: environment },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
}

/**
The job's gate step, run as the job runs it: from the repository root,
with the developer directory the setup script sets.
*/
function runJob(root: string): { status: number | null; said: string } {
  const result = spawnSync('/bin/sh', ['-c', swiftJobGate()], {
    cwd: root,
    encoding: 'utf8',
    env: { ...environment, DEVELOPER_DIR: XCODE_DEVELOPER_DIR },
  });
  return { status: result.status, said: `${result.stdout}${result.stderr}` };
}

const CONFIG = `${JSON.stringify(
  {
    baseBranch: 'main',
    stacks: [{ pack: 'swift', root: '.', packages: ['.'], tools: TOOL_PINS }],
    sanctionedSuppressions: [],
  },
  undefined,
  2,
)}\n`;

/**
The adopter: its base on `main`, and a branch that changed one Swift file,
with the built package installed.
*/
function adopter(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-recipe-'));
  writeFiles(root, {
    ...RECIPE_ADOPTER,
    'guardrails.config.json': CONFIG,
  });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  git(root, 'switch', '-qc', 'change');
  writeFiles(root, {
    'Sources/Demo/Answer.swift':
      'public func answer() -> Int {\n    6 * 7\n}\n',
  });
  git(root, 'commit', '-qam', 'change');
  install(root);
  return root;
}

describe('the two-stack CI recipe’s macOS job, on a Swift adopter', () => {
  const fixture = onDisk(adopter);

  itHasTheBuiltCli();

  it('passes the gate the job runs, with the developer directory the setup script sets', () => {
    const step = swiftJobGate();
    expect(step).toBe(`${INSTALLED_CLI} gate --mode=ci --stack=swift`);
    const { status, said } = runJob(fixture());
    expect(said).not.toMatch(/violation/u);
    expect(status, said).toBe(0);
  });

  it('fails it on a change the Swift tools find wrong: a lint finding and a failing test', () => {
    writeFiles(fixture(), {
      'Sources/Demo/Answer.swift':
        'public func answer() -> Int {\n    Int("41")!\n}\n',
    });
    git(fixture(), 'commit', '-qam', 'wrong');
    const { status, said } = runJob(fixture());
    expect(status).not.toBe(0);
    expect(said).toContain('swiftlint/force_unwrapping');
    expect(said).toContain('swift-test/failed');
  });
});
