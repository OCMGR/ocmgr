/**
 * `ocmgr_outpost` reaches its own schema and nothing else.
 *
 * A third-party container must not hold BYPASSRLS over tenant and sign-in
 * data just to keep delivery logs in one schema. `search_path=outpost` is a
 * convenience; the role's grants enforce the boundary.
 *
 * These are the assertions that make it a boundary: the role logs in with the
 * password `ocmgr migrate` puts on it, creates a table in `outpost`, and
 * is refused by four tables it has no business seeing — one tenant table, the
 * append-only one, the sign-in one, and the queue's, which is a plain schema
 * nobody granted it anything in.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyOutpostPassword, OUTPOST_ROLE } from '../src/migrate.js';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

const PASSWORD = 'outpost-test-password';

describe.skipIf(databaseUrl() === null)('the Outpost role', () => {
  let t: TestDatabase;
  /** A pool logged in as `ocmgr_outpost`. */
  let outpost: pg.Pool;

  beforeAll(async () => {
    t = await freshDatabase();
    // pg-boss is not installed in a test database, so stand its table up as the
    // owner. A schema the role was granted nothing in is exactly the case that
    // has to fail closed.
    await t.pool.query('create schema if not exists pgboss');
    await t.pool.query('create table if not exists pgboss.job (id uuid primary key)');
    await applyOutpostPassword(t.pool, PASSWORD);
    const url = new URL(t.url);
    url.username = OUTPOST_ROLE;
    url.password = PASSWORD;
    outpost = new pg.Pool({ connectionString: url.toString(), max: 2 });
  }, 120_000);

  afterAll(async () => {
    await outpost?.end();
    await t?.close();
  });

  it('is not a superuser, cannot bypass RLS, and creates no roles or databases', async () => {
    const { rows } = await t.superuser.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
      rolinherit: boolean;
      rolcanlogin: boolean;
      rolconfig: string[] | null;
    }>(
      `select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit, rolcanlogin, rolconfig
         from pg_roles where rolname = $1`,
      [OUTPOST_ROLE],
    );
    const role = rows[0];
    expect(role, 'migration 0039 should have created it').toBeDefined();
    expect(role?.rolsuper).toBe(false);
    expect(role?.rolbypassrls).toBe(false);
    expect(role?.rolcreaterole).toBe(false);
    expect(role?.rolcreatedb).toBe(false);
    expect(role?.rolinherit).toBe(false);
    // LOGIN is not the migration's doing: `applyOutpostPassword` in beforeAll
    // is what a boot with OUTPOST_POSTGRES_PASSWORD set does.
    expect(role?.rolcanlogin).toBe(true);
    expect(role?.rolconfig).toContain('search_path=outpost');
  });

  it('logs in with the password migrate applied, and lands in its own schema', async () => {
    const { rows } = await outpost.query<{ user: string; schema: string | null }>(
      'select current_user as user, current_schema() as schema',
    );
    expect(rows[0]?.user).toBe(OUTPOST_ROLE);
    expect(rows[0]?.schema).toBe('outpost');
  });

  /**
   * A password is whatever `doctor --init` generated or an operator typed, and
   * it reaches Postgres as a bind parameter that `format(… %L)` quotes on the
   * server. These are the spellings that break a `'` + value + `'` written by
   * hand: an embedded quote, a backslash (which `E''` strings treat as an
   * escape), a percent sign (`format`'s own metacharacter), a newline, and one
   * that reads as a statement terminator followed by a privilege escalation.
   * Each has to log in afterwards, which is the only proof that what Postgres
   * stored is what we sent.
   */
  it.each([
    ['a quote', 'pa\'ss"word'],
    ['backslashes', 'pass\\word\\\\x'],
    ['format metacharacters', '100%s %L %I'],
    ['non-ASCII', 'pÄss—wörd🔐'],
    ['a newline', 'pass\nword'],
    ['something shaped like SQL', "x'; alter role ocmgr_migrator superuser; --"],
  ])('applies a password containing %s', async (_name, password) => {
    try {
      await applyOutpostPassword(t.pool, password);
      const url = new URL(t.url);
      url.username = OUTPOST_ROLE;
      url.password = password;
      const client = new pg.Client({ connectionString: url.toString() });
      await client.connect();
      try {
        const { rows } = await client.query<{ user: string }>('select current_user as user');
        expect(rows[0]?.user).toBe(OUTPOST_ROLE);
      } finally {
        await client.end();
      }
      // Nothing in the string was executed: the injection candidate above would
      // have made the migrator a superuser if `%L` had not held.
      const { rows } = await t.superuser.query<{ rolsuper: boolean }>(
        'select rolsuper from pg_roles where rolname = $1',
        ['ocmgr_migrator'],
      );
      expect(rows[0]?.rolsuper).toBe(false);
    } finally {
      // Put the suite's own password back, so the pool opened in `beforeAll`
      // keeps working for the tests after this one.
      await applyOutpostPassword(t.pool, PASSWORD);
    }
  });

  /**
   * The failure path must not expose the password.
   *
   * PL/pgSQL attaches the *executed* statement to any error raised inside
   * `EXECUTE`. Without the handler in `applyOutpostPassword`, a failure would
   * put `alter role ocmgr_outpost with login password '<plaintext>'` into the
   * error's context. Postgres writes that to the server log as a `CONTEXT:`
   * line at ERROR level, whatever `log_statement` is set to, and
   * `ocmgr migrate` prints it. `where` is that same context, so this assertion
   * also checks what the log would contain.
   */
  it('does not put the password in the error when the ALTER cannot be made', async () => {
    const secret = 'CANARY-must-not-appear-in-any-log';
    await t.superuser.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'cf_outpost_no_admin') then
          create role cf_outpost_no_admin login password 'no-admin';
        end if;
      exception when duplicate_object or unique_violation then null;
      end $$`);
    const url = new URL(t.url);
    url.username = 'cf_outpost_no_admin';
    url.password = 'no-admin';
    // A login that is neither superuser nor an admin of `ocmgr_outpost`:
    // the case migration 0039 names, where an earlier database in the same
    // cluster created the role under a different login.
    const weak = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      const err = await applyOutpostPassword(weak, secret).then(
        () => null,
        (e: unknown) => e as { message: string; where?: string; code?: string },
      );
      expect(err, 'a role it may not alter should fail loudly').not.toBeNull();
      expect(err?.code).toBe('42501');
      expect(err?.message).toContain('could not set the ocmgr_outpost password');
      expect(JSON.stringify(err ?? {})).not.toContain(secret);
      expect(err?.where ?? '').not.toContain(secret);
      expect(err?.where ?? '').not.toContain('login password');
    } finally {
      await weak.end();
    }
  });

  it('creates, writes and drops tables in the outpost schema — its migrator needs to', async () => {
    await outpost.query('create table outpost.delivery_log (id int primary key, note text)');
    await outpost.query("insert into outpost.delivery_log values (1, 'delivered')");
    const { rows } = await outpost.query<{ note: string }>('select note from outpost.delivery_log');
    expect(rows[0]?.note).toBe('delivered');
    // golang-migrate rolls back as well as forward.
    await outpost.query('drop table outpost.delivery_log');
  });

  it('cannot read members, observations, auth_user or the queue', async () => {
    for (const table of [
      'public.members',
      'public.observations',
      'public.auth_user',
      'pgboss.job',
    ]) {
      await expect(
        outpost.query(`select * from ${table} limit 1`),
        `${OUTPOST_ROLE} must not read ${table}`,
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it('cannot write anywhere outside its schema, and cannot make a schema of its own', async () => {
    await expect(
      outpost.query("insert into public.workspaces (name, slug) values ('x', 'x')"),
    ).rejects.toThrow(/permission denied/i);
    await expect(outpost.query('create table public.sneaky (id int)')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(outpost.query('create schema sneaky')).rejects.toThrow(/permission denied/i);
  });

  it('holds no privilege on any table outside the outpost schema', async () => {
    // Check the catalogue so a grant on any table outside Outpost is caught.
    const { rows } = await t.superuser.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'v', 'm', 'p')
          and n.nspname not in ('pg_catalog', 'information_schema')
          and n.nspname <> 'outpost'
          and (has_table_privilege($1, c.oid, 'SELECT')
            or has_table_privilege($1, c.oid, 'INSERT')
            or has_table_privilege($1, c.oid, 'UPDATE')
            or has_table_privilege($1, c.oid, 'DELETE'))
        order by 1`,
      [OUTPOST_ROLE],
    );
    expect(rows.map((r) => r.name)).toEqual([]);
  });
});
