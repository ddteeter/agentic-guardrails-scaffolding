/**
 * Diff-auditor (§2.3) — the deterministic backstop that closes the
 * suppression-escape hole. It scans the *added* lines of a unified diff (the
 * fixer's output, relative to a pre-fix snapshot) and rejects newly-introduced
 * suppressions, unsafe casts, and skipped/disabled tests.
 *
 * More reliable than trusting a weak-tier model not to add them: the fixer can
 * make `verify` green by weakening a test or silencing a checker, and only a
 * signature scan of the actual diff catches it.
 *
 * Pure over the diff text so the identical mechanism works at the Claude Code
 * stop-gate and the Copilot commit-gate.
 *
 * This is a single **cross-language** auditor, not a per-language one: because
 * it scans raw added diff lines for textual escape signatures, one signature
 * table covers both stacks — `eslint-disable`/ESLint inline rule config/
 * `@ts-*`/`as any`/`.skip`/`fallow-ignore` (TS) and
 * `@SuppressWarnings`/`@Disabled`/casts (Java). New stacks add signatures here;
 * they never need a separate auditor.
 *
 * Swift (GR-04) is still this one auditor, but not this one table. A Swift
 * line cannot be judged alone: its block comments nest and span lines, and
 * so do its strings. So a `.swift` file is read by the Swift lexer, which
 * carries its state from line to line, against the Swift rows in
 * `audit-swift.ts`; and a Swift tool's own config file is read by the rule
 * in `audit-tool-config.ts`. Which reader a file gets is decided by the file
 * alone (`hunkAuditor`), so no Swift row is ever tested against a `.ts` or
 * `.java` line and no row below against a `.swift` one.
 */

import {
  type SwiftAuditKind,
  swiftAuditKinds,
  swiftAuditor,
  xcconfigAuditor,
  xcodegenAuditor,
} from './audit-swift.js';
import { IMPORT_RULES_FILE, toolConfigAuditor } from './audit-tool-config.js';
import { unquoteGitPath } from './git-path.js';

export type AuditKind =
  | 'eslint-disable' // TS: eslint-disable[-next-line]
  | 'eslint-inline-config' // TS/JS: a block comment led by the eslint label
  | 'ts-suppress' // TS: @ts-ignore / @ts-expect-error / @ts-nocheck
  | 'cast-any' // TS: as any / as unknown as / <any>
  | 'suppress-warnings' // Java: @SuppressWarnings
  | 'disabled-test' // Java: @Disabled
  | 'skipped-test' // TS/JS: .skip / .only / xit / fit
  | 'mutation-suppress' // TS/JS: // Stryker disable | restore
  | 'analyzer-ignore' // TS/JS: // fallow-ignore[-next-line|-file]
  | SwiftAuditKind // Swift: see audit-swift.ts
  | 'tool-config-escape'; // Swift tool configs: see audit-tool-config.ts

export interface AuditFinding {
  file: string;
  /**
  1-indexed line in the new (post-fix) file.
  */
  line: number;
  kind: AuditKind;
  /**
  The offending added line, trimmed.
  */
  text: string;
}

/**
 * `directive` signatures (eslint-disable, @ts-*) are only real when they lead
 * a comment: a human writing them as *prose* about the token, or a machine
 * emitting them inside a string/regex, does not activate the directive.
 *
 * `code` signatures (casts, Java annotations, test-skip calls) are only real
 * when they appear in the *code* portion of a line: the same token inside a
 * string literal (a test fixture asserting on diff text) or a comment
 * (a doc-comment describing the pattern) is a mention, not a suppression.
 *
 * `block-directive` signatures are directives a tool reads only from a block
 * comment, so the same token leading a `//` comment is prose, not a directive.
 */
type SignatureClass = 'directive' | 'block-directive' | 'code';

interface Signature {
  kind: AuditKind;
  class: SignatureClass;
  pattern: RegExp;
}

const SIGNATURES: readonly Signature[] = [
  {
    kind: 'eslint-disable',
    class: 'directive',
    pattern: /^eslint-disable(?:-next-line|-line)?\b/,
  },
  // ESLint's inline rule config (#367): a BLOCK comment whose content leads
  // with the `eslint` label sets rules' severity and options for the WHOLE
  // file, wherever it sits -- off, warn, or options looser than the config's.
  // The pattern mirrors ESLint's own label match (lowercase letters, then
  // whitespace or the end), so the `-disable`, `-enable` and `-env` labels
  // fail at the hyphen and `eslintrc` at the `r`. Every rule-config comment is
  // flagged, not only one that weakens a rule: whether options loosen a rule
  // depends on the resolved config, which a diff line cannot show.
  //
  // `block-directive` because ESLint ignores this label in a line comment
  // (only `eslint-disable-line` and `-next-line` work there), and prose line
  // comments that start with the word are common.
  //
  // Known under-match: a block comment that opens on one line and puts the
  // label on the next is not seen. The single-line lexer reads that second
  // line as code; the cross-line lexer is the fix.
  {
    kind: 'eslint-inline-config',
    class: 'block-directive',
    pattern: /^eslint(?:\s|$)/,
  },
  {
    kind: 'ts-suppress',
    class: 'directive',
    pattern: /^@ts-(?:ignore|expect-error|nocheck)\b/,
  },
  {
    kind: 'cast-any',
    class: 'code',
    pattern: /\bas\s+any\b|\bas\s+unknown\s+as\b|<any>/,
  },
  { kind: 'suppress-warnings', class: 'code', pattern: /@SuppressWarnings\b/ },
  { kind: 'disabled-test', class: 'code', pattern: /@Disabled\b/ },
  // Focused/skipped tests, split across TWO entries of the same kind. The two
  // halves need genuinely different rules, and combining them tripped this
  // repo's own `sonarjs/regex-complexity` ceiling -- so the split is the honest
  // fix rather than raising the limit.
  //
  // `matchSignature` returns on the first match, so a line satisfying both
  // still produces exactly one `skipped-test` finding.
  //
  // HALF 1 -- the bare identifiers, which REQUIRE call syntax. This is the fix
  // for issue #43: `fit` was matched as a bare word, and `fit` is unusually
  // exposed -- it is `sharp`'s resize option (`{ fit: 'inside' }`), a CSS value
  // (`object-fit`), a common identifier, and an ordinary English verb. Each of
  // those read as a focused test and blocked a commit with no obvious cause and
  // no way past it but renaming an identifier the author does not own.
  // Reported from a real adoption, not hypothesised.
  //
  // Requiring a call costs no real detection: a focused test is always invoked.
  //
  // `.each` qualifies WITHOUT a following paren, and that is a lexer
  // constraint rather than laziness. `.each` has two calling conventions -- an
  // argument list (`fit.each([...])( ... )`) and a tagged template
  // (`xit.each\`table\`( ... )`) -- and in the second, the next character is a
  // backtick, which `lexLine` has already stripped with the rest of the
  // template span before any signature is tested. Demanding a paren would
  // therefore silently stop detecting the tagged-template form. `.each` on one
  // of these identifiers is unambiguous anyway: nothing else is spelled
  // `fit.each`.
  //
  // ACCEPTED COST, measured rather than assumed: requiring the call on the
  // SAME line trades the old over-match for a narrower under-match --
  // `fit\n  ('x', ...)` split across two lines no longer matches, where the
  // bare word did. Three things make that the right trade:
  //   1. It is not a new evasion class. Every multi-token code-class signature
  //      already behaves this way under the single-line lexer -- `it.skip`,
  //      `as any` and `as unknown as` all evade an identical split (verified).
  //      This moves `fit` from the single-token set into that existing set.
  //   2. Closing it would reintroduce #43. The only same-line rule that catches
  //      the split form is "identifier at end of code", and a prettier-
  //      formatted multi-line destructure puts a bare `fit,` on its own line --
  //      so the fix for the evasion is the bug it replaced.
  //   3. The over-match blocked ordinary code with no way past it; the
  //      under-match needs a line break normal formatting does not produce.
  // The real fix for both is the roadmapped cross-line lexer, which is the same
  // fix `LineLex`'s block-comment limitation is waiting on.
  // The lookbehind confines the match to a genuinely UNQUALIFIED identifier.
  // `\b` is satisfied by any non-word character, `.` included, so `model.fit(`
  // matched -- and `fit` is the conventional name for "train this model" right
  // across the JS ML ecosystem (TensorFlow.js, ml5, brain.js, scikit-learn
  // ports). That is #43's failure mode one dependency away, and the one shape
  // the call-syntax requirement above cannot catch by itself, since a member
  // call IS a call. `$` and `#` are excluded for the same reason: `$fit(` and
  // `this.#fit(` are somebody's function, not a focused test.
  {
    kind: 'skipped-test',
    class: 'code',
    pattern:
      /(?<![\w.$#])(?:x(?:it|describe|test)|f(?:it|describe))\s*(?:\(|\.each\b)/,
  },
  // HALF 2 -- the dotted forms, which do NOT require a call: `.skip` and
  // `.only` are distinctive enough on their own, and neither is an ordinary
  // English word or a library option name the way `fit` is.
  //
  // NO lookbehind here, deliberately, and it is not an oversight: Playwright's
  // focused test IS a member expression (`test.describe.only(...)`). The same
  // guard that makes HALF 1 safe would stop detecting it.
  //
  // One optional GROUPING MODIFIER may sit between the identifier and the
  // `.skip`/`.only` (issue #46). Playwright spells a focused serial group
  // `test.describe.serial.only(...)`; vitest has `it.concurrent.skip` and
  // `describe.sequential.only`; `it.failing.only` exists too. Requiring the
  // identifier IMMEDIATELY before `.skip`/`.only` missed every one of them --
  // an UNDER-match, which fails in the unsafe direction: a genuinely focused
  // test landed unflagged.
  //
  // The modifier list is CLOSED rather than `\w+`, and that is the whole
  // safety of this widening. `only` is an ordinary identifier, so an open
  // segment would match `config.retry.only` and reintroduce #43's failure mode
  // one level up. Adding a runner's modifier here is a deliberate act with a
  // test, not something the pattern does on its own.
  {
    kind: 'skipped-test',
    class: 'code',
    pattern:
      /\b(?:it|test|describe|context|suite)(?:\.(?:serial|parallel|concurrent|sequential|failing))?\.(?:skip|only)\b/,
  },
  // HALF 3 -- vitest/jest's conditional and placeholder modifiers (issue
  // #192): `skipIf(cond)`, `runIf(cond)`, and the placeholder that registers a
  // test with no body (the last alternative below). Each disables a test the
  // way `.skip` does, and HALF 2 cannot see them: `.skip\b` stops short of
  // `.skipIf` because `p` and `I` are both word characters.
  //
  // A third entry rather than a wider HALF 2, because the two halves need
  // different rules. `runIf` and the placeholder name are ordinary
  // identifiers (`config.runIf`, a to-do list's `options` field), so this half
  // REQUIRES call syntax, which `.skip`/`.only` do not -- every real use is a
  // call (`it.skipIf(c)(...)`, the placeholder with a title). And `context` is
  // left out of the anchor: only mocha spells a suite `context`, mocha has none
  // of these modifiers, and the same method on an app's `context` object is
  // ordinary code.
  //
  // The grouping modifiers are HALF 2's closed list minus Playwright's
  // `serial`/`parallel`, which carry none of these: vitest spells
  // `it.concurrent.skipIf(...)` and `describe.sequential.runIf(...)`.
  {
    kind: 'skipped-test',
    class: 'code',
    pattern:
      /\b(?:it|test|describe|suite)(?:\.(?:concurrent|sequential|failing))?\.(?:skipIf|runIf|todo)\s*\(/,
  },
  // stryker's mutation-suppression directives. `directive` class, so a mention
  // in prose ("we removed the Stryker disable comment") doesn't flag — only a
  // comment that LEADS with the directive does. `restore` is included because a
  // bare restore is meaningless without a matching disable: flagging both keeps
  // the pair reviewable as one sanctioned region.
  {
    kind: 'mutation-suppress',
    class: 'directive',
    pattern: /^Stryker\s+(?:disable|restore)\b/,
  },
  // fallow's per-issue ignore directives, which silence a
  // `fallow/code-duplication` finding rather than removing the duplication --
  // the same weakening class as the two directives above. Added with the
  // `dupes` analyzer: CLAUDE.md's "upgrading leveraged tools" review says an
  // analyzer's suppression syntax must be known HERE, or a fixer can quiet a
  // violation with a comment the auditor never sees. `directive` class, so a
  // mention in prose or a string is not a finding. The bare `fallow-ignore`
  // form is covered by the optional suffix group, and so are fallow 3.53's
  // clone ranges (`fallow-ignore-start` / `-end`): `\b` holds at the `-`.
  //
  // fallow 3.53 also reads `fallow-override-threshold-next-line
  // maxCognitive=40`, which raises the complexity ceilings for the function
  // below it -- a gate threshold raised by a comment, the same escape as
  // `fallow-ignore-next-line complexity`, so the same kind.
  {
    kind: 'analyzer-ignore',
    class: 'directive',
    pattern:
      /^fallow-(?:ignore(?:-next-line|-line|-file)?|override-threshold-next-line)\b/,
  },
];

/**
 * Every kind the signature table can actually produce, as a runtime witness of
 * the `AuditKind` union.
 *
 * Derived from `SIGNATURES` rather than restated, and that is the point: a kind
 * declared in the union but backed by no signature can never appear in a
 * finding, so a config granting an exemption for it would be granting nothing
 * while looking like a grant. Deriving here makes that impossible to express.
 *
 * A function rather than a module-level constant, following
 * `installableAnalyzerProviders` in verify/index.ts: top-level code runs at
 * import, before any mutant is switched on, so a mutation in the expression
 * below would be unkillable by construction and would read as a survivor no
 * test could address. The table is a handful of entries; there is nothing here
 * worth memoising.
 */
export function auditKinds(): ReadonlySet<AuditKind> {
  return new Set<AuditKind>([
    ...SIGNATURES.map((signature) => signature.kind),
    ...swiftAuditKinds(),
    TOOL_CONFIG_ESCAPE,
  ]);
}

/**
The one kind the tool-config rule reports; it has no signature to derive from.
*/
const TOOL_CONFIG_ESCAPE = 'tool-config-escape';

/**
 * Source extensions that can meaningfully contain a real suppression.
 * Extensible: add a new extension here as new stacks are onboarded.
 */
const AUDITABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.java',
]);

function isAuditableSourceFile(file: string): boolean {
  const dot = file.lastIndexOf('.');
  // Equivalent mutants: with this guard gone, `file.slice(-1)` is a single
  // character, which can never equal a multi-char extension like '.ts', so
  // behaviour is identical. Kept for legibility. Mutator-scoped so the rest of
  // the function stays mutated.
  // Stryker disable next-line BlockStatement,ConditionalExpression
  if (dot === -1) {
    return false;
  }
  return AUDITABLE_EXTENSIONS.has(file.slice(dot).toLowerCase());
}

/**
 * Result of lexing a single source line into comment vs. code spans.
 *
 * Limitation (accepted): this is a single-line lexer only. It does not track
 * `/* *\/`-style block comments that span multiple diff lines — a continuation
 * line of a multi-line block/JSDoc comment carries no comment marker, so it is
 * lexed as bare code. This cuts BOTH ways relative to a full lexer:
 *   - Directive-class signatures (`eslint-disable`, `@ts-*`) require a
 *     comment-content-leading token within a single comment on the same line,
 *     so a directive hidden in a multi-line comment body is missed —
 *     an UNDER-match (false negative).
 *   - Code-class signatures (the Java suppression annotations, unchecked
 *     casts, and test-skip calls) are matched against the code span, so a
 *     continuation line that merely MENTIONS such a token in prose (e.g.
 *     idiomatic Javadoc, the Phase-D Java target) is misclassified as code —
 *     an OVER-match (false positive) that blocks a turn on legitimate
 *     documentation. This comment must therefore avoid literal code-class
 *     token examples itself (see `scanTemplateLiteral` below). A full parser
 *     that tracks open-comment state across lines is the real fix (roadmapped).
 *
 * Regex literals ARE lexed (skipped, like strings), despite the task brief's
 * simplification note that assumed no code signature appears only inside a
 * regex. Dogfooding this auditor against its own diff falsified that
 * assumption: `audit.ts`'s own `SIGNATURES` table spells `as any`,
 * `@SuppressWarnings`, and `@Disabled` as regex *source* (e.g.
 * `pattern: /@Disabled\b/`), which — left unlexed — self-matches as a `code`
 * finding on every edit to this file. `findRegexEnd` uses the standard
 * "regex vs. divide" heuristic (a `/` starts a regex when the last
 * significant character in the code accumulated so far is an operator/
 * punctuator or the line is blank so far); this repo has no arithmetic
 * division idiom that would trip it, and a misclassification only causes
 * under-matching (skipping a bit more code as a "regex"), never
 * over-matching.
 *
 * Template literals (backtick strings) are NOT wholly opaque: literal text
 * is a string span like any other quote, but a `${...}` interpolation is
 * lexed as code (see `scanTemplateLiteral`/`scanInterpolation`) — a cast or
 * suppression hidden inside an interpolation is caught, while mention tokens
 * in the surrounding template-string prose are not.
 */
interface LineLex {
  /** Trimmed content of every `//` (at most one, since it consumes the rest of
   * the line) and single-line `/* *\/` comment on the line, in source order —
   * leading or trailing, regardless of what precedes it. Each entry is tested
   * against directive signatures independently (never concatenated), so a
   * directive must start a *single* comment's content, not just appear
   * somewhere across the line's comments. */
  commentContents: readonly string[];
  /** The subset of `commentContents` that came from block comments, in the
   * same order: what a `block-directive` signature is tested against. */
  blockCommentContents: readonly string[];
  /** The line with all string-literal and comment spans removed (the
   * remaining code characters are concatenated; position is not preserved). */
  code: string;
}

// Hand-written tokenizer region (isQuoteChar → skipRegexFlags). Mutation-dense
// in boundary/equivalent mutants with poor defect-catching ROI (151 survivors,
// 34% of this repo's total, in the piece-4 whole-graph dogfood run); its
// behavioral suppression-detection tests are the real coverage. The
// higher-level diff logic below (matchSignature/headerPath/auditDiff) stays
// mutated on purpose. See
// docs/superpowers/specs/2026-07-23-phase-c-stryker-design.md §7.
// Both directives below are registered in guardrails.config.json
// `sanctionedSuppressions` — the diff-auditor flags them otherwise.
// Stryker disable all
function isQuoteChar(ch: string): boolean {
  return ch === "'" || ch === '"';
}

interface BlockComment {
  /**
  Index just past the closing `*\/` (or end-of-line if unclosed).
  */
  end: number;
  /**
  Trimmed text between `/*` and `*\/`.
  */
  content: string;
}

/**
Parse a single-line `/* *\/` block comment starting at `index`.
*/
function scanBlockComment(text: string, index: number): BlockComment {
  const close = text.indexOf('*/', index + 2);
  const contentEnd = close === -1 ? text.length : close;
  const end = close === -1 ? text.length : close + 2;
  return { end, content: text.slice(index + 2, contentEnd).trim() };
}

/**
Lex one line into every comment's content (leading or trailing) and code-only text.
*/
function lexLine(text: string): LineLex {
  let code = '';
  const commentContents: string[] = [];
  const blockCommentContents: string[] = [];
  let index = 0;
  const length = text.length;

  while (index < length) {
    const ch = text.charAt(index);
    if (ch === '`' || isQuoteChar(ch)) {
      const span = consumeStringSpan(text, index, ch);
      code += span.code;
      index = span.end;
      continue;
    }
    if (text.startsWith('//', index)) {
      commentContents.push(text.slice(index + 2).trim());
      break;
    }
    if (text.startsWith('/*', index)) {
      const block = scanBlockComment(text, index);
      // Captured regardless of what precedes it on the line — a trailing
      // `foo(); /* eslint-disable */` is a real ESLint directive just as much
      // as a leading one.
      commentContents.push(block.content);
      blockCommentContents.push(block.content);
      index = block.end;
      continue;
    }
    if (ch === '/' && isRegexStart(code)) {
      index = findRegexEnd(text, index);
      continue;
    }
    code += ch;
    index += 1;
  }

  return { commentContents, blockCommentContents, code };
}

/**
 * Consume a string-like span — `'`, `"`, or a template literal — starting at
 * `index` (the quote/backtick char). A plain quote contributes no code (it's
 * opaque, like the rest of the lexer's string handling); a template literal
 * may contribute CODE text recovered from its `${...}` interpolations (see
 * `scanTemplateLiteral`). Kept as one dispatch point so `lexLine`'s loop has
 * a single branch for all string-like spans, not one per quote kind.
 */
function consumeStringSpan(
  text: string,
  index: number,
  ch: string,
): { end: number; code: string } {
  if (ch === '`') {
    return scanTemplateLiteral(text, index);
  }
  return { end: findStringEnd(text, index, ch), code: '' };
}

/**
Find the index just past a string literal starting at `start` (the quote char).
*/
function findStringEnd(text: string, start: number, quote: string): number {
  let index = start + 1;
  const length = text.length;
  while (index < length) {
    if (text.charAt(index) === '\\') {
      index += 2;
      continue;
    }
    if (text.charAt(index) === quote) {
      return index + 1;
    }
    index += 1;
  }
  return length;
}

/**
 * Find the index just past a template literal starting at `start` (the
 * backtick), extracting the CODE text of any `${...}` interpolations along
 * the way. Literal text between interpolations is a string span (like other
 * quotes) and is excluded from the returned `code` — a mention hidden in the
 * literal text of a template string still resolves as a mention, while a
 * real cast or suppression hidden inside an interpolation is now visible to
 * `matchSignature`.
 *
 * (Deliberately not spelling out a live `${...}` + signature example inline
 * here: a continuation line of a multi-line `/** *\/` comment like this one is
 * NOT recognized as a comment by the single-line lexer above — see the
 * class doc's multi-line-block-comment limitation — so a literal example
 * would self-flag as a `code`-class finding on every future edit to this
 * doc comment. Dogfooding this fix against its own diff caught exactly that.)
 */
function scanTemplateLiteral(
  text: string,
  start: number,
): { end: number; code: string } {
  let index = start + 1;
  const length = text.length;
  let code = '';

  while (index < length) {
    const ch = text.charAt(index);
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '`') {
      return { end: index + 1, code };
    }
    if (ch === '$' && text.charAt(index + 1) === '{') {
      const interpolation = scanInterpolation(text, index + 1);
      code += interpolation.code;
      index = interpolation.end;
      continue;
    }
    index += 1;
  }
  return { end: length, code };
}

/**
 * Find the index just past a `${...}` interpolation's matching closing `}`,
 * given `braceIndex` (the index of the opening `{`). Returns the interpolation
 * span's code text, with its own nested string-literal spans excluded (a
 * signature token quoted as a string *inside* the interpolation is not code)
 * and brace depth tracked (an object-literal expression inside the
 * interpolation still resolves the interpolation's true end, rather than
 * closing early on the object literal's own `}`).
 *
 * (Deliberately not spelling out a live example inline — see
 * `scanTemplateLiteral`'s doc comment above for why: this line is a
 * continuation of a multi-line comment, not lexed as a comment itself.)
 *
 * Limitation (accepted): a template literal nested *inside* an interpolation
 * (`` `${`nested ${y}`}` ``) is skipped as an opaque string span (its own
 * `${...}` is not recursively lexed as code) rather than fully resolved —
 * matches the multi-line block-comment limitation above in spirit: this only
 * under-matches (never over-matches) relative to a full lexer.
 */
function scanInterpolation(
  text: string,
  braceIndex: number,
): { end: number; code: string } {
  let index = braceIndex + 1;
  const length = text.length;
  let depth = 1;
  let code = '';

  while (index < length) {
    const ch = text.charAt(index);
    if (ch === '`' || isQuoteChar(ch)) {
      index = findStringEnd(text, index, ch);
      continue;
    }
    if (ch === '{') {
      depth += 1;
      code += ch;
      index += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { end: index + 1, code };
      }
      code += ch;
      index += 1;
      continue;
    }
    code += ch;
    index += 1;
  }
  return { end: length, code };
}

/**
Punctuators after which a `/` starts a regex literal, not a division.
*/
const REGEX_PRECEDING_PUNCTUATORS = new Set('([{,;:=!&|?+-*%^~<>');

/**
True when a `/` at the end of `precedingCode` would start a regex literal.
*/
function isRegexStart(precedingCode: string): boolean {
  const trimmed = precedingCode.trimEnd();
  if (trimmed === '') {
    return true;
  }
  if (/\breturn$/.test(trimmed)) {
    return true;
  }
  return REGEX_PRECEDING_PUNCTUATORS.has(trimmed.at(-1) ?? '');
}

/**
Find the index just past a regex literal (including flags) starting at `start` (the `/`).
*/
function findRegexEnd(text: string, start: number): number {
  let index = start + 1;
  const length = text.length;
  let isInCharClass = false;
  while (index < length) {
    const ch = text.charAt(index);
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '[') {
      isInCharClass = true;
    } else if (ch === ']') {
      isInCharClass = false;
    } else if (ch === '/' && !isInCharClass) {
      return skipRegexFlags(text, index + 1);
    }
    index += 1;
  }
  return length;
}

/**
Advance past trailing regex flags (`g`, `i`, `m`, …) after the closing `/`.
*/
function skipRegexFlags(text: string, start: number): number {
  let index = start;
  while (index < text.length && /[a-z]/i.test(text.charAt(index))) {
    index += 1;
  }
  return index;
}

// Stryker restore all

function matchSignature(text: string): AuditKind | undefined {
  const lex = lexLine(text);
  // What each class of signature is tested against: every comment's content,
  // only the block comments' content, or the code-only text.
  const subjects: Readonly<Record<SignatureClass, readonly string[]>> = {
    directive: lex.commentContents,
    'block-directive': lex.blockCommentContents,
    code: [lex.code],
  };
  return SIGNATURES.find((signature) =>
    subjects[signature.class].some((subject) =>
      signature.pattern.test(subject),
    ),
  )?.kind;
}

/**
What the auditor may be told beyond the diff itself. All of it is optional.
*/
export interface AuditOptions {
  /**
   * Repo-relative reader for a file as it stands AFTER the change. A hunk can
   * begin inside a multi-line Swift comment or string, or under a YAML key,
   * and the diff alone cannot say so; with the file, the lines above the hunk
   * settle it. Without it (or when it answers nothing) such a hunk is read
   * as if it began in code: an over-match rather than a miss.
   */
  readSource?: ((file: string) => string | undefined) | undefined;
  /**
   * The `debugTargets` of the repository's Swift stacks: `#if DEBUG` is not
   * an escape in a file under one of them.
   */
  debugTargets?: readonly string[] | undefined;
  /**
   * The files the repository's Swift stacks name as their import rules
   * (`importRules`), repo-relative: each is held like the default
   * `guardrails-imports.json`, which is known by its name.
   */
  importRules?: readonly string[] | undefined;
  /**
   * The files the repository's Swift stacks' duplication scan reads jscpd's
   * config from (`jscpdConfigFilesOf`). Absent, a caller that does not know
   * the stacks: each is then known by its name.
   */
  jscpdConfigs?: readonly string[] | undefined;
}

/**
 * One file's reader for the lines of one hunk, fed every post-change line in
 * order and answering the kind of escape each holds. Only an added line's
 * answer is a finding; a context line is fed all the same, because a reader
 * that carries state (Swift's, a YAML file's) has to see it.
 */
interface LineAuditor {
  line(text: string): AuditKind | undefined;
}

/**
The JavaScript, TypeScript and Java reader: each line stands alone.
*/
const SOURCE_LINES: LineAuditor = { line: matchSignature };

/**
 * The reader for a hunk of `file` that starts at `firstLine`. The file
 * alone decides which: a Swift tool's config, an XcodeGen project file, Swift
 * source, the languages the signature table covers, or none at all for a
 * file with nothing to audit.
 */
function hunkAuditor(
  file: string,
  firstLine: number,
  options: AuditOptions,
): LineAuditor | undefined {
  // Asked for only by a reader that needs it, so a TypeScript hunk never
  // costs a file read.
  const above = (): string[] | undefined =>
    options
      .readSource?.(file)
      ?.split('\n')
      .slice(0, firstLine - 1);
  // A rules file a stack points at is read under the name the rule for
  // such a file goes by.
  const isImportRules = options.importRules?.includes(file) === true;
  const toolConfig = toolConfigAuditor(
    isImportRules ? IMPORT_RULES_FILE : file,
    above,
    () => options.readSource?.(file),
    { jscpdConfigs: options.jscpdConfigs },
  );
  if (toolConfig !== undefined) {
    return {
      line: (text) => (toolConfig.line(text) ? TOOL_CONFIG_ESCAPE : undefined),
    };
  }
  if (file === 'project.yml' || file.endsWith('/project.yml')) {
    return xcodegenAuditor();
  }
  if (file.toLowerCase().endsWith('.xcconfig')) {
    return xcconfigAuditor();
  }
  if (file.toLowerCase().endsWith('.swift')) {
    return swiftAuditor(file, {
      above: above(),
      debugTargets: options.debugTargets,
    });
  }
  return isAuditableSourceFile(file) ? SOURCE_LINES : undefined;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * The `b/path` (or `a/path`) target of a `+++`/`---` header, prefix stripped.
 * git quotes the whole field, prefix included, when the name needs it
 * (`+++ "b/Caf\303\251.swift"`), so the quoting is undone first: read
 * literally the name ends in a quote, and no reader takes the file.
 */
function headerPath(line: string): string {
  return unquoteGitPath(line.slice(4).trim()).replace(/^[ab]\//, '');
}

/**
Scan the added lines of a unified diff for gate-cheating signatures.
*/
export function auditDiff(
  diffText: string,
  options: AuditOptions = {},
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  let file = '';
  let newLine = 0;
  let auditor: LineAuditor | undefined;

  for (const raw of diffText.split('\n')) {
    // `--- ` and `diff --git` headers carry no added content. Checked first
    // (mutually exclusive with the `+++ ` case, so the order is behaviour-
    // preserving) to give the directive below a statement to attach to —
    // stryker only honours `disable next-line` on a statement-LEADING comment.
    // Equivalent mutants: skipping this branch only changes `newLine` BEFORE
    // the next `@@`, and a hunk header unconditionally resets `newLine`, so no
    // well-formed git diff can observe the difference (`BlockStatement` too:
    // dropping the `continue` falls through to branches that all no-op here).
    // Stryker disable next-line MethodExpression,ConditionalExpression,LogicalOperator,BlockStatement
    if (raw.startsWith('--- ') || raw.startsWith('diff --git')) {
      continue;
    }
    if (raw.startsWith('+++ ')) {
      file = headerPath(raw);
    } else if (HUNK_HEADER.test(raw)) {
      // Equivalent mutant: the `HUNK_HEADER.test(raw)` branch condition above
      // guarantees `exec` matches, so `?.` can never short-circuit. It cannot be
      // removed either — `exec` is typed `RegExpExecArray | null`, so indexing
      // without it fails typecheck.
      // Stryker disable next-line OptionalChaining
      newLine = Number(HUNK_HEADER.exec(raw)?.[1]);
      // A reader per hunk: what it knows of the lines above starts over.
      auditor = hunkAuditor(file, newLine, options);
    } else if (!raw.startsWith('-')) {
      // An added line, a context line (leading space) or a blank separator:
      // each is a line of the post-change file, so each is shown to the
      // reader and advances the counter. Only an added line can be a finding.
      // A removed (`-`) line is neither read nor counted.
      const text = raw.slice(1);
      const kind = auditor?.line(text);
      if (kind && raw.startsWith('+')) {
        findings.push({ file, line: newLine, kind, text: text.trim() });
      }
      newLine += 1;
    }
  }

  return findings;
}

/** Stable identity of a suppression: file + kind + exact trimmed text. Shared
 *  with the gate's budget map and the count drift-guard so all three agree on
 *  what "the same suppression" means. */
export function findingKey(finding: AuditFinding): string {
  return `${finding.file}|${finding.kind}|${finding.text}`;
}

/**
 * Audit a WHOLE FILE rather than a diff, by presenting it as an all-additions
 * hunk. Reusing `auditDiff` is the point: the lexer state (strings, regex,
 * template literals, block comments) and the signature table are the same ones
 * the gate enforces with, so a count taken here cannot drift from the count the
 * gate would produce. Line numbers are 1-indexed as usual.
 */
export function auditSource(
  file: string,
  source: string,
  options: AuditOptions = {},
): AuditFinding[] {
  const lines = source.split('\n');
  return auditDiff(
    [
      `+++ b/${file}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
    ].join('\n'),
    options,
  );
}
