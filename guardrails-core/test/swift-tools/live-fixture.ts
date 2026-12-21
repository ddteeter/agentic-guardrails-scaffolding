/**
What the live Swift suites share about a fixture on disk and the built CLI
they start.
*/

import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';

/**
The CLI `npm run build` writes, which a live case starts as its own process.
*/
export const BUILT_CLI = path.resolve(
  import.meta.dirname,
  '../../dist/cli.mjs',
);

/**
A directory for the tests of the enclosing `describe`: made by `make`
before them, removed after. The function it returns says where.
*/
export function onDisk(make: () => string): () => string {
  let directory = '';
  beforeAll(() => {
    directory = make();
  });
  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return () => directory;
}

/**
The enclosing `describe`'s first test: the built CLI is there to start.
*/
export function itHasTheBuiltCli(): void {
  it('has a built CLI to start (run `npm run build` first)', () => {
    expect(existsSync(BUILT_CLI)).toBe(true);
  });
}
