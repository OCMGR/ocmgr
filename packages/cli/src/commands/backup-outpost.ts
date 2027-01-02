import { databaseClient } from '@ocmgr/db';
import pg from 'pg';
import { CliError } from '../cli-error.js';
import type { BackupManifest } from './backup-manifest.js';

type Reader = Pick<pg.Client, 'query'>;

/** The three relations created by the pinned Outpost migrator, plus attached
 * partitions inside its schema. The schema and any operator tables keep their owner. */
export async function outpostTableOwners(client: Reader): Promise<Record<string, string>> {
  const { rows } = await client.query<{ name: string; owner: string }>(`
    with recursive vendor(oid) as (
      select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'outpost' and c.relkind in ('r','p')
         and c.relname in ('events','attempts','schema_migrations')
      union
      select c.oid from vendor v join pg_inherits i on i.inhparent = v.oid
        join pg_class c on c.oid = i.inhrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'outpost' and c.relispartition and c.relkind in ('r','p')
    )
    select c.relname as name, pg_get_userbyid(c.relowner) as owner
      from vendor join pg_class c on c.oid = vendor.oid order by c.relname`);
  return Object.fromEntries(rows.map((row) => [row.name, row.owner]));
}

const recover =
  'See https://ocmgr.com/docs/events/operations, “Restoring Outpost delivery tables”, for the DBA procedure.';

export async function checkOutpostOwnership(
  client: Reader,
  manifest: BackupManifest | null,
  selectedRole: string | undefined,
  repair: boolean,
): Promise<void> {
  const actual = await outpostTableOwners(client);
  const expected = manifest?.outpostTables;
  const names = Object.keys(actual);
  if (
    expected &&
    (Object.keys(expected).length !== names.length ||
      names.some((n) => !Object.hasOwn(expected, n)))
  )
    throw new CliError(
      'CONFIG',
      'The restored Outpost tables differ from the backup manifest.',
      recover,
    );
  if (!names.length) return;

  // Old archives have no source ownership evidence. After --no-owner all
  // these tables belong to the restoring login, so guessing could hand the
  // delivery log of a custom installation to an unrelated cluster role.
  const roles = new Set(Object.values(expected ?? (repair ? {} : actual)));
  const owner = selectedRole ?? (roles.size === 1 ? [...roles][0] : undefined);
  if (!owner)
    throw new CliError(
      'CONFIG',
      'This archive does not identify a single Outpost owner. Pass --outpost-role with the intended local role.',
      recover,
    );
  // SET and INHERIT are independent. Inspect every role the owner can become,
  // using its effective privileges (including column grants) on the protected schemas.
  // An extension's own views do not count: pg_stat_statements grants its views to
  // everybody, and hides other roles' queries itself.
  const candidate = await client.query<{ safe: boolean; may_set: boolean }>(
    `with protected_schemas as (
      select oid from pg_namespace
      where nspname in ('public','ops','pgboss','drizzle','analytics','analytics_private')
    )
    select has_schema_privilege(r.oid, n.oid, 'USAGE')
       and has_schema_privilege(r.oid, n.oid, 'CREATE')
       and not exists (
         select from pg_roles p
         where pg_has_role(r.oid, p.oid, 'SET') and (
           p.rolsuper or p.rolbypassrls or p.rolcreaterole or p.rolcreatedb or p.rolreplication
           or pg_has_role(p.oid, n.nspowner, 'USAGE')
           or exists (select from pg_roles b where b.rolname ~ '^pg_' and pg_has_role(p.oid, b.oid, 'USAGE'))
           or exists (select from pg_auth_members m where m.member = p.oid and m.admin_option)
           or exists (select from protected_schemas s where has_schema_privilege(p.oid, s.oid, 'CREATE'))
           or exists (
             select from pg_class c join protected_schemas s on s.oid = c.relnamespace
             where not exists (
               select from pg_depend d
               where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
             ) and case
               when c.relkind = 'S' then has_sequence_privilege(p.oid, c.oid, 'USAGE,SELECT,UPDATE')
               when c.relkind in ('r','p','v','m','f') then
                 has_table_privilege(p.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 or has_any_column_privilege(p.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
                 or case when current_setting('server_version_num')::int >= 170000
                         then has_table_privilege(p.oid, c.oid, 'MAINTAIN') else false end
               else false end
           )
         )
       ) as safe,
            pg_has_role(current_user, r.oid, 'SET') as may_set
       from pg_roles r join pg_namespace n on n.nspname = 'outpost' where r.rolname = $1`,
    [owner],
  );
  if (!candidate.rows[0]?.safe)
    throw new CliError(
      'CONFIG',
      'Outpost needs a restricted local role with USAGE and CREATE on its schema. Select it with --outpost-role.',
      recover,
    );
  const wrong = names.filter((name) => actual[name] !== owner);
  if (!wrong.length) return;
  if (!repair || !candidate.rows[0].may_set)
    throw new CliError(
      'CONFIG',
      'The restored Outpost delivery tables need ownership transferred by an authorized database role.',
      recover,
    );
  for (const table of wrong)
    await client.query(
      `alter table only outpost.${pg.escapeIdentifier(table)} owner to ${pg.escapeIdentifier(owner)}`,
    );
}

export async function restoreOutpostOwners(
  url: string,
  manifest: BackupManifest | null,
  selectedRole?: string,
): Promise<void> {
  const client = databaseClient({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await client.query('begin');
    await client.query('set local search_path = pg_catalog');
    await checkOutpostOwnership(client, manifest, selectedRole, true);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}
