import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Exec, spawnExec } from '../src/exec.js';
import {
  type FixerReadResult,
  runList,
  runRead,
  runSearch,
} from '../src/fixer-read.js';

/**
What happens around the next `openSync`: what another program does between
the check of a path and the read of it. `movedDisk` answers for the first file
opened as if it were on another disk.
*/
const around = vi.hoisted(() => ({
  before: undefined as (() => void) | undefined,
  after: undefined as (() => void) | undefined,
  movedDisk: false,
  opened: [] as number[],
  closed: [] as number[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    openSync: (...given: Parameters<typeof original.openSync>) => {
      const { before, after } = around;
      around.before = undefined;
      around.after = undefined;
      before?.();
      const descriptor = original.openSync(...given);
      around.opened.push(descriptor);
      after?.();
      return descriptor;
    },
    fstatSync: (descriptor: number) => {
      const stats = original.fstatSync(descriptor);
      stats.dev += around.movedDisk && descriptor === around.opened[0] ? 1 : 0;
      return stats;
    },
    closeSync: (descriptor: number) => {
      original.closeSync(descriptor);
      around.closed.push(descriptor);
    },
  };
});

/**
A trap for any git call that INHERITS this worker's environment: with
`GIT_DIR` pointing nowhere, a call that does not strip `GIT_*` fails rather
than reading -- or under a hook, writing -- the real repository. Every
command under test strips it, and so does `git()` below.
*/
process.env.GIT_DIR = path.join(tmpdir(), 'guardrails-no-such-git-dir');

const TRUNCATED = '… truncated: narrow the path or pattern';

let root: string;
let outside: string;

function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
}

async function git(...args: string[]): Promise<string> {
  const result = await spawnExec('git', args, {
    cwd: root,
    env: cleanEnvironment(),
  });
  return result.stdout.trim();
}

function write(relative: string, content: string | Buffer): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-fixer-read-'));
  outside = mkdtempSync(path.join(tmpdir(), 'guardrails-fixer-outside-'));
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test');
  await git('config', 'commit.gpgsign', 'false');
  write('.gitignore', 'ignored/\n');
  write('src/a.ts', 'export const needle = 1;\nexport const hay = 2;\n');
  write('lib/b.ts', 'const needle = 3;\n');
  await git('add', '-A');
  await git('commit', '-q', '--no-verify', '-m', 'init');
});

afterEach(() => {
  around.before = undefined;
  around.after = undefined;
  around.movedDisk = false;
  around.opened = [];
  around.closed = [];
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function search(...arguments_: string[]) {
  return runSearch({ exec: spawnExec, root, arguments: arguments_ });
}

function list(...arguments_: string[]) {
  return runList({ exec: spawnExec, root, arguments: arguments_ });
}

function read(...arguments_: string[]) {
  return Promise.resolve(
    runRead({ exec: spawnExec, root, arguments: arguments_ }),
  );
}

/**
`count` lines, each `prefix` and its 1-based number.
*/
function numbered(count: number, prefix: string): string {
  return Array.from(
    { length: count },
    (_, index) => `${prefix}${index + 1}\n`,
  ).join('');
}

/**
A file whose line `n` is the number `n` padded with `x` to `widths[n - 1]`
characters: `read` prints each as 6 columns of number, a tab, the text and a
newline, so a width of 1016 prints 1024 bytes.
*/
function wide(widths: readonly number[]): string {
  return widths
    .map((width, index) => `${String(index + 1).padEnd(width, 'x')}\n`)
    .join('');
}

/**
An exec whose git never starts.
*/
const NO_GIT: Exec = () =>
  Promise.resolve({ code: 1, stdout: '', stderr: '', spawnFailed: true });

/**
An exec whose git fails.
*/
const FAILING_GIT: Exec = () =>
  Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: no\n' });

async function stdoutOf(running: Promise<FixerReadResult>): Promise<string> {
  const { stdout } = await running;
  return stdout;
}

async function codeOf(running: Promise<FixerReadResult>): Promise<number> {
  const { code } = await running;
  return code;
}

async function linesOf(running: Promise<FixerReadResult>): Promise<string[]> {
  const stdout = await stdoutOf(running);
  return stdout.split('\n');
}

describe('runSearch', () => {
  it('prints each match as file:line:text and exits 0', async () => {
    expect(await search('needle')).toEqual({
      code: 0,
      stdout:
        'lib/b.ts:1:const needle = 3;\nsrc/a.ts:1:export const needle = 1;\n',
      stderr: '',
    });
  });

  it('reads the pattern as an extended regex', async () => {
    const result = await search('needle|hay', 'src');
    expect(result.stdout).toBe(
      'src/a.ts:1:export const needle = 1;\nsrc/a.ts:2:export const hay = 2;\n',
    );
  });

  it('searches only under the path it is given', async () => {
    expect(await stdoutOf(search('needle', 'lib'))).toBe(
      'lib/b.ts:1:const needle = 3;\n',
    );
  });

  it('takes a file as the path', async () => {
    expect(await stdoutOf(search('needle', 'src/a.ts'))).toBe(
      'src/a.ts:1:export const needle = 1;\n',
    );
  });

  it('takes the checkout itself as the path', async () => {
    expect(await codeOf(search('hay', '.'))).toBe(0);
  });

  it('exits 1 with nothing printed when nothing matches', async () => {
    expect(await search('absent-word')).toEqual({
      code: 1,
      stdout: '',
      stderr: '',
    });
  });

  it('takes a pattern that starts with a dash as a pattern', async () => {
    write('src/c.ts', 'x --flag y\n');
    expect(await stdoutOf(search('--flag'))).toBe('src/c.ts:1:x --flag y\n');
  });

  it('sees a new file git does not track yet', async () => {
    write('src/new.ts', 'const needle = 4;\n');
    expect(await stdoutOf(search('needle', 'src'))).toContain(
      'src/new.ts:1:const needle = 4;',
    );
  });

  it('does not see an ignored file', async () => {
    write('ignored/c.ts', 'const needle = 5;\n');
    expect(await stdoutOf(search('needle'))).not.toContain('ignored/');
  });

  it('skips a binary file', async () => {
    write('src/blob.bin', Buffer.from('needle\0needle\n'));
    expect(await stdoutOf(search('needle', 'src'))).not.toContain('blob.bin');
  });

  it('prints 200 lines and no marker for exactly 200 matches', async () => {
    write('many.txt', numbered(200, 'hit '));
    const lines = await linesOf(search('hit', 'many.txt'));
    expect(lines).toHaveLength(201);
    expect(lines.at(-2)).toBe('many.txt:200:hit 200');
    expect(lines.at(-1)).toBe('');
  });

  it('stops at 200 lines and says it cut the output', async () => {
    write('many.txt', numbered(201, 'hit '));
    const result = await search('hit', 'many.txt');
    const lines = result.stdout.split('\n');
    expect(result.code).toBe(0);
    expect(lines.slice(199, 202)).toEqual([
      'many.txt:200:hit 200',
      TRUNCATED,
      '',
    ]);
  });

  it('stops at 64 KiB and says it cut the output', async () => {
    write('wide.txt', numbered(100, `hit ${'x'.repeat(1000)} `));
    const { stdout } = await search('hit', 'wide.txt');
    const body = stdout.slice(0, stdout.indexOf(TRUNCATED));
    expect(stdout.endsWith(`${TRUNCATED}\n`)).toBe(true);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024 - 1100);
  });

  it('exits 2 on a pattern git cannot compile', async () => {
    const result = await search('a(');
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toBe('');
  });

  it.each([
    ['no arguments', []],
    ['three arguments', ['needle', 'src', 'lib']],
  ])('exits 2 on %s', async (_label, arguments_) => {
    const result = await search(...arguments_);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      'guardrails: search takes a pattern and at most one path.\n',
    );
  });

  it('exits 2 when git cannot be started', async () => {
    const result = await runSearch({
      exec: NO_GIT,
      root,
      arguments: ['needle'],
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe('guardrails: git could not be started.\n');
  });

  it('runs git in the checkout, with no GIT_ variables, no stdin and no fsmonitor', async () => {
    const calls: Parameters<Exec>[] = [];
    const recording: Exec = (command, args, options) => {
      calls.push([command, args, options]);
      return Promise.resolve({ code: 1, stdout: '', stderr: '' });
    };
    await runSearch({ exec: recording, root, arguments: ['x'] });
    const [command, args, options] = calls[0] ?? [];
    expect(command).toBe('git');
    expect(args).toEqual([
      '-c',
      'core.fsmonitor=false',
      '--literal-pathspecs',
      'grep',
      '-n',
      '-I',
      '-E',
      '--untracked',
      '--no-textconv',
      '-e',
      'x',
      '--',
      '.',
    ]);
    expect(options?.cwd).toBe(root);
    expect(options?.input).toBe('');
    expect(
      Object.keys(options?.env ?? {}).filter((key) => key.startsWith('GIT_')),
    ).toEqual([]);
    expect(options?.env?.PATH).toBe(process.env.PATH);
  });
});

/**
The paths every command refuses, and why.
*/
const REFUSED_PATHS: readonly (readonly [string, () => string])[] = [
  ['a path above the checkout', () => '../'],
  ['a path that climbs out', () => 'src/../../x'],
  ['an absolute path outside', () => outside],
  ['the .git directory', () => '.git'],
  ['a file in .git', () => '.git/config'],
  ['a missing path', () => 'src/missing.ts'],
  [
    'a symlink out of the checkout',
    () => {
      writeFileSync(path.join(outside, 'secret.txt'), 'needle\n');
      symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link'));
      return 'link';
    },
  ],
  [
    'a symlinked directory out of the checkout',
    () => {
      writeFileSync(path.join(outside, 'secret.txt'), 'needle\n');
      symlinkSync(outside, path.join(root, 'out'));
      return 'out/secret.txt';
    },
  ],
];

describe('the commands refuse paths outside the checkout', () => {
  it.each(REFUSED_PATHS)('search refuses %s', async (_label, make) => {
    const argument = make();
    expect(await search('needle', argument)).toEqual({
      code: 2,
      stdout: '',
      stderr:
        `guardrails: ${argument} is not a path in this checkout ` +
        '(outside it, inside .git, or missing).\n',
    });
  });

  it.each(REFUSED_PATHS)('read refuses %s', async (_label, make) => {
    const argument = make();
    expect(await read(argument)).toEqual({
      code: 2,
      stdout: '',
      stderr:
        `guardrails: ${argument} is not a path in this checkout ` +
        '(outside it, inside .git, or missing).\n',
    });
  });

  it('allows a symlink that stays inside the checkout', async () => {
    symlinkSync(path.join(root, 'src', 'a.ts'), path.join(root, 'inner'));
    expect(await stdoutOf(read('inner'))).toBe(
      '     1\texport const needle = 1;\n     2\texport const hay = 2;\n',
    );
  });

  it('allows an absolute path inside the checkout', async () => {
    expect(await codeOf(read(path.join(root, 'lib', 'b.ts')))).toBe(0);
  });

  it('allows a path through the checkout’s real path', async () => {
    const real = realpathSync(root);
    expect(await codeOf(read(path.join(real, 'lib', 'b.ts')))).toBe(0);
  });

  it('refuses a nested checkout’s .git', async () => {
    write('nested/.git/config', '[core]\n');
    expect(await codeOf(read('nested/.git/config'))).toBe(2);
  });

  it('allows a file whose name only starts with .git', async () => {
    expect(await stdoutOf(read('.gitignore'))).toBe('     1\tignored/\n');
  });
});

describe('runList', () => {
  it('lists tracked and untracked files, sorted, and exits 0', async () => {
    write('a-untracked.ts', '');
    expect(await list()).toEqual({
      code: 0,
      stdout: '.gitignore\na-untracked.ts\nlib/b.ts\nsrc/a.ts\n',
      stderr: '',
    });
  });

  it('leaves out ignored files', async () => {
    write('ignored/c.ts', '');
    expect(await stdoutOf(list())).not.toContain('ignored/');
  });

  it('lists a conflicted file once', async () => {
    await git('checkout', '-q', '-b', 'side');
    write('lib/b.ts', 'side\n');
    await git('commit', '-q', '--no-verify', '-am', 'side');
    await git('checkout', '-q', 'main');
    write('lib/b.ts', 'main\n');
    await git('commit', '-q', '--no-verify', '-am', 'main');
    await git('merge', '-q', 'side');
    expect(await stdoutOf(list('lib/*'))).toBe('lib/b.ts\n');
  });

  it('filters by a glob', async () => {
    write('src/deep/c.ts', '');
    write('src/d.js', '');
    expect(await stdoutOf(list('src/**/*.ts'))).toBe(
      'src/a.ts\nsrc/deep/c.ts\n',
    );
  });

  it('exits 1 with nothing printed when the glob matches nothing', async () => {
    expect(await list('*.rs')).toEqual({ code: 1, stdout: '', stderr: '' });
  });

  it('stops at 200 lines and says it cut the output', async () => {
    for (let index = 0; index < 201; index += 1) {
      write(`many/f${String(index).padStart(3, '0')}.txt`, '');
    }
    const lines = await linesOf(list('many/*'));
    expect(lines.slice(199)).toEqual(['many/f199.txt', TRUNCATED, '']);
  });

  it('exits 2 on more than one argument', async () => {
    expect(await list('a', 'b')).toEqual({
      code: 2,
      stdout: '',
      stderr: 'guardrails: list takes at most one glob.\n',
    });
  });

  it('exits 2 when git fails', async () => {
    expect(await runList({ exec: FAILING_GIT, root, arguments: [] })).toEqual({
      code: 2,
      stdout: '',
      stderr: 'fatal: no\n',
    });
  });

  it('runs git in the checkout, with no GIT_ variables, no stdin and no fsmonitor', async () => {
    const calls: Parameters<Exec>[] = [];
    const recording: Exec = (command, args, options) => {
      calls.push([command, args, options]);
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    };
    await runList({ exec: recording, root, arguments: [] });
    const [command, args, options] = calls[0] ?? [];
    expect(command).toBe('git');
    expect(args).toEqual([
      '-c',
      'core.fsmonitor=false',
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ]);
    expect(options?.cwd).toBe(root);
    expect(options?.input).toBe('');
    expect(
      Object.keys(options?.env ?? {}).filter((key) => key.startsWith('GIT_')),
    ).toEqual([]);
  });
});

/**
`relative` moved aside, and a link to `target` put in its place.
*/
function swapForLink(relative: string, target: string): void {
  const at = path.join(root, relative);
  renameSync(at, `${at}.old`);
  symlinkSync(target, at);
}

function swapBack(relative: string): void {
  const at = path.join(root, relative);
  rmSync(at);
  renameSync(`${at}.old`, at);
}

describe('runRead', () => {
  it('prints the file as numbered lines and exits 0', async () => {
    expect(await read('src/a.ts')).toEqual({
      code: 0,
      stdout:
        '     1\texport const needle = 1;\n     2\texport const hay = 2;\n',
      stderr: '',
    });
  });

  it('prints a last line that has no newline', async () => {
    write('c.txt', 'one\ntwo');
    expect(await stdoutOf(read('c.txt'))).toBe('     1\tone\n     2\ttwo\n');
  });

  it('prints nothing for an empty file', async () => {
    write('empty.txt', '');
    expect(await read('empty.txt')).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });
  });

  it('prints from a line to the end', async () => {
    write('c.txt', numbered(5, 'line '));
    expect(await stdoutOf(read('c.txt', '4'))).toBe(
      '     4\tline 4\n     5\tline 5\n',
    );
  });

  it('prints a range, and says where to go on', async () => {
    write('c.txt', numbered(5, 'line '));
    expect(await stdoutOf(read('c.txt', '2', '3'))).toBe(
      '     2\tline 2\n     3\tline 3\n' +
        '… lines 2-3 of 5; next: read c.txt 4\n',
    );
  });

  it('prints one line', async () => {
    write('c.txt', numbered(5, 'line '));
    expect(await stdoutOf(read('c.txt', '5', '5'))).toBe('     5\tline 5\n');
  });

  it('stops a range at the end of the file', async () => {
    write('c.txt', numbered(3, 'line '));
    expect(await stdoutOf(read('c.txt', '2', '90'))).toBe(
      '     2\tline 2\n     3\tline 3\n',
    );
  });

  it('prints 400 lines at most, and says where to go on', async () => {
    write('long.txt', numbered(450, 'line '));
    const lines = await linesOf(read('long.txt'));
    expect(lines).toHaveLength(402);
    expect(lines.slice(399)).toEqual([
      '   400\tline 400',
      '… lines 1-400 of 450; next: read long.txt 401',
      '',
    ]);
  });

  it('prints exactly 400 lines with no note', async () => {
    write('long.txt', numbered(400, 'line '));
    const lines = await linesOf(read('long.txt'));
    expect(lines).toHaveLength(401);
    expect(lines.at(-2)).toBe('   400\tline 400');
  });

  it('caps a range wider than 400 lines', async () => {
    write('long.txt', numbered(900, 'line '));
    const lines = await linesOf(read('long.txt', '10', '900'));
    expect(lines.slice(399)).toEqual([
      '   409\tline 409',
      '… lines 10-409 of 900; next: read long.txt 410',
      '',
    ]);
  });

  it('prints exactly 64 KiB with no note', async () => {
    // Each printed line is 6 columns of number, a tab, 1016 characters and a
    // newline: 1024 bytes, so 64 of them are 64 KiB.
    write('wide.txt', wide(Array.from({ length: 64 }, () => 1016)));
    const { stdout } = await read('wide.txt');
    expect(Buffer.byteLength(stdout)).toBe(64 * 1024);
  });

  it('stops at 64 KiB, and says where to go on', async () => {
    write('wide.txt', wide(Array.from({ length: 65 }, () => 1016)));
    const lines = await linesOf(read('wide.txt'));
    expect(lines).toHaveLength(66);
    expect(lines.at(-2)).toBe('… lines 1-64 of 65; next: read wide.txt 65');
  });

  it('leaves out a line that would end one byte past 64 KiB', async () => {
    // Each line's newline counts: 63 lines of 1024 bytes and one of 1025.
    write('wide.txt', wide([...Array.from({ length: 63 }, () => 1016), 1017]));
    const lines = await linesOf(read('wide.txt'));
    expect(lines).toHaveLength(65);
    expect(lines.at(-2)).toBe('… lines 1-63 of 64; next: read wide.txt 64');
  });

  it('refuses a binary file', async () => {
    write('blob.bin', Buffer.from('text\0more\n'));
    expect(await read('blob.bin')).toEqual({
      code: 2,
      stdout: '',
      stderr: 'guardrails: blob.bin is binary; refusing to print it.\n',
    });
  });

  it('reads a file whose NUL comes after the first 8 KiB', async () => {
    write('late.txt', `${'a'.repeat(8192)}\0\n`);
    expect(await codeOf(read('late.txt'))).toBe(0);
  });

  it('refuses a file with a NUL as the last of its first 8 KiB', async () => {
    write('edge.txt', `${'a'.repeat(8191)}\0\n`);
    expect(await codeOf(read('edge.txt'))).toBe(2);
  });

  it('refuses a directory', async () => {
    expect(await read('src')).toEqual({
      code: 2,
      stdout: '',
      stderr: 'guardrails: src is not a file.\n',
    });
  });

  describe('when the path changes after it was checked', () => {
    beforeEach(() => {
      writeFileSync(path.join(outside, 'a.ts'), 'SECRET\n');
    });

    const refused = {
      code: 2,
      stdout: '',
      stderr: 'guardrails: src/a.ts is not a file.\n',
    };

    it('does not read through a link put in place of the file', async () => {
      around.before = () => {
        swapForLink('src/a.ts', path.join(outside, 'a.ts'));
      };
      expect(await read('src/a.ts')).toEqual(refused);
    });

    it('does not read through a link put in place of its directory', async () => {
      around.before = () => {
        swapForLink('src', outside);
      };
      expect(await read('src/a.ts')).toEqual(refused);
    });

    it('does not read a file opened through a link that is gone again', async () => {
      around.before = () => {
        swapForLink('src', outside);
      };
      around.after = () => {
        swapBack('src');
      };
      expect(await read('src/a.ts')).toEqual(refused);
    });

    it('does not take the same file number on another disk for the same file', async () => {
      around.movedDisk = true;
      expect(await read('src/a.ts')).toEqual(refused);
    });
  });

  it.each([
    ['a file it printed', 'src/a.ts', 0],
    ['a directory it refused', 'src', 2],
  ])('closes %s', async (_label, file, code) => {
    const result = await read(file);
    expect(result.code).toBe(code);
    expect(around.opened).not.toEqual([]);
    // The last one opened is the first one closed.
    expect(around.closed).toEqual(around.opened.toReversed());
  });

  it('refuses a start past the end', async () => {
    expect(await read('lib/b.ts', '3')).toEqual({
      code: 2,
      stdout: '',
      stderr: 'guardrails: lib/b.ts has 1 line(s).\n',
    });
  });

  it.each([
    ['no arguments', []],
    ['four arguments', ['lib/b.ts', '1', '2', '3']],
    ['a start that is not a number', ['lib/b.ts', 'x']],
    ['a start of 0', ['lib/b.ts', '0']],
    ['a negative start', ['lib/b.ts', '-1']],
    ['a fractional start', ['lib/b.ts', '1.5']],
    ['an end that is not a number', ['lib/b.ts', '1', 'y']],
    ['an end before the start', ['lib/b.ts', '3', '2']],
  ])('exits 2 on %s', async (_label, arguments_) => {
    expect(await read(...arguments_)).toEqual({
      code: 2,
      stdout: '',
      stderr:
        'guardrails: read takes a file, then optionally a first and a last ' +
        'line number (from 1).\n',
    });
  });
});
