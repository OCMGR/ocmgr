import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../../scripts/workspace-aliases.mjs';

export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: {
    name: '@ocmgr/connector-github',
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
