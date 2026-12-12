import { createHash, randomBytes } from 'node:crypto';
import { CONNECTORS } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  connectionSummary,
  createConnection,
  getInbound,
  processInbound,
  setCredentials,
  setupStatus,
  updateConnection,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createPieceConnector,
  pieceMapping,
  signWebhook,
} from '../../../packages/pieces/host/src/index.js';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('piece public surfaces', () => {
  let h: ApiHarness, connection: string;
  const secret = 'piece-webhook-secret-of-at-least-32-chars';
  const original = CONNECTORS['piece:posthog'];
  const logs: unknown[] = [];
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `pieces:${randomBytes(32).toString('base64')}`);
    h = await apiHarness({ requestLog: (_line, fields) => logs.push(fields) });
    const mapping = structuredClone(pieceMapping('posthog'));
    mapping.piece.triggers = [
      { name: 'fixture', kind: 'WEBHOOK', stream: 'persons', cadence_minutes: 15 },
    ];
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, input) => ({
        ok: true,
        result: [(input.payload as { body: unknown }).body],
        store: { received: true },
      }),
    });
    CONNECTORS['piece:posthog'] = connector as unknown as Connector;
    connection = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:posthog',
            config: { projectId: '1' },
            credentials: { apiKey: 'key', secret },
          },
          connector as unknown as Connector,
        ),
      )
    ).id;
  });
  afterAll(async () => {
    if (original) CONNECTORS['piece:posthog'] = original;
    await h?.close();
    vi.unstubAllEnvs();
  });
  it('makes pin inventory admin-only', async () => {
    expect((await h.request('/v1/pieces', { token: h.readToken })).status).toBe(403);
    const result = await h.json<{ pieces: { kind: string }[] }>('/v1/pieces', {
      token: h.adminToken,
    });
    // Both directions: the seven a connection ingests through,
    // and the five a sink writes through. All twelve are pinned, installed into
    // the image and inspected by the same code, so an inventory that showed
    // only the read half would be an inventory nobody could check a sink pin in.
    expect(result.pieces.map((p) => p.kind)).toEqual([
      'piece:calendly',
      'piece:hubspot',
      'piece:posthog',
      'piece:reddit',
      'piece:typeform',
      'piece:youtube',
      'piece:zoom',
      'piece:google-sheets',
      'piece:postgres',
      'piece:s3',
      'piece:salesforce',
      'piece:snowflake',
    ]);
  });
  it('exposes no webhook intake for a poll-only mapping', async () => {
    const id = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:reddit',
            config: { subreddit: 'community' },
            credentials: { secret },
          },
          CONNECTORS['piece:reddit'] as Connector,
        ),
      )
    ).id;
    const reply = await h.request(`/webhooks/piece/${id}/${secret}`, {
      method: 'POST',
      token: null,
      body: '{}',
    });
    expect(reply.status).toBe(404);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
      ),
    ).toEqual([]);
  });

  it('keeps Typeform intake, receipt inspection and queued work within the current selection', async () => {
    const signingKey = randomBytes(32).toString('hex');
    const kind = 'piece:typeform';
    const connector = CONNECTORS[kind] as Connector;
    const connection = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind,
          config: { form_id: 'FormAA' },
          credentials: { access_token: 'token', secret, webhookSigningKey: signingKey },
        },
        connector,
      ),
    );
    const deliver = async (form: string, token: string) => {
      const raw = Buffer.from(
        JSON.stringify({
          form_response: {
            form_id: form,
            token,
            submitted_at: '2026-09-20T09:00:00Z',
          },
        }),
      );
      const res = await h.request(`/webhooks/piece/${connection.id}/${secret}`, {
        method: 'POST',
        token: null,
        body: raw,
        headers: signWebhook('typeform', signingKey, raw, Date.now()),
      });
      expect(res.status).toBe(202);
      return ((await res.json()) as { inbound_event_id: string }).inbound_event_id;
    };
    const detail = (id: string) => h.t.db.tenant(h.workspaceId, (tx) => getInbound(tx, id));
    const work = (id: string) =>
      processInbound(h.t.db, h.workspaceId, id, nativeInboundPrepare(h.t.db));
    const queued = await deliver('FormAA', 'first');
    expect(await detail(queued)).toMatchObject({ status: 'received', redacted: false });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: { form_id: 'FormBB' },
        connectorFor: () => connector,
      }),
    );
    expect(await detail(queued)).toMatchObject({ payloadVisible: false, sizeBytes: null });
    await work(queued);
    for (const id of [queued, await deliver('FormAA', 'late')]) {
      expect(await detail(id)).toMatchObject({
        status: 'ignored',
        redacted: true,
        payloadVisible: false,
      });
    }
    const selected = await deliver('FormBB', 'current');
    await work(selected);
    expect(await detail(selected)).toMatchObject({ status: 'processed', redacted: false });
  });
  it('authenticates before persistence, redacts secret paths and replays into the graph', async () => {
    const path = `/webhooks/piece/${connection}`;
    expect(
      (await h.request(`${path}/wrong`, { method: 'POST', body: '{}', token: null })).status,
    ).toBe(404);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.connectionId, connection)),
      ),
    ).toEqual([]);
    const raw = JSON.stringify({
      distinct_ids: ['person-1'],
      properties: { name: 'Ada', email: 'ada@example.test' },
    });
    const response = await h.request(`${path}/${secret}`, {
      method: 'POST',
      body: raw,
      token: null,
    });
    expect(response.status).toBe(202);
    const receipt = (await response.json()) as { inbound_event_id: string };
    const effects = await processInbound(
      h.t.db,
      h.workspaceId,
      receipt.inbound_event_id,
      nativeInboundPrepare(h.t.db),
    );
    expect(effects?.identityIds).toHaveLength(1);
    const observations = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.observations),
    );
    expect(observations.some((o) => o.value === 'ada@example.test' && !o.verified)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(JSON.stringify(logs)).not.toContain('/wrong');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      updateConnection(tx, {
        connectionId: connection,
        config: { enabled: false },
        connectorFor: () => CONNECTORS['piece:posthog'],
      }),
    );
    expect(
      (await h.request(`${path}/${secret}`, { method: 'POST', body: raw, token: null })).status,
    ).toBe(404);
  });

  it('keeps Calendly current cancellation metadata when replaying an older signed booking', async () => {
    const originalCalendly = CONNECTORS['piece:calendly'];
    const eventUri = 'https://api.calendly.com/scheduled_events/EV-REPLAY';
    let current = {
      uri: eventUri,
      event_memberships: [{ user: 'https://api.calendly.com/users/U-1' }],
      name: 'Original title',
      status: 'active',
      start_time: '2026-11-02T14:30:00Z',
      end_time: '2026-11-02T15:00:00Z',
    };
    const connector = createPieceConnector(pieceMapping('calendly'), {
      invoke: async (_mapping, input) => {
        expect(input.kind).toBe('action');
        expect(input.propsValue?.url).toEqual({ url: '/scheduled_events/EV-REPLAY' });
        return { ok: true, result: { status: 200, body: { resource: current } }, store: {} };
      },
    }) as unknown as Connector;
    CONNECTORS['piece:calendly'] = connector;
    try {
      const signingKey = randomBytes(32).toString('hex');
      const { id } = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:calendly',
            config: {
              user: 'https://api.calendly.com/users/U-1',
              organization: 'https://api.calendly.com/organizations/O-1',
            },
            credentials: { apiKey: 'fixture-token', secret, webhookSigningKey: signingKey },
          },
          connector,
        ),
      );
      const raw = JSON.stringify({
        event: 'invitee.created',
        created_at: '2026-11-01T09:00:00Z',
        payload: {
          uri: `${eventUri}/invitees/INV-REPLAY`,
          email: 'synthetic@example.test',
          name: 'Synthetic attendee',
          scheduled_event: { ...current },
        },
      });
      const response = await h.request(`/webhooks/piece/${id}/${secret}`, {
        method: 'POST',
        body: raw,
        token: null,
        headers: {
          'content-type': 'application/json',
          ...signWebhook('calendly', signingKey, Buffer.from(raw), Date.now()),
        },
      });
      expect(response.status).toBe(202);
      const receipt = (await response.json()) as { inbound_event_id: string };
      await processInbound(
        h.t.db,
        h.workspaceId,
        receipt.inbound_event_id,
        nativeInboundPrepare(h.t.db),
      );
      current = { ...current, status: 'canceled', name: 'Current cancelled title' };
      const replay = await h.request(`/v1/inbound/${receipt.inbound_event_id}/replay`, {
        method: 'POST',
        body: '{}',
      });
      expect(replay.status).toBe(202);
      const copy = (await replay.json()) as { inbound_event_id: string };
      await processInbound(
        h.t.db,
        h.workspaceId,
        copy.inbound_event_id,
        nativeInboundPrepare(h.t.db),
      );
      const eventRows = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.communityEvents).where(eq(schema.communityEvents.connectionId, id)),
      );
      expect(eventRows).toHaveLength(1);
      expect(eventRows[0]).toMatchObject({ status: 'cancelled', title: 'Current cancelled title' });
      const activity = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.activityEvents).where(eq(schema.activityEvents.connectionId, id)),
      );
      expect(activity).toHaveLength(1);
      expect(activity[0]).toMatchObject({
        type: 'event_registered',
      });
      expect(activity[0]?.occurredAt.toISOString()).toBe('2026-11-01T09:00:00.000Z');
      const replayRow = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, copy.inbound_event_id)),
      );
      expect(replayRow[0]).toMatchObject({
        status: 'processed',
        replayedFrom: receipt.inbound_event_id,
      });
    } finally {
      if (originalCalendly) CONNECTORS['piece:calendly'] = originalCalendly;
    }
  });

  it.each([
    ['piece:typeform', 'typeform', { form_id: 'lT4Z3j' }],
    [
      'piece:calendly',
      'calendly',
      {
        user: 'https://api.calendly.com/users/U-1',
        organization: 'https://api.calendly.com/organizations/O-1',
      },
    ],
  ] as const)(
    '%s rejects rotation during upload and fences rotation after credentials load',
    async (kind, scheme, config) => {
      const credentials = {
        access_token: 'k',
        apiKey: 'k',
        secret: randomBytes(24).toString('hex'),
        webhookSigningKey: randomBytes(32).toString('hex'),
      };
      const nextCredentials = {
        ...credentials,
        webhookSigningKey: randomBytes(32).toString('hex'),
      };
      const { id } = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(tx, { kind, config, credentials }, CONNECTORS[kind] as Connector),
      );
      const path = `/webhooks/piece/${id}/${credentials.secret}`;
      const raw = Buffer.from(
        JSON.stringify(
          scheme === 'typeform'
            ? {
                event_type: 'form_response',
                form_response: { form_id: 'lT4Z3j', token: 'rotation', answers: [] },
              }
            : {
                event: 'invitee.created',
                payload: {
                  uri: 'x/invitees/ROTATION',
                  email: 'x@example.com',
                  scheduled_event: {
                    event_memberships: [{ user: 'https://api.calendly.com/users/U-1' }],
                  },
                },
              },
        ),
      );
      const rows = () =>
        h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
        );
      // Intake now reads the body before loading credentials, so a rotation
      // during upload verifies against the new key and rejects the old signature.
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, nextCredentials));
            controller.enqueue(raw);
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const init = {
        method: 'POST',
        token: null,
        body,
        duplex: 'half' as const,
        headers: signWebhook(scheme, credentials.webhookSigningKey, raw, Date.now()),
      };
      expect((await h.request(path, init)).status).toBe(401);
      expect(await rows()).toEqual([]);

      // Reset the key, then rotate after the gateway loads its credential
      // snapshot. Run the real verifier against that snapshot: verification
      // succeeds, but the receipt fence must still refuse the stale key.
      await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, credentials));
      const connector = CONNECTORS[kind] as Connector;
      const verify = connector.verifyWebhook as NonNullable<Connector['verifyWebhook']>;
      const verification = vi
        .spyOn(connector, 'verifyWebhook')
        .mockImplementationOnce(async (ctx, request) => {
          await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, nextCredentials));
          return verify(ctx, request);
        });
      try {
        expect((await h.request(path, { ...init, body: raw })).status).toBe(409);
        expect(verification).toHaveBeenCalledOnce();
      } finally {
        verification.mockRestore();
      }
      expect(await rows()).toEqual([]);
      expect(
        (
          await h.request(path, {
            method: 'POST',
            token: null,
            body: raw,
            headers: signWebhook(scheme, credentials.webhookSigningKey, raw, Date.now()),
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await h.request(path, {
            method: 'POST',
            token: null,
            body: raw,
            headers: signWebhook(scheme, nextCredentials.webhookSigningKey, raw, Date.now()),
          })
        ).status,
      ).toBe(202);
      expect(await rows()).toHaveLength(1);
    },
  );

  /*
   * The gateway secret is the only thing a HubSpot delivery proves, so a
   * guessable value such as `hubspot` is unsafe. Short secrets are refused on
   * storage, and any already stored are refused at the gateway as if wrong.
   */
  it('refuses a short gateway secret when stored, and at the gateway', async () => {
    const connector = CONNECTORS['piece:posthog'] as Connector;
    const short = 'hubspot-webhook';
    await expect(
      h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:posthog',
            name: 'short secret',
            config: { projectId: '2' },
            credentials: { apiKey: 'key', secret: short },
          },
          connector,
        ),
      ),
    ).rejects.toThrow(/at least 32 characters/);
    const id = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:posthog',
            name: 'stored before the floor',
            config: { projectId: '3' },
            credentials: { apiKey: 'key', secret },
          },
          connector,
        ),
      )
    ).id;
    await expect(
      h.t.db.tenant(h.workspaceId, (tx) =>
        updateConnection(tx, {
          connectionId: id,
          config: {},
          credentials: { secret: short },
          connectorFor: () => connector,
        }),
      ),
    ).rejects.toThrow(/at least 32 characters/);
    // A secret stored by an earlier release, under the floor.
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, id, { apiKey: 'key', secret: short }),
    );
    const before = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents),
    );
    expect(
      (
        await h.request(`/webhooks/piece/${id}/${short}`, {
          method: 'POST',
          body: JSON.stringify({ distinct_ids: ['person-2'] }),
          token: null,
        })
      ).status,
    ).toBe(404);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.inboundEvents)),
    ).toHaveLength(before.length);
    // The refusal is visible without anyone running verify. A delivery
    // carrying the matching short secret records it on the
    // connection, once; a flood of them does not write again.
    const state = () =>
      h.t.db.tenant(h.workspaceId, async (tx) => {
        const [row] = await tx
          .select({
            ok: schema.connections.lastVerifyOk,
            at: schema.connections.lastVerifyAt,
            detail: schema.connections.lastVerifyDetail,
          })
          .from(schema.connections)
          .where(eq(schema.connections.id, id));
        return row;
      });
    // The record is not awaited by the response (it would time the secret):
    // wait for it to land.
    const settled = async () => {
      for (let i = 0; i < 50; i++) {
        const row = await state();
        if (row?.ok === false) return row;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return state();
    };
    const recorded = await settled();
    expect(recorded?.ok).toBe(false);
    expect(JSON.stringify(recorded?.detail)).toContain('shorter than 32 characters');
    expect(JSON.stringify(recorded?.detail)).not.toContain(short);
    await h.request(`/webhooks/piece/${id}/${short}`, {
      method: 'POST',
      body: '{}',
      token: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await state())?.at).toEqual(recorded?.at);
    // A verify result that already reports the short secret, beside a refused
    // credential, is not overwritten by the gateway's bare message.
    expect(
      (recorded?.detail as { details?: Record<string, unknown> } | undefined)?.details,
    ).toMatchObject({
      gatewaySecret: 'too_short',
    });
    const fromVerify = {
      ok: false,
      message: 'secret too short. Separately: The piece rejected these credentials.',
      details: { gatewaySecret: 'too_short', credentialsAccepted: false },
    };
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastVerifyOk: false, lastVerifyDetail: fromVerify })
        .where(eq(schema.connections.id, id)),
    );
    await h.request(`/webhooks/piece/${id}/${short}`, { method: 'POST', body: '{}', token: null });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await state())?.detail).toEqual(fromVerify);
    // A wrong secret proves nothing about this connection and records nothing.
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastVerifyOk: true, lastVerifyDetail: { ok: true, message: 'fine', details: {} } })
        .where(eq(schema.connections.id, id)),
    );
    await h.request(`/webhooks/piece/${id}/not-${short}`, {
      method: 'POST',
      body: '{}',
      token: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await state())?.ok).toBe(true);
    // Setup status and the connection read report the stored length warning.
    const status = await h.t.db.tenant(h.workspaceId, (tx) =>
      setupStatus(tx, {
        connectorFor: () => connector,
        credentialsFor: (_c, stored) => stored,
        publicUrl: 'https://ocmgr.test',
      }),
    );
    const mine = status.connections.find((row) => row.id === id);
    expect(mine?.warnings).toEqual([expect.stringContaining('shorter than 32 characters')]);
    expect(JSON.stringify(mine)).not.toContain(short);
    const summary = await h.t.db.tenant(h.workspaceId, (tx) =>
      connectionSummary(tx, id, () => connector),
    );
    expect(summary.warnings).toEqual([expect.stringContaining('shorter than 32 characters')]);
    // A long secret clears the warning.
    await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, { apiKey: 'key', secret }));
    const after = await h.t.db.tenant(h.workspaceId, (tx) =>
      connectionSummary(tx, id, () => connector),
    );
    expect(after.warnings).toEqual([]);
  });

  // A piece connection whose mapping is absent resolves to no connector;
  // its short secret is still refused.
  it('refuses a short secret on a piece connection this build has no mapping for', async () => {
    const short = 'retired-piece-hook';
    const id = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'generic',
          name: 'retired piece',
          config: { connector: 'piece:retired', enabled: true },
        })
        .returning();
      if (!row) throw new Error('missing connection');
      await setCredentials(tx, row.id, { secret: short });
      return row.id;
    });
    const before = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents),
    );
    expect(
      (
        await h.request(`/webhooks/piece/${id}/${short}`, {
          method: 'POST',
          body: '{}',
          token: null,
        })
      ).status,
    ).toBe(404);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.inboundEvents)),
    ).toHaveLength(before.length);
  });

  /*
   * Typeform and Calendly: the host adds signing secrets to the pinned
   * triggers' subscriptions. The gateway URL is readable by anyone with the
   * vendor's webhook settings, so it is insufficient proof. The gateway refuses
   * a delivery whose HMAC does not verify with the connection's own key, before
   * anything is stored.
   */
  it.each([
    ['piece:typeform', 'typeform', { form_id: 'lT4Z3j' }],
    [
      'piece:calendly',
      'calendly',
      {
        user: 'https://api.calendly.com/users/U-1',
        organization: 'https://api.calendly.com/organizations/O-1',
      },
    ],
  ] as const)('%s refuses a delivery the vendor did not sign', async (kind, scheme, config) => {
    const urlSecret = randomBytes(24).toString('hex');
    const signingKey = randomBytes(32).toString('hex');
    const id = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind,
            config,
            credentials: {
              access_token: 'k',
              apiKey: 'k',
              secret: urlSecret,
              webhookSigningKey: signingKey,
            },
          },
          CONNECTORS[kind] as Connector,
        ),
      )
    ).id;
    const path = `/webhooks/piece/${id}/${urlSecret}`;
    const raw = JSON.stringify(
      scheme === 'typeform'
        ? {
            event_type: 'form_response',
            form_response: { form_id: 'lT4Z3j', token: 'forged', answers: [] },
          }
        : {
            event: 'invitee.created',
            payload: {
              uri: 'x/invitees/FORGED',
              email: 'x@example.com',
              scheduled_event: {
                event_memberships: [{ user: 'https://api.calendly.com/users/U-1' }],
              },
            },
          },
    );
    const rows = () =>
      h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
      );
    const post = (headers: Record<string, string>) =>
      h.request(path, {
        method: 'POST',
        body: raw,
        token: null,
        headers: { 'content-type': 'application/json', ...headers },
      });
    // The secret URL alone, a stranger's key, and a stale Calendly timestamp.
    expect((await post({})).status).toBe(401);
    expect(
      (
        await post(
          signWebhook(scheme, randomBytes(32).toString('hex'), Buffer.from(raw), Date.now()),
        )
      ).status,
    ).toBe(401);
    if (scheme === 'calendly')
      expect(
        (await post(signWebhook(scheme, signingKey, Buffer.from(raw), Date.now() - 600_000)))
          .status,
      ).toBe(401);
    expect(await rows()).toEqual([]);
    expect((await post(signWebhook(scheme, signingKey, Buffer.from(raw), Date.now()))).status).toBe(
      202,
    );
    expect(await rows()).toHaveLength(1);
    // A gateway retry retains the original provider HMAC; only Calendly's
    // intake freshness can be trusted after the native source authenticated it.
    const gatewayToken = 'synthetic-connection-specific-gateway-token';
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    const state = {
      url: `https://hooks.example.test/e/source/${urlSecret}`,
      sourceType: scheme.toUpperCase(),
      receiverConnectionId: id,
      receiverKind: kind,
      sourceAuthDigest: digest(signingKey),
      urlSecretDigest: digest(urlSecret),
      connectionId: 'conn_test',
      sourceId: 'src_test',
      destinationId: 'dst_test',
    };
    const credentials = {
      access_token: 'k',
      apiKey: 'k',
      secret: urlSecret,
      webhookSigningKey: signingKey,
      hookdeckDeliveryToken: gatewayToken,
      hookdeckState: JSON.stringify(state),
    };
    await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, credentials));
    const queued = {
      ...signWebhook(scheme, signingKey, Buffer.from(raw), Date.now() - 3_600_000),
      'x-ocmgr-gateway-token': gatewayToken,
    };
    expect((await post(queued)).status).toBe(202);
    expect(await rows()).toHaveLength(1); // transport replay deduplicates
    expect((await rows())[0]?.observedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(
      (await h.request(path, { method: 'POST', body: `${raw} `, token: null, headers: queued }))
        .status,
    ).toBe(401);
    expect((await post({ 'x-ocmgr-gateway-token': gatewayToken })).status).toBe(401);
    expect(
      (
        await h.request(`/webhooks/piece/${id}/wrong`, {
          method: 'POST',
          body: raw,
          token: null,
          headers: queued,
        })
      ).status,
    ).toBe(404);
    if (scheme === 'calendly') {
      expect((await post({ ...queued, 'x-ocmgr-gateway-token': 'forged' })).status).toBe(401);
      for (const change of [
        { sourceType: 'WEBHOOK' },
        { sourceAuthDigest: digest('rotated') },
        { urlSecretDigest: digest('rotated') },
        { receiverConnectionId: 'another' },
      ]) {
        await h.t.db.tenant(h.workspaceId, (tx) =>
          setCredentials(tx, id, {
            ...credentials,
            hookdeckState: JSON.stringify({ ...state, ...change }),
          }),
        );
        expect((await post(queued)).status).toBe(401);
      }
      await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, credentials));
      const { 'x-ocmgr-gateway-token': _, ...directOld } = queued;
      expect((await post(directOld)).status).toBe(401);
    }
    // And the signature never stands in for the URL's secret.
    expect(
      (
        await h.request(`/webhooks/piece/${id}/wrong`, {
          method: 'POST',
          body: raw,
          token: null,
          headers: signWebhook(scheme, signingKey, Buffer.from(raw), Date.now()),
        })
      ).status,
    ).toBe(404);
  });
});
