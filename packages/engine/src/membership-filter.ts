import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';

/** Membership and its parent can be analyzed independently. Probe whole
 * relations only; a selective filter is not evidence of stale statistics. */
export async function underestimatedMembership(
  tx: TenantTx,
  kind: 'tags' | 'organisation' | 'segment',
  activity = false,
): Promise<boolean> {
  const relations = [
    ...(activity ? [schema.activityEvents, schema.identities] : [schema.members]),
    ...(kind === 'tags'
      ? [schema.memberTags, schema.tags]
      : kind === 'organisation'
        ? [schema.organisationMembers, schema.organisations]
        : [schema.segmentMemberships]),
  ];
  return anyEstimateDisproved(
    tx,
    relations.map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'membership_filter_sample',
    })),
  );
}

/** Shared by legacy search and native member list/export. Names and IDs are
 * alternatives, blank-only input fails closed, and deleted tags never match. */
export function memberTagFilter(namesIn: readonly string[], bounded = false): SQL {
  const names = namesIn.map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) return sql`false`;
  const list = (each: (name: string) => SQL): SQL => sql.join(names.map(each), sql`, `);
  const wantedNames = list((name) => sql`lower(${name}::text)`);
  const wantedIds = list((name) => sql`${name.toLowerCase()}`);
  // Resolve the live vocabulary once in the same statement. Repeating even
  // small tag-table lookups for every member would amplify stale statistics.
  if (bounded)
    return sql`exists (select 1 from ${schema.memberTags} mt
    where mt.workspace_id = m.workspace_id and mt.member_id = m.id
      and mt.tag_id = any(array(
        select tg.id from ${schema.tags} tg where tg.deleted_at is null
          and (lower(tg.name) in (${wantedNames}) or tg.id::text in (${wantedIds}))
      )) offset 0)`;
  return sql`exists (select 1 from ${schema.memberTags} mt
    join ${schema.tags} tg on tg.id = mt.tag_id
    where mt.member_id = m.id and tg.deleted_at is null
      and (lower(tg.name) in (${wantedNames}) or tg.id::text in (${wantedIds})))`;
}

export interface MemberFilterRecovery {
  tags?: boolean;
  organisation?: boolean;
}

export async function memberFilterRecovery(
  tx: TenantTx,
  options: { tags?: readonly string[]; organisation?: string },
): Promise<MemberFilterRecovery> {
  return {
    tags: !!options.tags?.some((tag) => tag.trim()) && (await underestimatedMembership(tx, 'tags')),
    organisation:
      !!options.organisation?.trim() && (await underestimatedMembership(tx, 'organisation')),
  };
}
