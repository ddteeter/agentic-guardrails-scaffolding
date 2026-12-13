/**
 * The one shell command a confined fixer may run (#287): a read-only re-check
 * of the manifest it was handed.
 *
 * The scope-check hook allows a shell call only when its command is STRICTLY
 * equal to a line this module produced for one of the session's open
 * manifests, and the gate's pointer prints the same line. One function for
 * both is what keeps them from drifting apart.
 *
 * Pure (no `node:fs`): `gate-decision.ts` is a pure engine and imports it.
 */

/**
The CLI subcommand the line runs, and the name the command registers under.
*/
export const FIXER_CHECK_COMMAND = 'fixer-check';

/**
 * The runnable spelling every fixer line starts with (#319). The package's bin
 * is `guardrails-core`; there is no `guardrails` bin, and `npx guardrails`
 * fetches an unrelated package. `--no-install` because a plain `npx` can stop
 * at an install prompt, and Codex answers a prompt through a tool that raises
 * no PreToolUse event.
 */
export const FIXER_LAUNCHER = 'npx --no-install guardrails-core';

/**
 * A path the line can carry bare: letters, digits, `.`, `_`, `-` and either
 * separator, ending in the manifest suffix. Anything else would need quoting,
 * and a line that needs quoting has more than one spelling -- which strict
 * equality would turn into a denial of the honest one.
 */
const SAFE_MANIFEST_PATH = /^[\w./\\-]+\.last\.json$/;

/**
 * An absolute path the line can carry (decision 26): POSIX, every character
 * one the fixer-command lexer reads as part of one bare word, so no `\`. A
 * Windows path, with its drive's `:` or its `\`, yields no line.
 */
const SAFE_ABSOLUTE_PATH = /^\/[\w./-]+\.last\.json$/;

/**
A path that starts at a root: a separator first.
*/
const ROOTED = /^[/\\]/;

/**
 * The command line that re-checks the manifest at `manifestPath`, as a pointer
 * prints that path -- or `undefined` when the path holds a character outside
 * the safe set or is not a manifest. A refactorer's pointer names the manifest
 * by its absolute path (decision 11), which means the same from any checkout.
 */
export function fixerCheckLine(manifestPath: string): string | undefined {
  const safe = ROOTED.test(manifestPath)
    ? SAFE_ABSOLUTE_PATH
    : SAFE_MANIFEST_PATH;
  return safe.test(manifestPath)
    ? `${FIXER_LAUNCHER} ${FIXER_CHECK_COMMAND} ${manifestPath}`
    : undefined;
}

/**
 * The sentence a spawn pointer appends so the main agent can hand the line to
 * the fixer, or `''` when there is no line.
 */
export function fixerCheckNote(manifestPath: string): string {
  const line = fixerCheckLine(manifestPath);
  return line === undefined
    ? ''
    : ' To check its own edit the fixer may run exactly this and nothing ' +
        `else; pass it on with the path: \`${line}\``;
}
