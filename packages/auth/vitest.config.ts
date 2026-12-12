import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Run against the sibling package's source, so tests need no prior build.
      '@ocmgr/db/system': src('../db/src/system.ts'),
      '@ocmgr/db': src('../db/src/index.ts'),
      '@ocmgr/core': src('../core/src/index.ts'),
      '@ocmgr/egress': src('../egress/src/index.ts'),
    },
  },
  test: {
    name: '@ocmgr/auth',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Reuse db's container: one Postgres 17 per project run, or $DATABASE_URL.
    globalSetup: ['../db/test/global-setup.ts'],
    // A query sent to a busy pg client fails the file.
    setupFiles: ['../db/test/pg-concurrency-guard.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
