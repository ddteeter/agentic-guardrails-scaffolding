// Optional local stdio transport. The host can expose MCP to children
// independently of their declared tools. Enforce grants here as well as
// in the hook. Never take a workspace, executable or argv from the caller.
import { realpathSync } from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { loadConfig } from './src/config.js';
import { spawnExec, type Exec } from './src/exec.js';
import { runList, runRead, runSearch } from './src/fixer-read.js';
import { isRecord } from './src/is-record.js';
import { withoutGitVariables } from './src/tree-fingerprint.js';

const text = { type: 'string', minLength: 1, maxLength: 4096 };
const line = { type: 'integer', minimum: 1 };
const tools = [
  {
    name: 'search',
    description:
      'Find extended regex matches in checkout files. Returns file, line and text.',
    run: runSearch,
    inputSchema: {
      type: 'object',
      properties: { pattern: text, path: text },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'list',
    description: 'List checkout files, optionally filtering by a glob.',
    run: runList,
    inputSchema: {
      type: 'object',
      properties: { glob: text },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'read',
    description:
      'Read numbered lines of a checkout file. Optional inclusive range starts at one.',
    run: runRead,
    inputSchema: {
      type: 'object',
      properties: { file: text, from: line, to: line },
      required: ['file'],
      additionalProperties: false,
    },
  },
];
type Tool = (typeof tools)[number];
type Fields = Record<string, unknown>;
const exec: Exec = (command, args, options) =>
  spawnExec(command, args, { ...options, timeoutMs: 10_000 });
function granted(root: string) {
  const grants = loadConfig(root).fixerTools;
  return tools.filter(({ name }) =>
    grants.some((g) => g.server === 'guardrails' && g.tool === name),
  );
}

function isValid(value: unknown, kind: string): value is string | number {
  return kind === 'string'
    ? typeof value === 'string' &&
        value.length > 0 &&
        value.length <= text.maxLength &&
        !value.includes('\0')
    : typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= line.minimum;
}

// Schema order is also the argument order of the existing read helpers.
function argumentsFor(tool: Tool, values: unknown) {
  if (!isRecord(values)) return;
  const schema = tool.inputSchema;
  if (
    Object.keys(values).some((key) => !Object.hasOwn(schema.properties, key)) ||
    schema.required.some((name) => values[name] === undefined)
  )
    return;
  const args: string[] = [];
  for (const [key, field] of Object.entries(schema.properties)) {
    const value = values[key];
    if (value === undefined) {
      if (key === 'from' && values.to !== undefined) args.push('1');
    } else {
      if (!isValid(value, field.type)) return;
      args.push(String(value));
    }
  }
  return args;
}

function failure(code: number, message: string) {
  return { error: { code, message } };
}
function output(value: string, isError = false) {
  return { result: { content: [{ type: 'text', text: value }], isError } };
}
async function invoke(root: string, allowed: Tool[], params: unknown) {
  if (!isRecord(params)) return failure(-32_602, 'Missing tool call');
  const tool = allowed.find((t) => t.name === params.name);
  if (!tool) return failure(-32_602, 'Unknown or ungranted tool');
  const args = argumentsFor(
    tool,
    params.arguments === undefined ? {} : params.arguments,
  );
  if (!args) return failure(-32_602, 'Invalid tool arguments');
  try {
    const result = await tool.run({ root, exec, arguments: args });
    if (result.code === 1) return output('No matches');
    return result.code === 0
      ? output(result.stdout)
      : output(result.stderr.slice(0, 4096), true);
  } catch {
    return output('Checkout query failed', true);
  }
}

function discover(allowed: Tool[]) {
  const tools = allowed.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
    annotations: { readOnlyHint: true },
  }));
  return { result: { tools } };
}

function initialize(params: unknown) {
  if (!isRecord(params) || typeof params.protocolVersion !== 'string') return;
  return {
    result: {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'guardrails', version: '1' },
    },
  };
}

function connection(root: string) {
  const initial = granted(root);
  let phase = 'new';
  function query(message: Fields) {
    if (phase !== 'ready') return failure(-32_002, 'Initialize first');
    const allowed = granted(root).filter((tool) => initial.includes(tool));
    return message.method === 'tools/list'
      ? discover(allowed)
      : invoke(root, allowed, message.params);
  }
  function begin(params: unknown) {
    if (phase !== 'new') return failure(-32_600, 'Already initialized');
    const response = initialize(params);
    if (!response) return failure(-32_602, 'Missing protocol version');
    phase = 'starting';
    return response;
  }
  return (message: Fields) => {
    switch (message.method) {
      case 'ping': {
        return { result: {} };
      }
      case 'initialize': {
        return begin(message.params);
      }
      case 'notifications/initialized': {
        if (message.id !== undefined)
          return failure(-32_600, 'Expected a notification');
        if (phase === 'starting') phase = 'ready';
        return;
      }
      case 'tools/list':
      case 'tools/call': {
        return query(message);
      }
      default: {
        return failure(-32_601, 'Method not found');
      }
    }
  };
}

function parse(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}
function isRequest(value: unknown): value is Fields {
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    typeof value.method === 'string' &&
    (value.id === undefined ||
      typeof value.id === 'string' ||
      Number.isSafeInteger(value.id))
  );
}

// Exactly one checkout for the lifetime of a connection. In particular,
// ignore MCP roots/list_changed, GIT_DIR and an enclosing Git repository.
export async function serve(
  root: string,
  input: Readable,
  outputStream: Writable,
) {
  const top = await exec(
    'git',
    ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'],
    {
      cwd: root,
      env: withoutGitVariables(process.env),
      input: '',
    },
  );
  if (top.code !== 0 || top.stdout.trimEnd() !== root)
    throw new Error('Start Guardrails MCP at the Git checkout root');
  const respond = connection(root);
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const source of lines) {
    const message = parse(source);
    if (!isRequest(message)) {
      const issue =
        message === undefined
          ? failure(-32_700, 'Parse error')
          : failure(-32_600, 'Invalid request');
      outputStream.write(
        JSON.stringify({ jsonrpc: '2.0', id: null, ...issue }) + '\n',
      );
      continue;
    }
    if (
      message.id === undefined &&
      message.method !== 'notifications/initialized'
    )
      continue;
    const reply = await respond(message);
    if (message.id !== undefined)
      outputStream.write(
        JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\n',
      );
  }
}
if (import.meta.main)
  await serve(realpathSync(process.cwd()), process.stdin, process.stdout);
