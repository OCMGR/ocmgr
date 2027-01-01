import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

export const OrganisationExclusionView = z.object({
  excludedAt: z.iso.datetime(),
  excludedBy: z.object({ type: z.string(), id: z.string().nullable() }),
  reason: z.string().nullable(),
});

export function excludedOrganisationSql(key: SQL): SQL {
  return sql`exists (select 1 from organisation_exclusions ex where ex.key = ${key} and ex.ended_at is null)`;
}

/** Reversible exclusions and aliases keep their annotations outside the directory. */
export function listedOrganisationSql(key: SQL): SQL {
  return sql`(not exists (select 1 from organisation_aliases a where a.alias_key = ${key} and a.removed_at is null)
    and not ${excludedOrganisationSql(key)})`;
}

export async function organisationExclusion(tx: TenantTx, key: string) {
  const t = schema.organisationExclusions;
  const [row] = await tx
    .select({
      excludedAt: t.excludedAt,
      excludedByType: t.excludedByType,
      excludedById: t.excludedById,
      reason: t.reason,
    })
    .from(t)
    .where(and(eq(t.key, key), isNull(t.endedAt)));
  return row
    ? {
        excludedAt: row.excludedAt.toISOString(),
        excludedBy: { type: row.excludedByType, id: row.excludedById },
        reason: row.reason,
      }
    : undefined;
}
