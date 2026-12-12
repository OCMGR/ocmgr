import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: {
    alias: {
      // Share the tracing facade with the source-based in-memory span exporter.
      '@ocmgr/telemetry': fileURLToPath(new URL('../telemetry/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: '@ocmgr/egress',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
  },
});
