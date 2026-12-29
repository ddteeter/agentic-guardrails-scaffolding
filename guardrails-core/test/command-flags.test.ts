import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isHelpRequest, flagProblem } from '../src/command-flags.js';

const REPO = path.resolve(import.meta.dirname, '../..');

describe('isHelpRequest', () => {
  it.each([
    ['gate', ['--help']],
    ['gate', ['--mode=push', '-h']],
    ['verify', ['-h']],
    ['lock', ['--help', '--', 'npm']],
    ['scope-check', ['--help']],
    ['--help', []],
    ['-h', []],
  ])('is so for %s %j', (command, rest) => {
    expect(isHelpRequest(command, rest)).toBe(true);
  });

  it.each([
    ['gate', ['--mode=push']],
    // Another command's line.
    ['lock', ['--', 'npm', '--help']],
    // The text to look for.
    ['search', ['--help']],
    // These print a help text of their own.
    ['ship', ['--help']],
    ['init', ['--help']],
    [undefined, []],
  ])('is not for %s %j', (command, rest) => {
    expect(isHelpRequest(command, rest)).toBe(false);
  });
});

describe('flagProblem', () => {
  it('refuses a mode there is not, and none at all', () => {
    const needs =
      'gate needs --mode=stop|commit|push|ci|pretooluse, and nothing was checked.';
    expect(flagProblem('gate', ['--mode=psuh'])).toBe(needs);
    expect(flagProblem('gate', ['--mode=pushed'])).toBe(needs);
    expect(flagProblem('gate', [])).toBe(needs);
  });

  it('judges the mode the gate reads, which is the first', () => {
    expect(flagProblem('gate', ['--mode=psuh', '--mode=stop'])).toContain(
      'nothing was checked',
    );
    expect(
      flagProblem('gate', ['--base=main', '--mode=stop', '--mode=psuh']),
    ).toBeUndefined();
  });

  it('names a flag the command does not read, and those it does', () => {
    expect(flagProblem('stats', ['--json', '--week'])).toBe(
      'stats has no flag --week, and nothing was run. ' +
        'It takes: --since= --project= --repo= --json',
    );
  });

  it.each([
    ['gate', '--mode'],
    ['gate', '--mdoe=push'],
    ['gate', '--retest-all=1'],
    ['verify', '--mode=push'],
    ['ship', '--dry-run'],
    ['ship', '-n'],
  ])('refuses %s %s', (command, unread) => {
    expect(flagProblem(command, [unread])).toContain(
      `${command} has no flag ${unread},`,
    );
  });

  it.each([
    ['gate', ['--mode=stop']],
    ['gate', ['--mode=commit', '--base=main']],
    ['gate', ['--mode=push', '--retest-all']],
    ['gate', ['--mode=ci', '--stack=swift']],
    ['gate', ['--mode=pretooluse', '--dialect=codex']],
    ['verify', ['--base=main', '--stack=swift', '--retest-all']],
    ['ship', ['--body-file=a', '--title=b', '--status-file=c', '--base=d']],
    ['ship', ['--attach=e', '--force-with-lease', '--rerun-failed']],
    ['ship', ['--help']],
    ['ship', ['-h']],
    ['stats', ['--since=7d', '--project=a', '--repo=b', '--json']],
    // A hook's: a refusal would switch off what it enforces.
    ['scope-check', ['--unknown']],
    [undefined, ['--unknown']],
  ])('accepts %s %j', (command, rest) => {
    expect(flagProblem(command, rest)).toBeUndefined();
  });

  it('accepts every gate line in the hooks and workflows that are installed', () => {
    const files = globSync(
      [
        '.agents/*.mts',
        '.{claude,codex}/*.json',
        '.github/**/*.{json,yml}',
        '.{husky,githooks}/pre-*',
        'guardrails-plugin/hooks/*.json',
        'guardrails-core/antigravity.mts',
        'guardrails-core/templates/**/*.{json,yml,mts,sh}',
        'guardrails-core/templates/**/pre-*',
      ],
      { cwd: REPO },
    );
    const lines = files.flatMap((file) =>
      readFileSync(path.join(REPO, file), 'utf8')
        .matchAll(/\bgate((?: --[\w-]+(?:=[\w-]+)?)+)/g)
        .map(([, flags = '']) => flags.trim().split(' '))
        .toArray(),
    );
    expect(lines.length).toBeGreaterThan(10);
    expect(lines.filter((line) => flagProblem('gate', line))).toEqual([]);
  });
});
