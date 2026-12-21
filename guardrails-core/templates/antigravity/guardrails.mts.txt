// Native Antigravity workspace hooks run beside hooks.json. Keep this
// launcher dependency-free so even a broken install can return a decision.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = path.dirname(import.meta.dirname);
const event = process.argv[2];

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid hook data');
  return Object.fromEntries(Object.entries(value));
}
function string(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('invalid hook argument');
  return value;
}

function required(value: unknown): string {
  const result = string(value);
  if (!result.trim()) throw new Error('empty hook argument');
  return result;
}

function identity(raw: unknown): string {
  const value = string(raw);
  if (!/^[\w-]+$/.test(value)) throw new Error('invalid conversation ID');
  return value;
}

// Keep the wait short enough that control returns to the host promptly.
function isAsyncLaunch(ms: unknown): boolean {
  return (
    typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && ms <= 1000
  );
}

function tool(value: unknown) {
  const { name, args: raw } = fields(value);
  const args = fields(raw);
  if (name === 'run_command') {
    return {
      tool_name: 'Bash',
      cwd: args.Cwd === undefined ? root : path.resolve(root, string(args.Cwd)),
      tool_input: {
        command: required(args.CommandLine),
        run_in_background: isAsyncLaunch(args.WaitMsBeforeAsync),
      },
    };
  }
  return fileTool(name, args);
}
function fileTool(name: unknown, args: Fields) {
  const file = required(args.Path);
  const input = { file_path: file };
  switch (name) {
    case 'read_file': {
      return { tool_name: 'Read', tool_input: input };
    }
    case 'write_file': {
      return {
        tool_name: 'Write',
        tool_input: { ...input, content: string(args.Content) },
      };
    }
    case 'edit_file': {
      return {
        tool_name: 'Edit',
        tool_input: {
          ...input,
          old_string: string(args.Target),
          new_string: string(args.Replacement),
          replace_all: args.ReplaceAll === true,
        },
      };
    }
    default: {
      throw new Error('unknown tool');
    }
  }
}

function invoke(args: string[], input: Fields) {
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, 'node_modules/guardrails-core/dist/cli.mjs'),
      ...args,
      '--dialect=antigravity',
    ],
    {
      cwd: root,
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 285_000,
    },
  );
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0)
    throw new Error('check the local guardrails-core install and rebuild');
  if (!result.stdout.trim()) return;
  return decision(result.stdout);
}

function decision(stdout: string) {
  const response = fields(JSON.parse(stdout));
  const expected = event === 'Stop' ? 'block' : 'deny';
  if (response.decision !== expected)
    throw new Error('unexpected gate response');
  return {
    decision: event === 'Stop' ? 'continue' : 'deny',
    reason: string(response.reason),
  };
}

function isFinalStop(payload: Fields): boolean {
  return (
    payload.fullyIdle === true &&
    payload.terminationReason === 'NO_TOOL_CALL' &&
    payload.conversationId === payload.rootConversationId &&
    typeof payload.continuationActive === 'boolean'
  );
}

function caller(payload: Fields) {
  const sessionId = identity(payload.rootConversationId);
  const id = identity(payload.conversationId);
  const input: Fields = { session_id: sessionId, cwd: root };
  if (id !== sessionId) input.agent_id = id;
  return input;
}

function dispatch(payload: Fields) {
  const input = caller(payload);
  if (event === 'SessionStart') {
    if (!input.agent_id) invoke(['session-start'], input);
    return;
  }
  if (event === 'Stop') {
    // The caller filters busy, cancelled, failed and child Stops.
    return invoke(['gate', '--mode=stop'], {
      ...input,
      stop_hook_active: payload.continuationActive,
    });
  }
  return toolHook(payload, input);
}

function toolHook(payload: Fields, input: Fields) {
  if (event === 'PostToolUse') {
    if (!payload.error)
      invoke(['autofix'], { ...input, ...tool(payload.toolCall) });
    return;
  }
  const call = tool(payload.toolCall);
  return invoke(
    call.tool_name === 'Bash' ? ['gate', '--mode=pretooluse'] : ['scope-check'],
    { ...input, ...call },
  );
}

function recover(error: unknown, canRetry: boolean) {
  const reason = 'Guardrails hook failed: ' + String(error);
  console.error(reason);
  if (event === 'PreToolUse') return { decision: 'deny', reason };
  if (canRetry) return { decision: 'continue', reason };
}

function readPayload() {
  const payload = fields(JSON.parse(readFileSync(0, 'utf8')));
  if (payload.hookEventName !== event) throw new Error('unexpected event');
  return payload;
}

function run() {
  let canRetry = false;
  try {
    const payload = readPayload();
    if (event === 'Stop') {
      if (!isFinalStop(payload)) return;
      canRetry = payload.continuationActive === false;
    }
    return dispatch(payload);
  } catch (error) {
    return recover(error, canRetry);
  }
}
const response = run();
if (response) console.log(JSON.stringify(response));
