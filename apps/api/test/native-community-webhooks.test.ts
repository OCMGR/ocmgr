import { createHmac, randomBytes } from 'node:crypto';
import { bettermodeConnector } from '@ocmgr/connector-bettermode';
import { bevyConnector } from '@ocmgr/connector-bevy';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { gainsightCcConnector } from '@ocmgr/connector-gainsight-cc';
import { githubConnector } from '@ocmgr/connector-github';
import { vanillaConnector } from '@ocmgr/connector-vanilla';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, processInbound, setCredentials } from '@ocmgr/engine';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DISCOURSE_PM_DISCARDED, nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('native community webhook gateway', () => {
  let h: ApiHarness, id: string;
  const secret = 'test-vanilla-signing-key';
  const discourseReceiverSecret = 'discourse-api-receiver-secret-for-this-connection';
  const discourseWebhookPath = (connectionId: string) =>
    `/webhooks/discourse/${connectionId}/${discourseReceiverSecret}`;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `native:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
    id = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'vanilla',
            config: { baseUrl: 'https://community.example' },
            credentials: { apiToken: 'test-token', webhookSecret: secret },
          },
          vanillaConnector as unknown as Connector,
        ),
      )
    ).id;
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  it.each(['github', 'discourse'])(
    '%s admits signed bytes only once despite a new delivery header',
    async (kind) => {
      const discourse = kind === 'discourse';
      const row = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind,
            config: discourse ? { baseUrl: 'https://forum.example' } : { org: 'example' },
            credentials: discourse
              ? {
                  apiKey: 'key',
                  apiUsername: 'system',
                  webhookSecret: secret,
                  webhookUrlSecret: discourseReceiverSecret,
                }
              : { webhook_secret: secret },
          },
          (discourse ? discourseConnector : githubConnector) as unknown as Connector,
        ),
      );
      const send = (
        body: string | Uint8Array<ArrayBuffer>,
        delivery: string,
        signatureBody = body,
      ) =>
        h.request(discourse ? discourseWebhookPath(row.id) : `/webhooks/${kind}/${row.id}`, {
          method: 'POST',
          token: null,
          body,
          headers: discourse
            ? {
                'x-discourse-event': 'user_created',
                'x-discourse-instance': 'https://forum.example',
                'x-discourse-event-id': delivery,
                'x-discourse-event-signature': `sha256=${createHmac('sha256', secret).update(signatureBody).digest('hex')}`,
              }
            : {
                'x-github-event': 'ping',
                'x-github-delivery': delivery,
                'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(signatureBody).digest('hex')}`,
              },
        });
      const prefix = discourse ? '{"user":' : '{"organization":{"login":"example"},"user":';
      const body = `${prefix}{"id":42,"name":"Zoë �"}}`;
      const tenant = vi.spyOn(h.t.db, 'tenant');
      onTestFinished(() => tenant.mockRestore());
      const first = await send(body, 'first');
      expect(first.status).toBe(202);
      // Load verifier credentials, then fence them and persist with usage after verification.
      expect(tenant).toHaveBeenCalledTimes(2);
      tenant.mockRestore();
      const receipt = (await first.json()) as { inbound_event_id: string; duplicate: boolean };
      expect(await (await send(body, 'changed')).json()).toEqual({
        ...receipt,
        duplicate: true,
      });
      const rows = () =>
        h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.connectionId, row.id)),
        );
      expect(await rows()).toHaveLength(1);
      // These bytes decode to the correctly signed text above,
      // but are not the bytes the provider signed. Reject before verification
      // rather than admitting a second receipt with a different content hash.
      const malformed = Buffer.concat([
        Buffer.from(`${prefix}{"id":42,"name":"Zoë `),
        Buffer.from([0xff]),
        Buffer.from('"}}'),
      ]);
      expect(malformed.toString('utf8')).toBe(body);
      const rejected = await send(malformed, 'malformed', body);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: { message: 'Webhook JSON must be valid UTF-8.' },
      });
      expect(await rows()).toHaveLength(1);
      expect((await rows())[0]?.payload).toEqual(JSON.parse(body));
      expect((await send('{"user":{"id":43}}', 'first')).status).toBe(202);
      expect(await rows()).toHaveLength(2);
    },
  );
  it('answers a signed Bettermode challenge before hydration and deduplicates event IDs', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'bettermode',
          config: { networkId: 'network' },
          credentials: { clientId: 'client', clientSecret: 'client-secret', signingSecret: secret },
        },
        bettermodeConnector as unknown as Connector,
      ),
    );
    const path = `/webhooks/bettermode/${row.id}`;
    const send = (value: unknown, valid = true) => {
      const body = JSON.stringify(value),
        timestamp = String(Date.now());
      return h.request(path, {
        method: 'POST',
        token: null,
        body,
        headers: {
          'x-bettermode-request-timestamp': timestamp,
          'x-bettermode-signature': createHmac('sha256', valid ? secret : 'wrong')
            .update(`${timestamp}:${body}`)
            .digest('hex'),
        },
      });
    };
    const network = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No network before acknowledgement'));
    try {
      const challenge = {
        networkId: 'network',
        context: 'NETWORK',
        type: 'TEST',
        data: { challenge: 'prove-it' },
      };
      expect((await send(challenge, false)).status).toBe(401);
      expect((await send({ ...challenge, data: {} })).status).toBe(400);
      const accepted = await send(challenge);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({
        type: 'TEST',
        status: 'SUCCEEDED',
        data: { challenge: 'prove-it' },
      });
      const subscription = {
        networkId: 'network',
        context: 'NETWORK',
        type: 'SUBSCRIPTION',
        data: {
          id: 'delivery-1',
          name: 'reaction.added',
          time: '2026-09-13T10:00:00Z',
          actor: { id: 'member-1' },
          object: { postId: 'post-1', reaction: '+1' },
        },
      };
      const first = await send(subscription);
      expect(first.status).toBe(202);
      const receipt = (await first.json()) as Record<string, unknown>;
      expect(await (await send(subscription)).json()).toEqual({ ...receipt, duplicate: true });
      const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, row.id)),
      );
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.providerEventId === 'delivery-1')?.status).toBe('received');
      expect(rows.some((r) => r.status === 'ignored')).toBe(true);
      expect(JSON.stringify(rows.map((r) => r.headers))).not.toMatch(/signature|client-secret/);
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });
  it('verifies bytes before durable acknowledgement and deduplicates without calling the vendor', async () => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No network before ack'));
    try {
      const body = '{"user":{"userID":1}}',
        path = `/webhooks/vanilla/${id}`;
      const headers = {
        'x-vanilla-signature': `sha1=${createHmac('sha1', secret).update(body).digest('hex')}`,
        'x-vanilla-event': 'user_update',
      };
      expect(
        (await h.request(path, { method: 'POST', body: `${body} `, headers, token: null })).status,
      ).toBe(401);
      expect(
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
        ),
      ).toEqual([]);
      const first = await h.request(path, { method: 'POST', body, headers, token: null });
      expect(first.status).toBe(202);
      const receipt = (await first.json()) as {
        inbound_event_id: string;
        duplicate: boolean;
        ok: boolean;
      };
      const second = await h.request(path, {
        method: 'POST',
        body,
        headers: { ...headers, 'x-vanilla-id': 'a-different-delivery-attempt' },
        token: null,
      });
      expect(await second.json()).toEqual({ ...receipt, duplicate: true });
      for (const event of [
        'user_delete',
        'user_update_a',
        'user_update_b',
        'discussion_delete',
        '',
      ]) {
        const replay = await h.request(path, {
          method: 'POST',
          body,
          headers: { ...headers, 'x-vanilla-event': event },
          token: null,
        });
        expect(await replay.json()).toEqual({ ...receipt, duplicate: true });
      }
      const receipts = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
      );
      expect(receipts).toHaveLength(1);
      const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
      );
      expect(stored?.headers).toMatchObject({ 'x-vanilla-event': 'user_update' });
      expect(stored?.headers).not.toHaveProperty('x-vanilla-signature');
      expect(
        await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.identities)),
      ).toEqual([]);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
    }
  });
  it('preserves Gainsight subscription identity through intake without retaining Basic Auth', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'gainsight-cc',
          config: { baseUrl: 'https://community.example' },
          credentials: {
            clientId: 'client',
            clientSecret: 'client-secret',
            webhookUsername: 'hook',
            webhookSecret: secret,
          },
        },
        gainsightCcConnector as unknown as Connector,
      ),
    );
    for (const event of ['article.Created', 'article.Published']) {
      const response = await h.request(`/webhooks/gainsight-cc/${row.id}?event=${event}`, {
        method: 'POST',
        body: '{"id":5}',
        headers: { authorization: `Basic ${Buffer.from(`hook:${secret}`).toString('base64')}` },
        token: null,
      });
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ duplicate: false });
    }
    const receipts = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, row.id)),
    );
    expect(receipts.map((receipt) => receipt.headers['x-ocmgr-provider-event']).sort()).toEqual([
      'article.Created',
      'article.Published',
    ]);
    expect(receipts.every((receipt) => !('authorization' in receipt.headers))).toBe(true);
  });
  it('removes a configured Bevy secret even when its header name is otherwise retained metadata', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'bevy',
          config: {
            baseUrl: 'https://community.example',
            webhookHeader: 'x-github-delivery',
            resourcePaths: {
              chapters: '/api/test-chapters/',
              chapterMembers: '/api/test-chapters/{chapterId}/members/',
              events: '/api/test-events/',
              attendees: '/api/test-events/{eventId}/attendees/',
            },
          },
          credentials: { apiKey: 'api-key', webhookSecret: secret },
        },
        bevyConnector as unknown as Connector,
      ),
    );
    const response = await h.request(`/webhooks/bevy/${row.id}`, {
      method: 'POST',
      body: '{}',
      headers: { 'x-github-delivery': secret },
      token: null,
    });
    expect(response.status).toBe(202);
    const [receipt] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, row.id)),
    );
    expect(receipt?.headers).not.toHaveProperty('x-github-delivery');
    expect(JSON.stringify(receipt?.headers)).not.toContain(secret);
  });
  it('routes Discourse through authenticated intake and retains provenance through secret rotation', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'discourse',
          config: { baseUrl: 'https://forum.example' },
          credentials: {
            apiKey: 'test-key',
            apiUsername: 'system',
            webhookSecret: secret,
            webhookUrlSecret: discourseReceiverSecret,
          },
        },
        discourseConnector as unknown as Connector,
      ),
    );
    const body = JSON.stringify({ user: { id: 42, username: 'ada', name: 'Ada', active: true } });
    const headers = {
      'x-discourse-event-signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      'x-discourse-event': 'user_created',
      'x-discourse-event-id': '42',
      'x-discourse-instance': 'https://forum.example',
    };
    const path = discourseWebhookPath(row.id);
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No provider I/O'));
    try {
      for (const invalid of [
        { ...headers, 'x-discourse-event-signature': 'sha256=bad' },
        { ...headers, 'x-discourse-instance': 'https://other.example' },
      ])
        expect(
          (await h.request(path, { method: 'POST', body, headers: invalid, token: null })).status,
        ).toBe(401);
      expect(
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.connectionId, row.id)),
        ),
      ).toEqual([]);
      const accepted = await h.request(path, { method: 'POST', body, headers, token: null });
      expect(accepted.status).toBe(202);
      const receipt = (await accepted.json()) as { inbound_event_id: string };
      expect(
        await (await h.request(path, { method: 'POST', body, headers, token: null })).json(),
      ).toMatchObject({ inbound_event_id: receipt.inbound_event_id, duplicate: true });
      await h.t.db.tenant(h.workspaceId, (tx) =>
        setCredentials(tx, row.id, { webhookSecret: 'rotated-key' }),
      );
      await processInbound(
        h.t.db,
        h.workspaceId,
        receipt.inbound_event_id,
        nativeInboundPrepare(h.t.db),
      );
      const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
      );
      expect(stored?.status).toBe('processed');
      expect(stored?.headers).toMatchObject({
        'x-discourse-instance': 'https://forum.example',
        'x-discourse-event': 'user_created',
      });
      expect(stored?.headers).not.toHaveProperty('x-discourse-event-signature');
      const accounts = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.identities).where(eq(schema.identities.connectionId, row.id)),
      );
      expect(accounts).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });

  it('binds a reused Discourse HMAC secret to each connection receiver URL', async () => {
    const receiverA = 'discourse-connection-a-receiver-secret-value';
    const receiverB = 'discourse-connection-b-receiver-secret-value';
    const createDiscourse = (baseUrl: string, webhookUrlSecret: string) =>
      h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'discourse',
            config: { baseUrl },
            credentials: {
              apiKey: 'test-key',
              apiUsername: 'system',
              webhookSecret: secret,
              webhookUrlSecret,
            },
          },
          discourseConnector as unknown as Connector,
        ),
      );
    const connectionA = await createDiscourse('https://forum-a.example', receiverA);
    const connectionB = await createDiscourse('https://forum-b.example', receiverB);
    const body = JSON.stringify({ user: { id: 42, username: 'ada', active: true } });
    const headers = {
      'x-discourse-event-signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      'x-discourse-event': 'user_created',
      'x-discourse-event-id': 'shared-key-attempt',
      // The unsigned provenance header is deliberately absent, as in the reported attack.
    };
    for (const path of [
      `/webhooks/discourse/${connectionB.id}`,
      `/webhooks/discourse/${connectionB.id}/${receiverA}`,
    ]) {
      expect(
        (
          await h.request(path, {
            method: 'POST',
            body,
            headers,
            token: null,
          })
        ).status,
      ).toBe(401);
    }
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.connectionId, connectionB.id)),
      ),
    ).toEqual([]);
    expect(
      (
        await h.request(`/webhooks/discourse/${connectionB.id}/${receiverB}`, {
          method: 'POST',
          body,
          headers,
          token: null,
        })
      ).status,
    ).toBe(202);
    expect(connectionA.id).not.toBe(connectionB.id);
  });

  it.each([
    { config: {}, user: { staged: true }, kept: false },
    { config: { includeStaged: true }, user: { staged: true }, kept: true },
    { config: { includeSuspended: false }, user: { suspended_at: '2026-10-01' }, kept: false },
    { config: {}, user: { suspended_at: '2026-10-01' }, kept: true },
  ])(
    'applies Discourse profile selection to the receipt with $config and $user',
    async ({ config, user, kept }) => {
      const row = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'discourse',
            config: { baseUrl: 'https://forum.example', ...config },
            credentials: {
              apiKey: 'test-key',
              apiUsername: 'system',
              webhookSecret: secret,
              webhookUrlSecret: discourseReceiverSecret,
            },
          },
          discourseConnector as unknown as Connector,
        ),
      );
      const profile = { user: { id: 42, username: 'ada', email: 'ada@example.test', ...user } };
      const body = JSON.stringify(profile);
      const accepted = await h.request(discourseWebhookPath(row.id), {
        method: 'POST',
        body,
        token: null,
        headers: {
          'x-discourse-event-signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
          'x-discourse-event': 'user_updated',
          'x-discourse-event-id': '12',
          'x-discourse-instance': 'https://forum.example',
        },
      });
      expect(accepted.status).toBe(202);
      const { inbound_event_id } = (await accepted.json()) as { inbound_event_id: string };
      const [receipt] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, inbound_event_id)),
      );
      if (kept) expect(receipt).toMatchObject({ payload: profile, redactedAt: null });
      else
        expect(receipt).toMatchObject({
          status: 'ignored',
          payload: null,
          rawPayload: null,
          headers: {},
        });
    },
  );

  /**
   * Discourse personal messages ingest nothing and must be archived without
   * their raw payload. Otherwise `get_inbound_event` could expose the message
   * for 30 days, and a receipt naming nobody could not be reached by erasure.
   */
  it('drops the transport copy of a Discourse personal message at receipt', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'discourse',
          config: { baseUrl: 'https://forum.example' },
          credentials: {
            apiKey: 'test-key',
            apiUsername: 'system',
            webhookSecret: secret,
            webhookUrlSecret: discourseReceiverSecret,
          },
        },
        discourseConnector as unknown as Connector,
      ),
    );
    const body = JSON.stringify({
      post: {
        id: 901,
        topic_id: 77,
        post_number: 1,
        topic_archetype: 'private_message',
        topic_title: 'About your contract',
        raw: 'A private note',
        cooked: '<p>A private note</p>',
        user_id: 42,
        username: 'ada',
        created_at: '2026-10-01T09:00:00.000Z',
      },
    });
    const headers = {
      'x-discourse-event-signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      'x-discourse-event': 'post_created',
      'x-discourse-event-id': '9001',
      'x-discourse-instance': 'https://forum.example',
    };
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No provider I/O'));
    try {
      const accepted = await h.request(discourseWebhookPath(row.id), {
        method: 'POST',
        body,
        headers,
        token: null,
      });
      expect(accepted.status).toBe(202);
      const receipt = (await accepted.json()) as { inbound_event_id: string };
      const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
      );
      expect(stored).toMatchObject({
        status: 'ignored',
        headers: {},
        contentType: 'application/octet-stream',
        error: DISCOURSE_PM_DISCARDED,
        payload: null,
        rawPayload: null,
      });
      expect(stored?.redactedAt).not.toBeNull();
      const [activity] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.activityEvents)
          .where(eq(schema.activityEvents.connectionId, row.id)),
      );
      expect(activity?.n).toBe(0);
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });
  /**
   * Recognise Discourse personal messages from the body before deferring a
   * stopped connection, so a paused connection cannot retain their raw bytes
   * until the 30-day sweep.
   */
  it('drops a Discourse personal message while its connection is paused', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'discourse',
          config: { baseUrl: 'https://paused-forum.example' },
          credentials: {
            apiKey: 'test-key',
            apiUsername: 'system',
            webhookSecret: secret,
            webhookUrlSecret: discourseReceiverSecret,
          },
        },
        discourseConnector as unknown as Connector,
      ),
    );
    const body = JSON.stringify({
      topic: {
        id: 78,
        title: 'Between the two of us',
        archetype: 'private_message',
        user_id: 42,
        created_at: '2026-10-01T09:00:00.000Z',
      },
    });
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No provider I/O'));
    try {
      // A legacy undispatched receipt may still contain a personal-message payload.
      const legacy = await h.t.db.tenant(h.workspaceId, async (tx) => {
        await tx
          .insert(schema.workspaceSettings)
          .values({ privacy: { events_include_personal_data: true } })
          .onConflictDoUpdate({
            target: schema.workspaceSettings.workspaceId,
            set: { privacy: { events_include_personal_data: true } },
          });
        await tx
          .update(schema.connections)
          .set({ status: 'paused' })
          .where(eq(schema.connections.id, row.id));
        const [receipt] = await tx
          .insert(schema.inboundEvents)
          .values({
            connectionId: row.id,
            providerEventId: 'legacy-pm',
            verified: true,
            rawPayload: Buffer.from(body),
          })
          .returning({ id: schema.inboundEvents.id });
        if (!receipt) throw new Error('No legacy receipt');
        return receipt.id;
      });
      const inspected = await h.json(`/v1/inbound/${legacy}`, { token: h.readToken });
      expect(inspected).toMatchObject({ payloadVisible: false });
      expect(inspected).not.toHaveProperty('rawPayload');
      await processInbound(h.t.db, h.workspaceId, legacy, nativeInboundPrepare(h.t.db));
      const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, legacy)),
      );
      expect(stored).toMatchObject({
        status: 'ignored',
        error: DISCOURSE_PM_DISCARDED,
        payload: null,
        rawPayload: null,
      });
      expect(stored?.redactedAt).not.toBeNull();
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });
});
