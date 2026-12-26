/**
Waiting in the foreground is the most expensive thing an agent does while
doing nothing.

Measured on an adopting repo, background lane agents spent about 27% of a
weekly usage limit WAITING: on the pre-push gate queued behind a machine-wide
lock, and on CI. They waited in foreground loops -- `until ! kill -0 <pid>;
do sleep 20; done`, `gh pr checks --watch` -- which hit the shell tool's
ten-minute timeout, so the agent woke every ten minutes. A prompt cache lasts
five, so every wake re-paid a 400-540k-token context.

Claude Code already wakes an agent exactly once when a `run_in_background`
command exits. So the cheap shape exists; this module names the expensive
one, narrowly, so the PreToolUse hook can deny it and say which to use.

Narrow on purpose: an explicit list of commands whose ONLY job is to wait.
A denial an agent cannot predict is a tax on every command it runs.
*/

import { COMMAND_START, withoutQuotedHeredocBodies } from './shell-command.js';

/**
An escaped quote or backslash outside quotes -- the only escapes there that
change where a string starts -- a single-quoted string, or a double-quoted
one (whose own escapes are skipped over), each possibly unterminated. The alternatives start on different characters and the
double-quoted body's two branches are disjoint, so there is one parse.
*/
const QUOTED = /\\[\\'"]|'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?/g;

/**
The command with the CONTENTS of its quoted strings removed, quotes kept.

A wait named inside an argument -- a commit message, an `echo` -- runs
nothing. Double quotes honour a backslash escape, single quotes do not, as in
the shell. An unterminated quote drops the rest of the command: a guess here
can only cost a missed denial, never a spurious one.
*/
export function withoutQuotedText(command: string): string {
  return command.replaceAll(QUOTED, (quoted) => {
    const [open = ''] = quoted;
    if (open === '\\') {
      return quoted;
    }
    return quoted.length > 1 && quoted.endsWith(open) ? `${open}${open}` : open;
  });
}

/**
Words that run the command after them in the same process tree, so a wait
behind them is still a wait: `nice`, `time`, `env`, `command`, `exec`,
`timeout`, `stdbuf`, `ionice`, `caffeinate`, `nohup`, `setsid`, each with
any flags or numeric arguments, and a bare `VAR=value`. `nohup`/`setsid` are
here too: on their own they detach nothing a foreground wait needs, and only
together with a trailing `&` do they hand the job off (see `DETACHED_JOB`).
*/
export const WRAPPERS = String.raw`(?:(?:(?:nice|time|env|command|exec|timeout|stdbuf|ionice|caffeinate|nohup|setsid)(?:[ \t]+(?:-\S*|\d+(?:\.\d+)?[smhd]?))*|[A-Za-z_]\w*=\S*)[ \t]+)*`;

/**
Command position, past any wrapper words.
*/
const AT_COMMAND = `${COMMAND_START}${WRAPPERS}`;

/**
A job handed off for good: `nohup` or `setsid` at command position (past any
wrappers), and a lone `&` closing that same command -- not the `&` of a
`2>&1` or `&>`. Only that pair outlives the agent's shell, so only it is
taken out before matching.

The scan stops at every command boundary (`|`, `&&`, `||`, a backtick, a
bracket): `nohup` covers its own command, so in `nohup true | gh run watch &`
the watch is still attached and must stay visible.
*/
const DETACHED_JOB = new RegExp(
  String.raw`(${COMMAND_START})${WRAPPERS}(?:nohup|setsid)\b(?:[^\n;|&\`(){}]|(?<=[<>])&|&(?=>))*(?<![<>&])&(?![&>])`,
  'g',
);

/**
`gh pr checks` with `--watch` among its own arguments. Captures the rest of
that one command, up to the next boundary, so a help argument before or
after `--watch` is seen.
*/
const GH_PR_CHECKS_WATCH = new RegExp(
  String.raw`${AT_COMMAND}gh[ \t]+pr[ \t]+checks\b(?=[^\n;&|]*[ \t]--watch\b)([^\n;&|]*)`,
  'g',
);

/**
`gh run watch`, capturing the rest of that one command as its arguments.
*/
const GH_RUN_WATCH = new RegExp(
  String.raw`${AT_COMMAND}gh[ \t]+run[ \t]+watch\b([^\n;&|]*)`,
  'g',
);

/**
An `until`/`while` loop, capturing its condition: everything up to the `;`
or newline before its `do`.
*/
const WAIT_LOOP = new RegExp(
  String.raw`${AT_COMMAND}(?:until|while)[ \t]([^;\n]*)`,
  'g',
);

/**
A condition that polls a process for liveness.
*/
const PROCESS_POLL = /\bkill[ \t]+-0\b|\bpgrep\b/;

/**
A `sleep` in command position -- also straight after `do`, `then` or `else`,
where a polling loop puts it. Captures the number and its unit.
*/
const SLEEP = new RegExp(
  String.raw`${COMMAND_START}(?:(?:do|then|else)[ \t]+)?${WRAPPERS}sleep[ \t]+(\d+(?:\.\d+)?)([smhd]?)(?![\w.])`,
  'g',
);

/**
Seconds per `sleep` unit. A bare number is seconds, which is the fallback
below rather than an entry here.
*/
const SECONDS_PER_UNIT: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
};

/**
`npx` with any flags of its own, `--no-install` above all: that is how the
guidance spells every command (`launcher.ts`).
*/
const NPX = String.raw`npx[ \t]+(?:-\S+[ \t]+)*`;

/**
`guardrails ship`, however the CLI is reached: by bin name, through `npx`,
or as `node <path>/cli.mjs` (the `node -e "import(...)"` form reads as
`node -e "" guardrails ship` once its quoted text is gone). Captures the
rest of that one command, up to the next boundary, as its arguments.
*/
const SHIP = new RegExp(
  String.raw`${AT_COMMAND}(?:${NPX}|node[ \t]+[^\n;&|]*[ \t/])?(?:guardrails(?:-core)?|cli\.mjs)[ \t]+ship\b([^\n;&|]*)`,
  'g',
);

/**
`--help` or `-h` as a whole argument. `ship --help` prints its usage and
pushes nothing (#151), and `gh run watch --help` watches nothing (#297), so
neither waits. The text it tests is what follows the command's name, so an
argument always has a space or tab before it.
*/
const HELP_ARGUMENT = /[ \t](?:--help|-h)(?=[ \t]|$)/;

/**
Whether any command `pattern` finds would really run, not print its help.
`pattern` captures that one command's arguments. Every occurrence must ask
for help to pass: one help call does not excuse a real wait beside it.
*/
function hasRealCall(text: string, pattern: RegExp): boolean {
  return text
    .matchAll(pattern)
    .some(([, argumentText = '']) => !HELP_ARGUMENT.test(argumentText));
}

// Expose the child of a foreground wrapper to the normal checks. Replacing
// a background prefix with ':' keeps argv out of command position while
// leaving subsequent shell commands visible.
const CODEX_RUN = new RegExp(
  String.raw`(${AT_COMMAND})(?:${NPX}guardrails-core|guardrails-core|node[ \t]+(?:[^\s;&|]+/)?cli\.mjs)[ \t]+codex-run[ \t]+(?:(--background)[ \t]+)?--[ \t]+`,
  'g',
);
function longSleep(text: string, limitSeconds: number): string | undefined {
  for (const [, amount = '', unit = ''] of text.matchAll(SLEEP)) {
    if (Number(amount) * (SECONDS_PER_UNIT[unit] ?? 1) > limitSeconds) {
      return `sleep ${amount}${unit}`;
    }
  }
  return undefined;
}

function isPollingLoop(text: string): boolean {
  return text
    .matchAll(WAIT_LOOP)
    .some(([, condition = '']) => PROCESS_POLL.test(condition));
}

/**
The foreground wait this command would run, named for the denial message, or
`undefined` when it runs none. `sleepLimitSeconds` is the longest `sleep`
that still counts as a pause.

A job started detached -- `nohup node ./node_modules/guardrails-core/dist/cli.mjs ship … &`,
`setsid gh run watch … &` -- is taken out first (`DETACHED_JOB`), so it is
not a wait. Nothing else is: a bare `… &` ties the job to the shell, and on
a host with no wake-on-exit the agent still has to poll it; a wrapper such
as `nice` or `time`, or `nohup` without the `&`, is seen through.
*/
export function foregroundWait(
  command: string,
  sleepLimitSeconds: number,
): string | undefined {
  const text = withoutQuotedText(withoutQuotedHeredocBodies(command))
    .replaceAll(DETACHED_JOB, '$1:;')
    .replaceAll(
      CODEX_RUN,
      (_match, prefix: string, background: string | undefined) =>
        prefix + (background ? ': ' : ''),
    );
  if (hasRealCall(text, GH_PR_CHECKS_WATCH)) {
    return 'gh pr checks --watch';
  }
  if (hasRealCall(text, GH_RUN_WATCH)) {
    return 'gh run watch';
  }
  if (isPollingLoop(text)) {
    return 'a wait loop on kill -0 or pgrep';
  }
  if (hasRealCall(text, SHIP)) {
    return 'guardrails ship';
  }
  return longSleep(text, sleepLimitSeconds);
}

/**
The denial, in the lines an agent needs to change what it does. Claude Code
wakes on exit. Codex can queue a message in the originating session.
*/
export function foregroundWaitDenial(
  wait: string,
  dialect: 'claude' | 'codex' | 'copilot' | 'antigravity' = 'claude',
): string {
  if (dialect === 'antigravity')
    return `guardrails: ${wait} waits in the foreground. Use run_command with WaitMsBeforeAsync set to 100 and end the turn. Antigravity reports completion. Do not poll.`;
  if (dialect !== 'claude') {
    // Only `guardrails ship` writes a status file of its own; anything else
    // has to be told to leave its outcome somewhere.
    const outcome =
      wait === 'guardrails ship'
        ? `ship's outcome lands in .guardrails/state/ship-status.json`
        : `have it write its outcome to a file (\`> out.log 2>&1\`)`;
    return (
      `guardrails: ${wait} waits inside the agent, and every check re-reads ` +
      'your whole context. ' +
      (dialect === 'codex'
        ? 'For an authorized wake, verify `codex-run --check` and use `codex-run --background -- <command>`. Otherwise, '
        : '') +
      `arrange a handoff and start it detached (\`nohup … &\`). ${outcome}. (Turn this off with ` +
      `"denyForegroundWaits": false.)`
    );
  }
  return (
    `guardrails: ${wait} waits in the foreground. Run it with ` +
    `run_in_background: true and end your turn; you are woken once, when it ` +
    `exits.\nA foreground wait times out and wakes you again and again, and ` +
    `every wake after the 5-minute prompt-cache window re-pays your whole ` +
    `context. (Turn this off with "denyForegroundWaits": false.)`
  );
}
