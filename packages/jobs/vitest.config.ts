import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Run against the sibling packages' sources so tests need no prior `pnpm build`.
      '@ocmgr/db/system': src('../db/src/system.ts'),
      '@ocmgr/db': src('../db/src/index.ts'),
    },
  },
  test: {
    name: '@ocmgr/jobs',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/**/*unit.test.ts'],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          exclude: ['test/**/*unit.test.ts'],
          environment: 'node',
          globalSetup: ['../db/test/global-setup.ts'],
          setupFiles: ['../db/test/pg-concurrency-guard.ts'],
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
