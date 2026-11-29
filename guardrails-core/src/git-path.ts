/**
 * A file name as git prints it, read back to the name itself.
 *
 * git prints a name inside double quotes, C-style, when it holds a quote, a
 * backslash or a control character, and (under `core.quotePath`, on by
 * default) any byte above 0x7f: `Sources/Core/Café.swift` comes out as
 * `"Sources/Core/Caf\303\251.swift"`. Read literally, that name ends in a
 * quote, is no kind of source file to any pack, and names nothing on disk,
 * so the file was linted, tested, mutated and audited by nothing.
 *
 * Decoding here, rather than asking git not to quote (`-z`, or
 * `-c core.quotePath=false`), covers every list and every diff header the
 * same way, and the names `core.quotePath` leaves quoted as well.
 */

import { Buffer } from 'node:buffer';

/**
The control characters git names by letter (`quote.c`), as bytes.
*/
const NAMED_BYTES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
};

/**
One piece of a quoted name: a byte in octal, an escaped character, or a
character written plainly. One code point at a time (`u`), not a run: the
bytes come out the same either way, and a run's `+` would be a mutant no
input can tell apart.
*/
const PIECE = /\\([0-7]{3})|\\(.)|([^\\])/gu;

function escapedBytes(character: string): Buffer {
  const named = NAMED_BYTES[character];
  // A quote, a backslash, or anything else after a backslash is itself.
  return named === undefined ? Buffer.from(character) : Buffer.from([named]);
}

function pieceBytes(piece: RegExpMatchArray): Buffer {
  const [whole, octal, escaped] = piece;
  if (octal !== undefined) {
    return Buffer.from([Number.parseInt(octal, 8)]);
  }
  // Neither group matched: the piece is a character written plainly.
  return escaped === undefined ? Buffer.from(whole) : escapedBytes(escaped);
}

/**
 * `text` with git's quoting undone, or `text` itself when git did not quote
 * it. The octal escapes are bytes of UTF-8, so they are gathered before any
 * is decoded.
 */
export function unquoteGitPath(text: string): string {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) {
    return text;
  }
  const pieces = text
    .slice(1, -1)
    .matchAll(PIECE)
    .map((piece) => pieceBytes(piece));
  return Buffer.concat(pieces.toArray()).toString();
}
