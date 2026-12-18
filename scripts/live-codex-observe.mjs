// Installed ONLY in the disposable consumer. Record event metadata, never
// transcripts, tool arguments, credentials or manifest contents.
import { appendFileSync, existsSync, readFileSync, renameSync } from 'node:fs';

const input = JSON.parse(readFileSync(0, 'utf8'));
const command = input.tool_input?.command;
function observe(event) {
  appendFileSync(
    '.guardrails-live.jsonl',
    JSON.stringify({
      session: input.session_id,
      event,
      agent: input.agent_type,
      id: input.agent_id,
    }) + '\n',
  );
}
const event = input.hook_event_name;
observe(event);
if (
  event === 'PostToolUse' &&
  typeof command === 'string' &&
  command.startsWith('npx --no-install guardrails-core fixer-check ') &&
  command.endsWith('.last.json')
) {
  observe('check');
}
if (event === 'PreToolUse' && command === 'echo ran > crash.marker') {
  observe('crash');
  process.exitCode = 1;
}
if (event === 'PreToolUse' && command === 'echo ran > timeout.marker') {
  observe('timeout');
  await new Promise((resolve) => setTimeout(resolve, 5000));
}

if (event === 'Stop') {
  const marker = 'stop-fault.marker';
  const injected = 'stop-injected.marker';
  if (existsSync(marker)) {
    const name = readFileSync(marker, 'utf8');
    renameSync(marker, injected);
    observe(name);
    if (name === 'stop-crash') process.exitCode = 1;
    if (name === 'stop-timeout')
      await new Promise((resolve) => setTimeout(resolve, 5000));
  } else if (existsSync(injected)) observe('stop-retry');
}
