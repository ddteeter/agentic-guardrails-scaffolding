/**
 * Drift guard for `swift-dupes`: the real jscpd, at the pinned version,
 * run by the real analyzer over Swift written here.
 *
 * Every other test of this analyzer hands the adapter a report written by
 * hand, and hands the diff auditor a marker or a file name that this
 * repository says jscpd honours. Each of those is a fact about a
 * third-party tool, measured once. This file measures them again on every
 * run of the suite, so an upgrade that changed one fails here:
 *
 * - **the detector**: a copy, a copy with its names changed, a copy behind
 *   a multi-line string that blinds the token pass, and a copy with
 *   comments put into it are each still found, with both sides named;
 * - **the marker**: every spelling the auditor's `dupes-ignore` row flags
 *   still suppresses a clone, and every spelling it leaves alone still
 *   does not. The two lists are checked against the auditor in the same
 *   test, so the row cannot say one thing and the tool another;
 * - **the config**: jscpd still reads its settings from the four places
 *   `tool-config-escape` watches and from no other that was tried.
 *
 * It needs no Swift toolchain (jscpd reads text), so unlike the live Swift
 * suite it runs wherever `npm test` does, Linux included.
 *
 * Each case is a git repository of its own in a temporary directory: the
 * analyzer asks git which files there are. git is run without this
 * process's `GIT_*` variables, which inside a hook name the real
 * repository whatever the working directory is.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterAll, expect, it } from 'vitest';

import { auditSource } from '../../src/audit.js';
import { toolConfigAuditor } from '../../src/audit-tool-config.js';
import { type Exec, spawnExec } from '../../src/exec.js';
import type { StackConfig } from '../../src/packs/pack.js';
import {
  nodeSwiftSeams,
  swiftAnalyzers,
} from '../../src/swift-pack/analyzers.js';
import { JSCPD_VERSION } from '../../src/swift-pack/tool-versions.js';
import { describeUnlessMutating } from './under-mutation.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const jscpdBin = path.join(repoRoot, 'node_modules', '.bin', 'jscpd');

function isolatedEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
}

const exec: Exec = (command, args, options) =>
  spawnExec(command, args, { ...options, env: isolatedEnvironment() });

const STACK: StackConfig = {
  pack: 'swift',
  root: 'ios',
  exclude: [],
  wholeProjectTrigger: 'stack-changes',
  debugTargets: [],
};

const BODY = `    var sum = 0
    var taxed = 0
    for line in lines {
        let amount = line.price * line.quantity
        if line.isTaxed {
            taxed += amount
        } else {
            sum += amount
        }
    }
    let tax = taxed * rate / 100
    if tax > 1000 {
        return sum + taxed + 1000
    }
    return sum + taxed + tax
}
`;

/**
A function of 84 tokens, over the gate's floor of 70, under the name given.
*/
function total(name: string): string {
  return `public func ${name}(of lines: [Line], rate: Int) -> Int {\n${BODY}`;
}

const ORIGINAL = `public struct Line {
    public let price: Int
    public let quantity: Int
    public let isTaxed: Bool
}

${total('total')}`;

/**
The same function with every name in it changed.
*/
const RENAMED = `public func charge(for items: [Line], percent: Int) -> Int {
    var plain = 0
    var dutiable = 0
    for item in items {
        let cost = item.price * item.quantity
        if item.isTaxed {
            dutiable += cost
        } else {
            plain += cost
        }
    }
    let duty = dutiable * percent / 100
    if duty > 1000 {
        return plain + dutiable + 1000
    }
    return plain + dutiable + duty
}
`;

const ORIGINAL_FILE = 'ios/Sources/Totals.swift';
const COPY_FILE = 'ios/Sources/Copy.swift';

const roots: string[] = [];

/**
 * A repository holding `files` (repo-relative path to text), with the
 * original function already in it.
 */
function repo(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'guardrails-swift-dupes-'));
  roots.push(root);
  const written = Object.entries({ [ORIGINAL_FILE]: ORIGINAL, ...files });
  for (const [file, text] of written) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

/**
 * What `swift-dupes` reports for a change to `changed` in a repository
 * holding `files`, as `file:line`. `prepare` is run in the repository once
 * git knows it, before the scan.
 */
async function reported(
  files: Readonly<Record<string, string>>,
  changed: readonly string[] = [COPY_FILE],
  prepare: (root: string) => Promise<unknown> = () => Promise.resolve(),
): Promise<string[]> {
  const root = repo(files);
  await exec('git', ['init', '--quiet'], { cwd: root });
  await prepare(root);
  const analyzer = swiftAnalyzers({
    ...nodeSwiftSeams,
    env: isolatedEnvironment,
  }).find((candidate) => candidate.tool === 'swift-dupes');
  const violations =
    (await analyzer?.run(
      { exec, repoRoot: root },
      () => jscpdBin,
      [...changed],
      STACK,
    )) ?? [];
  return violations.map(({ ruleId, file, line }) =>
    ruleId === 'jscpd/code-duplication'
      ? `${file}:${String(line)}`
      : `${ruleId} ${file}`,
  );
}

/**
Both sides of the copy, in the order of their paths.
*/
const FOUND = [`${COPY_FILE}:1`, `${ORIGINAL_FILE}:7`];

/**
The copy, after `before` and followed by `after`.
*/
function copyBetween(before: string, after = ''): Record<string, string> {
  return { [COPY_FILE]: `${before}${total('totalAgain')}${after}` };
}

/**
 * Every spelling of the marker that was measured to suppress the clone
 * that follows it: what stands before the copy, and what closes the region
 * after it.
 */
const SUPPRESSING: readonly (readonly [string, string, string])[] = [
  ['a line comment', '// jscpd:ignore-start\n', '// jscpd:ignore-end\n'],
  ['no space after the slashes', '//jscpd:ignore-start\n', ''],
  ['a doc comment', '/// jscpd:ignore-start\n', '/// jscpd:ignore-end\n'],
  ['a block comment', '/* jscpd:ignore-start */\n', ''],
  ['after other words', '// TODO later jscpd:ignore-start please\n', ''],
  ['inside another word', '// xjscpd:ignore-startx\n', ''],
  ['a string literal', 'let marker = "jscpd:ignore-start"\n', ''],
  ['a multi-line string body', 'let text = """\njscpd:ignore-start\n"""\n', ''],
  [
    'compiled code: a labelled argument',
    'func mark(jscpd: Int) {}\nlet ignore = 1, start = 1\n' +
      'let marked: Void = mark(jscpd:ignore-start)\n',
    '',
  ],
];

/**
Every spelling that was measured to suppress nothing.
*/
const INERT: readonly (readonly [string, string])[] = [
  ['upper case', '// JSCPD:IGNORE-START\n'],
  ['a space after the colon', '// jscpd: ignore-start\n'],
  ['no start or end', '// jscpd:ignore\n'],
  ['ignore-next', '// jscpd:ignore-next\n'],
  ['ignore-file', '// jscpd:ignore-file\n'],
  ['PMD’s markers', '// CPD-OFF\n'],
  ['cpd-disable', '// cpd-disable\n'],
  [
    'the labelled argument with a space',
    'func mark(jscpd: Int) {}\nlet ignore = 1, start = 1\n' +
      'let marked: Void = mark(jscpd: ignore-start)\n',
  ],
];

function auditedKinds(text: string): string[] {
  return auditSource(COPY_FILE, text).map((finding) => finding.kind);
}

const LOOSENED = JSON.stringify({ maxLines: 10 });

function noLines(): string[] {
  return [];
}

function noSource(): undefined {
  return;
}

describeUnlessMutating(here)('swift-dupes against the real jscpd', () => {
  afterAll(() => {
    for (const root of roots) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is the pinned version', async () => {
    const result = await exec(jscpdBin, ['--version']);

    expect(result.stdout.trim()).toBe(`jscpd ${JSCPD_VERSION}`);
  });

  it('finds a copy in another file, and names both sides', async () => {
    expect(await reported(copyBetween(''))).toStrictEqual(FOUND);
  });

  it('reports nothing of that copy to a change that touches neither side', async () => {
    const files = {
      ...copyBetween(''),
      'ios/Sources/Other.swift': 'let limit = 3\n',
    };

    expect(await reported(files, ['ios/Sources/Other.swift'])).toStrictEqual(
      [],
    );
  });

  it('finds a copy whose every name was changed', async () => {
    expect(await reported({ [COPY_FILE]: RENAMED })).toStrictEqual(FOUND);
  });

  it('finds a copy behind a multi-line string that opens a comment', async () => {
    const usage = 'let usage = """\nUsage: closet scan Sources/*\n"""\n\n';

    expect(await reported(copyBetween(usage))).toStrictEqual([
      `${COPY_FILE}:5`,
      `${ORIGINAL_FILE}:7`,
    ]);
  });

  it('finds a copy with comment lines put into it', async () => {
    const dodged = total('totalAgain')
      .replace('    for line', '    // note\n    for line')
      .replace('    let tax', '    // note\n    let tax')
      .replace('    return sum + taxed + tax', '    // note\n$&');

    expect(await reported({ [COPY_FILE]: dodged })).toStrictEqual(FOUND);
  });

  it('joins three copies into one group', async () => {
    const files = {
      ...copyBetween(''),
      'ios/Sources/Third.swift': total('totalThird'),
    };

    expect(await reported(files)).toStrictEqual([
      `${COPY_FILE}:1`,
      'ios/Sources/Third.swift:1',
      `${ORIGINAL_FILE}:7`,
    ]);
  });

  it('does not report two package manifests as copies of each other', async () => {
    const files = {
      'ios/A/Package.swift': ORIGINAL,
      'ios/B/Package.swift': total('totalAgain'),
    };

    expect(await reported(files, ['ios/B/Package.swift'])).toStrictEqual([]);
  });

  it('scans a tracked file that an ignore file names', async () => {
    const files = {
      ...copyBetween(''),
      'ios/.ignore': 'Copy.swift\n',
      'ios/.gitignore': 'Copy.swift\n',
    };

    expect(
      await reported(files, [COPY_FILE], (root) =>
        exec('git', ['add', '--force', COPY_FILE], { cwd: root }),
      ),
    ).toStrictEqual(FOUND);
  });

  it.each(SUPPRESSING)(
    'the marker still suppresses, and the auditor flags it: %s',
    async (_label, before, after) => {
      const files = copyBetween(before, after);

      expect(await reported(files)).toStrictEqual([]);
      expect(auditedKinds(files[COPY_FILE] ?? '')).toContain('dupes-ignore');
    },
  );

  it.each(INERT)(
    'this spelling still suppresses nothing, and the auditor leaves it alone: %s',
    async (_label, before) => {
      const files = copyBetween(before);

      expect(await reported(files)).toHaveLength(2);
      expect(auditedKinds(files[COPY_FILE] ?? '')).not.toContain(
        'dupes-ignore',
      );
    },
  );

  it.each([
    ['ios/.jscpd.json', LOOSENED],
    ['ios/.config/jscpd.json', LOOSENED],
    ['ios/.config/.jscpd.json', LOOSENED],
    ['ios/package.json', JSON.stringify({ jscpd: { maxLines: 10 } })],
  ])(
    'a config at %s is still read, and the auditor holds that file',
    async (file, text) => {
      expect(
        await reported({ ...copyBetween(''), [file]: text }),
      ).toStrictEqual([]);
      expect(toolConfigAuditor(file, noLines, noSource)).toBeDefined();
    },
  );

  it.each([
    ['in a directory below the stack root', 'ios/Sources/.jscpd.json'],
    ['in the directory above it', '.jscpd.json'],
    ['under a name jscpd does not look for', 'ios/jscpd.json'],
    ['as an rc file', 'ios/.jscpdrc'],
  ])('a config %s is still not read', async (_label, file) => {
    expect(
      await reported({ ...copyBetween(''), [file]: LOOSENED }),
    ).toStrictEqual(FOUND);
  });

  it('a flag of the gate still wins over the same key in a config', async () => {
    const config = JSON.stringify({ minTokens: 5000, mode: 'strict' });

    expect(
      await reported({ ...copyBetween(''), 'ios/.jscpd.json': config }),
    ).toStrictEqual(FOUND);
  });
});
