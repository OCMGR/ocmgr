import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  // The in-memory exporter and host must share one facade registry in this process.
  resolve: {
    alias: [
      {
        find: /^@ocmgr\/telemetry$/,
        replacement: fileURLToPath(new URL('../../telemetry/src/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    name: '@ocmgr/pieces-host',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
  },
});
