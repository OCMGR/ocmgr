/**
 * `pnpm --filter @ocmgr/db db:migrate` — apply migrations to $DATABASE_URL.
 */
import { databasePool } from '../connection.js';
import { runMigrations } from '../migrate.js';

const url = process.env.DATABASE_URL;
if (url === undefined || url === '') {
  console.error('DATABASE_URL is not set');
  process.exit(2);
}

const pool = databasePool({ connectionString: url, max: 1, connectionTimeoutMillis: 5_000 });
try {
  await runMigrations(pool);
  console.log('migrations applied');
} finally {
  await pool.end();
}
