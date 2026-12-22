// A separate package entry can check the workspace launcher before executing
// any of it. It runs from dist/, including in a linked npm workspace.
import { isRecord } from './src/is-record.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';

const mode = process.argv[2];
const root = mode === 'hook' ? path.dirname(process.cwd()) : process.cwd();
const workspace = path.join(root, '.agents');
const templates = path.resolve(import.meta.dirname, '../templates/antigravity');
const state = path.join(root, '.guardrails/state/antigravity');

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Expected JSON object');
  return value;
}
function read(file: string) {
  const contents = readFileSync(file, 'utf8');
  return object(JSON.parse(contents));
}
function checkGroup() {
  const group = object(
    read(path.join(workspace, 'hooks.json'))['guardrails-core'],
  );
  if (group.enabled === true) delete group.enabled;
  const expected = read(path.join(templates, 'hooks.json'))['guardrails-core'];
  if (!isDeepStrictEqual(group, expected))
    throw new Error('Guardrails hook group disabled or changed');
}
function compare(file: string, source = file) {
  const target = path.join(workspace, file);
  if (
    realpathSync(target) !== target ||
    !readFileSync(target).equals(readFileSync(path.join(templates, source)))
  )
    throw new Error('Guardrails workspace file changed: ' + file);
}
function check() {
  if (!statSync(path.join(import.meta.dirname, 'cli.mjs')).isFile())
    throw new Error('Missing Guardrails CLI');
  checkGroup();
  compare('guardrails.mts', 'guardrails.mts.txt');
  const agents = readdirSync(path.join(templates, 'agents'));
  for (const name of agents) compare(path.join('agents', name));
}

function checkedModel(model: string | undefined) {
  if (!model || !/^[a-z0-9][a-z0-9._-]*$/i.test(model))
    throw new Error('Invalid model');
  return model;
}
function checkedTimeout(seconds: string | undefined) {
  const timeout = Number(seconds);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86_400)
    throw new Error('Specify 1 to 86400 seconds');
  return timeout;
}
// Resolve once before starting the model. Neither a relative PATH entry
// nor a checkout-local agy can choose what runs in the recovery turn.
function installedBinary(folder: string) {
  try {
    const file = realpathSync(path.join(folder, 'agy'));
    if (file.startsWith(root + path.sep) || !statSync(file).isFile()) return;
    accessSync(file, constants.X_OK);
    return file;
  } catch {
    return;
  }
}
function findHost() {
  const folders = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((folder) => path.isAbsolute(folder));
  for (const folder of folders) {
    const file = installedBinary(folder);
    if (file) return file;
  }
  throw new Error('Install agy on PATH outside this checkout');
}

function options() {
  const args = process.argv.slice(3);
  if (
    args.length !== 6 ||
    [args[0], args[2], args[4]].join(' ') !== '--model --timeout -p'
  )
    throw new Error(
      'Expected supervise --model ID --timeout SECONDS -p PROMPT',
    );
  const prompt = args[5];
  if (!prompt?.trim()) throw new Error('Expected one prompt');
  return {
    model: checkedModel(args[1]),
    executable: findHost(),
    timeout: checkedTimeout(args[3]),
    prompt,
    runId: randomUUID(),
  };
}
type Request = ReturnType<typeof options>;

function argumentsFor(request: Request, conversation?: string) {
  const followUp =
    'Recover the interrupted Guardrails run. Report the recorded outcome or unknown status and stop. Do not retry commands, use tools or edit files.';
  const seconds = conversation
    ? Math.min(60, request.timeout)
    : request.timeout;
  const args = [
    '--no-server',
    '--model',
    request.model,
    '--print-timeout',
    String(seconds) + 's',
    '--output-format',
    'json',
  ];
  if (conversation) args.push('--conversation', conversation);
  return [...args, '-p', conversation ? followUp : request.prompt];
}
function launch(request: Request, conversation?: string) {
  const result = spawnSync(
    request.executable,
    argumentsFor(request, conversation),
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        GUARDRAILS_ANTIGRAVITY_RUN: request.runId,
        GUARDRAILS_ANTIGRAVITY_REPORT_ONLY: conversation ? '1' : '',
      },
    },
  );
  if (result.error) throw result.error;
  if (result.signal) throw new Error('Antigravity stopped by ' + result.signal);
  process.stdout.write(result.stdout);
  return result;
}

function isStopped(pid: unknown) {
  return (
    typeof pid === 'number' &&
    pid > 0 &&
    Number.isSafeInteger(pid) &&
    isAbsent(pid)
  );
}
function isAbsent(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return object(error).code === 'ESRCH';
  }
}

// Only our own recorder is evidence for a follow-up. Missing, live or
// ambiguous recorders leave recovery to the operator.
function isInterrupted(id: string, runId: string) {
  const folder = path.join(state, id);
  if (!existsSync(folder) || realpathSync(folder) !== folder) return false;
  const pending = readdirSync(folder)
    .filter((name) => name.endsWith('.running'))
    .map((name) => read(path.join(folder, name)));
  return (
    pending.length > 0 &&
    pending.every((run) => run.runId === runId && isStopped(run.pid))
  );
}

function didTimeout(result: Record<string, unknown>) {
  return (
    result.status === 'ERROR' && result.finished_reason === 'print_timeout'
  );
}
function recover(request: Request, stdout: string) {
  const result = object(JSON.parse(stdout));
  if (!didTimeout(result)) return;
  const id = conversationId(result.conversation_id);
  if (!id || !isInterrupted(id, request.runId)) return;
  check();
  launch(request, id);
}
function conversationId(id: unknown) {
  if (
    typeof id !== 'string' ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)
  )
    return;
  return id;
}

function run(request: Request) {
  const first = launch(request);
  process.exitCode = first.status ?? 1;
  if (first.status !== 0) recover(request, first.stdout);
}
function supervise() {
  if (process.env.ANTIGRAVITY_CONVERSATION_ID)
    throw new Error(
      'Run supervise from a trusted terminal outside Antigravity',
    );
  const request = options();
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (realpathSync(state) !== state)
    throw new Error('Unexpected Guardrails state path');
  const lock = path.join(state, 'supervisor.lock');
  const fd = openSync(lock, 'wx', 0o600);
  try {
    writeFileSync(fd, String(process.pid));
    run(request);
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

function main() {
  check();
  if (mode === 'supervise') supervise();
  else if (mode === 'check')
    console.log(
      'Guardrails Antigravity workspace files match the installed package.',
    );
  else if (mode !== 'hook') throw new Error('Expected check or supervise');
}
try {
  main();
} catch (error) {
  console.error('Guardrails Antigravity:', String(error));
  process.exitCode = 1;
}
