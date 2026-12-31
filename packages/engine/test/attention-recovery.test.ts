import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getAttention, listAttention, triage } from '../src/attention.js';
import { attentionJob, projectAttention } from '../src/attention-job.js';
import { preferencesInput, savePreferences } from '../src/notifications.js';
import { operationsAccess } from '../src/operations-access.js';
import { updateSink } from '../src/sinks/configuration.js';
import { projectSources } from '../src/source-attention.js';

const owner = operationsAccess({ type: 'user', id: 'reader' }, true, true);

async function active(tx: TenantTx) {
  const { items } = await listAttention(tx, owner, { limit: 2 });
  expect(items).toHaveLength(1);
  if (!items[0]) throw Error('Expected an active issue');
  return getAttention(tx, owner, items[0].id);
}

async function failDeliveries(tx: TenantTx, ws: string, count: number) {
  await tx.execute(sql`insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state)
    select ${ws},'hook',n::text,n::text,now(),now(),'failed' from generate_series(1,${count}::int)n`);
  await projectAttention(tx);
  return active(tx);
}

async function review(tx: TenantTx, detail: Awaited<ReturnType<typeof getAttention>>) {
  const { id, version } = detail.item;
  const occurrence = detail.occurrences.find((o) => o.state === 'open');
  if (!occurrence) throw Error('No open delivery');
  return triage(tx, owner, {
    id,
    version,
    action: 'review',
    key: `review-${version}`,
    occurrence: occurrence.id,
    comment: 'Checked update',
  });
}

describe.skipIf(databaseUrl() === null)('Needs attention recovery', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    vi.stubEnv('OCMGR_ATTENTION_ALERTS', 'on');
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  it('counts only open deliveries when receipts arrive before and after manual resolution', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const initial = await failDeliveries(tx, ws, 4);
      const { id } = initial.item;
      const checked = await review(tx, initial);
      const reviewed = checked.occurrences.find((o) => o.state === 'reviewed')?.deliveryId;
      const other = checked.occurrences.find((o) => o.state === 'open')?.deliveryId;
      if (!reviewed || !other) throw Error('Missing deliveries');
      await tx.execute(
        sql`update outbox_deliveries set state='received' where id in (${reviewed},${other})`,
      );
      await projectAttention(tx);
      const remaining = await active(tx);
      expect(remaining.item.impact).toBe(2);
      expect(remaining.item.version).toBe(checked.item.version + 1);
      const closed = await triage(tx, owner, {
        id,
        version: remaining.item.version,
        action: 'resolve',
        key: 'checked',
        comment: 'Reviewed the rest',
      });
      const [late, last] = remaining.occurrences.filter((o) => o.state === 'open');
      if (!late?.deliveryId || !last?.deliveryId)
        throw Error('Expected two outstanding deliveries');
      await tx.execute(
        sql`update outbox_deliveries set state='received' where id=${late.deliveryId}`,
      );
      await projectAttention(tx);
      const settled = await getAttention(tx, owner, id);
      expect(settled.item).toEqual(closed.item);
      expect(settled.activity).toHaveLength(closed.activity.length);
      const reopened = await triage(tx, owner, {
        id,
        version: closed.item.version,
        action: 'reopen',
        key: 'retry',
      });
      expect(reopened.item.impact).toBe(1);
      expect(reopened.occurrences.filter((o) => o.state === 'open')).toEqual([last]);
      await tx.execute(
        sql`update outbox_deliveries set state='received' where id=${last.deliveryId}`,
      );
      await projectAttention(tx);
      expect((await getAttention(tx, owner, id)).item).toMatchObject({
        state: 'resolved',
        impact: 0,
      });
    });
  });

  it('excludes a success already recorded before the worker handles it', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const { item } = await failDeliveries(tx, ws, 2);
      const closed = await triage(tx, owner, {
        id: item.id,
        version: item.version,
        action: 'resolve',
        key: 'done',
        comment: 'Checked both',
      });
      await tx.execute(sql`update outbox_deliveries set state='received' where event_key='1'`);
      const reopened = await triage(tx, owner, {
        id: item.id,
        version: closed.item.version,
        action: 'reopen',
        key: 'retry',
      });
      expect(reopened.item.impact).toBe(1);
      expect(reopened.occurrences.map((o) => o.state)).toEqual(['open', 'recovered']);
      await projectAttention(tx);
      expect((await active(tx)).item).toEqual(reopened.item);
    });
  });

  it('refuses to reopen when all reviewed deliveries succeeded', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const closed = await review(tx, await failDeliveries(tx, ws, 1));
      await tx.execute(sql`update outbox_deliveries set state='received'`);
      await projectAttention(tx);
      const { id, version } = closed.item;
      expect((await getAttention(tx, owner, id)).occurrences[0]?.state).toBe('recovered');
      await expect(
        triage(tx, owner, { id, version, action: 'reopen', key: 'retry' }),
      ).rejects.toThrow('Recovered deliveries cannot be reopened');
    });
  });

  it('keeps the intake action on outstanding work in the same episode', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      const first = randomUUID(),
        second = randomUUID();
      const fail = async (id: string) => {
        await tx.execute(sql`insert into inbound_events(id,connection_id,provider_event_id,status,verified)
          values(${id},${connection},${id},'failed',true)`);
        await projectSources(tx);
      };
      const replay = async (id: string) => {
        await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,status,verified,replayed_from)
          values(${connection},${`${id}#replay-1`},'processed',true,${id})`);
        await projectSources(tx);
      };
      await fail(first);
      const start = await active(tx);
      expect(start.connection?.intake_id).toBe(first);
      await fail(second);
      await replay(first);
      const updated = await active(tx);
      expect(updated.connection).toMatchObject({ action: 'intake', intake_id: second });
      expect(updated.item).toMatchObject({
        id: start.item.id,
        impact: 1,
        version: start.item.version + 1,
      });
      expect(updated.activity).toEqual(start.activity);
      expect(updated.occurrences).toEqual(start.occurrences);
      await replay(second);
      expect((await getAttention(tx, owner, start.item.id)).item.state).toBe('resolved');
    });
  });

  it('leaves an intake issue closed when it was resolved after several failures', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      // One transaction gives every row the same arrival time, so set it here.
      const fail = async (minutesAgo: number) => {
        const id = randomUUID();
        await tx.execute(sql`insert into inbound_events(id,connection_id,provider_event_id,status,verified,received_at)
          values(${id},${connection},${id},'failed',true,now()-make_interval(mins=>${minutesAgo}))`);
        await projectSources(tx);
      };
      await fail(3);
      await fail(2);
      const { item } = await active(tx);
      await triage(tx, owner, {
        id: item.id,
        version: item.version,
        action: 'resolve',
        key: 'done',
        comment: 'Checked both',
      });
      // Another change to the source looks at the same failures again.
      await tx.execute(
        sql`update attention_signals set pending=true,state='dirty' where source='source_dirty'`,
      );
      await projectSources(tx);
      expect((await getAttention(tx, owner, item.id)).item.state).toBe('resolved');
      await fail(1);
      expect((await active(tx)).item).toMatchObject({ id: item.id, impact: 1 });
    });
  });

  it('opens an issue again when a delivery that came earlier fails later', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      const arrive = async (minutesAgo: number, failed: boolean) => {
        const id = randomUUID();
        await tx.execute(sql`insert into inbound_events(id,connection_id,provider_event_id,status,verified,received_at)
          values(${id},${connection},${id},'received',true,now()-make_interval(mins=>${minutesAgo}))`);
        if (failed) await fail(id);
        return id;
      };
      const fail = async (id: string) => {
        // As the worker does when it gives up.
        await tx.execute(
          sql`update inbound_events set status='failed',failed_at=clock_timestamp() where id=${id}`,
        );
        await project();
      };
      const project = async () => {
        await tx.execute(
          sql`update attention_signals set pending=true,state='dirty' where source='source_dirty'`,
        );
        await projectSources(tx);
      };
      const waiting = await arrive(60, false);
      const known = await arrive(50, true);
      const newest = await arrive(40, true);
      const { item } = await active(tx);
      await triage(tx, owner, {
        id: item.id,
        version: item.version,
        action: 'resolve',
        key: 'done',
        comment: 'Checked both',
      });
      // One of the two succeeds later. The other one is reviewed already.
      await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,status,verified,replayed_from)
        values(${connection},${`${newest}#replay-1`},'processed',true,${newest})`);
      await project();
      expect((await getAttention(tx, owner, item.id)).item.state).toBe('resolved');
      await fail(waiting);
      const again = await active(tx);
      expect(again.item).toMatchObject({ id: item.id, impact: 1 });
      expect(again.connection?.intake_id).toBe(waiting);
      expect(known).not.toBe(waiting);

      // It arrived long ago. It succeeds, and a later replay of it fails.
      const old = await arrive(9 * 24 * 60, false);
      await fail(old);
      expect((await active(tx)).connection?.intake_id).toBe(old);
      const replay = async (n: number, status: string) => {
        const id = randomUUID();
        await tx.execute(sql`insert into inbound_events(id,connection_id,provider_event_id,status,verified,replayed_from,received_at,failed_at)
          values(${id},${connection},${`${old}#replay-${n}`},${status},true,${old},clock_timestamp(),
            case when ${status}='failed' then clock_timestamp() end)`);
        await project();
        return id;
      };
      await replay(1, 'processed');
      expect((await active(tx)).connection?.intake_id).toBe(waiting);
      const failed = await replay(2, 'failed');
      expect((await active(tx)).connection?.intake_id).toBe(failed);

      // Two replays run at once: the first one to arrive succeeds last.
      await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,status,verified,replayed_from,received_at,processed_at)
        values(${connection},${`${old}#replay-3`},'processed',true,${old},now()-interval '1 hour',clock_timestamp())`);
      await project();
      expect((await active(tx)).connection?.intake_id).toBe(waiting);
    });
  });

  it('opens a new episode when a reviewed delivery fails again', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const closed = await review(tx, await failDeliveries(tx, ws, 1));
      await tx.execute(sql`update outbox_deliveries set state='received'`);
      await tx.execute(sql`update outbox_deliveries set state='failed'`);
      await projectAttention(tx);
      const again = await active(tx);
      expect(again.item).toMatchObject({ id: closed.item.id, impact: 1 });
      expect(again.occurrences.map((o) => o.state)).toEqual(['open']);
      expect(again.activity.filter((a) => a.action === 'reopened')).toHaveLength(1);
    });
  });

  it('uses the renamed sink for a new episode and its service filter', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const [sink] = (
        await tx.execute<{ id: string }>(sql`insert into sinks(name,kind,mapping,connection_id)
        values('First','crm','hubspot',${connection}) returning id`)
      ).rows;
      if (!sink) throw Error('Missing sink');
      const fail = async () => {
        await tx.execute(sql`insert into attention_signals(source,delivery,service,reason,state)
          values('sink',${randomUUID()},${sink.id},'failed','open')`);
        await projectAttention(tx);
      };
      await fail();
      const first = await active(tx);
      expect(first.item.service).toBe('First');
      await tx.execute(
        sql`update attention_signals set state='recovered',pending=true where source='sink'`,
      );
      await projectAttention(tx);
      await updateSink(tx, sink.id, { name: 'Mentors' });
      await fail();
      expect(
        (await listAttention(tx, owner, { limit: 5, service: 'Mentors' })).items,
      ).toMatchObject([{ id: first.item.id, impact: 1 }]);
    });
  });

  it.each([
    { events: ['review'], expected: 1 },
    { events: ['resolved'], expected: 0 },
    { events: ['review', 'resolved'], expected: 1 },
  ])('routes the last review once with preferences $events', async ({ events, expected }) => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      await savePreferences(
        tx,
        owner,
        preferencesInput.parse({
          target: 'workspace',
          connection,
          destination: 'CTEAM',
          events,
          enabled: true,
        }),
      );
      await tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
        values('Issues','test',array['attention.resolved'],'{}',true)`);
      // Drain both reviews together. Only the last one still applies after closure.
      const partial = await review(tx, await failDeliveries(tx, ws, 2));
      const closed = await review(tx, partial);
      expect(closed.activity.filter((a) => a.action === 'resolved')).toHaveLength(1);
      expect(
        (await tx.execute(sql`select 1 from signal_deliveries where topic='attention.resolved'`))
          .rows,
      ).toHaveLength(1);
    });
    const sent: string[] = [];
    const job = attentionJob({
      publicUrl: 'https://datum.test',
      posterFor: async (workspace) => ({
        poster: {
          async post(message) {
            if (workspace === ws) sent.push(message.text);
            return { channelId: message.channelId, ts: '123.45' };
          },
          async update() {
            throw Error('Unexpected edit');
          },
          async openDirectMessage() {
            throw Error('Unexpected DM');
          },
        },
      }),
    });
    await job.run(
      {},
      {
        db: t.db,
        jobId: 'attention',
        jobName: job.name,
        now: () => new Date(),
        log: () => {},
        enqueue: async () => null,
      },
    );
    expect(sent).toHaveLength(expected);
  });
});
