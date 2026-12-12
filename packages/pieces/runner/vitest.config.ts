import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    name: '@ocmgr/pieces-runner',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
  },
});
