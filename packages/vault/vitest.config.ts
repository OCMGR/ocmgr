import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Run against the sibling packages' sources so tests need no prior `pnpm build`.
      '@ocmgr/db/system': src('../db/src/system.ts'),
      '@ocmgr/db': src('../db/src/index.ts'),
      '@ocmgr/core': src('../core/src/index.ts'),
      '@ocmgr/jobs': src('../jobs/src/index.ts'),
    },
  },
  test: {
    name: '@ocmgr/vault',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Reuse db's Postgres 17 container across test projects, or $DATABASE_URL.
    globalSetup: ['../db/test/global-setup.ts'],
    // A query sent to a busy pg client fails the file.
    setupFiles: ['../db/test/pg-concurrency-guard.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
