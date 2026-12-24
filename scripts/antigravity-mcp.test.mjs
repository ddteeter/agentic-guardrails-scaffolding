import { expect, it, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  mkdirSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, PassThrough } from 'node:stream';
import { serve } from '../guardrails-core/fixer-mcp.mts';

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'guardrails mcp ')));
  execFileSync('git', ['init', '-q'], {
    cwd: root,
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    ),
  });
  mkdirSync(path.join(root, 'src'));
  writeFileSync(
    path.join(root, 'src/example.ts'),
    '// title\nexport const example = 71;\n',
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function grant(...names) {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      fixerTools: names.map((name) => ({
        name: 'mcp__guardrails__' + name,
        reason: 'Test isolated fixture lookup',
      })),
    }),
  );
}
const initialize = {
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  },
};
const ready = [
  initialize,
  { method: 'notifications/initialized', id: undefined },
];
const list = { method: 'tools/list' };
const call = (name, args = {}) => ({
  method: 'tools/call',
  params: { name, arguments: args },
});
async function exchange(...messages) {
  const output = new PassThrough();
  let text = '';
  output.on('data', (bytes) => {
    text += bytes.toString();
  });
  const lines = messages.map(
    (m, id) =>
      (typeof m === 'string'
        ? m
        : JSON.stringify({ jsonrpc: '2.0', id, ...m })) + '\n',
  );
  await serve(root, Readable.from(lines), output);
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}
it('negotiates stdio, ignores notifications and returns real Git results and numbered lines', async () => {
  grant('search', 'list', 'read');
  const [hello, tools, search, files, read, none] = await exchange(
    ...ready,
    list,
    call('search', { pattern: 'example = [0-9]+', path: 'src' }),
    call('list', { glob: 'src/*.ts' }),
    call('read', { file: 'src/example.ts', from: 2, to: 2 }),
    call('search', { pattern: 'missing', path: 'src' }),
  );
  expect(hello).toMatchObject({
    jsonrpc: '2.0',
    id: 0,
    result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
  });
  expect(tools.id).toBe(2);
  expect(tools.result.tools.map((t) => t.name).sort()).toEqual([
    'list',
    'read',
    'search',
  ]);
  expect(search.result.content[0].text).toContain(
    'src/example.ts:2:export const example = 71;',
  );
  expect(files.result.content[0].text).toBe('src/example.ts\n');
  expect(read.result.content[0].text).toBe(
    '     2\texport const example = 71;\n',
  );
  expect(none.result.content[0].text).toMatch(/no matches/i);
});
it('advertises and dispatches only developer grants', async () => {
  expect((await exchange(...ready, list))[1].result.tools).toEqual([]);
  grant('list', 'shell');
  const [, tools, read, shell] = await exchange(
    ...ready,
    list,
    call('read', { file: 'src/example.ts' }),
    call('shell'),
  );
  expect(tools.result.tools.map((t) => t.name)).toEqual(['list']);
  for (const reply of [read, shell]) expect(reply.error.code).toBe(-32602);
});
it('rejects malformed requests, never accepts a replacement root and survives errors', async () => {
  grant('search', 'list', 'read');
  const replies = await exchange(
    'bad json',
    list,
    ...ready,
    { method: 'run_command' },
    call('list', { cwd: '..' }),
    call('search', { pattern: [] }),
    call('read', { file: 'src/example.ts', from: 0 }),
    call('search'),
    { method: 'ping', id: 'ok' },
  );
  expect(replies.map((r) => r.error?.code)).toEqual([
    -32700,
    -32002,
    undefined,
    -32601,
    -32602,
    -32602,
    -32602,
    -32602,
    undefined,
  ]);
  expect(replies.at(-1)).toEqual({ jsonrpc: '2.0', id: 'ok', result: {} });
});
it('rejects outside and metadata reads including symlinks', async () => {
  grant('search', 'read');
  symlinkSync('..', path.join(root, 'outside'));
  const [, ...results] = await exchange(
    ...ready,
    call('read', { file: '.git/config' }),
    call('search', { pattern: '.', path: 'outside' }),
    call('read', { file: '../' }),
  );
  expect(results).toHaveLength(3);
  for (const r of results) expect(r.result.isError).toBe(true);
});

it('refuses to bind to a subdirectory or an enclosing checkout', async () => {
  await expect(
    serve(path.join(root, 'src'), Readable.from([]), new PassThrough()),
  ).rejects.toThrow(/checkout root/);
});
it('keeps the initial permission ceiling and observes revocation on the next call', async () => {
  grant('search');
  const input = new PassThrough();
  const output = new PassThrough();
  const running = serve(root, input, output);
  const replies = output[Symbol.asyncIterator]();
  const send = (m) =>
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 7, ...m }) + '\n');
  send(initialize);
  send(ready[1]);
  expect(
    JSON.parse((await replies.next()).value.toString()).result.protocolVersion,
  ).toBe('2025-11-25');
  grant('list');
  send(list);
  expect(
    JSON.parse((await replies.next()).value.toString()).result.tools,
  ).toEqual([]);
  send(call('search', { pattern: 'example' }));
  expect(JSON.parse((await replies.next()).value.toString()).error.code).toBe(
    -32602,
  );
  input.end();
  await running;
});
it('keeps default line numbers and accepts no optional field outside its schema', async () => {
  grant('read', 'search');
  const [, first, invalid, tooBig, nul] = await exchange(
    ...ready,
    call('read', { file: 'src/example.ts', to: 1 }),
    call('read', { file: 'src/example.ts', pattern: 'test' }),
    call('search', { pattern: 'a'.repeat(4097) }),
    call('search', { pattern: 'a\0b' }),
  );
  expect(first.result.content[0].text).toContain('     1\t// title');
  expect(first.result.content[0].text).not.toContain('export const');
  for (const issue of [invalid, tooBig, nul])
    expect(issue.error.code).toBe(-32602);
});

it('handles the CLI discovery probe and requires a complete, single handshake', async () => {
  const replies = await exchange(
    { method: 'server/discover' },
    { method: 'initialize' },
    initialize,
    initialize,
    { method: 'notifications/initialized' },
    list,
    ready[1],
    list,
    { id: null, method: 'ping' },
    { id: undefined, method: 'tools/call', params: { name: 'list' } },
  );
  expect(replies.map((r) => r.error?.code)).toEqual([
    -32601,
    -32602,
    undefined,
    -32600,
    -32600,
    -32002,
    undefined,
    -32600,
  ]);
  expect(replies[6].result.tools).toEqual([]);
});
