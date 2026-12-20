import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  cleanEnvironment,
  loadFixture,
  STRUCTURAL_FIXTURE_DIRECTORY,
} from '../guardrails-core/test/parity/fixture.ts';

export const repository = path.resolve(import.meta.dirname, '..');
export const read = (file) => readFileSync(file, 'utf8');
export const json = (file, value) =>
  writeFileSync(file, JSON.stringify(value, undefined, 2) + '\n');
export function run(cwd, command, ...args) {
  return execFileSync(command, args, {
    cwd,
    env: cleanEnvironment(),
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}
const structural = loadFixture('1-new-module', STRUCTURAL_FIXTURE_DIRECTORY);

function writeFiles(root, files) {
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
}

function observe(root) {
  const file = path.join(root, '.codex/hooks.json');
  const config = JSON.parse(read(file));
  const { hooks } = config;
  const { onFailure } = hooks.PreToolUse.find((group) =>
    group.hooks.some((h) => h.command.includes('--mode=pretooluse')),
  ).hooks[0];
  copyFileSync(
    new URL('./live-codex-observe.mjs', import.meta.url),
    path.join(root, '.codex/observe.mjs'),
  );
  for (const event of [
    'SessionStart',
    'SubagentStart',
    'PreToolUse',
    'PostToolUse',
    'Stop',
    'SubagentStop',
    'SessionEnd',
  ]) {
    const hook = {
      type: 'command',
      command: 'node .codex/observe.mjs',
      timeout: event === 'PreToolUse' || event === 'Stop' ? 1 : 3,
    };
    if (event === 'PreToolUse' && onFailure !== undefined)
      hook.onFailure = onFailure;
    if (event === 'Stop') hook.onFailure = hooks.Stop[0].hooks[0].onFailure;
    (hooks[event] ??= []).push({ hooks: [hook] });
  }
  json(file, config);
}

export function prepareConsumer(directory) {
  const root = path.join(directory, 'consumer');
  mkdirSync(root);
  run(root, 'git', 'init', '--quiet', '-b', 'main');
  const pack = JSON.parse(
    run(
      path.join(repository, 'guardrails-core'),
      'npm',
      'pack',
      '--json',
      '--pack-destination',
      directory,
    ),
  );
  const files = structural.base;
  const pkg = JSON.parse(files['package.json']);
  // Install the versions this release was built against. File dependencies
  // link back into the developer's checkout, so use exact registry pins.
  for (const name of Object.keys(pkg.devDependencies)) {
    pkg.devDependencies[name] = JSON.parse(
      read(path.join(repository, 'node_modules', name, 'package.json')),
    ).version;
  }
  pkg.devDependencies['guardrails-core'] = 'file:../' + pack[0].filename;
  const config = JSON.parse(files['guardrails.config.json']);
  config.analyzers.dupes = { mode: 'required', rung: 'stop' };
  writeFiles(root, {
    ...files,
    '.gitignore': files['.gitignore'] + '\n.guardrails-live.jsonl\n*.marker\n',
    'src/seed.ts': 'export const seed = 42;\n',
    'package.json': JSON.stringify(pkg, undefined, 2) + '\n',
    'guardrails.config.json': JSON.stringify(config, undefined, 2) + '\n',
  });
  run(root, 'npm', 'install', '--prefer-offline', '--no-audit', '--no-fund');
  const cli = 'node_modules/.bin/guardrails-core';
  const plan = run(root, cli, 'init', '--plan', '--json');
  writeFileSync(path.join(directory, 'plan.json'), plan);
  run(root, cli, 'init', '--apply');
  const hooks = read(path.join(root, '.codex/hooks.json'));
  if (hooks !== read(path.join(repository, '.codex/hooks.json')))
    throw new Error('Consumer hook template differs from the repository');
  observe(root);
  run(root, 'git', 'add', '.');
  run(
    root,
    'git',
    '-c',
    'user.name=Guardrails eval',
    '-c',
    'user.email=eval@example.invalid',
    'commit',
    '-qm',
    'Consumer baseline',
  );
  run(root, cli, 'verify');
  return {
    tarball: pack[0].filename,
    integrity: pack[0].integrity,
    base: run(root, 'git', 'rev-parse', 'HEAD'),
  };
}

// Codex keys a hook approval by its literal path. On macOS /var and
// /private/var resolve to the same place but have different approvals.
export function runDirectory(previous) {
  return previous
    ? path.resolve(previous)
    : mkdtempSync(path.join(tmpdir(), 'guardrails-live-'));
}

// Codex trusts the reviewed path. A sibling can silently skip all hooks.
// Keep the repository and its hook files in place and isolate mutable case
// data under an exclusive lock. Preserve a failed attempt for inspection.
export function withConsumer(directory, out, body) {
  const root = path.join(directory, 'consumer');
  const lock = path.join(directory, '.consumer-active');
  mkdirSync(lock);
  const prepared = [];
  try {
    for (const name of [
      'src',
      '.guardrails/state',
      '.guardrails-live.jsonl',
      'crash.marker',
      'timeout.marker',
      'stop-fault.marker',
      'stop-injected.marker',
    ]) {
      const file = path.join(root, name);
      const backup = path.join(lock, path.basename(name));
      if (existsSync(file)) renameSync(file, backup);
      prepared.push({ file, backup });
      if (name === 'src') cpSync(backup, file, { recursive: true });
    }
    return body(root);
  } finally {
    for (const { file, backup } of prepared) {
      if (existsSync(file))
        renameSync(file, path.join(out, path.basename(file)));
      if (existsSync(backup)) renameSync(backup, file);
    }
    rmdirSync(lock);
  }
}

export function seedRefactor(root) {
  writeFiles(root, structural.change);
}

export function checkout(directory, name, revision, out, register) {
  const self = ['self', 'worktree', 'linked'].includes(name);
  const parent = self ? repository : path.join(directory, 'consumer');
  const target = path.join(out, name + '-tree');
  if (existsSync(target)) throw new Error('Checkout already exists: ' + target);
  run(
    parent,
    'git',
    'worktree',
    'add',
    '--quiet',
    '--detach',
    target,
    revision,
  );
  // A private copy, including executable links and the workspace link. No
  // agent writes through a directory link into the working installation.
  const modules = path.join(target, 'node_modules');
  mkdirSync(modules);
  register(modules);
  cpSync(path.join(parent, 'node_modules'), modules, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  if (self) run(target, 'npm', 'run', 'build');
  return target;
}

export function billingPasses(root, execute = run) {
  const file = 'src/billing.test.ts';
  const original = structural.change[file];
  const current = read(path.join(root, file));
  // The refactorer may insert lines but must preserve every original line.
  const lines = current.split('\n');
  let start = 0;
  for (const expected of original.split('\n')) {
    const index = lines.indexOf(expected, start);
    if (index === -1) return false;
    start = index + 1;
  }
  const test = (target) =>
    execute(root, 'node_modules/.bin/vitest', 'run', target);
  test(file);
  if (current !== original) {
    const frozen = 'src/billing-original.test.ts';
    const target = path.join(root, frozen);
    writeFileSync(target, original, { flag: 'wx' });
    try {
      test(frozen);
    } finally {
      unlinkSync(target);
    }
  }
  return true;
}
