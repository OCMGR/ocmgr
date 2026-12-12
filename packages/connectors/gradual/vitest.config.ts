import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@ocmgr/core': fileURLToPath(new URL('../../core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: '@ocmgr/connector-gradual',
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
