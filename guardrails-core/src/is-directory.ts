import { statSync } from 'node:fs';

/**
Is this path a directory that exists?

`throwIfNoEntry: false` rather than a try/catch: a missing path answers
`undefined` instead of throwing, so the "not there" and "not a directory"
cases fall out of one expression. A catch here would carry an unkillable
mutant — emptying it reaches the implicit `undefined` return, which is
falsy exactly like the `false` it would have returned — and this is a
guard, so it should not need a suppression to prove it works.
*/
export function isDirectory(candidate: string): boolean {
  return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
}
