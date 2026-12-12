import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Test against core's source so the harness never depends on a stale build.
      '@ocmgr/core': fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: '@ocmgr/fixtures',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // The matcher gate runs 20k humans at three noise levels in one file, all
    // three inside one `beforeAll` so the ratchet and the baseline drift check
    // read the same reports.
    testTimeout: 180_000,
    hookTimeout: 600_000,
  },
});
