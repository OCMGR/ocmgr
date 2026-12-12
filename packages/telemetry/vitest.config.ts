import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { name: '@ocmgr/telemetry (unit)', include: ['test/**/*.test.ts'], environment: 'node' },
});
