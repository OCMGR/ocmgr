/**
 * The role a dump reads with (migration 0042, ADR 0014).
 *
 * Two halves, tested two ways.
 *
 * The **decision** — which of three ways this connection is going to read past
 * row-level security — is pure logic over one catalogue query, so it is tested
 * against a stub. That is not a shortcut: the case that matters most is the one
 * where the answer is "refuse", and the only way to get a real Postgres into
 * that state is to take BYPASSRLS off something, which every other suite
 * sharing the cluster would then notice.
 *
 * The **role itself** is tested against the database the migrations built, and
 * deliberately without touching it: `ocmgr_backup` is cluster-wide and the
 * suites run in parallel, so a test that granted it something would be a test
 * that changed what every other file sees. What it asserts is the shape that
 * holds on every install — cannot log in, does not inherit, and has no write
 * privilege anywhere — and the shape is the whole security argument.
 *
 * The end-to-end proof, taking a real dump as a real non-superuser through this
 * role, is a restore test against a cluster of its own (`ocmgr restore-test`,
 * test/fixtures/site/hosting.md).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, MIGRATOR, type TestDatabase } from '../../db/test/harness.js';
import { BACKUP_ROLE, resolveDumpRole } from '../src/commands/backup.js';

/** A `pool.query` that answers `resolveDumpRole`'s one question and nothing else. */
function catalogue(row: Record<string, unknown> | undefined): Pick<pg.Pool, 'query'> {
  return {
    query: (async () => ({ rows: row === undefined ? [] : [row] })) as unknown as pg.Pool['query'],
  } as Pick<pg.Pool, 'query'>;
}

describe('how a dump is going to read past row-level security', () => {
  it('prefers the role that cannot log in, over the credential that can', async () => {
    // A superuser could dump as itself. It should still go through the role,
    // so that what a dump can read is a property of the dump and not of the
    // connection every other process on the instance shares.
    const role = await resolveDumpRole(
      catalogue({
        role: 'postgres',
        superuser: true,
        bypass: true,
        can_set: true,
        role_bypasses: true,
        reads_all: true,
      }),
    );
    expect(role).toEqual({ role: BACKUP_ROLE, via: 'backup_role' });
  });

  it('names the repair when the role cannot read schemas created later', async () => {
    const promise = resolveDumpRole(
      catalogue({
        role: 'ocmgr',
        superuser: false,
        bypass: true,
        can_set: true,
        role_bypasses: true,
        reads_all: false,
      }),
    );
    await expect(promise).rejects.toMatchObject({
      code: 'CONFIG',
      hint: expect.stringContaining('GRANT pg_read_all_data'),
    });
  });

  it('falls back to the login role’s own exemption, and records that it did', async () => {
    // BYPASSRLS on the DATABASE_URL role permits a dump. `via` lets `doctor`
    // report the privilege shared by every process using that credential.
    const role = await resolveDumpRole(
      catalogue({
        role: 'ocmgr',
        superuser: false,
        bypass: true,
        can_set: false,
        role_bypasses: false,
      }),
    );
    expect(role).toEqual({ role: null, via: 'bypassrls' });

    // A role that may become `ocmgr_backup` but where nobody has given the
    // role its exemption yet — the managed-Postgres case, where the migration
    // could create the role and not privilege it. Becoming it would make the
    // dump *worse*, so it does not.
    expect(
      await resolveDumpRole(
        catalogue({
          role: 'ocmgr',
          superuser: true,
          bypass: false,
          can_set: true,
          role_bypasses: false,
        }),
      ),
    ).toEqual({ role: null, via: 'superuser' });
  });

  it('refuses before spawning anything, and names a role that cannot log in', async () => {
    const promise = resolveDumpRole(
      catalogue({
        role: 'app',
        superuser: false,
        bypass: false,
        can_set: false,
        role_bypasses: false,
      }),
    );
    await expect(promise).rejects.toThrow(/cannot read past row-level security/);
    // The hint must name the dedicated backup role, not put BYPASSRLS on the
    // credential every process here logs in with.
    const err = (await promise.catch((e: unknown) => e)) as { hint: string; code: string };
    expect(err.code).toBe('CONFIG');
    expect(err.hint).toContain(`ALTER ROLE ${BACKUP_ROLE} BYPASSRLS`);
    expect(err.hint).toContain(`GRANT pg_read_all_data TO ${BACKUP_ROLE} WITH INHERIT TRUE`);
    expect(err.hint).toMatch(/do not put BYPASSRLS on app itself/);
  });

  it('does not refuse a database whose current_user is not in pg_roles', async () => {
    // No row is a catalogue oddity, not a security finding. Refusing a backup
    // over it would be a nightly job that stops for a reason nobody can act on.
    expect(await resolveDumpRole(catalogue(undefined))).toEqual({ role: null, via: 'superuser' });
  });
});

describe.skipIf(databaseUrl() === null)('what migration 0042 leaves behind', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  it('cannot log in, does not inherit, and can create nothing', async () => {
    const { rows } = await t.superuser.query<{
      rolcanlogin: boolean;
      rolinherit: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolsuper: boolean;
    }>(
      `select rolcanlogin, rolinherit, rolcreatedb, rolcreaterole, rolsuper
         from pg_roles where rolname = $1`,
      [BACKUP_ROLE],
    );
    expect(rows).toHaveLength(1);
    const r = rows[0] as NonNullable<(typeof rows)[0]>;
    // NOLOGIN is what means there is no new credential to leak or rotate: the
    // only way to become this role is to already hold a connection.
    expect(r.rolcanlogin).toBe(false);
    // NOINHERIT remains the default for the backup role's memberships; the
    // read-all membership explicitly overrides it. The separate migrator
    // membership below must remain INHERIT FALSE to preserve its boundary.
    expect(r.rolinherit).toBe(false);
    expect(r.rolcreatedb).toBe(false);
    expect(r.rolcreaterole).toBe(false);
    expect(r.rolsuper).toBe(false);
  });

  it('is granted to the migrator to SET, and never to inherit', async () => {
    const { rows } = await t.superuser.query<{ inherited: boolean; settable: boolean }>(
      `select pg_has_role($1, $2, 'USAGE') as inherited,
              pg_has_role($1, $2, 'SET') as settable`,
      [MIGRATOR, BACKUP_ROLE],
    );
    expect(rows[0]).toEqual({ inherited: false, settable: true });
  });

  it('holds no write privilege on anything, anywhere', async () => {
    // The one thing that reads every tenant must not also be able to change a
    // row. `pg_read_all_data` cannot grant one, and the fallback path this
    // migration takes on a non-superuser cluster grants SELECT only — this is
    // the assertion that keeps a future edit to either from adding one.
    const { rows } = await t.superuser.query<{ table_name: string; privilege_type: string }>(
      `select table_name, privilege_type
         from information_schema.table_privileges
        where grantee = $1 and privilege_type <> 'SELECT'
        order by 1, 2`,
      [BACKUP_ROLE],
    );
    expect(rows).toEqual([]);
  });

  it('can read the tables a restore is useless without', async () => {
    // `auth_*` is the tempting exclusion — session rows, verification tokens,
    // the OAuth provider's keys — and a dump without it restores a database
    // nobody can sign in to. The control is the encryption, not the omission.
    const { rows } = await t.superuser.query<{ n: number }>(
      `select count(*)::int as n
         from information_schema.table_privileges
        where grantee = $1 and privilege_type = 'SELECT'
          and table_name in ('members', 'identities', 'auth_user', 'auth_session')`,
      [BACKUP_ROLE],
    );
    // Either four explicit grants (the fallback path) or none at all because
    // `pg_read_all_data` covers it without a per-table row — both are a role
    // that can read them, and the next assertion is the one that proves it.
    expect(rows[0]?.n === 4 || rows[0]?.n === 0).toBe(true);
    const { rows: readable } = await t.superuser.query<{ ok: boolean }>(
      `select has_table_privilege($1, 'auth_user', 'SELECT') as ok`,
      [BACKUP_ROLE],
    );
    expect(readable[0]?.ok).toBe(true);
  });
});
