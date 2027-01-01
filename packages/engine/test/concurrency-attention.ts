import type { TenantDb, TenantTx } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { seedConnection } from '../../db/test/harness.js';
import { getAttention, listAttention, summariseAttention } from '../src/attention.js';
import { projectAttention } from '../src/attention-job.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys } from '../src/keys.js';
import { tagMember } from '../src/labels.js';
import { preferencesInput, readPreferences, savePreferences } from '../src/notifications.js';
import { operationsAccess } from '../src/operations-access.js';
import { recomputeProfiles } from '../src/profiles.js';
import { finishIngestRun, startIngestRun } from '../src/runs.js';
import { claimSources, projectSources } from '../src/source-attention.js';
import type { Op } from './concurrency-world.js';

const by = { type: 'user' as const, id: 'tester' };
const reader = operationsAccess(by, true, true);
/** The only staff account in these worlds. */
export const REVIEWER = 'U0REVIEW';
type Bad = (rule: string, detail: unknown) => void;

export class AttentionDesk {
  private source = '';
  private readonly previous = new Map<string, { id: string; episode: number; closed: boolean }>();

  constructor(
    private readonly db: TenantDb,
    private readonly ws: string,
    readonly token: string,
  ) {}

  private get email() {
    return `${this.token}@example.org`;
  }

  private tenant<T>(fn: (tx: TenantTx) => Promise<T>) {
    return this.db.tenant(this.ws, fn);
  }

  // The workspace part of events.attention. Other seeds share the database.
  // Keep the commit between claim and projection: a worker can die there.
  readonly job = defineSystemJob({
    name: 'events.attention',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 0 },
    sendOptions: () => ({ singletonKey: 'events.attention' }),
    run: async () => {
      const claimed = await this.tenant(claimSources);
      await this.tenant((tx) => projectSources(tx, {}, claimed));
      await this.tenant(projectAttention);
    },
  });

  async open() {
    // A private alert needs a real team address on the chosen Slack account.
    this.source = await this.tenant(async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      const ingestRunId = await startIngestRun(tx, connectionId, 'poll');
      const result = await ingest(tx, {
        connectionId,
        ingestRunId,
        activities: [],
        fragments: [
          {
            source: 'slack',
            connectionId,
            ingestRunId,
            externalId: REVIEWER,
            field: 'email',
            value: this.email,
            verified: true,
            observedAt: new Date().toISOString(),
          },
        ],
      });
      await finishIngestRun(tx, ingestRunId, { status: 'succeeded', counts: { pages: 1 } });
      await rebuildKeys(tx, result.createdIdentityIds);
      const [row] = (
        await tx.execute<{ member_id: string }>(sql`select member_id from identities
        where connection_id=${connectionId}::uuid`)
      ).rows;
      if (!row) throw new Error('Missing reviewer');
      await recomputeProfiles(tx, [row.member_id]);
      await tagMember(tx, { memberId: row.member_id, tag: 'team', admin: true, actor: by });
      return connectionId;
    });
  }

  private async preferences(enabled: boolean) {
    await this.tenant(async (tx) => {
      const input = preferencesInput.parse({
        target: 'personal',
        connection: this.source,
        destination: REVIEWER,
        events: ['opened', 'resolved'],
        enabled,
      });
      await savePreferences(tx, reader, input, this.email);
      const { settings } = await readPreferences(tx, reader, input);
      if (settings?.enabled !== enabled || settings.events.length !== (enabled ? 2 : 0))
        throw new Error('AT personal preferences did not stick');
    });
  }

  private async change(source: boolean, failed: boolean, slot: number) {
    await this.tenant(async (tx) => {
      if (source) {
        // Two failed checks are actionable. One successful check clears them.
        for (let n = 0; n < (failed ? 2 : 1); n++)
          await tx.execute(sql`update connections set last_verify_at=clock_timestamp(),
            last_verify_ok=${!failed} where id=${this.source}::uuid`);
      } else {
        const key = String(slot);
        await tx.execute(sql`insert into outbox_deliveries
          (tenant,destination_id,event_key,transport_id,first_at,last_at,state)
          values(${this.ws},'hook',${key},${key},now(),now(),${failed ? 'failed' : 'received'})
          on conflict(workspace_id,tenant,destination_id,event_key)
          do update set state=excluded.state,last_at=clock_timestamp()`);
      }
    });
  }

  op(choice: number, slot: number, run: () => Promise<void>): Op {
    if (choice < 2)
      return { name: `attention preferences ${choice}`, run: () => this.preferences(choice === 1) };
    if (choice === 2) return { name: 'attention evaluate', run };
    const source = choice < 6;
    const failed = choice !== 5 && choice !== 8;
    return {
      name: `attention ${source ? 'verify' : `delivery ${slot}`} ${failed ? 'fail' : 'recover'}`,
      run: async () => {
        await this.change(source, failed, slot);
        await run();
      },
    };
  }

  /** Give a returning failure a closed episode to reopen, even in a short run. */
  async cycle(run: () => Promise<void>, bad: Bad) {
    for (const failed of [true, false, true]) {
      await this.preferences(failed);
      await this.change(true, failed, 0);
      await this.change(false, failed, 0);
      await run();
      await this.check(bad);
    }
  }

  async settle(run: () => Promise<void>) {
    await this.tenant(async (tx) => {
      // Resume signs in again. A source needs a verification and a successful
      // read after the incident before it can be considered repaired.
      const repaired = await tx.execute<{ id: string }>(sql`update connections set
        last_verify_ok=true,last_verify_at=clock_timestamp()
        where id in (select (subjects->>'connectionId')::uuid from audit_events
                     where action='connection.reauth_required') returning id`);
      for (const { id } of repaired.rows) {
        const poll = await startIngestRun(tx, id, 'poll');
        await finishIngestRun(tx, poll, { status: 'succeeded', counts: { pages: 1 } });
      }
      // A successful check can land between reading the failure and opening
      // its issue. Recovery needs a later check, to the millisecond.
      await tx.execute(sql`update connections c
        set last_verify_at=greatest(clock_timestamp(),o.created_at+interval '1 millisecond')
        from attention_items i join issue_occurrences o on o.item_id=i.id and o.episode=i.episode
        where c.id=${this.source}::uuid and c.last_verify_ok and i.source='source_connection'
          and i.source_key=c.id::text||':sync' and i.closed_at is null and i.reason='verify_failed'
          and date_trunc('milliseconds',c.last_verify_at)<=date_trunc('milliseconds',o.created_at)`);
      // Claims use database time. Advance just the lease of a stopped worker.
      await tx.execute(sql`update attention_signals set updated_at=now()-interval '6 minutes'
        where state='checking'`);
    });
    for (let n = 0; n < 10; n++) {
      await run();
      const more = await this.tenant(
        async (tx) =>
          (
            await tx.execute(sql`select 1 from attention_signals
        where pending or state='checking' limit 1`)
          ).rows.length,
      );
      if (!more) return;
    }
    throw new Error('AT attention work never settles');
  }

  async check(bad: Bad, erased: string[] = []) {
    await this.tenant(async (tx) => {
      // No manual dispositions. Read failures from the sources and receipts,
      // independently of both the worker's signals and its occurrence rows.
      const causes = await tx.execute<{ cause: string; reason: string }>(sql`
        select 'source_connection:'||id||':sync' as cause,'verify_failed' as reason
          from connections where id=${this.source}::uuid and last_verify_ok=false
        union all select 'remote:'||destination_id||':'||state,state
          from outbox_deliveries where state in ('failed','rejected')
        union all select 'routine:'||destination_id||':'||
          case when error_code='outcome_unknown' then 'uncertain:'||id else 'failed' end,
          case when error_code='outcome_unknown' then 'uncertain' else 'failed' end
          from routine_deliveries where status='failed'
        union all select 'sink:'||sink_id||':failed','failed'
          from sink_deliveries where status='failed'`);
      const wanted = new Map<string, { reason: string; impact: number }>();
      for (const { cause, reason } of causes.rows)
        wanted.set(cause, { reason, impact: (wanted.get(cause)?.impact ?? 0) + 1 });
      const { items, nextCursor } = await listAttention(tx, reader, { limit: 100 });
      const summary = await summariseAttention(tx, reader);
      if (
        nextCursor ||
        summary.issues !== items.filter((i) => i.kind === 'issue').length ||
        summary.requests !== items.filter((i) => i.kind === 'request').length ||
        summary.mine !== items.filter((i) => i.mine).length
      )
        bad('AT summary differs from list', { summary, items });
      const seen = new Map<string, string>();
      for (const item of items) {
        const cause = `${item.source}:${item.sourceKey}`;
        if (seen.has(cause)) bad('AT two open items for one cause', cause);
        seen.set(cause, item.id);
        const expected = wanted.get(cause);
        if (expected?.reason !== item.reason || expected.impact !== item.impact)
          bad('AT unexpected cause or impact', { item, expected });
      }
      for (const cause of wanted.keys()) if (!seen.has(cause)) bad('AT missing issue', cause);
      const history = await tx.execute<{
        cause: string;
        id: string;
        closed: boolean;
        episode: number;
      }>(sql`
        select source||':'||source_key as cause,id,closed_at is not null as closed,episode
        from attention_items`);
      if (erased.length) {
        const views = [summary, items];
        for (const item of history.rows) {
          const detail = await getAttention(tx, reader, item.id);
          const quoted = JSON.stringify(detail);
          if (erased.some((token) => quoted.includes(token)))
            bad('AT detail quotes an erased person', item.id);
        }
        const quoted = JSON.stringify(views);
        if (erased.some((token) => quoted.includes(token)))
          bad('AT list or summary quotes an erased person', null);
      }
      for (const [cause, old] of this.previous)
        if (!history.rows.some((item) => item.cause === cause && item.id === old.id))
          bad('AT issue disappeared or changed id', { cause, old });
      for (const item of history.rows) {
        if (item.closed === (seen.get(item.cause) === item.id))
          bad('AT closure differs from active list', item);
        const old = this.previous.get(item.cause);
        if (old?.closed && wanted.has(item.cause) && (item.closed || item.episode <= old.episode))
          bad('AT returning cause did not reopen', { old, item });
        this.previous.set(item.cause, item);
      }
    });
  }
}
