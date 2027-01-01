import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { carrierIdentitySql } from './carriers.js';
import { maskEmailValues } from './email-masking.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from './team-state.js';

const {
  reviewItems,
  identities,
  memberProfiles,
  organisations,
  organisationMembers,
  segments,
  segmentMemberships,
  members,
} = schema;

export interface ReviewMergePreview {
  member: { name: string; sources: string[]; organisation?: { key: string; name: string } };
  segments: { entered: SegmentPreview[]; left: SegmentPreview[] };
}
interface SegmentPreview {
  id: string;
  name: string;
  before: number;
  after: number;
}

async function segmentSnapshot(tx: TenantTx, memberIds: string[]) {
  const settings = await getWorkspaceSettings(tx);
  return tx
    .select({
      id: segments.id,
      name: segments.name,
      count: sql<number>`count(${members.id})::int`,
      holders: sql<
        string[]
      >`coalesce(array_agg(${members.id}) filter (where ${inArray(members.id, memberIds)}), '{}'::uuid[])`,
    })
    .from(segments)
    .leftJoin(
      segmentMemberships,
      and(eq(segmentMemberships.segmentId, segments.id), isNull(segmentMemberships.leftAt)),
    )
    .leftJoin(
      members,
      and(
        eq(members.id, segmentMemberships.memberId),
        eq(members.status, 'active'),
        sql`not ${isOutsideCommunitySetSql(settings, sql`${members.id}`)}`,
      ),
    )
    .where(isNull(segments.deletedAt))
    .groupBy(segments.id, segments.name)
    .orderBy(segments.id);
}

/** Only counts and memberships for this pair, never other members' personal data. */
export async function reviewSegmentSnapshot(tx: TenantTx, reviewItemId: string) {
  const [item] = await tx
    .select({ a: reviewItems.aIdentityId, b: reviewItems.bIdentityId })
    .from(reviewItems)
    .where(eq(reviewItems.id, reviewItemId));
  if (!item) return [];
  const rows = await tx
    .select({ memberId: identities.memberId })
    .from(identities)
    .where(inArray(identities.id, [item.a, item.b]));
  return segmentSnapshot(
    tx,
    rows.map((row) => row.memberId),
  );
}

export async function reviewMergePreview(
  tx: TenantTx,
  memberId: string,
  before: Awaited<ReturnType<typeof reviewSegmentSnapshot>>,
): Promise<ReviewMergePreview> {
  // Select only the name from the golden record: a preview never reads addresses.
  const [profile] = await tx
    .select({ name: sql<unknown>`${memberProfiles.attrs}->'name'` })
    .from(memberProfiles)
    .where(eq(memberProfiles.memberId, memberId));
  const sources = await tx
    .selectDistinct({ source: identities.sourceKind })
    .from(identities)
    .where(
      and(eq(identities.memberId, memberId), sql`not ${carrierIdentitySql(sql`${identities}`)}`),
    )
    .orderBy(identities.sourceKind);
  const [organisation] = await tx
    .select({ key: organisations.key, name: organisations.name })
    .from(organisationMembers)
    .innerJoin(organisations, eq(organisations.id, organisationMembers.organisationId))
    .where(
      and(
        eq(organisationMembers.memberId, memberId),
        eq(organisationMembers.erasurePending, false),
      ),
    )
    .orderBy(organisations.key)
    .limit(1);
  const after = new Map((await segmentSnapshot(tx, [memberId])).map((row) => [row.id, row]));
  const changes: ReviewMergePreview['segments'] = { entered: [], left: [] };
  for (const row of before) {
    const next = after.get(row.id);
    if (!next) continue;
    const change = { id: row.id, name: row.name, before: row.count, after: next.count };
    // Entry means the survivor gains membership (including adoption). Departure
    // means neither original member's membership survives the merge.
    const wasIn = row.holders.includes(memberId);
    const isIn = next.holders.includes(memberId);
    if (!wasIn && isIn) changes.entered.push(change);
    if (row.holders.length > 0 && !isIn) changes.left.push(change);
  }
  const name = Array.isArray(profile?.name) ? profile.name[0] : profile?.name;
  return maskEmailValues({
    member: {
      name: typeof name === 'string' ? name : 'Unnamed member',
      sources: sources.map((row) => row.source),
      ...(organisation ? { organisation } : {}),
    },
    segments: changes,
  });
}
