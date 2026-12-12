import { preciseIsoTimestamp } from '@ocmgr/core';
import { lockWorkspace, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { activityTaggedWithSql } from '../activity-tags.js';
import { notErasedIdentitySql } from '../erasedGuard.js';
import { needsReplySql } from '../query.js';
import { getWorkspaceSettings } from '../team.js';
import { evaluateActivity } from './evaluation.js';
import {
  ROUTING_ANCHOR_GRACE_SECONDS,
  RULE_CONFIGURATION_SELECT,
  type RuleConfigurationRow,
  ruleConfigurationView,
} from './shared.js';

export const REPLY_RULE_PAGE_SIZE = 200;

export async function replyRoutingRuleIds(tx: TenantTx, after?: string): Promise<string[]> {
  return (
    await tx.execute<{ id: string }>(sql`
    select id from routing_rules where enabled and deleted_at is null
      and segment_id is null and filter ? 'needs_reply'
      ${after ? sql`and id > ${after}::uuid` : sql``}
      order by id limit ${REPLY_RULE_PAGE_SIZE}
  `)
  ).rows.map((row) => row.id);
}

export interface ReplyRouteCursor {
  occurredAt: string;
  id: string;
}

/** One bounded page per rule. The queue carries the cursor, so non-matching
 * roots cannot starve later matches. Every cron restarts the walk to catch late
 * imports and changed metadata; the delivery unique key makes repeats safe.
 * Only roots newer than both routing anchors are candidates: enabling a rule
 * must never announce the source's historical backlog. A re-enabled rule also
 * excludes roots from before its latest activation, without clock grace. */
export async function sweepReplyRoutes(
  tx: TenantTx,
  ruleId: string,
  options: { now?: Date; after?: ReplyRouteCursor; limit?: number } = {},
) {
  await lockWorkspace(tx, 'exclusive', 'routing.reply.sweep');
  const [row] = (
    await tx.execute<RuleConfigurationRow>(sql`${RULE_CONFIGURATION_SELECT}
    where r.id = ${ruleId}::uuid and r.enabled and r.deleted_at is null
      and r.segment_id is null and r.filter ? 'needs_reply'`)
  ).rows;
  const created: { deliveryId: string; ruleId: string }[] = [];
  if (!row) return { created };
  const rule = ruleConfigurationView(row);
  if (!rule.filter.needs_reply) return { created };
  const now = options.now ?? new Date();
  const settings = await getWorkspaceSettings(tx);
  const limit = Math.max(1, Math.min(options.limit ?? 200, 200));
  const after = options.after;
  const roots = (
    await tx.execute<{ id: string; occurred_at: string }>(sql`
    select a.id, a.occurred_at::text from activity_events a
    join identities i on i.id = a.identity_id
    join connections c on c.id = a.connection_id
    where ${await needsReplySql(tx, { ...settings, replySlaHours: rule.filter.needs_reply.after_hours }, undefined, false, now)}
      and not ${activityTaggedWithSql(sql`select id from tags where lower(name) = 'handled' and deleted_at is null`)}
      and ${notErasedIdentitySql(sql`i.id`)}
      and coalesce(a.payload->>'historical', 'false') <> 'true'
      and a.occurred_at >= greatest(${rule.createdAt}::timestamptz, c.created_at)
        - make_interval(secs => ${ROUTING_ANCHOR_GRACE_SECONDS})
      ${row.reply_enabled_at ? sql`and a.occurred_at >= ${row.reply_enabled_at}::timestamptz` : sql``}
      ${rule.source ? sql`and i.source_kind = ${rule.source}` : sql``}
      and not exists(select 1 from deliveries d where d.rule_id = ${rule.id}::uuid and d.activity_id = a.id)
      ${after ? sql`and (a.occurred_at, a.id) > (${after.occurredAt}::timestamptz, ${after.id}::uuid)` : sql``}
    order by a.occurred_at, a.id limit ${limit}
  `)
  ).rows;
  for (const root of roots) {
    const result = await evaluateActivity(tx, root.id, { replyRuleId: rule.id, now });
    created.push(...result.created);
  }
  const last = roots.at(-1);
  return {
    created,
    ...(roots.length === limit && last
      ? {
          nextCursor: { occurredAt: preciseIsoTimestamp(last.occurred_at), id: last.id },
        }
      : {}),
  };
}
