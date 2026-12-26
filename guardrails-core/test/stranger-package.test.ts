/**
`guardrails` on npm is someone else's package (#468). A command that asks a
package runner for it downloads and runs that, and the check the agent meant
never runs.
*/
import { describe, expect, it } from 'vitest';

import { LAUNCHER } from '../src/launcher.js';
import {
  isStrangerPackageRun,
  STRANGER_PACKAGE_DENIAL,
} from '../src/stranger-package.js';

describe('isStrangerPackageRun', () => {
  it.each([
    'npx guardrails verify',
    'npx guardrails',
    'npx\tguardrails verify',
    'npx --no-install guardrails verify',
    'npx -y guardrails@latest verify',
    'npx guardrails@2.4.1',
    'npx -- guardrails verify',
    'npx --yes -- guardrails verify',
    'npx \\\n  guardrails lock -- npm test',
    'npm exec guardrails verify',
    'npm exec -- guardrails verify',
    'npm x guardrails',
    'pnpm dlx guardrails verify',
    'pnpx guardrails verify',
    'yarn dlx guardrails verify',
    'yarn dlx -q guardrails verify',
    'bunx guardrails verify',
    'bun x guardrails verify',
  ])('sees %j', (command) => {
    expect(isStrangerPackageRun(command)).toBe(true);
  });

  it.each([
    'npx -p guardrails gate',
    'npx -p  guardrails gate',
    'npx --package guardrails gate',
    'npx --package=guardrails@2 gate',
    'npx -p=guardrails gate',
    'npx -p typescript -p guardrails gate',
    'npm exec --package=guardrails -- gate',
  ])('sees the package an option names in %j', (command) => {
    expect(isStrangerPackageRun(command)).toBe(true);
  });

  it.each([
    'npx --loglevel error guardrails verify',
    'npx -w app guardrails verify',
    'npx --workspace app guardrails verify',
    'npx --prefix app guardrails verify',
    'npx --registry https://r.example guardrails verify',
    'npx --cache .c guardrails verify',
  ])('does not take an option value for the package in %j', (command) => {
    expect(isStrangerPackageRun(command)).toBe(true);
  });

  it.each([
    'cd app && npx guardrails verify',
    'echo a; npx guardrails verify',
    'echo x | npx guardrails audit',
    'echo $(npx guardrails report)',
    'CI=1 npx guardrails verify',
    'nice -n 15 npx guardrails verify',
    'nohup npx guardrails ship > ship.log 2>&1 &',
    'npx guardrails>out.log',
    'if npx guardrails verify; then echo ok; fi',
    'if ! npx guardrails verify; then echo red; fi',
    'for i in 1 2; do npx guardrails verify; done',
    'if true; then npx guardrails verify; else npx eslint .; fi',
    'npx eslint . && npx guardrails verify',
    "bash <<'EOF'\nnpx guardrails verify\nEOF",
  ])('sees it wherever a command starts: %j', (command) => {
    expect(isStrangerPackageRun(command)).toBe(true);
  });

  it.each([
    `${LAUNCHER} verify`,
    'npx guardrails-core verify',
    'npx guardrails-core@0.29.0 verify',
    'npx -p guardrails-core guardrails verify',
    'npx --package=guardrails-core guardrails verify',
    'npx @acme/guardrails verify',
    'npx ./guardrails verify',
    'npx eslint guardrails',
    'npx eslint -p guardrails',
    'npx -- eslint -p guardrails',
    'npx',
    'npx --version',
    'npx -p',
    'npm run guardrails',
    'npm install guardrails-core',
    'pnpm exec guardrails verify',
    'guardrails verify',
    'node ./node_modules/guardrails-core/dist/cli.mjs verify',
  ])('leaves %j alone', (command) => {
    expect(isStrangerPackageRun(command)).toBe(false);
  });

  it.each([
    'grep -rn "npx guardrails" docs',
    "rg 'a|npx guardrails verify'",
    'grep npx guardrails docs/adoption.md',
    'git commit -m "docs: stop saying npx guardrails verify"',
    'git commit -m "docs: names\n\nnpx guardrails verify is wrong"',
    'git commit -m "never \\`npx guardrails\\`; use the right name"',
    "git commit -F - <<'EOF'\nfix: x\n\nnpx guardrails verify\nEOF",
    'gh issue create --body "$(cat <<\'EOF\'\nnpx guardrails verify\nEOF\n)"',
    'echo ok # npx guardrails verify',
  ])('leaves a command that only quotes the name alone: %j', (command) => {
    expect(isStrangerPackageRun(command)).toBe(false);
  });

  it('answers a long run of options at once', () => {
    const started = performance.now();
    expect(isStrangerPackageRun(`npx ${'-p x '.repeat(5000)}`)).toBe(false);
    expect(isStrangerPackageRun(`${'nice -n 1 '.repeat(5000)}npx`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

it('the denial names the right command', () => {
  expect(STRANGER_PACKAGE_DENIAL).toBe(
    "guardrails: the npm package `guardrails` is someone else's, so this " +
      'would run their code and not the check you meant. This tool is ' +
      '`guardrails-core`: run `npx --no-install guardrails-core <command>`, ' +
      'with the same arguments.',
  );
});
