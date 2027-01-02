/** Operator-only provider probe. Never opens an application table or runs migrations. */

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { databaseClient } from './connection.js';

export interface DrillCheck {
  check: string;
  ok: boolean;
  detail: string;
  hint: string;
}

// Identifiers are generated locally, never taken from a URL or server message.
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
class ProbeAssertion extends Error {}
function ensure(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new ProbeAssertion(detail);
}

/** Error messages can contain credentials/URLs; report only a bounded SQLSTATE/errno. */
function failure(error: unknown): string {
  if (error instanceof ProbeAssertion) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code)
    ? `probe failed (${code})`
    : 'probe failed (no SQLSTATE)';
}

function client(url: string): pg.Client {
  const c = databaseClient({
    connectionString: url,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    query_timeout: 12_000,
    application_name: 'ocmgr-db-drill',
  });
  // A disconnect is also reported to the active query; do not crash before cleanup.
  c.on('error', () => {});
  return c;
}

export async function runDatabaseDrill(
  directUrl: string,
  pooledUrl?: string,
): Promise<DrillCheck[]> {
  const checks: DrillCheck[] = [];
  const prefix = `ocmgr_drill_${randomUUID().replaceAll('-', '')}`;
  const schema = quote(prefix);
  let a: pg.Client;
  let b: pg.Client;
  try {
    a = client(directUrl);
    b = client(directUrl);
  } catch {
    return [
      {
        check: 'direct_connection',
        ok: false,
        detail: 'invalid connection configuration',
        hint: 'Supply DATABASE_URL as a valid direct/session Postgres URL.',
      },
    ];
  }
  let schemaCreated = false;
  const add = (check: string, ok: boolean, detail: string, hint = '') =>
    checks.push({ check, ok, detail, hint });
  async function probe(check: string, hint: string, work: () => Promise<string>) {
    try {
      add(check, true, await work());
      return true;
    } catch (error) {
      add(check, false, failure(error), hint);
      return false;
    }
  }
  // Privilege refusals must not abort the rest of the rollback-only role experiment.
  async function attempt(check: string, hint: string, work: () => Promise<string>) {
    await a.query('savepoint drill_probe');
    const ok = await probe(check, hint, work);
    if (!ok) await a.query('rollback to savepoint drill_probe');
    await a.query('release savepoint drill_probe');
    return ok;
  }
  try {
    if (
      !(await probe(
        'direct_connection',
        'Use DATABASE_URL with the direct/session endpoint.',
        async () => {
          await a.connect();
          await b.connect();
          return 'two direct sessions connected';
        },
      ))
    )
      return checks;

    await probe('server_version', 'Use Postgres 17; doctor accepts versions >=16.', async () => {
      const { rows } = await a.query('show server_version_num');
      const major = Math.floor(Number(rows[0].server_version_num) / 10000);
      ensure(major >= 16, `Postgres ${major} is below the minimum version 16`);
      return `Postgres ${major}; ${major === 17 ? 'target version 17' : 'doctor minimum >=16 accepted; target is 17'}`;
    });
    await probe('owner_role', 'Inspect the provider owner role privileges.', async () => {
      const { rows } = await a.query(
        'select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = current_user',
      );
      const r = rows[0];
      return `superuser=${r.rolsuper}; CREATEROLE=${r.rolcreaterole}; BYPASSRLS=${r.rolbypassrls} (informational)`;
    });
    for (const extension of ['pg_stat_statements', 'pg_stat_monitor']) {
      await probe(
        extension,
        'Ask the provider which slow-query extension it supports.',
        async () => {
          const { rows } = await a.query(
            'select installed_version from pg_available_extensions where name = $1',
            [extension],
          );
          return `informational: available=${rows.length > 0}; installed=${rows[0]?.installed_version ?? 'no'}; availability does not prove preloading or query access`;
        },
      );
    }

    schemaCreated = await probe(
      'scratch_schema',
      'The owner needs CREATE on the scratch database.',
      async () => {
        await a.query(`create schema ${schema}`);
        return `created ${prefix}; only this schema is committed; cleanup drops it`;
      },
    );

    await a.query('begin');
    try {
      for (const extension of ['pg_trgm', 'unaccent', 'pgcrypto']) {
        await attempt(
          extension,
          `Ask the provider to install/allow ${extension} in the scratch database.`,
          async () => {
            const { rows } = await a.query('select 1 from pg_extension where extname = $1', [
              extension,
            ]);
            if (rows.length) return 'already present; unchanged';
            ensure(schemaCreated, 'scratch schema unavailable');
            await a.query(`create extension ${quote(extension)} with schema ${schema}`);
            return 'creatable; installation rolled back';
          },
        );
      }
      const roles = new Map<string, string>();
      for (const shape of ['app', 'auth', 'sweeper', 'outpost', 'backup']) {
        const name = `${prefix}_${shape}`;
        const created = await attempt(
          `role_${shape}`,
          `The provider must allow CREATEROLE and membership grants for ocmgr_${shape}.`,
          async () => {
            await a.query(
              `create role ${quote(name)} nologin noinherit nosuperuser nocreatedb nocreaterole nobypassrls`,
            );
            await a.query(`grant ${quote(name)} to current_user with inherit false, set true`);
            ensure(schemaCreated, 'scratch schema unavailable');
            await a.query(`grant usage on schema ${schema} to ${quote(name)}`);
            await a.query(`create table ${schema}.${quote(shape)} (id integer)`);
            if (shape === 'outpost')
              await a.query(`grant create on schema ${schema} to ${quote(name)}`);
            else await a.query(`grant select on ${schema}.${quote(shape)} to ${quote(name)}`);
            await a.query(`set local role ${quote(name)}`);
            if (shape === 'outpost')
              await a.query(`create table ${schema}.outpost_owned (id integer)`);
            else await a.query(`select * from ${schema}.${quote(shape)}`);
            await a.query('reset role');
            return `NOLOGIN/NOINHERIT role, scoped grants and non-inheriting SET membership work; rolled back`;
          },
        );
        if (created) roles.set(shape, name);
      }
      const backup = roles.get('backup');
      await attempt(
        'backup_bypassrls',
        'Ask the provider administrator to ALTER ROLE ocmgr_backup BYPASSRLS; keep the application login RLS-bound.',
        async () => {
          ensure(backup !== undefined, 'backup role not created');
          await a.query(`alter role ${quote(backup)} bypassrls`);
          return 'BYPASSRLS grant accepted; rolled back';
        },
      );
      await attempt(
        'backup_read_all_data',
        'Ask the provider administrator to GRANT pg_read_all_data TO ocmgr_backup WITH INHERIT TRUE; existing-schema grants are insufficient.',
        async () => {
          ensure(backup !== undefined, 'backup role not created');
          await a.query(`grant pg_read_all_data to ${quote(backup)} with inherit true`);
          return 'pg_read_all_data WITH INHERIT TRUE accepted; rolled back';
        },
      );
      // Same conditions/order as doctor/checks.ts backupRoleCheck, assuming backups configured.
      const { rows } = await a.query(
        `select r.rolsuper, r.rolbypassrls,
          b.oid is not null as present, coalesce(b.rolbypassrls, false) as bypass,
          coalesce(pg_has_role(r.oid, b.oid, 'SET'), false) as can_set,
          coalesce(pg_has_role(b.oid, 'pg_read_all_data', 'USAGE'), false) as reads_all
         from pg_roles r left join pg_roles b on b.rolname = $1 where r.rolname = current_user`,
        [backup ?? `${prefix}_backup`],
      );
      const r = rows[0];
      const backupOk = r.can_set && r.bypass && r.reads_all;
      const reason =
        r.can_set && r.bypass
          ? 'backup role bypasses RLS but lacks inherited read access to all schemas'
          : !r.present
            ? 'backup role does not exist'
            : r.rolsuper || r.rolbypassrls
              ? 'dumps fall back to the privileged login; doctor fails this boundary'
              : 'login cannot read past forced RLS and backup role is not privileged; no backup can be taken';
      add(
        'doctor_backup_role',
        backupOk,
        `With a backup destination configured, doctor backup_role would ${backupOk ? 'pass: SET role, BYPASSRLS and inherited reads available' : `fail: ${reason}`}. Without a destination it skips.`,
        backupOk
          ? ''
          : 'Provider administrator must provision BYPASSRLS, pg_read_all_data WITH INHERIT TRUE, and GRANT ocmgr_backup TO the login WITH INHERIT FALSE, SET TRUE. Do not weaken FORCE RLS.',
      );

      await attempt(
        'forced_rls',
        'Require SET ROLE to ocmgr_app and FORCE ROW LEVEL SECURITY; never give the application role BYPASSRLS.',
        async () => {
          const app = roles.get('app');
          ensure(app !== undefined && schemaCreated, 'app role/schema unavailable');
          await a.query(`grant create on schema ${schema} to ${quote(app)}`);
          await a.query(`set local role ${quote(app)}`);
          // The table owner must be constrained too: ordinary ENABLE RLS would fail this test.
          await a.query(`create table ${schema}.rls (workspace text, id integer)`);
          await a.query(`insert into ${schema}.rls values ('one', 1), ('two', 2)`);
          await a.query(`alter table ${schema}.rls enable row level security`);
          await a.query(`alter table ${schema}.rls force row level security`);
          await a.query(
            `create policy tenant_isolation on ${schema}.rls using (workspace = current_setting('ocmgr_drill.workspace', true))`,
          );
          ensure(
            (await a.query(`select * from ${schema}.rls`)).rowCount === 0,
            'unscoped read escaped RLS',
          );
          await a.query("set local ocmgr_drill.workspace = 'one'");
          const visible = await a.query(`select id from ${schema}.rls`);
          ensure(visible.rowCount === 1 && visible.rows[0].id === 1, 'tenant read escaped RLS');
          await a.query('savepoint denied_write');
          let denied = false;
          try {
            await a.query(`insert into ${schema}.rls values ('two', 3)`);
          } catch (error) {
            denied = (error as { code?: string }).code === '42501';
          }
          await a.query('rollback to savepoint denied_write');
          await a.query('release savepoint denied_write');
          ensure(denied, 'cross-tenant write escaped RLS');
          await a.query('reset role');
          return 'SET ROLE works; FORCE RLS constrains even the table owner: unscoped=0, scoped=1, cross-tenant INSERT refused';
        },
      );
    } finally {
      await a.query('rollback'); // All roles, grants, extension installs and RLS tables disappear.
    }

    await probe(
      'direct_advisory_lock',
      'Migrations and backup locks require the direct/session URL, never a transaction pooler.',
      async () => {
        try {
          await a.query('select pg_advisory_lock(hashtextextended($1, 0))', [prefix]);
          const held = await b.query(
            'select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired',
            [prefix],
          );
          ensure(held.rows[0].acquired === false, 'second session acquired held lock');
          const released = await a.query(
            'select pg_advisory_unlock(hashtextextended($1, 0)) as released',
            [prefix],
          );
          ensure(released.rows[0].released === true, 'session did not retain lock');
          const acquired = await b.query(
            'select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired',
            [prefix],
          );
          ensure(acquired.rows[0].acquired === true, 'released lock unavailable');
          return 'session lock survived statements; blocked a second session, then released';
        } finally {
          await a.query('select pg_advisory_unlock_all()');
          await b.query('select pg_advisory_unlock_all()');
        }
      },
    );
    await probe(
      'direct_listen_notify',
      'pg-boss LISTEN/NOTIFY requires the direct/session URL.',
      async () => {
        await a.query(`listen ${schema}`);
        let received = false;
        const onNotification = (msg: pg.Notification) => {
          if (msg.channel === prefix && msg.payload === 'probe') received = true;
        };
        a.on('notification', onNotification);
        try {
          await b.query('select pg_notify($1, $2)', [prefix, 'probe']);
          const deadline = Date.now() + 2000;
          while (!received && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
          ensure(received, 'notification not received');
          return 'notification delivered across two sessions outside a transaction';
        } finally {
          a.off('notification', onNotification);
          await a.query('unlisten *');
        }
      },
    );
    await probe(
      'exported_snapshot',
      'pg_dump --snapshot needs two direct sessions and a live exporting transaction.',
      async () => {
        ensure(schemaCreated, 'scratch schema unavailable');
        await a.query(`create table ${schema}.snapshot_probe (id integer)`);
        await a.query(`insert into ${schema}.snapshot_probe values (1)`);
        try {
          await a.query('begin isolation level repeatable read');
          const exported = await a.query('select pg_export_snapshot() as snapshot');
          const snapshot: string = exported.rows[0].snapshot;
          ensure(/^[0-9A-Fa-f-]+$/.test(snapshot), 'unexpected snapshot identifier');
          await b.query(`insert into ${schema}.snapshot_probe values (2)`);
          await b.query('begin isolation level repeatable read');
          await b.query(`set transaction snapshot '${snapshot}'`);
          ensure(
            (await b.query(`select * from ${schema}.snapshot_probe`)).rowCount === 1,
            'import did not preserve snapshot',
          );
          return 'repeatable-read snapshot exported and imported; later committed row invisible to importer';
        } finally {
          await b.query('rollback');
          await a.query('rollback');
        }
      },
    );
    await probe(
      'concurrent_index',
      'The migrator no-transaction path needs CREATE INDEX CONCURRENTLY on the direct URL.',
      async () => {
        ensure(schemaCreated, 'scratch schema unavailable');
        await a.query(`create table ${schema}.online_probe (id integer)`);
        await a.query(`create index concurrently online_probe_idx on ${schema}.online_probe (id)`);
        const { rows } = await a.query(
          'select indisvalid from pg_index where indexrelid = $1::regclass',
          [`${prefix}.online_probe_idx`],
        );
        ensure(rows[0]?.indisvalid === true, 'index not valid');
        return 'CREATE INDEX CONCURRENTLY outside a transaction produced a valid index';
      },
    );
  } catch (error) {
    add(
      'drill',
      false,
      failure(error),
      'Resolve the preceding failures and rerun against a scratch database.',
    );
  } finally {
    await b.end().catch(() => {});
    await a.query('rollback').catch(() => {});
    if (schemaCreated)
      await probe(
        'cleanup',
        `Remove only schema ${prefix} after inspecting it; rerun the drill.`,
        async () => {
          await a.query(`drop schema ${schema} cascade`);
          return 'scratch schema removed; rollback removed all drill roles and extension installs';
        },
      );
    await a.end().catch(() => {});
  }
  if (pooledUrl) {
    await probe(
      'pooled_connection',
      'Check OCMGR_DRILL_POOLED_URL connectivity; do not use it for session operations.',
      async () => {
        const pooled = client(pooledUrl);
        try {
          await pooled.connect();
          await pooled.query('select 1');
          return 'reachable; intentionally no session-state probes on a potentially shared backend';
        } finally {
          await pooled.end().catch(() => {});
        }
      },
    );
  }
  add(
    'pooled_session_safety',
    true,
    `${pooledUrl ? 'Pooled URL supplied' : 'No pooled URL supplied'} (informational): transaction pooling is UNSAFE for session advisory locks and LISTEN/NOTIFY; exported snapshots and migration/backup paths are direct only.`,
    'A successful query or stable backend PID cannot prove session affinity. Verify pool mode with the provider; this drill never certifies a pooled URL as session-safe.',
  );
  return checks;
}
