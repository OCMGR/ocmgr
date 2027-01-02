import {
  estimateDisproved,
  planRowEstimate,
  schema,
  type TenantTx,
  type Tx,
  UNDERESTIMATE_FACTOR,
  withPlanRecovery,
  witnessRows,
} from '@ocmgr/db';
import { and, eq, gt, isNull, type SQL, sql } from 'drizzle-orm';
import { needsBoundedMemberLookup } from '../member-plan-estimate.js';
import { carriedSql } from '../segment-carried.js';
import { filterReferences } from '../segment-filter-references.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from '../team.js';
import {
  deliveries,
  RULE_CONFIGURATION_SELECT,
  type RuleConfigurationRow,
  routingRules,
  ruleConfigurationView,
  SEGMENT_EVENT_TYPES,
  SEGMENT_ROUTE_BATCH,
  SEGMENT_ROUTE_WINDOW_HOURS,
  SEGMENT_TOPIC,
  type SegmentEventType,
} from './shared.js';

// ---------------------------------------------------------------------------
// Segment rules: a segment's arrivals and departures → deliveries (ADR 0036)
// ---------------------------------------------------------------------------

export interface SegmentRouteDelivery {
  deliveryId: string;
  ruleId: string;
}

/** Delivery statistics can lag even when this workspace's members are known. */
async function underestimatedRuleDeliveries(tx: TenantTx, ruleId: string): Promise<boolean> {
  // The same predicate on both sides: selective rules with zero/one delivery
  // must not be mistaken for a badly underestimated populated history.
  return estimateDisproved(tx, {
    select: sql`select event_id from ${deliveries} where rule_id = ${ruleId}::uuid and event_id is not null`,
    label: 'delivery_sample',
  });
}

/** Domain-team filtering can expose skew in a rule's JSON/time event scope. */
async function ruleEventPlan(tx: TenantTx, predicate: SQL): Promise<'joins' | 'jit' | undefined> {
  const select = sql`select oe.id from outbound_events oe where ${predicate}`;
  const estimated = await planRowEstimate(tx, select);
  // Unlike base-tenant estimates, measured slow plans estimate 15–80 events.
  // Two 500-event pages cap the witness at 1,000 returned rows. Eightfold
  // underestimation proves join recovery; a full cap instead proves a broad
  // candidate set whose measured JIT compilation cost exceeds its execution.
  // That second case disables only JIT, preserving the caller's join policy.
  if (estimated === undefined) return undefined;
  const cap = SEGMENT_ROUTE_BATCH * 2;
  const limit = Math.min(Math.ceil(estimated * UNDERESTIMATE_FACTOR), cap);
  const found = await witnessRows(tx, select, limit, 'rule_event_sample');
  if (found >= estimated * UNDERESTIMATE_FACTOR) return 'joins';
  return found === cap ? 'jit' : undefined;
}

/**
 * Which workspaces have a live routing rule — the discovery half of
 * `route.segment_sweep`, run as `ocmgr_sweeper` over the five columns of
 * `routing_rules` migration 0097 grants it and nothing else.
 */
export async function workspacesWithSegmentRules(
  tx: Tx,
  limit = 200,
  after?: string,
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ workspaceId: routingRules.workspaceId })
    .from(routingRules)
    .where(
      and(
        eq(routingRules.enabled, true),
        isNull(routingRules.deletedAt),
        // Every live rule, not only segment rules: the same per-workspace
        // sweep enqueues the cards a reconnect released (reconnect-hold.ts),
        // and a source rule's card can be held as well as a segment rule's.
        after === undefined ? undefined : gt(routingRules.workspaceId, after),
      ),
    )
    .orderBy(routingRules.workspaceId)
    .limit(limit);
  return rows.map((r) => r.workspaceId);
}

/**
 * Turn the segment transitions a live segment rule has not yet posted into
 * deliveries (ADR 0036, decision 9).
 *
 * The transitions are the `segment.member_entered` and `segment.member_left`
 * rows the membership hooks already record — the same log destinations and
 * sinks read — so this is a third reader of it rather than a second source of
 * truth. Three rules make it safe to leave running:
 *
 * - **Exactly once** is `deliveries_rule_event_key`: `(rule, event)` is unique,
 *   so two sweeps racing, or a sweep re-reading a window, converge on one row
 *   and one card.
 * - **Only what happened since the rule existed, and only lately.** A rule
 *   announces movements after it was made and within
 *   `SEGMENT_ROUTE_WINDOW_HOURS`: switching one on over a segment with a
 *   thousand members posts nothing, and a worker down for a week does not
 *   flood a channel when it comes back.
 * - **The person clauses are asked in SQL**: `not_team` (on unless turned
 *   off) and `tags`, beside one that is not the rule's: the member is still
 *   active and was never erased, so a transition about somebody merged away
 *   or erased since is not delivered. All of them are asked before
 *   the batch limit, so a transition they exclude never takes a place in it.
 *
 * Nothing posts message text, because nothing here has any: the card is the
 * member card (`loadDeliverySubject`).
 */
export async function sweepSegmentRoutes(
  tx: TenantTx,
  options: { now?: Date; limit?: number } = {},
): Promise<SegmentRouteDelivery[]> {
  const now = options.now ?? new Date();
  const limit = Math.min(Math.max(options.limit ?? SEGMENT_ROUTE_BATCH, 1), SEGMENT_ROUTE_BATCH);
  const rows = (
    await tx.execute<RuleConfigurationRow>(
      sql`${RULE_CONFIGURATION_SELECT} where r.enabled and r.deleted_at is null and r.segment_id is not null`,
    )
  ).rows;
  // When a rule was last switched on or pointed at its segment: what moved
  // while it was off, or in another segment, is not this rule's to announce.
  const enabledAt = new Map(rows.map((row) => [row.id, row.reply_enabled_at]));
  const rules = rows.map(ruleConfigurationView);
  if (rules.length === 0) return [];
  // Filtering can inspect more events than the returned batch. Keep healthy
  // hash/filter-first plans. When a bounded witness disproves a near-empty
  // estimate, avoid repeated member and prior-delivery scans for this page.
  const recoverJoins = await needsBoundedMemberLookup(tx);
  const settings = await getWorkspaceSettings(tx);
  const since = new Date(now.getTime() - SEGMENT_ROUTE_WINDOW_HOURS * 3_600_000);
  const out: SegmentRouteDelivery[] = [];
  const resolve = filterReferences(tx, 'legacy');
  for (const rule of rules) {
    rule.filter = await resolve(rule.filter);
    if (rule.segment === undefined) continue;
    const segmentId = rule.segment.id;
    const types = rule.eventTypes.filter((t): t is SegmentEventType =>
      (SEGMENT_EVENT_TYPES as readonly string[]).includes(t),
    );
    if (types.length === 0) continue;
    const topics = sql.join(
      types.map((t) => sql`${SEGMENT_TOPIC[t]}`),
      sql`, `,
    );
    const floor = new Date(Math.max(Date.parse(rule.createdAt), since.getTime()));
    // The transition's own clock defines eligibility, including the rule's
    // creation floor. Share this exact scope with the bounded estimate witness.
    const switchedOn = enabledAt.get(rule.id) ?? null;
    const eventPredicate = sql`oe.topic in (${topics})
      and oe.payload->>'segment_id' = ${segmentId}
      and oe.occurred_at >= ${floor.toISOString()}::timestamptz
      ${switchedOn === null ? sql`` : sql`and oe.occurred_at >= ${switchedOn instanceof Date ? switchedOn.toISOString() : switchedOn}::timestamptz`}`;
    const transfers = (end: 'entered_at' | 'left_at', carried: SQL) => sql`
      select sm.member_id, sm.${sql.raw(end)} from ${schema.segmentMemberships} sm
      where sm.segment_id = ${segmentId}::uuid and sm.${sql.raw(end)} >= ${floor.toISOString()}::timestamptz
      group by 1, 2 having bool_and(${carried})`;
    const tags = (rule.filter.tags ?? []).map((t) => t.trim().toLowerCase()).filter((t) => t);
    const person = [
      ...(rule.filter.not_team
        ? [sql`not ${isOutsideCommunitySetSql(settings, sql`e.member_id`)}`]
        : []),
      ...(tags.length > 0
        ? [
            sql`exists (select 1 from member_tags rmt join tags rtg on rtg.id = rmt.tag_id
              where rmt.member_id = e.member_id and rtg.deleted_at is null
                and rtg.id::text in (${sql.join(
                  tags.map((t) => sql`${t}`),
                  sql`, `,
                )}))`,
          ]
        : []),
    ];
    const destination = rule.destination;
    const recoverHistory = recoverJoins || (await underestimatedRuleDeliveries(tx, rule.id));
    const eventPlan =
      !recoverHistory && rule.filter.not_team === true && settings.teamDomains.length > 0
        ? await ruleEventPlan(tx, eventPredicate)
        : undefined;
    const recoverPage = recoverHistory || eventPlan === 'joins';
    const recovery = recoverPage ? 'joins' : eventPlan === 'jit' ? 'jit' : undefined;
    const inserted = await withPlanRecovery(
      tx,
      recovery,
      async () =>
        (
          await tx.execute<{ id: string }>(sql`
        with picked as (
          select e.id, e.topic, e.member_id
          from (
            select oe.id, oe.topic, oe.occurred_at,
                   (oe.payload->>'member_id')::uuid as member_id
            from outbound_events oe
            where ${eventPredicate}
              -- \`occurred_at\`, not \`created_at\`: the transition's own instant, written
              -- by the same clock that stamped the rule's creation, so a database
              -- clock a few seconds behind cannot hide the first arrival.
              and not exists (select 1 from ${deliveries} dx
                               where dx.rule_id = ${rule.id}::uuid and dx.event_id = oe.id)
            -- Resolve the UUID before the indexed lookups under row security.
            offset 0
          ) e
          -- Still somebody: a transition up to a day old can name a
          -- member merged away since, whose card would name a tombstone, or one
          -- erased since, who asked not to be put anywhere again. The erasure's
          -- audit row commits before its event, which is what every other
          -- reader fences on too. Asked before the limit, with the rule's own
          -- person clauses, so what they exclude never takes a place in it.
          -- One key lookup for each event: as a plain join, old statistics can
          -- make it read every active member instead.
          cross join lateral (select from ${schema.members}
            where id = e.member_id and status = 'active' offset 0) mm
          where not exists (select 1 from ${schema.auditEvents} ra
                            where ra.action = 'member.redacted'
                              and ra.subjects->>'memberId' = e.member_id::text)
            -- A real transition can share a transfer's timestamp. Only
            -- suppress the event if every matching end is a transfer. These
            -- are read once: a lookup for each event can read the segment.
            and not case when e.topic = 'segment.member_left'
              then (e.member_id, e.occurred_at) in (${transfers('left_at', carriedSql.left('sm'))})
              else (e.member_id, e.occurred_at) in (${transfers('entered_at', carriedSql.entered('sm'))}) end
          ${person.length > 0 ? sql`and ${sql.join(person, sql` and `)}` : sql``}
          order by e.occurred_at, e.id
          limit ${limit}
        )
        insert into ${deliveries}
          (rule_id, event_id, member_id, segment_id, transition, destination_connection_id, channel_id, destination_user_id)
        select ${rule.id}::uuid, picked.id, picked.member_id, ${segmentId}::uuid,
               case when picked.topic = 'segment.member_left' then 'left' else 'entered' end,
               ${destination.connectionId}::uuid,
               ${destination.kind === 'channel' ? destination.channelId : null},
               ${destination.kind === 'user' ? destination.userId : null}
        from picked
        on conflict (rule_id, event_id) do nothing
        returning id
      `)
        ).rows,
    );
    for (const row of inserted) out.push({ deliveryId: row.id, ruleId: rule.id });
  }
  return out;
}
