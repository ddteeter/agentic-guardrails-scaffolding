import { LAUNCHER } from './launcher.js';
import { randomUUID } from 'node:crypto';
/**
`guardrails ship`: push the branch, find or open its pull request, wait for
its checks, and write down how it went -- as ONE command an agent can run
with `run_in_background` and be woken by once.

The three waits this replaces were the expensive part of shipping. The
push gate queues behind a machine-wide lock and can take most of an hour;
CI takes as long again. An agent that watched either in the foreground woke
every ten minutes on the tool timeout and re-paid its whole context each time
(see `foreground-wait.ts`). Backgrounded as one command, it is woken once,
reads one status file, and acts on its state.

ship runs the push gate itself, before `git push` (#204). Run from inside
the pre-push hook, the gate's wait for the lock held the push's connection
open, and a remote that closed it as idle turned a gate verdict into a
transport error. Now the gate waits with no connection open, its exit
decides the outcome, and the hook's own gate finds this tree's pass record
and returns at once. No marker or variable tells the hook to skip: any
miss -- the tree changed, the base moved -- runs the full gate in the hook,
as before.

Every git and gh call goes through the injected `Exec`, so the outcome
classification is tested without a network.
*/

import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { BASE_ENVIRONMENT_VARIABLE } from './base-reference.js';
import {
  type Listing,
  readEvidence,
  readRuns,
  readWorkflowNames,
  type Run,
} from './ci-evidence.js';
import { pushTreeProblem } from './push-hook.js';
import type { Exec, ExecResult } from './exec.js';
import {
  type Answer,
  callGitHub,
  type GitHub,
  headOwner,
  type PullRequest,
  pullRequestOf,
  pullRequestsOf,
  readList,
  type Refusal,
  REPOSITORY_API,
} from './github-rest.js';
import { isRecord } from './is-record.js';
import {
  logShipRun,
  projectName,
  runLogSize,
  type RunClock,
  startRun,
} from './gate-run-log.js';
import { HOLD_CAP_EXIT, HOLD_CAP_MARKER } from './hold-cap.js';
import { LOCK_TIMEOUT_EXIT, LOCK_TIMEOUT_MARKER } from './mutation-lock.js';
import {
  PREFLIGHT_FAILED_MARKER,
  preflightFailedCommand,
  type PreflightRun,
  runPreflight,
} from './preflight.js';
import { duration } from './run-stats.js';
import {
  splitTitleLine,
  titleTypeMismatch,
  type TypeMismatch,
} from './pr-title.js';

type ShipState =
  | 'green'
  | 'gate-blocked'
  | 'preflight-failed'
  | 'preflight-hung'
  | 'lock-timeout'
  | 'ci-red'
  | 'behind'
  | 'conflicting'
  | 'error';

export interface ShipStatus {
  state: ShipState;
  branch: string;
  pr: number | null;
  url: string | null;
  /**
  The checks that failed or were cancelled, on `ci-red`; the files that
  conflict with the base, on `conflicting`; the command that failed, on
  `preflight-failed`, or that `guardrails lock` stopped at its hold cap, on
  `preflight-hung` (#421).
  */
  failing: string[];
  /**
  The last lines of the output that decided the state.
  */
  tail: string;
  finishedAt: string;
  /**
  What went wrong without changing the outcome -- attachments that were not
  posted. Always present, empty when nothing did.
  */
  warnings: string[];
  /**
  What to do next, on `ci-red`; `null` in every other state.
  */
  diagnosis: Diagnosis | null;
  /**
  On `gate-blocked`, the gate's own pointer (#422): the fixer to spawn, its
  manifest, and the one check line it may run. `null` in every other state,
  and when ship ran outside a session, whose block opens no fix loop.
  */
  pointer: string | null;
}

/**
What can be done about a `ci-red`, from evidence only. Whether a failure
is flaky is never guessed: ship says only whether the base moved since the
commit was tested, and which workflow runs have failed jobs to re-run.
*/
interface Diagnosis {
  /**
  Whether the pushed commit still contains `origin/<base>`, asked after CI.
  */
  base: 'contains' | 'moved' | 'unknown';
  /**
  The ids of the workflow runs `--rerun-failed` would re-run.
  */
  rerunnable: number[];
  /**
  `wait` when every failed check is a human gate the config names
  (`ship.labelGatedChecks`), which clearing re-runs, whether or not the base
  moved (#264).
  */
  advice: 'wait' | 'rebase' | 'rerun-failed' | 'fix';
  /**
  The advice as one line, for the summary.
  */
  next: string;
}

/**
How to run the push gate: a command and its arguments.
*/
export interface PushGate {
  command: string;
  args: readonly string[];
}

export interface ShipOptions {
  exec: Exec;
  repoRoot: string;
  /**
  The push gate exactly as the pre-push hook runs it, which ship runs itself
  before `git push` so the hook finds this tree's pass and returns at once
  (#204).
  */
  pushGate: PushGate;
  /**
  The branch a new pull request targets.
  */
  baseBranch: string;
  /**
  Whether `baseBranch` was given (`--base`) rather than resolved. A given
  base is handed to both push gates in `GUARDRAILS_BASE`, which they would
  not otherwise know (#262); a resolved one they resolve alike.
  */
  baseFromFlag?: boolean | undefined;
  /**
  Remember `base` as `branch`'s pull request base once ship opens one
  (#262), so a gate that remembered "no pull request" for the branch
  before it existed does not keep scoping to the configured base.
  */
  rememberBase?: ((branch: string, base: string) => void) | undefined;
  /**
  A pull request body to open with; otherwise it is made from the commits.
  */
  bodyFile?: string | undefined;
  /**
  The title a new pull request opens with. Otherwise the body file's leading
  `# <title>` line, else the last commit's subject (#175).
  */
  title?: string | undefined;
  /**
  Push with `--force-with-lease`, for a branch rewritten since its last push.
  */
  forceWithLease?: boolean | undefined;
  /**
  Push nothing: re-run the failed jobs of the pushed commit's red runs, then
  wait for them as a ship waits for CI.
  */
  rerunFailed?: boolean | undefined;
  /**
  Media to attach to the pull request, each `<file>[#<alt text>]` as gh takes
  it: on a new PR through `gh pr create`, on an open one as a comment.
  */
  attach?: readonly string[] | undefined;
  /**
  `ship.preflight` (#243): commands run before the push gate, each from the
  repository root, stopping at the first to fail; `warnings` are the
  entries the config dropped.
  */
  preflight?:
    | {
        commands: readonly string[];
        warnings: readonly string[];
      }
    | undefined;
  /**
  `ship.labelGatedChecks` (#264): the checks that are human gates. When
  every failed check is one of them, the diagnosis is `wait`.
  */
  labelGatedChecks?: readonly string[] | undefined;
  now?: () => Date;
  /**
  Waits between looks for checks that have not registered; a seam for tests.
  */
  delay?: ((ms: number) => Promise<void>) | undefined;
  /**
  The gate lock's path; the ship's row goes in the run log beside it (#176).
  */
  lockPath?: string | undefined;
  /**
  This ship's id in the run log; a fresh one by default.
  */
  shipId?: string;
  runClock?: RunClock;
}

/**
When ship pushed and watched CI, epoch milliseconds, for its run-log row.
*/
interface ShipTimes {
  pushMs?: number;
  ciMs?: number;
}

/**
What the scaffolded pre-push hook prints when it gave up waiting for the
machine-wide gate lock. Exported so the template and this classifier are
pinned to one string by a test, not by memory.
*/

/**
What the scaffolded pre-push hook prints when guardrails-core is missing
from the checkout. It shares the push-blocked prefix, but no gate ran: the
fix is `npm ci`, not a code change, so it is reported as an error.
*/
export const NOT_INSTALLED_MARKER =
  'guardrails-core is not installed in this checkout';

/**
What the scaffolded hooks print when the gate itself blocked the push.
*/
const GATE_BLOCK_MARKER = 'guardrails: push blocked';

const TAIL_LINES = 40;

/**
Green is not believed until ship has looked this many times, this far
apart: CI registers its checks and runs a few seconds after the push, some
later than others, and a check that finished before the rest registered
would read as all there is. A failure is believed at once.
*/
const REGISTRATION_LOOKS = 8;
const REGISTRATION_DELAY_MS = 15_000;

/**
How long between looks after that (#293). A look is three calls, so a ship
spends about 180 of the account's 5,000 REST calls an hour, and several
ships at once stay well inside it. CI takes tens of minutes, so learning a
result up to a minute late costs nothing.
*/
const WATCH_DELAY_MS = 60_000;

/**
How many times ship asks for something GitHub may yet answer.
*/
const READ_TRIES = 5;

function output(result: ExecResult): string {
  return [result.stdout, result.stderr]
    .filter((text) => text.trim() !== '')
    .join('\n');
}

function tailOf(text: string): string {
  return text.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
}

/**
Why a push failed, from what the hook printed. ship's own gate has passed
by the time it pushes, so this is reached only when the hook's gate missed
that pass and ran in full (or when git failed for another reason). A lock
timeout is checked first: the hook that timed out also says the push was
blocked. An uninstalled checkout says so too, but no gate ran, so it is an
error.

Only the hook's own last `push blocked` line says whether the checkout was
uninstalled (#178). The gate's output runs the project's tests, and text
from anywhere in it once turned a gate block into an `error`.
*/
export function classifyPushFailure(
  result: ExecResult,
): 'gate-blocked' | 'preflight-failed' | 'lock-timeout' | 'error' {
  const text = output(result);
  if (text.includes(LOCK_TIMEOUT_MARKER)) {
    return 'lock-timeout';
  }
  const verdict = text
    .split('\n')
    .findLast(
      (line) =>
        line.startsWith(GATE_BLOCK_MARKER) ||
        line.startsWith(PREFLIGHT_FAILED_MARKER),
    );
  if (verdict === undefined || verdict.includes(NOT_INSTALLED_MARKER)) {
    return 'error';
  }
  return verdict.startsWith(PREFLIGHT_FAILED_MARKER)
    ? 'preflight-failed'
    : 'gate-blocked';
}

/**
A preflight-failed outcome read out of a failed push's `text`: the hook's
`guardrails preflight` named the command it stopped on (#243).
*/
function hookPreflightFailed(text: string): Outcome {
  const command = text
    .split('\n')
    .map((line) => preflightFailedCommand(line))
    .findLast((named) => named !== undefined);
  return {
    ...failure('preflight-failed', text),
    failing: command === undefined ? [] : [command],
  };
}

/**
The lines a blocked gate prints for what blocked it (`printGateDetail`): a
violation, `<file>:<line> [<rule>] <message> (<tool>)`, and an added
suppression, `<file>:<line> added <kind>: <text>`. Anchored, with classes
that cannot overlap the separators after them, so a match never
backtracks.
*/
const VIOLATION_LINE = /^([^\s:]+):(\d+|\?) \[([^\]\s]+)\](?: |$)/;
const SUPPRESSION_LINE = /^([^\s:]+):(\d+) added ([^\s:]+):/;

/**
One line of the gate's output as an entry of `failing`, when it is one.
*/
function gateFailure(line: string): string[] {
  const violation = VIOLATION_LINE.exec(line);
  if (violation !== null) {
    const [, file = '', at = '', rule = ''] = violation;
    return [`${file}:${at} ${rule}`];
  }
  const suppression = SUPPRESSION_LINE.exec(line);
  if (suppression !== null) {
    const [, file = '', at = '', kind = ''] = suppression;
    return [`${file}:${at} added ${kind}`];
  }
  return [];
}

/**
What a blocked gate printed as blocking it, each `<file>:<line> <rule>` or
`<file>:<line> added <kind>`, in the order it printed them.
*/
export function gateFailures(text: string): string[] {
  return text.split('\n').flatMap((line) => gateFailure(line));
}

/**
What the line holding a shipped gate's pointer starts with. The gate prints
it on one line, and ship reads it back out of the gate's output (#422).
*/
export const SHIP_POINTER_MARKER = 'guardrails ship pointer:';

/**
The pointer in a blocked gate's `text`. The last such line: the gate prints
it at its end, after the output of the project's own tests (#178).
*/
function pointerIn(text: string): string | undefined {
  return text
    .split('\n')
    .findLast((line) => line.startsWith(SHIP_POINTER_MARKER))
    ?.slice(SHIP_POINTER_MARKER.length)
    .trim();
}

/**
A gate-blocked outcome, with what blocked it and what to do about it read
out of `text`.
*/
function gateBlocked(text: string): Outcome {
  return {
    ...failure('gate-blocked', text),
    failing: gateFailures(text),
    pointer: pointerIn(text),
  };
}

/**
Check outcomes that mean the check did not pass.
*/
const RED_OUTCOMES: ReadonlySet<string> = new Set(['fail', 'cancel']);

/**
Workflow run conclusions that mean nothing went wrong. Any other end is red.
Runs are read at all because a workflow that fails to start
(`startup_failure`), or waits for someone to allow it (`action_required`),
creates no checks to fail (#172).
*/
const PASSED_CONCLUSIONS: ReadonlySet<string> = new Set([
  'success',
  'skipped',
  'neutral',
]);

/**
Conclusions of a run that never had a job, so has none to re-run.
*/
const JOBLESS_CONCLUSIONS: ReadonlySet<string> = new Set([
  'startup_failure',
  'action_required',
]);

/**
What CI says about the pushed commit, from every place ship reads it.
*/
interface Evidence extends Listing {
  /**
  The names of the checks the base branch requires.
  */
  required: readonly string[];
}

type Outcome = Omit<
  ShipStatus,
  'branch' | 'finishedAt' | 'warnings' | 'diagnosis' | 'pointer'
> & { pointer?: string | undefined };

/**
An outcome with what was warned on the way, and the diagnosis of a `ci-red`.
*/
type Finished = Outcome & {
  warnings: string[];
  diagnosis: Diagnosis | null;
};

/**
An outcome reached before CI said anything: no warnings, nothing to diagnose.
*/
function stopped(outcome: Outcome): Finished {
  return { ...outcome, warnings: [], diagnosis: null };
}

function failure(state: ShipState, tail: string): Outcome {
  return { state, pr: null, url: null, failing: [], tail: tailOf(tail) };
}

/**
Run gh in the repository being shipped.
*/
function gh(options: ShipOptions, args: string[]): Promise<ExecResult> {
  return options.exec('gh', args, { cwd: options.repoRoot });
}

/**
What gh said, then which call ship stopped at: GitHub's own words for a call
it refuses do not always say which one it was. The call comes last, where
the tail keeps it.
*/
function stoppedAt(call: string, text: string): string {
  return `${text}\nguardrails ship: stopped at \`${call}\`.`;
}

function refused({ call, text }: Refusal): string {
  return stoppedAt(call, text);
}

function gitHubOf(options: ShipOptions): GitHub {
  const now = options.now ?? (() => new Date());
  return {
    exec: options.exec,
    repoRoot: options.repoRoot,
    now: () => now().getTime(),
  };
}

/**
Whether asking again could be answered: GitHub said to wait, had a fault of
its own, answered in part, or was not reached.
*/
function canPass({ status, waitMs }: Refusal): boolean {
  return (
    waitMs !== undefined ||
    status === undefined ||
    status === 200 ||
    status >= 500
  );
}

/**
Read something the ship cannot go on without. Each wait is twice the last,
and never shorter than GitHub asked for.
*/
async function patiently<Value>(
  options: ShipOptions,
  read: () => Promise<Answer<Value>>,
): Promise<Answer<Value>> {
  const delay = options.delay ?? defaultDelay;
  for (let tries = 1; ; tries += 1) {
    const answer = await read();
    if (
      tries === READ_TRIES ||
      !('refusal' in answer) ||
      !canPass(answer.refusal)
    ) {
      return answer;
    }
    await delay(
      Math.max(answer.refusal.waitMs ?? 0, WATCH_DELAY_MS * 2 ** (tries - 1)),
    );
  }
}

/**
The branch's open pull request; `undefined` when it has none. Read-only: it
never opens one. A closed or merged one is not the branch's any more.
*/
async function openPullRequest(
  options: ShipOptions,
  branch: string,
): Promise<Answer<PullRequest | undefined>> {
  const open = await pullRequestsOf(gitHubOf(options), branch, 'open');
  return 'refusal' in open ? open : { value: open.value[0] };
}

/**
git's refusal of a push that would drop commits the remote has: the branch
was rebased or amended since it was last pushed, or someone else pushed.
*/
const REWRITTEN_BRANCH =
  /\[rejected\][^\n]*\((?:non-fast-forward|stale info|fetch first)\)/;

const REWRITTEN_BRANCH_HINT =
  'guardrails ship: the branch was rewritten since its last push ' +
  '(rebased?); re-run with --force-with-lease';

/**
How a connection to a remote reads when it drops, from ssh, git or the
transport under them. No host is named: a remote can be anywhere.
*/
const TRANSPORT_FAILURE =
  /Connection (?:to \S+ )?closed by|Connection reset by peer|Connection timed out|the remote end hung up unexpectedly|Broken pipe/;

const TRANSPORT_HINT =
  'guardrails ship: the push gate passed, but the connection to the remote ' +
  'dropped during the push. Ship again: the pass is remembered, so the ' +
  'gate returns at once.';

/**
What to tell the agent about a failed push, when there is something: git
refused it as a rewrite (ship never forces on its own), or the connection
dropped after the gate passed. A block is not a dropped connection, even
when the remote closed it while the hook's gate ran.
*/
function pushHint(text: string, state: ShipState): string | undefined {
  if (REWRITTEN_BRANCH.test(text)) {
    return REWRITTEN_BRANCH_HINT;
  }
  return state === 'error' && TRANSPORT_FAILURE.test(text)
    ? TRANSPORT_HINT
    : undefined;
}

/**
A failed push's output, with its hint appended when it has one.
*/
function pushFailureText(pushed: ExecResult, state: ShipState): string {
  const text = output(pushed);
  const hint = pushHint(text, state);
  return hint === undefined ? text : `${text}\n${hint}`;
}

/**
An outcome that stopped the ship before anything was pushed, still naming
the pull request the branch already has: a blocked gate or a failed push
does not make an open PR disappear (deferred from #122).
*/
async function withExistingPullRequest(
  options: ShipOptions,
  branch: string,
  outcome: Outcome,
): Promise<Outcome> {
  const open = await openPullRequest(options, branch);
  return 'refusal' in open || open.value === undefined
    ? outcome
    : { ...outcome, pr: open.value.number, url: open.value.url };
}

/**
A failed push, with the pull request the branch already has.
*/
function pushFailure(
  options: ShipOptions,
  branch: string,
  pushed: ExecResult,
): Promise<Outcome> {
  const state = classifyPushFailure(pushed);
  const text = pushFailureText(pushed, state);
  return withExistingPullRequest(options, branch, pushOutcome(state, text));
}

/**
A failed push's outcome, with what failed read out of its text.
*/
function pushOutcome(state: ShipState, text: string): Outcome {
  if (state === 'gate-blocked') {
    return gateBlocked(text);
  }
  return state === 'preflight-failed'
    ? hookPreflightFailed(text)
    : failure(state, text);
}

/**
The environment a ship's gate runs in, push hook included.
*/
function gateEnvironment(options: ShipOptions): NodeJS.ProcessEnv {
  // The gate stamps this id on its run-log row, which is how this ship finds
  // its gate's time afterwards (#176). A label only: nothing reads it to
  // decide whether to gate.
  const environment: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key !== BASE_ENVIRONMENT_VARIABLE,
    ),
  );
  environment.GUARDRAILS_SHIP_ID = shipIdOf(options);
  // The base this ship resolved, not one an outer process exported (#262).
  if (options.baseFromFlag === true) {
    environment[BASE_ENVIRONMENT_VARIABLE] = options.baseBranch;
  }
  return environment;
}

/**
Supply OpenSSH keepalives only when Git would use its default transport.
*/
async function pushEnvironment(
  options: ShipOptions,
): Promise<NodeJS.ProcessEnv> {
  const env = gateEnvironment(options);
  if (
    env.GIT_SSH_COMMAND !== undefined ||
    env.GIT_SSH !== undefined ||
    env.GIT_SSH_VARIANT !== undefined
  )
    return env;
  const configured = await options.exec(
    'git',
    ['config', '--get', 'core.sshCommand'],
    { cwd: options.repoRoot },
  );
  if (
    configured.code === 1 &&
    configured.signal === undefined &&
    configured.stderr === ''
  ) {
    env.GIT_SSH_COMMAND =
      'ssh -o ServerAliveInterval=20 -o ServerAliveCountMax=30';
  }
  return env;
}

/**
Run the push gate the way the pre-push hook does, from the repository
root. It takes the machine-wide lock while no connection to the remote is
open, which is the point (#204).
*/
function runPushGate(options: ShipOptions): Promise<ExecResult> {
  return options.exec(options.pushGate.command, [...options.pushGate.args], {
    cwd: options.repoRoot,
    env: gateEnvironment(options),
  });
}

const NOTHING_PUSHED = 'Nothing was pushed.';

/**
What the push gate's run says about pushing: `undefined` to push, or the
outcome to stop on. The signal is read BEFORE the exit code: the exec seam
reports a killed child as exit 0, and a gate that never reached a verdict
must never read as a pass.
*/
function gateVerdict(gated: ExecResult): Outcome | undefined {
  const text = output(gated);
  if (gated.signal !== undefined) {
    return failure(
      'error',
      `${text}\nguardrails ship: the push gate was ended by ${gated.signal} ` +
        `before it reached a verdict. ${NOTHING_PUSHED}`,
    );
  }
  if (gated.spawnFailed === true) {
    return failure(
      'error',
      `${text}\nguardrails ship: the push gate could not be started. ` +
        NOTHING_PUSHED,
    );
  }
  if (gated.code === 0) {
    return undefined;
  }
  if (gated.code === LOCK_TIMEOUT_EXIT) {
    return failure('lock-timeout', text);
  }
  if (gated.code === 1) {
    return gateBlocked(text);
  }
  return failure(
    'error',
    `${text}\nguardrails ship: the push gate exited ` +
      `${String(gated.code)}, which is neither a pass nor a block. ` +
      NOTHING_PUSHED,
  );
}

/**
The outcome to stop on when HEAD is no longer `sha` after the gate, or
`undefined` when it still is. The gate checked one commit; pushing another
would push what it never checked.
*/
async function headMoved(
  options: ShipOptions,
  sha: string,
): Promise<Outcome | undefined> {
  const now = await headCommit(options);
  if (typeof now !== 'string') {
    return now;
  }
  return now === sha
    ? undefined
    : failure(
        'error',
        `guardrails ship: HEAD moved from ${sha} to ${now} while preflight ` +
          `or the push gate ran, so they did not check what would be ` +
          `pushed. Ship again. ${NOTHING_PUSHED}`,
      );
}

const PREFLIGHT_STOPPED = 'Nothing was pushed; the gate did not run.';

/**
The hold-cap line of a command `guardrails lock` stopped at its cap (#421),
or `undefined`. Both the exit code and the line are needed: a command may
exit 124 of its own accord, and a test may print the line (#178).
*/
function holdCapLineOf(result: ExecResult): string | undefined {
  return result.code === HOLD_CAP_EXIT
    ? output(result)
        .split('\n')
        .findLast((line) => line.startsWith(HOLD_CAP_MARKER))
    : undefined;
}

/**
`20m03s, past its 20m00s cap`, from the hold-cap line's `after <n>s (cap
<n>s`; `past its cap` when it names no times.
*/
function heldText(capLine: string): string {
  const times = /after (\d+)s \(cap (\d+)s/u.exec(capLine);
  return times === null
    ? 'past its cap'
    : `${duration(Number(times[1]) * 1000)}, past its ` +
        `${duration(Number(times[2]) * 1000)} cap`;
}

/**
What a preflight run says about going on to the gate: `undefined` to go
on, or the outcome to stop on. A command that exited non-zero is
`preflight-failed` -- or `preflight-hung`, when `guardrails lock` stopped it
at its hold cap; one that reached no verdict is an `error`.
*/
function preflightOutcome(run: PreflightRun): Outcome | undefined {
  if (run.verdict === 'failed') {
    const { command, result } = run;
    const capLine = holdCapLineOf(result);
    return {
      ...(capLine === undefined
        ? failure(
            'preflight-failed',
            `${output(result)}\nguardrails ship: preflight "${command}" exited ` +
              `${String(result.code)}. ${PREFLIGHT_STOPPED}`,
          )
        : failure(
            'preflight-hung',
            `${output(result)}\nguardrails ship: preflight "${command}" held ` +
              `the gate lock ${heldText(capLine)}, and was stopped. ` +
              PREFLIGHT_STOPPED,
          )),
      failing: [command],
    };
  }
  return run.verdict === 'error'
    ? failure(
        'error',
        `${output(run.result)}\nguardrails ship: preflight "${run.command}" ` +
          `${run.why}. ${PREFLIGHT_STOPPED}`,
      )
    : undefined;
}

/**
Run `ship.preflight` before the gate (#243): `undefined` to go on to the
gate, or the outcome to stop on. Nothing configured asks nothing. A pass
is followed by the HEAD check, so a command that commits cannot lead into
a gate of another commit.
*/
async function preflightStop(
  options: ShipOptions,
  branch: string,
  sha: string,
): Promise<Outcome | undefined> {
  const { preflight } = options;
  if (preflight === undefined || preflight.commands.length === 0) {
    return undefined;
  }
  const run = await runPreflight({
    exec: options.exec,
    repoRoot: options.repoRoot,
    commands: preflight.commands,
    env: gateEnvironment(options),
    remember: true,
  });
  const verdict = preflightOutcome(run) ?? (await headMoved(options, sha));
  return verdict === undefined
    ? undefined
    : withExistingPullRequest(options, branch, verdict);
}

/**
Run the push gate, then push only on its pass, and only the commit it
gated: the warnings to carry on with, or the outcome to stop on.
*/
async function gateThenPush(
  options: ShipOptions,
  branch: string,
  sha: string,
): Promise<Outcome | string[]> {
  const verdict =
    gateVerdict(await runPushGate(options)) ?? (await headMoved(options, sha));
  if (verdict !== undefined)
    return withExistingPullRequest(options, branch, verdict);
  const problem = await pushTreeProblem(options.exec, options.repoRoot);
  return problem === undefined
    ? pushHead(options, branch, sha)
    : failure('preflight-failed', problem);
}

/**
The commit `origin` has for the branch, or `''` when it has no such branch
(or could not be asked).
*/
async function remoteHead(
  options: ShipOptions,
  branch: string,
): Promise<string> {
  const reference = `refs/heads/${branch}`;
  const listed = await options.exec('git', ['ls-remote', 'origin', reference], {
    cwd: options.repoRoot,
  });
  // ls-remote matches the END of a ref, so another branch's line can come
  // back too: only the line for this exact ref counts.
  return listed.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([, name]) => name === reference)
    .map(([commit]) => commit)
    .join('');
}

/**
How a push that exited 0 without pushing ended, for the warning.
*/
function endingOf(pushed: ExecResult): string {
  return pushed.signal === undefined
    ? 'no signal reported'
    : `ended by ${pushed.signal}`;
}

/**
Push HEAD and confirm `origin` has it: the warnings to carry on when it
does, or the outcome when it does not.

git's exit code is not enough. The exec seam reports a push ended by a
signal as exit 0, and three ships whose push gate ran cold ended that way
with nothing on the remote (#170). On a branch with an open pull request
the old commit's checks were then read as this commit's. So the remote is
asked, and a push that did not land is made once more: the gate has passed
by then, so the second push is quick.
*/
async function pushHead(
  options: ShipOptions,
  branch: string,
  sha: string,
): Promise<Outcome | string[]> {
  const force = options.forceWithLease === true ? ['--force-with-lease'] : [];
  const env = await pushEnvironment(options);
  const push = (): Promise<ExecResult> =>
    options.exec('git', ['push', ...force, '-u', 'origin', 'HEAD'], {
      cwd: options.repoRoot,
      env,
    });
  const first = await push();
  if (first.code !== 0) {
    return pushFailure(options, branch, first);
  }
  if ((await remoteHead(options, branch)) === sha) {
    return [];
  }
  const second = await push();
  if (second.code !== 0) {
    return pushFailure(options, branch, second);
  }
  const remote = await remoteHead(options, branch);
  if (remote === sha) {
    return [
      `the first git push exited 0 without updating origin/${branch} ` +
        `(${endingOf(first)}); pushed again`,
    ];
  }
  return failure(
    'error',
    `guardrails ship: git push exited 0 twice, but origin/${branch} is at ` +
      `${remote || 'nothing'}, not at ${sha} (HEAD). Nothing was checked.\n` +
      `${output(first)}\n${output(second)}`,
  );
}

interface FoundPullRequest {
  pr: PullRequest;
  warnings: string[];
}

/**
The warning for attachments gh did not post: its last line of output, which
is where gh says what failed, on one line so the summary stays one line.
*/
function attachWarning(result: ExecResult): string {
  const last = output(result).trimEnd().split('\n').at(-1) ?? '';
  return `attachments not posted: ${last}`;
}

function attachArguments(options: ShipOptions): string[] {
  return (options.attach ?? []).flatMap((file) => ['--attach', file]);
}

/**
Post the attachments on a pull request that was already open. A failure is
a warning: the push happened and CI still decides the outcome.
*/
async function commentAttachments(
  options: ShipOptions,
  pr: PullRequest,
): Promise<string[]> {
  const attach = attachArguments(options);
  if (attach.length === 0) {
    return [];
  }
  const commented = await gh(options, [
    'pr',
    'comment',
    String(pr.number),
    ...attach,
  ]);
  return commented.code === 0 ? [] : [attachWarning(commented)];
}

/**
What a new pull request opens with.
*/
interface Opening {
  title: string;
  body: string;
  /**
  How the last commit's subject, when nobody chose a title, disagrees with
  the branch.
  */
  mismatch?: TypeMismatch | undefined;
}

/**
What `git log` prints for `args`, trimmed; empty when git could not say.
*/
async function gitLog(options: ShipOptions, args: string[]): Promise<string> {
  const log = await options.exec('git', ['log', ...args], {
    cwd: options.repoRoot,
  });
  return log.stdout.trim();
}

/**
The body of a pull request nobody wrote one for: its only commit's, or the
subject of each of its commits.
*/
async function bodyFromCommits(options: ShipOptions): Promise<string> {
  const subjects = await gitLog(options, [
    '--reverse',
    '--format=%s',
    `origin/${options.baseBranch}..HEAD`,
  ]);
  return subjects.includes('\n')
    ? subjects
        .split('\n')
        .map((subject) => `- ${subject}`)
        .join('\n')
    : gitLog(options, ['-1', '--format=%b']);
}

/**
The title and body a new pull request opens with: `--title`, else the body
file's `# <title>` line (stripped from the body), else the last commit's
subject. The file is read here, after the gate, so an edit made while the
gate ran is what opens.
*/
async function openingOf(
  options: ShipOptions,
  branch: string,
): Promise<Opening | string> {
  const { bodyFile } = options;
  let text: string;
  try {
    text =
      bodyFile === undefined
        ? await bodyFromCommits(options)
        : readFileSync(bodyFile, 'utf8');
  } catch {
    return (
      `guardrails ship: --body-file ${String(bodyFile)} could not be read ` +
      'after the push, so no pull request was opened. Restore it and ship ' +
      'again.'
    );
  }
  // Only a body file names a title: a commit's body may open with a heading.
  const split = bodyFile === undefined ? undefined : splitTitleLine(text);
  const body = split?.body ?? text;
  const given = options.title?.trim() ?? '';
  const chosen = given === '' ? split?.title : given;
  if (chosen !== undefined) {
    return { title: chosen, body };
  }
  const subject = await gitLog(options, ['-1', '--format=%s']);
  return {
    title: subject,
    body,
    mismatch: titleTypeMismatch(branch, subject),
  };
}

/**
The warning for a pull request titled by a last commit whose type is not
the branch's, which a squash merge would carry onto the base (#175).
*/
function titleWarnings(
  pr: PullRequest,
  mismatch: TypeMismatch | undefined,
): string[] {
  if (mismatch === undefined) {
    return [];
  }
  const number = String(pr.number);
  return [
    `PR #${number} is titled by the last commit, "${mismatch.subject}", ` +
      `whose type (${mismatch.found}) is not the branch's ` +
      `(${mismatch.wanted}): retitle it with gh pr edit ${number} --title, ` +
      'and pass --title or start the body file with "# <title>" next time',
  ];
}

/**
Open a pull request through REST. When GitHub refused, or its answer was
lost, the branch may have one all the same: that one is used.
*/
async function createPullRequest(
  options: ShipOptions,
  branch: string,
  { title, body }: Opening,
): Promise<PullRequest | string> {
  const github = gitHubOf(options);
  const owner = await headOwner(github);
  // gh fills in no `{owner}` in a field; a bare branch is the repository's.
  const head = owner === undefined ? branch : `${owner}:${branch}`;
  const created = await callGitHub(github, `${REPOSITORY_API}/pulls`, [
    '--method',
    'POST',
    '--raw-field',
    `title=${title}`,
    '--raw-field',
    `head=${head}`,
    '--raw-field',
    `base=${options.baseBranch}`,
    '--raw-field',
    `body=${body}`,
  ]);
  const pr = 'refusal' in created ? undefined : pullRequestOf(created.value);
  if (pr !== undefined) {
    return pr;
  }
  const open = await patiently(options, () => openPullRequest(options, branch));
  if (!('refusal' in open) && open.value !== undefined) {
    return open.value;
  }
  const call = `gh api ${REPOSITORY_API}/pulls --method POST`;
  return stoppedAt(
    call,
    'refusal' in created
      ? created.refusal.text
      : 'GitHub answered with no pull request',
  );
}

/**
Open a pull request with files attached, which only `gh pr create` can do.
It still opens one when an upload fails, and says so with a failing exit,
so a failed create is only an error once there is no pull request to find.
*/
async function createWithAttachments(
  options: ShipOptions,
  branch: string,
  { title, body }: Opening,
): Promise<FoundPullRequest | string> {
  const created = await gh(options, [
    'pr',
    'create',
    '--base',
    options.baseBranch,
    '--title',
    title,
    '--body',
    body,
    ...attachArguments(options),
  ]);
  const open = await patiently(options, () => openPullRequest(options, branch));
  if (!('refusal' in open) && open.value !== undefined) {
    return {
      pr: open.value,
      warnings: created.code === 0 ? [] : [attachWarning(created)],
    };
  }
  if (created.code !== 0) {
    return stoppedAt('gh pr create', output(created));
  }
  return 'refusal' in open
    ? refused(open.refusal)
    : stoppedAt('gh pr create', 'the new pull request could not be found');
}

/**
What to say of the pull request the branch had before, when it had one:
ship opened another, and did not reuse it.
*/
async function closedWarnings(
  options: ShipOptions,
  branch: string,
): Promise<string[]> {
  const closed = await pullRequestsOf(gitHubOf(options), branch, 'closed');
  if ('refusal' in closed) {
    return [
      `could not tell whether ${branch} had an earlier pull request: ` +
        closed.refusal.text,
    ];
  }
  const [last] = closed.value;
  return last === undefined
    ? []
    : [
        `${branch}'s earlier pull request #${String(last.number)} is ` +
          `${last.isMerged ? 'merged' : 'closed'}, so ship opened a new one`,
      ];
}

async function findOrOpenPullRequest(
  options: ShipOptions,
  branch: string,
): Promise<FoundPullRequest | string> {
  const open = await patiently(options, () => openPullRequest(options, branch));
  if ('refusal' in open) {
    return refused(open.refusal);
  }
  if (open.value !== undefined) {
    return {
      pr: open.value,
      warnings: await commentAttachments(options, open.value),
    };
  }
  const opening = await openingOf(options, branch);
  if (typeof opening === 'string') {
    return opening;
  }
  const earlier = await closedWarnings(options, branch);
  const opened = await openWith(options, branch, opening);
  if (typeof opened === 'string') {
    return opened;
  }
  options.rememberBase?.(branch, options.baseBranch);
  return {
    pr: opened.pr,
    warnings: [
      ...earlier,
      ...opened.warnings,
      ...titleWarnings(opened.pr, opening.mismatch),
    ],
  };
}

async function openWith(
  options: ShipOptions,
  branch: string,
  opening: Opening,
): Promise<FoundPullRequest | string> {
  if (attachArguments(options).length > 0) {
    return createWithAttachments(options, branch, opening);
  }
  const pr = await createPullRequest(options, branch, opening);
  return typeof pr === 'string' ? pr : { pr, warnings: [] };
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function fieldOf(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function textsIn(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry) => typeof entry === 'string')
    : [];
}

/**
The checks a ruleset's rule requires. Only a rule of that type lists any.
*/
function requiredByRule(rule: unknown): string[] {
  const listed = fieldOf(fieldOf(rule, 'parameters'), 'required_status_checks');
  return Array.isArray(listed)
    ? textsIn(listed.map((entry) => fieldOf(entry, 'context')))
    : [];
}

/**
The checks classic branch protection requires.
*/
function requiredByProtection(branch: unknown): string[] {
  const checks = fieldOf(
    fieldOf(branch, 'protection'),
    'required_status_checks',
  );
  return textsIn(fieldOf(checks, 'contexts'));
}

/**
The names a source of required checks gives. One the token has no access to,
or that is not there, requires nothing: ship then judges by the checks and
runs it can see. Any other refusal is one, so a required check is never
forgotten because GitHub had a fault.
*/
function requiredIn<Value>(
  answer: Answer<Value>,
  names: (value: Value) => string[],
): Answer<string[]> {
  if (!('refusal' in answer)) {
    return { value: names(answer.value) };
  }
  return canPass(answer.refusal) ? answer : { value: [] };
}

/**
The names of the checks the base branch requires, by ruleset or by classic
branch protection. A repository may use either.
*/
async function requiredChecks(options: ShipOptions): Promise<Answer<string[]>> {
  const github = gitHubOf(options);
  // A slash is part of the address there; what else a name may hold is not.
  const base = options.baseBranch
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  const byRule = requiredIn(
    await readList(github, `${REPOSITORY_API}/rules/branches/${base}`),
    (rules) => rules.flatMap((rule) => requiredByRule(rule)),
  );
  if ('refusal' in byRule) {
    return byRule;
  }
  const byProtection = requiredIn(
    await callGitHub(github, `${REPOSITORY_API}/branches/${base}`),
    requiredByProtection,
  );
  return 'refusal' in byProtection
    ? byProtection
    : { value: [...byRule.value, ...byProtection.value] };
}

type Verdict = Omit<Outcome, 'pr' | 'url'>;

/**
The runs that did not pass. A cancelled run is left out when another run of
its workflow on the commit was not cancelled: `concurrency:
cancel-in-progress` leaves the run it replaced behind, and the run that
replaced it is the one that says how the workflow went.
*/
function redRuns(runs: readonly Run[]): Run[] {
  const outlived = new Set(
    runs.filter((run) => run.outcome !== 'cancelled').map((run) => run.name),
  );
  return runs.filter(
    (run) =>
      run.status === 'completed' &&
      !PASSED_CONCLUSIONS.has(run.outcome) &&
      !(run.outcome === 'cancelled' && outlived.has(run.name)),
  );
}

/**
The red checks by name, then the red runs by workflow and conclusion.
*/
function failingOf(evidence: Evidence): string[] {
  return [
    ...evidence.checks
      .filter((check) => RED_OUTCOMES.has(check.outcome))
      .map((check) => check.name),
    ...redRuns(evidence.runs).map((run) => `${run.name} (${run.outcome})`),
  ];
}

/**
The required checks that no check run reported for.
*/
function unreportedOf(evidence: Evidence): string[] {
  const reported = new Set(evidence.checks.map((check) => check.name));
  return evidence.required
    .filter((name) => !reported.has(name))
    .map((name) => `${name} (required, not reported)`);
}

/**
The checks, and the runs that went wrong, one per line.
*/
function evidenceText(evidence: Listing): string {
  return [
    ...evidence.checks.map((check) => `${check.name}\t${check.outcome}`),
    ...redRuns(evidence.runs).map((run) => `${run.name}\t${run.outcome}`),
  ].join('\n');
}

function isGoing(evidence: Listing): boolean {
  return (
    evidence.checks.some((check) => check.outcome === 'pending') ||
    evidence.runs.some((run) => run.status !== 'completed')
  );
}

/**
What to make of a commit nothing was ever reported on. That is green only
when the repository has no workflows: otherwise CI may be late, or may not
have been meant to run, and ship cannot tell which.
*/
function judgeSilence(hasNoWorkflows: boolean): Verdict {
  return hasNoWorkflows
    ? { state: 'green', failing: [], tail: 'no checks reported' }
    : {
        state: 'error',
        failing: [],
        tail:
          'guardrails ship: no check or workflow run appeared on the pushed ' +
          'commit, and the repository has workflows or they could not be ' +
          'listed, so this is not called green. Look at the pull request.',
      };
}

/**
What one look says, or `undefined` when it is too early to say. A failure
ends the wait while other checks still run (#178). `isRegistered` is false
until CI has had time to register all it will.
*/
function judgeChecks(
  evidence: Evidence,
  isRegistered: boolean,
  hasNoWorkflows: boolean,
): Verdict | undefined {
  const tail = tailOf(evidenceText(evidence));
  const failing = failingOf(evidence);
  if (failing.length > 0) {
    return { state: 'ci-red', failing, tail };
  }
  if (!isRegistered || isGoing(evidence)) {
    return undefined;
  }
  const unreported = unreportedOf(evidence);
  if (unreported.length > 0) {
    return { state: 'ci-red', failing: unreported, tail };
  }
  return evidence.checks.length + evidence.runs.length === 0
    ? judgeSilence(hasNoWorkflows)
    : { state: 'green', failing, tail };
}

/**
How a watch ended: the outcome, and the evidence when it is red.
*/
interface Watched {
  outcome: Outcome;
  red: Listing | undefined;
}

function redChecks(evidence: Listing): Listing['checks'] {
  return evidence.checks.filter((check) => RED_OUTCOMES.has(check.outcome));
}

/**
Whether a red run has no red check of its workflow to say why.
*/
function hasUnexplainedRun(evidence: Listing): boolean {
  const explained = new Set(redChecks(evidence).map((check) => check.workflow));
  return redRuns(evidence.runs).some((run) => !explained.has(run.name));
}

/**
The evidence to diagnose a red commit from. The runs are read after the
checks, so a run that failed in between is red while its check still reads as
pending, and one more look says why it failed (#459). A run that failed to
start has no check, and stays as it was; so does a commit that cannot be
read again.
*/
async function caughtUp(
  evidence: Listing,
  lookAgain: () => Promise<Answer<Listing>>,
): Promise<Listing> {
  if (!hasUnexplainedRun(evidence)) {
    return evidence;
  }
  const read = await lookAgain();
  return 'refusal' in read ? evidence : read.value;
}

async function watchChecks(
  options: ShipOptions,
  pr: PullRequest,
  sha: string,
): Promise<Watched> {
  const delay = options.delay ?? defaultDelay;
  const github = gitHubOf(options);
  const found = { pr: pr.number, url: pr.url };
  const stop = (refusal: Refusal): Watched => ({
    outcome: { ...failure('error', refused(refusal)), ...found },
    red: undefined,
  });
  const required = await patiently(options, () => requiredChecks(options));
  if ('refusal' in required) {
    return stop(required.refusal);
  }
  const listed = await patiently(options, () => readWorkflowNames(github));
  const workflows = 'refusal' in listed ? undefined : listed.value;
  const readCommit = () =>
    patiently(options, () => readEvidence(github, sha, workflows ?? new Map()));
  for (let look = 0; ; look += 1) {
    const read = await readCommit();
    if ('refusal' in read) {
      return stop(read.refusal);
    }
    const evidence = { ...read.value, required: required.value };
    const isRegistered = look >= REGISTRATION_LOOKS;
    const verdict = judgeChecks(evidence, isRegistered, workflows?.size === 0);
    if (verdict !== undefined) {
      return {
        outcome: { ...found, ...verdict },
        red:
          verdict.state === 'ci-red'
            ? await caughtUp(read.value, async () => {
                await delay(REGISTRATION_DELAY_MS);
                return readCommit();
              })
            : undefined,
      };
    }
    await delay(isRegistered ? WATCH_DELAY_MS : REGISTRATION_DELAY_MS);
  }
}

/**
The runs `--rerun-failed` would re-run: each red run that has jobs to re-run
(a run that failed to start has none), and each run still going whose
workflow a failed check belongs to: the watch ends at the first failed
check, before its run has concluded.
*/
function rerunnableOf(evidence: Listing): Run[] {
  const failedIn = new Set(
    evidence.checks
      .filter((check) => RED_OUTCOMES.has(check.outcome))
      .map((check) => check.workflow),
  );
  const ended = redRuns(evidence.runs).filter(
    (run) => !JOBLESS_CONCLUSIONS.has(run.outcome),
  );
  const going = evidence.runs.filter(
    (run) => run.status !== 'completed' && failedIn.has(run.name),
  );
  return [...ended, ...going];
}

type BaseAnswer = Diagnosis['base'];

/**
Whether the base moved since `sha` was tested, with the warning to carry
when that could not be told. It never changes the state: only the advice.
*/
async function baseSinceTested(
  options: ShipOptions,
  sha: string,
): Promise<{ base: BaseAnswer; warnings: string[] }> {
  const base = `origin/${options.baseBranch}`;
  const containment = await baseContainment(options, sha);
  if (containment === 'contains') {
    return { base: 'contains', warnings: [] };
  }
  if (containment === 'missing') {
    return { base: 'moved', warnings: [] };
  }
  return {
    base: 'unknown',
    warnings: [
      containment === 'unfetched'
        ? `could not fetch ${base} after CI, so whether it moved since this ` +
          'commit was tested was not checked'
        : `could not tell whether ${base} moved since this commit was tested`,
    ],
  };
}

const RERUN_ADVICE =
  `re-run the failed jobs with ${LAUNCHER} ship --rerun-failed, or fix them ` +
  'and ship again';

/**
The failed checks, by name, when every one is a human gate the config
names; otherwise `undefined`. A red run counts only when a failed check
of its workflow explains it: a run that failed to start is not known to be
a gate.
*/
function gatedFailures(
  options: ShipOptions,
  evidence: Listing,
): string[] | undefined {
  const gated = new Set(options.labelGatedChecks);
  const red = redChecks(evidence);
  const isGated =
    red.length > 0 &&
    red.every((check) => gated.has(check.name)) &&
    !hasUnexplainedRun(evidence);
  return isGated ? [...new Set(red.map((check) => check.name))] : undefined;
}

/**
The names as a list in prose: `a`, `a and b`, `a, b and c`.
*/
function listed(names: readonly string[]): string {
  const head = names.slice(0, -1);
  const last = String(names.at(-1));
  return head.length > 0 ? `${head.join(', ')} and ${last}` : last;
}

/**
The `wait` advice for the gated checks that failed (#264).
*/
function waitAdvice(
  gates: readonly string[],
): Pick<Diagnosis, 'advice' | 'next'> {
  const clause =
    gates.length > 1
      ? 'are human gates; clearing each re-runs it'
      : 'is a human gate; clearing it re-runs it';
  return {
    advice: 'wait',
    next: `${listed(gates)} ${clause}, so there is nothing to rebase, re-run or fix`,
  };
}

/**
The `rerun-failed` line for what is known about the base.

A base that moved is no reason to rebase first (#300): `baseCheck` refuses
to push a branch that is behind its base, so the red run tested a commit
that held the base as it was then, and the base's new commits did not
cause the failure.
*/
function rerunLine(base: BaseAnswer, origin: string): string {
  const lines: Record<BaseAnswer, string> = {
    contains: `${origin} has not moved since this commit was tested: ${RERUN_ADVICE}`,
    moved:
      `${origin} moved after this commit was tested, so its new commits did ` +
      `not cause this. Re-run the failed jobs with ${LAUNCHER} ship ` +
      `--rerun-failed; if they fail again, rebase onto ${origin} and ship ` +
      'again. A ruleset that requires an up-to-date branch still needs the ' +
      'rebase before merge.',
    unknown: RERUN_ADVICE,
  };
  return lines[base];
}

/**
The advice, from the evidence, and the line that says it.
*/
function adviceOf(
  options: ShipOptions,
  base: BaseAnswer,
  evidence: Listing,
  rerunnable: readonly number[],
): Pick<Diagnosis, 'advice' | 'next'> {
  const origin = `origin/${options.baseBranch}`;
  const gates = gatedFailures(options, evidence);
  if (gates !== undefined) {
    return waitAdvice(gates);
  }
  if (rerunnable.length > 0) {
    return { advice: 'rerun-failed', next: rerunLine(base, origin) };
  }
  if (base === 'moved') {
    return {
      advice: 'rebase',
      next:
        `rebase onto ${origin}, which moved after this commit was tested, ` +
        'and ship again',
    };
  }
  return {
    advice: 'fix',
    next:
      'fix the failing checks and ship again: no failed workflow run can ' +
      'be re-run',
  };
}

/**
What can be done about a red watch, with the warnings asking it raised.
*/
async function diagnoseRed(
  options: ShipOptions,
  sha: string,
  evidence: Listing,
): Promise<{ diagnosis: Diagnosis; warnings: string[] }> {
  const { base, warnings } = await baseSinceTested(options, sha);
  const rerunnable = rerunnableOf(evidence).map((run) => run.id);
  return {
    diagnosis: {
      base,
      rerunnable,
      ...adviceOf(options, base, evidence, rerunnable),
    },
    warnings,
  };
}

/**
Watch the checks, and diagnose them when they are red: how CI ended, with
the warnings the diagnosis raised.
*/
async function settle(
  options: ShipOptions,
  pr: PullRequest,
  sha: string,
): Promise<Finished> {
  const { outcome, red } = await watchChecks(options, pr, sha);
  return red === undefined
    ? stopped(outcome)
    : { ...outcome, ...(await diagnoseRed(options, sha, red)) };
}

/**
Why `gh` cannot ship from here, or `undefined` when it can. Asked BEFORE the
push: everything after the push needs `gh`, and a branch pushed with no pull
request and no watch is a half-done ship that reports only a shell error.

`gh auth status` can call a token invalid that gh's other calls work with,
as in a Claude cloud session, so its no is checked by reading the
repository. That shows the token is accepted, not that it may write.
*/
async function ghUnavailable(
  options: ShipOptions,
): Promise<string | undefined> {
  const auth = await options.exec('gh', ['auth', 'status'], {
    cwd: options.repoRoot,
  });
  if (auth.spawnFailed === true) {
    return (
      'guardrails ship: gh (GitHub CLI) is not installed, and ship needs it ' +
      'to open the pull request and watch its checks. Install it ' +
      '(https://cli.github.com), run `gh auth login`, then ship again. ' +
      'Nothing was pushed.'
    );
  }
  if (auth.code === 0) {
    return undefined;
  }
  const read = await gh(options, ['api', REPOSITORY_API, '--silent']);
  return read.code === 0 && read.signal === undefined
    ? undefined
    : 'guardrails ship: gh is not logged in. Run `gh auth login`, then ship ' +
        `again. Nothing was pushed.\n${output(auth)}`;
}

/**
Why `--attach` cannot be used, or `undefined` when it can (or nothing is to
be attached). gh uploads through GraphQL, which a Claude cloud session
refuses, so GraphQL is asked for something BEFORE the push.
*/
async function attachUnavailable(
  options: ShipOptions,
): Promise<string | undefined> {
  if (attachArguments(options).length === 0) {
    return undefined;
  }
  const asked = await gh(options, [
    'api',
    'graphql',
    '--raw-field',
    'query={rateLimit{remaining}}',
    '--silent',
  ]);
  return asked.code === 0 && asked.signal === undefined
    ? undefined
    : "guardrails ship: --attach needs GitHub's GraphQL API, and gh cannot " +
        'use it here (a Claude cloud session refuses it). Ship without ' +
        '--attach, or ship from another machine. Nothing was pushed.\n' +
        output(asked);
}

/**
Why the `--body-file` cannot be used, or `undefined` when it can (or none
was given). Asked BEFORE the push for the same reason as `ghUnavailable`:
ship reads it only after the gate has run, and a missing file
then leaves a pushed branch with no pull request (dialed.run #194).
*/
function bodyFileUnreadable(options: ShipOptions): string | undefined {
  const { bodyFile } = options;
  if (bodyFile === undefined) {
    return undefined;
  }
  try {
    accessSync(bodyFile, constants.R_OK);
    return undefined;
  } catch {
    return (
      `guardrails ship: --body-file ${bodyFile} does not exist (or is not ` +
      'readable). Nothing was pushed.'
    );
  }
}

/**
Whether `commit` contains `origin/<base>`, after fetching it: `unfetched`
when the fetch failed or was killed, `unknown` when git could not say.
*/
type Containment = 'contains' | 'missing' | 'unfetched' | 'unknown';

async function baseContainment(
  options: ShipOptions,
  commit: string,
): Promise<Containment> {
  const git = (args: string[]): Promise<ExecResult> =>
    options.exec('git', args, { cwd: options.repoRoot });
  const fetched = await git(['fetch', '--quiet', 'origin', options.baseBranch]);
  if (fetched.code !== 0 || fetched.signal !== undefined) {
    return 'unfetched';
  }
  const base = `origin/${options.baseBranch}`;
  const contained = await git(['merge-base', '--is-ancestor', base, commit]);
  if (contained.signal === undefined && contained.code === 0) {
    return 'contains';
  }
  // A kill reports exit 0, so the check above already passed it over.
  return contained.code === 1 ? 'missing' : 'unknown';
}

/**
The files HEAD conflicts in with `base`, by merge-tree.
*/
async function conflictsWith(
  options: ShipOptions,
  base: string,
): Promise<string[]> {
  const merged = await options.exec(
    'git',
    [
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      'HEAD',
      base,
    ],
    { cwd: options.repoRoot },
  );
  // Exit 1 is a conflict; the tree id comes first, then one file per line.
  return merged.code === 1
    ? merged.stdout
        .split('\n')
        .slice(1)
        .filter((line) => line !== '')
    : [];
}

/**
Whether the branch can merge into its base, asked BEFORE the push and so
before the gate lock (#178): a branch that is behind fails its required
checks or goes CONFLICTING mid-gate, after the lane has paid for the gate.

Answers an outcome to stop on, or the warnings to carry on with. A branch
that contains `origin/<base>` cannot conflict with it, so merge-tree runs
only for one that does not. Anything git cannot answer -- an offline fetch,
a missing ref, a kill -- ships as before with a warning: this check saves a
gate, and must never be the reason a push did not happen.
*/
async function baseCheck(
  options: ShipOptions,
  branch: string,
): Promise<Outcome | string[]> {
  const base = `origin/${options.baseBranch}`;
  const containment = await baseContainment(options, 'HEAD');
  if (containment === 'contains') {
    return [];
  }
  if (containment === 'unfetched') {
    return [
      `could not fetch ${base}, so whether ${branch} is behind it was not checked`,
    ];
  }
  if (containment === 'unknown') {
    return [
      `could not tell whether ${branch} contains ${base}, so it was not checked`,
    ];
  }
  const conflicted = await conflictsWith(options, base);
  if (conflicted.length > 0) {
    return {
      ...failure(
        'conflicting',
        `guardrails ship: ${branch} conflicts with ${base} in ` +
          `${String(conflicted.length)} file(s). Rebase it onto ${base} and ` +
          'resolve them, then ship again. Nothing was pushed.',
      ),
      failing: conflicted,
    };
  }
  return failure(
    'behind',
    `guardrails ship: ${branch} does not contain ${base}. Rebase it onto ` +
      `${base} (or merge ${base} into it), then ship again. Nothing was pushed.`,
  );
}

function shipIdOf(options: ShipOptions): string {
  return options.shipId ?? 'unset';
}

function clockOf(options: ShipOptions): () => number {
  const clock = options.runClock;
  return clock === undefined ? Date.now : () => clock.now().getTime();
}

/**
The commit HEAD names, or the outcome to stop on when git named none: a
push could not then be confirmed.
*/
async function headCommit(options: ShipOptions): Promise<string | Outcome> {
  const head = await options.exec('git', ['rev-parse', 'HEAD'], {
    cwd: options.repoRoot,
  });
  const sha = head.stdout.trim();
  return sha === ''
    ? failure(
        'error',
        'guardrails ship: git rev-parse HEAD named no commit, so a push ' +
          `could not be confirmed. Nothing was pushed.\n${output(head)}`,
      )
    : sha;
}

/**
The commit HEAD names, when gh can be used and nothing else is `unusable`;
otherwise the outcome to stop on, gh's first.
*/
async function usableHead(
  options: ShipOptions,
  unusable?: string,
): Promise<string | Outcome> {
  const unavailable = (await ghUnavailable(options)) ?? unusable;
  return unavailable === undefined
    ? headCommit(options)
    : failure('error', unavailable);
}

/**
Everything asked before the push: whether gh and the body file can be
used, the commit to push, and the base. The commit and the warnings to
carry on with, or the outcome to stop on.
*/
async function prechecks(
  options: ShipOptions,
  branch: string,
): Promise<Outcome | { sha: string; warnings: string[] }> {
  const sha = await usableHead(options, bodyFileUnreadable(options));
  if (typeof sha !== 'string') {
    return sha;
  }
  const unattachable = await attachUnavailable(options);
  if (unattachable !== undefined) {
    return failure('error', unattachable);
  }
  const based = await baseCheck(options, branch);
  if (!Array.isArray(based)) return based;
  const problem = await pushTreeProblem(options.exec, options.repoRoot);
  return problem === undefined
    ? { sha, warnings: based }
    : failure('preflight-failed', problem);
}

/**
`settle`, with how long it took kept for the run log, and the warnings
gathered before the watch put ahead of the watch's own.
*/
async function settleWithWarnings(
  options: ShipOptions,
  pr: PullRequest,
  sha: string,
  times: ShipTimes,
  earlier: readonly string[],
): Promise<Finished> {
  const now = clockOf(options);
  const watchStart = now();
  const settled = await settle(options, pr, sha);
  times.ciMs = now() - watchStart;
  return { ...settled, warnings: [...earlier, ...settled.warnings] };
}

/**
A ship of the branch, with the `ship.preflight` entries the config
dropped warned of first, however it ended.
*/
async function shipOutcome(
  options: ShipOptions,
  branch: string,
  times: ShipTimes,
): Promise<Finished> {
  const finished = await pushAndWatch(options, branch, times);
  return {
    ...finished,
    warnings: [...(options.preflight?.warnings ?? []), ...finished.warnings],
  };
}

async function pushAndWatch(
  options: ShipOptions,
  branch: string,
  times: ShipTimes,
): Promise<Finished> {
  const ready = await prechecks(options, branch);
  if (!('sha' in ready)) {
    return stopped(ready);
  }
  const { sha } = ready;
  const preflightStopped = await preflightStop(options, branch, sha);
  if (preflightStopped !== undefined) {
    return stopped(preflightStopped);
  }
  const now = clockOf(options);
  const pushStart = now();
  const pushed = await gateThenPush(options, branch, sha);
  times.pushMs = now() - pushStart;
  if (!Array.isArray(pushed)) {
    return stopped(pushed);
  }
  const found = await findOrOpenPullRequest(options, branch);
  if (typeof found === 'string') {
    return stopped(failure('error', found));
  }
  return settleWithWarnings(options, found.pr, sha, times, [
    ...ready.warnings,
    ...pushed,
    ...found.warnings,
  ]);
}

/**
How many times, and how far apart, ship looks for a re-run's new attempt
before it watches the checks: watched too early, the old attempt's failure
reports red at once.
*/
const RERUN_START_LOOKS = 8;
const RERUN_START_DELAY_MS = 15_000;

const RERUN = 'guardrails ship --rerun-failed';

/**
What a re-run is of: the pushed commit, its pull request, and the runs to
re-run, with the warnings asking raised.
*/
interface RerunPlan {
  sha: string;
  pr: PullRequest;
  targets: Run[];
  warnings: string[];
}

/**
The commit origin has for the branch and its pull request, when HEAD is
that commit; otherwise the outcome to stop on. A re-run is only of what
was pushed: the runs on any other commit did not test this one.
*/
async function pushedPullRequest(
  options: ShipOptions,
  branch: string,
): Promise<Outcome | { sha: string; pr: PullRequest }> {
  const sha = await usableHead(options);
  if (typeof sha !== 'string') {
    return sha;
  }
  const remote = await remoteHead(options, branch);
  if (remote !== sha) {
    return failure(
      'error',
      `${RERUN}: HEAD (${sha}) is not the commit origin/${branch} has ` +
        `(${remote || 'nothing'}), so the runs there did not test it. Ship ` +
        'it instead. Nothing was re-run.',
    );
  }
  const open = await patiently(options, () => openPullRequest(options, branch));
  if ('refusal' in open) {
    return failure('error', `${refused(open.refusal)} Nothing was re-run.`);
  }
  const pr = open.value;
  return pr === undefined
    ? failure(
        'error',
        `${RERUN}: ${branch} has no open pull request. Ship it instead. ` +
          'Nothing was re-run.',
      )
    : { sha, pr };
}

/**
What to re-run, derived afresh from gh -- never from the status file, which
may be another ship's -- or the outcome to stop on.

A base that moved since the commit was tested does not stop it (#300): the
branch held the base when it was pushed (`baseCheck` sees to that), so the
base's new commits did not cause the failure. The re-run tests the same
merge as before, and a warning says the rebase is still owed where a
ruleset requires an up-to-date branch.
*/
async function rerunPlan(
  options: ShipOptions,
  branch: string,
): Promise<Outcome | RerunPlan> {
  const pushed = await pushedPullRequest(options, branch);
  if (!('sha' in pushed)) {
    return pushed;
  }
  const { sha, pr } = pushed;
  const found = { pr: pr.number, url: pr.url };
  const { base, warnings } = await baseSinceTested(options, sha);
  const origin = `origin/${options.baseBranch}`;
  const asked =
    base === 'moved'
      ? [
          `${origin} moved after ${sha} was tested: the re-run tests the ` +
            'same merge as before, and a ruleset that requires an ' +
            `up-to-date branch still needs a rebase onto ${origin} before ` +
            'merge',
        ]
      : warnings;
  const github = gitHubOf(options);
  // Without names the runs are known by their files, which serve as well.
  const read = await patiently(options, () =>
    readEvidence(github, sha, new Map()),
  );
  if ('refusal' in read) {
    return { ...failure('error', refused(read.refusal)), ...found };
  }
  const targets = rerunnableOf(read.value);
  if (targets.length === 0) {
    return {
      ...failure(
        'error',
        `${RERUN}: no failed workflow run on ${sha} has jobs to re-run. Fix ` +
          'the failing checks and ship again. Nothing was re-run.',
      ),
      ...found,
    };
  }
  return { sha, pr, targets, warnings: asked };
}

/**
Re-run the failed jobs of each target, or say what gh refused. A run still
going is waited for first: GitHub re-runs only a run that has concluded,
and `--fail-fast` reports a failed check before its run has.
*/
async function rerunTargets(
  options: ShipOptions,
  targets: readonly Run[],
): Promise<string | undefined> {
  for (const run of targets) {
    const id = String(run.id);
    if (run.status !== 'completed') {
      await gh(options, ['run', 'watch', id, '--interval', '60']);
    }
    const asked = await gh(options, ['run', 'rerun', id, '--failed']);
    if (asked.code !== 0) {
      return stoppedAt('gh run rerun', output(asked));
    }
  }
  return undefined;
}

/**
Whether every target has started a new attempt, looked for a bounded
number of times. A re-run keeps its run's id and bumps its attempt.
*/
async function haveNewAttemptsStarted(
  options: ShipOptions,
  sha: string,
  targets: readonly Run[],
): Promise<boolean> {
  const delay = options.delay ?? defaultDelay;
  for (let look = 0; look < RERUN_START_LOOKS; look += 1) {
    const runs = await readRuns(gitHubOf(options), sha, new Map());
    const haveStarted =
      !('refusal' in runs) &&
      targets.every((target) =>
        runs.value.some(
          (run) => run.id === target.id && run.attempt > target.attempt,
        ),
      );
    if (haveStarted) {
      return true;
    }
    await delay(RERUN_START_DELAY_MS);
  }
  return false;
}

/**
`ship --rerun-failed`: re-run the failed jobs of the pushed commit, wait for
the new attempts, then watch and diagnose the checks as a ship does. It
pushes nothing and is only ever asked for: ship never re-runs on its own.
*/
async function rerunOutcome(
  options: ShipOptions,
  branch: string,
  times: ShipTimes,
): Promise<Finished> {
  const plan = await rerunPlan(options, branch);
  return 'targets' in plan
    ? rerunAndWatch(options, plan, times)
    : stopped(plan);
}

async function rerunAndWatch(
  options: ShipOptions,
  plan: RerunPlan,
  times: ShipTimes,
): Promise<Finished> {
  const found = { pr: plan.pr.number, url: plan.pr.url };
  const refused = await rerunTargets(options, plan.targets);
  if (refused !== undefined) {
    return stopped({ ...failure('error', refused), ...found });
  }
  if (!(await haveNewAttemptsStarted(options, plan.sha, plan.targets))) {
    const ids = plan.targets.map((run) => String(run.id)).join(', ');
    return stopped({
      ...failure(
        'error',
        `${RERUN}: gh accepted the re-run, but run(s) ${ids} did not start ` +
          'a new attempt in time, so the checks were not watched.',
      ),
      ...found,
    });
  }
  return settleWithWarnings(options, plan.pr, plan.sha, times, plan.warnings);
}

/**
Ship the current branch, and say how it went.
*/
export async function ship(given: ShipOptions): Promise<ShipStatus> {
  const options = { ...given, shipId: given.shipId ?? randomUUID() };
  const start = startRun(options.runClock);
  // Before anything can run a gate: its row lands after this offset.
  const logOffset = runLogSize(options.lockPath);
  const times: ShipTimes = {};
  const status = await shipStatus(options, times);
  // No lock, no log: git is asked for the clone only when there is a row.
  if (options.lockPath === undefined) {
    return status;
  }
  logShipRun({
    lockPath: options.lockPath,
    repoRoot: options.repoRoot,
    project: await projectName(options.exec, options.repoRoot),
    shipId: options.shipId,
    logOffset,
    start,
    status,
    pushMs: times.pushMs,
    ciMs: times.ciMs,
    warn: (line) => {
      process.stderr.write(`${line}\n`);
    },
    clock: options.runClock,
  });
  return status;
}

async function shipStatus(
  options: ShipOptions,
  times: ShipTimes,
): Promise<ShipStatus> {
  const head = await options.exec(
    'git',
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    {
      cwd: options.repoRoot,
    },
  );
  const branch = head.stdout.trim();
  // A detached HEAD has no branch to open a pull request from, and shipping
  // the base branch would push straight to it.
  const isShippable =
    branch !== 'HEAD' && branch !== options.baseBranch && head.code === 0;
  const settle = options.rerunFailed === true ? rerunOutcome : shipOutcome;
  const outcome = isShippable
    ? await settle(options, branch, times)
    : stopped(
        failure(
          'error',
          `guardrails ship: not on a branch that can be shipped (HEAD is ` +
            `${branch || 'unknown'}; base is ${options.baseBranch}).\n` +
            output(head),
        ),
      );
  return {
    ...outcome,
    pointer: outcome.pointer ?? null,
    branch,
    finishedAt: (options.now ?? (() => new Date()))().toISOString(),
  };
}

export function writeShipStatus(file: string, status: ShipStatus): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(status, null, 2)}\n`);
}

/**
What `guardrails ship` prints, for the agent woken by its exit: one line,
and the gate's pointer on a second when there is one.
*/
export function shipSummary(status: ShipStatus, statusPath: string): string {
  const pr =
    status.pr === null ? 'no PR' : `PR #${status.pr} ${status.url ?? ''}`;
  const failing =
    status.failing.length > 0 ? `; failing: ${status.failing.join(', ')}` : '';
  const next =
    status.diagnosis === null ? '' : `; next: ${status.diagnosis.next}`;
  const warnings = status.warnings
    .map((warning) => `; warning: ${warning}`)
    .join('');
  return (
    `guardrails ship: ${status.state} — ${status.branch}, ${pr}${failing}${next}${warnings} ` +
    `(status: ${statusPath})` +
    (status.pointer === null ? '' : `\n${status.pointer}`)
  );
}

export { LOCK_TIMEOUT_MARKER } from './mutation-lock.js';
