import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { UUID } from './label-helpers.js';
import { organisationReadySql } from './organisation-erasure.js';
import { excludedOrganisationSql } from './organisation-exclusion-state.js';
import { organisationKeyOf } from './organisation-key.js';

/**
 * A caller's organisation reference — a key, an id, or a live alias of either —
 * as the canonical key, in SQL. One expression for every surface that takes an
 * organisation, so an alias cannot resolve on one and select nobody on another
 * (ADR 0037). The normaliser remains a leaf; this owns the tenant lookup.
 */
export function resolvedOrganisationKeySql(reference: string): SQL {
  const key = organisationKeyOf(reference);
  // Seek one UUID in (workspace_id,id) order. A plain equality can use an
  // unrelated workspace index and scan the entire tenant after a fresh import.
  const keyForReference = UUID.test(key)
    ? sql`coalesce((select key from organisations
        where id between ${key}::uuid and ${key}::uuid and ${organisationReadySql(sql`id`)}
        order by id limit 1), ${key})`
    : sql`${key}::text`;
  return sql`(select coalesce(a.canonical_key, k.key)
    from (select ${keyForReference} as key) k
    left join organisation_aliases a on a.alias_key = k.key and a.removed_at is null
      and not ${excludedOrganisationSql(sql`k.key`)})`;
}

export async function resolveOrganisationKey(tx: TenantTx, reference: string): Promise<string> {
  return (
    (await tx.execute<{ key: string }>(sql`select ${resolvedOrganisationKeySql(reference)} as key`))
      .rows[0]?.key ?? organisationKeyOf(reference)
  );
}
