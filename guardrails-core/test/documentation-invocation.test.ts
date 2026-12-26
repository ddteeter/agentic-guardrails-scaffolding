/**
The docs an adopter (or their agent) copies commands from must never say
`npx guardrails`. npx resolves a bin NAME, and this package's bin is
`guardrails-core`, so `npx guardrails` can never reach it: it falls through to
the registry and runs `guardrails@2.4.1`, an unrelated package owned by
someone else. That happened on 2026-11-07, from `docs/adoption.md`'s own ship
advice. The bin rename (see `package-exports.test.ts`) closed the hole in the
package; this closes it in the prose, which nothing checked before.

The short name is where that command comes from: an agent told to run
`guardrails verify` types `npx guardrails verify` (#468). So a line that
TELLS an agent to run a command spells it `npx --no-install guardrails-core`,
and only a line that names one may keep the short form.

Design docs under `docs/superpowers/` are history and may quote the bad
form to explain it, so they are not scanned.
*/
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildDesiredFiles,
  guidanceEntries,
  guidanceRoot,
} from '../src/scaffold/templates.js';

const repoRoot = path.join(import.meta.dirname, '..', '..');

function markdownUnder(directory: string): string[] {
  return readdirSync(path.join(repoRoot, directory), {
    recursive: true,
    encoding: 'utf8',
  })
    .filter((entry) => entry.endsWith('.md'))
    .map((entry) => path.join(directory, entry));
}

const scanned = [
  'README.md',
  'CLAUDE.md',
  ...readdirSync(path.join(repoRoot, 'docs'))
    .filter((entry) => entry.endsWith('.md'))
    .map((entry) => path.join('docs', entry)),
  ...markdownUnder('guardrails-plugin'),
];

const BARE_NPX = /\bnpx\s+guardrails(?!-core)\b/;

describe('adopter-facing docs', () => {
  it('scans the files it means to', () => {
    expect(scanned).toContain(path.join('docs', 'adoption.md'));
    expect(scanned.some((file) => file.startsWith('guardrails-plugin'))).toBe(
      true,
    );
  });

  it.each(scanned)('%s never tells anyone to run `npx guardrails`', (file) => {
    const offending = readFileSync(path.join(repoRoot, file), 'utf8')
      .split('\n')
      .filter((line) => BARE_NPX.test(line));
    expect(offending).toEqual([]);
  });
});

/**
Text with its line wraps undone, a comment's `#`, `//` or `*` included.
*/
function unwrapped(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim().replace(/^(?:#+|\/\/|\*(?!\*))\s*/, ''))
    .join(' ');
}

/**
A quoted command under the short name, and its command's arguments.
*/
const SHORT = String.raw`[\`'"]guardrails [a-z][a-z-]*(?: [^\`'"]*)?[\`'"]`;

const TELLS = [
  // "run `guardrails verify`", but not "never run ..." or "a hook runs ...".
  new RegExp(
    String.raw`(?<!never )\b(?:re-?run|run|use|type|backgrounds?|with)\s+(?:\*\*)?${SHORT}`,
    'gi',
  ),
  // "`guardrails sanction` derives it for you. Run it ..."
  new RegExp(String.raw`${SHORT}[^\`.]*[.—] run it\b`, 'gi'),
];

/**
A quoted short-named command with arguments: written out to be typed.
*/
const WRITTEN_OUT = /[`'"]guardrails [a-z][a-z-]* [-<][^`'"]*[`'"]/g;

function toldToRun(text: string, patterns: readonly RegExp[]): string[] {
  const flat = unwrapped(text);
  return patterns.flatMap((pattern) =>
    flat
      .matchAll(pattern)
      .map(([found]) => found)
      .toArray(),
  );
}

const INSTALLED = {
  ...buildDesiredFiles(
    {
      repoRoot: '/repo',
      baseBranch: 'main',
      declaredProviders: new Set<string>(),
      hasDependencyCruiserConfig: false,
      hasStrykerConfig: false,
      hasKnipConfig: false,
      hasFallowConfig: false,
      existingAnalyzers: undefined,
      manifest: undefined,
      hooksPath: undefined,
      swift: { roots: ['ios'], hasStack: true, hasConfig: false },
      fixerTools: [],
    },
    {
      analyzers: {},
      enforcement: 'block',
      distribution: 'team',
      shouldForce: false,
    },
  ),
  // Read from the package rather than installed: the adopting and upgrading
  // guides among them.
  ...Object.fromEntries(guidanceEntries(guidanceRoot())),
};

describe('a command an agent is told to run (#468)', () => {
  it.each([
    'Run `guardrails verify` first.',
    'then re-run\n   `guardrails init --apply` to seed it',
    '# or run\n# `guardrails verify`',
    "resolve violations or run 'guardrails verify'.",
    'takes the lock with\n**`guardrails lock`**',
    '`guardrails sanction` derives it for you. Run it after a block',
    '`guardrails sanction` derives all of it — run it after a block',
  ])('is recognised in %j', (text) => {
    expect(toldToRun(text, TELLS)).toHaveLength(1);
  });

  it.each([
    '`guardrails verify` found violations',
    'Never run `guardrails gate`',
    'a hook runs `guardrails autofix`',
    'Run `npx --no-install guardrails-core verify`',
    'Run `node ./node_modules/guardrails-core/dist/cli.mjs verify`',
    'refreshed by `guardrails init`. The rest is yours',
  ])('is not seen in %j', (text) => {
    expect(toldToRun(text, [...TELLS, WRITTEN_OUT])).toEqual([]);
  });

  it('is recognised when written out with its arguments', () => {
    expect(
      toldToRun('**`guardrails lock --` runs it**', [WRITTEN_OUT]),
    ).toEqual(['`guardrails lock --`']);
  });

  it('covers what `init` installs', () => {
    expect(Object.keys(INSTALLED)).toEqual(
      expect.arrayContaining([
        'AGENTS.md',
        '.github/copilot-instructions.md',
        '.githooks/pre-push',
        '.claude/agents/guardrail-fixer.md',
        '.claude/skills/crushing-mutants/SKILL.md',
        'docs/guardrails/crushing-mutants.md',
      ]),
    );
  });

  it.each(Object.entries(INSTALLED))(
    'never uses the short name in the installed %s',
    (_file, content) => {
      expect(toldToRun(content, [...TELLS, WRITTEN_OUT])).toEqual([]);
    },
  );

  it.each(scanned)('never uses the short name in %s', (file) => {
    const content = readFileSync(path.join(repoRoot, file), 'utf8');
    expect(toldToRun(content, TELLS)).toEqual([]);
  });
});
