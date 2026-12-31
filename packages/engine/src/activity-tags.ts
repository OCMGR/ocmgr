import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { and, eq, isNull, type SQL, sql } from 'drizzle-orm';

export { activityTaggedWithSql } from './activity-tag-predicate.js';

import { QUESTION_EVENT_TYPES } from './activity-types.js';
import { erasedGuard, erasedTwinIdentities } from './erasedGuard.js';
import { ActivityTagError, TagNotFoundError } from './errors.js';
import { actorColumns, UUID } from './label-helpers.js';
import { createTag, getTag, getTagReference } from './labels.js';

/**
 * The types that start a conversation where the root's own external id is not
 * the thread ref: every type `QUESTION_EVENT_TYPES` already classifies as a
 * root (Flarum's and Verint's `discussion_created`, Discord's
 * `thread_created`, the vendors' namespaced ones), plus the review and post
 * roots a question list has no use for. A root type missing here would leave a
 * tagged reply holding the tag itself. `post_created` stays out for the
 * reason `activity-types.ts` gives: it is Circle's root but Discourse's and
 * Flarum's reply.
 */
const THREAD_ROOT_TYPES = [
  ...new Set([
    ...QUESTION_EVENT_TYPES,
    'issue_opened',
    'pull_request',
    'pr',
    'post',
    'article',
    'gainsight-cc.article.created',
    'gainsight-cc.idea.created',
    'gainsight-cc.productUpdate.created',
  ]),
].sort();

/** A thread is scoped to its connection. In incomplete history the earliest
 * stored root is used only when metadata identifies one; otherwise the event
 * is its own subject.
 * This expression deliberately never opens the payload. */
export function activityRootSql(event: SQL = sql`a`): SQL {
  const rootTypes = sql.join(
    THREAD_ROOT_TYPES.map((t) => sql`${t}`),
    sql`, `,
  );
  return sql`coalesce((select root.id from activity_events root
    where ${event}.thread_ref is not null
      and root.connection_id = ${event}.connection_id
      and root.thread_ref = ${event}.thread_ref
      and (case
        when root.thread_ref like 'slack:%' then root.external_id = 'msg:' || substring(root.thread_ref from 7)
        when root.thread_ref like 'discourse:topic:%' then root.external_id = substring(root.thread_ref from 11)
        when root.thread_ref like 'discord:message:%' then root.external_id = 'message:' || split_part(root.thread_ref, ':', 4)
        when root.thread_ref like 'discord:thread:%' then root.external_id in ('thread:' || substring(root.thread_ref from 16), 'message:' || substring(root.thread_ref from 16))
        when root.thread_ref like 'circle:event:%' then
          root.external_id = 'event_created:' || substring(root.thread_ref from 14)
          or (root.external_id ~ '^[0-9]+:event_created:[0-9]+$'
            and split_part(root.external_id, ':', 3) = substring(root.thread_ref from 14))
        when root.thread_ref like 'circle:post:%' then
          root.external_id = 'post_created:' || substring(root.thread_ref from 13)
          or (root.external_id ~ '^[0-9]+:post_created:[0-9]+$'
            and split_part(root.external_id, ':', 3) = substring(root.thread_ref from 13))
        else root.external_id = root.thread_ref or root.type in (${rootTypes})
      end)
    order by root.occurred_at, root.id limit 1), ${event}.id)`;
}

/** Match from a stored tag's event, so an orphan's label survives a later root. */
export function sameActivityThreadSql(event: SQL = sql`a`, tagged: SQL = sql`tagged`): SQL {
  return sql`(${tagged}.id = ${event}.id or (${tagged}.connection_id = ${event}.connection_id
    and ${tagged}.thread_ref is not null and ${tagged}.thread_ref = ${event}.thread_ref))`;
}

/**
 * Materialize the page's tagged subjects once. Distinct thread keys avoid
 * re-reading a long thread for every displayed reply; the separate direct
 * branch lets both joins use equality instead of scanning events under an OR.
 * A thread carries each tag once, even if several replies were tagged before
 * its root arrived. Unthreaded events keep their own subject.
 */
export function activityTagSubjectsSql(bounded = false, boundedAssignments = false): SQL {
  // A stale tenant estimate otherwise drives each subject from every tag
  // assignment. Keep both the event and its assignments as correlated probes.
  const assignments = (event: SQL) =>
    boundedAssignments
      ? sql`cross join lateral (
        select atg.workspace_id, atg.tag_id, atg.removed_at from activity_tags atg
        where atg.workspace_id = ${event}.workspace_id and atg.activity_event_id = ${event}.id
          and atg.removed_at is null offset 0
      ) atg cross join lateral (
        select t.id, t.name, t.deleted_at from tags t
        where t.workspace_id = atg.workspace_id and t.id = atg.tag_id
          and t.deleted_at is null offset 0
      ) t`
      : sql`join activity_tags atg on atg.activity_event_id = ${event}.id
      join tags t on t.id = atg.tag_id`;
  return sql`select distinct tagged.connection_id, tagged.thread_ref, null::uuid as event_id,
    t.id as tag_id, t.name
    from (select distinct ${bounded || boundedAssignments ? sql`workspace_id,` : sql``} connection_id, thread_ref from activity_page where thread_ref is not null) keys
    ${
      bounded
        ? sql`cross join lateral (
      select tagged.workspace_id, tagged.id, tagged.connection_id, tagged.thread_ref from activity_events tagged
      where tagged.workspace_id = keys.workspace_id and tagged.connection_id = keys.connection_id
        and tagged.thread_ref = keys.thread_ref offset 0
    ) tagged`
        : sql`join activity_events tagged on tagged.connection_id = keys.connection_id and tagged.thread_ref = keys.thread_ref`
    }
    ${assignments(sql`tagged`)}
    where atg.removed_at is null and t.deleted_at is null
    union
    select p.connection_id, null::text, p.id, t.id, t.name
    from activity_page p
    ${assignments(sql`p`)}
    where p.thread_ref is null and atg.removed_at is null and t.deleted_at is null`;
}

/** A hashable subject join avoids one scan of all subjects per displayed row. */
export function activityPageTagsSql(): SQL {
  return sql`select p.id, array_agg(subject.name order by lower(subject.name), subject.tag_id) as tags
    from activity_page p
    join activity_tag_subjects subject on subject.connection_id = p.connection_id
      and coalesce(subject.thread_ref, subject.event_id::text) = coalesce(p.thread_ref, p.id::text)
      and (subject.thread_ref is null) = (p.thread_ref is null)
    group by p.id`;
}

export async function activityTagIds(
  tx: TenantTx,
  names: readonly string[],
  path: string,
  ignoreUnknown = false,
) {
  const ids: string[] = [];
  for (const name of names) {
    try {
      const tag = await getTagReference(tx, name.trim());
      if (tag.deletedAt) throw new TagNotFoundError(name);
      ids.push(tag.id);
    } catch (error) {
      if (!(error instanceof TagNotFoundError)) throw error;
      if (ignoreUnknown) continue;
      throw new ActivityTagError('USAGE', `${path}: unknown tag ${JSON.stringify(name)}`);
    }
  }
  return ids;
}

export async function tagActivity(
  tx: TenantTx,
  input: {
    eventId: string;
    tag: string;
    remove?: boolean;
    actor?: Actor;
  },
) {
  await lockWorkspace(tx, 'exclusive', 'activity.tag');
  const [event] = (
    await tx.execute<{ id: string }>(sql`
    select ${activityRootSql()} as id from activity_events a where a.id = ${input.eventId}::uuid
  `)
  ).rows;
  if (!event)
    throw new ActivityTagError('NOT_FOUND', 'event_id: activity not found in this workspace');
  const owners = await tx.execute<{ member_id: string; identity_id: string }>(sql`
    select i.member_id, i.id as identity_id from activity_events a join identities i on i.id=a.identity_id
    where a.id in (${input.eventId}::uuid, ${event.id}::uuid)
  `);
  // Only an addition can attach a fact to an erased person; erasure clears
  // their activity tags, so a removal is an unchanged no-op.
  if (!input.remove) {
    await erasedGuard(
      tx,
      owners.rows.map((r) => r.member_id),
    );
    // A source twin remains on a live holder after erasure. Check both the
    // requested event and its root before attaching a new conversation label.
    const twins = await erasedTwinIdentities(
      tx,
      owners.rows.map((r) => r.identity_id),
    );
    if (twins.size > 0)
      throw new ActivityTagError('USAGE', 'event_id: erased activity cannot be tagged');
  }
  let tag: Awaited<ReturnType<typeof getTag>> | undefined;
  try {
    tag = await getTag(tx, input.tag);
  } catch (error) {
    if (!(error instanceof TagNotFoundError) || input.remove || UUID.test(input.tag.trim()))
      throw error;
  }
  if (input.remove && tag?.deletedAt) throw new TagNotFoundError(input.tag);
  if (!tag || tag.deletedAt)
    tag = await createTag(tx, {
      name: tag?.name ?? input.tag,
      entityTypes: ['activity'],
      ...(input.actor ? { actor: input.actor } : {}),
    });
  const t = schema.activityTags;
  // A caller may name a UUID as well as a name. Resolve it before creating.
  let changed: boolean;
  const threadAssignments = sql`select atg.activity_event_id from activity_tags atg
    join activity_events tagged on tagged.id = atg.activity_event_id
    join activity_events a on a.id = ${event.id}::uuid
    where atg.tag_id = ${tag.id}::uuid and atg.removed_at is null
      and ${sameActivityThreadSql()}`;

  if (input.remove) {
    const rows = await tx
      .update(t)
      .set({ removedAt: new Date() })
      .where(
        and(
          sql`${t.activityEventId} in (${threadAssignments})`,
          eq(t.tagId, tag.id),
          isNull(t.removedAt),
        ),
      )
      .returning({ id: t.activityEventId });
    changed = rows.length > 0;
  } else {
    const existing = await tx.execute(threadAssignments);
    if (existing.rows.length)
      return { eventId: event.id, tagId: tag.id, name: tag.name, changed: false };
    /*
     * The tag routing gate compares this with `activity_events.created_at`,
     * so both use the database's clock, never the app's, and both are write
     * stamps (ADR 0016): read when the row is written, after the workspace
     * fence both writers take.
     * An ingested event is `clock_timestamp()` after the fence, and so is a
     * tag: a page that waited on the fence while a tag committed stamps its
     * events after that tag, and a tag that waited while a page committed is
     * stamped after that page's events — not at its own transaction's start,
     * which the page's events could follow. The one exception is the rule
     * "a tag a page wrote in its own transaction is never after its event":
     * when this transaction wrote an event of the thread (its `xmin` is ours),
     * the tag takes the transaction's start, which no event it wrote precedes.
     */
    const stamp = sql`(case when exists (
        select 1 from activity_events tagged join activity_events a on a.id = ${event.id}::uuid
        where ${sameActivityThreadSql()} and tagged.xmin = pg_current_xact_id_if_assigned()::xid)
      then now() else clock_timestamp() end)`;
    const rows = await tx
      .insert(t)
      .values({
        activityEventId: event.id,
        tagId: tag.id,
        createdAt: stamp,
        ...actorColumns(input.actor),
      })
      .onConflictDoUpdate({
        target: [t.activityEventId, t.tagId],
        set: { removedAt: null, ...actorColumns(input.actor), createdAt: stamp },
        setWhere: sql`${t.removedAt} is not null`,
      })
      .returning({ id: t.activityEventId });
    changed = rows.length > 0;
  }
  if (changed)
    await tx.insert(schema.auditEvents).values({
      actorType: input.actor?.type ?? 'user',
      actorId: input.actor?.id ?? null,
      action: input.remove ? 'activity.untagged' : 'activity.tagged',
      subjects: { eventId: event.id, tagId: tag.id },
      before: { tagged: Boolean(input.remove) },
      after: { tagged: !input.remove },
    });
  if (changed && !input.remove) {
    const [owner] = (
      await tx.execute<{ member_id: string }>(sql`
      select i.member_id from activity_events a join identities i on i.id = a.identity_id
      where a.id = ${event.id}::uuid`)
    ).rows;
    if (owner)
      await recordEvent(tx, {
        topic: 'activity.tagged',
        data: {
          activity_id: event.id,
          member_id: owner.member_id,
          tag_id: tag.id,
          tag_name: tag.name,
        },
      });
  }
  return { eventId: event.id, tagId: tag.id, name: tag.name, changed };
}
