/**
 * `sanctions-check` and a Swift stack's loosenings (the Swift pack design,
 * Owner decisions 10 and 21). It FAILS on an import count the rules file no longer matches,
 * as it does on a sanction count. It PRINTS, and passes, a count lowered
 * since the merge base and any change to what mutation testing covers: the
 * pull request is where those are approved.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type CliDependencies, runCommand } from '../src/cli-core.js';
import { parseStacksJson } from '../src/config.js';
import type { Exec } from '../src/exec.js';

// See cli-core.test.ts: a hook's environment must not re-root these runs.
delete process.env.CLAUDE_PROJECT_DIR;

let root: string;
let errors: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-cli-approvals-'));
  errors = [];
  mkdirSync(path.join(root, 'ios'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const RULES = {
  layers: { domain: ['Core', 'Platform'] },
  forbidden: [
    { name: 'no-ui', from: 'domain', modules: ['SwiftUI'] },
    { name: 'undeclared', rule: 'undeclared' },
  ],
};

function swiftStack(keys: Record<string, unknown> = {}) {
  return {
    pack: 'swift',
    root: 'ios',
    importCounts: { rules: 2, names: 7 },
    ...keys,
  };
}

function writeHead(stacks: unknown, rules: unknown = RULES): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify(stacks === undefined ? {} : { stacks }),
  );
  writeFileSync(
    path.join(root, 'ios/guardrails-imports.json'),
    JSON.stringify(rules),
  );
}

/**
git, with `base` as the config at the merge base (`undefined`: there is none).
*/
function gitWith(base: unknown): Exec {
  return (_command, args) => {
    if (args[0] === 'merge-base') {
      return Promise.resolve({ stdout: 'BASESHA\n', stderr: '', code: 0 });
    }
    if (args[0] === 'show') {
      return Promise.resolve(
        base === undefined
          ? { stdout: '', stderr: 'does not exist', code: 128 }
          : { stdout: JSON.stringify(base), stderr: '', code: 0 },
      );
    }
    return Promise.resolve({ stdout: '', stderr: '', code: 0 });
  };
}

function dependencies(exec: Exec): CliDependencies {
  return {
    cwd: root,
    exec,
    readStdin: () => Promise.resolve(''),
    selfPath: path.join(root, 'node_modules', 'guardrails-core', 'cli.mjs'),
    stdout: () => {
      // sanctions-check reports on stderr.
    },
    stderr: (text) => {
      errors.push(text);
    },
    env: {},
  };
}

function check(base: unknown): Promise<number> {
  return runCommand('sanctions-check', [], dependencies(gitWith(base)));
}

describe('sanctions-check and a Swift stack', () => {
  it('passes, and says nothing of the stack, when nothing it watches changed', async () => {
    writeHead([swiftStack()]);

    expect(await check({ stacks: [swiftStack()] })).toBe(0);
    expect(errors.join('')).toBe(
      'guardrails: no new diff-auditor exemptions granted.\n',
    );
  });

  it('fails on an import count the rules file no longer matches, and names it', async () => {
    writeHead([swiftStack()], {
      ...RULES,
      forbidden: RULES.forbidden.slice(0, 1),
    });

    expect(await check({ stacks: [swiftStack()] })).toBe(1);
    expect(errors.join('')).toBe(
      '  - ios: importCounts.rules declares 2, ios/guardrails-imports.json ' +
        'has 1\n' +
        '  - ios: importCounts.names declares 7, ios/guardrails-imports.json ' +
        'has 5\n' +
        'guardrails: 2 import count(s) in guardrails.config.json no longer ' +
        'match a Swift stack’s import rules. A rule or a name was removed ' +
        'or added without its count: change the count only with the ' +
        'developer’s approval, as for a sanction.\n',
    );
  });

  it('says a count is not declared when the file has rules and the stack has none', async () => {
    writeHead([swiftStack({ importCounts: undefined })]);

    expect(await check(undefined)).toBe(1);
    expect(errors[0]).toBe(
      '  - ios: importCounts.rules declares nothing, ' +
        'ios/guardrails-imports.json has 2\n',
    );
    expect(errors[1]).toBe(
      '  - ios: importCounts.names declares nothing, ' +
        'ios/guardrails-imports.json has 7\n',
    );
  });

  it('prints a count lowered since the merge base, and passes', async () => {
    writeHead([swiftStack()]);

    expect(
      await check({
        stacks: [swiftStack({ importCounts: { rules: 3, names: 7 } })],
      }),
    ).toBe(0);
    expect(errors).toStrictEqual([
      'guardrails: no new diff-auditor exemptions granted.\n',
      'guardrails: 1 import count(s) LOWERED on this branch: a rule or a ' +
        'name was removed from a Swift stack’s import rules (reviewed by ' +
        'merging this pull request):\n',
      '  - ios: importCounts.rules 3 → 2\n',
    ]);
  });

  it('prints a change to what mutation testing covers, and passes', async () => {
    writeHead([swiftStack({ mutate: ['ios/Packages/*/Sources/**'] })]);

    expect(
      await check({
        stacks: [
          swiftStack({
            mutate: ['ios/Packages/*/Sources/**', 'ios/Extra/**'],
          }),
        ],
      }),
    ).toBe(0);
    expect(errors.slice(1)).toStrictEqual([
      'guardrails: 1 change(s) on this branch to what Swift mutation ' +
        'testing covers (reviewed by merging this pull request):\n',
      '  - ios: mutate ["ios/Packages/*/Sources/**","ios/Extra/**"] → ' +
        '["ios/Packages/*/Sources/**"]\n',
    ]);
  });

  it('measures a first adoption against nothing', async () => {
    writeHead([swiftStack({ mutateExclude: ['ios/UI/**'] })]);

    expect(await check(undefined)).toBe(0);
    expect(errors.slice(1)).toStrictEqual([
      'guardrails: 1 change(s) on this branch to what Swift mutation ' +
        'testing covers (reviewed by merging this pull request):\n',
      '  - ios: mutateExclude not set → ["ios/UI/**"]\n',
      'guardrails: 1 other change(s) on this branch to a Swift stack’s ' +
        'settings (reviewed by merging this pull request):\n',
      '  - ios: pack not set → "swift"\n',
    ]);
  });

  it('says nothing more than before in a repository with no stacks', async () => {
    writeHead(undefined);

    expect(await check({})).toBe(0);
    expect(errors).toStrictEqual([
      'guardrails: no new diff-auditor exemptions granted.\n',
    ]);
  });
});

describe('parseStacksJson', () => {
  it('reads the configured stacks of a config text', () => {
    expect(
      parseStacksJson(
        JSON.stringify({ stacks: [{ pack: 'swift', root: 'ios' }] }),
      ),
    ).toStrictEqual([
      {
        pack: 'swift',
        root: 'ios',
        exclude: [],
        wholeProjectTrigger: 'stack-changes',
        debugTargets: [],
      },
    ]);
  });

  it.each([
    ['no stacks key', '{}'],
    ['stacks that are not a list', '{"stacks": 3}'],
    ['no usable entry', '{"stacks": [{"pack": "cobol"}]}'],
    ['a text that is not an object', '[]'],
    ['a text that is not JSON', 'stacks:'],
  ])('is empty for %s', (_name, text) => {
    expect(parseStacksJson(text)).toStrictEqual([]);
  });
});
