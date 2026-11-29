/**
 * What a run will do (GR-15), worked out before anything is built: each
 * requested file's mutants, which worker takes which file, and how the
 * workers' outcomes are put back beside the mutants they belong to.
 */

import path from 'node:path';

import { canPlaceMutants, generateMutants } from './generate.js';
import type { Outcome } from './report.js';
import type { MutationRequest } from './request.js';
import type { Mutant } from './types.js';
import type { PlannedFile } from './worker.js';

/**
One requested file: its text and every mutant of it, ignored ones included.
*/
export interface GeneratedFile {
  /**
  Relative to the package.
  */
  readonly path: string;
  readonly source: string;
  readonly mutants: readonly Mutant[];
}

export interface RunPlan {
  /**
  Every requested file, in the request's order.
  */
  readonly files: readonly GeneratedFile[];
  /**
  One list per worker: the files it runs, with only their mutants to run.
  */
  readonly lanes: readonly (readonly PlannedFile[])[];
}

function isToRun(mutant: Mutant): boolean {
  return mutant.status !== 'Ignored';
}

interface Lane<Item> {
  readonly load: number;
  readonly items: readonly Item[];
}

/**
The lanes with `item` added to the least loaded of them, the first on a tie.
*/
function withItem<Item extends { load: number }>(
  lanes: readonly Lane<Item>[],
  item: Item,
): Lane<Item>[] {
  const least = Math.min(...lanes.map((lane) => lane.load));
  const index = lanes.findIndex((lane) => lane.load === least);
  return lanes.map((lane, at) =>
    at === index
      ? { load: lane.load + item.load, items: [...lane.items, item] }
      : lane,
  );
}

/**
 * Share `items` between at most `workers` lanes. Mutants are assigned by
 * file, because a file's mutants share a sandbox's incremental build:
 * largest file first (ties by path), each to the lane with the least load
 * so far (ties to the first). No lane is made that would stay empty.
 */
export function assignToWorkers<Item extends { path: string; load: number }>(
  items: readonly Item[],
  workers: number,
): Item[][] {
  const sorted = items.toSorted(
    (one, other) => other.load - one.load || one.path.localeCompare(other.path),
  );
  let lanes = Array.from(
    { length: Math.min(workers, sorted.length) },
    (): Lane<Item> => ({ load: 0, items: [] }),
  );
  for (const item of sorted) {
    lanes = withItem(lanes, item);
  }
  return lanes.map((lane) => [...lane.items]);
}

/**
 * Why a run over files no mutant can be placed in stops. A file with no
 * mutants is otherwise a file with nothing to catch, so one the generator
 * could not read would pass untested; the run ends instead, and says how to
 * get past it.
 */
function unbalancedProblem(
  request: MutationRequest,
  places: readonly string[],
): string {
  return (
    `no mutant of ${request.packageRoot} was tested: the brackets of ` +
    `${places.join(', ')} do not balance as the runner reads them, so a ` +
    `mutant could land anywhere. Either the code does not compile, or it ` +
    `holds Swift the runner misreads (a regex literal is the usual one). ` +
    `Rewrite that code, or have the owner take the file out of the scope ` +
    `("mutateExclude").`
  );
}

/**
 * The plan of `request`, or the problem that stops it. `read` answers a
 * file's text by its path relative to the working directory: the mutants
 * are generated from the package itself, not from a sandbox.
 */
export function planRun(
  request: MutationRequest,
  read: (file: string) => string | undefined,
): RunPlan | { problem: string } {
  const files: GeneratedFile[] = [];
  const unbalanced: string[] = [];
  for (const file of request.files) {
    const place = path.posix.join(request.packageRoot, file.path);
    const source = read(place);
    if (source === undefined) {
      return { problem: `cannot read ${place}` };
    }
    if (!canPlaceMutants(source)) {
      unbalanced.push(place);
    }
    const mutants = generateMutants({
      source,
      operators: request.operators,
      ranges: file.ranges,
    });
    files.push({ path: file.path, source, mutants });
  }
  if (unbalanced.length > 0) {
    return { problem: unbalancedProblem(request, unbalanced) };
  }
  const toRun = files
    .map((file) => ({
      path: file.path,
      source: file.source,
      mutants: file.mutants.filter((mutant) => isToRun(mutant)),
    }))
    .filter((file) => file.mutants.length > 0);
  const lanes = assignToWorkers(
    toRun.map((file) => ({ ...file, load: file.mutants.length })),
    request.workers,
  );
  return {
    files,
    lanes: lanes.map((lane) =>
      lane.map(({ path: file, source, mutants }) => ({
        path: file,
        source,
        mutants,
      })),
    ),
  };
}

/**
One mutant with what became of it.
*/
export interface MutantResult {
  readonly mutant: Mutant;
  readonly outcome: Outcome;
}

/**
 * Every mutant of `file` with its outcome, in order: an ignored mutant's is
 * its directive's reason, and the others take `ran`'s in turn (`ran` being
 * what the file's worker answered, absent when it had nothing to run).
 *
 * A mutant to run with no outcome throws. It cannot happen while a worker
 * answers one outcome per mutant, and if it ever did, a report with the
 * mutant left out would read as a clean one.
 */
export function resultsOf(
  file: Pick<GeneratedFile, 'path' | 'mutants'>,
  ran: readonly Outcome[] | undefined,
): MutantResult[] {
  let next = 0;
  return file.mutants.map((mutant) => {
    if (!isToRun(mutant)) {
      return {
        mutant,
        outcome: { status: 'Ignored', statusReason: mutant.statusReason ?? '' },
      };
    }
    const outcome = ran?.[next];
    next += 1;
    if (outcome === undefined) {
      throw new Error(`${file.path}: a mutant has no outcome`);
    }
    return { mutant, outcome };
  });
}
