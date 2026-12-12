import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  resolve: {
    alias: {
      '@ocmgr/egress': src('../../egress/src/index.ts'),
      '@ocmgr/enrichment-core': src('../core/src/index.ts'),
      '@ocmgr/connector-catalogue': src('../../connectors/catalogue/src/index.ts'),
      '@ocmgr/connector-oauth': src('../../connectors/oauth/src/index.ts'),
    },
  },
  test: { name: '@ocmgr/enrichment-mcp', include: ['test/**/*.test.ts'], environment: 'node' },
});
