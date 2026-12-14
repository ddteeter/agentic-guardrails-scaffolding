/**
 * Re-test a timed-out mutant once, alone, before counting it killed (#202).
 *
 * Stryker scores a `Timeout` as detected, and the gate keeps it as a kill
 * (#180). On a loaded machine a mutant can time out because the machine was
 * slow rather than because the mutant hangs: a kill no test earned. So after
 * the run, the timeouts this run MEASURED and no test is named as killing are
 * run once more, in one extra stryker run with no sibling workers, and only
 * one that times out again stays killed. Everything else takes the re-run's
 * verdict.
 *
 * Left out of the re-test, on purpose:
 *
 * - **A Timeout a test is named as killing** — a test failed on it.
 * - **A hit-limit Timeout** (`statusReason: "Hit limit reached (n/limit)"`):
 *   stryker counted the mutant's own executions past the limit its dry run
 *   set. Load changes how long a run takes, not how many times a line runs.
 * - **A Timeout the cache held before this run** — reused, not measured, so
 *   a real hang is not re-paid by every run after the one that found it. A
 *   reused Timeout whose lines moved keys differently and is re-tested once;
 *   the cache stryker writes afterwards holds it at its new lines.
 *
 * Mutants are matched by stryker's own identifying key (file, span, mutator,
 * replacement — `mutantToIdentifyingKey` in its incremental differ), which is
 * also how its cache decides what it can reuse. Pure: the caller reads and
 * writes the files and runs stryker.
 */
import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import { isHitLimitReason } from '../timeout-reason.js';
import {
  type IncrementalCache,
  parseIncrementalCache,
  serializeIncrementalCache,
} from './incremental-cache.js';
import type { Rung } from './analyzer-policy.js';
import type { LineRange } from './line-range.js';
import { isLocationInRanges } from './mutate-ranges.js';

/**
 * What a re-scored mutant's `statusReason` says, and so what its violation
 * message says (`stryker-adapter.ts`).
 */
export const RETESTED_REASON =
  'it timed out in the full run but not when re-tested alone, so that ' +
  'timeout was the machine’s load, not this mutant';

/**
 * How the reason of a timeout the cap left unexamined begins (#254), up to
 * the limit it names.
 */
const UNEXAMINED_PREFIX =
  'not re-tested alone: this run had more timed-out mutants than ' +
  'mutationTimeouts.retestLimit (';

/**
 * What an unexamined timeout's `statusReason` says, and so what its
 * `stryker/timeout-unexamined` message says (`stryker-adapter.ts`).
 */
export function unexaminedReason(limit: number): string {
  return `${UNEXAMINED_PREFIX}${String(limit)})`;
}

/**
`unexaminedReason`'s text, whatever limit it names.
*/
export function isUnexaminedReason(reason: unknown): boolean {
  return typeof reason === 'string' && reason.startsWith(UNEXAMINED_PREFIX);
}

/**
 * One end of a mutant's location as stryker's report writes it, or
 * `undefined` when it is not all there.
 */
function positionOf(
  location: unknown,
  side: 'start' | 'end',
): { line: number; text: string } | undefined {
  const value = isRecord(location) ? location[side] : undefined;
  if (
    !isRecord(value) ||
    typeof value.line !== 'number' ||
    typeof value.column !== 'number'
  ) {
    return undefined;
  }
  return {
    line: value.line,
    text: `${String(value.line)}:${String(value.column)}`,
  };
}

/**
A parsed mutant: its mutator, validated, and the rest as stryker wrote it.
*/
interface ParsedMutant {
  readonly mutatorName: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

/**
 * Stryker's identifying key for a mutant of `file`, with the lines it spans,
 * or `undefined` for one whose location or replacement is not all there.
 */
function identify(
  file: string,
  mutant: ParsedMutant,
): { key: string; span: LineRange } | undefined {
  const { location, replacement } = mutant.raw;
  const start = positionOf(location, 'start');
  const end = positionOf(location, 'end');
  if (
    typeof replacement !== 'string' ||
    start === undefined ||
    end === undefined
  ) {
    return undefined;
  }
  return {
    key: `${file}@${start.text}-${end.text}\n${mutant.mutatorName}: ${replacement}`,
    span: { start: start.line, end: end.line },
  };
}

/**
`identify`'s key alone.
*/
function mutantKey(file: string, mutant: ParsedMutant): string | undefined {
  return identify(file, mutant)?.key;
}

/**
One mutant of a parsed report, with its file and key.
*/
interface KeyedMutant {
  readonly file: string;
  readonly key: string;
  readonly span: LineRange;
  readonly status: string;
  readonly killedBy: readonly string[];
  readonly raw: Readonly<Record<string, unknown>>;
}

function keyedMutants(cache: IncrementalCache | undefined): KeyedMutant[] {
  return [...(cache?.files ?? [])].flatMap(([file, entry]) =>
    entry.mutants
      .map((each) => {
        const identity = identify(file, each);
        return identity && { ...each, ...identity, file };
      })
      .filter((each) => each !== undefined),
  );
}

/**
 * The key of every `Timeout` in a cache's text: what this run could reuse
 * rather than measure. Empty for no cache.
 */
export function timeoutKeys(cacheJson: string): Set<string> {
  return new Set(
    keyedMutants(parseIncrementalCache(cacheJson))
      .filter((each) => each.status === 'Timeout')
      .map((each) => each.key),
  );
}

/**
 * The key of every mutant in a cache's text, whatever its status (#379):
 * every verdict this run could reuse. Empty for no cache.
 */
export function mutantKeys(cacheJson: string): Set<string> {
  return new Set(
    keyedMutants(parseIncrementalCache(cacheJson)).map((each) => each.key),
  );
}

/**
 * The statuses a test run decides: the verdicts a cache saves a run from
 * measuring. NoCoverage and Ignored cost no test, cached or not.
 */
const TESTED_STATUSES: ReadonlySet<string> = new Set([
  'Killed',
  'Survived',
  'Timeout',
]);

/**
How much of a finished run the cache supplied (#379).
*/
export interface CacheReuse {
  /**
  Tested mutants whose key the cache held as stryker started.
  */
  fromCache: number;
  /**
  Every tested mutant in scope and in the planned ranges.
  */
  tested: number;
}

/**
 * How many of a finished run's tested mutants, in scope and in the planned
 * ranges, the cache held as stryker started: a key the cache held is one
 * stryker could reuse. One it measured again anyway still counts, which errs
 * toward a warm run and so toward the limit.
 */
export function cacheReuse(
  reportJson: string,
  scope: Pick<RetestScope, 'inScope' | 'lineRanges'>,
  cachedKeys: ReadonlySet<string>,
): CacheReuse {
  const inScope = new Set(scope.inScope);
  const tested = keyedMutants(parseIncrementalCache(reportJson)).filter(
    (each) =>
      TESTED_STATUSES.has(each.status) &&
      inScope.has(each.file) &&
      isInPlannedRanges(each, scope.lineRanges),
  );
  return {
    fromCache: tested.filter((each) => cachedKeys.has(each.key)).length,
    tested: tested.length,
  };
}

/**
 * Why a run's re-test is capped or not (#379): `all` under `--retest-all`,
 * `cold` when a push, ci or verify run reused fewer verdicts from the cache
 * than it measured, and `limit` otherwise, which is where
 * `mutationTimeouts.retestLimit` applies.
 */
export type RetestCap = 'all' | 'cold' | 'limit';

/**
 * Whether the limit applies to a run's re-test. A cold run's timeouts come
 * from a run that measured most of the branch, usually under load, so the
 * limit, meant to bound a warm run's re-test, does not apply to it. At commit
 * and stop it always does: they run under a hook deadline, and a timeout past
 * the limit is only a warning there.
 */
export function retestCap(run: {
  retestAll: boolean;
  rung: Rung;
  reuse: CacheReuse;
}): RetestCap {
  if (run.retestAll) {
    return 'all';
  }
  const isMeasuringRung = run.rung === 'push' || run.rung === 'ci';
  const isCold = run.reuse.fromCache * 2 < run.reuse.tested;
  return isMeasuringRung && isCold ? 'cold' : 'limit';
}

interface RetestScope {
  /**
  The files this run mutates.
  */
  inScope: readonly string[];
  /**
  The planned ranges of the files mutated by line range.
  */
  lineRanges: ReadonlyMap<string, readonly LineRange[]>;
  /**
  `timeoutKeys` of the cache as it stood before the run.
  */
  cachedTimeouts: ReadonlySet<string>;
  /**
  At most this many are re-tested; `0` re-tests none.
  */
  limit: number;
  /**
   * `--retest-all` (#254): no cap, and a Timeout the cache held counts as a
   * candidate too, so a timeout an older version cached unexamined is
   * measured.
   */
  retestAll: boolean;
}

export interface RetestPlan {
  /**
  The mutants to re-test, by key.
  */
  keys: ReadonlySet<string>;
  /**
  The `--mutate` entries naming their lines, one per distinct span.
  */
  mutate: string[];
  /**
  The files they are in, each once: what a re-test cut short defers (#317).
  */
  files: string[];
  /**
  How many qualified before the cap.
  */
  candidates: number;
  /**
   * The candidates the cap left out, by key (#254): nobody measured them, so
   * they count as not killed.
   */
  unexamined: ReadonlySet<string>;
}

function isCandidate(each: KeyedMutant, scope: RetestScope): boolean {
  if (
    each.status !== 'Timeout' ||
    each.killedBy.length > 0 ||
    isHitLimitReason(each.raw.statusReason) ||
    scope.cachedTimeouts.has(each.key)
  ) {
    return false;
  }
  return isInPlannedRanges(each, scope.lineRanges);
}

/**
A mutant on the lines this run planned, or in a file it mutates whole.
*/
function isInPlannedRanges(
  each: KeyedMutant,
  lineRanges: ReadonlyMap<string, readonly LineRange[]>,
): boolean {
  const planned = lineRanges.get(each.file);
  return planned === undefined || isLocationInRanges(each.span, planned);
}

function byFileThenLine(left: KeyedMutant, right: KeyedMutant): number {
  return (
    left.file.localeCompare(right.file) || left.span.start - right.span.start
  );
}

/**
The `--mutate` entry naming a mutant's lines.
*/
function mutateEntry(each: KeyedMutant): string {
  const { start, end } = each.span;
  return `${each.file}:${String(start)}-${String(end)}`;
}

/**
 * Which of a finished run's timeouts to re-test: in scope, unattributed, not
 * hit-limit, measured this run — the first `limit` of them by file and line,
 * and every other candidate on a span those name, since the re-test measures
 * it anyway. The rest are `unexamined` (#254).
 */
export function planRetest(reportJson: string, scope: RetestScope): RetestPlan {
  const inScope = new Set(scope.inScope);
  const qualifying = scope.retestAll
    ? { ...scope, cachedTimeouts: new Set<string>() }
    : scope;
  const candidates = keyedMutants(parseIncrementalCache(reportJson))
    .filter((each) => inScope.has(each.file) && isCandidate(each, qualifying))
    .toSorted(byFileThenLine);
  const limit = scope.retestAll ? candidates.length : scope.limit;
  const spans = new Set(
    candidates.slice(0, limit).map((each) => mutateEntry(each)),
  );
  const keysWhere = (isPicked: boolean) =>
    new Set(
      candidates
        .filter((each) => spans.has(mutateEntry(each)) === isPicked)
        .map((each) => each.key),
    );
  return {
    keys: keysWhere(true),
    mutate: [...spans],
    // The other candidates on a picked span are in these files too.
    files: [...new Set(candidates.slice(0, limit).map((each) => each.file))],
    candidates: candidates.length,
    unexamined: keysWhere(false),
  };
}

/**
`cache` with every mutant `isKept` refuses removed.
*/
function filterMutants(
  cache: IncrementalCache,
  isKept: (file: string, mutant: ParsedMutant) => boolean,
): IncrementalCache {
  return {
    ...cache,
    files: new Map(
      [...cache.files].map(([file, entry]) => [
        file,
        {
          ...entry,
          mutants: entry.mutants.filter((each) => isKept(file, each)),
        },
      ]),
    ),
  };
}

/**
 * The cache's text with exactly the keyed mutants removed, so stryker's
 * `--incremental` re-tests them and reuses everything else; `undefined` for
 * a cache that cannot be read.
 */
export function dropMutants(
  cacheJson: string,
  keys: ReadonlySet<string | undefined>,
): string | undefined {
  const cache = parseIncrementalCache(cacheJson);
  if (cache === undefined) {
    return undefined;
  }
  return serializeIncrementalCache(
    filterMutants(cache, (file, each) => !keys.has(mutantKey(file, each))),
  );
}

/**
 * The cache's text with every `Timeout` not in `settled` removed (#317), or
 * the text as it was when it cannot be read.
 *
 * A stryker run stopped part-way -- by a hook budget, an abandoned gate, a
 * SIGTERM or a Ctrl-C -- leaves a partial incremental cache, and stryker
 * reuses it. Its kills are sound and its survivors are re-tested anyway, but
 * a `Timeout` in it is reused as a kill and never re-tested (#202), so a
 * mutant that timed out only because the machine was loaded would pass every
 * later rung. `settled` is what the cache held before the stopped run.
 */
export function withoutUnsettledTimeouts(
  cacheJson: string,
  settled: ReadonlySet<string | undefined>,
): string {
  const cache = parseIncrementalCache(cacheJson);
  if (cache === undefined) {
    return cacheJson;
  }
  return serializeIncrementalCache(
    filterMutants(
      cache,
      (file, each) =>
        each.raw.status !== 'Timeout' || settled.has(mutantKey(file, each)),
    ),
  );
}

/**
 * The timeout keys a run's marker lists as settled before it started (#317),
 * or none, for a marker that cannot be read: every one of its timeouts is
 * then re-measured, which costs time and never a verdict.
 */
export function settledTimeouts(markerText: string): Set<string> {
  const { parsed } = parseJsonText(markerText);
  const listed = isRecord(parsed) ? parsed.timeouts : undefined;
  return new Set(
    Array.isArray(listed)
      ? listed.filter((key): key is string => typeof key === 'string')
      : [],
  );
}

export interface Rescored {
  /**
  The first run's report with each re-tested mutant's new verdict.
  */
  report: string;
  /**
  Re-tested mutants that did not time out again.
  */
  rescored: number;
  /**
  Re-tested mutants that timed out again, and stay killed.
  */
  timedOutAgain: number;
  /**
  Re-tested mutants the re-run's report does not hold; they stay killed.
  */
  missing: number;
}

/**
The fields of a verdict, beside its status, that the re-run's replace.
*/
const RESCORED_FIELDS: ReadonlySet<string> = new Set([
  'testsCompleted',
  'killedBy',
  'coveredBy',
]);

/**
The first run's mutant with the re-run's verdict on it.
*/
function rescoredMutant(
  first: Readonly<Record<string, unknown>>,
  second: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const verdict = (from: Readonly<Record<string, unknown>>) =>
    Object.entries(from).filter(([field]) => RESCORED_FIELDS.has(field));
  return {
    ...Object.fromEntries(
      Object.entries(first).filter(([field]) => !RESCORED_FIELDS.has(field)),
    ),
    ...Object.fromEntries(verdict(second)),
    status: second.status,
    statusReason: RETESTED_REASON,
  };
}

/**
 * The first run's report with each re-tested mutant scored as the re-run
 * scored it. A mutant that timed out again, or that the re-run's report does
 * not hold, keeps its `Timeout`: a re-test that did not happen is no
 * evidence against the first verdict.
 */
export function rescore(
  firstReport: string,
  secondReport: string,
  keys: ReadonlySet<string>,
): Rescored {
  const first = parseIncrementalCache(firstReport);
  const second = new Map(
    keyedMutants(parseIncrementalCache(secondReport)).map((each) => [
      each.key,
      each,
    ]),
  );
  const counts = { rescored: 0, timedOutAgain: 0, missing: 0 };
  const verdicts = new Map<string, Readonly<Record<string, unknown>>>();
  for (const key of keys) {
    const again = second.get(key);
    if (again === undefined) {
      counts.missing += 1;
    } else if (again.status === 'Timeout') {
      counts.timedOutAgain += 1;
    } else {
      counts.rescored += 1;
      verdicts.set(key, again.raw);
    }
  }
  if (first === undefined || verdicts.size === 0) {
    return { report: firstReport, ...counts };
  }
  return { report: replaceVerdicts(first, verdicts), ...counts };
}

function replaceVerdicts(
  first: IncrementalCache,
  verdicts: ReadonlyMap<string | undefined, Readonly<Record<string, unknown>>>,
): string {
  return rewriteMutants(first, (key, raw) => {
    const verdict = verdicts.get(key);
    return verdict === undefined ? raw : rescoredMutant(raw, verdict);
  });
}

/**
`cache`'s text with each mutant as `rewrite` makes it from its key.
*/
function rewriteMutants(
  cache: IncrementalCache,
  rewrite: (
    key: string | undefined,
    raw: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>,
): string {
  const files = new Map(
    [...cache.files].map(([file, entry]) => [
      file,
      {
        ...entry,
        mutants: entry.mutants.map((each) => ({
          ...each,
          raw: rewrite(mutantKey(file, each), each.raw),
        })),
      },
    ]),
  );
  return serializeIncrementalCache({ ...cache, files });
}

/**
 * The report's text with each keyed mutant's `statusReason` saying the cap
 * left it unexamined (#254). Its status stays `Timeout`, so the adapter, not
 * the status, decides what it counts as. A report that cannot be read is
 * returned unchanged.
 */
export function markUnexamined(
  reportJson: string,
  keys: ReadonlySet<string | undefined>,
  limit: number,
): string {
  const report = parseIncrementalCache(reportJson);
  if (report === undefined) {
    return reportJson;
  }
  return rewriteMutants(report, (key, raw) =>
    keys.has(key) ? { ...raw, statusReason: unexaminedReason(limit) } : raw,
  );
}
