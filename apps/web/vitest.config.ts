import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    name: '@ocmgr/web',
    include: ['test/**/*.test.tsx', 'test/**/*.test.ts'],
    environment: 'jsdom',
    /*
     * Not localhost. jsdom's default origin is `http://localhost:3000`, which
     * on a developer's machine is usually something real — and a request msw
     * fails to intercept then quietly succeeds against whatever is listening
     * there, which is how a green test suite ends up asserting against another
     * application's home page. An origin nothing can serve makes a leak a
     * failure.
     */
    environmentOptions: { jsdom: { url: 'http://ocmgr.test/' } },
    setupFiles: ['./test/setup.ts'],
    restoreMocks: true,
    // jsdom has no ResizeObserver and `@tanstack/react-virtual` wants one; the
    // stub is in setup.ts. `globals` stays off — every test imports what it uses.
    testTimeout: 15_000,
  },
});
