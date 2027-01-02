import { applySinkFields, loadSinkCatalogue } from '@ocmgr/connector-catalogue';
import { schema } from '@ocmgr/db';
import { AnalyticsSinkConfig, analyticsAdapter } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { recomputeProfiles } from '../src/profiles.js';
import { activityRefreshes } from '../src/sinks/activity-refresh.js';
import { analyticsUserKey } from '../src/sinks/analytics-render.js';
import { DEFAULT_SINK_TOPICS } from '../src/sinks/shared.js';
import { sweepSinkEvents } from '../src/sinks.js';
import { renderSinkSubject } from '../src/sinks-render.js';

it.skipIf(databaseUrl() === null)(
  'refreshes exported activity fields once across all seven member sinks, including quiet expiries',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const maps = [...loadSinkCatalogue().byId.values()].filter(
        (m) => m.subject !== 'organisation' && m.fields.some((f) => f.from === '/activity_90d'),
      );
      const { connectionId, memberId } = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [
            {
              source: 'github',
              connectionId,
              externalId: 'probe',
              field: 'email',
              value: '<mailto:Probe@activity.example.com|Probe@activity.example.com>',
              verified: true,
              observedAt: new Date().toISOString(),
              ingestRunId,
            },
          ],
          activities: [],
        });
        const [member] = await tx.select().from(schema.members);
        if (!member) throw new Error('missing test member');
        const memberId = member.id;
        await recomputeProfiles(tx, [memberId]);
        return { connectionId, memberId };
      });
      const profile = await t.db.tenant(ws, (tx) =>
        renderSinkSubject(tx, memberId, { includePersonalData: true }),
      );
      expect(profile).toMatchObject({
        primary_email: 'Probe@activity.example.com',
        email_verified: true,
      });
      if (!profile) throw Error('missing profile');
      for (const lowercase_email of [true, false]) {
        expect(
          analyticsUserKey(
            AnalyticsSinkConfig.parse({ lowercase_email }),
            profile,
            analyticsAdapter('segment'),
            true,
          ),
        ).toBe(lowercase_email ? 'probe@activity.example.com' : 'Probe@activity.example.com');
      }
      const sinks = await t.db.tenant(ws, async (tx) =>
        tx
          .insert(schema.sinks)
          .values(
            maps.map((m) => ({
              connectionId,
              name: m.id,
              mapping: m.id,
              kind: m.sink.kind,
              subject: m.subject ?? 'member',
              enabled: true,
              verifiedAt: new Date(),
              topics: [...(m.sink.topics ?? DEFAULT_SINK_TOPICS)],
            })),
          )
          .returning(),
      );
      expect(maps).toHaveLength(7);
      const names = maps.map((m) => m.id).sort();
      const sweep = async (limit?: number) =>
        (await t.db.tenant(ws, (tx) => sweepSinkEvents(tx, limit ? { limit } : {})))
          .map((d) => sinks.find((s) => s.id === d.sinkId)?.mapping)
          .sort();
      const baseline = await sweep();
      expect(baseline).toEqual([]);
      const count = async () => t.db.tenant(ws, (tx) => renderSinkSubject(tx, memberId));
      expect((await count())?.activity_90d).toBe(0);
      const send = async (...dates: string[]) =>
        t.db.tenant(ws, async (tx) => {
          const ingestRunId = await seedIngestRun(tx, connectionId);
          await ingest(tx, {
            connectionId,
            ingestRunId,
            fragments: [],
            activities: dates.map((occurredAt, index) => ({
              source: 'github',
              connectionId,
              ingestRunId,
              identityExternalId: 'probe',
              externalId: `${occurredAt}-${index}`,
              type: 'message',
              occurredAt,
              payload: {},
            })),
          });
          await recomputeProfiles(tx, [memberId]);
        });
      const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
      // Record the public projection each adapter would have acknowledged.
      const acknowledge = async () => {
        const subject = await count();
        if (!subject) throw new Error('missing subject');
        await t.db.tenant(ws, async (tx) => {
          for (const sink of sinks) {
            const m = maps.find((m) => m.id === sink.mapping);
            if (!m) throw Error('missing mapping');
            const fields = applySinkFields(m, subject, { includePersonalData: false });
            await tx
              .update(schema.sinkDeliveries)
              .set({ status: 'sent', sentFields: fields, sentAt: new Date() })
              .where(sql`sink_id=${sink.id} and status='pending'`);
          }
        });
      };
      const a = daysAgo(8),
        b = daysAgo(1);
      await send(a, b);
      expect((await count())?.activity_90d).toBe(2);
      expect(await sweep(1)).toEqual(names);
      expect(await sweep()).toEqual([]); // second page, first write still pending
      await acknowledge();
      await send(a, b);
      expect(await sweep()).toEqual([]); // duplicate ingestion
      // A late event between the timestamps moves only the count.
      await send(daysAgo(4));
      expect(await sweep()).toEqual(names);
      await acknowledge();

      // Walk a real expired activity without waiting 90 days. Simulate a count
      // recorded before its expiry and restart just behind that window boundary.
      await send(daysAgo(91));
      expect(await sweep()).toEqual(names); // first_seen moved
      await acknowledge();
      await t.db.tenant(ws, async (tx) => {
        for (const sink of sinks) {
          const field = maps
            .find((m) => m.id === sink.mapping)
            ?.fields.find((f) => f.from === '/activity_90d');
          if (!field) throw Error('missing activity mapping');
          await tx.execute(sql`update sink_deliveries set sent_fields=sent_fields || jsonb_build_object(${field.to}::text,4)
        where sink_id=${sink.id}`);
        }
        await tx.update(schema.sinks).set({ activityRefreshFrom: new Date(daysAgo(2)) });
      });
      expect((await count())?.activity_90d).toBe(3);
      expect(await sweep()).toEqual(names);
      await acknowledge();
      expect(await sweep()).toEqual([]);

      // An event ingested early must enter the window on a quiet ledger.
      // Simulate time passing by seeding its two timestamps either side of
      // the previous sweep and preserving the already acknowledged count.
      await t.db.tenant(ws, async (tx) => {
        const [owner] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.memberId, memberId));
        if (!owner) throw Error('missing identity');
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: owner.id,
          type: 'message',
          externalId: 'early',
          createdAt: new Date(daysAgo(1)),
          occurredAt: new Date(daysAgo(0.5)),
        });
      });
      expect((await count())?.activity_90d).toBe(4);
      expect(await sweep()).toEqual(names);
      await acknowledge();
      expect(await sweep()).toEqual([]);
      // A pre-subscription event can refresh an existing exported count but
      // must not create a copy for a different member. Page through a tie.
      await t.db.tenant(ws, async (tx) => {
        const other = await seedIdentity(tx, connectionId);
        const [owner] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.memberId, memberId));
        if (!owner) throw Error('missing identity');
        const occurredAt = new Date(daysAgo(0.25));
        await tx.insert(schema.activityEvents).values(
          [owner.id, other.id].map((identityId, i) => ({
            connectionId,
            identityId,
            type: 'message',
            externalId: `historical-${i}`,
            createdAt: new Date(daysAgo(3)),
            occurredAt,
          })),
        );
      });
      expect([...(await sweep(1)), ...(await sweep(1))].sort()).toEqual(names);
      await acknowledge();
      expect(await sweep()).toEqual([]);
      // Exercise source and destination allow-lists, disabled sinks, opt-outs
      // and a nonmatching audience in the same page.
      const hub = sinks.find((s) => s.mapping === 'hubspot');
      if (!hub) throw Error('missing hubspot');
      await t.db.tenant(ws, async (tx) => {
        await tx.update(schema.sinks).set({ fields: ['name'] });
        await tx
          .update(schema.sinks)
          .set({ fields: ['ocmgr_last_seen'] })
          .where(eq(schema.sinks.id, hub.id));
        await tx
          .update(schema.sinks)
          .set({ fields: ['last_seen'] })
          .where(eq(schema.sinks.mapping, 'bigquery'));
        await tx
          .update(schema.sinks)
          .set({ fields: [], enabled: false })
          .where(eq(schema.sinks.mapping, 's3'));
        await tx
          .update(schema.sinks)
          .set({ fields: [], topics: ['member.created'] })
          .where(eq(schema.sinks.mapping, 'salesforce'));
        await tx
          .update(schema.sinks)
          .set({
            fields: [],
            filter: { filter: { field: 'contact.name', op: 'contains', value: 'Other' } },
          })
          .where(eq(schema.sinks.mapping, 'snowflake'));
      });
      await send(daysAgo(2));
      expect(await sweep()).toEqual([]);
      await send(daysAgo(0));
      expect(await sweep()).toEqual(['bigquery', 'hubspot']);
      await acknowledge();
      await send(daysAgo(-1));
      expect((await count())?.activity_90d).toBe(7);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`insert into outbound_events(topic,payload)
      values ('member.updated',jsonb_build_object('member_id',${memberId}::text))`),
      );
      const ordinary = await sweep();
      expect(ordinary.filter((id) => id === 'hubspot')).toHaveLength(1);
      expect(
        await t.db
          .tenant(ws, (tx) =>
            tx.execute(
              sql`select 1 from sink_deliveries where status='pending' and activity_refresh`,
            ),
          )
          .then((r) => r.rows),
      ).toHaveLength(0);
    } finally {
      await t.close();
    }
  },
  60000,
);

it.skipIf(databaseUrl() === null)(
  'refreshes a last_seen-only sink for a one-microsecond change',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        const { memberId, id: identityId } = await seedIdentity(tx, connectionId);
        const [sink] = await tx
          .insert(schema.sinks)
          .values({
            connectionId,
            name: 'Times',
            kind: 'warehouse',
            mapping: 's3',
            fields: ['last_seen'],
            enabled: true,
            verifiedAt: new Date(),
            topics: ['member.updated'],
          })
          .returning();
        if (!sink) throw Error('Missing sink');
        const add = async (at: string) => {
          const id = crypto.randomUUID();
          await tx.insert(schema.activityEvents).values({
            id,
            connectionId,
            externalId: id,
            identityId,
            type: 'message',
            occurredAt: sql`${at}::timestamptz`,
            payload: {},
          });
          return { id: crypto.randomUUID(), payload: { activity_id: id } };
        };
        const first = '2025-03-01T12:00:00.123001Z';
        const last = '2025-03-01T12:00:00.123002Z';
        await add(first);
        const subject = await renderSinkSubject(tx, memberId);
        expect(subject?.last_seen).toBe(first);
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: sink.id,
          eventId: crypto.randomUUID(),
          subjectKind: 'member',
          memberId,
          action: 'upsert',
          status: 'sent',
          sentAt: new Date(),
          sentFields: { last_seen: first },
        });
        expect(await activityRefreshes(tx, sink, [await add(first)], [])).toHaveLength(0);
        expect(await activityRefreshes(tx, sink, [await add(last)], [])).toMatchObject([
          { memberId, activityRefresh: true },
        ]);
        expect(await renderSinkSubject(tx, memberId)).toMatchObject({
          first_seen: first,
          last_seen: last,
        });
        // Salesforce times have three decimal places, so the same millisecond is no news there.
        const [crm] = await tx
          .insert(schema.sinks)
          .values({
            connectionId,
            name: 'CRM times',
            kind: 'crm',
            mapping: 'salesforce',
            fields: ['last_seen'],
            enabled: true,
            verifiedAt: new Date(),
            topics: ['member.updated'],
          })
          .returning();
        if (!crm) throw Error('Missing sink');
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: crm.id,
          eventId: crypto.randomUUID(),
          subjectKind: 'member',
          memberId,
          action: 'upsert',
          status: 'sent',
          sentAt: new Date(),
          sentFields: { OCMGR_Last_Seen__c: '2025-03-01T12:00:00.123Z' },
        });
        expect(await activityRefreshes(tx, crm, [await add(last)], [])).toHaveLength(0);
        const later = await add('2025-03-01T12:00:00.124001Z');
        expect(await activityRefreshes(tx, crm, [later], [])).toHaveLength(1);
      });
    } finally {
      await t.close();
    }
  },
);
