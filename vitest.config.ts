import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Match config files, not directories. A directory glob (`packages/*`) also
    // matches the bare `packages/connectors` folder, which has no config of its
    // own; vitest then runs every child's tests a second time under a default
    // project without the child's globalSetup (csv's DB tests hit a bare
    // localhost:5432). Negating the folder (`!packages/connectors`) is worse:
    // vitest passes it to the glob as an ignore, which drops the whole subtree,
    // and every connector project vanishes from `vitest list`. A package
    // without a vitest config is simply not a project.
    //
    // `test/project-resolution.test.ts` fails if this list stops covering every
    // `vitest.config.ts` in the tree, or if a package grows a `test/` folder
    // without a config to run it.
    projects: [
      'packages/*/vitest.config.ts',
      'packages/connectors/*/vitest.config.ts',
      'packages/enrichment/*/vitest.config.ts',
      'packages/pieces/*/vitest.config.ts',
      'apps/*/vitest.config.ts',
      'fixtures/vitest.config.ts',
      'test/vitest.config.ts',
    ],
    // Projects acquire Postgres and prepare the CLI in their own selected global setups.
    // This reports aggregate database coverage at teardown.
    globalSetup: ['./test/global-setup.ts'],
    passWithNoTests: false,
  },
});
