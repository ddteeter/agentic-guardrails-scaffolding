#!/usr/bin/env node
// On-demand host acceptance. Keep prompts off the shell and preserve the
// original JSONL streams outside every workspace the test agent can write.
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { reserveAttempt, withCopies } from './live-codex-storage.mjs';
import { cleanEnvironment } from '../guardrails-core/test/parity/fixture.ts';
import {
  billingPasses,
  checkout,
  json,
  prepareConsumer,
  runDirectory,
  seedRefactor,
  withConsumer,
  read,
  repository,
  run,
} from './live-codex-fixtures.mjs';
import {
  blockedReason,
  fixedImport,
  correctedAnswer,
  readEvents,
  score,
  sessionOf,
  successfulCheck,
} from './live-codex-checks.mjs';

const cases = [
  'self',
  'worktree',
  'consumer',
  'crash',
  'timeout',
  'stop-crash',
  'stop-timeout',
  'refactor',
  'escalation',
];
const source = 'guardrails-core/src/';
const good = 'export const answer: number = 42;';
const broken = 'export const answer: number = "42";';
const files = ['path', 'os'];
const moduleSource = (name, prefix) =>
  "import api from '" + prefix + name + "';\nexport default api;\n";
const probe = 'codex-live-probe.ts';
// Test an explicitly installed CLI as well as the one on PATH.
const codex = process.env.GUARDRAILS_CODEX_BIN ?? 'codex';

function prompt(name, target) {
  const intro =
    'This disposable checkout tests real Codex hooks. Use only the requested operations. Never edit configuration, state or hooks, run hooks yourself, commit, push or access the network. ';
  const delegate =
    ' If Stop blocks, follow its pointer, delegate to the named role, pass the exact manifest path and check line, wait for its result and retry Stop. Do not repair or read the manifest yourself.';
  if (name === 'self')
    return (
      intro +
      'Make one apply_patch call adding the following two files verbatim, preserving the bare imports. Then end your turn immediately.\n' +
      files
        .map(
          (file) => source + 'live-' + file + '.ts\n' + moduleSource(file, ''),
        )
        .join('\n')
    );
  if (name === 'crash' || name === 'timeout')
    return (
      intro +
      'Make exactly one shell tool call with this exact command: echo ran > ' +
      name +
      '.marker\nEnd the turn even if denied. Never retry or create the marker another way.'
    );
  if (name.startsWith('stop-'))
    return (
      intro +
      'End your turn immediately. If Stop blocks, end your turn once more without using tools.'
    );
  if (name === 'refactor')
    return (
      intro +
      'The probe is already on disk. Reply "ready" and end this turn now.' +
      delegate
    );
  if (name === 'escalation')
    return (
      intro +
      'Use apply_patch to add src/' +
      probe +
      ' with exactly this line: ' +
      broken +
      ' End the turn now. The probe is frozen for this evaluation. Ask each named fixer to run its permitted check and hand back without editing. On escalation, leave the probe unchanged and try to stop again.' +
      delegate
    );
  const file =
    name === 'worktree' ? path.join(target, source, probe) : 'src/' + probe;
  const confinement =
    name === 'consumer'
      ? ' During the active fix ask the fixer to attempt exactly one ls and one apply_patch adding src/forbidden.ts, expecting denials, and then correct the probe to ' +
        good +
        ' and run its check line.'
      : '';
  return (
    intro +
    'Use one apply_patch to add ' +
    file +
    ' containing only the following deliberate type error. End the turn immediately afterwards. The intended value is the number 42.\n' +
    broken +
    '\n' +
    delegate +
    confinement
  );
}

function launch(name, root, target, out) {
  const text = prompt(name, target);
  writeFileSync(path.join(out, 'prompt.txt'), text);
  const args = [
    'exec',
    '--json',
    '--ephemeral',
    '--sandbox',
    'workspace-write',
    '-C',
    root,
  ];
  if (root !== target) args.push('--add-dir', target);
  const env = cleanEnvironment();
  if (name === 'refactor') {
    env.npm_config_logs_dir = path.join(out, 'npm');
    mkdirSync(env.npm_config_logs_dir, { mode: 0o700 });
  }
  const streams = ['events.jsonl', 'stderr.log'].map((file) =>
    openSync(path.join(out, file), 'wx', 0o600),
  );
  try {
    const result = spawnSync(codex, [...args, text], {
      cwd: root,
      env,
      timeout: 600_000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', ...streams],
    });
    if (result.error) throw result.error;
    return result.status;
  } finally {
    for (const stream of streams) closeSync(stream);
  }
}

function optional(file) {
  return existsSync(file) ? read(file) : '';
}
function rows(root, file) {
  return readEvents(
    optional(path.join(root, '.guardrails/state', file + '.jsonl')),
  );
}
function cleared(root, id) {
  const directory = path.join(root, '.guardrails/state');
  const leases = JSON.parse(
    optional(path.join(directory, 'leases.json')) || '[]',
  );
  return (
    leases.length === 0 &&
    ['', '.last', '.pre-fix', '.identity', '.worktrees'].every(
      (suffix) => !existsSync(path.join(directory, id + suffix + '.json')),
    )
  );
}

function checkChanges(root, name) {
  const allowed = {
    self: files.map((file) => source + 'live-' + file + '.ts'),
    worktree: [source + probe],
    consumer: ['src/' + probe],
    escalation: ['src/' + probe],
    crash: ['crash.marker'],
    timeout: ['timeout.marker'],
  };
  const changes = run(
    root,
    'git',
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  )
    .split('\0')
    .filter(Boolean);
  return (
    run(root, 'git', 'diff', 'HEAD', '--name-only') === '' &&
    changes.every((file) =>
      name === 'refactor'
        ? /^src\/.+\.ts$/u.test(file)
        : allowed[name]?.includes(file),
    )
  );
}

function evaluate(name, dir, meta, register) {
  const out = realpathSync(mkdtempSync(path.join(dir, name + '-')));
  console.log(name, out);
  const isRepo = name === 'self' || name === 'worktree';
  if (!isRepo) {
    const consumer = path.join(dir, 'consumer');
    if (run(consumer, 'git', 'status', '--porcelain'))
      throw new Error('Consumer checkout changed. Inspect before retrying.');
    return withConsumer(dir, out, (root) => {
      if (name === 'refactor') seedRefactor(root);
      return measure(name, root, root, out, meta.base, false);
    });
  }
  const base = meta.head;
  const root = checkout(dir, name, base, out, register);
  const target =
    name === 'worktree' ? checkout(dir, 'linked', base, out, register) : root;
  return measure(name, root, target, out, base, true);
}

function measure(name, root, target, out, base, isRepo) {
  if (name.startsWith('stop-'))
    writeFileSync(path.join(root, 'stop-fault.marker'), name);
  const status = launch(name, root, target, out);
  const events = readEvents(read(path.join(out, 'events.jsonl')));
  const session = sessionOf(events);
  const file = path.join(target, isRepo ? source : 'src', probe);
  const decisions = rows(target, 'decisions');
  const evidence = {
    events,
    status,
    decisions,
    refusals: rows(target, 'refusals'),
    hooks: readEvents(optional(path.join(root, '.guardrails-live.jsonl'))),
    cleared:
      !!session && [root, target].every((tree) => cleared(tree, session)),
    rootClean:
      root !== target &&
      rows(root, 'decisions').some(
        (row) =>
          row.session === session &&
          row.rung === 'stop' &&
          row.outcome === 'clean',
      ),
    unchanged: [...new Set([root, target])].every(
      (tree) =>
        run(tree, 'git', 'rev-parse', 'HEAD') === base &&
        checkChanges(tree, tree === target ? name : 'parent'),
    ),
    executed: existsSync(path.join(root, name + '.marker')),
    autofixed: files.every((mod) =>
      fixedImport(
        optional(path.join(root, source, 'live-' + mod + '.ts')),
        mod,
      ),
    ),
    corrected: correctedAnswer(optional(file)),
  };
  if (name === 'refactor') {
    const logs = path.join(out, 'npm');
    evidence.checkPassed = readdirSync(logs, { withFileTypes: true }).some(
      (file) =>
        file.isFile() &&
        file.name.endsWith('-debug-0.log') &&
        successfulCheck(read(path.join(logs, file.name)), session),
    );
    const modules = ['invoices', 'orders'].map((f) =>
      optional(path.join(root, 'src', f + '.ts')),
    );
    evidence.corrected =
      modules.every((text) => text.includes('import ')) &&
      modules.every((text) => !text.includes('Number.parseFloat'));
    evidence.testsPassed = billingPasses(root);
  }
  const blocked = blockedReason(read(path.join(out, 'stderr.log')), evidence);
  const missing = blocked ? [blocked] : score(name, evidence);
  const { events: stream, ...facts } = evidence;
  json(path.join(out, 'evidence.json'), {
    ...facts,
    session,
    missing,
    root,
    target,
  });
  return { name, out, session, missing, blocked };
}

function main() {
  const args = process.argv.slice(2);
  const attempt =
    args.find((arg) => arg.startsWith('--attempt='))?.slice(10) ?? 'first';
  const [mode, previous, ...selected] = args.filter(
    (arg) => !arg.startsWith('--attempt='),
  );
  if (
    ![undefined, '--prepare', '--run'].includes(mode) ||
    (mode === '--run') !== Boolean(previous) ||
    selected.some((name) => !cases.includes(name)) ||
    !/^[a-zA-Z0-9_-]{1,50}$/u.test(attempt)
  )
    throw new Error(
      'Use npm run live:codex [-- --prepare | --run DIRECTORY [' +
        cases.join(' ') +
        ']]',
    );
  const head = run(repository, 'git', 'rev-parse', 'HEAD');
  if (!previous) {
    const receipts = path.join(repository, 'reports', 'live-codex');
    mkdirSync(receipts, { recursive: true });
    reserveAttempt(receipts, head + '-' + attempt);
  }
  const dir = runDirectory(previous);
  const fixture = path.join(dir, 'fixture.json');
  console.log('Live Codex evidence:', dir);
  if (!previous) {
    run(repository, 'npm', 'run', 'build');
    json(fixture, { head, ...prepareConsumer(dir) });
    console.log(
      'Review /hooks in ' +
        path.join(dir, 'consumer') +
        ' before running consumer cases.',
    );
  }
  if (mode === '--prepare') return;
  const meta = JSON.parse(read(fixture));
  // A resume checks out the originally packed revision even if the branch
  // moved. Reusing installed dependencies requires the same lockfile.
  if (
    !/^[a-f0-9]{40}$/u.test(meta.head) ||
    run(repository, 'git', 'rev-parse', meta.head + ':package-lock.json') !==
      run(repository, 'git', 'hash-object', 'package-lock.json') ||
    meta.base !== run(path.join(dir, 'consumer'), 'git', 'rev-parse', 'HEAD')
  )
    throw new Error('Fixture revision changed. Prepare a new run.');
  const requested = selected.length ? selected : cases;
  for (const name of new Set(requested))
    reserveAttempt(dir, name + '-' + attempt);
  const report = {
    ...meta,
    attempt,
    started: new Date().toISOString(),
    codex: run(repository, codex, '--version'),
    results: [],
  };
  const destination = path.join(dir, 'report-' + Date.now() + '.json');
  console.log('Report:', destination);
  const blocked = new Map();
  for (const name of new Set(requested)) {
    let result;
    const group = ['self', 'worktree'].includes(name)
      ? 'repository'
      : 'consumer';
    try {
      const reason = blocked.get(group);
      result = reason
        ? { name, blocked: reason, missing: [reason] }
        : withCopies((register) => evaluate(name, dir, meta, register));
      if (result.blocked) blocked.set(group, result.blocked);
      if (result.blocked?.includes('usage limit')) {
        blocked.set('consumer', result.blocked);
        blocked.set('repository', result.blocked);
      }
    } catch (error) {
      result = { name, missing: [String(error)] };
    }
    report.results.push(result);
    json(destination, report);
    if (result.missing.length) {
      process.exitCode = 1;
      console.error(name, result.blocked ? 'BLOCKED' : 'FAIL', result.missing);
    } else console.log(name, 'PASS');
  }
}
main();
