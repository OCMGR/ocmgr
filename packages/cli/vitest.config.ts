import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../scripts/workspace-aliases.mjs';

export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: {
    name: '@ocmgr/cli',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['../db/test/global-setup.ts', '../../test/binary-setup.ts'],
    // A query sent to a busy pg client fails the file.
    setupFiles: ['../db/test/pg-concurrency-guard.ts'],
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
});
