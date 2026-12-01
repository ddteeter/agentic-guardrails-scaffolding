/**
 * The entry the `classify` job runs, run the way the job runs it: plain
 * `node` on the TypeScript file, with nothing installed and no loader. Node
 * strips the types itself, so this fails if the script (or anything it
 * imports) uses syntax type stripping does not erase.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { describe, expect, it } from 'vitest';

describe('node scripts/dependabot-classify.ts', () => {
  it('runs under plain node and holds a PR it cannot read', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'classify-entry-'));
    const output = path.join(directory, 'output');
    try {
      // No ECOSYSTEM: the script must answer "held" before any request.
      const run = spawnSync(
        process.execPath,
        [path.join(import.meta.dirname, 'dependabot-classify.ts')],
        { encoding: 'utf8', env: { GITHUB_OUTPUT: output } },
      );
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(
        'May merge itself: false\n- held: not read: Error: ECOSYSTEM is not set\n',
      );
      expect(readFileSync(output, 'utf8')).toMatch(/\nmerge=false\n$/u);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
