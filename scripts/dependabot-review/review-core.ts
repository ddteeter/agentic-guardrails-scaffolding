/**
The Dependabot review (docs/dependencies.md), which `review.ts` starts:
runs Claude through the Agent SDK and writes the run's messages to a file,
which "Screen the review" in `.github/workflows/dependabot-pr.yml` reads.
That job runs this from main with Node's own TypeScript support, after installing the
SDK from this folder's lockfile and nothing else, so it imports Node's
built-ins only and reads the SDK's messages with narrow checks, not zod.

The logs are public. So it prints the model, and the result's subtype
and numbers, and never a message, the environment, the result's text or
an SDK error's message, which can quote that text.
*/
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  MAX_TURNS,
  reviewOptions,
  reviewPrompt,
  type ReviewOptions,
} from './options.ts';

export type Query = (input: {
  readonly prompt: string;
  readonly options: ReviewOptions;
}) => AsyncIterable<unknown>;

type Message = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
A name as the SDK writes one (a model, a subtype). Anything else could
carry text, or a workflow command, into the log.
*/
function nameOf(value: unknown): string {
  return typeof value === 'string' && /^[\w.[\]-]{1,100}$/u.test(value)
    ? value
    : 'unknown';
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/**
The log's line for a message, or `undefined` for one it must not show.
*/
export function logLine(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  if (message.type === 'system' && message.subtype === 'init') {
    return JSON.stringify({
      type: 'system',
      subtype: 'init',
      model: nameOf(message.model),
    });
  }
  if (message.type !== 'result') return undefined;
  return JSON.stringify({
    type: 'result',
    subtype: nameOf(message.subtype),
    is_error: message.is_error === true,
    duration_ms: numberOf(message.duration_ms),
    num_turns: numberOf(message.num_turns),
    total_cost_usd: numberOf(message.total_cost_usd),
  });
}

export const REFUSED =
  "The API refused the call before any model turn: nothing was spent. Check the Claude Console's billing page, and that the key in the dependabot-review environment is live.";

/**
Why a run's result is not a review, or `undefined` when it is one.
*/
function resultProblem(result: Message): string | undefined {
  if (result.is_error === true && result.total_cost_usd === 0) return REFUSED;
  if (result.subtype !== 'success' || result.is_error !== false) {
    return 'The run ended in an error; the result line above has its subtype.';
  }
  const turns = numberOf(result.num_turns);
  if (turns === undefined || turns > MAX_TURNS) {
    return `The run took more than ${String(MAX_TURNS)} turns.`;
  }
  return isRecord(result.structured_output)
    ? undefined
    : 'The run returned no structured output.';
}

/**
What is safe to say of an SDK error: its class, and the exit code when
Claude Code's process ended with one.
*/
function errorProblem(error: unknown): string {
  if (!(error instanceof Error)) return 'The SDK failed.';
  const code = /exited with code (\d+)/u.exec(error.message)?.[1];
  const exit = code === undefined ? '' : `, Claude Code exit code ${code}`;
  return `The SDK failed (${nameOf(error.name)}${exit}).`;
}

/**
Runs the review, writes every message received to `file`, whatever
happens, and returns what went wrong, or `undefined`.
*/
export async function runReview(run: {
  readonly query: Query;
  readonly prompt: string;
  readonly options: ReviewOptions;
  readonly file: string;
  readonly log: (line: string) => void;
}): Promise<string | undefined> {
  const messages: unknown[] = [];
  try {
    const session = run.query({ prompt: run.prompt, options: run.options });
    for await (const message of session) {
      messages.push(message);
      const line = logLine(message);
      if (line !== undefined) run.log(line);
      // The result is the last message, and the iterator can stay open
      // after it until the job times out (claude-code-action's finding).
      if (isRecord(message) && message.type === 'result') {
        return resultProblem(message);
      }
    }
    return 'The run ended with no result.';
  } catch (error) {
    return errorProblem(error);
  } finally {
    writeFileSync(run.file, JSON.stringify(messages, undefined, 2));
  }
}

function isQuery(value: unknown): value is Query {
  return typeof value === 'function';
}

/**
The SDK's `query`. Its name is a parameter so that the root's typecheck and
dead-code checks don't read a literal one as the root's own, other version.
*/
export async function loadQuery(
  name = '@anthropic-ai/claude-agent-sdk',
): Promise<Query> {
  const { query }: { readonly query?: unknown } = await import(name);
  if (!isQuery(query)) throw new Error(`${name} exports no query()`);
  return query;
}

/**
The step: runs the review with what `env` holds, tells the job where the
file is, and returns the exit code.
*/
export async function main(
  query: Query,
  env: Readonly<Record<string, string | undefined>>,
  log: (line: string) => void,
): Promise<number> {
  const required = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === '') {
      throw new Error(`${name} is not set`);
    }
    return value;
  };
  const file = path.join(
    required('RUNNER_TEMP'),
    'claude-execution-output.json',
  );
  const output = required('GITHUB_OUTPUT');
  const problem = await runReview({
    query,
    prompt: reviewPrompt(required('UPDATES'), env.HELD ?? ''),
    options: reviewOptions({
      claudeCode: required('CLAUDE_CODE'),
      apiKey: required('ANTHROPIC_API_KEY'),
      home: required('HOME'),
      path: required('PATH'),
    }),
    file,
    log,
  });
  appendFileSync(output, `execution_file=${file}\n`);
  if (problem === undefined) return 0;
  log(`::error::${problem}`);
  return 1;
}

export function print(line: string): void {
  process.stdout.write(`${line}\n`);
}
