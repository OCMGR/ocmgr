import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { sweepSinkEvents } from '../src/sinks/selection.js';
import { mergeEventId } from '../src/sinks/shared.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('batched selected sink sweep deliveries', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture(subject = 'member', size = 2) {
    const workspace = await seedWorkspace(t.system);
    return t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'batch',
          kind: 'crm',
          mapping: subject === 'member' ? 'hubspot' : 'hubspot-companies',
          connectionId,
          subject,
          enabled: true,
          topics:
            subject === 'member'
              ? ['member.updated', 'member.split', 'member.merged']
              : ['organisation.updated'],
          createdAt: new Date('2020-01-01'),
        })
        .returning();
      if (!sink) throw Error('missing sink');
      const ids = Array.from({ length: size }, () => randomUUID());
      if (subject === 'member') await tx.insert(schema.members).values(ids.map((id) => ({ id })));
      else
        await tx
          .insert(schema.organisations)
          .values(
            ids.map((id) => ({ id, key: `domain:${id}.test`, kind: 'email_domain', name: id })),
          );
      return { workspace, sink, ids };
    });
  }
  const event = (topic: string, payload: Record<string, unknown>, n: number) => ({
    id: randomUUID(),
    topic,
    payload,
    createdAt: new Date(Date.UTC(2026, 8, 1, 0, 0, n)),
  });

  it('inserts a full selected page once, maps conflicts in event order, and replays silently', async () => {
    const { workspace, sink, ids } = await fixture('member', 500);
    const events = ids.map((member_id, n) => event('member.updated', { member_id }, n));
    await t.db.tenant(workspace, async (tx) => {
      await tx.insert(schema.outboundEvents).values(events);
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        eventId: events[0]?.id as string,
        memberId: ids[0],
        action: 'upsert',
      });
    });
    const measured = measurePool(t.pool),
      db = createDb(measured.pool);
    const result = await db.tenant(workspace, sweepSinkEvents);
    expect(result.map((row) => row.memberId)).toEqual(ids.slice(1));
    expect(
      measured.statements.filter((s) => s.text.startsWith('insert into "sink_deliveries"')),
    ).toHaveLength(1);
    expect(measured.statements.length).toBeLessThan(15);
    const persisted = await t.db.tenant(workspace, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(persisted).toHaveLength(500);
    expect(
      result.every((row) =>
        persisted.some((p) => p.id === row.deliveryId && p.memberId === row.memberId),
      ),
    ).toBe(true);
    expect(await db.tenant(workspace, sweepSinkEvents)).toEqual([]);
  });

  it('chunks a split with 501 distinct targets and preserves derived event IDs', async () => {
    const { workspace, sink, ids } = await fixture('member', 501);
    const split = event(
      'member.split',
      { member_id: ids[0], new_member_ids: [...ids.slice(1), ids[0]] },
      0,
    );
    await t.db.tenant(workspace, (tx) => tx.insert(schema.outboundEvents).values(split));
    const measured = measurePool(t.pool);
    const result = await createDb(measured.pool).tenant(workspace, sweepSinkEvents);
    expect(result.map((row) => row.memberId)).toEqual(ids);
    expect(
      measured.statements
        .filter((s) => s.text.startsWith('insert into "sink_deliveries"'))
        .map((s) => s.rows),
    ).toEqual([500, 1]);
    const persisted = await t.db.tenant(workspace, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(
      persisted.every(
        (row) =>
          row.eventId === mergeEventId(split.id, row.memberId as string) && row.sinkId === sink.id,
      ),
    ).toBe(true);
  });

  it('flushes before redaction and merge, keeping copy checks and sent-field erasure in order', async () => {
    const { workspace, sink, ids } = await fixture();
    await t.db.tenant(workspace, async (tx) => {
      await tx.insert(schema.sinkDeliveries).values(
        ids.map((memberId) => ({
          sinkId: sink.id,
          eventId: randomUUID(),
          memberId,
          action: 'upsert',
          status: 'sent',
          sentFields: { email: 'sensitive@example.test' },
        })),
      );
      await tx
        .insert(schema.outboundEvents)
        .values([
          event('member.updated', { member_id: ids[0] }, 0),
          event('member.redacted', { member_id: ids[0] }, 1),
          event('member.updated', { member_id: ids[1] }, 2),
          event('member.merged', { member_id: ids[0], merged_member_ids: [ids[1]] }, 3),
          event('member.updated', { member_id: ids[0] }, 4),
        ]);
    });
    const measured = measurePool(t.pool);
    const result = await createDb(measured.pool).tenant(workspace, sweepSinkEvents);
    expect(result.map((row) => row.action)).toEqual([
      'upsert',
      'redact',
      'upsert',
      'merge',
      'upsert',
    ]);
    const cleared = measured.statements.filter(
      (s) => s.text.startsWith('update "sink_deliveries"') && s.text.includes('"sent_fields"'),
    );
    // No log of a merge holds anything; then the old copy and the preceding pending upsert.
    expect(cleared.map((s) => s.rows)).toEqual([0, 2]);
    const first = await t.db.tenant(workspace, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.memberId, ids[0] as string)),
    );
    expect(first.every((row) => Object.keys(row.sentFields).length === 0)).toBe(true);
    expect(await t.db.tenant(workspace, sweepSinkEvents)).toEqual([]);
  });

  it('keeps organisation upserts on either side of dissolution on the organisation schema', async () => {
    const { workspace, sink, ids } = await fixture('organisation', 1);
    await t.db.tenant(workspace, async (tx) => {
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        eventId: randomUUID(),
        subjectKind: 'organisation',
        organisationId: ids[0],
        action: 'upsert',
        status: 'sent',
      });
      await tx
        .insert(schema.outboundEvents)
        .values([
          event('organisation.updated', { organisation_id: ids[0] }, 0),
          event('organisation.dissolved', { organisation_id: ids[0] }, 1),
          event('organisation.updated', { organisation_id: ids[0] }, 2),
        ]);
    });
    const result = await t.db.tenant(workspace, sweepSinkEvents);
    expect(result.map((row) => row.action)).toEqual(['upsert', 'dissolve', 'upsert']);
    expect(
      result.every(
        (row) =>
          row.subjectKind === 'organisation' &&
          row.organisationId === ids[0] &&
          row.memberId === undefined,
      ),
    ).toBe(true);
  });

  it('retains filters and subject checks, and rolls receipts and deliveries back on a later invalid target', async () => {
    const { workspace, sink, ids } = await fixture();
    await t.db.tenant(workspace, async (tx) => {
      await tx
        .insert(schema.memberProfiles)
        .values(
          ids.map((memberId, n) => ({ memberId, attrs: { name: n === 0 ? 'Ada' : 'Grace' } })),
        );
      await tx
        .update(schema.sinks)
        .set({
          filter: { filter: { field: 'contact.name', op: 'is', value: 'Ada' } },
          topics: ['member.updated', 'organisation.updated'],
        })
        .where(eq(schema.sinks.id, sink.id));
      await tx
        .insert(schema.outboundEvents)
        .values([
          event('member.updated', { member_id: ids[0] }, 0),
          event('member.updated', { member_id: ids[1] }, 1),
          event('organisation.updated', { organisation_id: ids[0] }, 2),
        ]);
    });
    expect((await t.db.tenant(workspace, sweepSinkEvents)).map((row) => row.memberId)).toEqual([
      ids[0],
    ]);
    const { workspace: broken, sink: brokenSink, ids: valid } = await fixture();
    await t.db.tenant(broken, (tx) =>
      tx
        .insert(schema.outboundEvents)
        .values([
          event('member.updated', { member_id: valid[0] }, 0),
          event('member.updated', { member_id: randomUUID() }, 1),
        ]),
    );
    await expect(t.db.tenant(broken, sweepSinkEvents)).rejects.toThrow();
    const rows = await t.db.tenant(broken, async (tx) => ({
      deliveries: await tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.sinkId, brokenSink.id)),
      receipts: await tx.select().from(schema.sinkEventReceipts),
    }));
    expect(rows).toEqual({ deliveries: [], receipts: [] });
  });
});
