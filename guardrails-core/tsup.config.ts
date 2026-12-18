import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig } from 'tsup';

// Ships pure-Node ESM with .mjs extension so a target repo's hooks can invoke
// the CLI with a single cross-platform `node`/`guardrails` command — no bash,
// no loader. Entries are added here as modules are built (TDD).
export default defineConfig({
  // The stryker progress plugin is its own entry: stryker loads it by path
  // (`--appendPlugins`), so it must exist as a file in dist, not inside cli.
  entry: ['src/index.ts', 'src/cli.ts', 'src/stryker-progress-plugin.ts'],
  format: ['esm'],
  outExtension: () => ({ js: '.mjs' }),
  target: 'node24',
  // Node's browser WebSocket has no Unix socket option. Bundle the lazy
  // client with its license so installing the CLI requires no dependencies.
  noExternal: ['ws'],
  define: {
    'process.env.WS_NO_BUFFER_UTIL': 'true',
    'process.env.WS_NO_UTF_8_VALIDATE': 'true',
  },
  banner: {
    js: "import {createRequire as makeRequire} from 'node:module'; const require = makeRequire(import.meta.url);",
  },
  onSuccess: () => {
    const root = path.dirname(
      createRequire(import.meta.url).resolve('ws/package.json'),
    );
    copyFileSync(path.join(root, 'LICENSE'), 'dist/ws-LICENSE.txt');
    return Promise.resolve();
  },
  // Declarations come from `tsc -p tsconfig.build.json` in the `build` script,
  // not from here: tsup 8.5.1's dts pass could not parse TypeScript 6, and 9.0.0's
  // release notes do not say it can. Emitting one .d.ts per module rather than a bundle.
  dts: false,
  clean: true,
  sourcemap: true,
  shims: false,
});
