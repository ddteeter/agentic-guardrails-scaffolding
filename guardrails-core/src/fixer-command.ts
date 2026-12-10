/**
 * The lexer behind the guardrails commands a confined fixer may run (#319).
 *
 * The capability lock lets a fixer's shell call through only when its command
 * is one of these lines, so the line must mean the same thing to every shell a
 * host might hand it to: POSIX `sh` (and bash and zsh) on Claude Code and
 * Codex, PowerShell on Windows. The lexer does not model those shells. It
 * accepts a grammar small enough that all of them read the same words out of
 * it, and denies everything else -- it fails closed.
 *
 * - A line is words separated by single spaces.
 * - A word is a bare word from `[A-Za-z0-9_./:=-]`, or one single-quoted
 *   string with no quote character and no newline inside it.
 *
 * Single-quoted text is literal in `sh` and in PowerShell. PowerShell also
 * closes a single-quoted string on the curly and low-9 single quotes
 * (U+2018-U+201B), so those are kept out of quoted text along with `'`; with
 * none of them inside, its `''` escape cannot occur either. Glob, expansion,
 * redirection and separator characters are kept out of bare words, as are
 * `,` and `@`, which PowerShell reads as array and splat syntax.
 *
 * Pure (no `node:fs`): the hooks call it on every shell call.
 */

import { FIXER_CHECK_COMMAND } from './fixer-check-line.js';

/**
 * The launcher every fixer line starts with. `--no-install` because a plain
 * `npx` can stop at an install prompt, and Codex answers a prompt through a
 * tool that raises no PreToolUse event.
 */
const FIXER_LAUNCHER = 'npx --no-install guardrails-core';

/**
The read-only commands a confined fixer may run beside its `fixer-check` line.
*/
const READ_COMMANDS: ReadonlySet<string> = new Set(['search', 'list', 'read']);

const COMMANDS: readonly string[] = [...READ_COMMANDS, FIXER_CHECK_COMMAND];

/**
Where the command sits among a line's words: straight after the launcher's.
*/
const COMMAND_INDEX = FIXER_LAUNCHER.split(' ').length;

/**
 * One word: bare, or single-quoted. Each form captures its text, so a word's
 * value is whichever group matched.
 */
const WORD = String.raw`([\w./:=-]+)|'([^'\n‘-‛]*)'`;

/**
One or more words, each after the first preceded by exactly one space.
*/
const LINE = new RegExp(`^(?:${WORD})(?: (?:${WORD}))*$`, 'u');

/**
 * A fixer command line, as the lexer read it: the command, and its arguments
 * with their quotes removed.
 */
export interface FixerCommand {
  command: string;
  arguments: string[];
}

/**
 * The guardrails command `line` runs, or `undefined` when the line is not
 * exactly the launcher, a known command and words the lexer accepts.
 */
export function parseFixerCommand(line: string): FixerCommand | undefined {
  if (!LINE.test(line)) {
    return undefined;
  }
  // The line matched as a whole, so a left-to-right scan finds its words.
  const words = line.matchAll(new RegExp(WORD, 'gu')).toArray();
  // Matched as written: a quoted command is not a command.
  const command = COMMANDS.find((name) => name === words[COMMAND_INDEX]?.[0]);
  if (command === undefined || !line.startsWith(`${FIXER_LAUNCHER} `)) {
    return undefined;
  }
  return {
    command,
    // The group that did not match is `undefined`, which `join` writes as ''.
    arguments: words
      .slice(COMMAND_INDEX + 1)
      .map((word) => word.slice(1).join('')),
  };
}

/**
Is `line` one of the read-only commands (`search`, `list`, `read`)?
*/
export function isFixerReadLine(line: string): boolean {
  const parsed = parseFixerCommand(line);
  return parsed !== undefined && READ_COMMANDS.has(parsed.command);
}
