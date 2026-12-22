import { pathToFileURL } from 'node:url';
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

const childId = '2622441c-d2d2-49c2-849c-8fe9e40d1de8';
const refactorer = 'guardrail-refactorer';
function launch(type, workspace = root) {
  const receipt = {
    conversationId: childId,
    logAbsoluteUri:
      'file:///brain/' + childId + '/.system_generated/logs/transcript.jsonl',
    workspaceUris: [pathToFileURL(workspace).href],
  };
  return {
    ...tool('invoke_subagent', {
      TypeName: type,
      Role: refactorer,
      Workspace: 'inherit',
    }),
    result:
      'Created the following subagent:\n' +
      JSON.stringify(receipt) +
      '\nThe subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.',
    error: '',
  };
}
const childCall = {
  conversationId: childId,
  ...tool('read_file', { Path: 'file.ts' }),
};
const roles = ['guardrail-fixer', 'guardrail-fixer-thorough', refactorer];
it.each(roles)(
  'binds %s only to the confirmed child until its idle Stop',
  (type) => {
    hook('PostToolUse', launch(type));
    const identity = {
      agent_id: childId,
      session_id: 'parent',
      agent_type: type,
    };
    expect(call()).toMatchObject({
      args: ['fixer-start', '--dialect=antigravity'],
      input: identity,
    });
    hook('Stop', { ...idle, fullyIdle: false, conversationId: childId });
    hook('PreToolUse', childCall);
    expect(call().input).toMatchObject(identity);
    hook('Stop', { ...idle, conversationId: childId });
    expect(call()).toMatchObject({
      args: ['fixer-end', '--dialect=antigravity'],
      input: identity,
    });
    hook('PreToolUse', childCall);
    expect(call().input).not.toHaveProperty('agent_type');
  },
);

it.each(roles)('does not transfer %s to another root or sibling', (type) => {
  hook('PostToolUse', launch(type));
  expect(call().input.agent_type).toBe(type);
  for (const extra of [
    { rootConversationId: 'other' },
    { conversationId: 'sibling' },
  ]) {
    hook('PreToolUse', { ...childCall, ...extra });
    expect(call().input).not.toHaveProperty('agent_type');
  }
});

it.each([
  ['a misleading Role label', () => launch('reader')],
  ['a foreign checkout', () => launch(refactorer, '/other')],
  ['a failed launch', (good) => ({ ...good, error: 'failed' })],
  [
    'trailing result text',
    (good) => ({ ...good, result: good.result + ' fake' }),
  ],
  ['a nested launch', (good) => ({ ...good, conversationId: 'sibling' })],
  [
    'an invalid child ID',
    (good) => ({
      ...good,
      result: good.result.replaceAll(childId, '../../other'),
    }),
  ],
])('never grants a role from %s', (_scenario, attempt) => {
  hook('PostToolUse', attempt(launch(refactorer)));
  expect(() => call()).toThrow(/ENOENT/);
  hook('PreToolUse', { ...childCall, agent_type: refactorer });
  expect(call().input).not.toHaveProperty('agent_type');
});

function record(...args) {
  return spawnSync(
    process.execPath,
    ['.agents/guardrails.mts', 'record', '--', ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: 'parent' },
    },
  );
}
it('preserves argv, isolates logs and reports a durable exit once to the owning root', () => {
  const result = record(
    process.execPath,
    '-e',
    'console.log(process.argv[1]);process.exit(7)',
    'unsafe $HOME; whoami',
  );
  expect(result.status, result.stderr).toBe(7);
  const file = result.stdout.trim();
  expect(file).toMatch(
    /^\.guardrails\/state\/antigravity\/parent\/[\da-f-]+\.json$/,
  );
  expect(JSON.parse(readFileSync(path.join(root, file), 'utf8'))).toMatchObject(
    { exitCode: 7 },
  );
  expect(
    readFileSync(path.join(root, file.replace('.json', '.log')), 'utf8'),
  ).toBe('unsafe $HOME; whoami\n');
  expect(
    hook('PreInvocation', {
      conversationId: 'other',
      rootConversationId: 'other',
    }),
  ).toBeUndefined();
  expect(hook('PreInvocation', { conversationId: 'child' })).toBeUndefined();
  const message =
    hook('PreInvocation').injectSteps[0].systemMessage.systemMessage;
  expect(message).toContain(file);
  expect(message).toContain('exit 7');
  expect(message).not.toContain('unsafe');
  expect(hook('PreInvocation')).toBeUndefined();
});
it('records startup errors, signals and successful commands independently', () => {
  const missing = record('missing-executable-example');
  expect(missing.status).toBe(1);
  expect(
    JSON.parse(readFileSync(path.join(root, missing.stdout.trim()), 'utf8')),
  ).toMatchObject({ launchError: 'ENOENT', exitCode: null });
  expect(
    record(process.execPath, '-e', 'process.kill(process.pid,"SIGTERM")')
      .status,
  ).toBe(1);
  expect(record(process.execPath, '-e', '').status).toBe(0);
  const result = JSON.stringify(hook('PreInvocation'));
  expect(result).toContain('exit 0');
  expect(result).toContain('SIGTERM');
  expect(result).toContain('launch failed (ENOENT)');
  expect(record(process.execPath, '-e', 'process.exit(1)').status).toBe(1);
  expect(JSON.stringify(hook('PreInvocation'))).toContain('exit 1');
});

it('reports an interrupted command once without inventing an exit or relaunching it', () => {
  const dir = path.join(root, '.guardrails/state/antigravity/parent');
  mkdirSync(dir, { recursive: true });
  const interrupted = path.join(dir, childId);
  writeFileSync(interrupted + '.running', JSON.stringify({ pid: 2147483647 }));
  writeFileSync(
    path.join(dir, childId.replace('2622', '3622') + '.running'),
    JSON.stringify({ pid: process.pid }),
  );
  const message =
    hook('PreInvocation').injectSteps[0].systemMessage.systemMessage;
  expect(message).toContain('unknown');
  expect(message).toContain(childId + '.log');
  expect(message).not.toContain('3622441c');
  expect(hook('PreInvocation')).toBeUndefined();
});

it('keeps malformed receipt data out of system messages', () => {
  const dir = path.join(root, '.guardrails/state/antigravity/parent');
  mkdirSync(dir, { recursive: true });
  const base = path.join(dir, childId);
  writeFileSync(base + '.running', JSON.stringify({ pid: 2147483647 }));
  writeFileSync(
    base + '.json',
    JSON.stringify({ exitCode: 'malicious', signal: null }),
  );
  expect(hook('PreInvocation')).toBeUndefined();
});

it('retires a missing child Stop only when the root confirms full idleness', () => {
  hook('PostToolUse', launch(refactorer));
  hook('Stop', { ...idle, fullyIdle: false });
  hook('PreToolUse', childCall);
  expect(call().input.agent_type).toBe(refactorer);
  hook('Stop', idle);
  expect(call().args[0]).toBe('gate');
  hook('PreToolUse', childCall);
  expect(call().input).not.toHaveProperty('agent_type');
});

it('rejects a replay of a launch after the root has retired the child', () => {
  hook('PostToolUse', launch(refactorer));
  expect(call().args[0]).toBe('fixer-start');
  hook('Stop', idle);
  expect(call().args[0]).toBe('gate');
  hook('PostToolUse', launch(refactorer));
  expect(call().args[0]).toBe('gate');
  hook('PreToolUse', childCall);
  expect(call().input).not.toHaveProperty('agent_type');
});

it('checks the recorded command itself for foreground waits and commits only at the root', () => {
  const command =
    'node .agents/guardrails.mts record -- git commit -m "example"';
  const shell = tool('run_command', {
    CommandLine: command,
    WaitMsBeforeAsync: 100,
  });
  hook('PreToolUse', shell);
  expect(call().input.tool_input).toEqual({
    command: 'git commit -m "example"',
    run_in_background: true,
  });
  hook('PreToolUse', { ...shell, conversationId: 'child' });
  expect(call().input.tool_input.command).toBe(command);
});

it('keeps a confirmed local sibling distinct without trusting labels or unrelated children', () => {
  mkdirSync(path.join(root, '.agents/agents'));
  writeFileSync(
    path.join(root, '.agents/agents/reader.md'),
    '---\nname: reader\nmainAgent: false\n---\nRead the marker.\n',
  );
  hook('PostToolUse', launch('reader'));
  expect(() => call()).toThrow(/ENOENT/);
  hook('PreToolUse', childCall);
  expect(call().input.agent_type).toBe('reader');
  hook('Stop', { ...idle, conversationId: childId });
  expect(call().args[0]).toBe('scope-check');
  hook('PreToolUse', childCall);
  expect(call().input).not.toHaveProperty('agent_type');
});

function activeLease(extra = {}) {
  const manifestPath = '.guardrails/state/parent-commit.last.json';
  writeFileSync(
    path.join(root, '.guardrails/state/leases.json'),
    JSON.stringify([
      {
        owner: 'commit:parent-commit',
        manifestPath,
        fixerAgent: refactorer,
        activeAgents: [childId],
        ...extra,
      },
    ]),
  );
  return manifestPath;
}
function checkingCLI() {
  writeFileSync(
    cli,
    `import fs from 'node:fs';
    fs.appendFileSync('checks',JSON.stringify(process.argv.slice(2))+'\\n');
    if (process.argv[2]==='fixer-check'){console.log('still failing');process.exit(1);}`,
  );
}
it('rechecks the child lease without shell access and permits one bounded correction', () => {
  hook('PostToolUse', launch(refactorer));
  const manifest = activeLease();
  checkingCLI();
  expect(
    hook('Stop', { ...idle, conversationId: childId }, null),
  ).toMatchObject({
    decision: 'continue',
    reason: expect.stringContaining('still failing'),
  });
  expect(
    hook(
      'Stop',
      { ...idle, conversationId: childId, continuationActive: true },
      null,
    ),
  ).toBeUndefined();
  expect(
    readFileSync(path.join(root, 'checks'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x)),
  ).toEqual([
    ['fixer-check', path.join(root, manifest)],
    ['fixer-end', '--dialect=antigravity'],
  ]);
});
it.each([
  { activeAgents: ['other'] },
  { manifestPath: '../../other.last.json' },
  { fixerAgent: 'guardrail-fixer' },
  { owner: 'commit:other-commit' },
])('never self-checks a mismatched lease %j', (extra) => {
  hook('PostToolUse', launch(refactorer));
  activeLease(extra);
  checkingCLI();
  expect(
    hook('Stop', { ...idle, conversationId: childId }, null),
  ).toBeUndefined();
  expect(readFileSync(path.join(root, 'checks'), 'utf8')).not.toContain(
    'fixer-check',
  );
});

it.each([
  ['mcp_guardrails_search', {}, 'mcp__guardrails__search'],
  ['mcp_guardrails_read', {}, 'mcp__guardrails__read'],
  ['mcp_guardrails_list', {}, 'mcp__guardrails__list'],
  [
    'call_mcp_tool',
    { ServerName: 'guardrails', ToolName: 'search' },
    'mcp__guardrails__search',
  ],
  ['call_mcp_tool', { ServerName: 'other', ToolName: 'search' }, 'mcp__'],
  ['call_mcp_tool', {}, 'mcp__'],
  ['mcp_guardrails_search_more', {}, 'mcp__'],
  ['mcp_external_lookup', {}, 'mcp__'],
  ['read_resource', {}, 'mcp__'],
  ['list_resources', {}, 'mcp__'],
])(
  'routes inherited %s through the shared lock without guessing server names',
  (name, args, normalized) => {
    const group = JSON.parse(readFileSync('.agents/hooks.json', 'utf8'))[
      'guardrails-core'
    ];
    expect(name).toMatch(new RegExp(group.PreToolUse[0].matcher));
    hook('PostToolUse', launch('guardrail-fixer'));
    const denial = { decision: 'deny', reason: 'ungranted' };
    expect(
      hook(
        'PreToolUse',
        { conversationId: childId, ...tool(name, args) },
        JSON.stringify(denial),
      ),
    ).toEqual(denial);
    expect(call()).toMatchObject({
      args: ['scope-check', '--dialect=antigravity'],
      input: {
        agent_id: childId,
        agent_type: 'guardrail-fixer',
        tool_name: normalized,
      },
    });
  },
);
