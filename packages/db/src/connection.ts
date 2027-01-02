/**
 * How every connection to Postgres is opened.
 *
 * node-postgres turns a `timestamptz` into a `Date` by parsing its text, and
 * reads only ISO text. On a server whose `DateStyle` is anything else it
 * answers null for every time, without an error: nobody could sign in and the
 * job queue lost its schedule. `TimeZone` decides what `date_trunc` and
 * `::date` mean. Both are therefore asked for in the startup message, which
 * outranks the server's, the database's and the role's settings and costs no
 * round trip. Connection poolers accept these two there (libpq sends them for
 * PGDATESTYLE and PGTZ).
 *
 * `ISO` alone names no order for the day and month of a date typed as text, so
 * that is the server's. One set on the database or the role is not used.
 */
import pg from 'pg';

const SESSION = { DateStyle: 'ISO', TimeZone: 'UTC' } as const;

type StartupConf = Record<string, string | undefined>;
/** What builds the startup message in node-postgres; its types leave it out. */
const startupConf = (pg.Client.prototype as unknown as { getStartupConf(): StartupConf })
  .getStartupConf;

/** For a library that opens its own pool (pg-boss): pass it as the pool's `Client`. */
export class DatabaseClient extends pg.Client {
  getStartupConf(): StartupConf {
    return { ...startupConf.call(this), ...SESSION };
  }
}

export function databaseClient(config: pg.ClientConfig): pg.Client {
  return new DatabaseClient(config);
}

export function databasePool(config: pg.PoolConfig): pg.Pool {
  return new pg.Pool({ ...config, Client: DatabaseClient });
}
