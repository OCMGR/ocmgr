import { createHash } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  conflict,
  forbidden,
  type OperationsAccess,
  operationKey,
  pageInput,
  visibility as principalVisibility,
  unavailable,
} from './operations-access.js';

// Dispatch expiry leaves occurrences intact. Erasure can remove an entire
// episode and close the item while retaining earlier episodes (0375). Don't
// authorise a read or notification for that empty episode from the binding.
export function visibleWorkflowItem(i: SQL) {
  return sql`((${i}.closed_at is null or exists(
 select 1 from issue_occurrences o where o.item_id=${i}.id and o.episode=${i}.episode))
 and exists(select 1 from mcp_subscriptions s where s.id=${i}.subscription_id
 and s.principal=${i}.principal and coalesce(s.client_id,'')=${i}.client_id
 and s.expires_at>now() and mcp_subscription_authorized(s.id)))`;
}

// Private workflow items follow the live subscription grant even on direct
// detail URLs. Reuse this predicate before pagination, counting and mutation.
function visibility(a: OperationsAccess) {
  if (process.env.OCMGR_WORKFLOWS === 'off')
    return sql`source='source_connection' and principal='workspace'`;
  if (a.owner || a.operator) return principalVisibility(a);
  return sql`${principalVisibility(a)} and (source<>'remote' or principal='workspace' or exists(
 select 1 from mcp_subscriptions s where s.id=split_part(attention_items.source_key,':',1)
 and s.principal=${a.principal} and (${a.human} or coalesce(s.client_id,'')=${a.client})
 and s.expires_at>now() and mcp_subscription_authorized(s.id))) and (source not in ('workflow','gateway_call') or ${visibleWorkflowItem(sql`attention_items`)})`;
}
const items = schema.attentionItems,
  links = schema.issueOccurrences,
  history = schema.attentionActivity;
type Item = typeof items.$inferSelect;
type Cause = {
  source: string;
  key: string;
  service: string;
  reason: string;
  principal: string;
  client: string;
  silent?: boolean;
  request?: boolean;
  due?: Date;
  assignee?: string;
};
type Occurrence = { operation: string; runId?: string; dispatchId?: string; deliveryId?: string };

function issueDetail(item: Item) {
  return {
    item_id: item.id,
    episode: item.episode,
    revision: item.version,
    kind: item.kind,
    source: item.source,
    service: item.service,
    reason_code: item.reason,
    state: item.state,
    affected_count: item.impact,
    path: `/attention?item=${item.id}`,
  };
}
export async function journal(
  tx: TenantTx,
  item: Item,
  actor: string,
  action: string,
  key: string,
  comment?: string,
  silent = false,
) {
  await tx
    .insert(history)
    .values({ itemId: item.id, actor, action, key, comment: comment ?? null });
  if (silent) return;
  // A manual reopen keeps its command name in the activity history. Both
  // manual and automatic reopens use the same notification preference.
  const event = action === 'reopen' ? 'reopened' : action;
  const topic = (
    {
      opened: 'opened',
      reopened: 'reopened',
      claim: 'assigned',
      assign: 'assigned',
      resolve: 'resolved',
      resolved: 'resolved',
      review: item.closedAt ? null : 'updated',
    } as Record<string, string | null>
  )[event];
  if (topic && item.principal === 'workspace' && item.kind === 'issue') {
    const detail = issueDetail(item);
    await tx.execute(
      sql`select queue_signal(${`attention.${topic}`},null,${JSON.stringify(detail)}::jsonb) where not exists(select from attention_followers where item_id=${item.id} and recipient='workspace' and muted_until>now())`,
    );
  }
  // Only explicitly subscribed recipients can generate a delivery intent.
  await tx.execute(sql`insert into attention_notifications(item_id,recipient,key,kind)
 select ${item.id},recipient,${`${item.id}:${item.episode}:${key}`},${event}
 from attention_preferences p where (recipient='workspace' and ${item.principal === 'workspace' && item.kind === 'issue'}
 or (${item.source === 'gateway' && item.kind === 'request'} and recipient like 'user:%' and attention_owner(substr(recipient,6))) or recipient=${item.assignee} or exists(select 1 from attention_followers f where f.item_id=${item.id} and f.recipient=p.recipient and following))
 and (settings->'events') ? ${event} and not exists(select 1 from attention_followers f where f.item_id=${item.id} and f.recipient=p.recipient and muted_until>now())
 on conflict do nothing`);
}
export async function openAttention(tx: TenantTx, c: Cause, o: Occurrence) {
  const identity = {
    source: c.source,
    sourceKey: c.key,
    principal: c.principal,
    clientId: c.client,
  };
  const created = await tx
    .insert(items)
    .values({
      ...identity,
      kind: c.request ? 'request' : 'issue',
      reason: c.reason,
      service: c.service,
      assignee: c.assignee ?? null,
      dueAt: c.due ?? null,
      state: c.request ? 'needs_input' : 'open',
      impact: 0,
    })
    .onConflictDoNothing()
    .returning();
  const item =
    created[0] ??
    (
      await tx
        .select()
        .from(items)
        .where(
          and(
            eq(items.source, c.source),
            eq(items.sourceKey, c.key),
            eq(items.principal, c.principal),
            eq(items.clientId, c.client),
          ),
        )
        .for('update')
    )[0];
  if (!item) return unavailable();
  const episode = item.episode + Number(!!item.closedAt);
  // The occurrence trigger binds the item to its subscription for all writer versions.
  const [added] = await tx
    .insert(links)
    .values({ ...o, itemId: item.id, episode })
    .onConflictDoNothing()
    .returning();
  if (!added) return item;
  const reopened = !!item.closedAt;
  const [next] = await tx
    .update(items)
    .set({
      episode,
      closedAt: null,
      state: reopened ? 'open' : item.state,
      impact: reopened ? 1 : item.impact + 1,
      version: item.version + Number(!created.length),
      updatedAt: new Date(),
    })
    .where(eq(items.id, item.id))
    .returning();
  if (!next) return unavailable();
  if (created.length || reopened)
    await journal(
      tx,
      next,
      'system',
      reopened ? 'reopened' : 'opened',
      `opened-${episode}`,
      undefined,
      c.silent,
    );
  return next;
}

export type NewSourceIssue = Pick<Cause, 'key' | 'reason' | 'service' | 'silent'> & {
  operation: string;
};

// No one can follow, mute or claim a newly inserted item before commit.
// Only the workspace preference can apply to these initial notifications.
// Races and existing episodes use the ordinary locked lifecycle instead.
export async function openSourceIssues(tx: TenantTx, issues: NewSourceIssue[]) {
  if (!issues.length) return;
  const source = { source: 'source_connection', principal: 'workspace', clientId: '' };
  const created = await tx
    .insert(items)
    .values(
      issues.map((i) => ({
        ...source,
        kind: 'issue',
        sourceKey: i.key,
        reason: i.reason,
        service: i.service,
      })),
    )
    .onConflictDoNothing()
    .returning();
  const byKey = new Map(issues.map((i) => [i.key, i]));
  if (created.length) {
    await tx.insert(links).values(
      created.map((item) => ({
        itemId: item.id,
        episode: item.episode,
        operation: byKey.get(item.sourceKey)?.operation ?? unavailable(),
      })),
    );
    await tx.insert(history).values(
      created.map((item) => ({
        itemId: item.id,
        actor: 'system',
        action: 'opened',
        key: `opened-${item.episode}`,
      })),
    );
    const notify = created.filter((item) => !byKey.get(item.sourceKey)?.silent);
    if (notify.length) {
      await tx.execute(sql`select queue_signal('attention.opened',null,detail)
        from jsonb_array_elements(${JSON.stringify(notify.map(issueDetail))}::jsonb) detail`);
      await tx.execute(sql`insert into attention_notifications(item_id,recipient,key,kind)
        select i.id,p.recipient,i.id::text||':'||i.episode||':opened-'||i.episode,'opened'
        from attention_items i cross join attention_preferences p
        where i.id=any(${sql.param(notify.map((item) => item.id))}::uuid[])
        and p.recipient='workspace' and (p.settings->'events') ? 'opened'
        on conflict do nothing`);
    }
    for (const item of created) byKey.delete(item.sourceKey);
  }
  for (const issue of byKey.values()) {
    await openAttention(tx, { ...source, ...issue, client: '' }, { operation: issue.operation });
  }
}

// The first delivery opens (or reopens) the episode and journals the original
// impact of one. The item lock then covers the rest of this same-cause run.
export async function openDeliveryIssues(
  tx: TenantTx,
  cause: Cause,
  deliveries: Occurrence[],
): Promise<void> {
  const [first, ...rest] = deliveries;
  if (!first) return;
  const item = await openAttention(tx, cause, first);
  if (!rest.length) return;
  if (item.closedAt) {
    // The first operation was a duplicate on a closed episode.
    return openDeliveryIssues(tx, cause, rest);
  }
  const added = await tx
    .insert(links)
    .values(rest.map((o) => ({ ...o, itemId: item.id, episode: item.episode })))
    .onConflictDoNothing()
    .returning({ id: links.id });
  if (added.length)
    await tx
      .update(items)
      .set({
        impact: item.impact + added.length,
        version: item.version + added.length,
        updatedAt: new Date(),
      })
      .where(eq(items.id, item.id));
}

export async function recoverAttention(tx: TenantTx, where: SQL, state = 'recovered') {
  // Use the same item-before-occurrence lock order as ingestion and manual review.
  const affected = await tx
    .select()
    .from(items)
    .where(
      sql`closed_at is null and id in (select item_id from issue_occurrences where state='open' and ${where})`,
    )
    .orderBy(items.id)
    .for('update');
  for (const item of affected) {
    const changed = await tx
      .update(links)
      .set({ state })
      .where(and(eq(links.itemId, item.id), eq(links.state, 'open'), where))
      .returning({ delivery: links.deliveryId });
    if (!changed.length) continue;
    const impact = Math.max(0, item.impact - changed.length);
    const [next] = await tx
      .update(items)
      .set({
        impact,
        updatedAt: new Date(),
        // A delivery projection advances once per signal. Workflow recoveries
        // have no delivery id and advance once per affected item.
        version: item.version + new Set(changed.map((c) => c.delivery)).size,
        ...(impact
          ? {}
          : { state: item.kind === 'request' ? state : 'resolved', closedAt: new Date() }),
      })
      .where(eq(items.id, item.id))
      .returning();
    if (!impact && next)
      await journal(tx, next, 'system', next.state, `closed-${item.episode}-${next.version}`);
  }
}
export const attentionQuery = z.strictObject({
  ...pageInput,
  area: z.enum(['sources', 'deliveries', 'automations', 'access']).optional(),
  connection_id: z.uuid().optional(),
  kind: z.enum(['issue', 'request']).optional(),
  state: z.enum(['active', 'closed', 'open', 'in_progress', 'needs_input']).optional(),
  assignee: z.string().max(220).optional(),
  service: z.string().max(256).optional(),
});
export const attentionView = z.object({
  id: z.uuid(),
  kind: z.string(),
  service: z.string(),
  reason: z.string(),
  state: z.string(),
  source: z.string(),
  sourceKey: z.string(),
  connection_id: z.uuid().optional(),
  detectedAt: z.string(),
  assignee: z.string().nullable(),
  mine: z.boolean(),
  shared: z.boolean(),
  impact: z.number(),
  version: z.number(),
  updatedAt: z.string(),
  dueAt: z.string().nullable(),
});
export const attentionPage = z.object({
  items: z.array(attentionView),
  nextCursor: z.uuid().nullable(),
});
export const attentionSummary = z.object({
  issues: z.number(),
  requests: z.number(),
  mine: z.number(),
  items: z.array(attentionView),
  asOf: z.string(),
});
export const attentionDetail = z.object({
  item: attentionView,
  connection: z
    .object({
      last_success_at: z.string().nullable(),
      intake_id: z.uuid().optional(),
      stage: z.enum(['resolved', 'waiting_for_sync', 'needs_repair']),
      action: z.enum(['intake', 'runs', 'settings', 'overview']),
    })
    .optional(),
  activity: z.array(
    z.object({
      actor: z.string(),
      action: z.string(),
      comment: z.string().nullable(),
      at: z.string(),
    }),
  ),
  occurrences: z.array(
    z.object({
      id: z.uuid(),
      deliveryId: z.string().nullable(),
      actionId: z.uuid().optional(),
      runId: z.string().nullable(),
      state: z.string(),
    }),
  ),
});
function show(i: Item, a: OperationsAccess) {
  return attentionView.parse({
    ...i,
    detectedAt: i.createdAt.toISOString(),
    ...(i.source === 'source_connection' ? { connection_id: i.sourceKey.split(':')[0] } : {}),
    shared: i.principal === 'workspace',
    mine: i.assignee === a.principal,
    updatedAt: i.updatedAt.toISOString(),
    dueAt: i.dueAt?.toISOString() ?? null,
  });
}
export async function listAttention(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof attentionQuery>,
) {
  const checks = [
    visibility(a),
    q.state === 'closed' ? sql`closed_at is not null` : sql`closed_at is null`,
  ];
  if (q.area)
    checks.push(
      sql`case when source='source_connection' then 'sources' when source in ('workflow','gateway_call','slack_workflow') then 'automations' when source='gateway' then 'access' else 'deliveries' end=${q.area}`,
    );
  if (q.connection_id)
    checks.push(
      sql`source='source_connection' and split_part(source_key,':',1)=${q.connection_id}`,
    );
  if (q.kind) checks.push(eq(items.kind, q.kind));
  if (q.state && q.state !== 'closed' && q.state !== 'active')
    checks.push(eq(items.state, q.state));
  if (q.service) checks.push(eq(items.service, q.service));
  if (q.assignee)
    checks.push(
      q.assignee === 'unassigned'
        ? sql`assignee is null`
        : eq(items.assignee, q.assignee === 'me' ? a.principal : q.assignee),
    );
  if (q.cursor)
    checks.push(
      sql`(updated_at,id)<(select updated_at,id from attention_items where id=${q.cursor} and ${visibility(a)})`,
    );
  const rows = await tx
    .select()
    .from(items)
    .where(and(...checks))
    .orderBy(desc(items.updatedAt), desc(items.id))
    .limit(q.limit + 1);
  return {
    items: rows.slice(0, q.limit).map((i) => show(i, a)),
    nextCursor: rows.length > q.limit ? (rows[q.limit - 1]?.id ?? null) : null,
  };
}
export async function summariseAttention(tx: TenantTx, a: OperationsAccess) {
  const [counts] = (
    await tx.execute<{ issues: number; requests: number; mine: number }>(
      sql`select count(*) filter(where kind='issue')::int issues,count(*) filter(where kind='request')::int requests,count(*) filter(where assignee=${a.principal})::int mine from attention_items where closed_at is null and ${visibility(a)}`,
    )
  ).rows;
  const rows = await tx
    .select()
    .from(items)
    .where(
      and(visibility(a), sql`closed_at is null and (assignee=${a.principal} or assignee is null)`),
    )
    .orderBy(sql`assignee nulls last,due_at nulls last`, desc(items.updatedAt), desc(items.id))
    .limit(2);
  return {
    ...(counts ?? { issues: 0, requests: 0, mine: 0 }),
    items: rows.map((i) => show(i, a)),
    asOf: new Date().toISOString(),
  };
}
export async function getAttention(tx: TenantTx, a: OperationsAccess, id: string) {
  const [item] = await tx
    .select()
    .from(items)
    .where(and(eq(items.id, id), visibility(a)));
  if (!item) return unavailable();
  const activity = await tx
    .select()
    .from(history)
    .where(eq(history.itemId, id))
    .orderBy(desc(history.createdAt))
    .limit(50);
  const occurrences = await tx
    .select({
      id: links.id,
      operation: links.operation,
      deliveryId: links.deliveryId,
      runId: links.runId,
      state: links.state,
    })
    .from(links)
    .where(and(eq(links.itemId, id), eq(links.episode, item.episode)))
    .orderBy(sql`case when state='open' then 0 else 1 end`, desc(links.createdAt), desc(links.id))
    .limit(50);
  const intake =
    item.source === 'source_connection' && item.sourceKey.endsWith(':intake')
      ? z.uuid().safeParse(occurrences[0]?.operation.split(':').at(-1)).data
      : undefined;
  const source =
    item.source === 'source_connection'
      ? (
          await tx.execute<{ last_success_at: Date | null }>(
            sql`select last_success_at from connections where id=split_part(${item.sourceKey},':',1)::uuid`,
          )
        ).rows[0]
      : null;
  return {
    ...(source
      ? {
          connection: {
            ...(intake ? { intake_id: intake } : {}),
            last_success_at: source.last_success_at
              ? new Date(source.last_success_at).toISOString()
              : null,
            stage: item.closedAt
              ? ('resolved' as const)
              : item.reason === 'waiting_for_sync'
                ? ('waiting_for_sync' as const)
                : ('needs_repair' as const),
            action: item.sourceKey.endsWith(':intake')
              ? ('intake' as const)
              : item.reason === 'run_failed' || item.reason === 'waiting_for_sync'
                ? ('runs' as const)
                : a.owner || a.operator
                  ? ('settings' as const)
                  : ('overview' as const),
          },
        }
      : {}),
    item: show(item, a),
    activity: activity.map((r) => ({
      actor: r.actor,
      action: r.action,
      comment: a.human || a.operator ? r.comment : null,
      at: r.createdAt.toISOString(),
    })),
    occurrences: occurrences.map(({ operation, ...row }) =>
      item.source === 'slack_workflow' &&
      operation.startsWith('slack_workflow:') &&
      z.uuid().safeParse(operation.slice('slack_workflow:'.length)).success
        ? { ...row, actionId: operation.slice('slack_workflow:'.length) }
        : row,
    ),
  };
}
export const triageInput = z.strictObject({
  id: z.uuid(),
  version: z.int().positive(),
  key: operationKey,
  occurrence: z.uuid().optional(),
  action: z.enum([
    'review',
    'claim',
    'assign',
    'comment',
    'follow',
    'unfollow',
    'mute',
    'resolve',
    'reopen',
  ]),
  assignee: z.string().max(200).optional(),
  mention: z.string().max(200).optional(),
  comment: z.string().trim().min(1).max(1000).optional(),
});
export async function triage(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof triageInput>,
  eligible: string[] = [],
) {
  if (!a.human && !a.operator) return forbidden();
  const [item] = await tx
    .select()
    .from(items)
    .where(and(eq(items.id, q.id), visibility(a)))
    .for('update');
  if (!item) return unavailable();
  if (
    item.source === 'source_connection' &&
    (q.action === 'resolve' || q.action === 'review') &&
    !a.owner &&
    !a.operator
  )
    return forbidden();
  if (item.kind !== 'issue') return forbidden('A request can only be decided at its source.');
  const prefix = `${a.principal}:${q.key}`;
  const key = `${prefix}:${createHash('sha256')
    .update(JSON.stringify([q.occurrence, q.assignee, q.mention]))
    .digest('hex')}`;
  const [prior] = await tx
    .select()
    .from(history)
    .where(
      and(
        eq(history.itemId, q.id),
        sql`(${history.key}=${prefix} or starts_with(${history.key},${`${prefix}:`}))`,
      ),
    );
  if (prior) {
    if (
      (prior.key !== prefix && prior.key !== key) ||
      prior.action !== q.action ||
      prior.comment !== (q.comment ?? null)
    )
      return conflict('This command ID is already in use.');
    return getAttention(tx, a, q.id);
  }
  if (item.version !== q.version) return conflict('This issue changed. Refresh before continuing.');
  if (['resolve', 'comment', 'review'].includes(q.action) && !q.comment)
    return conflict('Include a note for the team.');
  if (item.closedAt && q.action !== 'reopen') return conflict('This issue is closed.');
  if (
    q.mention &&
    (!a.owner ||
      q.action !== 'comment' ||
      item.principal !== 'workspace' ||
      !eligible.includes(q.mention))
  )
    return forbidden('Only an owner can notify a teammate about a shared issue.');
  const patch: Partial<Item> = { version: item.version + 1, updatedAt: new Date() };
  if (q.action === 'claim' || q.action === 'assign') {
    if (
      q.action === 'assign' &&
      (!a.owner ||
        !q.assignee ||
        !eligible.includes(q.assignee) ||
        (item.principal !== 'workspace' && q.assignee !== item.principal))
    )
      return forbidden();
    patch.assignee = q.action === 'claim' ? a.principal : (q.assignee ?? null);
    patch.state = 'in_progress';
  }
  if (q.action === 'review') {
    if (!q.occurrence) return conflict('Select one update to review.');
    const [reviewed] = await tx
      .update(links)
      .set({ state: 'reviewed' })
      .where(
        and(
          eq(links.id, q.occurrence),
          eq(links.itemId, q.id),
          eq(links.episode, item.episode),
          eq(links.state, 'open'),
        ),
      )
      .returning({ id: links.id });
    if (!reviewed) return conflict('That update is no longer outstanding.');
    patch.impact = Math.max(0, item.impact - 1);
    if (!patch.impact) {
      patch.closedAt = new Date();
      patch.state = 'resolved';
    }
  }
  if (q.action === 'resolve') {
    await tx
      .update(links)
      .set({ state: 'reviewed' })
      .where(and(eq(links.itemId, item.id), eq(links.state, 'open')));
    patch.impact = 0;
    patch.closedAt = new Date();
    patch.state = 'resolved';
  }
  if (q.action === 'reopen') {
    if (!item.closedAt) return conflict('This issue is already active.');
    const restored = await tx
      .update(links)
      .set({ state: 'open' })
      .where(
        and(
          eq(links.itemId, item.id),
          eq(links.episode, item.episode),
          eq(links.state, 'reviewed'),
        ),
      )
      .returning();
    if (!restored.length) return conflict('Recovered deliveries cannot be reopened.');
    patch.closedAt = null;
    patch.state = 'open';
    patch.impact = restored.length;
  }
  if (['follow', 'unfollow', 'mute'].includes(q.action)) {
    const f = schema.attentionFollowers;
    const change =
      q.action === 'mute'
        ? { mutedUntil: new Date(Date.now() + 86400000) }
        : { following: q.action === 'follow' };
    await tx
      .insert(f)
      .values({ itemId: q.id, recipient: a.principal, ...change })
      .onConflictDoUpdate({ target: [f.workspaceId, f.itemId, f.recipient], set: change });
  }
  const [next] = await tx.update(items).set(patch).where(eq(items.id, item.id)).returning();
  if (!next) return unavailable();
  // Use the same unique intent as a watched comment. Mention wins when
  // subscribed to both. A notification never grants access or subscribes its target.
  if (q.mention)
    await tx.execute(sql`insert into attention_notifications(item_id,recipient,key,kind)
  select ${next.id},recipient,${`${next.id}:${next.episode}:${key}`},'mention'
  from attention_preferences p where recipient=${q.mention} and settings->>'enabled'='true'
  and (settings->'events') ? 'mention' and not exists(select 1 from attention_followers f where f.item_id=${next.id} and f.recipient=p.recipient and muted_until>now()) on conflict do nothing`);
  await journal(tx, next, a.principal, q.action, key, q.comment);
  if (q.action === 'review' && next.closedAt)
    await journal(tx, next, 'system', 'resolved', `closed-${item.episode}-${next.version}`);
  return getAttention(tx, a, q.id);
}
