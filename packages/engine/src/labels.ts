/**
 * Tags, segments and custom fields: the read and write use-cases every surface
 * shares (ADR 0023).
 *
 * These are the engine half of nine MCP tools, nine CLI commands and nine `/v1`
 * routes, plus the Common Room compat layer's `tags`, `segments` and
 * `customFields`. Each function takes a `TenantTx` and does one thing, as
 * everything else in this package does.
 *
 * Three rules run through the file:
 *
 * 1. **Labels are member-level.** Everything here is keyed on a member id, and
 *    every member id is resolved through `resolveMemberId` first, so an id that
 *    a merge moved keeps working.
 * 2. **Labels never reach the matcher.** Nothing here writes an observation, a
 *    blocking key or a link. A shared tag is not evidence that two accounts are
 *    the same person (ADR 0008), and the only way to keep that true is for the
 *    matcher to have no way of seeing one.
 * 3. **A name is a name.** Tags and segments are addressed by uuid *or* by
 *    name, case-insensitively, because a push and a CLI call and a CSV column
 *    all say "champion" and none of them knows a uuid.
 */
import {
  type Actor,
  checkExpected,
  customFieldValueProblem,
  type Expected,
  type LabelAssertion,
  segmentReferencesTag,
} from '@ocmgr/core';
import {
  anyEstimateDisproved,
  clockNow,
  identityWindows,
  lockSegmentRows,
  lockWorkspace,
  replaceCustomValues,
  requireGraphFence,
  schema,
  type TenantTx,
  withPlanRecovery,
} from '@ocmgr/db';
import type { MemberUpdateDeltas } from '@ocmgr/events';
import { recordEvents } from '@ocmgr/events';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { agentPrivacyMode } from './agent-privacy.js';
import { chunk } from './chunk.js';
import { commonRoomFieldKeys, customValueItems, itemsText } from './commonroom-fields.js';
import { BULK_MEMBER_LIMIT, TEAM_TAG } from './constants.js';
import { auditDecision } from './decision-audit.js';
import { erasedGuard, notErasedActivitySetSql } from './erasedGuard.js';
import {
  BulkLimitError,
  CustomFieldSubjectError,
  RequestRefusedError,
  ReservedTagError,
  TagNotFoundError,
} from './errors.js';
import { addMemberDeltas, tagDeltas } from './event-deltas.js';
import { recordMembersUpdated, recordMembersUpdatedByKind } from './events-hooks.js';
import { lockIdentityMembers } from './ingest-member-locks.js';
import { SegmentDefinitionWrite } from './ingest-transaction.js';
import { actorColumns, iso, UUID } from './label-helpers.js';
import { isAscii, lowerNames } from './lower-names.js';
import { resolveMemberId, resolveMemberIds } from './member-resolution.js';
import { dissolveOrphanedOrganisations } from './organisation-dissolution.js';
import { listedOrganisationSql } from './organisation-exclusion-state.js';
import { organisationSetTagAvailabilityChanged } from './organisation-sets.js';
import { organisationTagsChanged } from './organisation-tags-changed.js';
import { markDerivedDirty } from './profile-dirty.js';
import { clampLimit, decodeCursor, encodeCursor, likeEscape } from './query-helpers.js';
import { filterReferences, pinLegacyFilterReferences } from './segment-filter-references.js';
import {
  evaluateSegmentsFor,
  INLINE_MEMBER_LIMIT,
  openExplicitMemberships,
  recoverBrokenSegments,
} from './segment-membership.js';
import { getSegment, storeSegment } from './segment-store.js';
import { createSegment, type SegmentView } from './segments.js';
import { teamMembershipChanged } from './team-membership-changed.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  type WorkspaceSettingsView,
} from './team-state.js';

const {
  activityTags,
  auditEvents,
  customFields,
  labelDuplicates,
  memberCustomValues,
  memberTags,
  organisationTags,
  segmentMembers,
  segments,
  tags,
} = schema;

export const isReservedTeamTag = (name: string): boolean => name.trim().toLowerCase() === TEAM_TAG;

/** Served callers pass their admin scope; terminal calls retain operator access. */
export async function assertTeamTagAdmin(tx: TenantTx, tag: string, admin = true): Promise<void> {
  if (admin) return;
  const name = tag.trim();
  if (!isReservedTeamTag(name)) {
    // Names resolve by case-insensitive equality. Only a UUID can refer
    // indirectly to the reserved tag.
    if (!UUID.test(name)) return;
    const [row] = await tx.select({ name: tags.name }).from(tags).where(eq(tags.id, name));
    if (!row || !isReservedTeamTag(row.name)) return;
  }
  throw new RequestRefusedError('FORBIDDEN', 'The reserved team tag needs the admin scope.');
}

/** Whether a rename changes case only. Postgres decides that for other than ASCII letters. */
const sameName = (a: string, b: string): boolean =>
  a.trim() === b.trim() ||
  (isAscii(a) && isAscii(b) && a.trim().toLowerCase() === b.trim().toLowerCase());

/** Value types a custom field may declare — Common Room's vocabulary, plus `enum`. */
export const CUSTOM_FIELD_VALUE_TYPES = [
  'string',
  'url',
  'int',
  'number',
  'date',
  'boolean',
  'enum',
] as const;
export type CustomFieldValueType = (typeof CUSTOM_FIELD_VALUE_TYPES)[number];

/** Entity kinds a tag or segment can be attached to. Only `contact` is real today. */
export const ENTITY_TYPES = ['contact', 'organization', 'activity', 'object'] as const;

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

export interface TagView {
  id: string;
  name: string;
  description?: string;
  entityTypes: string[];
  /** Members carrying this tag. */
  memberCount: number;
  organisationCount: number;
  activity_count: number;
  createdAt: string;
  deletedAt?: string;
  archivedAt?: string;
}

export interface ListTagsOptions {
  /** Case-insensitive substring of the name. */
  query?: string;
  entityType?: string;
  /** Legacy v2 offsets count the list before entity-type filtering. */
  legacyUnfilteredCursor?: boolean;
  /** Soft-deleted tags are hidden unless asked for. */
  includeDeleted?: boolean;
  limit?: number;
  cursor?: string;
}

export interface ListTagsResult {
  tags: TagView[];
  total: number;
  limit: number;
  nextCursor?: string;
}

interface TagRow {
  [column: string]: unknown;
  id: string;
  name: string;
  description: string | null;
  entity_types: string[];
  member_count: number;
  organisation_count: number;
  activity_count: number;
  created_at: Date | string;
  deleted_at: Date | string | null;
}

function tagView(row: TagRow): TagView {
  return {
    id: row.id,
    name: row.name,
    ...(row.description !== null ? { description: row.description } : {}),
    entityTypes: normaliseTagEntityTypes(row.entity_types),
    memberCount: row.member_count,
    organisationCount: row.organisation_count,
    activity_count: row.activity_count,
    createdAt: iso(row.created_at),
    ...(row.deleted_at !== null
      ? { deletedAt: iso(row.deleted_at), archivedAt: iso(row.deleted_at) }
      : {}),
  };
}

/** A thread is visible if any participant is in the community. A tag may
 * still be on a reply that arrived before its root. Probe the rest of the
 * thread only when the event holding the tag is itself outside the community. */
async function tagActivityCountSql(
  tx: TenantTx,
  settings: WorkspaceSettingsView,
): Promise<{ sql: SQL; bounded: boolean }> {
  const bounded = await anyEstimateDisproved(
    tx,
    [schema.activityTags, schema.activityEvents, schema.identities].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'tag_activity_count_sample',
    })),
  );
  const joins = bounded
    ? sql`cross join lateral (
    select ae.id, ae.identity_id, ae.workspace_id, ae.connection_id, ae.thread_ref from activity_events ae
    where ae.workspace_id = atg.workspace_id and ae.id = atg.activity_event_id offset 0
  ) ae cross join lateral (
    select ai.member_id from identities ai
    where ai.workspace_id = ae.workspace_id and ai.id = ae.identity_id offset 0
  ) ai`
    : sql`join activity_events ae on ae.id = atg.activity_event_id join identities ai on ai.id = ae.identity_id`;
  // OFFSET 0 also stops the planner from hashing every thread in the workspace
  // to answer for the few events that reach this probe.
  const peers = bounded
    ? sql`activity_events peer cross join lateral (
      select pi.member_id from identities pi
      where pi.workspace_id = peer.workspace_id and pi.id = peer.identity_id offset 0
    ) pi`
    : sql`activity_events peer join identities pi on pi.id = peer.identity_id`;
  return {
    bounded,
    sql: sql`(select count(*)::int from (
      select distinct ae.connection_id, ae.thread_ref, case when ae.thread_ref is null then ae.id end
      from activity_tags atg ${joins}
      where atg.tag_id = t.id and atg.removed_at is null
        ${bounded ? sql`and atg.workspace_id = t.workspace_id` : sql``}
        and (not ${isOutsideCommunitySetSql(settings, sql`ai.member_id`)}
          or (ae.thread_ref is not null and exists (
            select 1 from ${peers}
            where peer.workspace_id = ae.workspace_id and peer.connection_id = ae.connection_id
              and peer.thread_ref = ae.thread_ref
              and not ${isOutsideCommunitySetSql(settings, sql`pi.member_id`)}
              and ${notErasedActivitySetSql(sql`pi.member_id`, sql`peer.identity_id`)}
            ${bounded ? sql`offset 0` : sql``}
          )))
    ) conversations)`,
  };
}

// Include live uses alongside declared kinds, including assignments made
// before the directory knew about that kind. Use the same test before paging.
function tagUseSql(type: string): SQL {
  switch (type) {
    case 'contact':
      return sql`exists (select 1 from ${memberTags} mt where mt.tag_id = t.id)`;
    case 'organization':
      return sql`exists (select 1 from ${organisationTags} ot where ot.tag_id = t.id)`;
    case 'activity':
      return sql`exists (select 1 from ${activityTags} atg where atg.tag_id = t.id and atg.removed_at is null)`;
    default:
      return sql`false`;
  }
}

function tagColumns(activityCount: SQL): SQL {
  return sql`t.id, t.name, t.description, t.created_at, t.deleted_at,
    t.entity_types || array_remove(array[
      case when ${tagUseSql('contact')} then 'contact' end,
      case when ${tagUseSql('organization')} then 'organization' end,
      case when ${tagUseSql('activity')} then 'activity' end
    ], null) as entity_types,
    (select count(*)::int from ${memberTags} mt where mt.tag_id = t.id) as member_count,
    (select count(*)::int from ${organisationTags} ot join ${schema.organisations} o on o.id = ot.organisation_id
      where ot.tag_id = t.id and ${listedOrganisationSql(sql`o.key`)}) as organisation_count,
    ${activityCount} as activity_count`;
}

export async function listTags(
  tx: TenantTx,
  options: ListTagsOptions = {},
): Promise<ListTagsResult> {
  const settings = await getWorkspaceSettings(tx);
  const limit = clampLimit(options.limit);
  let offset = decodeCursor(options.cursor);
  const parts = [sql`true`];
  if (options.includeDeleted !== true) parts.push(sql`t.deleted_at is null`);
  const q = options.query?.trim();
  if (q !== undefined && q !== '') parts.push(sql`t.name ilike ${`%${likeEscape(q)}%`}`);
  if (options.entityType !== undefined) {
    const type = TAG_ENTITY_ALIASES.get(options.entityType) ?? options.entityType;
    const spellings = [type];
    for (const [alias, canonical] of TAG_ENTITY_ALIASES) {
      if (canonical === type) spellings.push(alias);
    }
    const matchesType = sql`(t.entity_types && ${sql.param(spellings)}::text[] or ${tagUseSql(type)})`;
    if (options.legacyUnfilteredCursor && offset > 0) {
      // Translate unfiltered offsets to resume at the same tag. Filtered
      // cursors already count matching rows and skip this translation.
      const [skipped] = (
        await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from (
          select t.id, t.entity_types from ${tags} t where ${sql.join(parts, sql` and `)}
          order by lower(t.name), t.id limit ${offset}
        ) t where ${matchesType}
      `)
      ).rows;
      offset = skipped?.n ?? 0;
    }
    parts.push(matchesType);
  }
  const where = sql.join(parts, sql` and `);
  const [count] = (
    await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from ${tags} t where ${where}
    `)
  ).rows;
  const activityCount = await tagActivityCountSql(tx, settings);
  // Proven stale estimates inflate these indexed probes' cost enough to
  // trigger JIT even for one assigned event. Keep the indexed shape: forcing
  // hash joins regresses narrow tags and mixed pages in larger workspaces.
  const rows = await withPlanRecovery(
    tx,
    activityCount.bounded && 'jit',
    async () =>
      (
        await tx.execute<TagRow>(sql`
      select ${tagColumns(activityCount.sql)}
      from ${tags} t
      where ${where}
      order by lower(t.name), t.id
      limit ${limit} offset ${offset}
    `)
      ).rows,
  );
  const total = count?.n ?? 0;
  const result: ListTagsResult = { tags: rows.map(tagView), total, limit };
  if (offset + rows.length < total && rows.length > 0) {
    result.nextCursor = encodeCursor(offset + rows.length);
  }
  return result;
}

/** One tag, by uuid or by name (case-insensitively). Throws if there is none. */
export async function getTag(tx: TenantTx, tag: string): Promise<TagView> {
  const row = await findTagRow(tx, tag);
  if (row === undefined) throw new TagNotFoundError(tag);
  return tagView(row);
}

/**
 * Which of these strings are, whole, the name of a live tag — answered
 * trimmed and lower-cased, the comparison every tag filter makes.
 *
 * For the one surface that has to ask: a query string. `?tag=a,b` is a list
 * of two names, but nothing stops a tag being *called* "Speaker, 2024" (a
 * Common Room migration brings such names in), and splitting that one at the
 * comma would filter by two tags nobody chose — or, on the activity feed,
 * refuse the request over an "unknown tag". `apps/api` asks this first and
 * leaves a value that names a tag whole.
 */
export async function liveTagNames(tx: TenantTx, values: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(values.map((v) => v.trim()).filter((v) => v !== ''))];
  if (wanted.length === 0) return new Set();
  const { rows } = await tx.execute<{ name: string }>(sql`
    select wanted.name from unnest(${sql.param(wanted)}::text[]) as wanted(name)
    where exists (
      select 1 from ${tags} t where t.deleted_at is null and lower(t.name) = lower(wanted.name)
    )`);
  return new Set(rows.map((r) => r.name));
}

/** The ID-first lookup is shared by full views and internal references. */
function tagLookupSql(tag: string) {
  /*
   * A uuid-shaped string is an id first and a name second. Trying only the
   * id would make an existing tag named like a uuid impossible to find.
   *
   * Postgres lower-cases both sides. JavaScript answers differently for some
   * letters ("İ", or a capital sigma that ends a word), and a name the unique
   * index refuses but this lookup misses can be neither found nor created.
   */
  const byId = UUID.test(tag);
  return {
    match: byId
      ? sql`(t.id = ${tag}::uuid or lower(t.name) = lower(${tag}::text))`
      : sql`lower(t.name) = lower(${tag}::text)`,
    order: byId ? sql`order by (t.id = ${tag}::uuid) desc` : sql``,
  };
}

/** Resolve a filter reference without computing the tag view's usage counts. */
export async function getTagReference(tx: TenantTx, tag: string) {
  const lookup = tagLookupSql(tag);
  const [row] = (
    await tx.execute<{ id: string; deleted_at: Date | null }>(sql`
    select t.id, t.deleted_at from ${tags} t
    where ${lookup.match} ${lookup.order} limit 1
  `)
  ).rows;
  if (row === undefined) throw new TagNotFoundError(tag);
  // Do not filter deleted rows before ID precedence has been resolved.
  return { id: row.id, deletedAt: row.deleted_at };
}

async function findTagRow(tx: TenantTx, tag: string): Promise<TagRow | undefined> {
  const settings = await getWorkspaceSettings(tx);
  const lookup = tagLookupSql(tag);
  const activityCount = await tagActivityCountSql(tx, settings);
  const [row] = await withPlanRecovery(
    tx,
    activityCount.bounded && 'jit',
    async () =>
      (
        await tx.execute<TagRow>(sql`
      select ${tagColumns(activityCount.sql)}
      from ${tags} t
      where ${lookup.match}
      ${lookup.order}
      limit 1
    `)
      ).rows,
  );
  return row;
}

/**
 * The tag a write names, creating it when the name is new. A uuid that names
 * no tag is refused rather than turned into a tag called that uuid, as
 * `tagActivity` refuses it: it is a stale or mistyped id, not a name.
 */
async function tagToApply(
  tx: TenantTx,
  tag: string,
  actor: Actor | undefined,
): Promise<{ id: string; name: string }> {
  const existing = await findTagRow(tx, tag);
  if (existing !== undefined && existing.deleted_at === null)
    return { id: existing.id, name: existing.name };
  if (existing === undefined && UUID.test(tag.trim())) throw new TagNotFoundError(tag);
  return createTag(tx, {
    name: existing?.name ?? tag,
    ...(actor !== undefined ? { actor } : {}),
  });
}

/** Other names for the two entity types: input aliases, never a further type. */
const TAG_ENTITY_ALIASES: ReadonlyMap<string, string> = new Map([
  ['member', 'contact'],
  ['organisation', 'organization'],
  ['company', 'organization'],
]);
export function normaliseTagEntityTypes(types: readonly string[]): string[] {
  return [...new Set(types.map((type) => TAG_ENTITY_ALIASES.get(type) ?? type))];
}

export interface CreateTagInput {
  admin?: boolean;
  name: string;
  description?: string;
  entityTypes?: readonly string[];
  actor?: Actor;
}

/**
 * Create a tag, or return the one that already has the name.
 *
 * Idempotent on purpose: a push, an import and a CLI call all say "champion",
 * and the second of them getting a 409 would make every one of those paths
 * carry its own "does it exist yet" round trip. A revived soft-deleted tag
 * keeps its id, so the assignments and audit rows that name it still resolve.
 */
export async function createTag(
  tx: TenantTx,
  input: CreateTagInput,
): Promise<
  TagView & {
    created: boolean;
    restored?: boolean;
    affectedSegments?: { id: string; name: string }[];
  }
> {
  const { row, created, restored } = await ensureTag(tx, input);
  if (!created)
    return {
      ...(await getTag(tx, row.id)),
      created: false,
      ...(restored
        ? { restored: true, affectedSegments: await segmentsUsingTag(tx, row.id) }
        : { restored: false }),
    };
  // A new definition has no assignments. Returning the inserted row avoids
  // rereading counts and workspace settings on every imported tag definition.
  return {
    created: true,
    id: row.id,
    name: row.name,
    ...(row.description !== null ? { description: row.description } : {}),
    entityTypes: normaliseTagEntityTypes(row.entityTypes),
    memberCount: 0,
    organisationCount: 0,
    activity_count: 0,
    createdAt: iso(row.createdAt),
  };
}

async function liveTagById(tx: TenantTx, id: string) {
  const [row] = await tx
    .select()
    .from(tags)
    .where(and(eq(tags.id, id), isNull(tags.deletedAt)))
    .limit(1);
  return row;
}

/** Imports need the definition, not usage counts or their plan-recovery probes. */
async function ensureTag(
  tx: TenantTx,
  input: CreateTagInput,
  deferRecovery = false,
  retried = false,
): Promise<{ row: typeof tags.$inferSelect; created: boolean; restored?: boolean }> {
  await assertTeamTagAdmin(tx, input.name, input.admin);
  const name = input.name.trim();
  if (UUID.test(name)) throw new RequestRefusedError('USAGE', 'a tag name cannot be a UUID');
  // `USAGE`, not a bare `TypeError`: the schemas accept "  ", and an
  // unclassified error would answer a blank name with INTERNAL — "a bug in ocmgr".
  if (name.length === 0) throw new RequestRefusedError('USAGE', 'a tag needs a name');
  const fenceMode = await requireGraphFence(tx, 'labels.ensure');
  const [existing] = await tx
    .select()
    .from(tags)
    .where(sql`lower(${tags.name}) = lower(${name}::text)`)
    .limit(1);
  if (existing !== undefined) {
    if (existing.deletedAt === null) return { row: existing, created: false };
    // Revival changes filter compilation for the whole workspace, even when
    // no broken marker has been written yet. Retry before changing the row.
    if (fenceMode === 'shared') throw new SegmentDefinitionWrite();
    const [revived] = await tx
      .update(tags)
      .set({ deletedAt: null, updatedAt: new Date() })
      .where(eq(tags.id, existing.id))
      .returning();
    if (revived === undefined) throw new Error('tag revival returned no row');
    await auditDecision(
      tx,
      'tag.created',
      { tagId: existing.id, name: existing.name },
      { ...(input.actor !== undefined ? { actor: input.actor } : {}), after: { revived: true } },
    );
    // A filter naming it may compile again.
    await organisationSetTagAvailabilityChanged(tx, revived.id, deferRecovery);
    if (!deferRecovery) await recoverBrokenSegments(tx);
    return { row: revived, created: false, restored: true };
  }
  // New definitions take unique-index locks. Two pages can discover tags and
  // fields in opposite orders; retry exclusive before taking any such lock.
  if (fenceMode === 'shared') throw new SegmentDefinitionWrite();
  const [row] = await tx
    .insert(tags)
    .values({
      name,
      description: input.description ?? null,
      ...(input.entityTypes !== undefined
        ? { entityTypes: normaliseTagEntityTypes(input.entityTypes) }
        : {}),
      ...actorColumns(input.actor),
    })
    .onConflictDoNothing()
    .returning();
  if (row === undefined) {
    // Look once more, never in a loop: this transaction holds the workspace's
    // exclusive fence, so a name that is taken but cannot be found stays so.
    if (retried) throw new Error('a tag name is taken but cannot be found');
    return ensureTag(tx, input, deferRecovery, true);
  }
  await auditDecision(
    tx,
    'tag.created',
    { tagId: row.id, name: row.name },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  // A filter naming it may compile again.
  if (!deferRecovery) await recoverBrokenSegments(tx);
  return { row, created: true };
}

export interface UpdateTagInput {
  expected?: Expected | undefined;
  admin?: boolean;
  tag: string;
  name?: string;
  description?: string;
  entityTypes?: readonly string[];
  actor?: Actor;
}

export async function updateTag(tx: TenantTx, input: UpdateTagInput): Promise<TagView> {
  await assertTeamTagAdmin(tx, input.tag, input.admin);
  if (input.name !== undefined) await assertTeamTagAdmin(tx, input.name, input.admin);
  // The same rule `createTag` applies: a rename to "  " would store a tag
  // whose name is the empty string.
  if (input.name !== undefined && UUID.test(input.name.trim()))
    throw new RequestRefusedError('USAGE', 'a tag name cannot be a UUID');
  if (input.name !== undefined && input.name.trim().length === 0) {
    throw new RequestRefusedError('USAGE', 'a tag needs a name');
  }
  // A rename re-evaluates segments below, which every such caller does locked.
  await lockWorkspace(tx, 'exclusive', 'labels.update');
  const row = await findTagRow(tx, input.tag);
  if (row === undefined) throw new TagNotFoundError(input.tag);
  checkExpected(input.expected, row, [], (key, v) =>
    key === 'name' && typeof v === 'string' ? v.trim() : v,
  );
  if (input.name !== undefined && !sameName(row.name, input.name)) {
    if (isReservedTeamTag(row.name)) throw new ReservedTagError(row.name, 'renamed');
    if (isReservedTeamTag(input.name))
      throw new ReservedTagError(input.name, 'taken by another tag');
    await pinLegacyFilterReferences(tx);
  }
  await tx
    .update(tags)
    .set({
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.entityTypes !== undefined
        ? { entityTypes: normaliseTagEntityTypes(input.entityTypes) }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(tags.id, row.id));
  if (input.name !== undefined && !sameName(row.name, input.name)) {
    /*
     * Stored filters pin the tag id; a rename changes no membership. The
     * evaluation below also keeps legacy materialisations current, after old
     * name references were pinned before the rename.
     *
     * The name is also what a sink maps (`/tags`, on a member and on an
     * organisation), so every carrier's copy elsewhere now holds a tag that
     * no longer exists under that name: each carrier says its tags changed,
     * as a tag put on or taken off them would.
     */
    const carriers = (
      await tx
        .select({ memberId: memberTags.memberId })
        .from(memberTags)
        .where(eq(memberTags.tagId, row.id))
    ).map((r) => r.memberId);
    await recordMembersUpdated(tx, carriers, ['tags'], undefined, {
      ...tagDeltas(row, true),
      ...tagDeltas({ id: row.id, name: input.name.trim() }, false),
    });
    const affected = new Set(carriers.slice(0, INLINE_MEMBER_LIMIT + 1));
    const orgs = await tx
      .selectDistinct({ organisationId: organisationTags.organisationId })
      .from(organisationTags)
      .where(eq(organisationTags.tagId, row.id));
    for (const org of orgs) await organisationTagsChanged(tx, org.organisationId, affected);
    await evaluateSegmentsFor(tx, [...affected], { by: 'tag.renamed' });
  }
  await auditDecision(
    tx,
    'tag.updated',
    { tagId: row.id, name: input.name?.trim() ?? row.name },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  return getTag(tx, row.id);
}

export interface DeleteTagResult {
  id: string;
  name: string;
  deletedAt?: string;
  dryRun: boolean;
  affectedSegments: { id: string; name: string }[];
  /** Assignments removed with it. */
  members: number;
  /** Organisation assignments removed with it (ADR 0023: assignments are state). */
  organisations: number;
}

/** Resolve exactly the tag operands, including legacy names and automatic status filters. */
async function segmentsUsingTag(
  tx: TenantTx,
  tagId: string,
): Promise<{ id: string; name: string }[]> {
  const rows = await tx
    .select({
      id: schema.segments.id,
      name: schema.segments.name,
      definition: schema.segments.definition,
      statuses: schema.segments.statuses,
    })
    .from(schema.segments)
    .where(isNull(schema.segments.deletedAt));
  const resolve = filterReferences(tx, 'legacy');
  const affected: { id: string; name: string }[] = [];
  for (const row of rows)
    if (
      segmentReferencesTag(await resolve(row.definition), tagId) ||
      segmentReferencesTag(await resolve(row.statuses), tagId)
    )
      affected.push({ id: row.id, name: row.name });
  return affected.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Soft-delete a tag and drop its assignments.
 *
 * The row stays, with `deleted_at` set: their own tag object has that field,
 * every audit row naming the tag keeps resolving, and re-creating the name
 * revives this id rather than minting a second one. The assignments do go —
 * they are current state, not history (ADR 0023) — and that means *both* kinds
 * of assignment. Leaving organisation assignments behind would keep an empty
 * organisation alive (`rebuildOrganisations` will not drop a tagged row), and
 * re-creating the name would revive those assignments with the id.
 */
export async function deleteTag(
  tx: TenantTx,
  input: { tag: string; actor?: Actor; now?: Date; dryRun?: boolean },
): Promise<DeleteTagResult> {
  await lockWorkspace(tx, 'exclusive', 'labels.delete');
  const row = await findTagRow(tx, input.tag);
  if (row === undefined || row.deleted_at !== null) throw new TagNotFoundError(input.tag);
  if (isReservedTeamTag(row.name)) throw new ReservedTagError(row.name, 'deleted');
  const affectedSegments = await segmentsUsingTag(tx, row.id);
  if (input.dryRun) {
    // Archiving also removes the annotations retained on excluded companies and aliases.
    const organisations = await tx.$count(organisationTags, eq(organisationTags.tagId, row.id));
    return {
      id: row.id,
      name: row.name,
      dryRun: true,
      affectedSegments,
      members: row.member_count,
      organisations,
    };
  }
  await pinLegacyFilterReferences(tx);
  const now = input.now ?? (await clockNow(tx));
  const removed = await tx
    .delete(memberTags)
    .where(eq(memberTags.tagId, row.id))
    .returning({ memberId: memberTags.memberId });
  const removedOrgs = await tx
    .delete(organisationTags)
    .where(eq(organisationTags.tagId, row.id))
    .returning({ organisationId: organisationTags.organisationId });
  /*
   * And a conversation's, which `tagActivity` soft-removes rather than deletes
   * (`removed_at`), so it is ended the same way here. Left open, the feed would
   * hide it only while the tag stayed deleted: re-creating the name would
   * revive the id and put the tag back on every conversation that carried it.
   */
  const removedActivities = await tx
    .update(activityTags)
    .set({ removedAt: now })
    .where(and(eq(activityTags.tagId, row.id), isNull(activityTags.removedAt)))
    .returning({ activityEventId: activityTags.activityEventId });
  await tx.update(tags).set({ deletedAt: now, updatedAt: now }).where(eq(tags.id, row.id));
  // An organisation this tag alone kept alive at zero members stops existing
  // here, as the docstring above promises, rather than at a full rebuild.
  await dissolveOrphanedOrganisations(
    tx,
    removedOrgs.map((r) => r.organisationId),
  );
  // An organisation tag can affect every member of the company.
  const affected = new Set(removed.map((r) => r.memberId));
  // Each carrier lost a tag, exactly as `untagMember` would have taken it off
  // them, and a sink mapping `/tags` hears it the same way.
  await recordMemberTagChanges(tx, [...affected], row, true);
  await recordMembersUpdated(tx, [...affected], ['tags'], now, tagDeltas(row, true));
  for (const org of new Set(removedOrgs.map((r) => r.organisationId))) {
    await organisationTagsChanged(tx, org, affected);
  }
  await organisationSetTagAvailabilityChanged(tx, row.id);
  if (affected.size) await evaluateSegmentsFor(tx, [...affected], { now, by: 'tag.deleted' });
  else await recoverBrokenSegments(tx, { recheckAll: affectedSegments.length > 0 });
  const actor: Actor = input.actor ?? { type: 'user' };
  await tx.insert(auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'tag.deleted',
    subjects: { tagId: row.id, name: row.name },
    before: {
      members: removed.length,
      organisations: removedOrgs.length,
      activities: removedActivities.length,
    },
    after: null,
    reason: 'tag deleted',
    createdAt: now,
  });
  return {
    id: row.id,
    name: row.name,
    deletedAt: now.toISOString(),
    dryRun: false,
    affectedSegments,
    members: removed.length,
    organisations: removedOrgs.length,
  };
}

export interface TagMemberInput {
  admin?: boolean;
  memberId: string;
  /** A tag id or name; an unknown name creates the tag. */
  tag: string;
  actor?: Actor;
}

export interface TagMemberResult {
  memberId: string;
  tagId: string;
  name: string;
  /** False when the member already carried it — the call is idempotent. */
  created: boolean;
}

export async function tagMember(tx: TenantTx, input: TagMemberInput): Promise<TagMemberResult> {
  await assertTeamTagAdmin(tx, input.tag, input.admin);
  await lockWorkspace(tx, 'exclusive', 'labels.tag');
  const memberId = await resolveMemberId(tx, input.memberId);
  await erasedGuard(tx, [memberId]);
  const tag = await tagToApply(tx, input.tag, input.actor);
  const inserted = await tx
    .insert(memberTags)
    .values({ memberId, tagId: tag.id, ...actorColumns(input.actor) })
    .onConflictDoNothing()
    .returning({ tagId: memberTags.tagId });
  /*
   * `member.updated` (ADR 0017) — only when something actually changed. Tagging
   * somebody who already carries the tag is idempotent by design, and an event
   * per idempotent call is how a Zapier ends up firing on every re-import.
   */
  if (inserted.length > 0) {
    await recordMemberTagChanges(tx, [memberId], tag, false);
    // A tag is a thing a filter can name, so tagging somebody can move them
    // into or out of a segment in the same transaction. The tag
    // and those moves are one `member.updated`.
    await evaluateSegmentsFor(tx, [memberId], {
      by: 'tag.added',
      memberUpdate: { changed: ['tags'], deltas: tagDeltas(tag, false) },
    });
    if (isReservedTeamTag(tag.name)) await teamMembershipChanged(tx, [memberId]);
  }
  return { memberId, tagId: tag.id, name: tag.name, created: inserted.length > 0 };
}

export interface TagMembersInput {
  admin?: boolean;
  memberIds: readonly string[];
  /** A tag id or name; an unknown name creates the tag when adding. */
  tag: string;
  /** Take the tag off rather than putting it on. */
  remove?: boolean;
  actor?: Actor;
  now?: Date;
}

export interface TagMembersResult {
  tagId: string;
  name: string;
  action: 'added' | 'removed';
  /** Members named, after following merges and dropping repeats. */
  memberIds: string[];
  /** Members whose assignment this call changed. */
  changed: number;
  /** Members that already carried it (adding) or did not (removing). */
  unchanged: number;
  /** One per member named — the whole trail of the bulk action. */
  auditIds: string[];
}

/**
 * Put a tag on, or take it off, up to `BULK_MEMBER_LIMIT` people in one call
 * (ADR 0036, decision 5).
 *
 * `tag_member` for a set, in one transaction, with the two things a bulk write
 * owes that a single one can leave implicit: a **cap**, checked before
 * anything is read, and **one audit row per member** — including the ones the
 * call did not change, whose row says so (`before` and `after` agree). A
 * bulk action somebody regrets is undone by reading exactly who it touched,
 * and "the other four hundred were already tagged" is part of that answer.
 *
 * Nothing is destructive: removing a tag drops the assignment row, which is
 * current state and not history (ADR 0023), and the audit row keeps the fact
 * that it was there.
 */
export async function tagMembers(tx: TenantTx, input: TagMembersInput): Promise<TagMembersResult> {
  await assertTeamTagAdmin(tx, input.tag, input.admin);
  if (input.memberIds.length > BULK_MEMBER_LIMIT) {
    throw new BulkLimitError(input.memberIds.length, BULK_MEMBER_LIMIT, 'tag_members');
  }
  await lockWorkspace(tx, 'exclusive', 'labels.tags');
  const now = input.now ?? (await clockNow(tx));
  const actor: Actor = input.actor ?? { type: 'user' };
  const resolved = await resolveMemberIds(tx, input.memberIds);
  const unique = [...new Set(input.memberIds.map((id) => resolved.get(id) as string))];
  const remove = input.remove === true;
  // A removal cannot revive a fact, and erasure already cleared the member's
  // tags, so an erased member in a removal is an unchanged no-op.
  if (!remove) await erasedGuard(tx, unique);

  let tag: { id: string; name: string };
  if (remove) {
    const row = await findTagRow(tx, input.tag);
    if (row === undefined) throw new TagNotFoundError(input.tag);
    tag = { id: row.id, name: row.name };
  } else {
    tag = await tagToApply(tx, input.tag, actor);
  }

  const changed: string[] = [];
  for (const slice of chunk(unique)) {
    if (slice.length === 0) continue;
    const rows = remove
      ? await tx
          .delete(memberTags)
          .where(and(eq(memberTags.tagId, tag.id), inArray(memberTags.memberId, slice)))
          .returning({ memberId: memberTags.memberId })
      : await tx
          .insert(memberTags)
          .values(slice.map((memberId) => ({ memberId, tagId: tag.id, ...actorColumns(actor) })))
          .onConflictDoNothing()
          .returning({ memberId: memberTags.memberId });
    for (const r of rows) changed.push(r.memberId);
  }

  const moved = new Set(changed);
  const auditIds: string[] = [];
  for (const slice of chunk(unique)) {
    if (slice.length === 0) continue;
    const rows = await tx
      .insert(auditEvents)
      .values(
        slice.map((memberId) => {
          const touched = moved.has(memberId);
          const before = remove ? touched : !touched;
          return {
            actorType: actor.type,
            actorId: actor.id ?? null,
            action: remove ? 'tag.removed' : 'tag.added',
            subjects: { memberId, tagId: tag.id, name: tag.name, bulk: true },
            before: { tagged: before },
            after: { tagged: !remove },
            createdAt: now,
          };
        }),
      )
      .returning({ id: auditEvents.id });
    for (const r of rows) auditIds.push(r.id);
  }

  if (changed.length > 0) {
    await recordMemberTagChanges(tx, changed, tag, remove);
    // A tag is a thing a filter can name, so this can move people in or out of
    // segments in the same transaction and `member.updated` as the tag.
    await evaluateSegmentsFor(tx, changed, {
      now,
      by: remove ? 'tag.removed' : 'tag.added',
      memberUpdate: { changed: ['tags'], deltas: tagDeltas(tag, remove) },
    });
    if (isReservedTeamTag(tag.name)) await teamMembershipChanged(tx, changed);
  }
  return {
    tagId: tag.id,
    name: tag.name,
    action: remove ? 'removed' : 'added',
    memberIds: unique,
    changed: changed.length,
    unchanged: unique.length - changed.length,
    auditIds,
  };
}

export interface UntagMemberResult {
  memberId: string;
  tagId: string;
  name: string;
  /** False when the member did not carry it. */
  removed: boolean;
}

export async function untagMember(
  tx: TenantTx,
  input: { memberId: string; tag: string; admin?: boolean },
): Promise<UntagMemberResult> {
  await assertTeamTagAdmin(tx, input.tag, input.admin);
  await lockWorkspace(tx, 'exclusive', 'labels.untag');
  // No erasure guard: erasure already cleared the member's tags, and removing
  // one cannot revive a fact, so an erased member answers `removed: false`
  // like anybody who did not carry the tag.
  const memberId = await resolveMemberId(tx, input.memberId);
  const row = await findTagRow(tx, input.tag);
  if (row === undefined) throw new TagNotFoundError(input.tag);
  const removed = await tx
    .delete(memberTags)
    .where(and(eq(memberTags.memberId, memberId), eq(memberTags.tagId, row.id)))
    .returning({ tagId: memberTags.tagId });
  if (removed.length > 0) {
    await recordMemberTagChanges(tx, [memberId], row, true);
    await evaluateSegmentsFor(tx, [memberId], {
      by: 'tag.removed',
      memberUpdate: { changed: ['tags'], deltas: tagDeltas(row, true) },
    });
    if (isReservedTeamTag(row.name)) await teamMembershipChanged(tx, [memberId]);
  }
  return { memberId, tagId: row.id, name: row.name, removed: removed.length > 0 };
}

// ---------------------------------------------------------------------------
// Custom fields
// ---------------------------------------------------------------------------

export interface CustomFieldView {
  agentVisible: boolean;
  archivedAt?: string;
  subject: 'member' | 'organisation' | 'both';
  organisationCount: number;
  id: string;
  /** The caller's own id for the field: a Common Room field id, a CSV header. */
  key: string;
  name: string;
  valueType: CustomFieldValueType;
  entityTypes: string[];
  description?: string;
  /** The system that created the field, when it was not a person. */
  providedBy?: string;
  /** Members holding a value for it. */
  memberCount: number;
  createdAt: string;
}

interface CustomFieldRow {
  agent_visible: boolean;
  archived_at: Date | string | null;
  subject: 'member' | 'organisation' | 'both';
  organisation_count: number;
  [column: string]: unknown;
  id: string;
  key: string;
  name: string;
  value_type: CustomFieldValueType;
  entity_types: string[];
  description: string | null;
  provided_by: string | null;
  member_count: number;
  created_at: Date | string;
}

function customFieldView(row: CustomFieldRow): CustomFieldView {
  return {
    agentVisible: row.agent_visible,
    id: row.id,
    ...(row.archived_at ? { archivedAt: iso(row.archived_at) } : {}),
    subject: row.subject,
    organisationCount: row.organisation_count,
    key: row.key,
    name: row.name,
    valueType: row.value_type,
    entityTypes:
      row.subject === 'organisation'
        ? ['organization']
        : row.subject === 'both'
          ? ['contact', 'organization']
          : ['contact'],
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.provided_by !== null ? { providedBy: row.provided_by } : {}),
    memberCount: row.member_count,
    createdAt: iso(row.created_at),
  };
}

export async function listCustomFields(
  tx: TenantTx,
  options: {
    entityType?: string;
    subject?: 'member' | 'organisation' | 'both';
    includeArchived?: boolean;
  } = {},
): Promise<{ fields: CustomFieldView[] }> {
  const parts = [options.includeArchived ? sql`true` : sql`f.archived_at is null`];
  if (options.subject !== undefined) parts.push(sql`f.subject in (${options.subject}, 'both')`);
  if (options.entityType !== undefined) {
    parts.push(
      sql`${options.entityType} = any(case when f.subject = 'organisation' then array['organization'] when f.subject = 'both' then array['contact', 'organization'] else array['contact'] end)`,
    );
  }
  const rows = (
    await tx.execute<CustomFieldRow>(sql`
      select f.id, f.key, f.name, f.value_type, f.entity_types, f.description, f.provided_by,
             f.created_at, f.subject, f.archived_at, f.agent_visible,
             (select count(*)::int from organisation_custom_values ov where ov.field_id = f.id and ov.value is not null) as organisation_count,
             (select count(*)::int from ${memberCustomValues} v where v.field_id = f.id) as member_count
      from ${customFields} f
      where ${sql.join(parts, sql` and `)}
      order by f.key
    `)
  ).rows;
  return { fields: rows.map(customFieldView) };
}

export async function findCustomFieldRow(
  tx: TenantTx,
  field: string,
): Promise<CustomFieldRow | undefined> {
  // A key shaped like a uuid is a key as well, for `findTagRow`'s reason.
  const byId = UUID.test(field);
  const match = byId ? sql`(f.id = ${field}::uuid or f.key = ${field})` : sql`f.key = ${field}`;
  const [row] = (
    await tx.execute<CustomFieldRow>(sql`
      select f.id, f.key, f.name, f.value_type, f.entity_types, f.description, f.provided_by,
             f.created_at, f.subject, f.archived_at, f.agent_visible,
             (select count(*)::int from organisation_custom_values ov where ov.field_id = f.id and ov.value is not null) as organisation_count,
             (select count(*)::int from ${memberCustomValues} v where v.field_id = f.id) as member_count
      from ${customFields} f
      where ${match}
      ${byId ? sql`order by (f.id = ${field}::uuid) desc` : sql``}
      limit 1
    `)
  ).rows;
  return row;
}

export interface DefineCustomFieldInput {
  subject?: 'member' | 'organisation' | 'both';
  key: string;
  name?: string;
  valueType?: string;
  entityTypes?: readonly string[];
  description?: string;
  /** Who defined it, for the audit row; a system import when unset. */
  actor?: Actor;
  /** The system that created it; a person leaves this unset. */
  providedBy?: string;
}

// A new member field can shadow a key or a case-insensitive spelling in
// legacy filters. Pin their current meaning before changing the vocabulary.
async function pinOverlappingCustomFields(tx: TenantTx, key: string, name: string) {
  const overlap = await tx.execute(sql`select 1 from ${customFields}
    where subject in ('member','both') and (lower(name) in (lower(${key}),lower(${name}))
    or lower(key) in (lower(${key}),lower(${name}))) limit 1`);
  if (overlap.rows.length) await pinLegacyFilterReferences(tx);
}

/**
 * Get or create a field definition by key.
 *
 * A push and an import both discover fields rather than declaring them, so this
 * is upsert-shaped. An existing field keeps its `name` — somebody may have
 * renamed it — and only fills in what it does not have.
 */
export async function defineCustomField(
  tx: TenantTx,
  input: DefineCustomFieldInput,
): Promise<CustomFieldView> {
  const key = input.key.trim();
  if (key.length === 0) throw new RequestRefusedError('USAGE', 'a custom field needs a key');
  const valueType = normaliseValueType(input.valueType);
  const fenceMode = await requireGraphFence(tx, 'custom.fields.define');
  const existing = await findCustomFieldRow(tx, key);
  if (existing !== undefined) {
    if (input.subject === 'both' && existing.subject !== 'both') {
      // The subject is a workspace-wide filter contract, not a member value.
      if (fenceMode === 'shared') throw new SegmentDefinitionWrite();
      if (existing.subject === 'organisation')
        await pinOverlappingCustomFields(tx, existing.key, existing.name);
      await tx
        .update(customFields)
        .set({ subject: 'both' })
        .where(eq(customFields.id, existing.id));
      existing.subject = 'both';
      await auditDecision(
        tx,
        'custom_field.updated',
        { customFieldId: existing.id, key },
        {
          ...(input.actor !== undefined ? { actor: input.actor } : {}),
          after: { subject: 'both' },
        },
      );
    }
    return customFieldView(existing);
  }
  // As with tags, discover new definitions only on an exclusive retry so
  // differently ordered label pages cannot deadlock on unique-index entries.
  if (fenceMode === 'shared') throw new SegmentDefinitionWrite();
  const name = input.name?.trim() ?? key;
  if (input.subject !== 'organisation') await pinOverlappingCustomFields(tx, key, name);
  const [row] = await tx
    .insert(customFields)
    .values({
      key,
      subject: input.subject ?? 'member',
      name,
      valueType,
      ...(input.entityTypes !== undefined ? { entityTypes: [...input.entityTypes] } : {}),
      description: input.description ?? null,
      providedBy: input.providedBy ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: customFields.id });
  if (row === undefined) return defineCustomField(tx, input);
  await auditDecision(
    tx,
    'custom_field.created',
    { customFieldId: row.id, key },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  const created = await findCustomFieldRow(tx, row.id);
  if (created === undefined) throw new Error('custom field vanished after insert');
  return customFieldView(created);
}

/** Anything we do not recognise is a string, which is what it was on the wire. */
export function normaliseValueType(raw: string | undefined): CustomFieldValueType {
  if (raw === undefined) return 'string';
  const v = raw.trim().toLowerCase();
  return (CUSTOM_FIELD_VALUE_TYPES as readonly string[]).includes(v)
    ? (v as CustomFieldValueType)
    : 'string';
}

export interface SetCustomFieldInput {
  expected?: Expected | undefined;
  agentChannel?: boolean;
  subject?: 'member' | 'both';
  memberId: string;
  /** The field's key or uuid; an unknown key defines the field. */
  field: string;
  /** `null` clears the value, which is what omitting it means to their API. */
  value: string | null;
  valueType?: string;
  name?: string;
  providedBy?: string;
  observedAt?: Date;
  /** Who set it; recorded when this defines the field. */
  actor?: Actor;
}

export interface SetCustomFieldResult {
  memberId: string;
  fieldId: string;
  key: string;
  name: string;
  value: string | null;
  /** True when this replaced a different value. */
  replaced: boolean;
  previousValue?: string | null;
}

// Both value writers hold the exclusive graph fence. Check before
// defineCustomField can create a definition or extend its subject.
export async function checkCustomValue(
  tx: TenantTx,
  input: { field: string; agentChannel?: boolean; expected?: Expected | undefined },
  subject: { memberId: string } | { organisationId: string },
) {
  if (!input.expected) return;
  const field = await findCustomFieldRow(tx, input.field.trim());
  if (input.agentChannel && !field?.agent_visible)
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Cannot compare this custom field on an agent channel.',
    );
  if (!field) return checkExpected(input.expected, {});
  const org = schema.organisationCustomValues;
  const [current] =
    'memberId' in subject
      ? await tx
          .select({ value: memberCustomValues.value })
          .from(memberCustomValues)
          .where(
            and(
              eq(memberCustomValues.memberId, subject.memberId),
              eq(memberCustomValues.fieldId, field.id),
            ),
          )
      : await tx
          .select({ value: org.value })
          .from(org)
          .where(and(eq(org.organisationId, subject.organisationId), eq(org.fieldId, field.id)));
  checkExpected(input.expected, current ?? {});
}

export async function setCustomField(
  tx: TenantTx,
  input: SetCustomFieldInput,
): Promise<SetCustomFieldResult> {
  await lockWorkspace(tx, 'exclusive', 'custom.fields.set');
  const memberId = await resolveMemberId(tx, input.memberId);
  await erasedGuard(tx, [memberId]);
  await checkCustomValue(tx, input, { memberId });
  await assertCustomFieldWrite(tx, input.field, input.value);
  const field = await defineCustomField(tx, {
    key: input.field,
    ...(input.subject === undefined ? {} : { subject: input.subject }),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.valueType !== undefined ? { valueType: input.valueType } : {}),
    ...(input.providedBy !== undefined ? { providedBy: input.providedBy } : {}),
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
  });
  if (field.subject === 'organisation')
    throw new CustomFieldSubjectError(
      'field.subject: this field applies to organisations; explicitly use subject both to share it',
    );
  assertCustomValue(field, input.value);
  return writeCustomValue(tx, memberId, field, input.value, input.observedAt);
}

/**
 * Refuse a value the field's type cannot hold: "twelve" in an int field
 * would appear on the profile but silently fail every numeric filter.
 * A person's write only — pushes and imports are a source's data and keep
 * their own path.
 */
export function assertCustomValue(
  field: { name: string; valueType: string },
  value: string | null,
): void {
  if (value === null) return;
  const problem = customFieldValueProblem(field.valueType, value, `"${field.name}"`);
  if (problem !== undefined)
    throw new RequestRefusedError(
      'USAGE',
      `value: ${problem}`,
      'A field keeps the type it was created with. Send the value in that shape, or null to clear it (in the CLI, omit the value to clear it).',
    );
}

/** How far the clocks of our own machines can be apart: as for a signed delivery. */
const CLOCK_SKEW_MS = 5 * 60_000;
const ahead = (at: Date) => at.getTime() > Date.now() + CLOCK_SKEW_MS;
/** A source's clock can run ahead of ours. A later delivery is compared with this. */
const notAhead = (at: Date) => (ahead(at) ? new Date() : at);

/**
 * The write half of `setCustomField`, given a member and a field definition
 * that are already resolved.
 * Imported assertions use `writeCustomAssertions` to batch distinct keys.
 */
async function writeCustomValue(
  tx: TenantTx,
  memberId: string,
  field: CustomFieldView,
  value: string | null,
  observedAt?: Date,
): Promise<SetCustomFieldResult> {
  if (field.subject === 'organisation')
    throw new CustomFieldSubjectError(
      'field.subject: organisation field cannot be set on a member',
    );
  const [previous] = await tx
    .select({ value: memberCustomValues.value })
    .from(memberCustomValues)
    .where(and(eq(memberCustomValues.memberId, memberId), eq(memberCustomValues.fieldId, field.id)))
    .limit(1);
  const now = notAhead(observedAt ?? new Date());
  const same = previous !== undefined && previous.value === value;
  if (value === null) {
    await tx
      .delete(memberCustomValues)
      .where(
        and(eq(memberCustomValues.memberId, memberId), eq(memberCustomValues.fieldId, field.id)),
      );
  } else {
    await tx
      .insert(memberCustomValues)
      .values({ memberId, fieldId: field.id, value, observedAt: now })
      .onConflictDoUpdate({
        target: [
          memberCustomValues.workspaceId,
          memberCustomValues.memberId,
          memberCustomValues.fieldId,
        ],
        // The write time, never the caller's: `observedAt` is the source's
        // time, and an erasure dates the value by when it was written here
        // — the statement's clock, not the transaction's start,
        // which can precede a merge this write queued behind.
        // The same value again is no new write: it stays whose it was.
        set: same
          ? { observedAt: now }
          : { value, items: null, observedAt: now, updatedAt: sql`clock_timestamp()` },
      });
    if (previous !== undefined && !same)
      await replaceCustomValues(tx, [{ memberId, fieldId: field.id }]);
  }
  const had = previous !== undefined;
  // Only a real change. Writing the same value again is a no-op the caller is
  // free to make (an import re-running is exactly that), and it must not turn
  // into an event — nor is clearing a value the member never had.
  if ((previous?.value ?? null) !== value) {
    await recordMembersUpdated(tx, [memberId], ['custom_fields'], undefined, {
      custom_fields: [field.key],
    });
    // Imports evaluate the complete page after their batched writes instead.
    // Dated by the clock under the lock, never `observedAt`: a status the
    // evaluation sets is a write the erasure dates.
    await evaluateSegmentsFor(tx, [memberId], { by: 'custom_field.set' });
  }
  return {
    memberId,
    fieldId: field.id,
    key: field.key,
    name: field.name,
    value,
    replaced: had && previous.value !== value,
    ...(had ? { previousValue: previous.value } : {}),
  };
}

// ---------------------------------------------------------------------------
// Reading labels back, in bulk
// ---------------------------------------------------------------------------

export interface MemberLabels {
  tags: ({ id: string; name: string } & Pick<
    typeof memberTags.$inferSelect,
    'createdAt' | 'createdByType'
  > & {
      /** The workspace user who added it, to look their name up by. Never returned: an id can be an address. */
      createdByUserId: string | null;
    })[];
  segments: { id: string; name: string }[];
  customFields: {
    id: string;
    key: string;
    name: string;
    valueType: string;
    value: string | null;
    /** What a Common Room client sent as an array; `value` joins it. */
    items?: unknown[];
  }[];
}

export const NO_LABELS: MemberLabels = { tags: [], segments: [], customFields: [] };

/**
 * Labels for many members at once: three bulk reads per chunk, with bounded
 * planner proofs and recovery setup when needed.
 *
 * Segments here are the *explicit* memberships only. Evaluating every saved
 * filter for every member on a contact read would be a full member scan per
 * segment, and the filter half has `segmentStatus` for when somebody asks.
 */
export async function memberLabels(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Map<string, MemberLabels>> {
  const out = new Map<string, MemberLabels>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  const get = (id: string): MemberLabels => {
    const existing = out.get(id);
    if (existing !== undefined) return existing;
    const fresh: MemberLabels = { tags: [], segments: [], customFields: [] };
    out.set(id, fresh);
    return fresh;
  };
  for (const id of ids) get(id);

  // Each vocabulary/assignment pair can have independently stale tenant
  // estimates. Repeated vocabulary scans then grow with every selected value.
  // Keep each original statement, recovering only its disproved pair; proofs
  // are shared by the helper's chunks and healthy plans remain unchanged.
  const boundedTags = await anyEstimateDisproved(
    tx,
    [memberTags, tags].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'member_labels_sample',
    })),
  );
  const boundedSegments = await anyEstimateDisproved(
    tx,
    [segmentMembers, segments].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'member_labels_sample',
    })),
  );
  const boundedValues = await anyEstimateDisproved(
    tx,
    [memberCustomValues, customFields].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'member_labels_sample',
    })),
  );

  for (const slice of chunk(ids)) {
    const tagRows = await withPlanRecovery(tx, boundedTags && 'joins', async () =>
      tx
        .select({
          memberId: memberTags.memberId,
          id: tags.id,
          name: tags.name,
          createdAt: memberTags.createdAt,
          createdByType: memberTags.createdByType,
          createdByUserId: sql<
            string | null
          >`case when ${memberTags.createdByType} = 'user' then ${memberTags.createdById} end`,
        })
        .from(memberTags)
        .innerJoin(tags, eq(tags.id, memberTags.tagId))
        .where(and(inArray(memberTags.memberId, slice), isNull(tags.deletedAt)))
        .orderBy(tags.name),
    );
    for (const r of tagRows)
      get(r.memberId).tags.push({
        id: r.id,
        name: r.name,
        createdAt: r.createdAt,
        createdByType: r.createdByType,
        createdByUserId: r.createdByUserId,
      });

    const segmentRows = await withPlanRecovery(tx, boundedSegments && 'joins', async () =>
      tx
        .select({ memberId: segmentMembers.memberId, id: segments.id, name: segments.name })
        .from(segmentMembers)
        .innerJoin(segments, eq(segments.id, segmentMembers.segmentId))
        .where(and(inArray(segmentMembers.memberId, slice), isNull(segments.deletedAt)))
        .orderBy(segments.name),
    );
    for (const r of segmentRows) get(r.memberId).segments.push({ id: r.id, name: r.name });

    const valueRows = await withPlanRecovery(tx, boundedValues && 'joins', async () =>
      tx
        .select({
          memberId: memberCustomValues.memberId,
          id: customFields.id,
          key: customFields.key,
          name: customFields.name,
          valueType: customFields.valueType,
          value: memberCustomValues.value,
          items: memberCustomValues.items,
        })
        .from(memberCustomValues)
        .innerJoin(customFields, eq(customFields.id, memberCustomValues.fieldId))
        .where(inArray(memberCustomValues.memberId, slice))
        .orderBy(customFields.key),
    );
    for (const r of valueRows) {
      const items = customValueItems(r.value, r.items);
      get(r.memberId).customFields.push({
        id: r.id,
        key: r.key,
        name: r.name,
        valueType: r.valueType,
        value: r.value,
        ...(items ? { items } : {}),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The ingest path
// ---------------------------------------------------------------------------

/**
 * A label a connector or a push asserts about one identity: `LabelAssertion`
 * from the connector contract, re-exported here so a caller of the engine does
 * not have to reach into core for the shape of the thing it is passing.
 */
export type { LabelAssertion };

/** A label a Common Room client sent, as its v1 API names fields and types values. */
export interface CommonRoomAssertion extends LabelAssertion {
  /** `key` can be the number the v1 field catalogue gives. */
  commonRoomField?: true;
  /** The array that `value` joins. */
  items?: readonly unknown[];
}

interface CustomValueAssertion {
  key: string;
  memberId: string;
  /** The account that the source names. */
  identityId: string;
  fieldId: string;
  value: string | null;
  /** The JSON text of an array, and null for a scalar. */
  items: string | null;
}

type StoredValue = Pick<CustomValueAssertion, 'items' | 'value'>;
function equalValue(a: StoredValue, b: StoredValue) {
  return a.value === b.value && a.items === b.items;
}

/** Distinct keys can share reads and writes; repeated keys retain assertion order. */
async function writeCustomAssertions(
  tx: TenantTx,
  assertions: readonly CustomValueAssertion[],
  at: Date,
  changed: Map<string, Set<string>>,
  deltas: Map<string, MemberUpdateDeltas>,
  keepNewer = false,
): Promise<void> {
  const now = notAhead(at);
  let batch: CustomValueAssertion[] = [];
  const keys = new Set<string>();
  const flush = async () => {
    if (batch.length === 0) return;
    // The exact-pair key compares `uuid::text`, which PostgreSQL always renders
    // as canonical lowercase, against keys lowercased here: drop either half and
    // an uppercase id matches nothing, silently. `loadReviewItems` in match.ts
    // relies on the same coupling.
    const scope = (rows: readonly CustomValueAssertion[]) => sql`
      member_id = any(${sql.param([...new Set(rows.map((r) => r.memberId))])}::uuid[])
      and field_id = any(${sql.param([...new Set(rows.map((r) => r.fieldId))])}::uuid[])
      -- Keep exact pairs: separate endpoint arrays alone would include cross-pairs.
      -- Hashed membership also avoids evaluating 500 OR arms for every retained
      -- value when stale RLS estimates choose a whole-field index scan.
      and (member_id::text || ':' || field_id::text) = any(${sql.param(
        rows.map((r) => `${r.memberId.toLowerCase()}:${r.fieldId.toLowerCase()}`),
      )}::text[])
    `;
    const previous = new Map(
      (
        await tx
          .select({
            memberId: memberCustomValues.memberId,
            fieldId: memberCustomValues.fieldId,
            value: memberCustomValues.value,
            items: memberCustomValues.items,
            observedAt: memberCustomValues.observedAt,
            updatedAt: memberCustomValues.updatedAt,
          })
          .from(memberCustomValues)
          .where(scope(batch))
      ).map((r) => [`${r.memberId}:${r.fieldId}`, r]),
    );
    if (keepNewer) {
      // A merged member shows one value, and the other person's waits.
      const waiting = await tx
        .select({
          id: labelDuplicates.id,
          memberId: labelDuplicates.memberId,
          fieldId: labelDuplicates.fieldId,
          value: sql<string | null>`${labelDuplicates.label} ->> 'value'`,
          items: sql<string | null>`${labelDuplicates.label} ->> 'items'`,
          identityId: labelDuplicates.originIdentityId,
          writtenOn: sql<string>`coalesce(${labelDuplicates.label} ->> 'origin_member_id', ${labelDuplicates.fromMemberId}::text)`,
          writtenAt: sql<string>`${labelDuplicates.label} ->> 'updated_at'`,
          observedAt: sql<Date>`${labelDuplicates.label} ->> 'observed_at'`.mapWith(
            memberCustomValues.observedAt,
          ),
          mergedAt: labelDuplicates.mergedAt,
        })
        .from(labelDuplicates)
        .where(scope(batch));
      // Rows from before `notAhead` can have a time that has not come yet.
      const newer = (at: Date) => at > now && !ahead(at);
      const byField = new Map<string, typeof waiting>();
      for (const w of waiting) {
        const key = `${w.memberId}:${w.fieldId}`;
        const rows = byField.get(key) ?? [];
        rows.push(w);
        byField.set(key, rows);
      }
      const behind = (r: CustomValueAssertion) => byField.get(`${r.memberId}:${r.fieldId}`) ?? [];
      // A person can have more accounts than the one that the value follows. Those
      // left the member that it was written on together with that one.
      const others = new Set<string>();
      for (const r of batch)
        for (const w of behind(r))
          if (
            w.identityId !== null &&
            w.identityId !== r.identityId &&
            (newer(w.observedAt) || equalValue(w, r))
          )
            others.add(r.identityId).add(w.identityId);
      const spans = await identityWindows(tx, [...others]);
      const same = (r: CustomValueAssertion, w: (typeof waiting)[number]) => {
        if (w.identityId === r.identityId) return true;
        const on = (identityId: string | null) =>
          spans.filter((s) => s.identityId === identityId && s.memberId === w.writtenOn);
        return on(w.identityId).some((a) =>
          on(r.identityId).some(
            (b) =>
              a.to?.getTime() === b.to?.getTime() &&
              // Both are there now: whoever came after the value is another person.
              (a.to !== null || b.from === null || b.from <= new Date(w.writtenAt)),
          ),
        );
      };
      const refreshed: string[] = [];
      batch = batch.filter((r) => {
        const rows = behind(r);
        const stored = previous.get(`${r.memberId}:${r.fieldId}`);
        if (r.value !== null) {
          // After two merges, two rows with the same value can have travelled
          // together. Prefer the sender's own account to a shared history.
          const own =
            rows.find((w) => w.identityId === r.identityId && equalValue(w, r)) ??
            rows.find((w) => equalValue(w, r) && same(r, w));
          if (own) {
            // A replay changes nothing. A later sync advances only the sender's
            // clock, even if the visible value happens to be the same.
            if (own.observedAt >= now && !ahead(own.observedAt)) return false;
            refreshed.push(own.id);
            // Another value written since the merge can be the sender's too, and
            // this one then changes it back. The usual write order decides.
            if (!stored || equalValue(stored, r) || stored.updatedAt <= own.mergedAt) return false;
          }
        }
        return !(
          (stored !== undefined && newer(stored.observedAt)) ||
          rows.some((w) => newer(w.observedAt) && same(r, w))
        );
      });
      if (refreshed.length)
        await tx
          .update(labelDuplicates)
          .set({
            label: sql`jsonb_set(${labelDuplicates.label}, '{observed_at}', to_jsonb(${now.toISOString()}::timestamptz))`,
          })
          .where(inArray(labelDuplicates.id, refreshed));
    }
    const removed = batch.filter((r) => r.value === null);
    const written = batch.filter((r) => r.value !== null);
    if (removed.length > 0) await tx.delete(memberCustomValues).where(scope(removed));
    if (written.length > 0)
      await tx
        .insert(memberCustomValues)
        .values(
          written.map(({ memberId, fieldId, value, items }) => ({
            memberId,
            fieldId,
            value,
            items,
            observedAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: [
            memberCustomValues.workspaceId,
            memberCustomValues.memberId,
            memberCustomValues.fieldId,
          ],
          // `now` is the source's time (a migration passes the extraction's);
          // `updated_at` is when the value was written here.
          // The same value again is no new write: it stays whose it was.
          set: {
            value: sql`excluded.value`,
            items: sql`excluded.items`,
            observedAt: now,
            updatedAt: sql`case when (${memberCustomValues.value}, ${memberCustomValues.items}) is distinct from (excluded.value, excluded.items)
              then clock_timestamp() else ${memberCustomValues.updatedAt} end`,
          },
        });
    await replaceCustomValues(
      tx,
      written.filter((r) => {
        const stored = previous.get(`${r.memberId}:${r.fieldId}`);
        return stored !== undefined && !equalValue(stored, r);
      }),
    );
    for (const r of batch) {
      // Clearing a value the member never had changes nothing, as in
      // `writeCustomValue`: no event, no evaluation.
      const stored = previous.get(`${r.memberId}:${r.fieldId}`);
      if (stored ? !equalValue(stored, r) : r.value !== null) {
        noteChanged(changed, r.memberId, 'custom_fields');
        addMemberDeltas(deltas, r.memberId, { custom_fields: [r.key] });
      }
    }
    batch = [];
    keys.clear();
  };
  for (const row of assertions) {
    const key = `${row.memberId}:${row.fieldId}`;
    // A duplicate cannot share an UPSERT, and clearing then setting must still
    // create a new row (including its original creation timestamp).
    if (keys.has(key) || batch.length === 500) await flush();
    keys.add(key);
    batch.push(row);
  }
  await flush();
}

export interface ApplyLabelsResult {
  tags: number;
  segments: number;
  customValues: number;
  /** Assertions whose identity was not in this page; never written. */
  unknownIdentities: number;
  /** Reserved staff labels refused from source data. */
  reservedTeamTags?: number;
}

/**
 * Apply asserted labels, given the identity ids the ingest just resolved.
 *
 * Called from `ingest()` with the same `(externalId → identityId)` map the
 * observations were written against, so an import's tags land on the identities
 * that import created, in the same transaction.
 */
export async function applyLabelAssertions(
  tx: TenantTx,
  assertions: readonly CommonRoomAssertion[],
  identityIdByExternalId: ReadonlyMap<string, string>,
  options: {
    actor?: Actor;
    now?: Date;
    historical?: boolean;
    deferDerived?: boolean;
    lockedMembers?: ReadonlySet<string>;
    /**
     * When a stored delivery was received. It can be processed long after a
     * newer one, or replayed: a custom value that is newer than this stays.
     */
    receivedAt?: Date;
  } = {},
): Promise<ApplyLabelsResult> {
  const result: ApplyLabelsResult = {
    tags: 0,
    segments: 0,
    customValues: 0,
    unknownIdentities: 0,
  };
  const safeAssertions = assertions.filter((a) => a.kind !== 'tag' || !isReservedTeamTag(a.key));
  if (safeAssertions.length !== assertions.length) {
    result.reservedTeamTags = assertions.length - safeAssertions.length;
    assertions = safeAssertions;
  }
  if (assertions.length === 0) return result;
  // Tag/custom-only pages also write rows a merge adopts before evaluating.
  if (options.deferDerived) await requireGraphFence(tx, 'labels.apply');
  else await lockWorkspace(tx, 'exclusive', 'labels.apply');
  /*
   * When this page writes, read under the lock. `options.now` is the source's time — a
   * push's request, read before its transaction began and before it queued
   * behind whatever held the lock — and a merge that committed in between is
   * stamped later than it. The memberships and statuses the evaluation below
   * opens are dated by the erasure (ADR 0016), so they take this clock.
   */
  const writtenAt = await clockNow(tx);
  // A source's time, compared with the times of other sources: a push's receipt,
  // which is the application's clock too.
  const now = options.now ?? new Date();

  // Resolve each identity to its member once, however many labels it carries.
  const identityIds = new Set<string>();
  for (const a of assertions) {
    const id = identityIdByExternalId.get(a.externalId);
    if (id === undefined) result.unknownIdentities += 1;
    else identityIds.add(id);
  }
  const memberByIdentity = await lockIdentityMembers(tx, [...identityIds], undefined, options);
  // Definitions are other row locks and follow the complete member set.
  if (assertions.some((a) => a.kind === 'segment'))
    await lockSegmentRows(tx, options.deferDerived ? 'held' : 'exclusive');
  // `identities.member_id` is moved in the same transaction as every merge (see
  // erasedGuard), so under this fence it names a survivor; the walk is belt and
  // braces, once for the whole page, and costs one query when nothing is merged.
  const survivor = await resolveMemberIds(tx, [...new Set(memberByIdentity.values())]);
  const erased = await erasedGuard(tx, survivor.values(), 'drop');

  /**
   * A tag, segment or field definition is per *workspace*, and an import
   * asserts the same handful of them over and over: one CSV column becomes one
   * `champion` tag on every row. Each `createTag` / `createSegment` /
   * `defineCustomField` is two to three round trips, so without these an
   * import would pay them once per assertion instead of once per distinct label.
   */
  const tagByName = new Map<string, { id: string; name: string }>();
  const tagNames = new Map<string, string>();
  const segmentByName = new Map<string, SegmentView>();
  const segmentById = new Map<string, SegmentView>();
  const fieldByKey = new Map<string, CustomFieldView>();
  // Resolve only Common Room's custom-field IDs, once under the graph fence.
  const compatKeys = assertions.some((a) => a.commonRoomField)
    ? await commonRoomFieldKeys(tx)
    : undefined;
  const nameOf = await lowerNames(
    tx,
    assertions.filter((a) => a.kind !== 'custom').map((a) => a.key.trim()),
  );
  /** Members this page actually changed, and what changed, for one `member.updated` each. */
  const changed = new Map<string, Set<string>>();
  const deltas = new Map<string, MemberUpdateDeltas>();
  const tagWrites: (typeof memberTags.$inferInsert)[] = [];
  const segmentWrites: (typeof segmentMembers.$inferInsert)[] = [];
  const customWrites: CustomValueAssertion[] = [];
  const flush = async () => {
    for (const slice of chunk(tagWrites)) {
      const inserted = await tx
        .insert(memberTags)
        .values(slice)
        .onConflictDoNothing()
        .returning({ memberId: memberTags.memberId, tagId: memberTags.tagId });
      if (!options.historical)
        await recordEvents(
          tx,
          inserted.map((row) => ({
            topic: 'member.tagged',
            data: { member_id: row.memberId, tag_id: row.tagId, tag_name: tagNames.get(row.tagId) },
          })),
        );
      result.tags += inserted.length;
      for (const row of inserted) {
        const tagName = tagNames.get(row.tagId) ?? '';
        noteChanged(changed, row.memberId, 'tags');
        addMemberDeltas(deltas, row.memberId, tagDeltas({ id: row.tagId, name: tagName }, false));
      }
    }
    await writeCustomAssertions(
      tx,
      customWrites,
      options.receivedAt ?? now,
      changed,
      deltas,
      options.receivedAt !== undefined,
    );
    for (const slice of chunk(segmentWrites)) {
      const inserted = await tx
        .insert(segmentMembers)
        .values(slice)
        .onConflictDoNothing()
        .returning({ memberId: segmentMembers.memberId, segmentId: segmentMembers.segmentId });
      result.segments += inserted.length;
      const bySegment = new Map<string, string[]>();
      for (const row of inserted) {
        noteChanged(changed, row.memberId, 'segments');
        const segment = segmentById.get(row.segmentId);
        addMemberDeltas(deltas, row.memberId, {
          segments_entered: [{ segment_id: row.segmentId, segment_name: segment?.name ?? '' }],
        });
        const ids = bySegment.get(row.segmentId) ?? [];
        ids.push(row.memberId);
        bySegment.set(row.segmentId, ids);
      }
      /*
       * The materialised side of the same fact, as `addToSegment` writes it.
       * Every import, not only a historical one: without the `explicit` row a
       * CSV's segment column would put people in `segment_members` but no count,
       * chip or status. A snapshot is dated by its extraction; an
       * ordinary page by the clock under the lock, as its evaluation is.
       */
      for (const [segmentId, ids] of bySegment)
        await openExplicitMemberships(
          tx,
          segmentId,
          ids,
          options.historical ? now : writtenAt,
          options.historical ? 'migration.snapshot' : 'ingest.labels',
          options.deferDerived ? 'held' : 'exclusive',
          segmentById.get(segmentId)?.definition,
        );
    }
    tagWrites.length = 0;
    segmentWrites.length = 0;
    customWrites.length = 0;
  };

  for (const a of assertions) {
    const identityId = identityIdByExternalId.get(a.externalId);
    if (identityId === undefined) continue;
    const cached = memberByIdentity.get(identityId);
    if (cached === undefined) continue;
    const memberId = survivor.get(cached) ?? cached;
    if (erased.has(memberId)) continue;
    const key = a.key.trim();
    if (key.length === 0) continue;
    if (a.kind === 'tag') {
      const seen = tagByName.get(nameOf(key));
      // A push may name a tag by the id the API gave it, as every other write can.
      const tag =
        seen ??
        (UUID.test(key) ? await liveTagById(tx, key) : undefined) ??
        (
          await ensureTag(
            tx,
            {
              name: key,
              ...(options.actor !== undefined ? { actor: options.actor } : {}),
            },
            options.deferDerived,
          )
        ).row;
      if (isReservedTeamTag(tag.name)) {
        result.reservedTeamTags = (result.reservedTeamTags ?? 0) + 1;
        continue;
      }
      const tagId = tag.id;
      tagByName.set(nameOf(key), tag);
      tagNames.set(tag.id, tag.name);
      tagWrites.push({ memberId, tagId, ...actorColumns(options.actor) });
      continue;
    }
    if (a.kind === 'segment') {
      const seen = segmentByName.get(nameOf(key));
      // Creating a segment materialises it. Keep that read after preceding
      // assertions, including tags and custom values.
      if (seen === undefined) await flush();
      const segment =
        seen ??
        (await (options.deferDerived ? createImportedSegment : createSegment)(tx, {
          name: key,
          ...(options.actor !== undefined ? { actor: options.actor } : {}),
        }));
      segmentByName.set(nameOf(key), segment);
      segmentById.set(segment.id, segment);
      segmentWrites.push({ segmentId: segment.id, memberId, ...actorColumns(options.actor) });
      continue;
    }
    const resolved = a.commonRoomField
      ? compatKeys?.get(UUID.test(key) ? key.toLowerCase() : key)
      : undefined;
    const fieldKey = resolved ?? key;
    const seenField = fieldByKey.get(fieldKey);
    // A clear has no type. Defining a missing field here would pin every later
    // contact to the default string type, even after a typed value arrived.
    if (a.commonRoomField && a.value === undefined && !seenField && !resolved) continue;
    const field =
      seenField ??
      (await defineCustomField(tx, {
        key: fieldKey,
        ...(a.valueType !== undefined ? { valueType: a.valueType } : {}),
        ...(a.providedBy !== undefined ? { providedBy: a.providedBy } : {}),
      }));
    fieldByKey.set(fieldKey, field);
    if (field.subject === 'organisation')
      throw new CustomFieldSubjectError(
        'field.subject: organisation field cannot be set on a member',
      );
    customWrites.push({
      memberId,
      identityId,
      fieldId: field.id,
      key: field.key,
      value: a.value ?? null,
      items: a.items ? itemsText(a.items) : null,
    });
    result.customValues += 1;
  }
  await flush();
  if (!options.historical) await recordMembersUpdatedByKind(tx, changed, undefined, deltas);
  // One evaluation for the complete page: intermediate custom values must
  // not announce segment transitions that the final value would undo.
  if (!options.historical) {
    if (changed.size) await evaluateSegmentsFor(tx, [...changed.keys()], { by: 'ingest.labels' });
    if (options.deferDerived)
      await markDerivedDirty(
        tx,
        [...survivor.values()].filter((id) => !erased.has(id)),
      );
  }
  return result;
}

function noteChanged(into: Map<string, Set<string>>, memberId: string, kind: string): void {
  const seen = into.get(memberId);
  if (seen === undefined) into.set(memberId, new Set([kind]));
  else seen.add(kind);
}

export { BULK_MEMBER_LIMIT } from './constants.js';
export {
  BulkLimitError,
  CustomFieldNotFoundError,
  ReservedTagError,
  SegmentNotFoundError,
  SegmentStatusError,
  TagNotFoundError,
} from './errors.js';
export {
  MAX_SEGMENT_STATUSES,
  parseSegmentStatuses,
  SEGMENT_STATUS_TONES,
  type SegmentStatusDef,
  type SegmentStatusTone,
} from './segment-store.js';
export {
  type AddToSegmentResult,
  addCsvToSegment,
  addToSegment,
  type CreateSegmentInput,
  createSegment,
  getSegment,
  type ListSegmentsResult,
  listSegments,
  removeFromSegment,
  type SegmentCounts,
  type SegmentListEntry,
  type SegmentStatus,
  type SegmentView,
  segmentDefinitionFilters,
  segmentMemberIds,
  segmentStatus,
  updateSegment,
} from './segments.js';

async function recordMemberTagChanges(
  tx: TenantTx,
  memberIds: string[],
  tag: { id: string; name: string },
  remove: boolean,
) {
  await recordEvents(
    tx,
    memberIds.map((memberId) => ({
      topic: remove ? 'member.untagged' : 'member.tagged',
      data: { member_id: memberId, tag_id: tag.id, tag_name: tag.name },
    })),
  );
}

/** A clear never defines a field; a new key cannot contain accidental shell whitespace. */
export async function assertCustomFieldWrite(tx: TenantTx, key: string, value: string | null) {
  const existing = await findCustomFieldRow(tx, key.trim());
  if (existing?.archived_at)
    throw new RequestRefusedError(
      'USAGE',
      'This custom field is archived.',
      'Restore it with archive_custom_field and archived: false before setting a value.',
    );
  if (!existing) {
    if (value === null || value.trim() === '')
      throw new RequestRefusedError(
        'USAGE',
        'No such custom field; nothing to clear.',
        'Use list_custom_fields to find an existing key.',
      );
    if (/\s/.test(key.trim()))
      throw new RequestRefusedError(
        'USAGE',
        'A new custom-field key cannot contain whitespace.',
        'Use underscores in the key and name for a display label.',
      );
  }
}

/** Update a definition without changing its key, type, values or history. */
export async function updateCustomField(
  tx: TenantTx,
  input: {
    expected?: Expected | undefined;
    field: string;
    agent_visible?: boolean | undefined;
    name?: string | undefined;
    description?: string | undefined;
  },
  actor: Actor,
  agentChannel = false,
): Promise<CustomFieldView> {
  await lockWorkspace(tx, 'exclusive', 'custom.fields.update');
  if (
    agentChannel &&
    input.agent_visible === true &&
    (await agentPrivacyMode(tx)) === 'pseudonymous'
  )
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Agent privacy is pseudonymous in this workspace: agents cannot make custom fields visible. Change it in Settings, at a terminal, or with an integration key/session.',
    );
  const field = await findCustomFieldRow(tx, input.field);
  if (!field) throw new RequestRefusedError('NOT_FOUND', 'No such custom field in this workspace.');
  checkExpected(input.expected, field);
  const patch: { agentVisible?: boolean; name?: string; description?: string } = {};
  const changed: string[] = [];
  if (input.agent_visible !== undefined && input.agent_visible !== field.agent_visible) {
    patch.agentVisible = input.agent_visible;
    changed.push('agent_visible');
  }
  if (input.name !== undefined && input.name !== field.name) {
    if (field.subject !== 'organisation') await pinLegacyFilterReferences(tx);
    patch.name = input.name;
    changed.push('name');
  }
  if (input.description !== undefined && input.description !== field.description) {
    patch.description = input.description;
    changed.push('description');
  }
  if (changed.length) {
    await tx
      .update(customFields)
      .set({ ...patch, updatedAt: sql`now()` })
      .where(eq(customFields.id, field.id));
    await tx.insert(schema.auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'custom_field.updated',
      subjects: { fieldId: field.id },
      after: { changed },
    });
  }
  const updated = await findCustomFieldRow(tx, field.id);
  if (!updated) throw new Error('updated custom field disappeared');
  return customFieldView(updated);
}

/** An import creates explicit membership, never a workspace-wide filter walk. */
async function createImportedSegment(tx: TenantTx, input: Parameters<typeof createSegment>[1]) {
  const row = await storeSegment(tx, input, 'held');
  return row.existing ?? getSegment(tx, row.id);
}
