import { lockWorkspace, schema, type TenantDb, type TenantTx, usageWorkspaces } from '@ocmgr/db';
import { visibleWorkflowItem } from '@ocmgr/events';
import { defineSystemJob } from '@ocmgr/jobs';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type NewIssue, openIssues, recoverAttention } from './attention.js';
import { confirmContact } from './community-actions.js';
import { failureIdentity, unknownTimeZone } from './errors.js';
import { preferencesInput } from './notifications.js';
import { validateRoutingTarget } from './routing/destinations.js';
import { directMessageChannel, postPrepared } from './routing/slack.js';
import type { RoutingRuntime } from './routing-jobs.js';

import { claimSources, projectSources, type SourceReader } from './source-attention.js';
import { isDatabaseAbbreviation } from './time-zones.js';

const signals = schema.attentionSignals;
export async function projectAttention(tx: TenantTx) {
  // Receipt projection resolves subjects. Take the fence before locking signals.
  await lockWorkspace(tx, 'shared');
  // If a process dies while posting, the provider may already have accepted
  // the notification. Keep an explicit unknown outcome and never blind-retry.
  await tx.execute(
    sql`update attention_notifications set state='unknown' where state='sending' and due_at<now()-interval '10 minutes'`,
  );
  const expired = await tx.execute<{ id: string }>(
    sql`update gateway_policy_requests set state='expired',decided_at=now() where id in(select id from gateway_policy_requests where state='pending' and expires_at<=now() limit 100 for update skip locked) returning id`,
  );
  if (expired.rows.length)
    await recoverAttention(
      tx,
      inArray(
        sql`operation`,
        expired.rows.map((r) => r.id),
      ),
      'expired',
    );
  const changes = await tx
    .select()
    .from(signals)
    .where(
      and(
        eq(signals.pending, true),
        notInArray(signals.source, ['source_dirty', 'source_verify', 'source_presence']),
      ),
    )
    .orderBy(signals.updatedAt, signals.id)
    .limit(100)
    .for('update', { skipLocked: true });
  const receipts = changes.filter((s) => s.source === 'crm_receipt' || s.source === 'sync_receipt');
  if (receipts.length) {
    await confirmContact(
      tx,
      receipts.map((s) => s.delivery),
    );
  }
  const issues = changes.filter((s) => s.source !== 'crm_receipt' && s.source !== 'sync_receipt');
  const failures = issues.filter(
    (s) => s.source === 'routine' && s.state === 'open' && s.reason === 'failed',
  );
  if (failures.length) {
    const routines = schema.routineDeliveries;
    const unknown = await tx
      .select({ id: routines.id })
      .from(routines)
      .where(
        and(
          inArray(
            routines.id,
            failures.map((s) => s.delivery),
          ),
          eq(routines.errorCode, 'outcome_unknown'),
        ),
      );
    const uncertain = new Set(unknown.map((r) => r.id));
    for (const s of failures) if (uncertain.has(s.delivery)) s.reason = 'uncertain';
  }

  // Read only the names and ownership fields needed by this page.
  const remoteIds = issues
    .filter((s) => s.state === 'open' && s.source === 'remote' && s.service.startsWith('sub_'))
    .map((s) => s.service);
  const subscriptions = schema.mcpSubscriptions;
  const remote = remoteIds.length
    ? await tx
        .select({
          id: subscriptions.id,
          principal: subscriptions.principal,
          client: subscriptions.clientId,
        })
        .from(subscriptions)
        .where(inArray(subscriptions.id, remoteIds))
    : [];
  const owners = new Map(remote.map((row) => [row.id, row]));
  const sinkIds = issues
    .filter((s) => s.state === 'open' && s.source === 'sink')
    .map((s) => s.service);
  const sinks = sinkIds.length
    ? await tx
        .select({
          id: schema.sinks.id,
          name: schema.sinks.name,
        })
        .from(schema.sinks)
        .where(inArray(schema.sinks.id, sinkIds))
    : [];
  const names = new Map(sinks.map((row) => [row.id, row.name]));

  // A recovery can close an episode, and a revised failure must retire its
  // previous occurrence first. Only group uninterrupted runs of new failures.
  for (let i = 0; i < issues.length; ) {
    const s = issues[i++];
    if (!s) break;
    const batch = [s];
    while (i < issues.length) {
      const next = issues[i];
      if (!next || next.source !== s.source || next.state !== s.state) break;
      if (s.state === 'open' && (s.revision > 1 || next.revision > 1)) break;
      batch.push(next);
      i++;
    }
    if (s.state !== 'open' || s.revision > 1)
      await recoverAttention(
        tx,
        sql`${inArray(
          sql`delivery_id`,
          batch.map((b) => b.delivery),
        )} and split_part(operation,':',1)=${s.source}`,
        'recovered',
        { includeReviewedDeliveries: true },
      );
    if (s.state !== 'open') continue;
    const groups = new Map<string, NewIssue>();
    for (const b of batch) {
      const key = `${b.service}:${b.reason}${b.reason === 'uncertain' ? `:${b.delivery}` : ''}`;
      let group = groups.get(key);
      if (!group) {
        const subscription = b.source === 'remote' && b.service.startsWith('sub_');
        const owner = subscription ? owners.get(b.service) : undefined;
        group = {
          key,
          principal: subscription ? (owner?.principal ?? 'restricted') : 'workspace',
          client: owner?.client ?? '',
          service: subscription
            ? 'Agent subscription'
            : b.source === 'sink'
              ? (names.get(b.service) ?? 'Sink')
              : b.service,
          reason: b.reason,
          occurrences: [],
        };
        groups.set(key, group);
      }
      group.occurrences.push({
        operation: `${b.source}:${b.delivery}:${b.revision}`,
        deliveryId: b.delivery,
      });
    }
    await openIssues(tx, s.source, groups);
  }
  if (changes.length)
    await tx
      .update(signals)
      .set({ pending: false })
      .where(
        inArray(
          signals.id,
          changes.map((s) => s.id),
        ),
      );
  await closeOldQuestions(tx);
  return changes.length;
}

/**
 * A run reports only under the newest plan, so nothing else closes a question
 * that a run asked under an older one. The end of a run closes its questions,
 * except those of a run that ended before that rule existed. A report that started before the change
 * can hold some of these items and need others. This skips what it holds, and
 * runs last, so that it waits for nothing while it holds the rest.
 */
async function closeOldQuestions(tx: TenantTx) {
  const { rows } = await tx.execute<{ id: string }>(sql`select i.id from attention_items i
    where i.closed_at is null and i.kind='request' and i.source='workflow' and (exists(
      select from issue_occurrences o join workflow_runs r on r.workspace_id=o.workspace_id and r.id=o.run_id
      where o.item_id=i.id and o.state='open' and r.state not in ('running','waiting')) or exists(
      select from issue_occurrences o
      join workflow_dispatches d on d.workspace_id=o.workspace_id and d.id=o.dispatch_id
      join workflow_definitions f on f.workspace_id=d.workspace_id and f.id=d.definition_id
      join workflow_definitions newer on newer.workspace_id=f.workspace_id
        and newer.subscription_id=f.subscription_id and newer.revision>f.revision
      where o.item_id=i.id and o.state='open'))
    order by i.id limit 500 for update of i skip locked`);
  if (rows.length)
    await recoverAttention(
      tx,
      inArray(
        sql`item_id`,
        rows.map((row) => row.id),
      ),
      'superseded',
    );
}

// Keep summary and individual notifications subject to live subscription access,
// including the final permission check immediately before a private message.
// Workflow and gateway_call items name their subscription (see attention.ts).
const stillVisible =
  () => sql`(${process.env.OCMGR_WORKFLOWS !== 'off'} or i.source='source_connection') and (i.source<>'source_connection' or exists(select 1 from connections c where c.id::text=split_part(i.source_key,':',1) and (c.status<>'paused' or i.source_key like '%:rotation'))) and (i.principal='workspace' or ((i.source not in ('workflow','gateway_call') or ${visibleWorkflowItem(sql`i`)}) and (i.source<>'remote' or exists(
 select 1 from mcp_subscriptions s where s.id=split_part(i.source_key,':',1) and s.principal=i.principal and coalesce(s.client_id,'')=i.client_id
 and s.expires_at>now() and mcp_subscription_authorized(s.id)))))`;

// Use the worker's Intl rules for named zones. Postgres can have a different
// tzdata release, so pass it a wall time with no further zone conversion.
async function summaryWallTime(tx: TenantTx, zone: string, at: Date) {
  if (isDatabaseAbbreviation(zone)) {
    // Preserve the fixed offset of existing settings such as CST.
    const { rows } = await tx.transaction((savepoint) =>
      savepoint.execute<{ stamp: string }>(
        sql`select to_char(${at.toISOString()}::timestamptz at time zone ${zone}, 'YYYY-MM-DD HH24:MI') as stamp`,
      ),
    );
    return rows[0]?.stamp;
  }
  const formatter = new Intl.DateTimeFormat('en', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(at).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export async function scheduleSummaries(tx: TenantTx, at?: Date) {
  const saved = await tx.execute<{ zone: string | null; epoch_ms: string }>(
    sql`select distinct settings->>'timezone' as zone,
        floor(extract(epoch from now()) * 1000)::bigint as epoch_ms
 from attention_preferences
 where recipient like 'user:%' and settings->>'summary'='true' and settings->>'enabled'='true'`,
  );
  const first = saved.rows[0];
  if (!first) return;
  const instant = at ?? new Date(Number(first.epoch_ms));
  const times: Record<string, string> = {};
  for (const { zone } of saved.rows) {
    if (!zone) continue;
    try {
      const stamp = await summaryWallTime(tx, zone, instant);
      if (stamp) times[zone] = stamp;
    } catch (error) {
      // A retired zone must not prevent reminders in the remaining zones.
      if (!(error instanceof RangeError) && !unknownTimeZone(error)) throw error;
    }
  }
  const clocks = JSON.stringify(times);
  await tx.execute(sql`insert into attention_notifications(recipient,key,kind)
 select p.recipient,'summary:'||to_char(local_time,'YYYY-MM-DD'),'summary' from attention_preferences p
 cross join lateral(select (${clocks}::jsonb->>(p.settings->>'timezone'))::timestamp local_time) t
 where p.recipient like 'user:%' and p.settings->>'summary'='true' and p.settings->>'enabled'='true'
 and extract(isodow from local_time)<6 and local_time::time>=(p.settings->>'time')::time
 -- Honor pre-upgrade DateStyle keys. Within the 14-day retention window
 -- a swapped month and day cannot be a different reminder still in scope.
 and not exists (select 1 from attention_notifications n where n.recipient=p.recipient
   and n.kind='summary' and n.created_at >= now() - interval '14 days' and n.key in (
     'summary:'||to_char(local_time,'DD/MM/YYYY'), 'summary:'||to_char(local_time,'MM/DD/YYYY'),
     'summary:'||to_char(local_time,'DD-MM-YYYY'), 'summary:'||to_char(local_time,'MM-DD-YYYY'),
     'summary:'||to_char(local_time,'DD.MM.YYYY')))
 and exists(select 1 from attention_items i where i.closed_at is null and ${stillVisible()} and not exists(select 1 from attention_followers f where f.item_id=i.id and f.recipient=p.recipient and f.muted_until>now()) and ((i.assignee=p.recipient and i.principal in (p.recipient,'workspace') and (coalesce(jsonb_array_length(p.settings->'daily'),0)=0 or (p.settings->'daily') ? (case when i.kind='request' then 'opened' else 'assign' end))) or (i.source='gateway' and attention_owner(substr(p.recipient,6)) and (coalesce(jsonb_array_length(p.settings->'daily'),0)=0 or (p.settings->'daily') ? 'opened'))))
 on conflict do nothing`);
}
async function sendOne(
  db: TenantDb,
  ws: string,
  runtime: Pick<RoutingRuntime, 'posterFor' | 'publicUrl'>,
) {
  const run = <T>(fn: (tx: TenantTx) => Promise<T>) => db.tenant(ws, fn);
  const [n] = await run(
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          recipient: string;
          key: string;
          kind: string;
          item_id: string | null;
        }>(
          sql`update attention_notifications set state='sending',due_at=now(),attempts=attempts+1 where id=(select id from attention_notifications where state='pending' and due_at<=now() order by due_at limit 1 for update skip locked) returning id,recipient,key,kind,item_id`,
        )
      ).rows,
  );
  if (!n) return false;
  const event = n.kind === 'review_closed' ? 'review' : n.kind;
  const closes = ['resolve', 'resolved', 'review_closed'].includes(n.kind);
  const load = () =>
    run(async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.attentionPreferences)
        .where(eq(schema.attentionPreferences.recipient, n.recipient));
      if (!row) return;
      const p = preferencesInput.parse(row.settings);
      if (
        !p.enabled ||
        (n.kind === 'summary' && !p.summary) ||
        (n.kind !== 'summary' && !p.events.some((k) => k === event))
      )
        return;
      if (
        n.recipient !== 'workspace' &&
        !(await tx.execute(sql`select 1 where attention_team_member(${n.recipient.slice(5)})`)).rows
          .length
      )
        return;
      if (
        n.kind === 'summary' &&
        !(
          await tx.execute(sql`select 1 from attention_items i where i.closed_at is null and ${stillVisible()}
 and ((i.assignee=${n.recipient} and i.principal in ('workspace',${n.recipient}) and (case when i.kind='request' then ${!p.daily?.length || p.daily.includes('opened')}::boolean else ${!p.daily?.length || p.daily.includes('assign')}::boolean end)) or (i.source='gateway' and attention_owner(substr(${n.recipient},6)) and ${!p.daily?.length || p.daily.includes('opened')}))
 and not exists(select 1 from attention_followers f where f.item_id=i.id and f.recipient=${n.recipient} and f.muted_until>now()) limit 1`)
        ).rows.length
      )
        return;
      if (n.item_id) {
        // An alert is about the time that the item opened, not a later one.
        const valid =
          await tx.execute(sql`select 1 from attention_items i where i.id=${n.item_id} and ${stillVisible()}
 and (${!closes && !['opened', 'reopened'].includes(n.kind)} or ${n.key} like i.id||':'||i.episode||':%') and (i.principal in ('workspace',${n.recipient}) or (i.source='gateway' and attention_owner(substr(${n.recipient},6)))) and (i.closed_at is not null)=${closes}
 and not exists(select 1 from attention_followers f where f.item_id=i.id and f.recipient=${n.recipient} and muted_until>now())
 and (${n.recipient}='workspace' or (i.source='gateway' and attention_owner(substr(${n.recipient},6))) or (${n.kind}='mention' and i.principal='workspace') or i.assignee=${n.recipient} or exists(select 1 from attention_followers f where f.item_id=i.id and f.recipient=${n.recipient} and following))`);
        if (!valid.rows.length) return;
      }
      await validateRoutingTarget(
        tx,
        p.connection,
        p.target === 'workspace'
          ? { kind: 'channel', channelId: p.destination }
          : { kind: 'user', userId: p.destination },
      );
      return p;
    });
  let status = 'skipped',
    posting = false;
  try {
    const p = await load();
    if (p && runtime.publicUrl) {
      const dest = await runtime.posterFor(ws, p.connection);
      if ('skip' in dest) throw new Error('Unavailable destination');
      const channel =
        p.target === 'personal'
          ? (await directMessageChannel(run, p.connection, p.destination, dest.poster)).channelId
          : p.destination;
      await postPrepared(dest.poster, channel, async () => {
        const current = await load();
        if (
          !current ||
          current.connection !== p.connection ||
          current.destination !== p.destination
        )
          throw new Error('Target changed');
        const url = new URL('/attention', runtime.publicUrl);
        if (n.item_id) url.searchParams.set('item', n.item_id);
        const text =
          (n.kind === 'summary'
            ? 'Review your open work in Datum'
            : n.kind === 'mention'
              ? 'A teammate asked you to review an issue in Datum'
              : n.kind === 'resolved' || n.kind === 'resolve'
                ? 'An issue in Datum was resolved'
                : 'There is an update in Datum Needs attention') +
          ' · ' +
          url.href;
        posting = true;
        return { text, blocks: [{ type: 'section', text: { type: 'plain_text', text } }] };
      });
      status = 'sent';
    }
  } catch {
    status = posting ? 'unknown' : 'failed';
  }
  await run((tx) =>
    tx.execute(
      sql`update attention_notifications set state=case when ${status}='failed' and attempts<4 then 'pending' else ${status} end,due_at=now()+interval '5 minutes'*attempts where id=${n.id}`,
    ),
  );
  return true;
}

// Retention continues while new reporting is paused. RLS independently bounds every delete.
export async function pruneOperations(db: TenantDb) {
  await db.sweeper(async (tx) => {
    // Runs and steps are stamped after their parents and cascade with the dispatch.
    await tx.execute(
      sql`delete from workflow_dispatches where id in(select id from workflow_dispatches where created_at<now()-interval '14 days' order by created_at,id limit 1000)`,
    );
    await tx.execute(
      sql`delete from gateway_policy_requests where id in(select id from gateway_policy_requests where decided_at<now()-interval '90 days' order by decided_at,id limit 1000)`,
    );
    await tx.execute(
      sql`delete from attention_notifications where id in(select id from attention_notifications where created_at<now()-interval '14 days' order by created_at,id limit 1000)`,
    );
    await tx.execute(
      sql`delete from attention_signals where id in(select id from attention_signals where updated_at<now()-interval '90 days' and state='recovered' order by updated_at,id limit 1000)`,
    );
    await tx.execute(
      sql`delete from attention_items where id in(select id from attention_items where closed_at<now()-interval '90 days' order by closed_at,id limit 1000)`,
    );
  });
}

export function attentionJob(
  runtime: Pick<RoutingRuntime, 'posterFor' | 'publicUrl'> & SourceReader,
) {
  return defineSystemJob({
    name: 'events.attention',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    sendOptions: () => ({ singletonKey: 'events.attention' }),
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      await pruneOperations(ctx.db);

      let failures = 0;
      for (const ws of await usageWorkspaces(ctx.db)) {
        if (ctx.signal?.aborted) break;
        try {
          const claimed = await ctx.db.tenant(ws, claimSources);
          await ctx.db.tenant(ws, (tx) => projectSources(tx, runtime, claimed));
          if (process.env.OCMGR_WORKFLOWS !== 'off') await ctx.db.tenant(ws, projectAttention);
          if (process.env.OCMGR_ATTENTION_ALERTS !== 'on') continue;
          await ctx.db.tenant(ws, scheduleSummaries);
          for (let n = 0; n < 10 && !ctx.signal?.aborted; n++)
            if (!(await sendOne(ctx.db, ws, runtime))) break;
        } catch (error) {
          failures++;
          // The job's own error carries only the count; this line says why.
          ctx.log('Attention processing failed', {
            workspaceId: ws,
            failure: failureIdentity(error),
          });
        }
      }
      if (failures) throw new Error(`Attention processing failed for ${failures} workspaces.`);
    },
  });
}
