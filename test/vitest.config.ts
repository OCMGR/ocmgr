import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Checks about the repository itself: that every package's tests are
    // actually run, that the image manifest list is complete, that
    // `deploy/.env.example` documents everything `doctor` validates. Unit tests
    // need no database or build; integration tests use the compiled CLI.
    name: '@ocmgr/repo',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['*.test.ts'],
          exclude: [
            'api-artifacts.test.ts',
            'fuzz-inputs.test.ts',
            'redaction-inventory.test.ts',
            'cli-startup.test.ts',
            'docker-required.test.ts',
          ],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          globalSetup: ['./binary-setup.ts'],
          include: [
            'api-artifacts.test.ts',
            'fuzz-inputs.test.ts',
            'redaction-inventory.test.ts',
            'cli-startup.test.ts',
            'docker-required.test.ts',
          ],
          environment: 'node',
        },
      },
    ],
  },
});
