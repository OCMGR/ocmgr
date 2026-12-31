import { createHash } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { visibleWorkflowItem } from '@ocmgr/events';
import { and, desc, eq, isNull, notInArray, type SQL, sql } from 'drizzle-orm';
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

// Private workflow items follow the live subscription grant even on direct
// detail URLs. Reuse this predicate before pagination, counting and mutation.
export function attentionVisibility(a: OperationsAccess) {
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
  /** The same operation can happen again after it recovered, and then counts again. */
  repeats?: boolean;
  due?: Date;
  assignee?: string;
};
type Occurrence = { operation: string; runId?: string; dispatchId?: string; deliveryId?: string };

type JournalItem = Pick<
  Item,
  | 'id'
  | 'episode'
  | 'version'
  | 'kind'
  | 'source'
  | 'service'
  | 'reason'
  | 'state'
  | 'impact'
  | 'principal'
  | 'closedAt'
>;

function issueDetail(item: JournalItem) {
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
  return journalBatch(tx, [{ item, key }], actor, action, { comment, silent });
}

async function journalBatch(
  tx: TenantTx,
  entries: { item: JournalItem; key: string }[],
  actor: string,
  action: string,
  {
    comment,
    silent,
    notify = true,
  }: { comment?: string | undefined; silent?: boolean; notify?: boolean } = {},
) {
  await tx.insert(history).values(
    entries.map(({ item, key }) => ({
      itemId: item.id,
      actor,
      action,
      key,
      comment: comment ?? null,
    })),
  );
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
      review: 'updated',
    } as Record<string, string>
  )[event];
  if (topic) {
    const details = entries
      .filter(
        ({ item }) =>
          item.principal === 'workspace' &&
          item.kind === 'issue' &&
          !(event === 'review' && item.closedAt),
      )
      .map(({ item }) => issueDetail(item));
    if (details.length)
      await tx.execute(sql`select queue_signal(${`attention.${topic}`},null,detail)
        from jsonb_array_elements(${JSON.stringify(details)}::jsonb) detail
        where not exists(select from attention_followers where item_id=(detail->>'item_id')::uuid
          and recipient='workspace' and muted_until>now())`);
  }
  if (!notify) return;
  // The last review follows the review preference, but is deliverable only
  // while this episode is closed. Earlier pending reviews must still expire.
  await tx.execute(sql`insert into attention_notifications(item_id,recipient,key,kind)
 select i.id,p.recipient,e.key,
 case when ${event}='review' and i.closed_at is not null then 'review_closed' else ${event} end
 from unnest(${sql.param(entries.map(({ item }) => item.id))}::uuid[],
   ${sql.param(entries.map(({ item, key }) => `${item.id}:${item.episode}:${key}`))}::text[]) e(id,key)
 join attention_items i on i.id=e.id cross join attention_preferences p
 where (p.recipient='workspace' and i.principal='workspace' and i.kind='issue'
 or (i.source='gateway' and i.kind='request' and p.recipient like 'user:%' and attention_owner(substr(p.recipient,6))) or p.recipient=i.assignee or exists(select 1 from attention_followers f where f.item_id=i.id and f.recipient=p.recipient and following))
 and (p.settings->'events') ? ${event} and not exists(select 1 from attention_followers f where f.item_id=i.id and f.recipient=p.recipient and muted_until>now())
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
  let [added] = await tx
    .insert(links)
    .values({ ...o, itemId: item.id, episode })
    .onConflictDoNothing()
    .returning();
  // An open occurrence is already counted, and a person closed a reviewed one.
  if (!added && c.repeats)
    [added] = await tx
      .update(links)
      .set({ state: 'open', episode })
      .where(
        and(
          eq(links.itemId, item.id),
          eq(links.operation, o.operation),
          notInArray(links.state, ['open', 'reviewed']),
        ),
      )
      .returning();
  // The run still asks, but for something else.
  const reason = c.repeats && item.kind === 'request' ? c.reason : item.reason;
  if (!added) {
    if (item.closedAt || reason === item.reason) return item;
    const [changed] = await tx
      .update(items)
      .set({ reason, version: item.version + 1, updatedAt: new Date() })
      .where(eq(items.id, item.id))
      .returning();
    return changed ?? unavailable();
  }
  const reopened = !!item.closedAt;
  // Another question is news to everybody who follows new requests.
  const action = reopened && item.kind !== 'request' ? 'reopened' : 'opened';
  const [next] = await tx
    .update(items)
    .set({
      episode,
      reason,
      closedAt: null,
      state: reopened ? (item.kind === 'request' ? 'needs_input' : 'open') : item.state,
      impact: reopened ? 1 : item.impact + 1,
      version: item.version + Number(!created.length),
      updatedAt: new Date(),
    })
    .where(eq(items.id, item.id))
    .returning();
  if (!next) return unavailable();
  if (created.length || reopened)
    await journal(tx, next, 'system', action, `opened-${episode}`, undefined, c.silent);
  return next;
}

export type NewSourceIssue = Pick<Cause, 'key' | 'reason' | 'service' | 'silent'> & {
  operation: string;
};

export async function openSourceIssues(tx: TenantTx, issues: NewSourceIssue[]) {
  const groups = new Map<string, NewIssue>();
  for (const { operation, ...issue } of issues)
    groups.set(issue.key, {
      ...issue,
      principal: 'workspace',
      client: '',
      occurrences: [{ operation }],
    });
  await openIssues(tx, 'source_connection', groups);
}

export type NewIssue = Pick<
  Cause,
  'key' | 'reason' | 'service' | 'silent' | 'principal' | 'client'
> & {
  occurrences: Occurrence[];
};

// Acquire unique-index entries in a consistent order across workers, then
// lock conflicting items by id, matching recovery's lock order.
export async function openIssues(tx: TenantTx, source: string, groups: Map<string, NewIssue>) {
  const ordered = Array.from(groups.values())
    .filter((group) => group.occurrences.length)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  if (!ordered.length) return;
  const created = await tx
    .insert(items)
    .values(
      ordered.map((group) => {
        // A fresh item cannot conflict with previous operations, but the
        // page itself may repeat one. Match the occurrence unique index.
        const count = new Set(group.occurrences.map((o) => o.operation)).size;
        return {
          source,
          sourceKey: group.key,
          principal: group.principal,
          clientId: group.client,
          kind: 'issue',
          reason: group.reason,
          service: group.service,
          impact: count,
          version: count,
        };
      }),
    )
    .onConflictDoNothing()
    .returning();
  const fresh = new Set(created.map((item) => item.sourceKey));
  const conflicts = ordered.filter((group) => !fresh.has(group.key));
  const existing = conflicts.length
    ? await tx
        .select()
        .from(items)
        .where(sql`source=${source} and (source_key, principal, client_id) in (
        select * from unnest(${sql.param(conflicts.map((c) => c.key))}::text[],
          ${sql.param(conflicts.map((c) => c.principal))}::text[],
          ${sql.param(conflicts.map((c) => c.client))}::text[]))`)
        .orderBy(items.id)
        .for('update')
    : [];
  if (existing.length !== conflicts.length) return unavailable();
  const added = await tx
    .insert(links)
    .values(
      [...created, ...existing].flatMap((item) => {
        const group = groups.get(item.sourceKey) ?? unavailable();
        const episode = item.episode + Number(!!item.closedAt);
        return group.occurrences.map((o) => ({ ...o, itemId: item.id, episode }));
      }),
    )
    .onConflictDoNothing()
    .returning({ itemId: links.itemId });
  // A replay on a closed item must neither reopen it nor count toward a
  // later episode. Only advance by operations the unique index accepted.
  const counts = new Map<string, number>();
  for (const { itemId } of added) counts.set(itemId, (counts.get(itemId) ?? 0) + 1);
  // A new episode may have a different repair step or display name. Use
  // the same metadata in storage and in the first notification.
  const changed = existing
    .filter((item) => counts.has(item.id))
    .map((item) => {
      if (!item.closedAt) return item;
      const group = groups.get(item.sourceKey) ?? unavailable();
      return { ...item, reason: group.reason, service: group.service };
    });
  if (changed.length) {
    await tx.execute(sql`update attention_items i set
        episode=i.episode+(i.closed_at is not null)::int,
        state=case when i.closed_at is null then i.state else 'open' end,
        reason=c.reason,service=c.service,
        impact=case when i.closed_at is null then i.impact else 0 end+c.n,
        version=i.version+c.n,closed_at=null,updated_at=clock_timestamp()
      from unnest(${sql.param(changed.map((i) => i.id))}::uuid[],
        ${sql.param(changed.map((i) => counts.get(i.id)))}::int[],
        ${sql.param(changed.map((i) => i.reason))}::text[],
        ${sql.param(changed.map((i) => i.service))}::text[]) c(id,n,reason,service)
      where i.id=c.id`);
  }
  // Opening notifications describe the first occurrence even if the same
  // batch added several more to the stored impact.
  const reopened = changed.filter((item) => item.closedAt);
  for (const [action, rows] of [
    ['opened', created],
    ['reopened', reopened],
  ] as const) {
    for (const silent of [false, true]) {
      const entries = rows
        .filter((item) => !!groups.get(item.sourceKey)?.silent === silent)
        .map((item) => {
          const episode = item.episode + Number(!!item.closedAt);
          return {
            item: {
              ...item,
              episode,
              state: 'open',
              closedAt: null,
              impact: 1,
              version: item.closedAt ? item.version + 1 : 1,
            },
            key: `opened-${episode}`,
          };
        });
      if (entries.length) await journalBatch(tx, entries, 'system', action, { silent });
    }
  }
}

export async function openDeliveryIssues(tx: TenantTx, cause: Cause, deliveries: Occurrence[]) {
  if (!deliveries.length) return;
  if (cause.request || cause.due || cause.assignee !== undefined) {
    // Requests and explicitly assigned items need the full creation path.
    for (const delivery of deliveries) await openAttention(tx, cause, delivery);
    return;
  }
  await openIssues(tx, cause.source, new Map([[cause.key, { ...cause, occurrences: deliveries }]]));
}

export async function recoverAttention(
  tx: TenantTx,
  where: SQL,
  state = 'recovered',
  { includeReviewedDeliveries = false } = {},
) {
  const eligible = includeReviewedDeliveries
    ? sql`state in ('open','reviewed') and delivery_id is not null`
    : sql`state='open'`;
  // Use the same item-before-occurrence lock order as ingestion and manual review.
  const affected = await tx
    .select({ id: items.id })
    .from(items)
    .where(
      and(
        includeReviewedDeliveries ? undefined : isNull(items.closedAt),
        sql`id in (select item_id from issue_occurrences where ${eligible} and (${where}))`,
      ),
    )
    .orderBy(items.id)
    .for('update');
  if (!affected.length) return;
  const ids = sql`${sql.param(affected.map((i) => i.id))}::uuid[]`;
  // A late receipt retires a reviewed delivery so a manual reopen cannot
  // restore it. Review already removed it from impact and may have closed
  // the issue, so only open rows contribute to counts and notifications.
  const reviewed = includeReviewedDeliveries
    ? sql`settled as (
        update issue_occurrences set state='recovered'
        where item_id=any(${ids}) and state='reviewed' and delivery_id is not null and (${where})
      ),`
    : sql.empty();
  // Only count occurrences actually changed after acquiring the locks. Deliveries
  // advance once per delivery, Slack corrections once per execution, and other
  // workflows once per item (all their delivery IDs are null).
  const changed = await tx.execute<JournalItem>(sql`with ${reviewed} recovered as (
    update issue_occurrences set state=${state}
    where item_id=any(${ids}) and state='open' and (${where})
    returning item_id,delivery_id
  ), counts as (
    select item_id,count(*)::int n,
      count(distinct delivery_id)::int + bool_or(delivery_id is null)::int revisions
    from recovered group by item_id
  )
  update attention_items i set
    impact=greatest(0,i.impact-c.n),
    version=i.version+case when i.source='slack_workflow' then c.n else c.revisions end,
    updated_at=clock_timestamp(),
    state=case when i.impact>c.n then i.state when i.kind='request' then ${state} else 'resolved' end,
    closed_at=case when i.impact<=c.n then clock_timestamp() end
  from counts c where i.id=c.item_id
  returning i.id,i.episode,i.version,i.kind,i.source,i.service,i.reason,i.state,i.impact,i.principal,i.closed_at as "closedAt"`);
  // Requests take the supplied decision, issues always resolve.
  const closed = changed.rows.filter((i) => !i.impact);
  for (const action of new Set(closed.map((i) => i.state)))
    await journalBatch(
      tx,
      closed
        .filter((i) => i.state === action)
        .map((item) => ({ item, key: `closed-${item.episode}-${item.version}` })),
      'system',
      action,
    );
}
export const attentionQuery = z.strictObject({
  ...pageInput,
  area: z.enum(['sources', 'deliveries', 'automations', 'access']).optional(),
  connection_id: z.uuid().toLowerCase().optional(),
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
    attentionVisibility(a),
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
      sql`(updated_at,id)<(select updated_at,id from attention_items where id=${q.cursor} and ${attentionVisibility(a)})`,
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
      sql`select count(*) filter(where kind='issue')::int issues,count(*) filter(where kind='request')::int requests,count(*) filter(where assignee=${a.principal})::int mine from attention_items where closed_at is null and ${attentionVisibility(a)}`,
    )
  ).rows;
  const rows = await tx
    .select()
    .from(items)
    .where(
      and(
        attentionVisibility(a),
        sql`closed_at is null and (assignee=${a.principal} or assignee is null)`,
      ),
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
    .where(and(eq(items.id, id), attentionVisibility(a)));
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
    .where(and(eq(items.id, q.id), attentionVisibility(a)))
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
    // A receipt can already be committed while the worker is still catching
    // up. This also covers receipts processed before reviewed rows were retired.
    const reviewed = await tx
      .update(links)
      .set({
        state: sql`case when exists (
          select 1 from attention_signals s where s.source=${item.source}
            and s.delivery=${links.deliveryId} and s.state='recovered'
        ) then 'recovered' else 'open' end`,
      })
      .where(
        and(
          eq(links.itemId, item.id),
          eq(links.episode, item.episode),
          eq(links.state, 'reviewed'),
        ),
      )
      .returning({ state: links.state });
    const restored = reviewed.filter((row) => row.state === 'open').length;
    if (!restored) return conflict('Recovered deliveries cannot be reopened.');
    patch.closedAt = null;
    patch.state = 'open';
    patch.impact = restored;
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
  if (q.action === 'review' && next.closedAt) {
    // Keep the resolution in history and outbound signals. The review above
    // already queued the human action for subscribers.
    await journalBatch(
      tx,
      [{ item: next, key: `closed-${item.episode}-${next.version}` }],
      'system',
      'resolved',
      { notify: false },
    );
  }
  return getAttention(tx, a, q.id);
}
