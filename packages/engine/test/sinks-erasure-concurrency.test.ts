import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { mergeMembers } from '../src/merge-members.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { redactMember } from '../src/redact.js';
import {
  createSink,
  deliverSink,
  enqueueSinkDeliveries,
  retrySinkDelivery,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';
import { unmergeLink } from '../src/unmerge.js';

function gate<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function reached<T>(point: Promise<T>, operation: Promise<unknown>): Promise<T> {
  return Promise.race([
    point,
    operation.then(() => {
      throw new Error('Delivery finished before the expected barrier');
    }),
  ]);
}

/** Pause after the real audit SELECT returns, before its answer reaches the writer. */
function afterAuditRead(tx: TenantTx, pause: () => Promise<void>): TenantTx {
  const watch = (query: object): object =>
    new Proxy(query, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== 'function') return value;
        if (key === 'then')
          return (fulfilled: (value: unknown) => unknown, rejected: (error: unknown) => unknown) =>
            Promise.resolve(target)
              .then(async (result) => {
                const toSQL = Reflect.get(target, 'toSQL');
                if (
                  typeof toSQL === 'function' &&
                  String((Reflect.apply(toSQL, target, []) as { sql: string }).sql).includes(
                    '"audit_events"',
                  )
                )
                  await pause();
                return result;
              })
              .then(fulfilled, rejected);
        return (...args: unknown[]) => {
          const next = Reflect.apply(value, target, args);
          return next !== null && typeof next === 'object' ? watch(next) : next;
        };
      },
    });
  return new Proxy(tx, {
    get(target, key, receiver) {
      if (key === 'select')
        return (...args: unknown[]) => watch(Reflect.apply(target.select, target, args));
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe.skipIf(databaseUrl() === null)('sink claims and retained fields versus erasure', () => {
  let t: TestDatabase;
  const connectorFor = () =>
    createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
  const ok = () => ({
    ok: true as const,
    result: { status: 200, body: { results: [{ id: 'far-copy' }] } },
    store: {},
  });
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sink-erasure:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(kind: 'member' | 'organisation' = 'member') {
    // A one-person organisation is sent only with personal data in events on.
    const ws = await (kind === 'organisation' ? seedWorkspaceWithPersonalData : seedWorkspace)(
      t.system,
    );
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'test-token' },
        },
        connectorFor(),
      ),
    );
    const seeded = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const member = await seedIdentity(tx, source, {
        memberCreatedAt: new Date('2026-01-01T00:00:00Z'),
      });
      await tx.insert(schema.memberProfiles).values({
        memberId: member.memberId,
        attrs: { name: 'Private display name', company: 'Private company' },
      });
      if (kind === 'member') return { source, member, subjectId: member.memberId };
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:acme.test',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.test',
        })
        .returning();
      if (!organisation) throw new Error('Missing organisation');
      return { source, member, subjectId: organisation.id };
    });
    const sink = await t.db.tenant(ws, async (tx) => {
      const sink = await createSink(tx, {
        name: 'Erasure regression',
        mapping: kind === 'member' ? 'hubspot' : 'hubspot-companies',
        connectionId: connection.id,
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      await updateSink(tx, sink.id, { enabled: true });
      return sink;
    });
    const [delivery] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: kind === 'member' ? 'member.updated' : 'organisation.updated',
        payload:
          kind === 'member'
            ? { member_id: seeded.subjectId }
            : { organisation_id: seeded.subjectId },
      }),
    );
    if (!delivery) throw new Error('Missing delivery');
    return { ws, sink, delivery, ...seeded };
  }

  it.each([false, true])(
    'retains newer receipts when an old upsert completes (claimed before redact: %s)',
    async (claimedBefore) => {
      const f = await fixture();
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .update(schema.sinkDeliveries)
          .set({ status: 'failed', attempts: 1 })
          .where(eq(schema.sinkDeliveries.id, f.delivery.deliveryId));
        await retrySinkDelivery(tx, f.delivery.deliveryId, { actor: { type: 'user' } });
      });
      const recordCleanupAndRewrite = () =>
        t.db.tenant(f.ws, async (tx) => {
          await tx.insert(schema.sinkDeliveries).values([
            {
              sinkId: f.sink.id,
              eventId: randomUUID(),
              memberId: f.subjectId,
              action: 'redact',
              status: 'sent',
              sentAt: new Date(),
              sentFields: {},
            },
            {
              sinkId: f.sink.id,
              eventId: randomUUID(),
              memberId: f.subjectId,
              action: 'upsert',
              status: 'sent',
              sentAt: new Date(),
              sentFields: { ocmgr_name: 'Newer rewrite' },
            },
          ]);
        });
      if (!claimedBefore) await recordCleanupAndRewrite();
      expect(
        (
          await deliverSink(t.db, f.ws, f.delivery.deliveryId, {
            connectorFor,
            invoke: async () => {
              if (claimedBefore) await recordCleanupAndRewrite();
              return ok();
            },
          })
        ).status,
      ).toBe('sent');
      const rows = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).orderBy(schema.sinkDeliveries.sequence),
      );
      if (claimedBefore) expect(rows[0]?.sentFields).toEqual({});
      else
        expect(rows[0]?.sentFields).toMatchObject({
          ocmgr_name: 'Private display name',
        });
      expect(rows[2]?.sentFields).toEqual({ ocmgr_name: 'Newer rewrite' });
    },
  );

  async function blockedBy(pid: number) {
    const result = await t.superuser.query<{ blocked: boolean }>(
      'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
      [pid],
    );
    return result.rows[0]?.blocked === true;
  }
  const fields = (ws: string) =>
    t.db.tenant(ws, (tx) =>
      tx.select({ fields: schema.sinkDeliveries.sentFields }).from(schema.sinkDeliveries),
    );

  it.each(['member', 'organisation'] as const)(
    'commits the first %s attempt before erasure can decide whether a copy is owed',
    async (kind) => {
      const f = await fixture(kind);
      const claimHeld = gate<number>(),
        releaseClaim = gate(),
        vendorEntered = gate(),
        releaseVendor = gate();
      let first = true;
      const observed: TenantDb = {
        ...t.db,
        tenant: (workspaceId, run) =>
          t.db.tenant(workspaceId, async (tx) => {
            const pause = first;
            first = false;
            const result = await run(tx);
            if (pause) {
              const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
              claimHeld.release(Number(pid.rows[0]?.pid));
              await releaseClaim.promise;
            }
            return result;
          }),
      };
      const invoke = vi.fn(async () => {
        vendorEntered.release();
        await releaseVendor.promise;
        return ok();
      });
      const runtime: SinkRuntime = { connectorFor, invoke };
      const delivering = deliverSink(observed, f.ws, f.delivery.deliveryId, runtime);
      let mutation: Promise<Awaited<ReturnType<typeof sweepSinkEvents>>> | undefined;
      let committed = false;
      try {
        const pid = await reached(claimHeld.promise, delivering);
        mutation = (async () => {
          if (kind === 'member')
            await redactMember(t.db, f.ws, { memberId: f.subjectId, reason: 'Concurrent erasure' });
          else await t.db.tenant(f.ws, (tx) => rebuildOrganisations(tx));
          committed = true;
          return t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
        })();
        // Observe actual lock waiting or an incorrectly completed mutation,
        // rather than assuming a particular scheduler delay.
        await expect.poll(async () => committed || (await blockedBy(pid))).toBe(true);
        expect(committed).toBe(false);
        releaseClaim.release();
        const correction = (await mutation).find(
          (row) => row.action === (kind === 'member' ? 'redact' : 'dissolve'),
        );
        expect(correction).toBeDefined();
        await reached(vendorEntered.promise, delivering);
        releaseVendor.release();
        expect(await delivering).toMatchObject({ status: 'sent' });
        if (!correction) throw new Error('Missing downstream correction');
        expect(await deliverSink(t.db, f.ws, correction.deliveryId, runtime)).toMatchObject({
          status: 'sent',
        });
        expect(invoke).toHaveBeenCalledTimes(2);
      } finally {
        releaseClaim.release();
        releaseVendor.release();
        await Promise.allSettled([delivering, ...(mutation ? [mutation] : [])]);
      }
    },
  );

  it('cannot restore retained fields when erasure races the final audit read', async () => {
    const f = await fixture();
    const read = gate<number>(),
      release = gate();
    let finalizing = false,
      paused = false,
      swept = false;
    const observed: TenantDb = {
      ...t.db,
      tenant: (workspaceId, run) =>
        t.db.tenant(workspaceId, async (tx) => {
          if (!finalizing) return run(tx);
          const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          return run(
            afterAuditRead(tx, async () => {
              if (paused) return;
              paused = true;
              read.release(Number(pid.rows[0]?.pid));
              await release.promise;
            }),
          );
        }),
    };
    const delivering = deliverSink(observed, f.ws, f.delivery.deliveryId, {
      connectorFor,
      invoke: async () => {
        finalizing = true;
        return ok();
      },
    });
    let erasing: Promise<unknown> | undefined;
    try {
      const pid = await reached(read.promise, delivering);
      erasing = (async () => {
        await redactMember(t.db, f.ws, { memberId: f.subjectId, reason: 'Finalization race' });
        await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
        swept = true;
      })();
      await expect.poll(async () => swept || (await blockedBy(pid))).toBe(true);
      release.release();
      await Promise.all([delivering, erasing]);
      expect((await fields(f.ws)).every((row) => Object.keys(row.fields).length === 0)).toBe(true);
    } finally {
      release.release();
      await Promise.allSettled([delivering, ...(erasing ? [erasing] : [])]);
    }
  });

  it('does not restore a mixed snapshot after its erased account was split away', async () => {
    const f = await fixture();
    const mixed = await t.db.tenant(f.ws, async (tx) => {
      // Keep the original holder on its live account when the link is undone;
      // equal-size, zero-activity components otherwise break ties by random ID.
      await tx.insert(schema.activityEvents).values({
        connectionId: f.source,
        externalId: randomUUID(),
        identityId: f.member.id,
        type: 'message',
        occurredAt: new Date(),
      });
      const other = await seedIdentity(tx, f.source);
      const merged = await mergeMembers(tx, {
        memberId: f.member.memberId,
        otherMemberId: other.memberId,
        reason: 'Mistaken match before delivery',
      });
      expect(merged.memberId).toBe(f.member.memberId);
      await tx
        .update(schema.memberProfiles)
        .set({ attrs: { name: 'Name from the later erased account' } })
        .where(eq(schema.memberProfiles.memberId, f.member.memberId));
      return { other, linkId: merged.linkId as string };
    });
    const entered = gate(),
      release = gate();
    let captured: Record<string, unknown> | undefined;
    let cleanupId: string | undefined;
    // A sweep transaction can begin first and reach this sink after the claim.
    // Its cleanup row then has an earlier created_at than the rendered payload.
    const startSweep = gate(),
      sweepReady = gate();
    const sweep = t.db.tenant(f.ws, async (tx) => {
      await tx.execute(sql`select transaction_timestamp()`);
      sweepReady.release();
      await startSweep.promise;
      return sweepSinkEvents(tx);
    });
    await sweepReady.promise;
    const delivering = deliverSink(
      t.db,
      f.ws,
      f.delivery.deliveryId,
      {
        connectorFor,
        invoke: async () => {
          entered.release();
          await release.promise;
          return ok();
        },
      },
      {
        onProperties: (properties) => {
          captured = properties;
        },
      },
    );
    try {
      await reached(entered.promise, delivering);
      expect(JSON.stringify(captured)).toContain('Name from the later erased account');
      const erasedId = await t.db.tenant(f.ws, async (tx) => {
        await unmergeLink(tx, mixed.linkId, {
          by: { type: 'user', id: 'tester' },
          reason: 'Different people',
          allowPinned: true,
        });
        const [moved] = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, mixed.other.id));
        expect(moved?.memberId).not.toBe(f.member.memberId);
        return moved?.memberId as string;
      });
      await redactMember(t.db, f.ws, { memberId: erasedId, reason: 'Erase the split account' });
      startSweep.release();
      const swept = await sweep;
      cleanupId = swept.find(
        (row) => row.action === 'redact' && row.memberId === f.member.memberId,
      )?.deliveryId;
      expect(cleanupId).toBeDefined();
      expect((await fields(f.ws)).every((row) => Object.keys(row.fields).length === 0)).toBe(true);
    } finally {
      startSweep.release();
      release.release();
      await Promise.all([delivering, sweep]);
    }
    expect(await delivering).toMatchObject({ status: 'sent' });
    // The external call was already admitted; its local erased snapshot must stay cleared.
    expect((await fields(f.ws)).every((row) => Object.keys(row.fields).length === 0)).toBe(true);
    if (!cleanupId) throw new Error('Missing mixed-holder cleanup');
    const runtime = { connectorFor, invoke: async () => ok() };
    expect(await deliverSink(t.db, f.ws, cleanupId, runtime)).toMatchObject({ status: 'sent' });
    const rewriteId = await t.db.tenant(f.ws, async (tx) => {
      await tx
        .update(schema.memberProfiles)
        .set({ attrs: { name: 'Surviving account name' } })
        .where(eq(schema.memberProfiles.memberId, f.member.memberId));
      const [rewrite] = await tx
        .select({ id: schema.sinkDeliveries.id })
        .from(schema.sinkDeliveries)
        .where(sql`${schema.sinkDeliveries.memberId} = ${f.member.memberId}::uuid
          and ${schema.sinkDeliveries.action} = 'upsert'
          and ${schema.sinkDeliveries.status} = 'pending'`)
        .orderBy(schema.sinkDeliveries.sequence)
        .limit(1);
      return rewrite?.id;
    });
    if (!rewriteId) throw new Error('Missing live-holder rewrite');
    expect(await deliverSink(t.db, f.ws, rewriteId, runtime)).toMatchObject({ status: 'sent' });
    const retained = JSON.stringify(await fields(f.ws));
    expect(retained).toContain('Surviving account name');
    expect(retained).not.toContain('Name from the later erased account');
  });

  it('follows the erased survivor when a merged-away upsert finishes after the sweep', async () => {
    const f = await fixture();
    const entered = gate(),
      release = gate();
    const delivering = deliverSink(t.db, f.ws, f.delivery.deliveryId, {
      connectorFor,
      invoke: async () => {
        entered.release();
        await release.promise;
        return ok();
      },
    });
    try {
      await reached(entered.promise, delivering);
      const survivor = await t.db.tenant(f.ws, async (tx) => {
        const other = await seedIdentity(tx, f.source, {
          activity: 2,
          memberCreatedAt: new Date('2020-01-01T00:00:00Z'),
        });
        const merged = await mergeMembers(tx, {
          memberId: f.member.memberId,
          otherMemberId: other.memberId,
          reason: 'Same person during delivery',
        });
        expect(merged.memberId).toBe(other.memberId);
        return other.memberId;
      });
      await redactMember(t.db, f.ws, {
        memberId: survivor,
        reason: 'Erase survivor and old copies',
      });
      const swept = await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
      expect(
        swept.some((row) => row.action === 'redact' && row.memberId === f.member.memberId),
      ).toBe(true);
      expect((await fields(f.ws)).every((row) => Object.keys(row.fields).length === 0)).toBe(true);
    } finally {
      release.release();
      await delivering;
    }
    expect(await delivering).toMatchObject({ status: 'sent' });
    // No downstream redact has run yet: its local retention fence must already hold.
    expect((await fields(f.ws)).every((row) => Object.keys(row.fields).length === 0)).toBe(true);
  });
});
