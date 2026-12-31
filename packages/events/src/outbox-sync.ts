import { lockWorkspace, type TenantDb, usageWorkspaces } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { COMMONROOM_TOPIC_BY_NATIVE } from './commonroom.js';
import { DestinationError } from './destinations.js';
import { heldOriginalId } from './held.js';
import { mcpTenantId } from './mcp-tenant.js';
import { reservesWebhooks, reserveWebhooksIn } from './outbox-publish.js';
import type { EventsClient } from './outpost.js';

const horizon = 14 * 86400000;
type Target = { workspace: string; tenant: string; checked: number };
const uuid = z.uuid();

// A retry, a manual replay and a redelivery of the same logical event must
// not turn one acknowledgement into three sends. Keep the winning transport
// ID for drill-down. Never persist raw bodies, headers, notes or callback URLs.
export async function syncOutboxPage(
  db: TenantDb,
  client: EventsClient,
  workspace: string,
  tenant: string,
  now: Date,
) {
  const [scan] = await db.tenant(
    workspace,
    async (tx) =>
      (
        await tx.execute<{ through: Date | null; until: Date | null; cursor: string | null }>(sql`
 select through,until,"cursor" from outbox_scans where tenant=${tenant}`)
      ).rows,
  );
  const until = scan?.until ? new Date(scan.until) : now;
  const since = new Date(
    Math.max(
      until.getTime() - horizon,
      scan?.through ? new Date(scan.through).getTime() - 30000 : 0,
    ),
  );
  const page = await client.attempts(tenant, {
    since,
    until,
    pageLimit: 500,
    ...(scan?.cursor ? { cursor: scan.cursor } : {}),
  });
  if (page.nextCursor && page.nextCursor === scan?.cursor) throw new DestinationError(400);
  const agent = tenant !== workspace;
  const rows = page.attempts.flatMap((a) => {
    if (
      !a.time ||
      !a.id ||
      !a.destinationId ||
      a.destinationId.startsWith('sub_') !== agent ||
      !a.eventId
    )
      return [];
    const [prefix, ws, id] = a.eventId.split('.');
    if (agent && (prefix !== 'mcp' || ws !== workspace || !id)) return [];
    const key = agent ? id : (heldOriginalId(a.eventId) ?? a.eventId);
    if (!key) return [];
    const original = uuid.safeParse(key.split('.')[0]);
    return [
      {
        dest: a.destinationId,
        key,
        original: original.success ? original.data : null,
        transport: a.eventId,
        at: a.time,
        attempt: a.id,
        num: a.attemptNumber,
        code: a.code,
        manual: a.manual,
        state:
          a.status === 'success'
            ? 'received'
            : agent && (a.code === '410' || a.code === '413')
              ? 'rejected'
              : 'failed',
      },
    ];
  });
  const reserve = reservesWebhooks(rows);
  await db.tenant(workspace, async (tx) => {
    // The reservation below takes the graph fence. Take it before the receipt
    // rows, in erasure's graph-before-rows order.
    if (reserve) await lockWorkspace(tx, 'shared', 'outbox.reserve');
    if (rows.length)
      await tx.execute(sql`
 with batch as (
   select *,min(at) over(partition by dest,key) as first_at
   from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
   as r(dest text,key text,original uuid,transport text,at timestamptz,attempt text,num int,code text,manual boolean,state text)
 )
 insert into outbox_deliveries as d(tenant,destination_id,event_key,original_id,transport_id,first_at,last_at,attempt_id,attempts,code,manual,state,topic)
 select distinct on(dest,key) ${tenant},dest,key,original,transport,first_at,at,attempt,num,code,manual,state,
 (select case when batch.key like '%.commonroom'
    then ${JSON.stringify(COMMONROOM_TOPIC_BY_NATIVE)}::jsonb ->> e.topic
    else e.topic end from outbound_events e where e.id=batch.original)
 from batch order by dest,key,(state='received') desc,at desc,attempt desc
 on conflict (workspace_id,tenant,destination_id,event_key) do update
 set topic=coalesce(d.topic,excluded.topic),
 -- Pages run newest first, so an older attempt can arrive after the row exists.
 first_at=least(d.first_at,excluded.first_at),
 (transport_id,last_at,attempt_id,attempts,code,manual,state)=(
 select transport_id,last_at,attempt_id,attempts,code,manual,state from (
 select d.transport_id,d.last_at,d.attempt_id,d.attempts,d.code,d.manual,d.state
 union all select excluded.transport_id,excluded.last_at,excluded.attempt_id,excluded.attempts,excluded.code,excluded.manual,excluded.state
 ) x order by (state='received') desc,(state<>'waiting') desc,last_at desc,attempt_id desc limit 1)
 where d.state='waiting' or excluded.first_at<d.first_at or (d.topic is null and excluded.topic is not null) or
 (excluded.state='received',excluded.last_at,excluded.attempt_id)>(d.state='received',d.last_at,d.attempt_id)`);
    // In the cursor's transaction: a reservation that fails (a deadlock, a
    // timeout) rolls the page back, and the next run reads it again.
    if (reserve)
      await reserveWebhooksIn(
        tx,
        rows.map((r) => ({ ...r, tenant })),
      );
    await tx.execute(sql`insert into outbox_scans(tenant,through,until,"cursor",checked_at)
 values (${tenant},${page.nextCursor ? (scan?.through ?? null) : until},${page.nextCursor ? until : null},${page.nextCursor ?? null},${now})
 on conflict(workspace_id,tenant) do update set through=excluded.through,until=excluded.until,
 "cursor"=excluded."cursor",checked_at=excluded.checked_at`);
  });
  return !!page.nextCursor;
}

export async function expireOutbox(db: TenantDb) {
  for (let batch = 0; batch < 20; batch++) {
    const n = await db.sweeper(async (tx) => {
      const receipts = await tx.execute(sql`delete from outbox_deliveries where id in
 (select id from outbox_deliveries where first_at<now()-interval '14 days' order by first_at limit 1000)`);
      const scans = await tx.execute(sql`delete from outbox_scans where (workspace_id,tenant) in
 (select workspace_id,tenant from outbox_scans where checked_at<now()-interval '14 days' order by checked_at limit 1000)`);
      const signals = await tx.execute(
        sql`delete from signal_deliveries where id in (select id from signal_deliveries where created_at<now()-interval '14 days' order by created_at limit 1000)`,
      );
      return Math.max(receipts.rowCount ?? 0, scans.rowCount ?? 0, signals.rowCount ?? 0);
    });
    if (n < 1000) break;
  }
}

export function outboxJob(getClient: () => EventsClient | undefined | null) {
  return defineSystemJob({
    name: 'events.outbox',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    sendOptions: () => ({ singletonKey: 'events.outbox' }),
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const db = ctx.db;
      await expireOutbox(db);
      const client = getClient();
      if (!client) return;
      const start = Date.now();
      const targets: Target[] = [];
      for (const workspace of await usageWorkspaces(db)) {
        const rows = await db.tenant(workspace, async (tx) => {
          const principals = (
            await tx.execute<{ principal: string }>(
              sql`select principal from mcp_subscriptions union select principal from mcp_principal_tenants`,
            )
          ).rows;
          const times = (
            await tx.execute<{ tenant: string; checked_at: Date }>(
              sql`select tenant,checked_at from outbox_scans`,
            )
          ).rows;
          const checked = new Map(times.map((t) => [t.tenant, new Date(t.checked_at).getTime()]));
          return [workspace, ...principals.map((p) => mcpTenantId(workspace, p.principal))].map(
            (tenant) => ({ workspace, tenant, checked: checked.get(tenant) ?? 0 }),
          );
        });
        targets.push(...rows);
      }
      // One page per turn before returning to busy tenants. Persist the window
      // and cursor atomically so a crash never advances past uncommitted attempts.
      targets.sort((a, b) => a.checked - b.checked);
      let failed = 0;
      for (let i = 0; i < targets.length && i < 100 && Date.now() - start < 45000; i++) {
        const target = targets[i];
        if (!target) break;
        const { workspace, tenant } = target;
        try {
          if (await syncOutboxPage(db, client, workspace, tenant, new Date())) targets.push(target);
        } catch (error) {
          failed++;
          const reset = error instanceof DestinationError && error.statusCode === 400;
          // Discard an invalid cursor, but never advance the last complete window.
          await db.tenant(workspace, (tx) =>
            tx.execute(sql`insert into outbox_scans(tenant,checked_at) values(${tenant},now())
 on conflict(workspace_id,tenant) do update set checked_at=now(),
 "cursor"=case when ${reset} then null else outbox_scans."cursor" end,
 until=case when ${reset} then null else outbox_scans.until end`),
          );
        }
      }
      if (failed) ctx.log('Outbox delivery history refresh incomplete', { failed });
    },
  });
}
