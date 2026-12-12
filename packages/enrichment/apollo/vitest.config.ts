import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: {
    alias: {
      '@ocmgr/enrichment-core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
    },
  },
  test: { name: '@ocmgr/enrichment-apollo', include: ['test/**/*.test.ts'], environment: 'node' },
});
