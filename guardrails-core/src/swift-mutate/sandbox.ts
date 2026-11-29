/**
 * A worker's sandbox (GR-15): a mirror of the package, and of the local
 * packages it depends on, at a path that is the same from run to run.
 *
 * The path has to be stable because a warm `.build` cannot be copied to
 * another path (the module cache bakes its own in), and a cold build per
 * run would cost more than the mutants. Inside the sandbox each mirrored
 * directory sits at its path relative to the working directory, so a
 * manifest's `.package(path: "../Base")` finds `Base` where it expects it.
 *
 * Everything here reaches the machine through what it is handed: a spawn
 * and a few file operations. The runner's boundary imports no
 * `child_process`; its caller supplies the spawn.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

import type { MutationRequest } from './request.js';

/**
What a spawned command came to.
*/
export interface SpawnResult {
  readonly code: number;
  /**
  The signal that ended it, when one did; its `code` may then read 0.
  */
  readonly signal?: string;
  /**
  It was stopped for running longer than its `timeoutMs`.
  */
  readonly timedOut?: true;
  /**
   * It could not be started at all (no process, no file descriptor). Its
   * `code` then reads 1, like a command that ran and failed.
   */
  readonly spawnFailed?: true;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * How the runner starts a command. A command given a `timeoutMs` must be
 * stopped with an interrupt to its process group before anything harder:
 * `swift test` runs the tests in a helper that is in a group of its own,
 * and only an interrupted `swift test` stops it.
 */
export type Spawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<SpawnResult>;

/**
The file operations the runner needs.
*/
export interface Files {
  /**
  The file's text, or `undefined` when it cannot be read.
  */
  read: (file: string) => string | undefined;
  /**
  Write the file, making its directory first.
  */
  write: (file: string, text: string) => void;
  /**
  Add to the end of the file, making it and its directory first.
  */
  append: (file: string, text: string) => void;
  /**
  Make the directory and every one above it; one that exists is left alone.
  */
  makeDirectory: (directory: string) => void;
}

/**
What a command is started with.
*/
export interface SpawnContext {
  readonly spawn: Spawn;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface Sandbox {
  /**
  The worker's directory, absolute.
  */
  readonly root: string;
  /**
  The mirror of the package inside it, absolute.
  */
  readonly packageDirectory: string;
}

/**
Where all of a request's sandboxes are kept, absolute.
*/
function storeOf(request: MutationRequest, cwd: string): string {
  return path.resolve(cwd, request.sandboxRoot);
}

/**
 * Worker `worker`'s sandbox: `<sandboxRoot>/<package>/<worker>/`, the
 * package named by the last segment of its directory.
 */
export function sandboxFor(
  request: MutationRequest,
  cwd: string,
  worker: number,
): Sandbox {
  const name = path.basename(path.resolve(cwd, request.packageRoot));
  const root = path.join(storeOf(request, cwd), name, String(worker));
  return { root, packageDirectory: path.join(root, request.packageRoot) };
}

/**
Did the command not do its work?
*/
export function hasFailed(result: SpawnResult): boolean {
  return result.code !== 0 || result.signal !== undefined;
}

/**
 * The `--exclude` that keeps the sandboxes out of a mirror of `source`,
 * when they are kept somewhere inside it (a package at the repository's
 * root, with the sandboxes under its `.guardrails`). The pattern starts
 * with `/`, which anchors it to the directory being mirrored.
 */
function storeExclusion(source: string, store: string): string[] {
  const inside = path.relative(source, store);
  const isInside =
    inside !== '' && !inside.startsWith('..') && !path.isAbsolute(inside);
  return isInside ? ['--exclude', `/${inside}`] : [];
}

/**
 * Bring the sandbox up to date with the working tree: the package and each
 * of its local dependencies, without their `.build` (the source's is not
 * copied, and the mirror's own is kept: rsync does not delete what it
 * excludes). Answers what went wrong, or `undefined`.
 */
export async function syncSandbox(
  context: SpawnContext & Pick<Files, 'makeDirectory'>,
  request: MutationRequest,
  sandbox: Sandbox,
): Promise<string | undefined> {
  const store = storeOf(request, context.cwd);
  for (const directory of [request.packageRoot, ...request.localDependencies]) {
    const source = path.resolve(context.cwd, directory);
    const mirror = path.join(sandbox.root, directory);
    context.makeDirectory(mirror);
    const result = await context.spawn(
      'rsync',
      [
        '-a',
        '--delete',
        '--exclude',
        '.build',
        ...storeExclusion(source, store),
        `${source}/`,
        `${mirror}/`,
      ],
      { cwd: context.cwd, env: context.env },
    );
    if (hasFailed(result)) {
      return (
        `could not mirror ${directory} into the sandbox: ` +
        result.stderr.trim()
      );
    }
  }
  return undefined;
}

function placeOf(sandbox: Sandbox, file: string): string {
  return path.join(sandbox.packageDirectory, file);
}

/**
Write `text` as the package's `file` in the sandbox.
*/
export function writeSource(
  files: Pick<Files, 'write'>,
  sandbox: Sandbox,
  file: string,
  text: string,
): void {
  files.write(placeOf(sandbox, file), text);
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Put `original` back as the package's `file` in the sandbox, and check
 * that it is back: what is on disk afterwards must hash to what the
 * original does. A sandbox that kept a mutant would answer for every later
 * mutant with some other source.
 */
export function didRestoreSource(
  files: Pick<Files, 'read' | 'write'>,
  sandbox: Sandbox,
  file: string,
  original: string,
): boolean {
  const place = placeOf(sandbox, file);
  files.write(place, original);
  const found = files.read(place);
  return found !== undefined && hashOf(found) === hashOf(original);
}

/**
 * Kill whatever is still running out of the worker's sandbox: every
 * process whose command line names a path under it. For after a test run
 * that was stopped for running too long, in case its helper outlived it.
 * The path is matched as text, not as the pattern `pkill -f` takes.
 */
export async function killLeftovers(
  context: SpawnContext,
  sandbox: Sandbox,
): Promise<void> {
  const literal = `${sandbox.root}/`.replaceAll(
    /[.*+?^${}()|[\]\\]/g,
    String.raw`\$&`,
  );
  await context.spawn('pkill', ['-KILL', '-f', literal], {
    cwd: context.cwd,
    env: context.env,
  });
}
