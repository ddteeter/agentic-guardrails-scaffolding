import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root;
let cli;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'agy hook ')));
  mkdirSync(path.join(root, '.agents'));
  copyFileSync(
    '.agents/guardrails.mts',
    path.join(root, '.agents/guardrails.mts'),
  );
  cli = path.join(root, 'node_modules/guardrails-core/dist/cli.mjs');
  mkdirSync(path.dirname(cli), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function hook(event, fields = {}, reply = '') {
  if (reply !== undefined && reply !== null) {
    writeFileSync(
      cli,
      `import fs from 'node:fs';
      fs.writeFileSync('call.json', JSON.stringify({args:process.argv.slice(2),input:JSON.parse(fs.readFileSync(0,'utf8'))}));
      console.log(${JSON.stringify(reply)});`,
    );
  }
  const result = spawnSync(process.execPath, ['guardrails.mts', event], {
    cwd: path.join(root, '.agents'),
    encoding: 'utf8',
    input: JSON.stringify({
      cwd: root,
      conversationId: 'parent',
      rootConversationId: 'parent',
      hookEventName: event,
      ...fields,
    }),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}

function call() {
  return JSON.parse(readFileSync(path.join(root, 'call.json'), 'utf8'));
}
function tool(name, args) {
  return { toolCall: { name, args } };
}

it('maps native edit arguments and child identity to the shared scope lock', () => {
  expect(
    hook(
      'PreToolUse',
      {
        ...tool('edit_file', { Path: '/file', Target: 'a', Replacement: 'b' }),
        conversationId: 'child',
      },
      JSON.stringify({ decision: 'deny', reason: 'scope' }),
    ),
  ).toEqual({ decision: 'deny', reason: 'scope' });
  expect(call()).toMatchObject({
    args: ['scope-check', '--dialect=antigravity'],
    input: {
      session_id: 'parent',
      agent_id: 'child',
      tool_name: 'Edit',
      tool_input: { file_path: '/file', old_string: 'a', new_string: 'b' },
    },
  });
});

it('maps whole writes and successful autofix without inheriting a role', () => {
  const write = tool('write_file', { Path: 'a.ts', Content: 'value' });
  expect(hook('PostToolUse', write)).toBeUndefined();
  expect(call()).toEqual({
    args: ['autofix', '--dialect=antigravity'],
    input: {
      session_id: 'parent',
      cwd: root,
      tool_name: 'Write',
      tool_input: { file_path: 'a.ts', content: 'value' },
    },
  });
});

it('preserves the shell cwd and recognizes only a short native async wait', () => {
  for (const [ms, background] of [
    [100, true],
    [5000, false],
    [undefined, false],
  ]) {
    expect(
      hook(
        'PreToolUse',
        tool('run_command', {
          CommandLine: 'git commit',
          Cwd: root,
          WaitMsBeforeAsync: ms,
        }),
      ),
    ).toBeUndefined();
    expect(call()).toMatchObject({
      args: ['gate', '--mode=pretooluse', '--dialect=antigravity'],
      input: {
        tool_name: 'Bash',
        tool_input: { command: 'git commit', run_in_background: background },
      },
    });
  }
});

const idle = {
  fullyIdle: true,
  terminationReason: 'NO_TOOL_CALL',
  continuationActive: false,
};
it('continues only a real root block and forwards the retry bit', () => {
  expect(
    hook(
      'Stop',
      { ...idle, continuationActive: true },
      JSON.stringify({ decision: 'block', reason: 'fix' }),
    ),
  ).toEqual({ decision: 'continue', reason: 'fix' });
  expect(call()).toMatchObject({
    args: ['gate', '--mode=stop', '--dialect=antigravity'],
    input: { stop_hook_active: true, session_id: 'parent' },
  });
});

it.each([
  { fullyIdle: false },
  { terminationReason: 'ERROR' },
  { terminationReason: 'USER_CANCELED' },
  { conversationId: 'child' },
])('leaves a non-final Stop alone %j', (fields) => {
  expect(hook('Stop', { ...idle, ...fields }, 'bad')).toBeUndefined();
  expect(() => call()).toThrow(/ENOENT/);
});

it('survives missing or broken core and bounds failure recovery', () => {
  expect(
    hook(
      'PreToolUse',
      tool('run_command', { CommandLine: 'git commit' }),
      null,
    ),
  ).toMatchObject({ decision: 'deny' });
  expect(hook('Stop', idle, null)).toMatchObject({ decision: 'continue' });
  expect(
    hook('Stop', { ...idle, continuationActive: true }, null),
  ).toBeUndefined();
  expect(
    hook('PreToolUse', tool('read_file', { Path: 'a.ts' }), 'broken'),
  ).toMatchObject({ decision: 'deny' });
  expect(hook('PreToolUse', tool('edit_file', { Path: 'a.ts' }))).toMatchObject(
    { decision: 'deny' },
  );
  expect(
    hook('PreToolUse', {
      ...tool('write_file', { Path: 'a', Content: 'b' }),
      rootConversationId: undefined,
    }),
  ).toMatchObject({ decision: 'deny' });
});

it('starts only the root session and ignores failed edits', () => {
  expect(hook('SessionStart', { conversationId: 'child' })).toBeUndefined();
  expect(
    hook('PostToolUse', {
      error: 'failed',
      ...tool('write_file', { Path: 'file', Content: 'x' }),
    }),
  ).toBeUndefined();
  expect(() => call()).toThrow(/ENOENT/);
  expect(hook('SessionStart')).toBeUndefined();
  expect(call()).toEqual({
    args: ['session-start', '--dialect=antigravity'],
    input: { session_id: 'parent', cwd: root },
  });
});

it('refuses malformed retry metadata instead of repeatedly asking for more turns', () => {
  expect(
    hook(
      'Stop',
      { ...idle, continuationActive: 'false' },
      JSON.stringify({ decision: 'block', reason: 'retry' }),
    ),
  ).toBeUndefined();
  expect(() => call()).toThrow(/ENOENT/);
});
