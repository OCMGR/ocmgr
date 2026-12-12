import { defineConfig } from 'drizzle-kit';

/**
 * `drizzle-kit generate` needs no database: it diffs `src/schema` against the
 * last snapshot in `migrations/meta`. Migrations are applied by `src/migrate.ts`
 * rather than `drizzle-kit migrate`, so this config carries no credentials.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  strict: true,
  verbose: true,
});
