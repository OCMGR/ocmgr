import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../workspace-aliases.mjs';

// Explicit opt-in only: neither this name nor the .bench.ts file matches CI.
export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: {
    name: 'publish-throughput-manual',
    include: ['packages/events/test/publish-throughput.bench.ts'],
    globalSetup: ['packages/db/test/global-setup.ts'],
    maxWorkers: 1,
    testTimeout: 3_600_000,
    hookTimeout: 180_000,
  },
});
