import { isShownSource } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { journal, type NewSourceIssue, openSourceIssues, recoverAttention } from './attention.js';
import { NOT_ZERO_PAGE_CLOSE } from './runs.js';
import {
  type ConnectionHealthDescriptor,
  type ConnectionReadOptions,
  listConnections,
} from './unmerge.js';

export type SourceReader = {
  descriptor?: ConnectionHealthDescriptor;
  setup?: ConnectionReadOptions['setup'];
};
// Release these locks before reading setup or projecting cases. A concurrent writer
// sets pending again. A worker lost between transactions leaves a reclaimable lease.
export async function claimSources(tx: TenantTx) {
  return (
    await tx.execute<{ delivery: string; id: string }>(sql`
 update attention_signals set pending=false,state='checking',updated_at=clock_timestamp()
 where id in (select id from attention_signals
 where source in ('source_dirty','source_verify','source_presence') and
 (pending or (state='checking' and updated_at<now()-interval '5 minutes'))
 order by updated_at,id limit 100 for update skip locked)
 returning id,delivery`)
  ).rows;
}
export async function projectSources(
  tx: TenantTx,
  reader: SourceReader = {},
  claimed?: Awaited<ReturnType<typeof claimSources>>,
) {
  const pending = claimed ?? (await claimSources(tx));
  const scan = await tx.execute<{
    id: string;
    initial: boolean;
  }>(sql`select c.id,s.id is null as initial from connections c left join attention_signals s
 on s.source='source_dirty' and s.delivery=c.id::text and s.workspace_id=c.workspace_id
 where s.id is null or s.updated_at<now()-interval '1 hour' order by s.updated_at nulls first,c.id limit 20`);
  const initial = new Set(scan.rows.filter((r) => r.initial).map((r) => r.id));
  for (const row of pending) initial.delete(row.delivery);
  const ids = [
    ...new Set([...pending.map((r) => r.delivery), ...scan.rows.map((r) => r.id)]),
  ].sort();
  if (!ids.length) return;
  const keys = sql`${sql.param(ids)}::uuid[]`;
  const views = await listConnections(tx, reader.descriptor, {
    ids,
    counts: false,
    ...(reader.setup ? { setup: reader.setup } : {}),
  });
  const facts = await tx.execute<{
    id: string;
    verify: number;
    presence: number;
    enabled: boolean | null;
    failing: boolean;
    polled: Date | null;
    failed: boolean;
    signed_intake: Date | null;
    last_sync: Date | null;
    intake: string | null;
    intake_failed: Date | null;
  }>(sql`
 select c.id,coalesce(v.revision,0) verify,coalesce(p.revision,0) presence,h.enabled,h.failing_since is not null failing,h.last_success_at polled,
 runs.failed,runs.last_sync,intake.id intake,intake.failed intake_failed,case when c.kind='generic' then
 (select received_at from inbound_events e where e.connection_id=c.id and e.workspace_id=c.workspace_id and e.verified and e.status='processed' and e.replayed_from is null order by received_at desc limit 1) end signed_intake
 from connections c
 left join attention_signals v on v.source='source_verify' and v.delivery=c.id::text
 left join attention_signals p on p.source='source_presence' and p.delivery=c.id::text
 left join presence_sources h on h.connection_id=c.id
 left join lateral(select count(*) filter(where status='failed')=2 failed,max(finished_at) filter(where status='succeeded') last_sync from (
 select r.status,r.finished_at from ingest_runs r where r.connection_id=c.id and r.workspace_id=c.workspace_id and r.kind<>'webhook' and (r.status='failed' or (r.status='succeeded' and ${NOT_ZERO_PAGE_CLOSE})) order by r.started_at desc,r.id desc limit 2) recent) runs on true
 left join lateral(select e.id,coalesce(e.failed_at,e.received_at) failed from inbound_events e where e.connection_id=c.id and e.workspace_id=c.workspace_id and e.status='failed' and coalesce(e.failed_at,e.received_at)>=coalesce((select min(o.created_at)-interval '7 days' from attention_items i join issue_occurrences o on o.item_id=i.id and i.episode=o.episode where i.source='source_connection' and i.source_key=c.id::text||':intake' and i.closed_at is null),now()-interval '7 days')
 and not exists(select 1 from inbound_events r where r.workspace_id=e.workspace_id and r.connection_id=e.connection_id and r.status='processed' and r.replayed_from is not null and r.received_at>=e.received_at and r.provider_event_id like '%#replay-%'
 and r.provider_event_id collate "C">=regexp_replace(e.provider_event_id,'#replay-.*$','')||'#replay-'
 and r.provider_event_id collate "C"<regexp_replace(e.provider_event_id,'#replay-.*$','')||'#replay.')
 order by coalesce(e.failed_at,e.received_at) desc,e.id desc limit 1) intake on true where c.id=any(${keys})`);
  const byId = new Map(facts.rows.map((r) => [r.id, r]));
  const previous = await tx.execute<{
    id: string;
    source_key: string;
    reason: string;
    closed_at: Date | null;
    episode: number;
    opened: Date;
    operation: string;
    disposition: string;
    known: Date | null;
  }>(sql`
 select i.id,i.source_key,i.reason,i.closed_at,i.episode,o.created_at opened,o.operation,o.state disposition,
 case when i.closed_at is not null and i.source_key like '%:intake' then coalesce(
 (select coalesce(e.failed_at,e.received_at) from inbound_events e where e.workspace_id=i.workspace_id and e.id=nullif(split_part(o.operation,':',5),'')::uuid),i.closed_at) end known
 from attention_items i
 join issue_occurrences o on o.item_id=i.id and i.episode=o.episode
 where i.source='source_connection' and split_part(i.source_key,':',1)=any(${sql.param(ids)}::text[])`);
  const prior = new Map(previous.rows.map((r) => [r.source_key, r]));
  const recoveries: string[] = [];
  const intakeChanges: { id: string; previous: string; operation: string }[] = [];
  const newIssues: NewSourceIssue[] = [];
  for (const c of views) {
    const f = byId.get(c.id);
    if (!f || !isShownSource(c)) continue;
    const reason = c.health.reason;
    const paused = c.status === 'paused';
    const healthy = c.status === 'active';
    async function reconcile(
      cap: string,
      failed: string | undefined,
      recovered: boolean | Date | null,
      proof?: { id: string; failed: Date },
    ) {
      const key = `${c.id}:${cap}`;
      const old = prior.get(key);
      // A documented disposition applies until this capability recovers or a new intake fails.
      if (old?.closed_at && old.disposition === 'reviewed') {
        if (
          !failed &&
          recovered &&
          (recovered === true || new Date(recovered) > new Date(old.opened))
        ) {
          await tx.execute(
            sql`update issue_occurrences set state='recovered' where operation=${old.operation} and state='reviewed'`,
          );
        }
        // By the time of the failure: one that waited for its source can fail after a
        // delivery that came later. What had failed by then was reviewed with it.
        if (!proof || (old.known && new Date(proof.failed) <= new Date(old.known))) return;
      }
      if (failed) {
        if (old && !old.closed_at) {
          if (cap === 'intake' && proof && !old.operation.endsWith(`:${proof.id}`)) {
            intakeChanges.push({
              id: old.id,
              previous: old.operation,
              operation: `source:${key}:${old.episode}:${proof.id}`,
            });
          }
          if (old.reason !== failed) {
            const items = schema.attentionItems;
            const escalate =
              old.reason === 'waiting_for_sync' || failed === 'gateway_rotation_overdue';
            const [next] = await tx
              .update(items)
              .set({
                reason: failed,
                updatedAt: new Date(),
                version: sql`version+1`,
                ...(escalate ? { state: 'open' } : {}),
              })
              .where(and(eq(items.id, old.id), isNull(items.closedAt)))
              .returning();
            if (next)
              await journal(
                tx,
                next,
                'system',
                escalate ? 'reopened' : failed,
                `reason-${next.version}`,
              );
          }
          return;
        }
        const operation = `source:${key}:${(old?.episode ?? 0) + 1}:${proof?.id ?? ''}`;
        newIssues.push({
          key,
          reason: failed,
          service: c.kind,
          silent: !old && initial.has(c.id),
          operation,
        });
      } else if (
        old &&
        !old.closed_at &&
        recovered &&
        (recovered === true || new Date(recovered) > new Date(old.opened))
      ) {
        recoveries.push(old.operation);
      }
    }
    const rotation = reason === 'gateway_rotation_pending' || reason === 'gateway_rotation_overdue';
    await reconcile(
      'rotation',
      rotation ? reason : undefined,
      !rotation && c.status !== 'needs_reauth' && c.status !== 'disconnected',
    );
    if (paused) continue;
    const access =
      reason === 'reconnect_required' ||
      (reason === 'disconnected' && !!(c.lastSuccessAt || c.lastEventAt));
    const verified = c.lastVerify?.ok ? new Date(c.lastVerify.checkedAt) : null;
    const successful = f.last_sync ?? (c.lastSuccessAt ? new Date(c.lastSuccessAt) : null);
    const affected = prior.get(`${c.id}:sync`);
    const restored =
      affected && f.signed_intake && new Date(f.signed_intake) > new Date(affected.opened)
        ? true
        : affected?.reason === 'waiting_for_sync' ||
            affected?.reason === 'reconnect_required' ||
            affected?.reason === 'disconnected' ||
            affected?.reason === 'setup_incomplete'
          ? verified &&
            successful &&
            verified > new Date(affected.opened) &&
            new Date(successful) > new Date(affected.opened)
          : affected?.reason === 'verify_failed'
            ? verified
            : successful;
    const fault = access
      ? reason
      : reason === 'setup_incomplete' && c.lastSuccessAt
        ? reason
        : reason === 'verify_failed' && f.verify >= 2
          ? reason
          : f.failed
            ? 'run_failed'
            : undefined;
    if (
      affected &&
      !affected.closed_at &&
      healthy &&
      !fault &&
      verified &&
      verified > new Date(affected.opened) &&
      !restored &&
      ['reconnect_required', 'setup_incomplete', 'disconnected'].includes(affected.reason)
    ) {
      await tx.execute(
        sql`update attention_items set reason='waiting_for_sync',state='in_progress',updated_at=clock_timestamp(),version=version+1 where id=${affected.id} and closed_at is null`,
      );
    }
    await reconcile('sync', fault, healthy && restored);
    await reconcile(
      'email',
      reason === 'email_scope_missing' ? reason : undefined,
      healthy && c.lastVerify?.details?.emailScope === true && verified,
    );
    await reconcile(
      'presence',
      f.enabled && f.failing && f.presence >= 2 ? 'presence_failed' : undefined,
      f.enabled === false || (!f.failing && f.polled),
    );
    const priorIntake = prior.get(`${c.id}:intake`);
    let replayed = false;
    if (
      priorIntake &&
      (!priorIntake.closed_at || priorIntake.disposition === 'reviewed') &&
      !f.intake
    ) {
      const target = priorIntake.operation.split(':').at(-1);
      replayed = !!(
        await tx.execute(
          sql`select 1 from inbound_events e join inbound_events r on r.connection_id=e.connection_id and r.replayed_from is not null and r.status='processed' and r.provider_event_id like '%#replay-%'
 and r.provider_event_id collate "C">=regexp_replace(e.provider_event_id,'#replay-.*$','')||'#replay-'
 and r.provider_event_id collate "C"<regexp_replace(e.provider_event_id,'#replay-.*$','')||'#replay.' where e.id=${target}::uuid and e.connection_id=${c.id} limit 1`,
        )
      ).rows.length;
    }
    await reconcile(
      'intake',
      f.intake ? 'delivery_failed' : undefined,
      replayed,
      f.intake && f.intake_failed ? { id: f.intake, failed: f.intake_failed } : undefined,
    );
  }
  // A connection has one intake issue even when several deliveries fail.
  // Keep its action on an outstanding delivery without resetting the detection
  // window or opening another episode. Lock items before their occurrences.
  if (intakeChanges.length) {
    await tx.execute(sql`with targets as (
      select i.id,i.episode,c.previous,c.operation from attention_items i
      join unnest(${sql.param(intakeChanges.map((c) => c.id))}::uuid[],
        ${sql.param(intakeChanges.map((c) => c.previous))}::text[],
        ${sql.param(intakeChanges.map((c) => c.operation))}::text[]) c(id,previous,operation) on i.id=c.id
      where i.closed_at is null order by i.id for update of i
    ), moved as (
      update issue_occurrences o set operation=t.operation from targets t
      where o.item_id=t.id and o.episode=t.episode and o.state='open' and o.operation=t.previous
      returning o.item_id
    )
    update attention_items i set updated_at=clock_timestamp(),version=i.version+1
    from moved where i.id=moved.item_id`);
  }
  if (recoveries.length)
    await recoverAttention(tx, sql`operation=any(${sql.param(recoveries)}::text[])`);
  await openSourceIssues(tx, newIssues);
  await tx.execute(sql`insert into attention_signals(source,delivery,service,reason,state,pending)
 select 'source_dirty',id::text,id::text,'checked','recovered',false from unnest(${keys}) x(id) on conflict(workspace_id,source,delivery) do nothing`);
  await tx.execute(
    sql`update attention_signals set pending=false,updated_at=clock_timestamp(),state='recovered' where not pending and ((state='checking' and id=any(${sql.param(pending.map((r) => r.id))}::uuid[])) or (state='recovered' and source='source_dirty' and delivery=any(${sql.param(scan.rows.map((r) => r.id))}::text[])))`,
  );
}
