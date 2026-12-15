import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { sinkMappingById } from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { redactMember } from '../src/redact.js';
import { analyticsProperties } from '../src/sinks/analytics-render.js';
import { sinkHasCopy } from '../src/sinks/delivery.js';
import {
  deleteSinkDeliveries,
  planSinkDeliveryPrune,
  pruneSinkDeliveries,
} from '../src/sinks/delivery-retention.js';
import { lastSentOrganisationWasPersonal } from '../src/sinks/organisation-history.js';
import { sweepSinkEvents } from '../src/sinks/selection.js';

const ago = (days: number) => new Date(Date.now() - days * 86400000);

describe.skipIf(databaseUrl() === null)('superseded sink delivery retention', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function fixture(kind = 'crm') {
    const ws = await seedWorkspace(t.system);
    const createdAt = ago(200);
    const f = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const member = await seedIdentity(tx, connectionId, { memberCreatedAt: createdAt });
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          connectionId,
          name: 'Retention',
          kind,
          mapping: kind === 'analytics' ? 'amplitude' : 'hubspot',
          config: kind === 'analytics' ? { user_key: 'member_id' } : {},
          enabled: true,
          verifiedAt: new Date(),
          topics: ['member.updated'],
          createdAt: ago(200),
        })
        .returning();
      if (!sink) throw new Error('missing sink');
      return { ws, sink, memberId: member.memberId, identityId: member.id, connectionId };
    });
    // The app role has no UPDATE on identities.created_at; age the account as the owner.
    await t.superuser.query('update identities set created_at = $1 where id = $2', [
      createdAt,
      f.identityId,
    ]);
    return f;
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function delivery(
    f: Fixture,
    extra: Partial<typeof schema.sinkDeliveries.$inferInsert> = {},
  ) {
    return t.db.tenant(f.ws, async (tx) => {
      const [row] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: f.sink.id,
          memberId: f.memberId,
          eventId: randomUUID(),
          status: 'sent',
          farId: 'far-a',
          attempts: 1,
          createdAt: ago(120),
          updatedAt: ago(100),
          sentAt: ago(100),
          ...extra,
        })
        .returning();
      if (!row) throw new Error('missing delivery');
      return row;
    });
  }
  const rows = (f: Fixture) =>
    t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, f.sink.id)),
    );

  it('deletes superseded old rows, keeps newest and each distinct far ID, and resumes idempotently', async () => {
    const f = await fixture();
    await delivery(f);
    await delivery(f, { farId: null });
    const unique = await delivery(f, { farId: 'far-b' });
    const newest = await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(2);
    expect((await rows(f)).map((r) => r.id).sort()).toEqual([unique.id, newest.id].sort());
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
    expect(await t.db.tenant(f.ws, (tx) => sinkHasCopy(tx, f.sink.id, 'member', f.memberId))).toBe(
      true,
    );
  });

  it('keeps individual S3 addresses even after a later write to the same subject', async () => {
    const f = await fixture('warehouse');
    await t.db.tenant(f.ws, (tx) =>
      tx.update(schema.sinks).set({ mapping: 's3' }).where(eq(schema.sinks.id, f.sink.id)),
    );
    const first = await delivery(f);
    const interrupted = await delivery(f, { status: 'failed', sentAt: null });
    await delivery(f, { status: 'skipped', attempts: 0, sentAt: null });
    const newest = await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(1);
    expect((await rows(f)).map((r) => r.id).sort()).toEqual(
      [first.id, interrupted.id, newest.id].sort(),
    );
  });

  it.each(['redact', 'merge', 'dissolve'])('keeps %s action rows', async (action) => {
    const f = await fixture();
    const old = await delivery(f, { action });
    await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
    expect((await rows(f)).some((r) => r.id === old.id)).toBe(true);
  });

  it.each([
    'pending',
    'requested',
    'confirmed',
    'awaiting_admin_confirmation',
    'young',
    'retry-key',
    'leased',
  ])('keeps %s rows', async (mode) => {
    const f = await fixture();
    const extra: Partial<typeof schema.sinkDeliveries.$inferInsert> =
      mode === 'pending'
        ? { status: 'pending' }
        : mode === 'young'
          ? { updatedAt: new Date() }
          : mode === 'retry-key'
            ? { idempotencyKey: 'permanent-selected-send-key' }
            : mode === 'leased'
              ? { leasedUntil: new Date(Date.now() + 60000) }
              : {
                  deletion: {
                    state: mode as 'requested' | 'confirmed' | 'awaiting_admin_confirmation',
                    userIds: ['far-a'],
                    vendorStatus: 'pending',
                  },
                };
    await delivery(f, extra);
    await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
  });

  it.each(['failed', 'skipped'])(
    'prunes superseded %s rows but preserves an earlier successful copy',
    async (status) => {
      const f = await fixture();
      const sent = await delivery(f);
      await delivery(f, { status, attempts: 0, sentAt: null });
      expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
      const latest = await delivery(f);
      expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(2);
      expect((await rows(f)).map((r) => r.id)).toEqual([latest.id]);
      expect(latest.id).not.toBe(sent.id);
    },
  );

  it('waits for the sink watermark and its topic, then never re-delivers the pruned event', async () => {
    const f = await fixture();
    const eventId = await t.db.tenant(f.ws, async (tx) => {
      const [event] = await tx
        .insert(schema.outboundEvents)
        .values({
          topic: 'member.updated',
          payload: { member_id: f.memberId },
          createdAt: ago(120),
        })
        .returning();
      return event?.id as string;
    });
    await delivery(f, { eventId });
    await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(1);
    expect(await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx))).toEqual([]);
  });

  it('waits for a synthetic backfill to finish, including before its first cursor', async () => {
    const f = await fixture();
    await delivery(f);
    await delivery(f);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ backfillStartedAt: ago(150) })
        .where(eq(schema.sinks.id, f.sink.id)),
    );
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ backfillCompletedAt: ago(99) })
        .where(eq(schema.sinks.id, f.sink.id)),
    );
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(1);
  });

  it('defers a stale plan when a backfill starts before deletion', async () => {
    const f = await fixture();
    await delivery(f);
    await delivery(f);
    const plan = await t.db.tenant(f.ws, planSinkDeliveryPrune);
    expect(plan).toHaveLength(1);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ backfillStartedAt: new Date() })
        .where(eq(schema.sinks.id, f.sink.id)),
    );
    expect(await t.db.sweeper((tx) => deleteSinkDeliveries(tx, f.ws, plan))).toBe(0);
  });

  it('retains the successful identify required by later analytics events', async () => {
    const f = await fixture('analytics');
    await delivery(f, { status: 'skipped', attempts: 0, sentAt: null }); // First sticky identity
    const identify = await delivery(f);
    const segment = await delivery(f, {
      analyticsEvent: { type: 'Community: Segment entered', time: Date.now() },
    });
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
    const latest = await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(2);
    const remaining = (await rows(f)).map((row) => row.id);
    expect(remaining).toContain(latest.id);
    expect(remaining).not.toContain(identify.id);
    expect(remaining).not.toContain(segment.id);
  });

  it('allows a closed deletion marker', async () => {
    const f = await fixture();
    const old = await delivery(f);
    await delivery(f);
    await t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`
      update sink_deliveries set deletion = '{"state":"closed"}'::jsonb where id = ${old.id}::uuid
    `),
    );
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(1);
  });

  it('retains history before a cleanup even when a later upsert names the same far record', async () => {
    const f = await fixture();
    await delivery(f);
    await delivery(f, { action: 'redact' });
    await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
  });

  it('rejects a successor that changed after planning', async () => {
    const f = await fixture();
    await delivery(f);
    const newer = await delivery(f);
    const plan = await t.db.tenant(f.ws, planSinkDeliveryPrune);
    expect(plan).toHaveLength(1);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ farId: 'different-record', updatedAt: new Date() })
        .where(eq(schema.sinkDeliveries.id, newer.id)),
    );
    expect(await t.db.sweeper((tx) => deleteSinkDeliveries(tx, f.ws, plan))).toBe(0);
  });

  it('does not use another subject or sink as the superseding row', async () => {
    const f = await fixture();
    await delivery(f);
    const other = await t.db.tenant(f.ws, (tx) => seedIdentity(tx, f.connectionId));
    await delivery(f, { memberId: other.memberId });
    const differentSink = await fixture();
    await delivery(differentSink);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
  });

  it('rechecks changes made between planning and deletion and refuses cross-workspace IDs', async () => {
    const f = await fixture();
    const old = await delivery(f);
    await delivery(f);
    const plan = await t.db.tenant(f.ws, planSinkDeliveryPrune);
    expect(plan).toHaveLength(1);
    const other = await fixture();
    expect(await t.db.sweeper((tx) => deleteSinkDeliveries(tx, other.ws, plan))).toBe(0);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'pending', updatedAt: new Date() })
        .where(eq(schema.sinkDeliveries.id, old.id)),
    );
    expect(await t.db.sweeper((tx) => deleteSinkDeliveries(tx, f.ws, plan))).toBe(0);
  });

  it('enforces age and terminal state even on a direct sweeper DELETE with tenant context', async () => {
    const f = await fixture();
    const young = await delivery(f, { updatedAt: new Date() });
    const pending = await delivery(f, { status: 'pending' });
    const cleanup = await delivery(f, { action: 'redact' });
    const result = await t.db.sweeper(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${f.ws}, true)`);
      return tx.execute(
        sql`delete from sink_deliveries where workspace_id = ${f.ws}::uuid returning id`,
      );
    });
    expect(result.rows).toEqual([]);
    expect((await rows(f)).map((r) => r.id).sort()).toEqual(
      [young.id, pending.id, cleanup.id].sort(),
    );
    await expect(
      t.db.tenant(f.ws, (tx) =>
        tx.delete(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, young.id)),
      ),
    ).rejects.toThrow();
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select sent_fields from sink_deliveries`)),
    ).rejects.toThrow();
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select last_error from sink_deliveries`)),
    ).rejects.toThrow();
  });

  it('keeps a copy from a closed membership window even when a later copy has the same far ID', async () => {
    const f = await fixture();
    const old = await delivery(f, { createdAt: ago(150), sentAt: ago(140), updatedAt: ago(140) });
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.auditEvents).values({
        action: 'member.split',
        actorType: 'system',
        subjects: { from: f.memberId, to: [randomUUID()] },
        createdAt: ago(130),
      }),
    );
    await delivery(f);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
    expect(
      await t.db.tenant(f.ws, (tx) =>
        sinkHasCopy(tx, f.sink.id, 'member', f.memberId, {
          erased: [f.memberId],
          accounts: [],
          memberIds: [f.memberId],
          whole: [],
          legacy: { derived: [], unattributable: [], creations: [] },
          windows: [{ memberId: f.memberId, from: ago(160), to: ago(135) }],
        }),
      ),
    ).toBe(true);
    expect((await rows(f)).some((r) => r.id === old.id)).toBe(true);
  });

  it('preserves the organisation headcount evidence needed to blank a personal company', async () => {
    const f = await fixture();
    const organisationId = randomUUID();
    const subject = { subjectKind: 'organisation', memberId: null, organisationId };
    const old = await delivery(f, { ...subject, organisationHeadcount: 1 });
    await delivery(f, { ...subject, organisationHeadcount: 0 });
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(0);
    expect(
      await t.db.tenant(f.ws, (tx) =>
        lastSentOrganisationWasPersonal(
          tx,
          sinkMappingById('hubspot-companies'),
          f.sink.id,
          organisationId,
          old.sequence + 100,
        ),
      ),
    ).toBe(true);
  });

  it('prunes superseded organisation rows with replacement headcount evidence', async () => {
    const f = await fixture();
    const subject = {
      subjectKind: 'organisation',
      memberId: null,
      organisationId: randomUUID(),
      organisationHeadcount: 1,
    };
    await delivery(f, subject);
    const latest = await delivery(f, subject);
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(1);
    expect((await rows(f)).map((r) => r.id)).toEqual([latest.id]);
  });

  it('erasure after pruning still requests every distinct analytics far ID and keeps the sticky identity', async () => {
    const f = await fixture('analytics');
    const first = await delivery(f, { farId: 'first-id' });
    await delivery(f, { farId: 'second-id' });
    await delivery(f, { farId: 'first-id' });
    await delivery(f, { farId: 'second-id' });
    expect(await pruneSinkDeliveries(t.db, f.ws)).toBe(1);
    expect((await rows(f)).some((r) => r.id === first.id)).toBe(true);
    await redactMember(t.db, f.ws, {
      memberId: f.memberId,
      reason: 'retention erasure regression',
    });
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    const result = await t.db.tenant(f.ws, async (tx) => {
      const [redact] = await tx
        .select()
        .from(schema.sinkDeliveries)
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, f.sink.id),
            eq(schema.sinkDeliveries.action, 'redact'),
          ),
        );
      if (!redact) throw new Error('missing downstream erasure');
      return analyticsProperties(
        tx,
        { sink: f.sink, mapping: sinkMappingById('amplitude') },
        redact,
      );
    });
    expect((result.properties.user_ids as string[]).sort()).toEqual(['first-id', 'second-id']);
  });
});
