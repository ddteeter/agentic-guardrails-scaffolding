/**
What a command line is refused for before its command runs, and when it only
asks for help.

A flag nobody reads is worse than an error: `gate --mode=psuh` ran the stop
rung, and `ship --dry-run` pushed. Only the commands a person or a CI job types
are held to their flags. The ones a hook runs are not, because a refusal there
would switch off what the hook enforces.
*/

/**
The flags each command reads. One that ends in `=` takes a value.
*/
const FLAGS: ReadonlyMap<string | undefined, readonly string[]> = new Map([
  ['gate', ['--mode=', '--dialect=', '--base=', '--stack=', '--retest-all']],
  ['verify', ['--base=', '--stack=', '--retest-all']],
  [
    'ship',
    [
      '--body-file=',
      '--title=',
      '--status-file=',
      '--base=',
      '--attach=',
      '--force-with-lease',
      '--rerun-failed',
      '--help',
      '-h',
    ],
  ],
  ['stats', ['--since=', '--project=', '--repo=', '--json']],
]);

const GATE_MODES = ['stop', 'commit', 'push', 'ci', 'pretooluse'];

/**
Commands that answer `--help` themselves (`init`, `ship`), or whose arguments
are data: `search --help` looks for that text.
*/
const HELPS_ITSELF: ReadonlySet<string | undefined> = new Set([
  'init',
  'ship',
  'search',
]);

/**
Is this a request for the usage text? Whatever follows a `--` is another
command's line, and so is any `--help` in it.
*/
export function isHelpRequest(
  command: string | undefined,
  rest: readonly string[],
): boolean {
  const separator = rest.indexOf('--');
  const own = separator === -1 ? rest : rest.slice(0, separator);
  return (
    command === '--help' ||
    command === '-h' ||
    (!HELPS_ITSELF.has(command) &&
      own.some((argument) => argument === '--help' || argument === '-h'))
  );
}

function isRead(argument: string, flags: readonly string[]): boolean {
  return flags.some((flag) =>
    flag.endsWith('=') ? argument.startsWith(flag) : argument === flag,
  );
}

/**
The gate reads the first `--mode=`, so that is the one held to the list.
*/
function gateModeProblem(rest: readonly string[]): string | undefined {
  const first = rest.find((argument) => argument.startsWith('--mode='));
  return GATE_MODES.some((mode) => first === `--mode=${mode}`)
    ? undefined
    : `gate needs --mode=${GATE_MODES.join('|')}, and nothing was checked.`;
}

/**
Why this command line is refused, or `undefined` when it is not.
*/
export function flagProblem(
  command: string | undefined,
  rest: readonly string[],
): string | undefined {
  const flags = FLAGS.get(command);
  if (flags === undefined) {
    return undefined;
  }
  const unread = rest.find(
    (argument) => argument.startsWith('-') && !isRead(argument, flags),
  );
  if (unread !== undefined) {
    return (
      `${String(command)} has no flag ${unread}, and nothing was run. ` +
      `It takes: ${flags.join(' ')}`
    );
  }
  return command === 'gate' ? gateModeProblem(rest) : undefined;
}
