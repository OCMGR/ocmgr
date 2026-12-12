import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@ocmgr/connector-tightknit': fileURLToPath(
        new URL('../tightknit/src/index.ts', import.meta.url),
      ),
      '@ocmgr/connector-http': fileURLToPath(new URL('../http/src/index.ts', import.meta.url)),
      '@ocmgr/egress': fileURLToPath(new URL('../../egress/src/index.ts', import.meta.url)),
      '@ocmgr/telemetry': fileURLToPath(new URL('../../telemetry/src/index.ts', import.meta.url)),
      '@ocmgr/core': fileURLToPath(new URL('../../core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: '@ocmgr/connector-slack',
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
