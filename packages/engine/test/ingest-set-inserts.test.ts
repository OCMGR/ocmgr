/** Compare the four array INSERTs to their former Drizzle VALUES statements. */
import type { ActivityEvent, IdentityFragment } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type IngestInput, ingest } from '../src/ingest.js';

// Capture the *original objects*, before any array encoding or column picking.
// Only the legacy run substitutes execute; the new run uses the real helper and
// real PostgreSQL. This catches omitted/misordered columns and encoders without
// keeping a second copy of the ingest pipeline or adding a production switch.
const legacy = vi.hoisted(() => ({
  enabled: false,
  rows: undefined as readonly unknown[] | undefined,
}));
vi.mock('@ocmgr/db', async (load) => {
  const actual = await load<typeof import('@ocmgr/db')>();
  return {
    ...actual,
    unnestRows<Row>(rows: readonly Row[], columns: Parameters<typeof actual.unnestRows<Row>>[1]) {
      if (legacy.enabled) legacy.rows = rows;
      return actual.unnestRows(rows, columns);
    },
  };
});

const dialect = new PgDialect();
function withValuesInserts(tx: TenantTx, source: string): TenantTx {
  let pageObservedAt: string;
  return new Proxy(tx, {
    get(target, key) {
      if (key === 'select')
        return (fields?: Record<string, SQL>) => {
          if (!fields) return target.select();
          if (!fields.pageObservedAt) return target.select(fields);
          // Observe the original connection SELECT. The reference writer must
          // choose the Circle clock independently of the new array encoder.
          return target.select({
            ...fields,
            pageObservedAt: sql`${fields.pageObservedAt}`.mapWith((at: string) => {
              pageObservedAt = at;
              return at;
            }),
          });
        };
      if (key !== 'execute') return Reflect.get(target, key);
      return async (query: SQL) => {
        const input = legacy.rows;
        if (!input) return target.execute(query);
        legacy.rows = undefined;
        const text = dialect.sqlToQuery(query).sql;
        if (/^insert into observations\s/.test(text)) {
          const rows = input as (Omit<typeof schema.observations.$inferInsert, 'observedAt'> & {
            observedAt: string;
          })[];
          return target
            .insert(schema.observations)
            .values(
              rows.map((row) => ({ ...row, observedAt: sql`${row.observedAt}::timestamptz` })),
            );
        }
        if (/^insert into activity_contexts\s/.test(text)) {
          return target
            .insert(schema.activityContexts)
            .values(input as (typeof schema.activityContexts.$inferInsert)[]);
        }
        if (/^insert into outbound_events\s/.test(text)) {
          const rows = input as (Omit<typeof schema.outboundEvents.$inferInsert, 'occurredAt'> & {
            occurredAt: string;
          })[];
          return target
            .insert(schema.outboundEvents)
            .values(
              rows.map((row) => ({ ...row, occurredAt: sql`${row.occurredAt}::timestamptz` })),
            );
        }
        if (/^insert into activity_events\s/.test(text)) {
          const rows = input as (Omit<typeof schema.activityEvents.$inferInsert, 'occurredAt'> & {
            occurredAt: string;
          })[];
          const inserted = await target
            .insert(schema.activityEvents)
            .values(
              rows.map((row) => ({
                ...row,
                occurredAt: sql`${row.occurredAt}::timestamptz`,
                createdAt:
                  source === 'circle' && row.type === 'event_rsvp'
                    ? sql`${pageObservedAt}::timestamptz`
                    : sql`clock_timestamp()`,
              })),
            )
            .onConflictDoNothing({
              target: [schema.activityEvents.connectionId, schema.activityEvents.externalId],
            })
            .returning({
              id: schema.activityEvents.id,
              externalId: schema.activityEvents.externalId,
              identityId: schema.activityEvents.identityId,
              type: schema.activityEvents.type,
              ref: schema.activityEvents.ref,
              occurredAt: sql<string>`${schema.activityEvents.occurredAt}::text`,
            });
          return { rows: inserted };
        }
        throw new Error(`Missing VALUES reference for ${text}`);
      };
    },
  });
}

// PostgreSQL's canonical jsonb text compares every stored column, including
// JSON nulls and timestamp microseconds. Only generated IDs and write clocks
// are removed/replaced. Known tenant, identity and run IDs stay in the bytes.
async function snapshot(tx: TenantTx) {
  const queries = {
    activities: sql`select (to_jsonb(a) - 'id' - 'created_at')::text as row
      from activity_events a order by external_id`,
    observations: sql`select (to_jsonb(o) - 'id' - 'created_at')::text as row
      from observations o order by identity_id, field, observed_at, value`,
    contexts: sql`select ((to_jsonb(c) - 'created_at') ||
      jsonb_build_object('activity_event_id', a.external_id))::text as row
      from activity_contexts c join activity_events a on a.id = c.activity_event_id
      order by a.external_id`,
    events: sql`select ((to_jsonb(e) - 'id' - 'created_at' - 'commit_id') ||
      jsonb_build_object('activity_id', a.external_id, 'payload',
        (e.payload - 'event_id') || jsonb_build_object('activity_id', a.external_id)))::text as row
      from outbound_events e join activity_events a on a.id::text = e.activity_id
      order by a.external_id`,
    publications: sql`select ((to_jsonb(p) - 'created_at') ||
      jsonb_build_object('id', a.external_id))::text as row
      from outbound_publications p join outbound_events e on e.id = p.id
      join activity_events a on a.id::text = e.activity_id order by a.external_id`,
  };
  const result: Record<string, string[]> = {};
  for (const [name, query] of Object.entries(queries)) {
    result[name] = (await tx.execute<{ row: string }>(query)).rows.map((r) => r.row);
  }
  // A broken lookup trigger must not silently disappear behind the joins.
  const counts = (
    await tx.execute<{ events: number; publications: number }>(sql`
    select (select count(*)::int from outbound_events) as events,
      (select count(*)::int from outbound_publications) as publications`)
  ).rows[0];
  expect(result.events).toHaveLength(counts?.events ?? -1);
  expect(result.publications).toHaveLength(counts?.publications ?? -1);
  return result;
}

describe.skipIf(databaseUrl() === null)('set-based ingest insert equivalence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['circle', 'slack'] as const)(
    'matches VALUES byte-for-byte for %s, including a mixed replay',
    async (source) => {
      const ws = await seedWorkspace(t.system);
      const input = await t.db.tenant(ws, async (tx): Promise<IngestInput> => {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        // Seed the identity with this test's source kind. The tenant role has no
        // UPDATE on identities.source_kind, so seedIdentity's 'github' cannot be
        // changed after the insert.
        const member = (
          await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
        ).rows[0];
        await tx.execute(sql`insert into identities (connection_id, source_kind, external_id, member_id)
          values (${connectionId}::uuid, ${source}::source_kind, 'user雪', ${member?.id}::uuid)`);
        // Cross the retained 500-row boundary in all four inserts. NUL removal
        // happens in ingest, before both old VALUES and new array construction.
        const fragments: IdentityFragment[] = Array.from({ length: 503 }, (_, i) => ({
          connectionId,
          ingestRunId,
          source,
          externalId: 'user\u0000雪',
          field: 'title',
          value: `  Rôle\u0000 雪 😀 ${i}  `,
          verified: i % 2 === 0,
          observedAt:
            i === 0
              ? '2026-01-01T01:00:00.1239999+01:00'
              : new Date(Date.parse('2026-01-01T00:00:00.123Z') + i).toISOString(),
        }));
        const activities: ActivityEvent[] = Array.from({ length: 503 }, (_, i) => ({
          connectionId,
          ingestRunId,
          source,
          externalId: `event\u0000:${i}`,
          identityExternalId: 'user\u0000雪',
          type: source === 'circle' && i % 250 !== 1 ? 'event_rsvp' : 'message',
          occurredAt: '2026-01-01T01:00:00.123456+01:00',
          ...(i % 2 ? { ref: 'https://example.test/雪?q="x",{}\\' } : {}),
          payload:
            i === 2
              ? {}
              : {
                  networkVisibility: 'public',
                  title: '雪\u0000😀',
                  nested: { missing: null, values: [null, 'null', false, 0, '"\\{}'] },
                  ...(i % 2 ? { thread_ref: 'thread\u0000:雪' } : {}),
                },
          context: {
            version: 1,
            visibility: 'public',
            contentKey: `content\u0000:${i}`,
            ...(i % 2
              ? {
                  response: {
                    kind: 'reply',
                    targetContentKey: 'content\u0000:0',
                    targetIdentityExternalId: 'user\u0000雪',
                  },
                }
              : {}),
          },
        }));
        return { connectionId, ingestRunId, fragments, activities, deferDerived: true };
      });

      async function run(tx: TenantTx) {
        await tx.execute(sql`set local time zone 'America/Los_Angeles'`);
        const first = await ingest(tx, structuredClone(input));
        expect(first.activityEvents).toBe(503);
        expect(first.observations).toBe(503);
        const times = await tx.execute(sql`select 1 from observations
          where observed_at = timestamptz '2026-01-01T00:00:00.123999Z'`);
        expect(times.rows).toHaveLength(1);
        expect(first.activityEventIds).toHaveLength(503);
        const before = await snapshot(tx);
        for (const rows of Object.values(before)) expect(rows).toHaveLength(503);
        const clocks = (
          await tx.execute<{
            rsvp: number;
            ordinary: number;
            fresh: boolean;
            precise: boolean;
            ordinaryAfterRsvp: boolean | null;
            publicationClocks: boolean;
          }>(sql`
        select count(distinct created_at) filter (where type = 'event_rsvp')::int as rsvp,
          count(distinct created_at) filter (where type <> 'event_rsvp')::int as ordinary,
          bool_and(created_at > transaction_timestamp()) as fresh,
          bool_and(occurred_at = timestamptz '2026-01-01T00:00:00.123456Z') as precise,
          min(created_at) filter (where type <> 'event_rsvp') >
            max(created_at) filter (where type = 'event_rsvp') as "ordinaryAfterRsvp",
          (select bool_and(p.created_at = e.created_at and p.occurred_at = e.occurred_at)
            from outbound_publications p join outbound_events e on e.id = p.id) as "publicationClocks"
        from activity_events`)
        ).rows[0];
        expect(clocks?.fresh).toBe(true);
        expect(clocks?.precise).toBe(true);
        expect(clocks?.publicationClocks).toBe(true);
        expect(clocks?.ordinary).toBeGreaterThan(1);
        if (source === 'circle') {
          expect(clocks?.rsvp).toBe(1);
          expect(clocks?.ordinaryAfterRsvp).toBe(true);
        }

        // A replay with one new activity must only return/announce that row.
        const replay = structuredClone(input);
        const firstActivity = replay.activities[0];
        if (!firstActivity) throw new Error('missing fixture activity');
        replay.activities = [...replay.activities, { ...firstActivity, externalId: 'new:雪' }];
        const result = await ingest(tx, replay);
        expect(result.activityEvents).toBe(1);
        expect(result.activityEventsSkipped).toBe(503);
        expect(result.activityEventIds).toHaveLength(1);
        expect(result.observations).toBe(0);
        expect(result.observationsSkipped).toBe(503);
        const after = await snapshot(tx);
        expect(after.observations).toEqual(before.observations);
        for (const name of ['activities', 'contexts', 'events', 'publications']) {
          expect(after[name]).toHaveLength(504);
          // The replay cannot change any retained row or repair old contexts.
          expect(after[name]).toEqual(expect.arrayContaining(before[name] ?? []));
        }
        return { before, after };
      }

      let expected: Awaited<ReturnType<typeof run>> | undefined;
      const rollback = new Error('roll back legacy fixture');
      legacy.enabled = true;
      try {
        await t.db.tenant(ws, async (tx) => {
          expected = await run(withValuesInserts(tx, source));
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      } finally {
        legacy.enabled = false;
      }
      const actual = await t.db.tenant(ws, run);
      expect(expected).toBeDefined();
      expect(actual).toEqual(expected);
    },
  );
});
