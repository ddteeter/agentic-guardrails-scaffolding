/**
 * What a run that produced no verdict is reported as: an analyzer that
 * exited non-zero having reported nothing, and one that was killed. Shared
 * by every pack's runners, so it lives apart from the orchestrator (which
 * imports the packs, and so cannot be imported by them).
 */

import { type ExecResult, signalFromExitCode } from '../exec.js';
import type { Violation } from '../violation.js';

/** How much of a failed tool's stderr reaches the violation message. Five
 *  meaningful lines clears the deepest real case measured -- eslint puts its
 *  diagnosis on line 3, behind a banner and a version line -- without letting
 *  a stack trace become the whole manifest. */
const OUTPUT_DETAIL_LINES = 5;
const OUTPUT_DETAIL_CHARS = 500;

/**
 * The useful head of what a tool actually said, for a violation message that
 * names *why* it failed rather than just that it did. `undefined` when it said
 * nothing on either stream.
 *
 * Blank lines are dropped; decorative banners are NOT. eslint's first line is
 * `Oops! Something went wrong! :(`, and teaching this function to recognise
 * that would hardcode a third-party tool's copy -- the class of coupling that
 * rots silently on upgrade, which this repo's guidance calls out by name.
 * Keeping several lines gets past every banner without knowing any of them.
 *
 * Before this, only the first line was kept, so the most likely first-adoption
 * failure -- eslint with no flat config -- reported exactly `Oops!` to an
 * unattended agent, with the actionable sentence three lines further down.
 *
 * And before this, only STDERR was read -- which is the wrong stream for half
 * the pack. tsc and knip write diagnostics to stdout, so the most likely `tsc`
 * misconfiguration in a first adoption (`error TS5058: The specified path does
 * not exist: 'tsconfig.json'`) produced a violation carrying no diagnosis at
 * all, while tsc had said precisely what was wrong.
 *
 * Both streams are read, and each gets its OWN line budget rather than sharing
 * one. Concatenating them and taking the first five lines of the result would
 * reintroduce the same bug one level in: a tool that puts a stack trace on
 * stderr and its actual message on stdout would have the message dropped
 * entirely, which is again "the diagnosis is on the stream you are not
 * reading". Only the character cap is shared, because that is the limit that
 * actually protects the manifest from a runaway tool.
 */
/**
 * A line that reads like a tool announcing a failure, in any of the shapes the
 * pack's analyzers actually use.
 *
 * Generic on purpose. Recognising `Oops! Something went wrong!` would hardcode
 * one tool's copy -- the coupling this file's guidance calls out by name --
 * but "a line that says ERROR, error:, or FAIL" is a convention rather than a
 * product's wording, and a tool that stops using it degrades to the head,
 * which is the behaviour before this existed.
 */
const ERROR_MARKER = /\b(error|fail)/i;

/**
 * The lines worth quoting: the window starting at the first error marker, or
 * the head when there is no marker at all.
 *
 * Taking the head is the wrong end for a tool whose preamble is warnings and
 * whose verdict is last (#105). Stryker emits one `WARN OptionsValidator
 * Unknown stryker config option` per commented key, and a consumer using
 * `//`-prefixed keys as JSON comments -- a common, harmless idiom -- gets 13
 * of them before anything else. The five lines that survived were
 * deterministically those warnings, and the failing test name, twenty lines
 * down, was never reported.
 */
function headLines(text: string): string[] {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const marker = lines.findIndex((line) => ERROR_MARKER.test(line));
  // `-1` (no marker) and `0` (the tool led with it) both mean "start at the
  // top", which is why this is a max rather than a branch.
  return lines.slice(
    Math.max(marker, 0),
    Math.max(marker, 0) + OUTPUT_DETAIL_LINES,
  );
}

function outputDetail(stderr: string, stdout: string): string | undefined {
  const lines = [...headLines(stderr), ...headLines(stdout)];
  if (lines.length === 0) {
    return undefined;
  }
  const joined = lines.join('; ');
  return joined.length <= OUTPUT_DETAIL_CHARS
    ? joined
    : `${joined.slice(0, OUTPUT_DETAIL_CHARS)}…`;
}

/** The fields of an `ExecResult` a failure report is derived from. Taken as one
 *  object so the signal cannot be dropped at a call site the way a trailing
 *  positional argument can. */
export type FailedRun = Pick<
  ExecResult,
  'code' | 'stderr' | 'stdout' | 'signal'
>;

/**
 * A run that was KILLED, not one that failed.
 *
 * The distinction matters because the two point in opposite directions. A
 * crash is something wrong with the repository — its config, its code — which
 * is where `analyzerFailedViolation`'s three candidate causes send a reader. A
 * kill is something about the invocation environment, and every minute spent
 * reading `guardrails.config.json` for it is wasted (#74: ten-plus turns on a
 * push-rung mutation sweep that had simply outlived its caller's timeout).
 *
 * Nothing the tool printed is quoted here, deliberately. A killed process was
 * interrupted mid-stream, so its last few lines are whatever it happened to be
 * saying — not a diagnosis. In the field those lines were stryker's routine
 * `WARN OptionsValidator` chatter, and under a message that had just said
 * "a bad config" they read as a smoking gun.
 */
function analyzerKilledViolation(
  tool: string,
  signal: NodeJS.Signals,
): Violation {
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: 'package.json',
    message:
      `${tool} was killed by ${signal} before it reported — it did not fail ` +
      `and it did not finish, so the empty result it left behind is not a ` +
      `verdict. Treating the check as failed, not clean. A kill comes from ` +
      `the invocation environment rather than from this repository: a ` +
      `caller's command timeout, a cancelled CI job, an OOM killer, a Ctrl-C. ` +
      `Re-run the check without a timeout (or in the background) before ` +
      `looking for a config problem — the long analyzers, mutation testing ` +
      `above all, are the ones that outlive a caller's patience.`,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/** A guard that ran and then crashed/misconfigured, distinct from
 *  `guardrails/analyzer-missing` (which means the binary never started) and
 *  from a kill (which means it never finished). Named after the tool, its exit
 *  code, and — when present — the useful head of what it printed, so a
 *  consumer can tell why without re-running it. */
export function analyzerFailedViolation(
  tool: string,
  run: FailedRun,
): Violation {
  // `signal` when the child was ours to observe; the exit code when a wrapper
  // between us and the tool already collapsed the kill into 128+N.
  const signal = run.signal ?? signalFromExitCode(run.code);
  if (signal !== undefined) {
    return analyzerKilledViolation(tool, signal);
  }
  const head = outputDetail(run.stderr, run.stdout);
  const detail = head === undefined ? '' : ` output: "${head}"`;
  return {
    ruleId: 'guardrails/analyzer-failed',
    file: 'package.json',
    message:
      `${tool} exited with code ${run.code} and produced no parseable violations — ` +
      `it either did not complete cleanly (a bad config, a crash, an ` +
      `unexpected flag) or reported only issue kinds this adapter does not ` +
      `map. A failed analyzer is a failed gate, not a clean one.` +
      detail,
    severity: 'error',
    fixable: false,
    tool: 'guardrails',
  };
}

/**
 * eslint/tsc/knip/dependency-cruiser all use a non-zero exit to report
 * *findings* — that is the normal case and would have parsed into violations.
 * So the failure signal is the conjunction: non-zero exit AND nothing parsed.
 * `spawnFailed` is excluded because that case is reported separately as
 * `guardrails/analyzer-missing` by the caller's spawn tracking.
 *
 * A KILL is not part of that conjunction, and is checked on its own. Two
 * reasons it cannot ride along with the exit code: a killed child reports code
 * 0 (see `ExecResult.signal`), so the conjunction never fires for it at all;
 * and what a killed run managed to print before it died is not evidence that it
 * checked anything, so unlike a non-zero exit it must be reported even when
 * something did parse. `signalFromExitCode`'s 128+N reading is deliberately
 * NOT given that power — it only rewords a failure already being reported.
 */
export function withExitCodeCheck(
  tool: string,
  execResult: ExecResult,
  violations: Violation[],
): Violation[] {
  return withReportCheck(tool, execResult, {
    violations,
    isReport: violations.length > 0,
  });
}

/**
 * `withExitCodeCheck` with "something parsed" supplied by the adapter instead
 * of inferred from the violation count. The inference is right for a tool
 * whose every finding becomes a violation; it is wrong for `fallow health`,
 * which exits 1 on findings the adapter then DROPS (CRAP-only ones, and every
 * finding outside the diff). There, a parsed report with nothing left in it
 * is a clean check, and only an unparseable one alongside a non-zero exit is
 * a crash.
 */
export function withReportCheck(
  tool: string,
  execResult: ExecResult,
  parsed: { violations: Violation[]; isReport: boolean },
): Violation[] {
  const { violations, isReport } = parsed;
  if (execResult.spawnFailed === true) {
    return violations;
  }
  const isKilled = execResult.signal !== undefined;
  if (isKilled || (!isReport && execResult.code !== 0)) {
    return [...violations, analyzerFailedViolation(tool, execResult)];
  }
  return violations;
}
