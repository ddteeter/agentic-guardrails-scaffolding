import { defineConfig } from 'vitest/config';

/**
 * The live Swift guard, `npm run test:swift-live` (the Swift pack design,
 * Owner decisions 18).
 * Its own suite because it needs macOS, Xcode and the pinned Swift tools,
 * which the default suite's Ubuntu CI job has none of; its files end in
 * `.live.ts`, which the default suite's include does not match. It fails,
 * never skips, without them. Run it on every Swift tool bump.
 */
export default defineConfig({
  test: {
    include: ['guardrails-core/test/swift-live/**/*.live.ts'],
    // One Swift build at a time: the scenarios share a machine with other
    // work, and SwiftPM builds are CPU-heavy.
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 60_000,
  },
});
