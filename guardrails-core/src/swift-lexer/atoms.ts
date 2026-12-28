import type { SwiftTokenKind } from './tokens.js';

/**
A token that opens and closes at one place: lexing it never changes what the
lexer is inside of.
*/
export interface Atom {
  readonly kind: SwiftTokenKind;
  readonly text: string;
}

interface AtomRule {
  readonly kind: SwiftTokenKind;
  readonly pattern: RegExp;
}

/**
Run `pattern` (which must be sticky) at exactly `index`.

Every pattern in this module is built by a function, per call: a sticky
`RegExp` carries `lastIndex`, and a shared one would be shared state.
*/
export function matchAt(
  pattern: RegExp,
  text: string,
  index: number,
): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}

/**
A bare `/.../` regex literal that closes on its line: a regex never spans
lines, so the `/` of `reduce(1, /)` hides nothing. A `\` escapes the next
character and a `[...]` class may hold a `/`. It cannot start with
whitespace, so a spaced division stays a division.
*/
function bareRegexPattern(): RegExp {
  return /\/(?=\S)(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])*\//y;
}

/**
The characters of an operator that may stand before a regex literal.
*/
const PREFIX_OPERATOR_CHARACTERS = '-=+!*%<>&|^~?';

/**
True when a `/` at `index` is where Swift looks for a regex literal: it
is not bound on its left. Either whitespace, the start of the line or an
opening `(`, `[`, `{`, `,`, `;`, `:` is directly before it, or a run of
operator characters is, with one of those before the run (a prefix
operator, as in `!/x/`).

Measured with Swift 6.3.3: which token came before does not matter. A
regex after `in`, `case` or `try` is one, and so is a `/x/` after an
operand and a space, where the code then does not compile. A `/` directly
after its operand (`x!/2/y`, `a/b/c`) is an operator.
*/
function isUnboundOnLeft(text: string, index: number): boolean {
  let at = index;
  while (at > 0 && PREFIX_OPERATOR_CHARACTERS.includes(text.charAt(at - 1))) {
    at -= 1;
  }
  return at === 0 || /[\s([{,;:]/.test(text.charAt(at - 1));
}

/**
The body of a regex with each escape and each `[...]` class, whose
characters are not its syntax, replaced by a `_`. A class ends at its
first `]` that is not escaped.
*/
function withoutOpaqueParts(body: string): string {
  let visible = '';
  let isEscaped = false;
  let isInClass = false;
  for (const character of body) {
    if (isEscaped) {
      isEscaped = false;
    } else if (character === '\\') {
      isEscaped = true;
      visible += isInClass ? '' : '_';
    } else if (isInClass) {
      isInClass = character !== ']';
    } else if (character === '[') {
      isInClass = true;
      visible += '_';
    } else {
      visible += character;
    }
  }
  return visible;
}

/**
Swift's two further tests of a `/.../`, both measured: it does not end in
a space or a tab, and no `)` in it closes a parenthesis opened before it,
which is what keeps `f(1, /) + g(2, /)` two operators. An escape and a
class are opaque to both.
*/
function hasRegexShape(literal: string): boolean {
  const body = withoutOpaqueParts(literal.slice(1, -1));
  if (body.endsWith(' ') || body.endsWith('\t')) {
    return false;
  }
  let open = 0;
  for (const character of body) {
    if (character === '(') {
      open += 1;
    } else if (character === ')') {
      open -= 1;
      if (open < 0) {
        return false;
      }
    }
  }
  return true;
}

/**
True when a bare regex literal starts at `index`. The `/` is asked for first:
what is on the left of anything else does not matter, and looking there from
each mark of a long `x????` would read the whole run again.
*/
function isBareRegexAt(text: string, index: number): boolean {
  if (text.charAt(index) !== '/' || !isUnboundOnLeft(text, index)) {
    return false;
  }
  const literal = matchAt(bareRegexPattern(), text, index);
  return literal !== undefined && hasRegexShape(literal);
}

/**
An extended `#/.../#` regex literal on one line, with any number of hashes:
it ends at a `/` followed by as many hashes as opened it, or at the end of
the line. (One whose opener ends its line is multi-line: `line.ts`.)
*/
function extendedRegexPattern(): RegExp {
  return /(#+)\/.*?(?:\/\1|$)/y;
}

/**
A decimal literal, or a binary or octal one: digits and letters, an optional
fraction, and a sign only directly after the `e` of an exponent.
*/
function decimalPattern(): RegExp {
  return /\d\w*(?:\.\d\w*)?(?:(?<=[eE])[-+]\d\w*)?/y;
}

/**
A `!` or `?` that follows its operand with no whitespace is one token on its
own, whatever operator characters come next. The exception is `!` before `=`:
that stays with the `!=` or `!==` it starts.

"Follows its operand" is Swift's own left-bound test: something other than
whitespace or an opening `(`, `[`, `{`, `,`, `;`, `:` is directly before it.
*/
function postfixPattern(): RegExp {
  return /(?<=[^\s([{,;:])(?:\?|!(?!=))/y;
}

/**
Maximal munch over operator characters, with two Swift limits: `//` and `/*`
start a comment even mid-operator, and a `>` that `!` or `?` follows ends the
operator, so the `>` closing a generic argument list leaves the optional mark
after it as its own token. That `>` is then the lone `>` of the rule after
this one.
*/
function operatorPattern(): RegExp {
  return /(?:[-=+!*%<&|^~?]|\/(?![/*])|>(?![!?]))+/y;
}

/**
An operator, cut before a `/` in it that starts a regex literal: the
operator characters before a regex are a prefix operator of their own
(`!/x/`), which maximal munch would otherwise run into the regex.
*/
function operatorBeforeRegex(
  text: string,
  index: number,
  operator: string,
): string {
  const slash = /(?<=.)\//.exec(operator);
  return slash !== null && isBareRegexAt(text, index + slash.index)
    ? operator.slice(0, slash.index)
    : operator;
}

/**
The rules, in the order they are tried.

- `//` comes before the bare regex, which would read it as an empty one.
- A backtick identifier is one token to its closing backtick, spaces and all.
- A hexadecimal literal comes before the decimal one and takes no exponent
  sign: `e` is a hexadecimal digit, so `0xFE-1` is a subtraction.
- Numbers come before the identifier, whose characters include digits. An
  identifier character is a word character, `$`, or anything outside ASCII.
- Only an operator that starts with a dot may contain dots.
*/
function atomRules(canStartRegex: boolean): readonly AtomRule[] {
  const bareRegex: readonly AtomRule[] = canStartRegex
    ? [{ kind: 'regex', pattern: bareRegexPattern() }]
    : [];
  return [
    { kind: 'comment', pattern: /\/\/.*/y },
    ...bareRegex,
    { kind: 'regex', pattern: extendedRegexPattern() },
    { kind: 'identifier', pattern: /`[^`]*`?/y },
    { kind: 'number', pattern: /0[xX]\w*/y },
    { kind: 'number', pattern: decimalPattern() },
    { kind: 'identifier', pattern: /[\w$\u{80}-\u{10FFFF}]+/uy },
    { kind: 'operator', pattern: postfixPattern() },
    { kind: 'operator', pattern: /\.[-=+!*%<>&|^~?.]+/y },
    { kind: 'operator', pattern: operatorPattern() },
    { kind: 'operator', pattern: />/y },
  ];
}

/**
The atom that starts at `index`: the first rule that matches there, or the
single character as punctuation.
*/
export function lexAtom(text: string, index: number): Atom {
  const rules = atomRules(isBareRegexAt(text, index));
  for (const { kind, pattern } of rules) {
    const matched = matchAt(pattern, text, index);
    if (matched !== undefined) {
      return kind === 'operator'
        ? { kind, text: operatorBeforeRegex(text, index, matched) }
        : { kind, text: matched };
    }
  }
  return { kind: 'punctuation', text: text.charAt(index) };
}
