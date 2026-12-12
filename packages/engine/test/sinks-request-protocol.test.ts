import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { claimSinkAttempt } from '../src/sinks/delivery.js';
import { recoverSinkDeliveries } from '../src/sinks/queries.js';
import { insertSinkDeliveries } from '../src/sinks/queue.js';
import { SINK_REFUSED_ERASURE_CREDENTIALS_ERROR } from '../src/sinks/shared.js';
import {
  backfillSink,
  backfillSinkPage,
  createSink,
  deliverSink,
  retrySinkDelivery,
  sendSinkTest,
  sendToSink,
  sinkCounts,
} from '../src/sinks.js';

describe.skipIf(databaseUrl() === null)('durable sink request protocol', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `protocol:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(protocol?: 0 | 1, kind: 'snowflake' | 'hubspot' = 'snowflake') {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(pieceMapping(kind), {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: `piece:${kind}`,
          config:
            kind === 'snowflake'
              ? { database: 'COMMUNITY', account: 'myorg-account1', warehouse: 'WH', role: 'OCMGR' }
              : {},
          ...(kind === 'snowflake' ? { credentials: { programmaticAccessToken: 'test-pat' } } : {}),
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Protocol check',
        mapping: kind,
        connectionId: connection.id,
      }),
    );
    const row = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('Missing member');
      const [delivery] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: sink.id,
          memberId: member.id,
          eventId: randomUUID(),
          action: 'upsert',
          ...(protocol === undefined ? {} : { requestProtocol: protocol }),
        })
        .returning();
      if (!delivery) throw new Error('Missing delivery');
      return delivery;
    });
    const read = async () => {
      const [current] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, row.id)),
      );
      if (!current) throw new Error('Missing persisted delivery');
      return current;
    };
    if (row.memberId === null) throw new Error('Missing member binding');
    return { ws, row, memberId: row.memberId, sink, connector, read };
  }

  async function oldClaim(f: Awaited<ReturnType<typeof fixture>>) {
    return t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({
          attempts: sql`${schema.sinkDeliveries.attempts} + 1`,
          leasedUntil: new Date(Date.now() + 60_000),
        })
        .where(eq(schema.sinkDeliveries.id, f.row.id))
        .returning({ id: schema.sinkDeliveries.id }),
    );
  }

  it.each([
    'lost submission',
    'refused poll',
    'unconfirmed timeout',
    'worker cancellation',
    'final attempt',
  ] as const)('keeps an accepted Snowflake write ahead of erasure after a %s', async (scenario) => {
    const f = await fixture(scenario === 'final attempt' ? 1 : 0);
    if (scenario === 'final attempt')
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ attempts: 5 })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      );
    let time = Date.now();
    let far = 'original';
    let finish: (() => void) | undefined;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      if (init?.method === 'GET') return new Response(null, { status: 401 });
      if (!finish) {
        finish = () => {
          far = 'upsert';
        };
        if (scenario === 'unconfirmed timeout')
          return Response.json({ sqlState: '57014' }, { status: 408 });
        if (scenario === 'refused poll')
          return Response.json(
            { code: '333334', statementHandle: '019c07a7-0000-df4f-0000-001000067872' },
            { status: 202 },
          );
        throw new Error('Response lost after acceptance');
      }
      far = 'redacted';
      return Response.json({ code: '090001' });
    });
    const runtime = {
      connectorFor: () => f.connector,
      now: () => new Date(time),
      snowflakeFetch: fetcher,
    };
    const cancelledAfterDispatch = async () => {
      finish = () => {
        far = 'upsert';
      };
      return { ok: false, error: 'cancelled', dispatched: true } as const;
    };
    expect(
      await deliverSink(t.db, f.ws, f.row.id, {
        ...runtime,
        ...(scenario === 'worker cancellation' ? { invoke: cancelledAfterDispatch } : {}),
      }),
    ).toMatchObject({
      status: 'retry_after',
    });
    const old = await f.read();
    expect(old).toMatchObject({
      status: 'pending',
      requestProtocol: scenario === 'final attempt' ? 1 : 2,
      attempts: scenario === 'final attempt' ? 6 : scenario === 'worker cancellation' ? 0 : 1,
    });
    expect(old.leasedUntil?.getTime()).toBeGreaterThan(time + 30_000);
    const [erase] = await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values({
          memberId: f.memberId,
          sinkId: f.sink.id,
          eventId: randomUUID(),
          action: 'redact',
        })
        .returning(),
    );
    if (!erase || !finish || !old.leasedUntil) throw new Error('Missing accepted statement');
    expect(await deliverSink(t.db, f.ws, erase.id, runtime)).toMatchObject({
      status: 'retry_after',
    });
    expect(far).toBe('original');
    finish();
    time = old.leasedUntil.getTime() + 1;
    expect(await deliverSink(t.db, f.ws, erase.id, runtime)).toMatchObject({ status: 'sent' });
    expect(far).toBe('redacted');
  });

  it('old writers default to legacy and an in-flight old claim can finish after upgrade', async () => {
    const f = await fixture();
    expect(f.row.requestProtocol).toBe(1);
    expect(await oldClaim(f)).toHaveLength(1);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'sent', leasedUntil: null })
        .where(eq(schema.sinkDeliveries.id, f.row.id)),
    );
    expect(await f.read()).toMatchObject({ requestProtocol: 1, attempts: 1, status: 'sent' });
  });

  it('an old worker winning a new unclaimed row pins legacy before invoking', async () => {
    const f = await fixture(0);
    expect(await oldClaim(f)).toHaveLength(1);
    expect(await f.read()).toMatchObject({ requestProtocol: 1, attempts: 1 });
    expect(
      await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, f.row.id, 0, new Date(), 60, 2)),
    ).toBe(false);
  });

  it('pins v2 atomically, survives a crash before POST, and fences old worker retries', async () => {
    const f = await fixture(0);
    const start = new Date(Date.now() - 120_000);
    expect(await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, f.row.id, 0, start, 60, 2))).toBe(
      true,
    );
    const crashed = await f.read();
    expect(crashed).toMatchObject({ requestProtocol: 2, attempts: 1 });
    // The original worker disappears before any HTTP. An old binary cannot
    // reinterpret the durable v2 row even when the lease has expired.
    expect(await oldClaim(f)).toHaveLength(0);
    expect(await f.read()).toEqual(crashed);
    expect(
      await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, f.row.id, 1, new Date(), 60, 2)),
    ).toBe(true);
    expect(await f.read()).toMatchObject({ requestProtocol: 2, attempts: 2 });
  });

  it('rolls back pin and lease together and keeps the capability transaction-local', async () => {
    const f = await fixture(0);
    await expect(
      t.db.tenant(f.ws, async (tx) => {
        expect(await claimSinkAttempt(tx, f.row.id, 0, new Date(), 60, 2)).toBe(true);
        throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash before commit');
    expect(await f.read()).toMatchObject({ requestProtocol: 0, attempts: 0, leasedUntil: null });
    expect(await oldClaim(f)).toHaveLength(1);
    expect(await f.read()).toMatchObject({ requestProtocol: 1, attempts: 1 });
  });

  it.each([1, 2] as const)(
    'manual requeue preserves pinned protocol %i despite attempts resetting to zero',
    async (protocol) => {
      const f = await fixture(protocol === 2 ? 0 : 1);
      await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, f.row.id, 0, new Date(), 60, protocol));
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ status: 'failed', leasedUntil: null })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      );
      await t.db.tenant(f.ws, (tx) => retrySinkDelivery(tx, f.row.id, { actor: { type: 'user' } }));
      expect(await f.read()).toMatchObject({
        requestProtocol: protocol,
        attempts: 0,
        status: 'pending',
      });
      if (protocol === 1) {
        await expect(
          t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, f.row.id, 0, new Date(), 60, 2)),
        ).rejects.toThrow();
        expect(await f.read()).toMatchObject({ requestProtocol: 1, attempts: 0 });
      } else {
        expect(await oldClaim(f)).toHaveLength(0);
        expect(
          await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, f.row.id, 0, new Date(), 60, 2)),
        ).toBe(true);
      }
    },
  );

  it('rejects out-of-claim protocol changes without blocking cleanup and attempt refunds', async () => {
    const f = await fixture(0);
    await expect(
      t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ requestProtocol: 2 })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      ),
    ).rejects.toThrow();
    await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, f.row.id, 0, new Date(), 60, 2));
    await expect(
      t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ requestProtocol: 1 })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      ),
    ).rejects.toThrow();
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({
          attempts: 0,
          leasedUntil: null,
          nextAttemptAt: new Date(),
          lastError: 'safe retry reason',
        })
        .where(eq(schema.sinkDeliveries.id, f.row.id)),
    );
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'skipped', leasedUntil: null })
        .where(eq(schema.sinkDeliveries.id, f.row.id)),
    );
    expect(await f.read()).toMatchObject({ requestProtocol: 2, attempts: 0, status: 'skipped' });
  });

  it('new event-selection rows explicitly start unclaimed rather than taking the legacy default', async () => {
    const f = await fixture();
    const [queued] = await t.db.tenant(f.ws, (tx) =>
      insertSinkDeliveries(tx, [
        {
          sinkId: f.sink.id,
          memberId: f.memberId,
          subjectId: f.memberId,
          subjectKind: 'member',
          action: 'upsert',
          eventId: randomUUID(),
        },
      ]),
    );
    expect(queued).toBeDefined();
    const [stored] = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, queued?.deliveryId ?? randomUUID())),
    );
    expect(stored?.requestProtocol).toBe(0);
  });

  it.each(['snowflake', 'hubspot'] as const)(
    'delivery pins %s before leaving the transaction for HTTP',
    async (kind) => {
      const f = await fixture(0, kind);
      const invoke = vi.fn(async () => {
        expect(await f.read()).toMatchObject({
          requestProtocol: kind === 'snowflake' ? 2 : 1,
          attempts: 1,
        });
        return {
          ok: true as const,
          result: { status: 200, body: { id: 'far-record' } },
          store: {},
        };
      });
      expect(
        await deliverSink(t.db, f.ws, f.row.id, { connectorFor: () => f.connector, invoke }),
      ).toMatchObject({ status: 'sent' });
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );

  it('backfill inserts new rows as unclaimed', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: f.memberId, attrs: { name: 'Synthetic' } });
      await backfillSink(tx, f.sink.id);
    });
    const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
    expect(page.enqueued).toBe(1);
    const [stored] = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, page.deliveries[0]?.id ?? randomUUID())),
    );
    expect(stored).toMatchObject({ requestProtocol: 0, attempts: 0 });
  });

  it('a one-person test creates and pins a fresh v2 row before HTTP', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'skipped' })
        .where(eq(schema.sinkDeliveries.id, f.row.id)),
    );
    const invoke = vi.fn(async () => {
      const rows = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
      expect(rows.find((row) => row.id !== f.row.id)).toMatchObject({
        requestProtocol: 2,
        attempts: 1,
      });
      return { ok: true as const, result: { status: 200, body: {} }, store: {} };
    });
    expect(
      await sendSinkTest(t.db, f.ws, f.sink.id, f.memberId, {
        connectorFor: () => f.connector,
        invoke,
      }),
    ).toMatchObject({ status: 'sent' });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each([1, 2] as const)(
    'selected sends start unclaimed and idempotent reuse preserves pinned protocol %i',
    async (protocol) => {
      const f = await fixture();
      const input = {
        sink: f.sink.id,
        member_ids: [f.memberId],
        confirm: true,
        idempotency_key: 'protocol-selected-send',
      };
      const actor = { type: 'user' as const, id: 'synthetic-admin' };
      const first = await t.db.tenant(f.ws, (tx) => sendToSink(tx, input, actor));
      expect(first.queued).toBe(1);
      const deliveryId = first.deliveryIds[0];
      if (!deliveryId) throw new Error('Missing selected delivery');
      const selected = async () =>
        (
          await t.db.tenant(f.ws, (tx) =>
            tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, deliveryId)),
          )
        )[0];
      expect(await selected()).toMatchObject({ requestProtocol: 0, attempts: 0 });
      if (protocol === 1) {
        // An old worker may win the claim during a rolling deployment.
        await t.db.tenant(f.ws, (tx) =>
          tx
            .update(schema.sinkDeliveries)
            .set({ attempts: 1, leasedUntil: new Date(Date.now() + 60_000) })
            .where(eq(schema.sinkDeliveries.id, deliveryId)),
        );
      } else {
        await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, deliveryId, 0, new Date(), 60, 2));
      }
      const pinned = await selected();
      expect(pinned).toMatchObject({ requestProtocol: protocol, attempts: 1 });
      const repeated = await t.db.tenant(f.ws, (tx) => sendToSink(tx, input, actor));
      expect(repeated).toMatchObject({ deliveryIds: first.deliveryIds, queued: 1, replayed: true });
      expect(await selected()).toEqual(pinned);
      expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries))).toHaveLength(
        2,
      );
    },
  );

  describe('a Snowflake refusal of an owed erasure', () => {
    const refusing = (status: number) => async () => ({
      ok: false as const,
      error: 'http' as const,
      httpStatus: status,
      snowflake: { stage: 'response' as const, operation: 'submit' as const, httpStatus: status },
    });
    const runtime = (f: { connector: Connector }, status: number) => ({
      connectorFor: () => f.connector,
      invoke: refusing(status) as never,
    });
    const asAction = (f: Awaited<ReturnType<typeof fixture>>, action: 'redact' | 'upsert') =>
      t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ action })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      );

    it.each([
      [401, SINK_REFUSED_ERASURE_CREDENTIALS_ERROR],
      [403, SINK_REFUSED_ERASURE_CREDENTIALS_ERROR],
      [
        422,
        expect.stringMatching(/^The vendor refused this erasure; .*Snowflake transport failed/),
      ],
    ])('keeps a redact pending after %s, with no attempt spent', async (status, lastError) => {
      const f = await fixture();
      await asAction(f, 'redact');
      const started = Date.now();
      expect(await deliverSink(t.db, f.ws, f.row.id, runtime(f, status))).toEqual({
        status: 'retry_after',
        seconds: 3600,
        sweepWakes: true,
      });
      const held = await f.read();
      expect(held).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null, lastError });
      expect(held.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(started + 3_590_000);
      // Visible as held in the ops read, unlike an ordinary retry below.
      const counted = (await t.db.tenant(f.ws, (tx) => sinkCounts(tx))).heldForReconnect;
      expect(counted).toMatchObject({ total: 1, erasures: 1 });
      expect(counted.oldestSeconds).toBeGreaterThanOrEqual(0);
      await expect(
        t.db.tenant(f.ws, (tx) => retrySinkDelivery(tx, f.row.id, { actor: { type: 'user' } })),
      ).rejects.toThrow(/still queued|only a failed/);
      const [connection] = await t.db.tenant(f.ws, (tx) =>
        tx.select({ status: schema.connections.status }).from(schema.connections),
      );
      // A pasted token has no OAuth completion to bring needs_reauth back.
      expect(connection?.status).toBe('active');
      // The replaced token works at the next attempt.
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ nextAttemptAt: null })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      );
      const invoke = vi.fn(async () => ({
        ok: true as const,
        result: { valid: true, status: 200, body: { success: true } },
        store: {},
      }));
      expect(
        await deliverSink(t.db, f.ws, f.row.id, {
          connectorFor: () => f.connector,
          invoke: invoke as never,
        }),
      ).toMatchObject({ status: 'sent' });
      expect(invoke).toHaveBeenCalledOnce();
      expect(await f.read()).toMatchObject({ status: 'sent', attempts: 1 });
    });

    it('does not count an erasure on an ordinary retry as held', async () => {
      const f = await fixture();
      await asAction(f, 'redact');
      expect(
        await deliverSink(t.db, f.ws, f.row.id, {
          connectorFor: () => f.connector,
          invoke: refusing(503) as never,
        }),
      ).toMatchObject({ status: 'retry_after' });
      expect(await f.read()).toMatchObject({
        status: 'pending',
        attempts: 1,
        lastError: expect.stringContaining('Snowflake transport failed'),
      });
      const counts = await t.db.tenant(f.ws, (tx) => sinkCounts(tx));
      expect(counts.pending).toBe(1);
      expect(counts.heldForReconnect).toMatchObject({ total: 0, erasures: 0 });
    });

    it('holds a dissolve the same way', async () => {
      const f = await fixture();
      const row = await t.db.tenant(f.ws, async (tx) => {
        await tx
          .update(schema.connections)
          .set({
            config: sql`${schema.connections.config} || '{"organisations_table":"ORGS"}'::jsonb`,
          })
          .where(eq(schema.connections.id, f.sink.connectionId));
        const sink = await createSink(tx, {
          name: 'Companies',
          mapping: 'snowflake-organisations',
          connectionId: f.sink.connectionId,
        });
        await tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, sink.id));
        const [organisation] = await tx
          .insert(schema.organisations)
          .values({
            key: 'domain:acme.test',
            kind: 'email_domain',
            name: 'Acme',
            domain: 'acme.test',
          })
          .returning();
        const [delivery] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: sink.id,
            eventId: randomUUID(),
            subjectKind: 'organisation',
            organisationId: organisation?.id,
            action: 'dissolve',
          })
          .returning();
        if (!delivery) throw new Error('Missing delivery');
        return delivery;
      });
      await expect(deliverSink(t.db, f.ws, row.id, runtime(f, 401))).resolves.toMatchObject({
        status: 'retry_after',
      });
      const [held] = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, row.id)),
      );
      expect(held).toMatchObject({
        status: 'pending',
        attempts: 0,
        lastError: SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
      });
    });

    it('leaves an upsert skipped, for sink backfill to recover', async () => {
      const f = await fixture();
      await asAction(f, 'upsert');
      await t.db.tenant(f.ws, (tx) =>
        tx.insert(schema.memberProfiles).values({ memberId: f.memberId, attrs: { name: 'Ada' } }),
      );
      expect(await deliverSink(t.db, f.ws, f.row.id, runtime(f, 401))).toMatchObject({
        status: 'skipped',
      });
      expect(await f.read()).toMatchObject({ status: 'skipped', attempts: 1 });
    });

    it('the sweep restores only the erasures earlier releases skipped on a Snowflake refusal', async () => {
      const f = await fixture();
      await asAction(f, 'redact');
      const skip = (lastError: string, action: 'redact' | 'upsert' = 'redact') =>
        t.db.tenant(f.ws, (tx) =>
          tx
            .update(schema.sinkDeliveries)
            .set({ status: 'skipped', attempts: 1, lastError, action })
            .where(eq(schema.sinkDeliveries.id, f.row.id)),
        );
      const sweep = () => t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx));
      for (const reason of [
        'Snowflake transport failed: {"stage":"response","httpStatus":401}',
        '403: permission denied',
        '422: invalid field value',
      ]) {
        await skip(reason);
        await sweep();
        expect(await f.read()).toMatchObject({ status: 'pending', attempts: 1 });
      }
      await skip('401: credentials rejected', 'upsert');
      await sweep();
      expect(await f.read()).toMatchObject({ status: 'skipped' });
      await skip('the sink was switched off');
      await sweep();
      expect(await f.read()).toMatchObject({ status: 'skipped' });
    });

    it('restores another vendor’s permission skip, and leaves its other refusals final', async () => {
      const f = await fixture(undefined, 'hubspot');
      const skip = (lastError: string) =>
        t.db.tenant(f.ws, (tx) =>
          tx
            .update(schema.sinkDeliveries)
            .set({ status: 'skipped', attempts: 1, lastError, action: 'redact' })
            .where(eq(schema.sinkDeliveries.id, f.row.id)),
        );
      for (const final of [
        '404: record or property not found',
        '422: invalid field value',
        '409 [CONFLICT]: record conflict',
        'Snowflake transport failed: {"httpStatus":422}',
      ]) {
        await skip(final);
        await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx));
        expect(await f.read()).toMatchObject({ status: 'skipped', lastError: final });
      }
      for (const held of [
        '401: credentials rejected',
        '403 [MISSING_SCOPES]: permission denied',
        '400 [INSUFFICIENT_ACCESS_OR_READONLY]: invalid request or property',
      ]) {
        await skip(held);
        await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx));
        expect(await f.read()).toMatchObject({ status: 'pending', attempts: 1 });
      }
    });
  });

  it('a claim cannot read or mutate another tenant delivery', async () => {
    const f = await fixture(0);
    const other = await seedWorkspace(t.system);
    expect(
      await t.db.tenant(other, (tx) => claimSinkAttempt(tx, f.row.id, 0, new Date(), 60, 2)),
    ).toBe(false);
    expect(await f.read()).toMatchObject({ requestProtocol: 0, attempts: 0 });
  });
});
