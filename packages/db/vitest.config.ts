import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Run against core's source so tests need no prior `pnpm build`.
      '@ocmgr/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: '@ocmgr/db',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: [
            'test/job-attempt-unit.test.ts',
            'test/membership-record-unit.test.ts',
            'test/unnest-unit.test.ts',
            'test/intake-deadline-unit.test.ts',
            'test/pool-failover-unit.test.ts',
            'test/fence-telemetry-unit.test.ts',
            'test/workspace-fence-unit.test.ts',
            'test/enums.test.ts',
            'test/system-import-guard.test.ts',
            'test/migration-runner.test.ts',
            'test/migration-lock-lint.test.ts',
            'test/provider-egress-guard.test.ts',
            'test/offset-fence.test.ts',
          ],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          exclude: [
            'test/job-attempt-unit.test.ts',
            'test/membership-record-unit.test.ts',
            'test/unnest-unit.test.ts',
            'test/intake-deadline-unit.test.ts',
            'test/pool-failover-unit.test.ts',
            'test/fence-telemetry-unit.test.ts',
            'test/workspace-fence-unit.test.ts',
            'test/enums.test.ts',
            'test/system-import-guard.test.ts',
            'test/migration-runner.test.ts',
            'test/migration-lock-lint.test.ts',
            'test/provider-egress-guard.test.ts',
            'test/offset-fence.test.ts',
          ],
          environment: 'node',
          globalSetup: ['./test/global-setup.ts'],
          // A query sent to a busy pg client fails the file.
          setupFiles: ['./test/pg-concurrency-guard.ts'],
          testTimeout: 60000,
          hookTimeout: 120000,
        },
      },
    ],
  },
});
