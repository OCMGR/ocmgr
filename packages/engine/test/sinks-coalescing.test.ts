import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { createSink, deliverSink, type SinkRuntime } from '../src/sinks.js';

type Insert = typeof schema.sinkDeliveries.$inferInsert;
describe.skipIf(databaseUrl() === null)('pending warehouse upsert coalescing', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `coalesce:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function fixture(kind: 'member' | 'organisation' = 'member') {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const connector = createPieceConnector(pieceMapping('postgres'), {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:postgres',
          config: { host: 'warehouse.example', port: '5432', database: 'DB' },
          credentials: { user: 'fixture', password: 'fixture' },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Coalesce',
        mapping: kind === 'member' ? 'postgres' : 'postgres-organisations',
        connectionId: connection.id,
      }),
    );
    const subject = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      if (kind === 'organisation') {
        const [org] = await tx
          .insert(schema.organisations)
          .values({
            key: 'domain:coalesce.test',
            kind: 'email_domain',
            domain: 'coalesce.test',
            name: 'Coalesce',
          })
          .returning();
        if (!org) throw new Error('Missing organisation');
        return { subjectKind: kind, organisationId: org.id };
      }
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('Missing member');
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: member.id, attrs: { name: 'Latest graph name' } });
      return { subjectKind: kind, memberId: member.id };
    });
    const insert = async (extra: Partial<Insert> = {}) =>
      t.db.tenant(ws, async (tx) => {
        const eventId = randomUUID();
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({ sinkId: sink.id, eventId, action: 'upsert', ...subject, ...extra })
          .returning();
        if (!row) throw new Error('Missing delivery');
        await tx.insert(schema.sinkEventReceipts).values({ sinkId: sink.id, eventId });
        return row;
      });
    const writes: unknown[][] = [];
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      invoke: async (_mapping, call) => {
        writes.push(call.propsValue.args as unknown[]);
        return { ok: true, result: { status: 200 }, store: {} };
      },
    };
    const read = () =>
      t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).orderBy(schema.sinkDeliveries.sequence),
      );
    const send = (id: string) => deliverSink(t.db, ws, id, runtime);
    return { ws, sink, subject, insert, runtime, writes, read, send };
  }
  it('preserves a regular update and skips a racing refresh that it already covered', async () => {
    const f = await fixture();
    const regular = await f.insert();
    const refresh = await f.insert({ activityRefresh: true });
    expect((await f.send(regular.id)).status).toBe('sent');
    expect((await f.send(refresh.id)).status).toBe('skipped');
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toContain('Latest graph name');
  });
  it.each(['member', 'organisation'] as const)(
    'retains every %s row and receipt while superseding a due run',
    async (kind) => {
      const f = await fixture(kind);
      const a = await f.insert(),
        b = await f.insert(),
        latest = await f.insert();
      expect((await f.send(a.id)).status).toBe('skipped');
      const rows = await f.read();
      expect(rows.map((r) => r.id)).toEqual([a.id, b.id, latest.id]);
      expect(rows).toMatchObject([
        { status: 'skipped', attempts: 0, lastError: `superseded by upsert delivery ${latest.id}` },
        { status: 'skipped', attempts: 0, lastError: `superseded by upsert delivery ${latest.id}` },
        { status: 'pending', attempts: 0 },
      ]);
      expect(f.writes).toEqual([]);
      expect(
        await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(3);
      if (kind === 'member') {
        await f.send(latest.id);
        expect(f.writes).toHaveLength(1);
        expect(f.writes[0]).toContain('Latest graph name');
        expect((await f.read())[2]).toMatchObject({
          eventId: latest.eventId,
          status: 'sent',
          attempts: 1,
        });
      }
    },
  );
  it.each(['redact', 'merge', 'dissolve'] as const)(
    'never crosses or rewrites a %s barrier',
    async (action) => {
      const f = await fixture(action === 'dissolve' ? 'organisation' : 'member');
      const a = await f.insert(),
        b = await f.insert();
      const barrier = await f.insert({ action });
      const after = await f.insert();
      await f.send(a.id);
      expect(await f.read()).toMatchObject([
        { id: a.id, status: 'skipped', lastError: `superseded by upsert delivery ${b.id}` },
        { id: b.id, status: 'pending', attempts: 0 },
        { id: barrier.id, action, status: 'pending', attempts: 0 },
        { id: after.id, status: 'pending', attempts: 0 },
      ]);
    },
  );
  it.each([
    'attempted',
    'leased',
    'expired lease',
    'backoff',
    'held',
    'backfill',
    'copy',
    'refunded',
    'requeued',
  ])('does not pass a %s upsert', async (barrier) => {
    const f = await fixture();
    const first = await f.insert();
    const extra: Partial<Insert> =
      barrier === 'attempted'
        ? { attempts: 1 }
        : barrier === 'leased'
          ? { leasedUntil: new Date(Date.now() + 60_000) }
          : barrier === 'expired lease'
            ? { leasedUntil: new Date(Date.now() - 60_000) }
            : barrier === 'backoff'
              ? { nextAttemptAt: new Date(Date.now() + 60_000) }
              : barrier === 'held'
                ? { nextAttemptAt: new Date('9999-12-31T00:00:00Z') }
                : barrier === 'backfill'
                  ? { usageBackfill: true }
                  : barrier === 'copy'
                    ? { lastError: 'BigQuery query is still running' }
                    : {};
    const middle = await f.insert(extra),
      latest = await f.insert();
    if (barrier === 'refunded' || barrier === 'requeued')
      await t.db.tenant(f.ws, (tx) =>
        tx.insert(schema.auditEvents).values({
          action: barrier === 'refunded' ? 'sink.delivery_interrupted' : 'sink.delivery_requeued',
          actorType: 'system',
          subjects: { deliveryId: middle.id },
          after: { attempts: 2 },
        }),
      );
    await f.send(first.id);
    const rows = await f.read();
    expect(rows[0]?.lastError ?? '').not.toContain('superseded by upsert');
    expect(rows[1]).toMatchObject({
      id: middle.id,
      status: 'pending',
      attempts: extra.attempts ?? 0,
    });
    expect(rows[2]).toMatchObject({ id: latest.id, status: 'pending', attempts: 0 });
  });
  it('two workers cannot claim a superseded row or send the winner twice', async () => {
    const f = await fixture();
    const first = await f.insert(),
      latest = await f.insert();
    await Promise.all([f.send(first.id), f.send(first.id)]);
    await Promise.all([f.send(latest.id), f.send(latest.id)]);
    expect(f.writes).toHaveLength(1);
    expect(await f.read()).toMatchObject([
      { status: 'skipped', attempts: 0 },
      { status: 'sent', attempts: 1 },
    ]);
  });
});
