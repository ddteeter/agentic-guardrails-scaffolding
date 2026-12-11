/**
 * The evidence rule for a clone group that stopped being reported (#287).
 *
 * Re-verify passes a `fallow/code-duplication` finding as soon as fallow
 * stops matching the group, and swapping two lines does that. This module
 * answers the question the match cannot: was a copy actually removed? It
 * maps each recorded instance's span through the diff between its pre-image
 * and the current file, and calls the group resolved when two or more copies
 * were edited or deleted, when the one copy touched was deleted, or when the
 * one copy edited now depends on an unchanged copy (imports its file, or
 * calls the declaration enclosing it). A single copy edited until the match
 * broke, with the other left as it was, is a reshape.
 *
 * Pure on purpose, and with no runtime imports and only erasable syntax:
 * the replay eval imports this file by path under Node's type stripping, to
 * score the rule against labelled past handoffs without the rest of the
 * package. `clone-check.ts` does the git work and feeds it `InstanceChange`s.
 */

/**
One instance of a clone group: a 1-based, inclusive line range.
*/
export interface CloneSpan {
  file: string;
  start: number;
  end: number;
}

export interface CloneGroup {
  lineCount: number;
  instances: CloneSpan[];
}

/**
One `@@ -oldStart,oldCount +newStart,newCount @@` header of a diff.
*/
export interface HunkPair {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/**
 * What happened to one recorded instance's file. A file that still exists and
 * differs from its pre-image has `hunks`, from `git diff -U0 <pre> <now>`; a
 * deleted file has `isFileDeleted` and none.
 */
export interface InstanceChange {
  span: CloneSpan;
  isFileDeleted: boolean;
  hunks: HunkPair[];
  before: string;
  after: string;
}

/**
Where a span's replacement sits in the new file, and how long it is.
*/
interface SpanPlacement {
  start: number;
  lineCount: number;
}

type CloneVerdict =
  | { outcome: 'present'; group: CloneGroup }
  | { outcome: 'untouched' }
  | { outcome: 'resolved' }
  | { outcome: 'reshaped'; kept: CloneSpan[] };

const HUNK_PAIR_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function countOrOne(count: string | undefined): number {
  return count === undefined ? 1 : Number(count);
}

/**
Every hunk header of a diff, old side and new side.
*/
export function parseHunkPairs(diff: string): HunkPair[] {
  return diff.split('\n').flatMap((line) => {
    const match = HUNK_PAIR_HEADER.exec(line);
    if (match === null) return [];
    return [
      {
        oldStart: Number(match[1]),
        oldCount: countOrOne(match[2]),
        newStart: Number(match[3]),
        newCount: countOrOne(match[4]),
      },
    ];
  });
}

function spanLength(span: CloneSpan): number {
  return span.end - span.start + 1;
}

/**
A hunk's effect on one span: lines it moves the span by, covers, adds.
*/
interface SpanEffect {
  shift: number;
  covered: number;
  added: number;
}

const NO_EFFECT: SpanEffect = { shift: 0, covered: 0, added: 0 };

/**
 * A pure insertion goes after old line `oldStart`: before the span it moves
 * the span down; between two of the span's lines it grows the span.
 */
function insertionEffect(span: CloneSpan, hunk: HunkPair): SpanEffect {
  if (hunk.oldStart < span.start) {
    return { shift: hunk.newCount, covered: 0, added: 0 };
  }
  if (hunk.oldStart < span.end) {
    return { shift: 0, covered: 0, added: hunk.newCount };
  }
  return NO_EFFECT;
}

/**
 * How far an overlapping hunk that starts above the span moves its start:
 * the hunk's old lines above the span are gone, and its new lines that are
 * not the span's share sit above it instead.
 */
function overlapShift(span: CloneSpan, hunk: HunkPair, added: number): number {
  if (hunk.oldStart >= span.start) return 0;
  return hunk.newCount - added - (span.start - hunk.oldStart);
}

/**
 * A hunk replacing old lines moves a span it ends before, and otherwise
 * contributes a share of its new lines in proportion to how much of its old
 * range lies inside the span, moving the span's start when it begins above.
 */
function replacementEffect(span: CloneSpan, hunk: HunkPair): SpanEffect {
  const oldEnd = hunk.oldStart + hunk.oldCount - 1;
  if (oldEnd < span.start) {
    return { shift: hunk.newCount - hunk.oldCount, covered: 0, added: 0 };
  }
  if (hunk.oldStart > span.end) return NO_EFFECT;
  const overlap =
    Math.min(oldEnd, span.end) - Math.max(hunk.oldStart, span.start) + 1;
  const added = Math.ceil((hunk.newCount * overlap) / hunk.oldCount);
  return {
    shift: overlapShift(span, hunk, added),
    covered: overlap,
    added,
  };
}

/**
 * Where `span`'s replacement sits in the new file, and how many lines it has:
 * the span's lines no hunk covers, plus each overlapping hunk's share.
 */
export function mapSpan(
  span: CloneSpan,
  hunks: readonly HunkPair[],
): SpanPlacement {
  let shift = 0;
  let covered = 0;
  let added = 0;
  for (const hunk of hunks) {
    const effect =
      hunk.oldCount === 0
        ? insertionEffect(span, hunk)
        : replacementEffect(span, hunk);
    shift += effect.shift;
    covered += effect.covered;
    added += effect.added;
  }
  return {
    start: span.start + shift,
    lineCount: spanLength(span) - covered + added,
  };
}

type MaskMode =
  | 'code'
  | 'line-comment'
  | 'block-comment'
  | 'single-quoted'
  | 'double-quoted'
  | 'template';

/**
 * A scan through one file for `maskNonCode`. `braces` holds one entry per
 * `{` open in code: `template` for a `${` substitution, whose `}` returns to
 * the template's text, and `block` for any other.
 */
interface MaskScan {
  text: string;
  index: number;
  mode: MaskMode;
  braces: ('block' | 'template')[];
  output: string[];
}

const OPENERS = new Map<string, MaskMode>([
  ['//', 'line-comment'],
  ['/*', 'block-comment'],
  ["'", 'single-quoted'],
  ['"', 'double-quoted'],
  ['`', 'template'],
]);

/**
 * Keep the next `count` characters. Like `blank`, it advances only past the
 * characters that are there, so the scan never steps beyond the text.
 */
function keep(scan: MaskScan, count: number): void {
  const characters = scan.text.slice(scan.index, scan.index + count);
  scan.output.push(characters);
  scan.index += characters.length;
}

/**
Replace the next `count` characters with spaces, keeping line breaks.
*/
function blank(scan: MaskScan, count: number): void {
  const characters = scan.text.slice(scan.index, scan.index + count);
  scan.output.push(characters.replaceAll(/[^\r\n]/g, ' '));
  scan.index += characters.length;
}

/**
Switch to `mode`, keeping the `count` characters that open or close it.
*/
function enter(scan: MaskScan, mode: MaskMode, count: number): void {
  scan.mode = mode;
  keep(scan, count);
}

function current(scan: MaskScan): string {
  return scan.text.charAt(scan.index);
}

function isAt(scan: MaskScan, marker: string): boolean {
  return scan.text.startsWith(marker, scan.index);
}

/**
A backslash and what it escapes, a CRLF line continuation as one.
*/
function blankEscape(scan: MaskScan): void {
  blank(scan, scan.text.startsWith('\r\n', scan.index + 1) ? 3 : 2);
}

function trackBrace(scan: MaskScan): void {
  const character = current(scan);
  if (character === '{') scan.braces.push('block');
  if (character === '}' && scan.braces.pop() === 'template') {
    scan.mode = 'template';
  }
  keep(scan, 1);
}

function codeStep(scan: MaskScan): void {
  const opener = [scan.text.slice(scan.index, scan.index + 2), current(scan)]
    .map((candidate) => ({ candidate, mode: OPENERS.get(candidate) }))
    .find((found) => found.mode !== undefined);
  if (opener?.mode === undefined) {
    trackBrace(scan);
    return;
  }
  enter(scan, opener.mode, opener.candidate.length);
}

function lineCommentStep(scan: MaskScan): void {
  if (current(scan) === '\n') enter(scan, 'code', 1);
  else blank(scan, 1);
}

function blockCommentStep(scan: MaskScan): void {
  if (isAt(scan, '*/')) enter(scan, 'code', 2);
  else blank(scan, 1);
}

/**
 * A quoted string ends at its closing quote, or, unterminated, at the end of
 * its line.
 */
function quotedStep(scan: MaskScan, quote: string): void {
  const character = current(scan);
  if (character === '\\') blankEscape(scan);
  else if (character === quote || character === '\n') enter(scan, 'code', 1);
  else blank(scan, 1);
}

function templateStep(scan: MaskScan): void {
  if (current(scan) === '\\') {
    blankEscape(scan);
  } else if (current(scan) === '`') {
    enter(scan, 'code', 1);
  } else if (isAt(scan, '${')) {
    scan.braces.push('template');
    enter(scan, 'code', 2);
  } else {
    blank(scan, 1);
  }
}

const MASK_STEPS: Record<MaskMode, (scan: MaskScan) => void> = {
  code: codeStep,
  'line-comment': lineCommentStep,
  'block-comment': blockCommentStep,
  'single-quoted': (scan) => {
    quotedStep(scan, "'");
  },
  'double-quoted': (scan) => {
    quotedStep(scan, '"');
  },
  template: templateStep,
};

/**
 * `text` with the contents of every comment, quoted string and template
 * text replaced by spaces: the same length, the same line breaks, the
 * delimiters kept. Code inside a template's `${…}` is kept, nested templates
 * included. Regex literals are not recognised.
 */
export function maskNonCode(text: string): string {
  const scan: MaskScan = {
    text,
    index: 0,
    mode: 'code',
    // Equivalent mutant: an entry seeded at the bottom of this stack is only
    // popped when the stack would otherwise be empty. `trackBrace` is the one
    // reader, and it compares the popped value with 'template'; `undefined`
    // and a seeded placeholder both fail that test and leave the stack empty.
    // Stryker disable next-line ArrayDeclaration
    braces: [],
    output: [],
  };
  while (scan.index < text.length) MASK_STEPS[scan.mode](scan);
  return scan.output.join('');
}

// An import's bindings hold no quotes, so the statement runs from `import`
// to the end of its first quoted specifier, across lines when it wraps. A
// re-export is one only with a `from`: `export { … } from`, `export * from`
// or `export * as ns from`. Each pattern runs on masked text, where a
// specifier's quotes survive and its contents are spaces.
const IMPORT_STATEMENT = /^import(?![\w$.(])[^'"]*['"][^'"]*['"]/gm;
const RE_EXPORT_STATEMENT =
  /^export\s*(?:type\s+)?(?:\*[\s\w$]*|\{[^}]*\}\s*)from\s*['"][^'"]*['"]/gm;
const REQUIRE_CALL = /\brequire\s*\(\s*['"][^'"]*['"]/g;

/**
One import, re-export or `require` statement of a file.
*/
interface ImportStatement {
  /**
  The statement's source, whitespace-normalised: the import itself, or the
  whole line holding the `require`.
  */
  text: string;
  specifier: string;
  /**
  Whether it binds a name, which a side-effect import does not. A re-export
  always does.
  */
  hasBindings: boolean;
}

function normalise(statement: string): string {
  return statement.replaceAll(/\s+/g, ' ').trim();
}

/**
Where a match's specifier opens: its first quote.
*/
function quoteIndex(match: RegExpExecArray): number {
  return match.index + match[0].search(/['"]/);
}

/**
The source between the quotes that end a match on the masked text.
*/
function quotedAt(source: string, match: RegExpExecArray): string {
  const end = match.index + match[0].length - 1;
  return source.slice(quoteIndex(match) + 1, end);
}

/**
 * Each statement `pattern` matches, read as the matched source; `isBinding`
 * says whether it binds a name.
 */
function statementsFrom(
  source: string,
  masked: string,
  pattern: RegExp,
  isBinding: (match: RegExpExecArray) => boolean,
): ImportStatement[] {
  return masked
    .matchAll(pattern)
    .map((match) => ({
      text: normalise(source.slice(match.index, match.index + match[0].length)),
      specifier: quotedAt(source, match),
      hasBindings: isBinding(match),
    }))
    .toArray();
}

function importsFrom(source: string, masked: string): ImportStatement[] {
  return statementsFrom(
    source,
    masked,
    IMPORT_STATEMENT,
    (match) =>
      masked.slice(match.index + 'import'.length, quoteIndex(match)).trim() !==
      '',
  );
}

function reExportsFrom(source: string, masked: string): ImportStatement[] {
  return statementsFrom(source, masked, RE_EXPORT_STATEMENT, () => true);
}

/**
 * Each `require` call, read as the whole line that holds it; it binds a name
 * when anything precedes it on that line.
 */
function requireCallsFrom(source: string, masked: string): ImportStatement[] {
  return masked
    .matchAll(REQUIRE_CALL)
    .map((match) => {
      const lineStart = masked.lastIndexOf('\n', match.index) + 1;
      const lineEnd = masked.indexOf('\n', match.index);
      return {
        text: normalise(
          source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd),
        ),
        specifier: quotedAt(source, match),
        hasBindings: masked.slice(lineStart, match.index).trim() !== '',
      };
    })
    .toArray();
}

/**
 * The file's import, re-export and `require` statements, found in its code
 * only: one inside a comment, string or template is not a statement.
 */
function importsOf(source: string): ImportStatement[] {
  const masked = maskNonCode(source);
  return [
    ...importsFrom(source, masked),
    ...reExportsFrom(source, masked),
    ...requireCallsFrom(source, masked),
  ];
}

/**
The file's import, re-export and `require` statements, whitespace-normalised.
*/
export function importStatements(text: string): Set<string> {
  return new Set(importsOf(text).map((statement) => statement.text));
}

/**
 * The repository path a relative specifier names from `file`, or `undefined`
 * for a bare specifier (a package, a path alias) or one whose `..` climbs
 * above the repository root.
 */
function resolveSpecifier(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return undefined;
  }
  const segments = file.split('/').slice(0, -1);
  for (const segment of specifier.split('/')) {
    if (segment === '..') {
      if (segments.pop() === undefined) return undefined;
    } else if (segment !== '.' && segment !== '') {
      segments.push(segment);
    }
  }
  return segments.join('/');
}

const SCRIPT_EXTENSION = /\.(?:jsx?|tsx?|[cm][jt]s)$/;

/**
 * Whether a resolved specifier names `file`: equal once the specifier drops
 * a script extension and the file its last one, or naming the directory of
 * an `index` file.
 */
function isNaming(resolved: string | undefined, file: string): boolean {
  if (resolved === undefined) return false;
  const target = resolved.replace(SCRIPT_EXTENSION, '');
  const stem = file.replace(/\.[^.]*$/, '');
  return stem === target || stem === `${target}/index`;
}

/**
 * Whether `after`, the edited file's new text, holds an import, re-export or
 * `require` statement `before` lacks that binds a name from `copyFile`: a
 * relative specifier, resolved against `editedFile`, that names it. A package
 * or aliased specifier is never evidence, and neither is a side-effect import
 * or an `export { … }` with no `from`.
 */
export function hasGainedImportFrom(
  before: string,
  after: string,
  editedFile: string,
  copyFile: string,
): boolean {
  const previous = importStatements(before);
  return importsOf(after).some(
    (statement) =>
      !previous.has(statement.text) &&
      statement.hasBindings &&
      isNaming(resolveSpecifier(editedFile, statement.specifier), copyFile),
  );
}

const TOP_LEVEL_DECLARATION =
  /^(?:export )?(?:async )?(?:function|const|let|class) ([\w$]+)/;

/**
 * The name declared by the nearest line at or above 1-based `line` that has
 * no indentation and declares a function, `const`, `let` or class.
 */
export function enclosingDeclaration(
  text: string,
  line: number,
): string | undefined {
  const lines = text.split('\n').slice(0, line).toReversed();
  for (const candidate of lines) {
    const match = TOP_LEVEL_DECLARATION.exec(candidate);
    if (match !== null) return match[1];
  }
  return undefined;
}

type SpanFate = 'deleted' | 'edited' | 'unchanged';

/**
 * Whether a hunk changes or inserts lines inside `span`. A pure insertion
 * goes after old line `oldStart`, so it is inside only between two of the
 * span's lines.
 */
function isHunkInside(span: CloneSpan, hunk: HunkPair): boolean {
  if (hunk.oldCount === 0) {
    return span.start <= hunk.oldStart && hunk.oldStart < span.end;
  }
  const oldEnd = hunk.oldStart + hunk.oldCount - 1;
  return hunk.oldStart <= span.end && span.start <= oldEnd;
}

/**
What the diff did to one instance's span.
*/
export function spanFate(change: InstanceChange): SpanFate {
  if (
    change.isFileDeleted ||
    mapSpan(change.span, change.hunks).lineCount === 0
  ) {
    return 'deleted';
  }
  return change.hunks.some((hunk) => isHunkInside(change.span, hunk))
    ? 'edited'
    : 'unchanged';
}

interface JudgedInstance {
  change: InstanceChange;
  fate: SpanFate;
  /**
  The span mapped into the current file.
  */
  span: CloneSpan;
}

function judge(change: InstanceChange): JudgedInstance {
  const placement = mapSpan(change.span, change.hunks);
  return {
    change,
    fate: spanFate(change),
    span: {
      file: change.span.file,
      start: placement.start,
      end: placement.start + placement.lineCount - 1,
    },
  };
}

/**
Whether two line ranges share a line of one file.
*/
export function isOverlapping(first: CloneSpan, second: CloneSpan): boolean {
  return (
    first.file === second.file &&
    first.start <= second.end &&
    second.start <= first.end
  );
}

/**
Two of the group's instances each overlap a different one of `spans`.
*/
function isGroupPresent(group: CloneGroup, spans: CloneSpan[]): boolean {
  const reaches = group.instances
    .map((instance) => spans.filter((span) => isOverlapping(instance, span)))
    .filter((reach) => reach.length > 0);
  return reaches.some((first, index) =>
    reaches
      .slice(index + 1)
      .some((second) => new Set([...first, ...second]).size > 1),
  );
}

function linesOf(text: string, start: number, count: number): string {
  return text
    .split('\n')
    .slice(start - 1, start - 1 + count)
    .join('\n');
}

/**
 * Whether the edited instance's new code newly names the declaration that
 * encloses `copy`, a span of the same file. Both files are masked whole
 * before the span's lines are taken, so a comment opened above the span
 * still hides what it covers.
 */
function isCallingEnclosing(edited: InstanceChange, copy: CloneSpan): boolean {
  const name = enclosingDeclaration(edited.before, copy.start);
  if (name === undefined) return false;
  const escaped = name.replaceAll('$', String.raw`\$`);
  const mention = new RegExp(String.raw`(?<![\w$])${escaped}(?![\w$])`);
  const placement = mapSpan(edited.span, edited.hunks);
  const original = edited.span;
  const after = maskNonCode(edited.after);
  const before = maskNonCode(edited.before);
  return (
    mention.test(linesOf(after, placement.start, placement.lineCount)) &&
    !mention.test(linesOf(before, original.start, spanLength(original)))
  );
}

/**
Whether the one edited instance now depends on the unchanged `copy`.
*/
function isDependingOn(edited: InstanceChange, copy: CloneSpan): boolean {
  if (copy.file === edited.span.file) return isCallingEnclosing(edited, copy);
  return hasGainedImportFrom(
    edited.before,
    edited.after,
    edited.span.file,
    copy.file,
  );
}

/**
 * With exactly one instance touched: it was deleted, or it was edited and
 * now depends on an unchanged copy.
 */
function isOneSidedResolved(
  only: JudgedInstance,
  judged: readonly JudgedInstance[],
): boolean {
  if (only.fate === 'deleted') return true;
  return judged
    .filter((instance) => instance.fate === 'unchanged')
    .some((instance) => isDependingOn(only.change, instance.change.span));
}

/**
 * The verdict on one recorded group, given what happened to each instance's
 * file and every group the current whole-tree report holds.
 */
export function judgeCloneGroup(
  changes: readonly InstanceChange[],
  current: readonly CloneGroup[],
): CloneVerdict {
  const judged = changes.map((change) => judge(change));
  const live = judged
    .filter((instance) => instance.fate !== 'deleted')
    .map((instance) => instance.span);
  const group = current.find((candidate) => isGroupPresent(candidate, live));
  if (group !== undefined) return { outcome: 'present', group };
  const [only, ...others] = judged.filter(
    (instance) => instance.fate !== 'unchanged',
  );
  if (only === undefined) return { outcome: 'untouched' };
  if (others.length > 0 || isOneSidedResolved(only, judged)) {
    return { outcome: 'resolved' };
  }
  return { outcome: 'reshaped', kept: live };
}
