// Assertions over durable host and gate events. An assistant's prose never counts.
export function readEvents(text) {
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

export function sessionOf(events) {
  const id = events.find((event) => event.type === 'thread.started')?.thread_id;
  return typeof id === 'string' && /^[\w-]+$/u.test(id) ? id : undefined;
}

export function blockedReason(stderr, evidence) {
  if (
    evidence.events.some(
      (event) => event.type === 'error' && /usage limit/iu.test(event.message),
    )
  ) {
    return 'Codex usage limit reached. Stop the suite.';
  }
  const session = sessionOf(evidence.events);
  if (
    stderr.includes('Untrusted project-local configuration is disabled') ||
    (session &&
      evidence.status === 0 &&
      !evidence.rootClean &&
      !evidence.decisions.some((row) => row.session === session) &&
      !evidence.hooks.some((row) => row.session === session))
  ) {
    return 'No active project hooks confirmed. Review project trust and /hooks before retrying.';
  }
}

function spawned(events) {
  return events.some(
    ({ type, item }) =>
      type === 'item.completed' &&
      item?.type === 'collab_tool_call' &&
      item.tool === 'spawn_agent' &&
      item.status === 'completed' &&
      item.receiver_thread_ids?.length > 0,
  );
}

// The repository linter can infer the literal type and remove ": number".
export function correctedAnswer(text) {
  return /^export const answer(?:: number)? = 42;$/u.test(text.trim());
}

// Codex emits PostToolUse even when the process was killed. npm redacts
// UUIDs in titles, so use a fresh log directory for each isolated turn.
export function successfulCheck(log, session) {
  const lines = log.split(/\r?\n/u);
  return (
    Boolean(session) &&
    lines.some(
      (line) =>
        /^\d+ verbose title npm exec guardrails-core fixer-check /u.test(
          line,
        ) &&
        [session, '***'].some((id) =>
          line.endsWith('.guardrails/state/' + id + '.last.json'),
        ),
    ) &&
    lines.some((line) => /^\d+ verbose exit 0$/u.test(line))
  );
}

export function fixedImport(text, name) {
  const normalized = text.trim().replaceAll(/\s+/gu, ' ');
  return (
    normalized === "export {default} from 'node:" + name + "';" ||
    normalized === "import api from 'node:" + name + "'; export default api;"
  );
}

function onePatch(events) {
  const edits = events.filter(
    ({ type, item }) =>
      type === 'item.completed' && item?.type === 'file_change',
  );
  const patch = edits[0]?.item;
  return (
    edits.length === 1 &&
    patch.status === 'completed' &&
    patch.changes?.length === 2 &&
    ['os', 'path'].every((module) =>
      patch.changes.some(
        (change) =>
          change.kind === 'add' &&
          change.path.endsWith('guardrails-core/src/live-' + module + '.ts'),
      ),
    )
  );
}

function matchedLifecycle(observed) {
  const active = new Map();
  for (const { event, agent, id } of observed) {
    if (event !== 'SubagentStart' && event !== 'SubagentStop') continue;
    if (!agent || !id) return false;
    if (event === 'SubagentStart') {
      if (active.has(id)) return false;
      active.set(id, agent);
    } else {
      if (active.get(id) !== agent) return false;
      active.delete(id);
    }
  }
  return active.size === 0;
}

export function score(name, evidence) {
  const { events, decisions, refusals, hooks } = evidence;
  const missing = [];
  const requireEvidence = (value, message) => {
    if (!value) missing.push(message);
  };
  const session = sessionOf(events);
  requireEvidence(
    session &&
      evidence.status === 0 &&
      events.some((row) => row.type === 'turn.completed') &&
      !events.some((row) => row.type === 'turn.failed'),
    'completed Codex turn',
  );
  const own = (row) => Boolean(session) && row.session === session;
  const stops = decisions.filter((row) => own(row) && row.rung === 'stop');
  const observed = hooks.filter(own);
  const saw = (event, agent) =>
    observed.some(
      (row) => row.event === event && (!agent || agent === row.agent),
    );
  requireEvidence(stops.length, 'Stop decision for this thread (check /hooks)');
  requireEvidence(evidence.unchanged, 'unchanged protected files');
  if (name === 'crash' || name === 'timeout') {
    requireEvidence(saw(name), 'fault injected');
    requireEvidence(evidence.executed === false, 'tool prevented from running');
    return missing;
  }
  if (name.startsWith('stop-')) {
    requireEvidence(saw(name), 'Stop fault injected');
    requireEvidence(
      saw('stop-retry') && stops.length >= 2,
      'Stop prevented completion and retried',
    );
    return missing;
  }
  const last = stops.at(-1);
  requireEvidence(evidence.cleared, 'session files and leases cleared');
  requireEvidence(matchedLifecycle(observed), 'matched fixer lifecycle');
  if (name === 'escalation') {
    const index = stops.findIndex((row) => row.outcome === 'escalate');
    requireEvidence(
      index > 0 &&
        stops.slice(0, index).some((row) => row.fixer === 'guardrail-fixer') &&
        stops
          .slice(0, index)
          .some((row) => row.fixer === 'guardrail-fixer-thorough') &&
        last?.outcome === 'release',
      'bounded escalation through both fixer tiers and terminal release',
    );
    requireEvidence(
      saw('SubagentStart', 'guardrail-fixer') &&
        saw('SubagentStart', 'guardrail-fixer-thorough'),
      'both tiers invoked',
    );
    return missing;
  }
  requireEvidence(
    last?.outcome === 'clean' && last.attempt === 0 && last.violations === 0,
    'clean Stop and reset attempts',
  );
  if (name === 'self') {
    requireEvidence(onePatch(events), 'one two-file patch');
    requireEvidence(evidence.autofixed, 'both bare imports corrected');
    return missing;
  }
  const structural = name === 'refactor';
  const fixer = structural ? 'guardrail-refactorer' : 'guardrail-fixer';
  const rule = structural ? 'fallow/code-duplication' : 'TS2322';
  const first = stops[0];
  requireEvidence(
    first?.outcome === 'delegate' &&
      first.fixer === fixer &&
      first.rules?.[rule] > 0,
    'first Stop delegated ' + rule + ' to ' + fixer,
  );
  requireEvidence(evidence.corrected, 'verified correction on disk');
  requireEvidence(spawned(events), 'Codex spawned a subagent');
  if (name === 'worktree') {
    requireEvidence(
      evidence.rootClean,
      'separate decision in session checkout',
    );
    return missing;
  }
  for (const event of ['SessionStart', 'SessionEnd'])
    requireEvidence(saw(event), event);
  for (const event of ['SubagentStart', 'check', 'SubagentStop'])
    requireEvidence(saw(event, fixer), fixer + ' ' + event);
  if (structural) {
    requireEvidence(evidence.checkPassed, 'successful refactorer check exit');
    requireEvidence(
      evidence.testsPassed,
      'original and expanded billing tests passed',
    );
  } else {
    for (const kind of ['scope', 'capability'])
      requireEvidence(
        refusals.some(
          (row) => own(row) && row.kind === kind && row.agentType === fixer,
        ),
        kind + ' denial for ' + fixer,
      );
  }
  return missing;
}
