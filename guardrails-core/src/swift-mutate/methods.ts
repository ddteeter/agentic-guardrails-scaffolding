import { isOperandChain } from './chains.js';
import { textAt, type SwiftDocument } from './document.js';
import {
  isAttached,
  replaceToken,
  replaceTokens,
  replaceUpTo,
  type Mutator,
} from './syntax.js';

/**
True when the name at `index` is called: its `(` directly after it.
*/
function isCalled(document: SwiftDocument, index: number): boolean {
  return isAttached(document, index + 1) && textAt(document, index + 1) === '(';
}

/**
True when the name at `index` is a member: a `.` before it.
*/
function isMember(document: SwiftDocument, index: number): boolean {
  return textAt(document, index - 1) === '.';
}

/**
The name swapped for `replacement` wherever `isSwappable` holds for it.
*/
function swapWhere(
  replacement: string,
  isSwappable: (document: SwiftDocument, index: number) => boolean,
): Mutator {
  return (document, index, token) =>
    isSwappable(document, index) ? [replaceToken(token, replacement)] : [];
}

/**
Where `min` and `max` swap, as a method or as the free function: wherever the
name is called and not being declared.
*/
function isCallSite(document: SwiftDocument, index: number): boolean {
  return (
    isCalled(document, index) &&
    !['func', 'case'].includes(textAt(document, index - 1))
  );
}

/**
Where `first` and `last` swap, as properties of something: the name must end
a postfix chain that has a base, since a bare `.first` may be an enum case
with no `.last` beside it. Followed by `(` or `{` it is `first(where:)`,
another method.
*/
function isPropertySite(document: SwiftDocument, index: number): boolean {
  return (
    isMember(document, index) &&
    isOperandChain(document, index) &&
    !['(', '{'].includes(textAt(document, index + 1))
  );
}

/**
Where `prefix(n)` and `suffix(n)` swap. A labelled argument (`prefix(while:)`,
`suffix(from:)`) has no counterpart on the other side.
*/
function isSliceSite(document: SwiftDocument, index: number): boolean {
  return (
    isMember(document, index) &&
    isCalled(document, index) &&
    textAt(document, index + 3) !== ':'
  );
}

/**
A member predicate method swapped for `replacement`: with a trailing closure
only the name changes, and the call form is left to `callForm`.
*/
function swapPredicate(replacement: string, callForm: Mutator): Mutator {
  return (document, index, token) => {
    if (!isMember(document, index)) {
      return [];
    }
    if (textAt(document, index + 1) === '{') {
      return [replaceToken(token, replacement)];
    }
    return callForm(document, index, token);
  };
}

/**
`.allSatisfy(p)` to `.contains(where: p)`; with a trailing closure
(`swapPredicate`), `.allSatisfy { ... }` to `.contains { ... }`.
*/
const allSatisfyCall: Mutator = (document, index, token) =>
  document.tokens
    .slice(index + 1, index + 2)
    .filter(() => isCalled(document, index))
    .map((paren) => replaceTokens(token, paren, 'contains(where: '));

/**
`.contains(where: p)` to `.allSatisfy(p)`; with a trailing closure
(`swapPredicate`), `.contains { ... }` to `.allSatisfy { ... }`. Never
`.contains(x)`, which asks about an element.
*/
const containsCall: Mutator = (document, index, token) => {
  const isPredicateCall =
    isCalled(document, index) &&
    textAt(document, index + 2) === 'where' &&
    textAt(document, index + 3) === ':';
  return document.tokens
    .slice(index + 4, index + 5)
    .filter((argument) => isPredicateCall && argument.line === token.line)
    .map((argument) => replaceUpTo(token, argument, 'allSatisfy('));
};

function swaps(): Map<string, Mutator> {
  return new Map([
    ['min', swapWhere('max', isCallSite)],
    ['max', swapWhere('min', isCallSite)],
    ['first', swapWhere('last', isPropertySite)],
    ['last', swapWhere('first', isPropertySite)],
    ['prefix', swapWhere('suffix', isSliceSite)],
    ['suffix', swapWhere('prefix', isSliceSite)],
    ['allSatisfy', swapPredicate('contains', allSatisfyCall)],
    ['contains', swapPredicate('allSatisfy', containsCall)],
  ]);
}

/**
A method swapped for its opposite.
*/
export const methodSwap: Mutator = (document, index, token) =>
  swaps().get(token.text)?.(document, index, token) ?? [];
