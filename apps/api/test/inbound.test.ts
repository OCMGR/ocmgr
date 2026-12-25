import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { genericConnector } from '@ocmgr/connector-generic';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  connectionNeedsReauth,
  createConnection,
  processInbound,
  setCredentials,
  setupStatus,
  updateConnection,
} from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { createApp } from '../src/app.js';
import { RateLimiter } from '../src/rate-limit.js';
import { parseTrustProxy } from '../src/trusted-proxy.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('generic inbound gateway', () => {
  let h: ApiHarness;
  let connection: string;
  // At least 32 characters: the secret URL is refused for a shorter one.
  const secret = 'test-hook-secret-of-at-least-32-characters';
  const logs: unknown[] = [];
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `inbound:${randomBytes(32).toString('base64')}`);
    h = await apiHarness({
      requestLog: (_line, fields) => {
        logs.push(fields);
      },
    });
    connection = (
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const row = await createConnection(
          tx,
          { kind: 'generic', config: {} },
          genericConnector as unknown as Connector,
        );
        await setCredentials(tx, row.id, { secret });
        return row;
      })
    ).id;
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  const signed = (raw: string) => ({
    'x-ocmgr-signature': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
  });
  it('charges the connection budget only after a generic signature verifies', async ({
    onTestFinished,
  }) => {
    const h = await apiHarness();
    onTestFinished(() => h.close());
    const connection = (
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const row = await createConnection(tx, { kind: 'generic', config: {} }, genericConnector);
        await setCredentials(tx, row.id, { secret });
        return row;
      })
    ).id;
    const app = createApp({
      db: h.t.db,
      rateLimit: { limit: 1, intervalSeconds: 3600 },
      trustProxy: parseTrustProxy('1'),
    });
    const raw = JSON.stringify({ users: [{ id: 'budget-check' }] });
    const post = (ip: string, verified: boolean) =>
      app.request(`/webhooks/generic/${connection}`, {
        method: 'POST',
        body: raw,
        headers: { 'x-forwarded-for': ip, ...(verified ? signed(raw) : {}) },
      });
    for (let i = 0; i < 10; i++) expect((await post('192.0.2.1', false)).status).toBe(404);
    expect((await post('192.0.2.1', false)).status).toBe(429);
    for (let i = 0; i < 10; i++) expect((await post('192.0.2.2', true)).status).toBe(202);
    expect((await post('192.0.2.3', true)).status).toBe(429);
    const encoded = await app.request(`/webhooks/generic/${connection.replaceAll('-', '%2D')}`, {
      method: 'POST',
      body: raw,
      headers: { 'x-forwarded-for': '192.0.2.4', ...signed(raw) },
    });
    expect(encoded.status).toBe(429);
  });

  it('keeps public waitlist intake to one unverified signup, including cached forms and queued processing', async ({
    onTestFinished,
  }) => {
    const h = await apiHarness();
    onTestFinished(() => h.close());
    const signup = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const row = await createConnection(
        tx,
        { kind: 'generic', name: 'Waitlist', config: {} },
        genericConnector,
      );
      await setCredentials(tx, row.id, { secret });
      return row;
    });
    const path = `/webhooks/generic/${signup.id}/${secret}/waitlist`;
    const post = (body: unknown) =>
      h.request(path, { method: 'POST', token: null, body: JSON.stringify(body) });
    const email = 'signup@example.test';
    const attribution = { version: 1, utmSource: 'community' };
    const initial = await post({ email, attribution: { ...attribution, note: 'ignored' } });
    expect(initial.status).toBe(202);
    expect(await initial.text()).toBe('');
    const previous = {
      users: [{ id: email, email }],
      activities: [
        {
          id: `waitlist:${email}`,
          userId: email,
          type: 'joined_waitlist',
          occurredAt: '2020-01-01T00:00:00Z',
          ref: 'https://ocmgr.com/',
          attribution,
        },
      ],
    };
    expect((await post(previous)).status).toBe(202);
    expect((await post({ email, note: 'unknown field' })).status).toBe(400);
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.connectionId, signup.id)),
    );
    expect(rows).toHaveLength(1);
    const [receipt] = rows;
    if (!receipt) throw new Error('expected signup receipt');
    expect(receipt.adapter).toBe('waitlist');
    expect(receipt.payload).toEqual({
      users: previous.users,
      activities: [{ ...previous.activities[0], occurredAt: expect.any(String) }],
    });
    expect(receipt.headers).toEqual({});
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { trusted: true } })
        .where(eq(schema.connections.id, signup.id)),
    );
    expect((await post({ email })).status).toBe(404);
    await processInbound(h.t.db, h.workspaceId, receipt.id);
    const facts = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.observations).where(eq(schema.observations.value, email)),
    );
    expect(facts.some((f) => f.field === 'email' && f.verified === false)).toBe(true);
  });
  it.each([
    [{ users: [42] }, 'JSON stream contains a non-object record'],
    [
      { activities: [{ id: 'bad', userId: 'actor', type: 'message', occurredAt: 'bad' }] },
      'JSON activity needs an actor, type and valid timestamp',
    ],
  ])('refuses invalid push data with its validation message: %j', async (payload, message) => {
    const before = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents),
    );
    const response = await h.request(`/v1/sources/${connection}/push`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'USAGE', message } });
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.inboundEvents)),
    ).toEqual(before);
  });
  it('keeps both actor bounds when generic activities arrive out of order in one millisecond', async ({
    onTestFinished,
  }) => {
    const h = await apiHarness();
    onTestFinished(() => h.close());
    const { id: connection } = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(tx, { kind: 'generic', config: {} }, genericConnector),
    );
    const activities = ['000003', '000001', '000002'].map((fraction) => ({
      id: `micro-${fraction}`,
      userId: 'micro-actor',
      type: 'message',
      occurredAt: `2026-02-01T00:00:00.${fraction}Z`,
    }));
    const receipt = await h.json<{ inbound_event_id: string }>(`/v1/sources/${connection}/push`, {
      method: 'POST',
      body: JSON.stringify({ activities }),
    });
    await processInbound(h.t.db, h.workspaceId, receipt.inbound_event_id);
    const bounds = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.execute(sql`
      select i.first_seen = min(a.occurred_at) as first, i.last_seen = max(a.occurred_at) as last,
        max(a.occurred_at) - min(a.occurred_at) = interval '2 microseconds' as span
      from identities i join activity_events a on a.identity_id = i.id
      where i.connection_id = ${connection} and i.external_id = 'id:micro-actor'
      group by i.id`),
    );
    expect(bounds.rows).toEqual([{ first: true, last: true, span: true }]);
  });
  it('accepts a write caller’s first manual activity, reuses the internal source, and keeps connection creation admin', async () => {
    const h = await apiHarness();
    try {
      const member = await h.t.db.tenant(h.workspaceId, async (tx) => {
        // A display-name collision must not convert an unrelated source.
        await createConnection(
          tx,
          { kind: 'generic', name: 'Manual', config: {} },
          genericConnector,
        );
        return seedIdentity(tx, await seedConnection(tx));
      });
      const payload = {
        member_id: member.memberId,
        id: 'first-manual',
        type: 'talk',
        title: 'Meetup talk',
        occurred_at: '2026-02-01T01:00:00.000002+01:00',
      };
      expect(
        (
          await h.request('/v1/connections', {
            method: 'POST',
            body: JSON.stringify({ kind: 'generic', name: 'Manual', config: { manual: true } }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await h.request('/v1/sources/manual/push', {
            method: 'POST',
            body: JSON.stringify(payload),
            token: h.readToken,
          })
        ).status,
      ).toBe(403);
      const responses = await Promise.all(
        [0, 1].map(() =>
          h.request('/v1/sources/manual/push', { method: 'POST', body: JSON.stringify(payload) }),
        ),
      );
      expect(responses.map((r) => r.status)).toEqual([202, 202]);
      const receipts = (await Promise.all(responses.map((r) => r.json()))) as {
        inbound_event_id: string;
      }[];
      expect(receipts[0]?.inbound_event_id).toBe(receipts[1]?.inbound_event_id);
      await processInbound(h.t.db, h.workspaceId, receipts[0]?.inbound_event_id as string);
      const instant = '2026-02-01T00:00:00.000002Z';
      const exact = await h.json<{ data: { activityTime: string }[] }>(
        `/api/v2/activities?${new URLSearchParams({ startDate: instant, endDate: instant })}`,
      );
      expect(exact.data).toEqual([expect.objectContaining({ activityTime: instant })]);
      const times = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.execute(sql`
        select i.first_seen = a.occurred_at as first, i.last_seen = a.occurred_at as last
        from activity_events a join identities i on i.id = a.identity_id where a.external_id = ${payload.id}`),
      );
      expect(times.rows).toEqual([{ first: true, last: true }]);
      const event = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.execute(sql`
        select payload->>'activity_at' as activity, payload->>'occurred_at' as envelope,
          occurred_at = ${instant}::timestamptz as exact
        from outbound_events where topic = 'activity.created'`),
      );
      expect(event.rows).toEqual([{ activity: instant, envelope: instant, exact: true }]);
      const ctx = directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled: true,
        actor: { type: 'api', id: 'manual-test' },
      });
      const push = TOOLS_BY_NAME.get('push_source_data');
      if (!push) throw new Error('missing push');
      await push.handler(
        ctx,
        push.input.parse({ id: 'manual', payload: { ...payload, id: 'second-manual' } }),
      );
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const manual = (await tx.select().from(schema.connections)).filter(
          (c) => c.config.manual === true,
        );
        expect(manual).toHaveLength(1);
        expect(
          (await tx.select().from(schema.identities)).filter(
            (i) => i.connectionId === manual[0]?.id,
          ),
        ).toHaveLength(1);
      });
    } finally {
      await h.close();
    }
  });

  /*
   * A generic source with `signature.algorithm: none` is proved by
   * its URL secret alone, so the 32-character floor pieces have applies, through
   * the same code: refused when stored or when the config switches to none,
   * reported by verify and setup status, and recorded on a matching delivery.
   * A signed source (hmac) is not affected.
   */
  it('holds an unsigned source’s URL secret to 32 characters, and shows why it is refused', async () => {
    const short = 'unsigned-hook';
    const none = { signature: { algorithm: 'none' } };
    const connector = genericConnector as unknown as Connector;
    await expect(
      h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'generic', name: 'unsigned short', config: none, credentials: { secret: short } },
          connector,
        ),
      ),
    ).rejects.toThrow(/at least 32 characters/);
    // Signed with the same short secret: the HMAC, not the URL, is the proof.
    const signedId = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'generic', name: 'signed short', config: {}, credentials: { secret: short } },
          connector,
        ),
      )
    ).id;
    // Switching that one to none would make the short secret its only proof.
    await expect(
      h.t.db.tenant(h.workspaceId, (tx) =>
        updateConnection(tx, {
          connectionId: signedId,
          config: none,
          connectorFor: () => connector,
        }),
      ),
    ).rejects.toThrow(/at least 32 characters/);
    // A legacy stored secret below the required floor.
    const id = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(tx, { kind: 'generic', name: 'unsigned', config: none }, connector),
      )
    ).id;
    await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, { secret: short }));
    expect(
      (
        await h.request(`/webhooks/generic/${id}/${short}`, {
          method: 'POST',
          body: '{}',
          token: null,
        })
      ).status,
    ).toBe(404);
    // Recorded after the response, not before it (the timing would tell).
    let row: typeof schema.connections.$inferSelect | undefined;
    for (let i = 0; i < 50 && row?.lastVerifyOk !== false; i++) {
      [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
      if (row?.lastVerifyOk !== false) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(row?.lastVerifyOk).toBe(false);
    expect(JSON.stringify(row?.lastVerifyDetail)).toContain('shorter than 32 characters');
    const status = await h.t.db.tenant(h.workspaceId, (tx) =>
      setupStatus(tx, {
        connectorFor: () => connector,
        credentialsFor: (_c, stored) => stored,
        publicUrl: 'https://ocmgr.test',
      }),
    );
    expect(status.connections.find((c) => c.id === id)?.warnings).toEqual([
      expect.stringContaining('shorter than 32 characters'),
    ]);
    // A signed source's short secret is allowed in storage: it may be the
    // vendor's key. Its secret URL must be refused, or a matching path secret
    // would stand in for the signature. Signed deliveries work.
    expect(status.connections.find((c) => c.id === signedId)?.warnings).toEqual([
      expect.stringContaining('deliveries must be signed'),
    ]);
    expect(
      (
        await h.request(`/webhooks/generic/${signedId}/${short}`, {
          method: 'POST',
          body: '{"users":[]}',
          token: null,
        })
      ).status,
    ).toBe(404);
    const body = '{"users":[]}';
    expect(
      (
        await h.request(`/webhooks/generic/${signedId}`, {
          method: 'POST',
          body,
          headers: {
            'x-ocmgr-signature': `sha256=${createHmac('sha256', short).update(body).digest('hex')}`,
          },
          token: null,
        })
      ).status,
    ).toBe(202);
    const verified = await genericConnector.verify({
      connectionId: id,
      ingestRunId: 'verify',
      config: genericConnector.configSchema.parse(none),
      credentials: { secret: short },
      now: () => new Date().toISOString(),
    });
    expect(verified).toMatchObject({
      ok: false,
      message: expect.stringContaining('shorter than 32'),
    });
  });

  // A right-but-short secret must not take longer to refuse than a wrong
  // one, or response timing reveals which it is. Recording it is not awaited:
  // even a database whose write never returns must allow an immediate 404.
  it('answers a right-but-short secret without waiting on the record of it', async () => {
    const short = 'unsigned-but-short';
    const id = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'generic', name: 'timing', config: { signature: { algorithm: 'none' } } },
          genericConnector as unknown as Connector,
        ),
      )
    ).id;
    await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, { secret: short }));
    let tenantCalls = 0;
    const stalling = new Proxy(h.t.db, {
      get(target, key, receiver) {
        if (key === 'tenant')
          return (...args: Parameters<typeof target.tenant>) =>
            // The first reads the connection; the next is the record.
            ++tenantCalls === 1 ? target.tenant(...args) : new Promise(() => {});
        return Reflect.get(target, key, receiver);
      },
    });
    const app = createApp({
      db: stalling,
      limiter: new RateLimiter(),
      publicUrl: 'https://ocmgr.test',
    });
    const answer = Promise.resolve(
      app.request(`https://ocmgr.test/webhooks/generic/${id}/${short}`, {
        method: 'POST',
        body: '{}',
      }),
    ).then((r) => r.status);
    const late = new Promise((resolve) => setTimeout(() => resolve('waited'), 3000));
    expect(await Promise.race([answer, late])).toBe(404);
    expect(tenantCalls).toBe(2);
  });

  it('rejects forged bytes and secret paths before any persistence, and redacts logs', async () => {
    const path = `/webhooks/generic/${connection}`;
    expect((await h.request(path, { method: 'POST', body: '{}', token: null })).status).toBe(404);
    expect(
      (await h.request(`${path}/wrong-secret`, { method: 'POST', body: '{}', token: null })).status,
    ).toBe(404);
    expect(
      (await h.request(path, { method: 'POST', body: '{} ', headers: signed('{}'), token: null }))
        .status,
    ).toBe(404);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.connectionId, connection)),
      ),
    ).toEqual([]);
    expect(JSON.stringify(logs)).not.toContain('wrong-secret');
  });
  it('acks once persisted, deduplicates and processes through the common ingest path', async ({
    onTestFinished,
  }) => {
    const raw = JSON.stringify({ users: [{ id: 'ada', email: 'ada@example.test' }] });
    const path = `/webhooks/generic/${connection}`;
    const tenant = vi.spyOn(h.t.db, 'tenant');
    onTestFinished(() => tenant.mockRestore());
    const a = await h.request(path, {
      method: 'POST',
      body: raw,
      headers: signed(raw),
      token: null,
    });
    expect(a.status).toBe(202);
    // Load verifier credentials, then fence them and persist with usage after verification.
    expect(tenant).toHaveBeenCalledTimes(2);
    tenant.mockRestore();
    const receipt = (await a.json()) as { inbound_event_id: string; duplicate: boolean };
    const b = await h.request(`${path}/${secret}`, { method: 'POST', body: raw, token: null });
    expect(await b.json()).toEqual({ ...receipt, duplicate: true });
    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.identities))).toEqual(
      [],
    );
    await processInbound(h.t.db, h.workspaceId, receipt.inbound_event_id);
    const rows = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.observations));
    expect(rows.find((r) => r.field === 'email')).toMatchObject({ verified: false });
    const details = await h.json(`/v1/inbound/${receipt.inbound_event_id}`);
    expect(details).toMatchObject({ status: 'processed', payloadVisible: false });
    const summary = await h.json(`/v1/connections/${connection}`, { token: h.adminToken });
    expect(summary).toMatchObject({ inbound: { last24h: 1, failed: 0 } });
  });
  it('keeps generic push and replay receipts with usage in one tenant transaction', async ({
    onTestFinished,
  }) => {
    const tool = TOOLS_BY_NAME.get('push_source_data');
    if (!tool) throw new Error('missing push');
    const tenant = vi.spyOn(h.t.db, 'tenant');
    onTestFinished(() => tenant.mockRestore());
    const receipt = await tool.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
      tool.input.parse({
        id: connection,
        payload: { users: [{ id: 'one-push-transaction', name: 'One push' }] },
      }),
    );
    expect(receipt).toMatchObject({ inbound_event_id: expect.any(String) });
    expect(tenant).toHaveBeenCalledTimes(1);
    tenant.mockClear();
    const replay = TOOLS_BY_NAME.get('replay_inbound');
    if (!replay) throw new Error('missing replay');
    const id = (receipt as { inbound_event_id: string }).inbound_event_id;
    await replay.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
      replay.input.parse({ id }),
    );
    expect(tenant).toHaveBeenCalledTimes(1);
  });
  it('stores a delivery while another delivery for the connection is mid-ingest', async () => {
    // A committing delivery holds the workspace's vault lock and connection
    // row. Receipt writes must not wait behind those locks, or busy workspaces
    // could make webhook senders time out.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding!: () => void;
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const ingest = h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx.execute(
        sql`select pg_catalog.pg_advisory_xact_lock(20260910, pg_catalog.hashtext((${h.workspaceId}::uuid)::text))`,
      );
      await tx
        .select({ id: schema.connections.id })
        .from(schema.connections)
        .where(eq(schema.connections.id, connection))
        .for('share');
      holding();
      await gate;
    });
    try {
      await held;
      const raw = JSON.stringify({ users: [{ id: 'grace', email: 'grace@example.test' }] });
      const response = await Promise.race([
        h.request(`/webhooks/generic/${connection}`, {
          method: 'POST',
          body: raw,
          headers: signed(raw),
          token: null,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('the receipt waited for the ingest')), 10_000),
        ),
      ]);
      expect(response.status).toBe(202);
    } finally {
      release();
      await ingest;
    }
  });
  it('push/replay require write, preserve source path identity, and are available through MCP', async () => {
    const path = `/v1/sources/${connection}/push`;
    expect((await h.request(path, { method: 'POST', body: '{}', token: h.readToken })).status).toBe(
      403,
    );
    expect(
      (await h.request(`/v1/sources/${randomUUID()}/push`, { method: 'POST', body: '{}' })).status,
    ).toBe(404);
    const a = await h.request(path, {
      method: 'POST',
      // These are source data, not options for the API to interpret.
      body: JSON.stringify({
        users: [{ id: 'from-push', name: 'Push person' }],
        id: randomUUID(),
        dry_run: true,
      }),
    });
    expect(a.status).toBe(202);
    const receipt = (await a.json()) as { inbound_event_id: string };
    expect(
      (
        await h.request(`/v1/inbound/${receipt.inbound_event_id}/replay`, {
          method: 'POST',
          body: '{}',
          token: h.readToken,
        })
      ).status,
    ).toBe(403);
    const replay = await h.request(`/v1/inbound/${receipt.inbound_event_id}/replay`, {
      method: 'POST',
      body: '{}',
    });
    expect(replay.status).toBe(202);
    const tool = TOOLS_BY_NAME.get('list_inbound');
    if (!tool) throw new Error('Missing inbound tool');
    expect(
      await tool.handler(directContext({ db: h.t.db, workspaceId: h.workspaceId }), {}),
    ).toHaveProperty('events');
  });
  /*
   * The body is the payload, so `live` rides in the query string.
   * A push is history unless it says otherwise; REST and MCP carry the same
   * field because they share the tool's input.
   */
  it('records a push as history unless ?live=true or live:true says it is live', async () => {
    const path = `/v1/sources/${connection}/push`;
    const adapterOf = async (response: Response) => {
      expect(response.status).toBe(202);
      const { inbound_event_id } = (await response.json()) as { inbound_event_id: string };
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select({ adapter: schema.inboundEvents.adapter })
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, inbound_event_id)),
      );
      return row?.adapter;
    };
    const body = (id: string) => ({
      method: 'POST',
      body: JSON.stringify({ users: [{ id, name: 'Push person' }] }),
    });
    expect(await adapterOf(await h.request(path, body('historical-push')))).toBe('push');
    expect(await adapterOf(await h.request(`${path}?live=false`, body('declared-history')))).toBe(
      'push',
    );
    expect(await adapterOf(await h.request(`${path}?live=true`, body('live-push')))).toBe(
      'connector',
    );
    expect((await h.request(`${path}?live=yes`, body('bad-flag'))).status).toBe(400);
    const tool = TOOLS_BY_NAME.get('push_source_data');
    if (!tool) throw new Error('Missing push tool');
    const receipt = (await tool.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
      tool.input.parse({
        id: connection,
        payload: { users: [{ id: 'live-over-mcp', name: 'Push person' }] },
        live: true,
      }),
    )) as { inbound_event_id: string };
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ adapter: schema.inboundEvents.adapter })
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
    );
    expect(row?.adapter).toBe('connector');
  });
  // The MCP argument wrapper is not a REST push payload; refuse it and name
  // the accepted shape rather than silently processing no records.
  it('refuses records wrapped in "payload" that map to nothing, and stores no receipt', async () => {
    const path = `/v1/sources/${connection}/push`;
    const count = async () =>
      (
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .select({ id: schema.inboundEvents.id })
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.connectionId, connection)),
        )
      ).length;
    const before = await count();
    for (const wrapped of [
      { payload: { users: [{ id: 'wrapped-push', name: 'Push person' }] } },
      { live: true, payload: { users: [{ id: 'wrapped-live-push', name: 'Push person' }] } },
    ]) {
      const response = await h.request(path, { method: 'POST', body: JSON.stringify(wrapped) });
      expect(response.status).toBe(400);
      const { error } = (await response.json()) as { error: { code: string; message: string } };
      expect(error.code).toBe('USAGE');
      expect(error.message).toContain('wrapped in "payload"');
      expect(error.message).toContain('?live=true');
    }
    expect(await count()).toBe(before);
    // The same records unwrapped are accepted.
    const accepted = await h.request(path, {
      method: 'POST',
      body: JSON.stringify({ users: [{ id: 'wrapped-push', name: 'Push person' }] }),
    });
    expect(accepted.status).toBe(202);
  });
  // ADR 0037's amendment: a pushed activity title is capped at 200 characters,
  // with the same refusal over REST and MCP, and nothing stored.
  it('refuses an over-long activity title on REST and MCP with the same message', async () => {
    const path = `/v1/sources/${connection}/push`;
    const payload = {
      activities: [
        {
          id: 'long-title',
          userId: 'from-push',
          type: 'message',
          occurredAt: '2026-11-07T10:00:00Z',
          title: 'x'.repeat(201),
        },
      ],
    };
    const before = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select({ id: schema.inboundEvents.id }).from(schema.inboundEvents),
    );
    const response = await h.request(path, { method: 'POST', body: JSON.stringify(payload) });
    expect(response.status).toBe(400);
    const { error } = (await response.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe('USAGE');
    expect(error.message).toContain('activities[0].title');
    expect(error.message).toContain('at most 200 characters');
    const tool = TOOLS_BY_NAME.get('push_source_data');
    if (!tool) throw new Error('Missing push tool');
    await expect(
      tool.handler(
        directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
        tool.input.parse({ id: connection, payload }),
      ),
    ).rejects.toThrow(error.message);
    const after = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select({ id: schema.inboundEvents.id }).from(schema.inboundEvents),
    );
    expect(after).toHaveLength(before.length);
  });
  it('verifies the bytes that arrived, not a UTF-8 round trip of them', async () => {
    // The HMAC and retained inbound payload must use the provider's raw bytes.
    // Passing through `toString('utf8')` would change invalid UTF-8 and verify
    // a different body from the one stored.
    const bytes = Buffer.concat([
      Buffer.from('{"v":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}'),
    ]);
    const signature = `sha256=${createHmac('sha256', secret).update(bytes).digest('hex')}`;
    const accepted = await h.request(`/webhooks/generic/${connection}`, {
      method: 'POST',
      body: bytes,
      headers: { 'x-ocmgr-signature': signature },
      token: null,
    });
    expect(accepted.status).toBe(202);
    const receipt = (await accepted.json()) as { inbound_event_id: string };
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
    );
    expect(row?.rawPayload?.equals(bytes)).toBe(true);
    // The lossy re-encoding is a different body and must not pass that signature.
    const lossy = Buffer.from(bytes.toString('utf8'), 'utf8');
    expect(lossy.equals(bytes)).toBe(false);
    expect(
      (
        await h.request(`/webhooks/generic/${connection}`, {
          method: 'POST',
          body: lossy,
          headers: { 'x-ocmgr-signature': signature },
          token: null,
        })
      ).status,
    ).toBe(404);
  });
  it('takes the dedupe key from signed material when only the body is signed', async () => {
    // `webhook-github-star` names `x-github-delivery` as its delivery id, but
    // the generic HMAC covers only the body. A fresh, unsigned header value
    // must not let a captured delivery be processed again.
    const hooked = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const row = await createConnection(
        tx,
        { kind: 'generic', config: { mapping: 'webhook-github-star' } },
        genericConnector as unknown as Connector,
      );
      await setCredentials(tx, row.id, { secret });
      return row;
    });
    const raw = JSON.stringify({ action: 'created', starred_at: '2026-09-14T00:00:00Z' });
    const post = (headers: Record<string, string>, path = `/webhooks/generic/${hooked.id}`) =>
      h.request(path, { method: 'POST', body: raw, headers, token: null });
    const first = await post({ ...signed(raw), 'x-github-delivery': 'one' });
    const second = await post({ ...signed(raw), 'x-github-delivery': 'two' });
    expect(first.status).toBe(202);
    const original = (await first.json()) as { inbound_event_id: string; duplicate: boolean };
    expect(await second.json()).toEqual({ ...original, duplicate: true });
    // The URL secret authenticates the whole request, so its header is its own.
    const withSecret = await post(
      { 'x-github-delivery': 'three' },
      `/webhooks/generic/${hooked.id}/${secret}`,
    );
    expect(await withSecret.json()).toMatchObject({ duplicate: false });
  });
  it('caps chunked and declared bodies at 1 MiB', async () => {
    const response = await h.request(`/webhooks/generic/${connection}/${secret}`, {
      method: 'POST',
      body: 'x'.repeat(1024 * 1024 + 1),
      token: null,
    });
    expect(response.status).toBe(413);
  });
  it('logs and replays Common Room pushes with their original mapping and observation time', async () => {
    const response = await h.request('/community/v1/source/replay-test/user', {
      method: 'POST',
      body: JSON.stringify({
        id: 'compat-replay',
        email: 'compat-replay@example.test',
        fullName: 'Compat Replay',
      }),
    });
    expect(response.status).toBe(202);
    const receipt = (await response.json()) as { inbound_event_id: string };
    const before = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.value, 'compat-replay@example.test')),
    );
    const replay = await h.request(`/v1/inbound/${receipt.inbound_event_id}/replay`, {
      method: 'POST',
      body: '{}',
    });
    const copy = (await replay.json()) as { inbound_event_id: string };
    const { nativeInboundPrepare } = await import('../src/native-webhooks.js');
    await processInbound(
      h.t.db,
      h.workspaceId,
      copy.inbound_event_id,
      nativeInboundPrepare(h.t.db),
    );
    const after = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.value, 'compat-replay@example.test')),
    );
    expect(after).toEqual(before);
    expect(await h.json(`/v1/inbound/${copy.inbound_event_id}`)).toMatchObject({
      status: 'processed',
      replayedFrom: receipt.inbound_event_id,
    });
  });
  it('challenge mappings echo inline and never enqueue data', async () => {
    const { mappingById } = await import('@ocmgr/connector-catalogue');
    const mapping = { ...mappingById('generic-users-activities'), challenge: '/challenge' };
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { mapping } })
        .where(eq(schema.connections.id, connection)),
    );
    const response = await h.request(`/webhooks/generic/${connection}/${secret}`, {
      method: 'POST',
      body: '{"challenge":"echo-me"}',
      token: null,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('echo-me');
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.status, 'ignored')),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dispatchedAt).toBeInstanceOf(Date);
  });
  it('accepts webhook intake and explicit history with recoverable pause bookkeeping', async () => {
    const paused = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const row = await createConnection(
        tx,
        { kind: 'generic', config: {}, credentials: { secret } },
        genericConnector as unknown as Connector,
      );
      await tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, row.id));
      await connectionNeedsReauth(tx, row.id);
      return row;
    });
    const raw = JSON.stringify({ users: [{ id: 'pause-bookkeeping', name: 'Push person' }] });
    const webhook = await h.request(`/webhooks/generic/${paused.id}/${secret}`, {
      method: 'POST',
      body: raw,
      headers: signed(raw),
      token: null,
    });
    expect(webhook.status).toBe(202);
    const history = await h.request(`/v1/sources/${paused.id}/push`, {
      method: 'POST',
      body: raw,
    });
    expect(history.status).toBe(202);
    const [state] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ status: schema.connections.status, config: schema.connections.config })
        .from(schema.connections)
        .where(eq(schema.connections.id, paused.id)),
    );
    expect(state).toMatchObject({
      status: 'needs_reauth',
      config: { _reauthPriorStatus: 'paused' },
    });
  });
});
