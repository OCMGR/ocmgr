import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../scripts/workspace-aliases.mjs';

export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: {
    name: '@ocmgr/api',
    environment: 'node',
    // Share the test run's Postgres 17 container, or reuse $DATABASE_URL.
    projects: [
      { extends: true, test: { name: 'unit', include: ['test/**/*.unit.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          exclude: ['test/**/*.unit.test.ts'],
          globalSetup: ['../../packages/db/test/global-setup.ts'],
        },
      },
    ],
    // A query sent to a busy pg client fails the file.
    setupFiles: ['../../packages/db/test/pg-concurrency-guard.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
