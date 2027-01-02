import { APP_ROLE, databaseClient, SWEEPER_ROLE } from '@ocmgr/db';
import { ANALYTICS_VIEWS } from '@ocmgr/engine';
import type pg from 'pg';
import { CliError } from '../cli-error.js';

// Match the role checks in the member-search migration on a new restore cluster.
// The policy grants this role access across tenants. A serving role must never inherit it.
export const safeMemberSearchRole = `not (r.rolsuper or r.rolcanlogin or r.rolbypassrls
  or r.rolcreaterole or r.rolcreatedb or r.rolreplication)
  and (not pg_catalog.pg_has_role(current_user, r.oid, 'USAGE')
    or (select rolsuper from pg_catalog.pg_roles where rolname = current_user))
  and not exists (select 1 from pg_catalog.pg_roles serving
    where serving.rolname in ('${APP_ROLE}', 'ocmgr_analyst', 'ocmgr_analytics')
      and pg_catalog.pg_has_role(serving.oid, r.oid, 'MEMBER'))`;

/** Restricted object owners, including indexed member search. Older backups can predate them. */
async function ownershipChanges(client: Pick<pg.Client, 'query'>) {
  const { rows } = await client.query<{
    object: string;
    kind: string;
    schema: string;
    role: string;
    safe_role: boolean;
  }>(
    `with objects as (
       select format('%I.%I', n.nspname, c.relname) as object,
              case c.relkind when 'm' then 'materialized view' when 'r' then 'table'
                else 'view' end as kind,
              n.nspname as schema, c.relowner as owner,
              case when c.relkind in ('m', 'r') then $2::text else 'ocmgr_analytics' end as role
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where (n.nspname = 'analytics' and c.relkind = 'v' and c.relname = any($1::text[]))
           or (n.nspname = 'analytics_private' and
               ((c.relkind = 'v' and c.relname in ('organisation_activity_weeks',
                      'organisations_pending_erasure'))
                 or (c.relkind = 'm' and c.relname in ('daily_activity', 'member_months',
                      'contribution_weeks', 'contribution_weeks_v2', 'contribution_weeks_v3',
                      'contribution_weeks_v4', 'contribution_weeks_v5'))
                 or (c.relkind = 'r' and c.relname in ('contribution_days', 'thread_firsts',
                      'contribution_days_dirty', 'thread_firsts_dirty'))))
       union all
       select p.oid::regprocedure::text, 'function', n.nspname, p.proowner,
              case n.nspname when 'analytics' then 'ocmgr_analytics' else $2::text end
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.oid in (to_regprocedure('analytics.mask_metadata(text)'),
                        to_regprocedure('analytics_private.refresh()'),
                        to_regprocedure('analytics_private.is_thread_post(text)'),
                        to_regprocedure('analytics_private.activity_rollups_inserted()'),
                        to_regprocedure('analytics_private.activity_rollups_updated()'))
       union all
       select p.oid::regprocedure::text, 'function', n.nspname, p.proowner,
              'ocmgr_member_search'
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.oid in (to_regprocedure('public.member_search_candidates(text,text,text,text,text)'),
                        to_regprocedure('public.team_email_candidates(text[])'))
     ), checked as (
       select o.*, r.oid as expected_owner, coalesce(
         case when o.role = 'ocmgr_member_search' then ${safeMemberSearchRole}
              else not (r.rolbypassrls or r.rolsuper or r.rolcanlogin) end, false) as safe_role
         from objects o left join pg_roles r on r.rolname = o.role
     ) select * from checked where expected_owner is distinct from owner or not safe_role`,
    [ANALYTICS_VIEWS, SWEEPER_ROLE],
  );
  return rows;
}

export async function verifyAnalyticsOwners(pool: pg.Pool): Promise<string[]> {
  return (await ownershipChanges(pool)).map((row) => row.object);
}

/** Keep the selected target owner for ordinary objects. Restore the roles whose
 * privileges define how analytics and the indexed member-search function run. */
export async function restoreAnalyticsOwners(url: string): Promise<void> {
  const client = databaseClient({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await client.query('begin');
    await client.query('set local search_path = pg_catalog');
    const changes = await ownershipChanges(client);
    const temporaryGrants = new Set<string>();
    for (const change of changes) {
      if (!change.safe_role)
        throw new CliError(
          'CONFIG',
          `Missing or unsafe database object owner role ${change.role}.`,
        );
      // A non-superuser may transfer an object only if the new owner can
      // create in its schema. The migrations grant CREATE for the transfer
      // and revoke it before commit; preserve any pre-existing grant.
      const grant = `create on schema ${change.schema}`;
      const { rows } = await client.query<{ allowed: boolean }>(
        "select has_schema_privilege($1::name, $2::text, 'CREATE') as allowed",
        [change.role, change.schema],
      );
      if (!rows[0]?.allowed) {
        await client.query(`grant ${grant} to ${change.role}`);
        temporaryGrants.add(`revoke ${grant} from ${change.role}`);
      }
      await client.query(`alter ${change.kind} ${change.object} owner to ${change.role}`);
    }
    for (const revoke of temporaryGrants) await client.query(revoke);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}
