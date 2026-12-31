import { randomUUID } from 'node:crypto';
import { countUsageDay, createUsageWriter, schema } from '@ocmgr/db';
import { type EventsClient, heldDeliveryId, recordEvent } from '@ocmgr/events';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { collectDestinationUsage } from '../src/usage.js';

it.skipIf(databaseUrl() === null)(
  'counts native, Common Room and held successes once per original event and destination',
  async () => {
    const t = await freshDatabase();
    try {
      const now = new Date('2026-09-17T00:50:00Z');
      const workspace = await seedWorkspace(t.system);
      const event = await t.db.tenant(workspace, (tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Fixture' } },
        }),
      );
      const time = '2026-09-16T12:00:00Z';
      const compatibilityId = `${event.id}.commonroom`;
      const held = (topic: string) => heldDeliveryId(randomUUID(), event.id, topic);
      const attempts = [
        { eventId: compatibilityId, destinationId: 'compatibility-only' },
        { eventId: compatibilityId, destinationId: 'both-topics' },
        { eventId: event.id, destinationId: 'both-topics' },
      ].map((attempt) => ({ ...attempt, time, status: 'success' }));
      const deliveryClient = { attempts: async () => ({ attempts }) } as unknown as EventsClient;
      const writer = createUsageWriter(t.pool);
      await collectDestinationUsage(writer, deliveryClient, workspace, now);
      const initial = await t.db.tenant(workspace, (tx) => countUsageDay(tx, '2026-09-16'));
      expect(initial.find((row) => row.metric === 'events_out')?.count).toBe(2);
      const earlier = '2026-09-15T23:59:59Z';
      for (const [topic, destinationId] of [
        ['member.created', 'held-native'],
        ['commonroom.contact', 'held-compat'],
        ['commonroom.contact', 'both-topics'],
      ] as const) {
        attempts.push({ eventId: held(topic), destinationId, status: 'success', time: earlier });
      }
      await collectDestinationUsage(writer, deliveryClient, workspace, now);
      await collectDestinationUsage(writer, deliveryClient, workspace, now);
      const counts = await t.db.tenant(workspace, (tx) => countUsageDay(tx, '2026-09-16'));
      expect(counts.find((row) => row.metric === 'events_out')?.count).toBe(1);
      const prior = await t.db.tenant(workspace, (tx) => countUsageDay(tx, '2026-09-15'));
      expect(prior.find((row) => row.metric === 'events_out')?.count).toBe(3);
      const receipts = await t.db.tenant(workspace, (tx) =>
        tx.select().from(schema.destinationUsageReceipts),
      );
      expect(receipts.map((row) => [row.eventId, row.destinationId]).sort()).toEqual([
        [event.id, 'both-topics'],
        [event.id, 'compatibility-only'],
        [event.id, 'held-compat'],
        [event.id, 'held-native'],
      ]);
    } finally {
      await t.close();
    }
  },
);
