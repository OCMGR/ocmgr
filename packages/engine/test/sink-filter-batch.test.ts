import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import * as delivery from '../src/sinks/delivery.js';
import { enqueueSinkDeliveries, sweepSinkEvents } from '../src/sinks/selection.js';
import type { SinkFilter } from '../src/sinks/shared.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('bounded sink filter selection', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture(kind: 'tag' | 'segment', size: number) {
    const workspace = await seedWorkspace(t.system);
    return t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const ids = Array.from({ length: size }, () => randomUUID());
      await tx.insert(schema.members).values(ids.map((id) => ({ id })));
      let filter: SinkFilter;
      let labelId: string;
      if (kind === 'tag') {
        const [tag] = await tx.insert(schema.tags).values({ name: 'Champion' }).returning();
        if (!tag) throw Error('missing tag');
        labelId = tag.id;
        filter = { filter: { field: 'contact.tags', op: 'any_of', value: ['Champion'] } };
        await tx
          .insert(schema.memberTags)
          .values(ids.map((memberId) => ({ memberId, tagId: labelId })));
      } else {
        const [segment] = await tx.insert(schema.segments).values({ name: 'Selected' }).returning();
        if (!segment) throw Error('missing segment');
        labelId = segment.id;
        filter = { segmentId: labelId };
        await tx
          .insert(schema.segmentMemberships)
          .values(ids.map((memberId) => ({ memberId, segmentId: labelId, kind: 'explicit' })));
      }
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'filtered',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          topics: ['member.updated', 'member.split', 'member.merged'],
          createdAt: new Date('2020-01-01'),
          filter,
        })
        .returning();
      if (!sink) throw Error('missing sink');
      return { workspace, sink, ids, labelId };
    });
  }
  it.each(['tag', 'segment'] as const)(
    'selects501 %s targets in bounded groups and preserves uppercase UUIDs',
    async (kind) => {
      const { workspace, ids } = await fixture(kind, 501);
      await t.db.tenant(workspace, (tx) =>
        tx.insert(schema.outboundEvents).values({
          topic: 'member.split',
          payload: { member_id: ids[0]?.toUpperCase(), new_member_ids: ids.slice(1) },
        }),
      );
      const measure = measurePool(t.pool);
      const result = await createDb(measure.pool).tenant(workspace, sweepSinkEvents);
      expect(result.map((row) => row.memberId?.toLowerCase())).toEqual(ids);
      expect(measure.statements.filter((s) => s.text.includes('select m.id from'))).toHaveLength(2);
      expect(
        measure.statements
          .filter((s) => s.text.startsWith('insert into "sink_deliveries"'))
          .map((s) => s.rows),
      ).toEqual([500, 1]);
      expect(measure.statements.length).toBeLessThan(21);
      expect(await t.db.tenant(workspace, sweepSinkEvents)).toEqual([]);
    },
  );
  it.each(['tag', 'segment'] as const)(
    'refreshes %s selection after a non-upsert boundary',
    async (kind) => {
      const { workspace, ids, labelId } = await fixture(kind, 2);
      await t.db.tenant(workspace, async (tx) => {
        await tx.insert(schema.outboundEvents).values([
          {
            topic: 'member.updated',
            payload: { member_id: ids[0] },
            createdAt: new Date('2026-01-01'),
          },
          {
            topic: 'member.merged',
            payload: { merged_member_ids: [ids[0]] },
            createdAt: new Date('2026-01-02'),
          },
          {
            topic: 'member.updated',
            payload: { member_id: ids[0] },
            createdAt: new Date('2026-01-03'),
          },
          {
            topic: 'member.updated',
            payload: { member_id: ids[1] },
            createdAt: new Date('2026-01-04'),
          },
        ]);
        const original = delivery.sinkHasCopy;
        const boundary = vi
          .spyOn(delivery, 'sinkHasCopy')
          .mockImplementation(async (inner, sinkId, subject, id) => {
            const answer = await original(inner, sinkId, subject, id);
            if (kind === 'tag') {
              // Resolving the same name again must see the replacement tag, too.
              await inner
                .update(schema.tags)
                .set({ name: 'Old champion' })
                .where(eq(schema.tags.id, labelId));
              const [tag] = await inner
                .insert(schema.tags)
                .values({ name: 'Champion' })
                .returning();
              if (!tag) throw Error('missing replacement tag');
              await inner
                .insert(schema.memberTags)
                .values({ memberId: ids[1] as string, tagId: tag.id });
            } else {
              await inner
                .update(schema.segmentMemberships)
                .set({ leftAt: new Date() })
                .where(
                  and(
                    eq(schema.segmentMemberships.segmentId, labelId),
                    eq(schema.segmentMemberships.memberId, ids[0] as string),
                  ),
                );
            }
            return answer;
          });
        try {
          const result = await sweepSinkEvents(tx);
          expect(result.map((row) => row.memberId)).toEqual(ids);
          expect(boundary).toHaveBeenCalledTimes(1);
        } finally {
          boundary.mockRestore();
        }
      });
    },
  );
  it('rolls back a previously flushed group if a later filtered target is malformed', async () => {
    const { workspace, ids } = await fixture('tag', 500);
    await t.db.tenant(workspace, (tx) =>
      tx.insert(schema.outboundEvents).values({
        topic: 'member.split',
        payload: { member_id: ids[0], new_member_ids: [...ids.slice(1), 'not-a-uuid'] },
      }),
    );
    await expect(t.db.tenant(workspace, sweepSinkEvents)).rejects.toThrow();
    await t.db.tenant(workspace, async (tx) => {
      expect(await tx.select().from(schema.sinkDeliveries)).toEqual([]);
      expect(await tx.select().from(schema.sinkEventReceipts)).toEqual([]);
    });
  });
  it('leaves the events of a filter that no longer resolves unread until it does', async () => {
    const { workspace, sink, ids } = await fixture('tag', 1);
    await t.db.tenant(workspace, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({
          filter: { filter: { field: 'contact.custom.missing', op: 'is', value: 'yes' } },
        })
        .where(eq(schema.sinks.id, sink.id));
      await tx.insert(schema.outboundEvents).values({
        topic: 'member.updated',
        payload: { member_id: ids[0] },
      });
    });
    expect(await t.db.tenant(workspace, sweepSinkEvents)).toEqual([]);
    await t.db.tenant(workspace, async (tx) => {
      expect(await tx.select().from(schema.sinkDeliveries)).toEqual([]);
      expect(await tx.select().from(schema.sinkEventReceipts)).toEqual([]);
    });
    await t.db.tenant(workspace, (tx) =>
      tx.update(schema.sinks).set({ filter: {} }).where(eq(schema.sinks.id, sink.id)),
    );
    expect((await t.db.tenant(workspace, sweepSinkEvents)).map((row) => row.memberId)).toEqual(ids);
  });
  it('keeps organisation tag filters tenant-scoped and correlates uppercase direct event IDs', async () => {
    const { workspace, sink } = await fixture('tag', 1);
    const foreign = await seedWorkspace(t.system);
    const foreignOrg = await t.db.tenant(foreign, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:foreign.test', kind: 'email_domain', name: 'Foreign' })
        .returning();
      if (!org) throw Error('missing foreign org');
      return org.id;
    });
    await t.db.tenant(workspace, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:local.test', kind: 'email_domain', name: 'Local' })
        .returning();
      const [tag] = await tx.insert(schema.tags).values({ name: 'Customer' }).returning();
      if (!org || !tag) throw Error('missing org tag');
      await tx.insert(schema.organisationTags).values({ organisationId: org.id, tagId: tag.id });
      await tx
        .update(schema.sinks)
        .set({
          subject: 'organisation',
          mapping: 'hubspot-companies',
          topics: ['organisation.updated'],
          filter: { filter: { field: 'organisation.tags', op: 'any_of', value: ['Customer'] } },
        })
        .where(eq(schema.sinks.id, sink.id));
      await tx.insert(schema.outboundEvents).values(
        [org.id.toUpperCase(), foreignOrg].map((organisation_id) => ({
          topic: 'organisation.updated',
          payload: { organisation_id },
        })),
      );
      expect((await sweepSinkEvents(tx)).map((row) => row.organisationId?.toLowerCase())).toEqual([
        org.id,
      ]);
      const eventId = randomUUID().toUpperCase();
      const direct = await enqueueSinkDeliveries(tx, {
        eventId,
        topic: 'organisation.updated',
        payload: { organisation_id: org.id },
      });
      expect(direct).toHaveLength(1);
      expect(
        (
          await tx.execute<{ id: string }>(
            sql`select id from sink_deliveries where event_id=${eventId}::uuid`,
          )
        ).rows[0]?.id,
      ).toBe(direct[0]?.deliveryId);
    });
  });
});
