/**
The npm package `guardrails` is someone else's (#468).

This tool's package and bin are `guardrails-core`, but people and docs name
its commands the short way (`guardrails verify`), so agents type
`npx guardrails verify`. That downloads and runs the stranger's package, and
the check the agent meant never runs. The PreToolUse hook refuses it, by the
reading here.

Wrong in one direction on purpose, as `foreground-wait.ts` is: a command that
only MENTIONS the name (a grep pattern, a commit message) must pass, so
quoted text is not read at all. A script handed to a shell as a string
(`bash -c "npx guardrails"`), and a package name in quotes, are missed.
*/
import { withoutQuotedText, WRAPPERS } from './foreground-wait.js';
import { LAUNCHER } from './launcher.js';
import { COMMAND_START, withoutQuotedHeredocBodies } from './shell-command.js';

/**
Shell words a command can stand straight after.
*/
const KEYWORDS = String.raw`(?:(?:if|elif|while|until|do|then|else|!)[ \t]+)*`;

/**
A package runner at command position: a program that downloads the package it
is asked for when nothing local provides it. Captures its arguments, up to
the next boundary or redirection.
*/
const PACKAGE_RUNNER = new RegExp(
  String.raw`${COMMAND_START}${KEYWORDS}${WRAPPERS}(?:npx|pnpx|bunx|npm[ \t]+(?:exec|x)|(?:pnpm|yarn)[ \t]+dlx|bun[ \t]+x)[ \t]([^\n;&|<>()\`{}]*)`,
  'g',
);

/**
The options that name the package to fetch, apart from the command to run.
*/
const PACKAGE_OPTIONS = new Set(['-p', '--package']);

/**
Other options whose value is the next word, which is then not the package.
*/
const VALUE_OPTIONS = new Set([
  '-w',
  '--workspace',
  '--prefix',
  '--loglevel',
  '--registry',
  '--cache',
]);

const STRANGER = /^guardrails(?:@|$)/;

/**
The packages one runner call fetches: those its options name, or else the
first word that is not an option or an option's value. Words after that one
are the command's own arguments.
*/
function fetchedPackages(argumentText: string): string[] {
  const named: string[] = [];
  const words = argumentText.split(/[ \t]+/).values();
  for (const word of words) {
    const [option = '', value] = word.split('=', 2);
    if (PACKAGE_OPTIONS.has(option)) {
      named.push(value ?? words.next().value ?? '');
    } else if (VALUE_OPTIONS.has(word)) {
      words.next();
    } else if (word !== '' && !word.startsWith('-')) {
      return named.length === 0 ? [word] : named;
    }
  }
  return named;
}

/**
Does this command ask a package runner for the stranger's `guardrails`?
*/
export function isStrangerPackageRun(command: string): boolean {
  const text = withoutQuotedText(
    withoutQuotedHeredocBodies(command).replaceAll('\\\n', ' '),
  );
  return text
    .matchAll(PACKAGE_RUNNER)
    .some(([, argumentText = '']) =>
      fetchedPackages(argumentText).some((name) => STRANGER.test(name)),
    );
}

export const STRANGER_PACKAGE_DENIAL =
  "guardrails: the npm package `guardrails` is someone else's, so this " +
  'would run their code and not the check you meant. This tool is ' +
  `\`guardrails-core\`: run \`${LAUNCHER} <command>\`, with the same arguments.`;
