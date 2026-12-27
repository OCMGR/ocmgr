import type { SourceKind } from '@ocmgr/core';
import {
  anyEstimateDisproved,
  estimateDisproved,
  lockWorkspace,
  type TenantTx,
  tryLockWorkspace,
} from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import {
  activityTaggedWithSql,
  activityTagSubjectsSql,
  sameActivityThreadSql,
} from '../activity-tags.js';
import { MILESTONE_ONLY_SQL } from '../analytics-contribution.js';
import { notErasedIdentitySql } from '../erasedGuard.js';
import { resolveMemberIds } from '../member-resolution.js';
import { needsReplySql } from '../query.js';
import { locationOf, matchesRule, type RoutingCandidate } from '../routing-match.js';
import { filterReferences } from '../segment-filter-references.js';

import { getWorkspaceSettings, isOutsideCommunitySql } from '../team.js';
import { toneSureSql } from '../tone-state.js';
import {
  activityEvents,
  connections,
  deliveries,
  identities,
  iso,
  ROUTING_ANCHOR_GRACE_SECONDS,
  RULE_CONFIGURATION_SELECT,
  type RuleConfigurationRow,
  ruleConfigurationView,
} from './shared.js';

// ---------------------------------------------------------------------------
// Evaluate: activity → deliveries
// ---------------------------------------------------------------------------

export interface CandidateRow {
  [column: string]: unknown;
  tone: import('@ocmgr/core').ToneLabel | null;
  id: string;
  type: string;
  ref: string | null;
  payload: unknown;
  occurred_at: Date | string;
  member_id: string;
  identity_id: string;
  source_kind: SourceKind;
  is_team: boolean;
  first_on_source: boolean;
  connection_created_at: Date | string;
}

function boundedRoutingActivity(tx: TenantTx) {
  return anyEstimateDisproved(
    tx,
    [identities, activityEvents].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'routing_activity_relation_sample',
    })),
  );
}

function boundedRoutingAssignments(tx: TenantTx) {
  return estimateDisproved(tx, {
    select: sql`select activity_event_id from activity_tags`,
    label: 'routing_tag_assignment_sample',
  });
}

/**
 * Everything the rules need to know about one activity event, in one query.
 *
 * "First on this source" is asked of the *member*, not the identity: somebody
 * who has been in Slack for a year and whose second Slack account we have just
 * matched is not a first-time contributor, and a rule that announced them as
 * one would be the identity graph publishing its own duplicate.
 *
 * A badge is given to somebody, so it is neither a first activity nor an
 * earlier one: a member who only reads must not be announced for a badge, and
 * their first post must be.
 */
export async function routingCandidate(
  tx: TenantTx,
  activityId: string,
  options: { reply?: boolean; organisationTags?: boolean; now?: Date } = {},
): Promise<RoutingCandidate | undefined> {
  const settings = await getWorkspaceSettings(tx);
  // Each queued event is a point lookup. A disproved tenant estimate can
  // otherwise turn its actor, earlier activity and thread tags into repeated
  // tenant scans; keep ordinary joins when their estimates remain credible.
  const boundedActivity = await boundedRoutingActivity(tx);
  const boundedAssignments = await boundedRoutingAssignments(tx);
  const [row] = (
    await tx.execute<CandidateRow>(sql`
      select a.id, a.type, a.ref, a.payload, a.occurred_at,
             (select t.label from activity_tone t where t.activity_event_id=a.id and t.redacted_at is null
                and ${toneSureSql('t')}) as tone,
             c.created_at as connection_created_at,
             i.member_id, i.id as identity_id, i.source_kind,
             ${isOutsideCommunitySql(settings, sql`i.member_id`)} as is_team,
             a.type not in ${MILESTONE_ONLY_SQL} and not exists (
               select 1
               ${
                 boundedActivity
                   ? sql`from ${identities} i2 cross join lateral (
                 select a2.id, a2.occurred_at, a2.type from ${activityEvents} a2
                 where a2.workspace_id=i2.workspace_id and a2.identity_id=i2.id
                   and (a2.occurred_at, a2.id) < (a.occurred_at, a.id) offset 0
               ) a2`
                   : sql`from ${activityEvents} a2 join ${identities} i2 on i2.id = a2.identity_id`
}
               where i2.member_id = i.member_id
                 ${boundedActivity ? sql`and i2.workspace_id=i.workspace_id` : sql``}
                 and i2.source_kind = i.source_kind
                 and a2.type not in ${MILESTONE_ONLY_SQL}
                 and ${notErasedIdentitySql(sql`i2.id`, boundedActivity ? sql`i2.workspace_id` : undefined)}
                 and (a2.occurred_at, a2.id) < (a.occurred_at, a.id)
             ) as first_on_source
      from ${activityEvents} a
      ${
        boundedActivity
          ? sql`cross join lateral (
        select i.* from ${identities} i where i.workspace_id=a.workspace_id and i.id=a.identity_id offset 0
      ) i`
          : sql`join ${identities} i on i.id = a.identity_id`
      }
      join ${connections} c on c.id = a.connection_id
      where a.id = ${activityId}::uuid
        and coalesce(a.payload->>'historical', 'false') <> 'true'
        -- An erased member's activity keeps its row with the payload nulled
        -- (ADR 0016), and an evaluation queued before the erasure, or the
        -- recovery path re-offering it, must not announce them.
        and ${notErasedIdentitySql(sql`i.id`, boundedActivity ? sql`i.workspace_id` : undefined)}
      limit 1
    `)
  ).rows;
  if (row === undefined) return undefined;
  const tagRows = (
    await tx.execute<{ name: string; id: string }>(sql`
      select t.name, t.id from member_tags mt join tags t on t.id = mt.tag_id
      where mt.member_id = ${row.member_id}::uuid and t.deleted_at is null
    `)
  ).rows;
  const activityTagRows = (
    await tx.execute<{ name: string; id: string }>(
      boundedActivity || boundedAssignments
        ? sql`
      with activity_page as materialized (
        select workspace_id, id, connection_id, thread_ref from activity_events where id=${row.id}::uuid
      ), activity_tag_subjects as (${activityTagSubjectsSql(boundedActivity, boundedAssignments)})
      select distinct name, tag_id as id from activity_tag_subjects
    `
        : sql`
    select distinct t.name, t.id from activity_events a
    join activity_events tagged on ${sameActivityThreadSql()}
    join activity_tags atg on atg.activity_event_id = tagged.id
    join tags t on t.id = atg.tag_id
    where a.id = ${row.id}::uuid and atg.removed_at is null and t.deleted_at is null
  `,
    )
  ).rows;
  const organisationTags = options.organisationTags
    ? (
        await tx.execute<{ id: string }>(sql`
    select distinct t.id from organisation_members om
    join organisation_tags ot on ot.organisation_id = om.organisation_id
    join tags t on t.id = ot.tag_id and t.deleted_at is null
    where om.member_id = ${row.member_id}::uuid and not om.erasure_pending
      and exists (select 1 from organisation_members community
        where community.organisation_id = om.organisation_id and not community.erasure_pending
          and not ${isOutsideCommunitySql(settings, sql`community.member_id`)})
  `)
      ).rows.map((tag) => tag.id)
    : [];
  const now = options.now ?? new Date();
  const reply = options.reply
    ? (
        await tx.execute<{ eligible: boolean }>(sql`
    select ${await needsReplySql(tx, { ...settings, replySlaHours: 0 }, undefined, false, now)}
      and not ${activityTaggedWithSql(sql`select id from tags where lower(name) = 'handled' and deleted_at is null`)} as eligible
    from activity_events a join identities i on i.id = a.identity_id where a.id = ${activityId}::uuid
  `)
      ).rows[0]?.eligible
    : false;
  return {
    organisationTags,
    ...(reply
      ? { needsReplyAgeHours: (now.getTime() - new Date(row.occurred_at).getTime()) / 3_600_000 }
      : {}),
    tone: row.tone,
    activityTags: activityTagRows.map((t) => t.id),
    activityId: row.id,
    source: row.source_kind,
    type: row.type,
    occurredAt: iso(row.occurred_at),
    connectionCreatedAt: iso(row.connection_created_at),
    memberId: row.member_id,
    identityId: row.identity_id,
    tags: tagRows.map((t) => t.id),
    team: row.is_team,
    firstOnSource: row.first_on_source,
    ...locationOf(row.source_kind, row.ref, row.payload),
  };
}

export interface EvaluateResult {
  activityId: string;
  busy?: true;
  /** Rules that wanted it. */
  matched: string[];
  /** Deliveries created *by this call* — a replay creates none. */
  created: { deliveryId: string; ruleId: string }[];
  /** Deliveries that already existed for these rules: the replay count. */
  existing: number;
}

/**
 * Which rules want this event, and one `deliveries` row for each.
 *
 * `onConflictDoNothing` on `(rule_id, activity_id)` is the whole idempotency
 * story: this function can be called any number of times for the same activity
 * and the second call creates nothing. That is what makes replaying a webhook
 * safe, and it is asserted directly in `routing.test.ts`.
 */
export async function evaluateActivity(
  tx: TenantTx,
  activityId: string,
  options: {
    tryFence?: boolean;
    activityTagged?: boolean;
    toneWritten?: boolean;
    replyRuleId?: string;
    now?: Date;
  } = {},
): Promise<EvaluateResult> {
  const [features] = (
    await tx.execute<{ organisations: boolean }>(sql`
    select exists(select 1 from routing_rules where enabled and deleted_at is null
      and filter ? 'organisation_tags') as organisations
  `)
  ).rows;
  const candidate = await routingCandidate(tx, activityId, {
    reply: options.replyRuleId !== undefined,
    organisationTags: features?.organisations === true,
    ...(options.now ? { now: options.now } : {}),
  });
  if (candidate === undefined) {
    return { activityId, matched: [], created: [], existing: 0 };
  }
  /*
   * The backfill guard, and it is a `where` clause rather than a setting.
   *
   * Routing is switched on against a community that already has a history. The
   * first ingest after a rule exists is routinely tens of thousands of events
   * going back years — and without this, every one of them that matches is a
   * Slack message. Nobody survives that channel, and there is no undo: the
   * messages are in somebody else's workspace by the time anybody notices.
   *
   * So the test is on **`occurred_at`, not on when we heard about it**: a rule
   * announces what *happens* while it exists. A webhook delayed by an outage,
   * an ingest nobody ran for a week, a queue that was down all afternoon — all
   * of those are events that happened after their rule, and all of them route
   * when they finally arrive. Old activity is still ingested, still matched,
   * still on the member's timeline; it is only not announced.
   *
   * There are two anchors and an event must postdate both:
   *
   * - **the rule's creation**, not its enabling. A rule saved disabled in March
   *   and switched on in September does not announce the summer. That is the
   *   conservative direction, and making a new rule is cheap.
   * - **the connection's creation**. A source connected *after* a rule was
   *   written arrives with years of history, and the slice of that history
   *   which happens to postdate the rule would otherwise be announced in one
   *   burst — the same flood, entered by the other door. Nothing that happened
   *   before we were connected to a source is news.
   *
   * `ROUTING_ANCHOR_GRACE_SECONDS` is the fuzz on both comparisons, because
   * one side of each is somebody else's clock.
   */
  const noEarlierThan = new Date(
    Date.parse(candidate.occurredAt) + ROUTING_ANCHOR_GRACE_SECONDS * 1000,
  );
  /*
   * A deliberate tag write is new metadata even on an old conversation, so a
   * tag-filtered rule created before the tag may announce an event the time
   * guards above would not. Only a tag written *after this event was ingested*
   * counts: a historical backfill that brings in the root or the replies of
   * a conversation somebody tagged last
   * month is still history, and stays silent. The one exception is an event
   * that arrived through a live path — a signed webhook, a push that said it
   * was live or manual activity (`webhook`), or an incremental poll (`poll`) —
   * which is a reply arriving now in a conversation somebody asked to hear
   * about, whenever the tag was written. Any other push (`push`) is history.
   * A tag a page wrote in its own transaction is never after its event.
   * Both sides are the database's clock read when the row is written, after
   * the workspace fence both writers take (ADR 0016's write stamps): a page
   * that waited on the fence while a tag committed stamps its
   * events after that tag, and a tag that waited while a page committed is
   * stamped after the page's events. A tag written by the transaction that
   * wrote an event of its thread takes that transaction's start instead.
   */
  const boundedActivity = await boundedRoutingActivity(tx);
  const boundedAssignments = await boundedRoutingAssignments(tx);
  const tagTimeFrom =
    boundedActivity || boundedAssignments
      ? sql`
    from activity_events a
    cross join lateral (
      select tagged.workspace_id, tagged.id from activity_events tagged
      where a.thread_ref is null and tagged.workspace_id=a.workspace_id and tagged.id=a.id
      union all
      select tagged.workspace_id, tagged.id from activity_events tagged
      where a.thread_ref is not null and tagged.workspace_id=a.workspace_id
        and tagged.connection_id=a.connection_id and tagged.thread_ref=a.thread_ref
      offset 0
    ) tagged
    cross join lateral (
      select atg.tag_id, atg.created_at from activity_tags atg
      where atg.workspace_id=tagged.workspace_id and atg.activity_event_id=tagged.id
        and atg.removed_at is null offset 0
    ) atg
    where a.id=${activityId}::uuid
  `
      : sql`from activity_tags atg
    join activity_events tagged on tagged.id = atg.activity_event_id
    join activity_events a on a.id = ${activityId}::uuid
    where ${sameActivityThreadSql()} and atg.removed_at is null`;
  const afterConnection =
    candidate.connectionCreatedAt === undefined ||
    Date.parse(candidate.connectionCreatedAt) <= noEarlierThan.getTime();
  // The exception belongs to the matching tag. Adding an unrelated tag
  // after import cannot make an earlier tag eligible. Keep both timestamp
  // comparisons in Postgres (microseconds), then resolve legacy filter names.
  const ordinary = sql`(${afterConnection} and r.created_at <= ${noEarlierThan.toISOString()}::timestamptz)`;
  const rows = await tx.execute<RuleConfigurationRow & { eligible_tags: string[] | null }>(sql`
    with tag_times as materialized (
      select atg.tag_id, max(atg.created_at) as added_at ${tagTimeFrom}
        and (atg.created_at > a.created_at or exists (
          select 1 from ingest_runs ir
          where ir.workspace_id = a.workspace_id and ir.id = a.ingest_run_id
            and ir.kind in ('webhook', 'poll')))
      group by atg.tag_id
    )
    select r.*, case when ${ordinary} then null else
      array(select tag_id from tag_times where added_at >= r.created_at) end as eligible_tags
    from (${RULE_CONFIGURATION_SELECT}) r
    where r.enabled and r.deleted_at is null
      ${options.replyRuleId ? sql`and r.id = ${options.replyRuleId}::uuid and r.filter ? 'needs_reply'` : sql`and not (r.filter ? 'needs_reply')`}
      ${options.activityTagged ? sql`and r.filter ? 'activity_tags'` : sql``}
      ${options.toneWritten ? sql`and r.filter ? 'tone'` : sql``}
      and (r.source_kind = ${candidate.source} or (r.source_kind is null and r.segment_id is null and (r.filter ? 'member' or r.filter ? 'organisation_tags')))
      and (${ordinary} or (r.filter ? 'activity_tags' and r.created_at <= (select max(added_at) from tag_times)))`);
  /*
   * A watched member is stored as the id somebody picked, and merges are
   * followed here. One batch walk for every watch this activity is checked
   * against, not a walk per rule: `route.evaluate` runs once per activity row,
   * and a workspace where each teammate follows a handful of people would
   * otherwise pay two queries per watch on every event.
   */
  const resolve = filterReferences(tx, 'legacy');
  const rules = [];
  for (const row of rows.rows) {
    const rule = ruleConfigurationView(row);
    rule.filter = await resolve(rule.filter);
    if (
      row.eligible_tags &&
      !rule.filter.activity_tags?.some(
        (id) => row.eligible_tags?.includes(id) && candidate.activityTags?.includes(id),
      )
    )
      continue;
    rules.push(rule);
  }
  const watched = rules.flatMap((r) => (r.filter.member === undefined ? [] : [r.filter.member]));
  if (watched.length > 0) {
    const survivors = await resolveMemberIds(tx, watched);
    for (const rule of rules) {
      if (rule.filter.member !== undefined)
        rule.filter.member = survivors.get(rule.filter.member) ?? rule.filter.member;
    }
  }
  const wanted = rules.filter((r) =>
    // Member watches can span sources; matchesRule applies both optional gates.
    matchesRule(
      {
        ...(r.source === undefined ? {} : { source: r.source }),
        eventTypes: r.eventTypes,
        filter: r.filter,
      },
      candidate,
    ),
  );
  const result: EvaluateResult = {
    activityId,
    matched: wanted.map((r) => r.id),
    created: [],
    existing: 0,
  };
  if (wanted.length === 0) return result;
  // The insert enrols question outcomes. A split or merge can change whose
  // rules apply between the match and the fence.
  if (options.tryFence) {
    if (!(await tryLockWorkspace(tx, 'shared', 'routing.evaluate')))
      return { ...result, busy: true };
  } else await lockWorkspace(tx, 'shared', 'routing.evaluate');
  const [owner] = (
    await tx.execute<{ member_id: string }>(sql`
      select member_id from identities i where i.id=${candidate.identityId}::uuid
        and ${notErasedIdentitySql(sql`i.id`)}`)
  ).rows;
  if (!owner) return { ...result, matched: [] };
  if (owner.member_id !== candidate.memberId) return evaluateActivity(tx, activityId, options);
  const inserted = await tx
    .insert(deliveries)
    .values(
      wanted.map((r) => ({
        ruleId: r.id,
        activityId,
        // A channel rule knows where it is going; a DM rule knows *who*, and
        // the conversation is opened when the card is actually posted. Both
        // are copied off the rule so a later edit does not redirect a delivery
        // that is already in flight.
        destinationConnectionId: r.destination.connectionId,
        channelId: r.destination.kind === 'channel' ? r.destination.channelId : null,
        destinationUserId: r.destination.kind === 'user' ? r.destination.userId : null,
      })),
    )
    .onConflictDoNothing({ target: [deliveries.ruleId, deliveries.activityId] })
    .returning({ id: deliveries.id, ruleId: deliveries.ruleId });
  result.created = inserted.map((d) => ({ deliveryId: d.id, ruleId: d.ruleId }));
  result.existing = wanted.length - inserted.length;
  return result;
}
