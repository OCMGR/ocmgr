import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../workspace-aliases.mjs';

// Explicit opt-in only: neither this name nor the .bench.ts file matches CI.
export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: {
    name: 'held-replay-manual',
    include: ['packages/events/test/held-replay.bench.ts'],
    globalSetup: ['packages/db/test/global-setup.ts'],
    maxWorkers: 1,
    testTimeout: 3_600_000,
    hookTimeout: 180_000,
  },
});
