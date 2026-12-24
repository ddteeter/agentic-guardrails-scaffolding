import { defineConfig } from 'tsup';

// Ships pure-Node ESM with .mjs extension so a target repo's hooks can invoke
// the CLI with a single cross-platform `node`/`guardrails` command — no bash,
// no loader. Entries are added here as modules are built (TDD).
export default defineConfig({
  // The stryker progress plugin is its own entry: stryker loads it by path
  // (`--appendPlugins`), so it must exist as a file in dist, not inside cli.
  // Explicit output names keep the existing bins at the root of dist/.
  entry: {
    antigravity: 'antigravity.mts',
    'fixer-mcp': 'fixer-mcp.mts',
    index: 'src/index.ts',
    cli: 'src/cli.ts',
    'stryker-progress-plugin': 'src/stryker-progress-plugin.ts',
  },
  format: ['esm'],
  outExtension: () => ({ js: '.mjs' }),
  target: 'node24',
  // Declarations come from `tsc -p tsconfig.build.json` in the `build` script,
  // not from here: tsup 8.5.1's dts pass could not parse TypeScript 6, and 9.0.0's
  // release notes do not say it can. Emitting one .d.ts per module rather than a bundle.
  dts: false,
  clean: true,
  sourcemap: true,
  shims: false,
});
