import { randomBytes, randomUUID } from 'node:crypto';
import { OAuthClientError } from '@ocmgr/connector-oauth';
import type { Connector, OAuth2Auth } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  connectionActivated,
  connectionNeedsReauth,
  HELD_UNTIL_ACTIVE,
} from '../src/connection-activation.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { STOPPED_DELIVERY } from '../src/constants.js';
import { readCredentials, setCredentials } from '../src/credentials.js';
import { pendingInbound, recordInbound } from '../src/inbound.js';
import { resolveConnectionCredentials } from '../src/oauth.js';
import {
  holdForReconnect,
  ROUTING_RECONNECT_ERROR,
  releasedDeliveries,
  releaseHeldRoutes,
} from '../src/routing/reconnect-hold.js';
import {
  createSink,
  deliverSink,
  getSink,
  MAX_SINK_WAIT_SECONDS,
  recoverSinkDeliveries,
  retrySinkDelivery,
  SINK_APP_CREDENTIALS_ERROR,
  SINK_RECONNECT_ERROR,
  SINK_UNVERIFIED_ERROR,
  type SinkRuntime,
  sinkCounts,
  updateSink,
  verifySink,
} from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';
import { withProperties } from './hubspot-properties.js';

const { tokenRequest } = vi.hoisted(() => ({ tokenRequest: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: tokenRequest,
}));
const response = (status = 200) => ({
  ok: true as const,
  store: {},
  result: {
    status,
    body: withProperties('hubspot', {
      name: 'ocmgr_member_id',
      type: 'string',
      hasUniqueValue: true,
    }),
  },
});

describe.skipIf(databaseUrl() === null)('sink verification connection snapshots', () => {
  let t: TestDatabase;
  const connector = createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
  const runtime: SinkRuntime = { connectorFor: () => connector, invoke: async () => response() };
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sinks:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: {},
          credentials: { access_token: 'original' },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'test',
        mapping: 'hubspot',
        connectionId: connection.id,
      }),
    );
    return { ws, connection, sink };
  }
  const row = (ws: string, id: string) =>
    t.db.tenant(ws, async (tx) => {
      const [found] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, id));
      if (!found) throw new Error('missing fixture connection');
      return found;
    });
  async function delivery(ws: string, sinkId: string, action: 'upsert' | 'redact' = 'upsert') {
    return t.db.tenant(ws, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing fixture member');
      const [d] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId,
          eventId: randomUUID(),
          memberId: member.id,
          action,
        })
        .returning();
      if (!d) throw new Error('missing fixture delivery');
      return d;
    });
  }
  it.each([
    { status: 200, change: 'credentials' },
    { status: 403, change: 'credentials' },
    { status: 200, change: 'config' },
    { status: 403, change: 'config' },
  ])(
    'does not apply a stale $status result after $change replacement and re-verification',
    async ({ status, change }) => {
      const { ws, connection, sink } = await fixture();
      const replacementAt = new Date(0);
      await expect(
        verifySink(t.db, ws, sink.id, {
          ...runtime,
          invoke: async () => {
            await t.db.tenant(ws, async (tx) => {
              if (change === 'credentials')
                await setCredentials(tx, connection.id, { access_token: 'replacement' });
              else
                await updateConnection(tx, {
                  connectionId: connection.id,
                  config: { enabled: false },
                  connectorFor: () => connector,
                });
              await tx
                .update(schema.sinks)
                .set({ verifiedAt: replacementAt, lastError: 'replacement-result' })
                .where(eq(schema.sinks.id, sink.id));
            });
            return response(status);
          },
        }),
      ).rejects.toThrow('changed during verification');
      const after = await t.db.tenant(ws, (tx) => getSink(tx, sink.id));
      expect(after.verifiedAt).toBe(replacementAt.toISOString());
      expect(after.lastError).toBe('replacement-result');
    },
  );
  it.each(['credentials', 'clear', 'config'] as const)(
    'invalidates %s replacement and defers queued writes without losing them',
    async (change) => {
      const { ws, connection, sink } = await fixture();
      await verifySink(t.db, ws, sink.id, runtime);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      const d = await delivery(ws, sink.id);
      await t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          connectorFor: () => connector,
          config: change === 'config' ? { enabled: false } : {},
          ...(change === 'credentials'
            ? { credentials: { access_token: 'replacement' } }
            : change === 'clear'
              ? { credentials: { access_token: null } }
              : {}),
        }),
      );
      expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
      await expect(
        t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true })),
      ).rejects.toThrow('not been verified');
      const invoke = vi.fn(async () => response());
      expect((await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).status).toBe('noop');
      expect(invoke).not.toHaveBeenCalled();
      const [saved] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
      );
      expect(saved).toMatchObject({ status: 'pending', attempts: 0 });
      // Erasure is still owed even while a sink awaits re-verification.
      const erase = await delivery(ws, sink.id, 'redact');
      expect((await deliverSink(t.db, ws, erase.id, { ...runtime, invoke })).status).toBe('sent');
      await verifySink(t.db, ws, sink.id, runtime);
      expect(
        (
          await deliverSink(t.db, ws, d.id, {
            ...runtime,
            invoke,
            now: () => new Date(Date.now() + 61_000),
          })
        ).status,
      ).toBe('sent');
    },
  );
  it.each([0, 5])(
    'refunds replacement credential races after a verified delivery claim at attempt %i',
    async (attempts) => {
      const { ws, connection, sink } = await fixture();
      await verifySink(t.db, ws, sink.id, runtime);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      const d = await delivery(ws, sink.id);
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ attempts })
          .where(eq(schema.sinkDeliveries.id, d.id)),
      );
      let replaced = false;
      const db = {
        ...t.db,
        tenant: async (workspace, fn) => {
          const value = await t.db.tenant(workspace, fn);
          if (!replaced && value && typeof value === 'object' && 'loaded' in value) {
            replaced = true;
            await t.db.tenant(ws, (tx) =>
              setCredentials(tx, connection.id, { access_token: 'replacement' }),
            );
          }
          return value;
        },
      } as TenantDb;
      const invoke = vi.fn(async () => response());
      expect((await deliverSink(db, ws, d.id, { ...runtime, invoke })).status).toBe('noop');
      expect(replaced).toBe(true);
      expect(invoke).not.toHaveBeenCalled();
      const [saved] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
      );
      expect(saved).toMatchObject({ status: 'pending', attempts, leasedUntil: null });
    },
  );
  it.each(['redact', 'upsert'] as const)(
    'refunds a %s configuration conflict at the last vendor attempt',
    async (action) => {
      const { ws, connection, sink } = await fixture();
      await verifySink(t.db, ws, sink.id, runtime);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      const d = await delivery(ws, sink.id, action);
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ attempts: 5 })
          .where(eq(schema.sinkDeliveries.id, d.id)),
      );
      let replaced = false;
      const db = {
        ...t.db,
        tenant: async (workspace, fn) => {
          const value = await t.db.tenant(workspace, fn);
          if (!replaced && value && typeof value === 'object' && 'loaded' in value) {
            replaced = true;
            await t.db.tenant(ws, (tx) =>
              updateConnection(tx, {
                connectionId: connection.id,
                config: { enabled: false },
                connectorFor: () => connector,
              }),
            );
            // Ordinary writes can meet the same conflict when the replacement
            // has already been verified; cleanup needs no verification at all.
            if (action === 'upsert') await verifySink(t.db, ws, sink.id, runtime);
          }
          return value;
        },
      } as TenantDb;
      const invoke = vi.fn(async () => response());
      const now = new Date();
      expect((await deliverSink(db, ws, d.id, { ...runtime, invoke, now: () => now })).status).toBe(
        'noop',
      );
      expect(replaced).toBe(true);
      expect(invoke).not.toHaveBeenCalled();
      const [saved] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
      );
      expect(saved).toMatchObject({
        status: 'pending',
        attempts: 5,
        leasedUntil: null,
        nextAttemptAt: new Date(now.getTime() + 60_000),
      });
      expect(saved?.lastError).toContain('changed');
      expect(saved?.lastError).not.toBe(SINK_APP_CREDENTIALS_ERROR);
      expect(
        (
          await deliverSink(t.db, ws, d.id, {
            ...runtime,
            invoke,
            now: () => new Date(now.getTime() + 61_000),
          })
        ).status,
      ).toBe('sent');
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );
  it('preserves verification for unchanged patches and automatic OAuth refresh', async () => {
    const { ws, connection, sink } = await fixture();
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, {
        access_token: 'original',
        refresh_token: 'refresh',
        clientId: 'client',
        clientSecret: 'secret',
        expires_at: '2020-01-01T00:00:00Z',
      }),
    );
    // Verify via a static adapter; the refresh below drives the real token client.
    const staticConnector = {
      ...connector,
      setup: { ...connector.setup, auth: undefined },
    } as unknown as Connector;
    await verifySink(t.db, ws, sink.id, { ...runtime, connectorFor: () => staticConnector });
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: {},
        credentials: { access_token: 'original' },
        connectorFor: () => connector,
      }),
    );
    const before = (await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt;
    expect(before).toBeDefined();
    // The connection's own verification is retained too: a refresh on the same
    // account is not a new key and must not mark a working connection unverified.
    const verifiedAt = new Date(Date.now() - 3_600_000);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastVerifyAt: verifiedAt, lastVerifyOk: true })
        .where(eq(schema.connections.id, connection.id)),
    );
    const auth: OAuth2Auth = {
      kind: 'oauth2',
      authorizeUrl: 'https://provider.example/authorize',
      tokenUrl: 'https://provider.example/token',
      scopes: [],
      refresh: 'standard',
      pkce: 'none',
      tokenAuth: 'body',
    };
    const refreshConnector = { ...connector, setup: { ...connector.setup, auth } };
    tokenRequest.mockResolvedValueOnce(
      Response.json({ access_token: 'refreshed', expires_in: 3600 }),
    );
    await resolveConnectionCredentials(
      (fn) => t.db.tenant(ws, fn),
      await row(ws, connection.id),
      () => refreshConnector,
    );
    expect((await t.db.tenant(ws, (tx) => readCredentials(tx, connection.id))).access_token).toBe(
      'refreshed',
    );
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBe(before);
    expect(await row(ws, connection.id)).toMatchObject({
      lastVerifyAt: verifiedAt,
      lastVerifyOk: true,
    });
  });
  it('commits an account-changing refresh but refuses the pending ordinary delivery', async () => {
    const { ws, connection, sink } = await fixture();
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, {
        access_token: 'original',
        refresh_token: 'refresh',
        clientId: 'client',
        clientSecret: 'secret',
        expires_at: '2020-01-01T00:00:00Z',
        instance_url: 'https://old.my.salesforce.com',
      }),
    );
    const staticConnector = {
      ...connector,
      setup: { ...connector.setup, auth: undefined },
    } as unknown as Connector;
    await verifySink(t.db, ws, sink.id, { ...runtime, connectorFor: () => staticConnector });
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastVerifyAt: new Date(), lastVerifyOk: true })
        .where(eq(schema.connections.id, connection.id)),
    );
    const d = await delivery(ws, sink.id);
    const auth: OAuth2Auth = {
      kind: 'oauth2',
      authorizeUrl: 'https://login.salesforce.com/authorize',
      tokenUrl: 'https://login.salesforce.com/token',
      scopes: [],
      refresh: 'standard',
      pkce: 'none',
      tokenAuth: 'body',
    };
    tokenRequest.mockResolvedValueOnce(
      Response.json({
        access_token: 'refreshed',
        expires_in: 3600,
        instance_url: 'https://new.my.salesforce.com',
      }),
    );
    const invoke = vi.fn(async () => response());
    const outcome = await deliverSink(t.db, ws, d.id, {
      ...runtime,
      invoke,
      connectorFor: () => ({ ...connector, setup: { ...connector.setup, auth } }),
    });
    expect(outcome.status).toBe('noop');
    expect(invoke).not.toHaveBeenCalled();
    expect(await t.db.tenant(ws, (tx) => readCredentials(tx, connection.id))).toMatchObject({
      access_token: 'refreshed',
      instance_url: 'https://new.my.salesforce.com',
    });
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
    // Another instance is another endpoint: the connection is checked again too.
    expect(await row(ws, connection.id)).toMatchObject({ lastVerifyAt: null, lastVerifyOk: null });
  });

  it('holds writes behind an unverified sink until verify releases them', async () => {
    // Writes behind an unverified sink stay held until verification releases
    // them. Retrying them would fill recovery batches ahead of healthy sinks'
    // writes and erasures.
    const { ws, connection, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const d = await delivery(ws, sink.id);
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, { access_token: 'replacement' }),
    );
    const invoke = vi.fn(async () => response());
    const saved = async () => {
      const [found] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
      );
      if (!found) throw new Error('missing delivery');
      return found;
    };
    expect(await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).toEqual({
      status: 'noop',
      reason: 'waiting for sink verify',
    });
    expect(await saved()).toMatchObject({
      status: 'pending',
      attempts: 0,
      lastError: SINK_UNVERIFIED_ERROR,
    });
    // A stray job stops rather than re-queueing itself far into the future.
    expect(await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).toEqual({
      status: 'noop',
      reason: 'held until released',
    });
    const dayLater = new Date(Date.now() + 86_400_000);
    expect(
      (await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, dayLater))).map((r) => r.id),
    ).not.toContain(d.id);
    await verifySink(t.db, ws, sink.id, runtime);
    expect(await saved()).toMatchObject({ nextAttemptAt: null, lastError: null });
    expect(
      (await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, dayLater))).map((r) => r.id),
    ).toContain(d.id);
    expect((await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).status).toBe('sent');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps an unverified sink’s held backlog out of the recovery batch (L3)', async () => {
    const { ws, connection, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const held: { id: string }[] = [];
    for (let i = 0; i < 210; i++) held.push(await delivery(ws, sink.id));
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, { access_token: 'replacement' }),
    );
    for (const d of held) await deliverSink(t.db, ws, d.id, runtime);
    // Another sink, healthy, whose delivery was lost before it was enqueued.
    const other = await t.db.tenant(ws, (tx) =>
      createSink(tx, { name: 'healthy', mapping: 'hubspot', connectionId: connection.id }),
    );
    const healthy = await delivery(ws, other.id);
    const later = new Date(Date.now() + 2 * 3_600_000);
    const due = await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, later));
    expect(due.map((r) => r.id)).toContain(healthy.id);
    expect(due.map((r) => r.id).filter((id) => held.some((d) => d.id === id))).toEqual([]);
  }, 300_000);

  it('dissolves an organisation at the far side while the sink awaits re-verification', async () => {
    // Like a redact, a dissolve is owed downstream: a Company record that
    // still claims a community that is gone is a wrong answer somebody acts on.
    const { ws, connection } = await fixture();
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'companies',
        mapping: 'hubspot-companies',
        connectionId: connection.id,
      }),
    );
    const companyKey = async () => ({
      ...response(),
      result: {
        status: 200,
        body: withProperties('hubspot-companies', {
          name: 'ocmgr_organisation_id',
          type: 'string',
          hasUniqueValue: true,
        }),
      },
    });
    await verifySink(t.db, ws, sink.id, { ...runtime, invoke: companyKey });
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const d = await t.db.tenant(ws, async (tx) => {
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:dissolved.example', kind: 'email_domain', name: 'Dissolved' })
        .returning();
      if (!organisation) throw new Error('missing organisation');
      const [row] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: sink.id,
          eventId: randomUUID(),
          subjectKind: 'organisation',
          organisationId: organisation.id,
          action: 'dissolve',
        })
        .returning();
      if (!row) throw new Error('missing delivery');
      return row;
    });
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, { access_token: 'replacement' }),
    );
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
    const invoke = vi.fn(async () => response());
    expect((await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).status).toBe('sent');
    expect(invoke).toHaveBeenCalled();
  });

  it('replaces a credential record the vault can no longer open, and invalidates its sinks', async () => {
    // Replacing credentials is how an operator recovers from a retired key or
    // corrupt ciphertext. Comparing old and new must not need the old to decrypt.
    const { ws, connection, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    await t.superuser.query(
      `update connections set credentials_enc = credentials_enc || '\\x00'::bytea where id = $1`,
      [connection.id],
    );
    await expect(t.db.tenant(ws, (tx) => readCredentials(tx, connection.id))).rejects.toThrow();
    await t.db.tenant(ws, (tx) => setCredentials(tx, connection.id, { access_token: 'recovered' }));
    expect(await t.db.tenant(ws, (tx) => readCredentials(tx, connection.id))).toEqual({
      access_token: 'recovered',
    });
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
  });

  it.each(['needs_reauth', 'disconnected'] as const)(
    'holds every delivery while the connection is %s, erasures included, and sends them on reconnect',
    async (status) => {
      // A queued redact must wait for reauthorisation without spending its six
      // attempts on a token that cannot work: erasure is still owed downstream
      // (ADR 0016).
      const { ws, connection, sink } = await fixture();
      await verifySink(t.db, ws, sink.id, runtime);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      const upsert = await delivery(ws, sink.id);
      const redact = await delivery(ws, sink.id, 'redact');
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status })
          .where(eq(schema.connections.id, connection.id)),
      );
      const invoke = vi.fn(async () => response());
      const row = async (id: string) =>
        (
          await t.db.tenant(ws, (tx) =>
            tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
          )
        )[0];
      for (const d of [upsert, redact]) {
        for (let i = 0; i < 3; i++) await deliverSink(t.db, ws, d.id, { ...runtime, invoke });
        expect(await row(d.id)).toMatchObject({
          status: 'pending',
          attempts: 0,
          lastError: SINK_RECONNECT_ERROR,
        });
      }
      expect(invoke).not.toHaveBeenCalled();
      // And it shows where an operator looks (`get_ops_status`, `jobs
      // status`, `GET /v1/ops`): two held, one of them an erasure.
      const held = (await t.db.tenant(ws, (tx) => sinkCounts(tx))).heldForReconnect;
      expect(held).toMatchObject({ total: 2, erasures: 1 });
      expect(held.oldestSeconds).toBeGreaterThanOrEqual(0);
      const later = new Date(Date.now() + 86_400_000);
      expect(
        (await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, later))).map((r) => r.id),
      ).toEqual([]);
      // Reconnecting, by whichever path, releases them.
      await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, connection.id));
        await connectionActivated(tx, connection.id);
      });
      for (const d of [upsert, redact])
        expect((await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).status).toBe('sent');
    },
  );

  /**
   * A second write behind a held first write must share its hold and release.
   * Scheduling against the first's year-9999 sentinel would leave a waiting
   * singleton job that swallows re-queues after release. The second write
   * must be released with the first and sent after it.
   */
  it.each(['needs_reauth', 'unverified'] as const)(
    'holds a later write behind a held one for the same member (%s), and sends both in order on release',
    async (stop) => {
      const { ws, connection, sink } = await fixture();
      await verifySink(t.db, ws, sink.id, runtime);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      const [first, second, member] = await t.db.tenant(ws, async (tx) => {
        const [m] = await tx.insert(schema.members).values({}).returning();
        const rows = await tx
          .insert(schema.sinkDeliveries)
          .values(
            (['upsert', 'merge'] as const).map((action) => ({
              sinkId: sink.id,
              eventId: randomUUID(),
              memberId: m?.id as string,
              action,
            })),
          )
          .returning();
        return [rows[0], rows[1], m?.id as string] as const;
      });
      if (first === undefined || second === undefined) throw new Error('missing deliveries');
      if (stop === 'needs_reauth')
        await t.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ status: 'needs_reauth' })
            .where(eq(schema.connections.id, connection.id)),
        );
      else
        await t.db.tenant(ws, (tx) =>
          tx.update(schema.sinks).set({ verifiedAt: null }).where(eq(schema.sinks.id, sink.id)),
        );
      const invoke = vi.fn(async () => response());
      const enqueue = vi.fn(async () => 'job');
      const ctx = {
        jobId: 'job',
        jobName: 'sync.deliver',
        db: t.db,
        now: () => new Date(),
        log: vi.fn(),
        enqueue,
      };
      const job = sinkJobs({ ...runtime, invoke }).deliver;
      const run = (id: string) =>
        job.run(
          { workspaceId: ws, deliveryId: id, sinkId: sink.id, subjectId: member },
          ctx as never,
        );
      const row = async (id: string) =>
        (
          await t.db.tenant(ws, (tx) =>
            tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
          )
        )[0];
      const reason = stop === 'needs_reauth' ? SINK_RECONNECT_ERROR : SINK_UNVERIFIED_ERROR;
      await run(first.id);
      await run(second.id);
      for (const d of [first, second])
        expect(await row(d.id)).toMatchObject({
          status: 'pending',
          attempts: 0,
          lastError: reason,
          nextAttemptAt: HELD_UNTIL_ACTIVE,
        });
      expect(invoke).not.toHaveBeenCalled();

      if (stop === 'needs_reauth')
        await t.db.tenant(ws, async (tx) => {
          await tx
            .update(schema.connections)
            .set({ status: 'active' })
            .where(eq(schema.connections.id, connection.id));
          await connectionActivated(tx, connection.id);
        });
      else await verifySink(t.db, ws, sink.id, runtime);
      const recover = async () =>
        (
          await t.db.tenant(ws, (tx) =>
            recoverSinkDeliveries(tx, 200, new Date(Date.now() + 3_600_000)),
          )
        ).map((r) => r.id);
      // Both are due again, but recovery selects only the subject head.
      // Even an existing follower job must not overtake that head.
      expect(await recover()).toEqual([first.id]);
      await run(second.id);
      expect(invoke).not.toHaveBeenCalled();
      expect(await row(second.id)).toMatchObject({ status: 'pending', attempts: 0 });
      await run(first.id);
      expect(await row(first.id)).toMatchObject({ status: 'sent' });
      expect(await row(second.id)).toMatchObject({ status: 'pending', attempts: 0 });
      // Once the head settles, the next sweep must recover and deliver the
      // follower without relying on its earlier job having survived the hold.
      const followers = await recover();
      expect(followers).toEqual([second.id]);
      for (const id of followers) await run(id);
      expect(await row(second.id)).toMatchObject({ status: 'sent' });
      expect(await recover()).toEqual([]);
      const sentAt = async (id: string) => (await row(id))?.sentAt?.getTime() ?? Number.NaN;
      expect(await sentAt(first.id)).toBeLessThanOrEqual(await sentAt(second.id));
      // No job was ever scheduled more than an hour out.
      for (const call of enqueue.mock.calls as unknown as [
        unknown,
        unknown,
        { startAfter?: number }?,
      ][])
        expect(call[2]?.startAfter ?? 0).toBeLessThanOrEqual(MAX_SINK_WAIT_SECONDS);
      expect(MAX_SINK_WAIT_SECONDS).toBe(3600);
    },
  );

  /**
   * The held-behind branch must re-read the cause under a share lock before
   * holding. Otherwise a concurrent reconnect or verify could release rows
   * before this hold is visible, leaving it and later writes stuck. Clearing
   * the cause without running the release reproduces that window: the
   * release has already happened and did not see this row.
   */
  it.each(['needs_reauth', 'unverified'] as const)(
    'does not hold behind a held row once the cause (%s) has cleared, and the sweep frees the row ahead',
    async (stop) => {
      const { ws, connection, sink } = await fixture();
      await verifySink(t.db, ws, sink.id, runtime);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      const [first, second] = await t.db.tenant(ws, async (tx) => {
        const [m] = await tx.insert(schema.members).values({}).returning();
        return tx
          .insert(schema.sinkDeliveries)
          .values(
            (['upsert', 'merge'] as const).map((action) => ({
              sinkId: sink.id,
              eventId: randomUUID(),
              memberId: m?.id as string,
              action,
            })),
          )
          .returning();
      });
      if (first === undefined || second === undefined) throw new Error('missing deliveries');
      const setStop = (on: boolean) =>
        t.db.tenant(ws, (tx) =>
          stop === 'needs_reauth'
            ? tx
                .update(schema.connections)
                .set({ status: on ? 'needs_reauth' : 'active' })
                .where(eq(schema.connections.id, connection.id))
            : tx
                .update(schema.sinks)
                .set({ verifiedAt: on ? null : new Date() })
                .where(eq(schema.sinks.id, sink.id)),
        );
      const invoke = vi.fn(async () => response());
      const read = async (id: string) =>
        (
          await t.db.tenant(ws, (tx) =>
            tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
          )
        )[0];
      await setStop(true);
      await deliverSink(t.db, ws, first.id, { ...runtime, invoke });
      expect((await read(first.id))?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
      // The release has happened and did not see the second row.
      await setStop(false);
      const outcome = await deliverSink(t.db, ws, second.id, { ...runtime, invoke });
      expect(outcome.status).toBe('retry_after');
      expect((await read(second.id))?.nextAttemptAt).not.toEqual(HELD_UNTIL_ACTIVE);
      // The backstop: the row ahead, held for a cause that has cleared, is due.
      const due = await t.db.tenant(ws, (tx) =>
        recoverSinkDeliveries(tx, 200, new Date(Date.now() + 3_600_000)),
      );
      expect(due.map((r) => r.id)).toContain(first.id);
      expect(await read(first.id)).toMatchObject({ nextAttemptAt: null, lastError: null });
      for (const d of [first, second])
        expect((await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).status).toBe('sent');
    },
  );

  it('frees only holds whose cause has cleared, on the recovery sweep', async () => {
    const { ws, connection, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    const rows = await t.db.tenant(ws, async (tx) => {
      const made = [];
      for (const reason of [SINK_RECONNECT_ERROR, SINK_UNVERIFIED_ERROR]) {
        const [m] = await tx.insert(schema.members).values({}).returning();
        const [d] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: sink.id,
            eventId: randomUUID(),
            memberId: m?.id as string,
            action: 'redact',
            lastError: reason,
            nextAttemptAt: HELD_UNTIL_ACTIVE,
          })
          .returning();
        made.push(d?.id as string);
      }
      return made;
    });
    const [reconnect, verify] = rows as [string, string];
    const recover = () =>
      t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, new Date(Date.now() + 3_600_000)));
    const held = async (id: string) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
        )
      )[0]?.nextAttemptAt?.getTime() === HELD_UNTIL_ACTIVE.getTime();
    // Still stopped and still unverified: both stay held.
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ status: 'needs_reauth' })
        .where(eq(schema.connections.id, connection.id));
      await tx.update(schema.sinks).set({ verifiedAt: null }).where(eq(schema.sinks.id, sink.id));
    });
    await recover();
    expect([await held(reconnect), await held(verify)]).toEqual([true, true]);
    // The connection is active again (by a path that released nothing).
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'active' })
        .where(eq(schema.connections.id, connection.id)),
    );
    await recover();
    expect([await held(reconnect), await held(verify)]).toEqual([false, true]);
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, sink.id)),
    );
    await recover();
    expect(await held(verify)).toBe(false);
  });

  it('sends a held erasure on reconnect, the upsert queued before it superseded', async () => {
    const { ws, connection, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const [upsert, redact] = await t.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning();
      return tx
        .insert(schema.sinkDeliveries)
        .values(
          (['upsert', 'redact'] as const).map((action) => ({
            sinkId: sink.id,
            eventId: randomUUID(),
            memberId: m?.id as string,
            action,
          })),
        )
        .returning();
    });
    if (upsert === undefined || redact === undefined) throw new Error('missing deliveries');
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'needs_reauth' })
        .where(eq(schema.connections.id, connection.id)),
    );
    const invoke = vi.fn(async () => response());
    for (const d of [upsert, redact]) await deliverSink(t.db, ws, d.id, { ...runtime, invoke });
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ status: 'active' })
        .where(eq(schema.connections.id, connection.id));
      await connectionActivated(tx, connection.id);
    });
    expect((await deliverSink(t.db, ws, redact.id, { ...runtime, invoke })).status).toBe('sent');
    // An upsert queued before an erasure is never sent after it (ADR 0016):
    // the erasure retires it, and nothing is left pending.
    const rows = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(rows.find((r) => r.id === upsert.id)).toMatchObject({ status: 'skipped' });
    expect(rows.filter((r) => r.status === 'pending')).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('refunds and holds a delivery whose grant is refused between the status read and the call', async () => {
    const { ws, connection, sink } = await fixture();
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, {
        access_token: 'original',
        refresh_token: 'refresh',
        clientId: 'client',
        clientSecret: 'secret',
        expires_at: '2020-01-01T00:00:00Z',
      }),
    );
    const staticConnector = {
      ...connector,
      setup: { ...connector.setup, auth: undefined },
    } as unknown as Connector;
    await verifySink(t.db, ws, sink.id, { ...runtime, connectorFor: () => staticConnector });
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const d = await delivery(ws, sink.id, 'redact');
    const auth: OAuth2Auth = {
      kind: 'oauth2',
      authorizeUrl: 'https://provider.example/authorize',
      tokenUrl: 'https://provider.example/token',
      scopes: [],
      refresh: 'standard',
      pkce: 'none',
      tokenAuth: 'body',
    };
    tokenRequest.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const invoke = vi.fn(async () => response());
    const outcome = await deliverSink(t.db, ws, d.id, {
      ...runtime,
      invoke,
      connectorFor: () => ({ ...connector, setup: { ...connector.setup, auth } }),
    });
    expect(outcome.status).toBe('noop');
    expect(invoke).not.toHaveBeenCalled();
    const [saved] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
    );
    expect(saved).toMatchObject({
      status: 'pending',
      attempts: 0,
      lastError: SINK_RECONNECT_ERROR,
    });
  });

  /**
   * The refund after an OAuth failure must re-read the connection: a
   * concurrent reconnect could otherwise leave the row held with nothing
   * left to release it. Missing app credentials back off, doubling to an
   * hour, until a reconnect or verify, so retries cannot fill recovery batches.
   */
  it.each(['inbound', 'sinks', 'routes'] as const)(
    'preserves %s reconnect holds until explicit resume',
    async (kind) => {
      const { ws, connection, sink } = await fixture();
      const d = await delivery(ws, sink.id);
      await t.db.tenant(ws, async (tx) => {
        const person = await seedIdentity(tx, connection.id, { activity: 1 });
        const [activity] = await tx
          .select()
          .from(schema.activityEvents)
          .where(eq(schema.activityEvents.identityId, person.id));
        if (!activity) throw new Error('missing activity');
        const [rule] = await tx
          .insert(schema.routingRules)
          .values({
            name: 'Held',
            sourceKind: 'generic',
            destinationConnectionId: connection.id,
            destinationChannelId: 'C1',
            enabled: true,
          })
          .returning();
        if (!rule) throw new Error('missing rule');
        const [route] = await tx
          .insert(schema.deliveries)
          .values({ ruleId: rule.id, activityId: activity.id, error: ROUTING_RECONNECT_ERROR })
          .returning();
        const receipt = await recordInbound(tx, {
          connectionId: connection.id,
          raw: Buffer.from('{}'),
          verified: true,
        });
        await tx
          .update(schema.inboundEvents)
          .set({ error: STOPPED_DELIVERY, nextAttemptAt: HELD_UNTIL_ACTIVE })
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id));
        await tx
          .update(schema.sinkDeliveries)
          .set({ lastError: SINK_RECONNECT_ERROR, nextAttemptAt: HELD_UNTIL_ACTIVE })
          .where(eq(schema.sinkDeliveries.id, d.id));
        await tx
          .update(schema.connections)
          .set({ status: 'paused' })
          .where(eq(schema.connections.id, connection.id));
        await connectionNeedsReauth(tx, connection.id);
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, connection.id));
        expect(await connectionActivated(tx, connection.id)).toEqual({
          inbound: 0,
          sinks: 0,
          routes: { released: 0, skipped: 0 },
        });
        if (kind === 'sinks')
          expect(await recoverSinkDeliveries(tx, 200, new Date(Date.now() + 60_000))).toEqual([]);
        if (kind === 'routes') {
          expect(await releaseHeldRoutes(tx, connection.id, new Date())).toEqual({
            released: 0,
            skipped: 0,
          });
          expect(await holdForReconnect(tx, route?.id as string, connection.id, new Date())).toBe(
            true,
          );
        }
        if (kind === 'inbound')
          expect(await connectionActivated(tx, connection.id)).toEqual({
            inbound: 0,
            sinks: 0,
            routes: { released: 0, skipped: 0 },
          });
        expect(await pendingInbound(tx)).toEqual([]);
        expect(await releasedDeliveries(tx, new Date())).toEqual([]);
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, connection.id));
        expect(await connectionActivated(tx, connection.id)).toEqual({
          inbound: 1,
          sinks: 1,
          routes: { released: 1, skipped: 0 },
        });
        expect((await pendingInbound(tx)).map((r) => r.id)).toContain(receipt.inbound_event_id);
        expect(
          (await recoverSinkDeliveries(tx, 200, new Date(Date.now() + 60_000))).map((r) => r.id),
        ).toContain(d.id);
        expect(await releasedDeliveries(tx, new Date())).toContain(route?.id);
      });
    },
  );

  it('leaves a refused-grant refund due when the connection is active again', async () => {
    const { ws, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const d = await delivery(ws, sink.id, 'redact');
    // The connection is active when the refund reads it: a reconnect won.
    const invoke = vi.fn(async () => {
      throw new OAuthClientError('invalid_grant');
    });
    expect((await deliverSink(t.db, ws, d.id, { ...runtime, invoke })).status).toBe('noop');
    const [saved] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
    );
    expect(saved).toMatchObject({ status: 'pending', attempts: 0, nextAttemptAt: null });
    expect(saved?.lastError).not.toBe(SINK_RECONNECT_ERROR);
    expect(
      (
        await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, new Date(Date.now() + 60_000)))
      ).map((r) => r.id),
    ).toContain(d.id);
  });

  it('waits on missing app credentials, doubling to an hour, until a reconnect releases it', async () => {
    const { ws, connection, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const d = await delivery(ws, sink.id);
    const invoke = vi.fn(async () => {
      throw new OAuthClientError('config');
    });
    const read = async () =>
      (
        await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
        )
      )[0];
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await deliverSink(t.db, ws, d.id, { ...runtime, invoke });
      const row = await read();
      expect(row).toMatchObject({
        status: 'pending',
        attempts: 0,
        lastError: SINK_APP_CREDENTIALS_ERROR,
      });
      waits.push(
        Math.round(
          ((row?.nextAttemptAt?.getTime() ?? 0) - (row?.updatedAt?.getTime() ?? 0)) / 1000,
        ),
      );
      // Due again, keeping the wait it was given.
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({
            nextAttemptAt: new Date(Date.now() - 1000),
            updatedAt: new Date(Date.now() - 1000 - (waits.at(-1) as number) * 1000),
          })
          .where(eq(schema.sinkDeliveries.id, d.id)),
      );
    }
    expect(waits).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600]);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() + 3_600_000) })
        .where(eq(schema.sinkDeliveries.id, d.id)),
    );
    await t.db.tenant(ws, (tx) => connectionActivated(tx, connection.id));
    expect(await read()).toMatchObject({ nextAttemptAt: null, lastError: null });
    expect(invoke).toHaveBeenCalledTimes(8);
  });

  it('puts a failed erasure back in the queue, and refuses one that has not failed', async () => {
    // An operator can retry a failed redact after it exhausts its attempts.
    const { ws, sink } = await fixture();
    await verifySink(t.db, ws, sink.id, runtime);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const d = await delivery(ws, sink.id, 'redact');
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'failed', attempts: 6, lastError: 'the piece invocation failed' })
        .where(eq(schema.sinkDeliveries.id, d.id)),
    );
    expect((await deliverSink(t.db, ws, d.id, runtime)).status).toBe('noop');
    const requeued = await t.db.tenant(ws, (tx) =>
      retrySinkDelivery(tx, d.id, { actor: { type: 'user', id: 'operator' } }),
    );
    expect(requeued).toMatchObject({ status: 'pending', attempts: 0 });
    expect(
      (
        await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, new Date(Date.now() + 60_000)))
      ).map((r) => r.id),
    ).toContain(d.id);
    expect((await deliverSink(t.db, ws, d.id, runtime)).status).toBe('sent');
    await expect(
      t.db.tenant(ws, (tx) => retrySinkDelivery(tx, d.id, { actor: { type: 'user' } })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const [audit] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'sink.delivery_requeued')),
    );
    expect(audit).toMatchObject({ actorType: 'user', actorId: 'operator' });
  });
});
