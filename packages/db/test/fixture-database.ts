import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { runMigrations } from '../src/migrate.js';

export const MIGRATOR = 'ocmgr_migrator';
export const MIGRATOR_PASSWORD = 'migrator';

export function withDatabase(
  url: string,
  database: string,
  user?: string,
  password?: string,
): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
}

export interface FreshDatabaseOptions {
  /** Run this chain from an empty database, including historical upgrade checkpoints. */
  migrationsFolder?: string;
  /** Ordering tests can request a different collation from the cluster default. */
  locale?: 'C';
  /** Settings of the database itself, as on a server somebody set up differently. */
  settings?: Readonly<Record<string, string>>;
}

/** Dates written day first and not as ISO, in a time zone with an odd offset. */
export const UNUSUAL_SETTINGS = { DateStyle: 'SQL, DMY', TimeZone: 'Asia/Kathmandu' } as const;

// This name is used only inside a disposable container owned by one Vitest run.
const TEMPLATE = 'cf_fixture_template';

async function hasTemplate(admin: pg.Client): Promise<boolean> {
  const result = await admin.query('select 1 from pg_database where datname = $1', [TEMPLATE]);
  return result.rowCount === 1;
}

/** Caller holds the maintenance database's lock because migrations also touch cluster-wide roles. */
async function migrateEmptyDatabase(
  admin: pg.Client,
  url: string,
  name: string,
  options: FreshDatabaseOptions,
) {
  await admin.query(`do $$ begin
    if not exists (select 1 from pg_roles where rolname = '${MIGRATOR}') then
      create role ${MIGRATOR} login createrole password '${MIGRATOR_PASSWORD}';
    end if;
  exception when duplicate_object or unique_violation then null;
  end $$`);
  const locale = options.locale === 'C' ? " template template0 encoding 'UTF8' locale 'C'" : '';
  await admin.query(`create database ${name} owner ${MIGRATOR}${locale}`);
  const pool = new pg.Pool({
    connectionString: withDatabase(url, name, MIGRATOR, MIGRATOR_PASSWORD),
  });
  try {
    await runMigrations(pool, options.migrationsFolder);
  } finally {
    await pool.end();
  }
}

export async function createFixtureDatabase(
  url: string,
  options: FreshDatabaseOptions,
  cloneFixtures: boolean,
): Promise<string> {
  const name = await createDatabase(url, options, cloneFixtures);
  if (options.settings) {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      for (const [setting, value] of Object.entries(options.settings))
        await admin.query(`alter database ${name} set ${setting} to '${value}'`);
    } finally {
      await admin.end();
    }
  }
  return name;
}

async function createDatabase(
  url: string,
  options: FreshDatabaseOptions,
  cloneFixtures: boolean,
): Promise<string> {
  const name = `cf_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    const clone =
      cloneFixtures && options.locale === undefined && options.migrationsFolder === undefined;
    if (!clone || !(await hasTemplate(admin))) {
      await admin.query('select pg_advisory_lock(7201)');
      try {
        if (!clone) {
          await migrateEmptyDatabase(admin, url, name, options);
          return name;
        }
        if (!(await hasTemplate(admin))) {
          // Publish by rename after migrating and closing all connections. A failed
          // or interrupted migration cannot leave a template other workers can use.
          await migrateEmptyDatabase(admin, url, name, options);
          await admin.query(`alter database ${name} allow_connections false`);
          await admin.query(`alter database ${name} rename to ${TEMPLATE}`);
        }
      } finally {
        await admin.query('select pg_advisory_unlock(7201)');
      }
    }
    await admin.query(`create database ${name} owner ${MIGRATOR} template ${TEMPLATE}`);
    return name;
  } catch (error) {
    // This random name belongs to this call even if initialisation failed.
    await admin.query(`drop database if exists ${name} with (force)`);
    throw error;
  } finally {
    await admin.end();
  }
}
