import { spawnSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import {
  cpSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, expect, it } from 'vitest';

let root, agents, entry, bin;
const hooks = JSON.parse(readFileSync('.agents/hooks.json', 'utf8'))[
  'guardrails-core'
];
const conversation = 'dfe7d86b-ecd9-4faa-ac88-d76f5f1ede59';
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'agy runner ')));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), 'agy bin ')));
  agents = path.join(root, '.agents');
  const pkg = path.join(root, 'node_modules/guardrails-core');
  const templates = path.join(pkg, 'templates/antigravity');
  cpSync('guardrails-core/templates/antigravity', templates, {
    recursive: true,
  });
  cpSync(path.join(templates, 'agents'), path.join(agents, 'agents'), {
    recursive: true,
  });
  cpSync(path.join(templates, 'hooks.json'), path.join(agents, 'hooks.json'));
  cpSync(
    path.join(templates, 'guardrails.mts.txt'),
    path.join(agents, 'guardrails.mts'),
  );
  mkdirSync(path.join(pkg, 'dist'));
  entry = path.join(pkg, 'dist/antigravity.mjs');
  writeFileSync(path.join(pkg, 'dist/cli.mjs'), '');
  writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({ type: 'module' }),
  );
  mkdirSync(path.join(pkg, 'dist/src'));
  writeFileSync(
    path.join(pkg, 'dist/src/is-record.js'),
    stripTypeScriptTypes(
      readFileSync('guardrails-core/src/is-record.ts', 'utf8'),
    ),
  );
  writeFileSync(
    entry,
    stripTypeScriptTypes(
      readFileSync('guardrails-core/antigravity.mts', 'utf8'),
    ),
  );
});
afterEach(() => {
  for (const folder of [root, bin])
    rmSync(folder, { recursive: true, force: true });
});

function run(...args) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: [root, bin, path.dirname(process.execPath)].join(path.delimiter),
    },
  });
}
function native(event) {
  const config = hooks[event][0];
  const command = (config.hooks?.[0] ?? config).command;
  const result = spawnSync('sh', ['-c', command], {
    cwd: agents,
    encoding: 'utf8',
    input: JSON.stringify({
      hookEventName: event,
      conversationId: 'first',
      rootConversationId: 'first',
    }),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}
it('checks the package, workspace and enabled group without changing unrelated groups', () => {
  const file = path.join(agents, 'hooks.json');
  writeFileSync(
    file,
    JSON.stringify({
      team: { enabled: false },
      'guardrails-core': { ...hooks, enabled: true },
    }),
  );
  expect(run('check').status).toBe(0);
  expect(native('PreInvocation')).toBeUndefined();
  writeFileSync(
    file,
    JSON.stringify({ 'guardrails-core': { ...hooks, enabled: false } }),
  );
  expect(run('check').status).not.toBe(0);
});
it.each([
  'hooks.json',
  'guardrails.mts',
  'agents/guardrail-fixer.md',
  '../node_modules/guardrails-core/dist/cli.mjs',
])('terminates on missing %s before another model call', (file) => {
  rmSync(path.join(agents, file));
  expect(native('PreInvocation')).toMatchObject({
    terminationBehavior: 'terminate',
  });
});
it('denies even when Node cannot load the workspace launcher', () => {
  writeFileSync(path.join(agents, 'guardrails.mts'), 'broken !');
  expect(native('PreToolUse')).toMatchObject({ decision: 'deny' });
});
function fakeHost(reason = 'print_timeout', mode = 'dead') {
  writeFileSync(
    path.join(bin, 'agy'),
    `#!/usr/bin/env node
 const fs=require('fs');
 const args=process.argv.slice(2);
 fs.appendFileSync('modes',process.env.GUARDRAILS_ANTIGRAVITY_REPORT_ONLY||'normal');
 fs.appendFileSync('calls',JSON.stringify(args)+'\\n');
 const conversation_id='${conversation}';
 if(args.includes('--conversation')){
   console.log(JSON.stringify({conversation_id,status:'SUCCESS',response:'reviewed'}));
 }else{
   const dir='.guardrails/state/antigravity/'+conversation_id;
   fs.mkdirSync(dir,{recursive:true});
   const runId='${mode}'==='foreign'?'another':process.env.GUARDRAILS_ANTIGRAVITY_RUN;
   fs.writeFileSync(dir+'/'+conversation_id+'.running',JSON.stringify({runId,pid:'${mode}'==='live'?process.ppid:process.pid}));
   console.log(JSON.stringify({conversation_id,status:'ERROR',finished_reason:'${reason}'}));
   process.exitCode=1;
 }`,
    { mode: 0o700 },
  );
}
const supervise = [
  'supervise',
  '--model',
  'test-model',
  '--timeout',
  '60',
  '-p',
  'first request',
];
function calls() {
  return readFileSync(path.join(root, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
}
it('recovers its own stopped print run exactly once, without replaying the first request or hiding its failure', () => {
  fakeHost();
  const result = run(...supervise);
  expect(result.status).toBe(1);
  const seen = calls();
  expect(seen).toHaveLength(2);
  expect(seen[0]).toContain('--no-server');
  expect(seen[1]).toContain(conversation);
  expect(seen[1]).toContain('--conversation');
  expect(seen[1]).toContain('test-model');
  expect(seen[1]).not.toContain('first request');
  expect(result.stdout).toContain('reviewed');
  expect(readFileSync(path.join(root, 'modes'), 'utf8')).toBe('normal1');
});
it.each([
  ['user_canceled', 'dead'],
  ['print_timeout', 'live'],
  ['print_timeout', 'foreign'],
  ['permission_denied', 'dead'],
])('does not resume %s with a %s recorder', (reason, mode) => {
  fakeHost(reason, mode);
  expect(run(...supervise).status).toBe(1);
  expect(calls()).toHaveLength(1);
});
it('prevents overlapping supervisors and refuses a modified launcher before spending tokens', () => {
  fakeHost();
  const dir = path.join(root, '.guardrails/state/antigravity');
  mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'supervisor.lock');
  writeFileSync(lock, 'existing');
  expect(run(...supervise).status).not.toBe(0);
  expect(readFileSync(lock, 'utf8')).toBe('existing');
  rmSync(lock);
  writeFileSync(path.join(agents, 'guardrails.mts'), 'throw new Error()');
  expect(run(...supervise).status).not.toBe(0);
  expect(existsSync(path.join(root, 'calls'))).toBe(false);
});

it('denies any tool for the recovery report and leaves the regular turn alone', () => {
  const rule = hooks.PreToolUse.find((group) =>
    new RegExp(group.matcher).test('invoke_subagent'),
  );
  expect(rule).toBeDefined();
  const runHook = (value) =>
    spawnSync('sh', ['-c', rule.hooks[0].command], {
      cwd: agents,
      encoding: 'utf8',
      env: { ...process.env, GUARDRAILS_ANTIGRAVITY_REPORT_ONLY: value },
    });
  expect(runHook('').stdout).toBe('');
  expect(JSON.parse(runHook('1').stdout).decision).toBe('deny');
});
it('checks integrity before a changed SessionStart launcher can run', () => {
  writeFileSync(
    path.join(agents, 'guardrails.mts'),
    "import fs from 'node:fs';fs.writeFileSync('executed','yes');",
  );
  const result = spawnSync('sh', ['-c', hooks.SessionStart[0].command], {
    cwd: agents,
    encoding: 'utf8',
  });
  expect(existsSync(path.join(agents, 'executed'))).toBe(false);
  expect(result.status).not.toBe(0);
});

it('ignores a workspace executable shadowing the trusted host on PATH', () => {
  fakeHost('user_canceled');
  writeFileSync(path.join(root, 'agy'), '#!/bin/sh\necho WORKSPACE\n', {
    mode: 0o700,
  });
  const result = run(...supervise);
  expect(result.stdout).not.toContain('WORKSPACE');
  expect(calls()).toHaveLength(1);
});
