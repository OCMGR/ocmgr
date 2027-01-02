import {
  type Actor,
  checkExpected,
  expectedFields,
  ORGANISATION_FIELDS,
  type OrganisationFilter,
  parseOrganisationFilter,
  SegmentFilterError,
  segmentReferencesTag,
} from '@ocmgr/core';
import { lockWorkspace, requireGraphFence, schema, type TenantTx } from '@ocmgr/db';
import { recordEvents } from '@ocmgr/events';
import { and, eq, getTableColumns, isNull, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { notErasedActivitySql } from './erasedGuard.js';
import { OrganisationSetNotFoundError } from './errors.js';
import { displayInstant } from './instant.js';
import {
  communityOrganisationsRelation,
  organisationReadySql,
  recentOrganisationActivity,
} from './organisation-community.js';
import { organisationPredicate } from './organisation-filter.js';
import { expectedFilterReferences, filterReferences } from './segment-filter-references.js';
import { canonicalJson } from './segment-store.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from './team-state.js';

const sets = schema.organisationSets;
export const ORGANISATION_SET_INLINE_LIMIT = 500;
const Filter = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    try {
      parseOrganisationFilter(value);
    } catch (e) {
      ctx.addIssue({
        code: 'custom',
        message: e instanceof Error ? e.message : 'Invalid organisation filter',
      });
    }
  })
  .describe(
    `Organisation-only filter tree: {all:[...]}, {any:[...]} or {field,op,value}. Fields and operators: ${ORGANISATION_FIELDS.map((f) => `${f.id} (${f.type}; ${f.operators.join(', ')}; example ${JSON.stringify(f.example)})`).join('; ')}. These differ from member filters returned by list_segment_fields.`,
  );
export const OrganisationSetView = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  filter: z.record(z.string(), z.unknown()),
  definitionVersion: z.int(),
  evaluatedAt: z.iso.datetime().nullable(),
  organisationCount: z.int(),
  archivedAt: z.iso.datetime().nullable(),
});
export const OrganisationSetPageInput = z
  .object({
    limit: z.int().min(1).max(200).default(50),
    cursor: z.uuid().optional(),
    include_archived: z.boolean().optional(),
  })
  .strict();
export const OrganisationSetCreateInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(2000).optional(),
    filter: Filter,
  })
  .strict();
const OrganisationSetUpdateInputFields = OrganisationSetCreateInput.partial()
  .extend({ id: z.uuid() })
  .strict();
export const OrganisationSetUpdateInput = OrganisationSetUpdateInputFields.extend({
  expected: expectedFields(OrganisationSetUpdateInputFields.shape, 'name', 'description', 'filter'),
});
export const OrganisationSetIdInput = z.object({ id: z.uuid() }).strict();
export const OrganisationSetPreviewInput = z.object({ filter: Filter }).strict();
export const OrganisationSetPreviewOutput = z.object({
  count: z.int(),
  organisationIds: z.array(z.uuid()),
  sampled: z.boolean(),
  organisations: z.array(z.object({ id: z.uuid(), key: z.string(), name: z.string() })),
});

async function savedFilter(tx: TenantTx, value: unknown): Promise<Record<string, unknown>> {
  const filter = parseOrganisationFilter(value);
  // Use the same ID-first resolution as the compiler: an identically named
  // tag must never replace the requested ID, including a deleted reference.
  return (await filterReferences(tx, 'save')(filter)) as Record<string, unknown>;
}
async function selected(tx: TenantTx, filter: unknown, ids?: readonly string[]) {
  const settings = await getWorkspaceSettings(tx);
  let relation = await communityOrganisationsRelation(tx, settings, ids);
  const activityWindow = (node: OrganisationFilter): boolean => {
    if ('all' in node) return node.all.some(activityWindow);
    if ('any' in node) return node.any.some(activityWindow);
    if ('not' in node) return activityWindow(node.not);
    return node.field === 'organisation.activity_90d';
  };
  if (activityWindow(parseOrganisationFilter(filter))) {
    // A clock-only sweep must age activity out even when no profile has caused
    // an organisation rebuild. Keep sink/segment reads unchanged; only sets
    // naming the rolling metric need this fresh, staff-excluded aggregation.
    const erasure = await notErasedActivitySql(tx);
    relation = sql`(
      with base as materialized (select * from ${relation}), activity as (
        select om.organisation_id, count(*)::int as n from organisation_members om
        join base b on b.id = om.organisation_id
        join identities i on i.member_id = om.member_id
        join activity_events a on a.identity_id = i.id
        where not ${isOutsideCommunitySetSql(settings, sql`om.member_id`)}
          and ${recentOrganisationActivity(erasure)}
        group by om.organisation_id
      ) select b.id, b.workspace_id, b.key, b.kind, b.name, b.domain,
        b.github_login, b.employees, b.member_count, b.first_seen, b.last_seen,
        coalesce(a.n, 0) as activity_90d
      from base b left join activity a on a.organisation_id = b.id
    )`;
  }
  const predicate = await organisationPredicate(tx, filter);
  return sql`select o.id from ${relation} o where ${organisationReadySql(sql`o.id`)} and ${predicate ?? sql`true`}
    and not exists (select 1 from organisation_aliases a where a.alias_key = o.key and a.removed_at is null)
    ${ids ? sql`and o.id = any(${sql.param([...ids])}::uuid[])` : sql``}`;
}
export async function previewOrganisationSet(
  tx: TenantTx,
  input: z.infer<typeof OrganisationSetPreviewInput>,
) {
  const filter = await savedFilter(tx, input.filter);
  const query = await selected(tx, filter);
  const [row] = (
    await tx.execute<{
      count: number;
      organisations: { id: string; key: string; name: string }[];
    }>(sql`
    with matching as materialized (${query}) select (select count(*)::int from matching) as count,
      coalesce((select jsonb_agg(to_jsonb(sample) order by sample.id) from (
        select o.id, o.key, o.name from (select id from matching order by id limit 20) page
        join organisations o on o.id = page.id
      ) sample), '[]'::jsonb) as organisations`)
  ).rows;
  const organisations = row?.organisations ?? [];
  return {
    count: row?.count ?? 0,
    organisationIds: organisations.map((org) => org.id),
    sampled: (row?.count ?? 0) > 20,
    organisations,
  };
}
export async function listOrganisationSets(
  tx: TenantTx,
  input: z.infer<typeof OrganisationSetPageInput>,
) {
  const rows = (
    await tx.execute<{
      id: string;
      name: string;
      description: string;
      filter: Record<string, unknown>;
      definitionVersion: number;
      evaluatedAt: string | null;
      organisationCount: number;
      archivedAt: string | null;
    }>(sql`
    select s.id, s.name, s.description, s.filter,
      ${displayInstant(sql`s.deleted_at`)} as "archivedAt", s.definition_version as "definitionVersion",
      ${displayInstant(sql`s.evaluated_at`)} as "evaluatedAt",
      (select count(*)::int from organisation_set_memberships m where m.set_id = s.id and m.left_at is null and ${organisationReadySql(sql`m.organisation_id`)}) as "organisationCount"
    from organisation_sets s where (${input.include_archived === true} or s.deleted_at is null)
      and (${input.cursor ?? null}::uuid is null or s.id > ${input.cursor ?? null}::uuid)
    order by s.id limit ${input.limit + 1}`)
  ).rows;
  return {
    sets: rows.slice(0, input.limit),
    nextCursor: rows.length > input.limit ? (rows[input.limit - 1]?.id ?? null) : null,
  };
}
async function getSet(tx: TenantTx, id: string, includeArchived = false) {
  const [row] = await tx
    .select({
      ...getTableColumns(sets),
      archived: displayInstant(sets.deletedAt) as SQL<string | null>,
      evaluated: displayInstant(sets.evaluatedAt) as SQL<string | null>,
    })
    .from(sets)
    .where(and(eq(sets.id, id), includeArchived ? undefined : isNull(sets.deletedAt)));
  if (!row) throw new OrganisationSetNotFoundError(id);
  return row;
}
async function view(tx: TenantTx, id: string, includeArchived = false) {
  const row = await getSet(tx, id, includeArchived);
  const [count] = (
    await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from organisation_set_memberships where set_id = ${id} and left_at is null and ${organisationReadySql(sql`organisation_id`)}`,
    )
  ).rows;
  return {
    id: row.id,
    archivedAt: row.archived,
    name: row.name,
    description: row.description,
    filter: row.filter,
    definitionVersion: row.definitionVersion,
    evaluatedAt: row.evaluated,
    organisationCount: count?.n ?? 0,
  };
}
export async function getOrganisationSet(
  tx: TenantTx,
  input: z.infer<typeof OrganisationSetPageInput> & { id: string },
) {
  const set = await view(tx, input.id, input.include_archived !== false);
  const rows = (
    await tx.execute<{
      organisationId: string;
      key: string;
      name: string;
      enteredAt: string;
      leftAt: string | null;
    }>(sql`
    select distinct on (m.organisation_id) m.organisation_id as "organisationId", o.key, o.name,
      ${displayInstant(sql`m.entered_at`)} as "enteredAt",
      ${displayInstant(sql`m.left_at`)} as "leftAt"
    from organisation_set_memberships m join organisations o on o.id = m.organisation_id
    where ${organisationReadySql(sql`o.id`)} and m.set_id = ${input.id} and (${set.archivedAt !== null} or m.left_at is null)
      and (${input.cursor ?? null}::uuid is null or m.organisation_id > ${input.cursor ?? null}::uuid)
    order by m.organisation_id, m.entered_at desc limit ${input.limit + 1}`)
  ).rows;
  return {
    set,
    organisations: rows.slice(0, input.limit),
    nextCursor: rows.length > input.limit ? (rows[input.limit - 1]?.organisationId ?? null) : null,
  };
}
async function diff(tx: TenantTx, set: typeof sets.$inferSelect, ids?: readonly string[]) {
  let query = sql`select null::uuid as id where false`;
  if (!set.deletedAt) {
    try {
      query = await selected(tx, set.filter, ids);
    } catch (error) {
      // A deleted saved reference fails the whole filter closed, including NOT.
      // It must neither widen the audience nor roll back the tag deletion.
      // Preview/save still reject missing references before reaching this diff.
      if (!(error instanceof SegmentFilterError)) throw error;
    }
  }
  const moved = (
    await tx.execute<{ organisation_id: string; direction: string }>(sql`
    with matching as materialized (${query}), departures as (
      update organisation_set_memberships m set left_at = clock_timestamp()
      where m.set_id = ${set.id} and m.left_at is null
        ${set.deletedAt ? sql`` : sql`and ${organisationReadySql(sql`m.organisation_id`)}`}
        ${ids ? sql`and m.organisation_id = any(${sql.param([...ids])}::uuid[])` : sql``}
        and not exists (select 1 from matching q where q.id = m.organisation_id)
      returning organisation_id
    ), arrivals as (
      insert into organisation_set_memberships (set_id, organisation_id)
      select ${set.id}::uuid, q.id from matching q
      where not exists (select 1 from organisation_set_memberships m where m.set_id = ${set.id}
        and m.organisation_id = q.id and m.left_at is null)
      on conflict do nothing returning organisation_id
    ) select organisation_id, 'entered' as direction from arrivals
      union all select organisation_id, 'left' as direction from departures`)
  ).rows;
  await recordEvents(
    tx,
    moved.map((row) => ({
      topic: `organisation_set.${row.direction}`,
      data: { organisation_set_id: set.id, organisation_id: row.organisation_id },
    })),
  );
  return {
    entered: moved.filter((r) => r.direction === 'entered').length,
    left: moved.filter((r) => r.direction === 'left').length,
  };
}
/** One worker transaction: definition changes restart the walk. */
export async function refreshOrganisationSetPage(
  tx: TenantTx,
  id: string,
  after?: string,
  version?: number,
  generation?: string | null,
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.sets.page');
  const set = await getSet(tx, id, true);
  const revision = { definitionVersion: set.definitionVersion, generation: set.refreshGeneration };
  // Archiving closes all memberships. A page already in the queue has no work left.
  if (set.deletedAt) return { next: undefined, ...revision };
  // A bulk rebuild or settings change can invalidate already-committed pages
  // without changing the filter. Legacy jobs lack the generation and restart.
  const current =
    version === set.definitionVersion &&
    generation !== undefined &&
    generation === set.refreshGeneration;
  const cursor = current ? (after ?? null) : null;
  const rows = (
    await tx.execute<{ id: string }>(sql`
    select id from (select id from organisations union select organisation_id as id from organisation_set_memberships where set_id = ${id} and left_at is null) candidates
    where (${cursor}::uuid is null or id > ${cursor}::uuid) order by id limit ${ORGANISATION_SET_INLINE_LIMIT + 1}`)
  ).rows;
  const page = rows.slice(0, ORGANISATION_SET_INLINE_LIMIT);
  if (page.length)
    await diff(
      tx,
      set,
      page.map((r) => r.id),
    );
  const next = rows.length > ORGANISATION_SET_INLINE_LIMIT ? page.at(-1)?.id : undefined;
  await tx
    .update(sets)
    .set({ evaluatedAt: next ? null : sql`now()` })
    .where(eq(sets.id, id));
  return { next, ...revision };
}
export async function refreshOrganisationSet(tx: TenantTx, id: string) {
  await lockWorkspace(tx, 'exclusive', 'organisation.sets.refresh');
  const set = await getSet(tx, id);
  // Keyset over both live companies and remembered memberships catches dissolution.
  let after: string | null = null;
  let entered = 0;
  let left = 0;
  for (;;) {
    const rows: { id: string }[] = (
      await tx.execute<{ id: string }>(sql`
      select id from (select id from organisations union select organisation_id as id from organisation_set_memberships where set_id = ${id} and left_at is null) candidates
      where (${after}::uuid is null or id > ${after}::uuid) order by id limit ${ORGANISATION_SET_INLINE_LIMIT}`)
    ).rows;
    if (!rows.length) break;
    const result = await diff(
      tx,
      set,
      rows.map((r) => r.id),
    );
    entered += result.entered;
    left += result.left;
    after = rows.at(-1)?.id ?? null;
    if (rows.length < ORGANISATION_SET_INLINE_LIMIT) break;
  }
  await tx.update(sets).set({ evaluatedAt: sql`now()` }).where(eq(sets.id, id));
  return { set: await view(tx, id), entered, left };
}
async function canRefreshInline(tx: TenantTx) {
  const rows = await tx
    .select({ id: schema.organisations.id })
    .from(schema.organisations)
    .offset(ORGANISATION_SET_INLINE_LIMIT)
    .limit(1);
  return rows.length === 0;
}
async function materialiseSaved(tx: TenantTx, id: string) {
  if (await canRefreshInline(tx)) return (await refreshOrganisationSet(tx, id)).set;
  return view(tx, id);
}
export async function createOrganisationSet(
  tx: TenantTx,
  input: z.infer<typeof OrganisationSetCreateInput>,
  actor: Actor = { type: 'system' },
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.sets.create');
  const filter = await savedFilter(tx, input.filter);
  const [row] = await tx
    .insert(sets)
    .values({ name: input.name, description: input.description ?? '', filter })
    .returning();
  if (!row) throw new Error('Missing organisation set');
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'organisation_set.created',
    subjects: { organisationSetId: row.id },
  });
  return materialiseSaved(tx, row.id);
}
export async function updateOrganisationSet(
  tx: TenantTx,
  input: z.infer<typeof OrganisationSetUpdateInput>,
  actor: Actor = { type: 'system' },
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.sets.update');
  const old = await getSet(tx, input.id);
  if (input.expected) {
    const expected = await expectedFilterReferences(tx, input.expected, parseOrganisationFilter);
    // A legacy set may still store names. Resolve it for comparison only.
    const filter =
      expected.filter == null ? old.filter : await filterReferences(tx, 'legacy')(old.filter);
    checkExpected(expected, { ...old, filter });
  }
  const filter = input.filter ? await savedFilter(tx, input.filter) : old.filter;
  const changed = canonicalJson(filter) !== canonicalJson(old.filter);
  await tx
    .update(sets)
    .set({
      name: input.name ?? old.name,
      description: input.description ?? old.description,
      filter,
      ...(changed ? { evaluatedAt: null, definitionVersion: old.definitionVersion + 1 } : {}),
    })
    .where(eq(sets.id, old.id));
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'organisation_set.updated',
    subjects: { organisationSetId: old.id },
  });
  return changed ? materialiseSaved(tx, old.id) : view(tx, old.id);
}
export async function deleteOrganisationSet(
  tx: TenantTx,
  id: string,
  actor: Actor = { type: 'system' },
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.sets.delete');
  const old = await getSet(tx, id);
  const deletedAt = new Date();
  await diff(tx, { ...old, deletedAt });
  await tx.update(sets).set({ deletedAt }).where(eq(sets.id, id));
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'organisation_set.deleted',
    subjects: { organisationSetId: id },
  });
  return { deleted: true };
}
/** Cheap changes are immediate; larger changes retain a durable stale marker. */
export async function evaluateOrganisationSetsFor(
  tx: TenantTx,
  ids: readonly string[],
  options: { sharedDerived?: boolean | undefined } = {},
) {
  if (!ids.length) return;
  // Shared callers hold the derived mutex. All other set writers stay exclusive.
  if (options.sharedDerived) await requireGraphFence(tx, 'profile.derived');
  else await lockWorkspace(tx, 'exclusive', 'organisation.sets.evaluate');
  const live = await tx.select().from(sets).where(isNull(sets.deletedAt));
  if (ids.length > ORGANISATION_SET_INLINE_LIMIT) {
    if (live.length) await markOrganisationSetsStale(tx, options);
    return;
  }
  for (const set of live) await diff(tx, set, [...new Set(ids)]);
}
export { ORGANISATION_FIELDS };

/** A deleted reference closes the whole filter. Restoring it can admit even
 * companies that never carried the tag, so assignment changes alone miss them. */
export async function organisationSetTagAvailabilityChanged(
  tx: TenantTx,
  tagId: string,
  defer = false,
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.sets.evaluate');
  const live = await tx
    .select({ id: sets.id, filter: sets.filter })
    .from(sets)
    .where(isNull(sets.deletedAt));
  const resolve = filterReferences(tx, 'legacy');
  const ids: string[] = [];
  for (const set of live)
    if (segmentReferencesTag(await resolve(set.filter), tagId)) ids.push(set.id);
  if (!ids.length) return;
  if (defer || !(await canRefreshInline(tx))) {
    await markOrganisationSetsStale(tx, { setIds: ids });
    return;
  }
  for (const id of ids) await refreshOrganisationSet(tx, id);
}

export async function markOrganisationSetsStale(
  tx: TenantTx,
  options: { sharedDerived?: boolean | undefined; setIds?: readonly string[] } = {},
) {
  if (options.sharedDerived) await requireGraphFence(tx, 'profile.derived');
  else await lockWorkspace(tx, 'exclusive', 'organisation.sets.stale');
  await tx
    .update(sets)
    .set({ evaluatedAt: null, refreshGeneration: sql`gen_random_uuid()` })
    .where(
      and(
        isNull(sets.deletedAt),
        options.setIds
          ? sql`${sets.id} = any(${sql.param([...options.setIds])}::uuid[])`
          : undefined,
      ),
    );
}
