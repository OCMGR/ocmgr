import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createPieceConnector,
  pieceMapping,
  sinkMappingById,
  sinkWrittenProperties,
} from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { readCredentials, setCredentials } from '../src/credentials.js';
import { resolveConnectionCredentials } from '../src/oauth.js';
import { type TenantRun, verifyConnection } from '../src/setup.js';
import {
  createSink,
  deliverSink,
  getSink,
  liveCheckSink,
  type SinkRuntime,
  verifySink,
} from '../src/sinks.js';

const { tokenRequest } = vi.hoisted(() => ({ tokenRequest: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: tokenRequest,
}));
const credentials = {
  clientId: 'test-client',
  clientSecret: 'test-secret',
  access_token: 'expired-session',
  refresh_token: 'rotating-old',
  instance_url: 'https://tenant.my.salesforce.com',
  scope: 'api refresh_token',
  token_type: 'Bearer',
};
const response = (status: number, body: unknown = {}) => ({
  ok: true as const,
  result: { status, body },
  store: {},
});
describe.skipIf(databaseUrl() === null)('Salesforce session expiry without expires_in', () => {
  let t: TestDatabase;
  const mapping = pieceMapping('piece:salesforce');
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  beforeEach(() => {
    tokenRequest.mockReset();
    tokenRequest.mockImplementation(async () =>
      Response.json({
        access_token: 'refreshed-session',
        refresh_token: 'rotating-new',
        instance_url: credentials.instance_url,
      }),
    );
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function fixture(invoke: NonNullable<SinkRuntime['invoke']>) {
    const ws = await seedWorkspace(t.system);
    const run: TenantRun = (fn) => t.db.tenant(ws, fn);
    const connector = createPieceConnector(mapping, { invoke }) as unknown as Connector;
    const connection = await run((tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:salesforce',
          config: {},
          credentials,
        },
        connector,
      ),
    );
    const sink = await run((tx) =>
      createSink(tx, {
        name: 'Synthetic Salesforce',
        mapping: 'salesforce',
        connectionId: connection.id,
      }),
    );
    const verifiedAt = new Date(Date.now() - 60_000);
    const delivery = await run(async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt })
        .where(eq(schema.sinks.id, sink.id));
      await tx
        .update(schema.connections)
        .set({ lastVerifyAt: verifiedAt, lastVerifyOk: true })
        .where(eq(schema.connections.id, connection.id));
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing member');
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: member.id, attrs: { name: 'Test Contact' } });
      const [row] = await tx
        .insert(schema.sinkDeliveries)
        .values({ sinkId: sink.id, eventId: randomUUID(), memberId: member.id, action: 'upsert' })
        .returning();
      if (!row) throw new Error('missing delivery');
      return row;
    });
    const row = () =>
      run(async (tx) => {
        const [value] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, connection.id));
        if (!value) throw new Error('missing connection');
        return value;
      });
    return {
      ws,
      run,
      connection,
      sink,
      delivery,
      verifiedAt,
      row,
      connector,
      runtime: { invoke, connectorFor: () => connector } satisfies SinkRuntime,
    };
  }
  it('refreshes once then delivers the same request, preserving verification', async () => {
    const invoke = vi
      .fn<NonNullable<SinkRuntime['invoke']>>()
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(response(200, { FirstName: 'Test' }))
      .mockResolvedValueOnce(response(201, { id: '003000000000001AAA' }));
    const s = await fixture(invoke);
    const onProperties = vi.fn();
    expect(await deliverSink(t.db, s.ws, s.delivery.id, s.runtime, { onProperties })).toMatchObject(
      {
        status: 'sent',
      },
    );
    // Before dispatch with the prepared name, then the final fields without it.
    expect(onProperties).toHaveBeenCalledTimes(2);
    expect(onProperties.mock.lastCall?.[0]).not.toHaveProperty('LastName');
    const [receipt] = await s.run((tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, s.delivery.id)),
    );
    expect(receipt?.sentFields).not.toHaveProperty('LastName');
    expect(tokenRequest).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls[0]?.[1].propsValue).toEqual(invoke.mock.calls[1]?.[1].propsValue);
    expect(
      invoke.mock.calls.map(([, i]) => (i.auth as { access_token: string }).access_token),
    ).toEqual(['expired-session', 'refreshed-session', 'refreshed-session']);
    expect(await s.run((tx) => readCredentials(tx, s.connection.id))).toMatchObject({
      access_token: 'refreshed-session',
      refresh_token: 'rotating-new',
    });
    expect(await s.run((tx) => getSink(tx, s.sink.id))).toMatchObject({
      verifiedAt: s.verifiedAt.toISOString(),
    });
    expect(await s.row()).toMatchObject({ lastVerifyAt: s.verifiedAt, lastVerifyOk: true });
  });
  it.each([401, 403, 500])(
    'bounds retry and does not refresh unrelated refusal %s',
    async (status) => {
      const invoke = vi
        .fn<NonNullable<SinkRuntime['invoke']>>()
        .mockResolvedValue(response(status));
      const s = await fixture(invoke);
      await deliverSink(t.db, s.ws, s.delivery.id, s.runtime);
      expect(tokenRequest).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      expect(invoke).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
    },
  );
  it('commits changed instance invalidation before refusing the retry write', async () => {
    tokenRequest.mockImplementation(async () =>
      Response.json({ access_token: 'new', instance_url: 'https://other.my.salesforce.com' }),
    );
    const invoke = vi.fn<NonNullable<SinkRuntime['invoke']>>().mockResolvedValue(response(401));
    const s = await fixture(invoke);
    expect(await deliverSink(t.db, s.ws, s.delivery.id, s.runtime)).toMatchObject({
      status: 'noop',
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(await s.run((tx) => readCredentials(tx, s.connection.id))).toMatchObject({
      instance_url: 'https://other.my.salesforce.com',
    });
    expect((await s.run((tx) => getSink(tx, s.sink.id))).verifiedAt).toBeNull();
    expect(await s.row()).toMatchObject({ lastVerifyOk: null });
  });
  it('marks a dead refresh grant as needing reconnect without replaying the write', async () => {
    tokenRequest.mockImplementation(async () =>
      Response.json({ error: 'invalid_grant' }, { status: 400 }),
    );
    const invoke = vi.fn<NonNullable<SinkRuntime['invoke']>>().mockResolvedValue(response(401));
    const s = await fixture(invoke);
    expect(await deliverSink(t.db, s.ws, s.delivery.id, s.runtime)).toMatchObject({
      status: 'noop',
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(await s.row()).toMatchObject({ status: 'needs_reauth' });
  });
  it('serializes rejected snapshots across transactions without spending a rotating token twice', async () => {
    const s = await fixture(async () => response(200));
    const row = await s.row();
    const recover = () =>
      resolveConnectionCredentials(s.run, row, () => s.connector, {
        rejectedCredentials: credentials,
      });
    expect((await Promise.all([recover(), recover()])).map((c) => c.access_token)).toEqual([
      'refreshed-session',
      'refreshed-session',
    ]);
    expect(tokenRequest).toHaveBeenCalledTimes(1);
    await s.run((tx) =>
      setCredentials(tx, s.connection.id, { ...credentials, clientId: 'different-app' }),
    );
    await expect(recover()).rejects.toThrow(/changed/);
    expect(tokenRequest).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    'source verify probes the provider and respects dry-run=%s',
    async (dryRun) => {
      const invoke = vi
        .fn<NonNullable<SinkRuntime['invoke']>>()
        .mockImplementation(async (_m, i) => {
          if (i.kind === 'verify') return { ok: true, result: { valid: null }, store: {} };
          return response(
            (i.auth as { access_token: string }).access_token === 'expired-session' ? 401 : 200,
          );
        });
      const s = await fixture(invoke);
      const result = await verifyConnection(
        s.run,
        s.connection.id,
        {
          connectorFor: () => s.connector,
          credentialsFor: (_connector, stored) => stored,
          publicUrl: 'https://ocmgr.test',
        },
        { dryRun },
      );
      expect(result.ok).toBe(!dryRun);
      expect(tokenRequest).toHaveBeenCalledTimes(dryRun ? 0 : 1);
      expect((await s.row()).lastVerifyOk).toBe(true);
    },
  );
  describe('a live check', () => {
    const field = 'OCMGR_Activity_90d__c';
    /** Everything the probe sends, answered as Salesforce would; an old session is refused. */
    const salesforce = () => {
      let value: number | null = null;
      return vi.fn<NonNullable<SinkRuntime['invoke']>>().mockImplementation(async (_m, i) => {
        if ((i.auth as { access_token: string }).access_token === 'expired-session')
          return response(401);
        const method = i.propsValue.method;
        const url = (i.propsValue.url as { url: string }).url;
        if (url.endsWith('/describe'))
          return response(200, {
            fields: [
              {
                name: field,
                custom: true,
                nillable: true,
                createable: true,
                updateable: true,
                type: 'double',
              },
            ],
          });
        if (method === 'POST') {
          value = 7;
          return response(201, { success: true, id: '003000000000001AAA' });
        }
        if (method === 'PATCH') {
          value = null;
          return response(204);
        }
        return response(200, { Id: '003000000000001AAA', [field]: value });
      });
    };

    it('refreshes an expired session once and repeats the step', async () => {
      const invoke = salesforce();
      const s = await fixture(invoke);
      const result = await liveCheckSink(t.db, s.ws, s.sink.id, s.runtime);
      expect(result.ok).toBe(true);
      expect(tokenRequest).toHaveBeenCalledTimes(1);
      // One rejected describe, then the five steps on the refreshed session.
      expect(invoke).toHaveBeenCalledTimes(6);
      expect(result.steps.every((step) => step.status === 'pass')).toBe(true);
      expect(JSON.stringify(result)).not.toContain('refreshed-session');
    });

    it('fails the step when the refreshed session is refused too', async () => {
      const invoke = vi.fn<NonNullable<SinkRuntime['invoke']>>().mockResolvedValue(response(401));
      const s = await fixture(invoke);
      const result = await liveCheckSink(t.db, s.ws, s.sink.id, s.runtime);
      expect(result.ok).toBe(false);
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(tokenRequest).toHaveBeenCalledTimes(1);
      expect(result.steps.at(-1)).toMatchObject({ status: 'fail' });
    });

    it('stops when the refresh moved the account to another Salesforce instance', async () => {
      tokenRequest.mockImplementation(async () =>
        Response.json({
          access_token: 'refreshed-session',
          instance_url: 'https://other.my.salesforce.com',
        }),
      );
      const invoke = vi.fn<NonNullable<SinkRuntime['invoke']>>().mockResolvedValue(response(401));
      const s = await fixture(invoke);
      await expect(liveCheckSink(t.db, s.ws, s.sink.id, s.runtime)).rejects.toThrow(
        /instance changed/,
      );
      expect(invoke).toHaveBeenCalledTimes(1);
    });
  });

  it('sink schema verification refreshes before checking all mapped fields', async () => {
    const sinkMapping = sinkMappingById('salesforce');
    const fields = sinkWrittenProperties(sinkMapping).map((name) => ({
      name,
      type: 'string',
      ...(name.toLowerCase() === sinkMapping.sink.key_property
        ? { externalId: true, unique: true }
        : {}),
    }));
    const invoke = vi
      .fn<NonNullable<SinkRuntime['invoke']>>()
      .mockImplementation(async (_m, i) =>
        response(
          (i.auth as { access_token: string }).access_token === 'expired-session' ? 401 : 200,
          { fields },
        ),
      );
    const s = await fixture(invoke);
    expect((await verifySink(t.db, s.ws, s.sink.id, s.runtime)).ok).toBe(true);
    expect(tokenRequest).toHaveBeenCalledTimes(1);
    expect(
      invoke.mock.calls
        .slice(1)
        .every(
          ([, i]) => (i.auth as { access_token: string }).access_token === 'refreshed-session',
        ),
    ).toBe(true);
  });
  it('source verify returns and persists reconnect when the refresh grant is dead', async () => {
    tokenRequest.mockImplementation(async () =>
      Response.json({ error: 'invalid_grant' }, { status: 400 }),
    );
    const invoke = vi
      .fn<NonNullable<SinkRuntime['invoke']>>()
      .mockImplementation(async (_m, i) =>
        i.kind === 'verify' ? { ok: true, result: { valid: null }, store: {} } : response(401),
      );
    const s = await fixture(invoke);
    const result = await verifyConnection(s.run, s.connection.id, {
      connectorFor: () => s.connector,
      credentialsFor: (_connector, stored) => stored,
      publicUrl: 'https://ocmgr.test',
    });
    expect(result).toMatchObject({ ok: false, message: 'Reconnect from Settings → Sources.' });
    expect(tokenRequest).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await s.row()).toMatchObject({
      status: 'needs_reauth',
      lastVerifyOk: false,
      lastVerifyDetail: { ok: false, message: 'Reconnect from Settings → Sources.' },
    });
  });
  it.each(['config', 'kind'] as const)(
    'still fences a real %s change during source verification',
    async (changed) => {
      let replace = async () => {};
      const invoke: NonNullable<SinkRuntime['invoke']> = async (_m, i) => {
        if (i.kind === 'verify') return { ok: true, result: { valid: null }, store: {} };
        await replace();
        return response(200);
      };
      const s = await fixture(invoke);
      replace = async () => {
        await s.run((tx) =>
          tx
            .update(schema.connections)
            .set(changed === 'kind' ? { kind: 'github' } : { config: { enabled: false } })
            .where(eq(schema.connections.id, s.connection.id)),
        );
      };
      await expect(
        verifyConnection(s.run, s.connection.id, {
          connectorFor: () => s.connector,
          credentialsFor: (_connector, stored) => stored,
          publicUrl: 'https://ocmgr.test',
        }),
      ).rejects.toThrow('The connection changed during verification. Retry.');
      expect(tokenRequest).not.toHaveBeenCalled();
    },
  );
});
