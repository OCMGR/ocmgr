import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: {
    alias: {
      '@ocmgr/connector-http': fileURLToPath(new URL('../http/src/index.ts', import.meta.url)),
      '@ocmgr/egress': fileURLToPath(new URL('../../egress/src/index.ts', import.meta.url)),
      '@ocmgr/core': fileURLToPath(new URL('../../core/src/index.ts', import.meta.url)),
    },
  },
  test: { name: '@ocmgr/connector-tightknit', include: ['test/**/*.test.ts'], environment: 'node' },
});
