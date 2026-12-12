import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@ocmgr/connector-catalogue': src('../catalogue/src/index.ts'),
      '@ocmgr/core': src('../../core/src/index.ts'),
      '@ocmgr/db/system': src('../../db/src/system.ts'),
      '@ocmgr/db': src('../../db/src/index.ts'),
      '@ocmgr/events': src('../../events/src/index.ts'),
      '@ocmgr/engine': src('../../engine/src/index.ts'),
      '@ocmgr/connector-oauth': src('../oauth/src/index.ts'),
      '@ocmgr/vault': src('../../vault/src/index.ts'),
    },
  },
  test: {
    name: '@ocmgr/connector-csv',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // The zero-auto-merge guarantee is only worth anything against the real
    // engine and a real Postgres; db's container harness provides both.
    globalSetup: ['../../db/test/global-setup.ts'],
    // A query sent to a busy pg client fails the file.
    setupFiles: ['../../db/test/pg-concurrency-guard.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
