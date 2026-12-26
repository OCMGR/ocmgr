import { createHash, randomBytes } from 'node:crypto';
import { mappingById } from '@ocmgr/connector-catalogue';
import { type Connector, supportsWebhookSetup } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { analyticsRefreshJob } from '../src/analytics-jobs.js';
import { readCredentials, setCredentials } from '../src/connections.js';
import { loadCredentialRow, saveMintedCredentials } from '../src/credentials.js';
import { classifyError } from '../src/errors.js';
import {
  GATEWAY_HEADER,
  gatewayCalendlyClock,
  gatewayRotationStatus,
  gatewaySlackClock,
  hookdeckClient,
  prepareConnectionWebhook,
  preparedPieceWebhookUrl,
  sweepGatewayRotations,
  trustedGatewayDelivery,
  type WebhookOptions,
  WebhookSetupBusyError,
} from '../src/hookdeck.js';
import { urlSecretWarnings } from '../src/url-secret.js';

const customUrl = 'https://hooks.community.test/e/webhook-source';
/**
 * `updateDestination`'s request body in the public schema, strict as the schema is:
 * `additionalProperties: false` at each level, and API-key auth as its own shape.
 */
const DestinationWrite = z.strictObject({
  name: z
    .string()
    .regex(/^[A-z0-9-_]+$/)
    .max(155)
    .optional(),
  type: z.enum(['HTTP', 'CLI', 'MOCK_API']).optional(),
  description: z.string().max(500).nullable().optional(),
  config: z.strictObject({
    url: z.url(),
    delivery_policy: z.record(z.string(), z.unknown()).optional(),
    path_forwarding_disabled: z.boolean().optional(),
    http_method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).nullable().optional(),
    auth_type: z.literal('API_KEY'),
    // OCMGR always sends all three; a write missing one would change the header.
    auth: z.strictObject({
      key: z.string(),
      api_key: z.string(),
      to: z.enum(['header', 'query']),
    }),
    delivery_timeout: z.int().min(1).max(900).nullable().optional(),
  }),
});
/**
 * A gateway shaped like the public schema: a destination's auth comes back only
 * for `include=config.auth`, on a GET, and even then in the form `authView` says.
 */
function gateway(authView: 'plaintext' | 'redacted' | 'omitted' = 'plaintext') {
  const calls: {
    path: string;
    search: string;
    body: { name?: string; type?: string; rules?: Record<string, unknown>[] } | undefined;
  }[] = [];
  let source = { id: 'src_1', url: customUrl, type: 'SLACK', authenticated: true };
  let destination: { id: string; type: string; config: Record<string, unknown> } | undefined;
  let connection: Record<string, unknown> = {};
  let connectionGone = false;
  let projectSources: { team_id: string }[] = [];
  const view = (withAuth: boolean) => {
    if (!destination) return {};
    const { auth, ...config } = destination.config;
    if (!withAuth || authView === 'omitted') return { ...destination, config };
    return {
      ...destination,
      config: {
        ...config,
        auth: authView === 'redacted' ? { ...(auth as object), api_key: '••••••••' } : auth,
      },
    };
  };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const target = new URL(String(url));
    const path = target.pathname.split('/').at(-1) ?? '';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, search: target.search, body });
    if (!body) {
      if (path === 'conn_1' && connectionGone) return new Response('', { status: 410 });
      if (path === 'dst_1' && !destination) return new Response('', { status: 404 });
      return Response.json(
        path === 'conn_1'
          ? connection
          : path === 'dst_1'
            ? view(target.searchParams.get('include') === 'config.auth')
            : { models: projectSources },
      );
    }
    if (path === 'sources') {
      source = { ...source, type: body.type, authenticated: body.type !== 'WEBHOOK' };
      return Response.json(source);
    }
    if (path === 'destinations' || path === 'dst_1') {
      if (!DestinationWrite.safeParse(body).success) return new Response('', { status: 422 });
      destination = { id: 'dst_1', type: 'HTTP', config: body.config };
      return Response.json(view(false));
    }
    connectionGone = false;
    connection = {
      id: 'conn_1',
      team_id: 'team_1',
      source,
      destination: { id: 'dst_1' },
      rules: body.rules,
    };
    return Response.json(connection);
  });
  return {
    calls,
    fetcher,
    /** The source's URL moves, as a custom-domain change at the gateway does. */
    moveSource(url: string) {
      source = { ...source, url };
      connection = { ...connection, source };
    },
    /** Resources removed at the gateway; the next write recreates them. */
    deleteDestination() {
      destination = undefined;
    },
    deleteConnection() {
      connectionGone = true;
    },
    /** What `sources?limit=1` shows: this key's project, if it has anything in it. */
    listProject(teamId: string) {
      projectSources = [{ team_id: teamId }];
    },
    /** Change the destination out of band, as someone at the gateway might. */
    tune(settings: Record<string, unknown>) {
      if (destination) destination.config = { ...destination.config, ...settings };
    },
    /** Whether the most recent write went to this resource. */
    lastWrote: (path: string) => calls.filter((call) => call.body).at(-1)?.path === path,
  };
}
describe('Hookdeck client failures', () => {
  it('does not wait for cancellation of a failed response', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(new ReadableStream({ cancel }), { status: 401 });
    await expect(hookdeckClient('key', async () => response)('sources')).rejects.toThrow(
      'API key is invalid',
    );
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('redacts remote error bodies and credentials', async () => {
    const api = hookdeckClient(
      'private-key',
      async () => new Response('private-key vendor-secret', { status: 401 }),
    );
    await expect(api('connections')).rejects.toThrow('API key is invalid');
    await expect(api('connections')).rejects.not.toThrow('private-key');
  });
  it('bounds response memory and refuses malformed JSON', async () => {
    for (const body of ['not JSON', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
      await expect(
        hookdeckClient('key', async () => new Response(body))('sources'),
      ).rejects.toThrow('invalid response');
    }
  });
});
describe('queued Slack verification clock', () => {
  const secret = 'signing-secret';
  const digest = createHash('sha256').update(secret).digest('hex');
  const token = 'a'.repeat(64);
  const ready = {
    hookdeckDeliveryToken: token,
    hookdeckState: JSON.stringify({
      url: 'https://hooks.example.test/s',
      sourceType: 'SLACK',
      sourceAuthDigest: digest,
    }),
  };
  const now = 1_789_000_000_000;
  const queued = { [GATEWAY_HEADER]: token, 'x-slack-request-timestamp': '1788000000' };
  it('trusts a queued timestamp only for a provisioned Slack source', () => {
    expect(gatewaySlackClock(queued, ready, secret, now)).toBe(1_788_000_000_000);
    expect(gatewaySlackClock(queued, { ...ready, hookdeckDeliveryToken: 'b' }, secret, now)).toBe(
      now,
    );
    expect(gatewaySlackClock(queued, ready, 'rotated', now)).toBe(now);
    expect(
      gatewaySlackClock({ 'x-slack-request-timestamp': '1788000000' }, ready, secret, now),
    ).toBe(now);
  });
  // Every Slack delivery runs through this, inside a catch that answers
  // UNAUTHENTICATED. Throwing on one unreadable stored value would stop the
  // whole connection's intake, including direct deliveries.
  it('falls back to the direct clock when stored gateway state cannot be read', () => {
    for (const broken of ['not json', '{"sourceType":42}', '[]']) {
      const credentials = { ...ready, hookdeckState: broken };
      expect(gatewaySlackClock(queued, credentials, secret, now)).toBe(now);
      expect(trustedGatewayDelivery(queued, credentials)).toBe(true);
    }
  });
});
describe('prepared piece gateway binding', () => {
  const secret = 'url-secret-'.repeat(8),
    signingKey = 'signing-key-'.repeat(8),
    id = 'receiver-id';
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const saved = {
    url: `${customUrl}/${secret}`,
    connectionId: 'conn_1',
    sourceId: 'src_1',
    destinationId: 'dst_1',
    sourceType: 'CALENDLY',
    receiverConnectionId: id,
    receiverKind: 'piece:calendly',
    sourceAuthDigest: digest(signingKey),
    urlSecretDigest: digest(secret),
  };
  const credentials = {
    secret,
    webhookSigningKey: signingKey,
    hookdeckDeliveryToken: 'delivery-token',
    hookdeckState: JSON.stringify(saved),
  };
  it('uses only a complete prepared URL bound to this receiver and current secrets', () => {
    expect(preparedPieceWebhookUrl('piece:calendly', id, credentials)).toBe(saved.url);
    for (const change of [
      { sourceId: '' },
      { sourceType: 'WEBHOOK' },
      { sourceAuthDigest: 'old' },
      { urlSecretDigest: 'old' },
      { receiverConnectionId: 'another' },
      { receiverKind: 'piece:typeform' },
      { url: `${customUrl}/wrong` },
    ]) {
      expect(() =>
        preparedPieceWebhookUrl('piece:calendly', id, {
          ...credentials,
          hookdeckState: JSON.stringify({ ...saved, ...change }),
        }),
      ).toThrow('Prepare webhook');
    }
    expect(() => preparedPieceWebhookUrl('piece:calendly', 'another', credentials)).toThrow(
      'Prepare webhook',
    );
    expect(() =>
      preparedPieceWebhookUrl('piece:calendly', id, { ...credentials, hookdeckState: 'broken' }),
    ).toThrow('operator to repair');
    expect(preparedPieceWebhookUrl('piece:calendly', id, { secret }, 'https://app.test')).toBe(
      `https://app.test/webhooks/piece/${id}/${secret}`,
    );
  });
  it('allows the queued Calendly clock only for the trusted, current, bound gateway source', () => {
    const now = 1_789_000_000_000,
      headers = {
        [GATEWAY_HEADER]: 'delivery-token',
        'calendly-webhook-signature': 't=1788000000,v1=not-yet-verified',
      };
    expect(gatewayCalendlyClock(headers, credentials, id, now)).toBe(1_788_000_000_000);
    for (const changed of [
      { hookdeckDeliveryToken: 'wrong' },
      { webhookSigningKey: 'rotated' },
      { secret: 'rotated' },
      { hookdeckState: 'broken' },
      { hookdeckState: JSON.stringify({ ...saved, sourceType: 'WEBHOOK' }) },
    ]) {
      expect(gatewayCalendlyClock(headers, { ...credentials, ...changed }, id, now)).toBe(now);
    }
    expect(gatewayCalendlyClock({}, credentials, id, now)).toBe(now);
    expect(gatewayCalendlyClock(headers, credentials, 'another', now)).toBe(now);
  });
});
describe.skipIf(databaseUrl() === null)('hosted webhook provisioning', () => {
  let t: TestDatabase, ws: string, other: string;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  const create = (kind = 'slack', config: Record<string, unknown> = {}) =>
    t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { ...config, connector: kind } })
        .where(eq(schema.connections.id, id));
      await setCredentials(tx, id, {
        signingSecret: 'signing-secret',
        webhook_secret: 'github-secret',
        webhookSecret: 'discourse-secret',
        secret: 'generic-secret',
      });
      return id;
    });
  const options = (fetcher: typeof fetch): WebhookOptions => ({
    publicUrl: 'https://app.community.test',
    apiKey: 'operator-key',
    fetch: fetcher,
    connectorFor: (row) =>
      ({
        name: row.config.connector,
        handleWebhook: async () => ({ fragments: [], activities: [] }),
        ...(['github', 'slack', 'generic', 'discourse', 'circle'].includes(
          String(row.config.connector),
        )
          ? {
              verifyWebhook: () => {},
              webhookSecretKey: (
                {
                  github: 'webhook_secret',
                  slack: 'signingSecret',
                  generic: 'secret',
                  circle: 'secret',
                  discourse: 'webhookSecret',
                } as Record<string, string>
              )[String(row.config.connector)],
              ...(row.config.connector === 'discourse'
                ? { webhookUrlSecretKey: 'webhookUrlSecret' }
                : {}),
            }
          : {}),
      }) as unknown as Connector,
    credentialsFor: (_connector, stored) => stored,
  });
  const directOptions = (fetcher: typeof fetch): WebhookOptions => {
    const { apiKey: _, ...direct } = options(fetcher);
    return direct;
  };
  const stored = (id: string) => t.db.tenant(ws, (tx) => readCredentials(tx, id));
  it('returns direct URLs with no key and makes no remote or vault writes', async () => {
    const id = await create(),
      g = gateway(),
      before = await stored(id);
    const { apiKey: _, ...opts } = options(g.fetcher);
    expect(await prepareConnectionWebhook(t.db, ws, id, opts)).toMatchObject({
      transport: 'direct',
      status: 'ready',
      url: `https://app.community.test/webhooks/slack/${id}`,
    });
    expect(g.calls).toHaveLength(0);
    expect(await stored(id)).toEqual(before);
  });
  it('warns that a Discourse webhook prepared without a URL secret is refused', () => {
    const connector = {
      name: 'discourse',
      handleWebhook: async () => ({}),
      webhookSecretKey: 'webhookSecret',
      webhookUrlSecretKey: 'webhookUrlSecret',
    };
    const webhookUrlSecret = 'u'.repeat(64);
    expect(urlSecretWarnings(connector, {}, { webhookSecret: 'signing' })).toEqual([
      expect.stringContaining('Prepare the webhook again'),
    ]);
    // A source that only polls has no webhook to repair.
    expect(urlSecretWarnings(connector, {}, { apiKey: 'key' })).toEqual([]);
    expect(
      urlSecretWarnings(connector, {}, { webhookSecret: 'signing', webhookUrlSecret }),
    ).toEqual([]);
  });
  it('generates an independent Discourse receiver secret for the prepared URL', async () => {
    const id = await create('discourse');
    const g = gateway();
    const { apiKey: _, ...opts } = options(g.fetcher);
    const result = await prepareConnectionWebhook(t.db, ws, id, opts);
    const credentials = await stored(id);
    expect(credentials.webhookUrlSecret).toHaveLength(64);
    expect(credentials.webhookUrlSecret).not.toBe(credentials.webhookSecret);
    expect(result).toMatchObject({
      transport: 'direct',
      status: 'ready',
      url: `https://app.community.test/webhooks/discourse/${id}/${credentials.webhookUrlSecret}`,
      urlContainsSecret: true,
    });
    expect(g.calls).toHaveLength(0);
  });
  it.each(['typeform', 'calendly'])(
    'prepares the signed %s piece URL with its URL secret, not its HMAC key',
    async (kind) => {
      // The clock is one new Date() rather than a wall read beside pinned days (test/calendar-clock.test.ts).
      const start = new Date();
      const id = await create(`piece:${kind}`);
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.pieceStates).values({
          connectionId: id,
          lastError: 'Use Prepare webhook',
          nextPollAt: new Date(start.getTime() + 6 * 3600_000),
        }),
      );
      const urlSecret = 'url-secret-'.repeat(8);
      await t.db.tenant(ws, (tx) =>
        setCredentials(tx, id, {
          secret: urlSecret,
          webhookSigningKey: 'hmac-key-'.repeat(8),
        }),
      );
      const g = gateway();
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        connectorFor: () => createPieceConnector(pieceMapping(kind)),
      });
      expect(result).toMatchObject({
        status: 'ready',
        transport: 'hookdeck',
        url: `${customUrl}/${urlSecret}`,
        urlContainsSecret: true,
      });
      expect(g.calls.find((call) => call.path === 'sources')?.body).toMatchObject({
        type: kind.toUpperCase(),
        config: { auth: { webhook_secret_key: 'hmac-key-'.repeat(8) } },
      });
      expect(g.calls.find((call) => call.path === 'destinations')?.body).toMatchObject({
        config: {
          url: `https://app.community.test/webhooks/piece/${id}`,
          path_forwarding_disabled: false,
        },
      });
      expect(g.calls.at(-1)?.body?.rules).toContainEqual({
        type: 'filter',
        path: { $eq: `/${urlSecret}` },
      });
      const [state] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.pieceStates).where(eq(schema.pieceStates.connectionId, id)),
      );
      const prepared = new Date();
      expect(state?.nextPollAt.getTime()).toBeLessThanOrEqual(prepared.getTime());
      expect(preparedPieceWebhookUrl(`piece:${kind}`, id, await stored(id))).toBe(result.url);
    },
  );

  it.each(['typeform', 'calendly', 'circle', 'hubspot'])(
    'prepares a legacy %s source by filling missing secrets once, without losing its token or verification',
    async (kind) => {
      const id = await create(kind === 'circle' ? kind : `piece:${kind}`);
      const verifiedAt = new Date('2026-10-30T12:00:00Z');
      const original =
        kind === 'hubspot'
          ? {
              clientId: 'provider-client',
              clientSecret: 'provider-secret',
              accessToken: 'provider-token',
              refreshToken: 'provider-refresh',
            }
          : kind === 'circle'
            ? { token: 'provider-token', headlessAuthToken: 'headless-token', unrelated: 'keep-me' }
            : { apiKey: 'provider-token', unrelated: 'keep-me' };
      await t.db.tenant(ws, async (tx) => {
        await setCredentials(tx, id, original);
        await tx
          .update(schema.connections)
          .set({ lastVerifyAt: verifiedAt, lastVerifyOk: true })
          .where(eq(schema.connections.id, id));
      });
      const g = gateway();
      const opts = {
        ...directOptions(g.fetcher),
        ...(kind === 'circle'
          ? {}
          : { connectorFor: () => createPieceConnector(pieceMapping(kind)) }),
      };
      const [first, second] = await Promise.all([
        prepareConnectionWebhook(t.db, ws, id, opts),
        prepareConnectionWebhook(t.db, ws, id, opts),
      ]);
      expect(first).toEqual(second);
      expect(first).toMatchObject({ status: 'ready', transport: 'direct' });
      const saved = await stored(id);
      expect(saved).toMatchObject(original);
      expect(saved.secret).toMatch(/^[0-9a-f]{64}$/);
      if (['circle', 'hubspot'].includes(kind)) expect(saved.webhookSigningKey).toBeUndefined();
      else {
        expect(saved.webhookSigningKey).toMatch(/^[0-9a-f]{64}$/);
        expect(saved.secret).not.toBe(saved.webhookSigningKey);
      }
      expect(first.url).toBe(
        `https://app.community.test/webhooks/${kind === 'circle' ? 'circle' : 'piece'}/${id}/${saved.secret}`,
      );
      await prepareConnectionWebhook(t.db, ws, id, opts);
      expect(await stored(id)).toEqual(saved);
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
      expect(row?.lastVerifyAt).toEqual(verifiedAt);
      expect(row?.lastVerifyOk).toBe(true);
      expect(g.calls).toHaveLength(0);
    },
  );

  it('prepares a legacy HubSpot gateway route with its generated URL secret and reuses it', async () => {
    const id = await create('piece:hubspot');
    const original = { accessToken: 'provider-token', clientSecret: 'provider-secret' };
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, original));
    const g = gateway();
    const opts = {
      ...options(g.fetcher),
      connectorFor: () => createPieceConnector(pieceMapping('hubspot')),
    };
    const first = await prepareConnectionWebhook(t.db, ws, id, opts);
    const saved = await stored(id);
    expect(saved).toMatchObject(original);
    expect(saved.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.webhookSigningKey).toBeUndefined();
    expect(saved.hookdeckDeliveryToken).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toMatchObject({
      status: 'ready',
      transport: 'hookdeck',
      url: `${customUrl}/${saved.secret}`,
    });
    expect(g.calls.find((call) => call.path === 'sources')?.body).toMatchObject({
      type: 'WEBHOOK',
    });
    expect(g.calls.find((call) => call.path === 'destinations')?.body).toMatchObject({
      config: {
        url: `https://app.community.test/webhooks/piece/${id}`,
        path_forwarding_disabled: false,
      },
    });
    expect(g.calls.at(-1)?.body?.rules).toContainEqual({
      type: 'filter',
      path: { $eq: `/${saved.secret}` },
    });
    expect(await prepareConnectionWebhook(t.db, ws, id, opts)).toEqual(first);
    expect(await stored(id)).toEqual(saved);
  });

  it('previews a missing Circle receiver secret without vault or provider writes', async () => {
    const id = await create('circle');
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, { token: 'circle-admin-token' }));
    const before = await stored(id),
      g = gateway();
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        dryRun: true,
      }),
    ).toMatchObject({ status: 'preview', url: null });
    expect(await stored(id)).toEqual(before);
    expect(g.calls).toHaveLength(0);
  });

  it.each(['short', 'existing-circle-receiver-secret-at-least-32-characters'])(
    'never rotates a supplied Circle receiver secret (%j)',
    async (secret) => {
      const id = await create('circle');
      const original = { token: 'circle-admin-token', secret };
      await t.db.tenant(ws, (tx) => setCredentials(tx, id, original));
      const g = gateway();
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...directOptions(g.fetcher),
      });
      expect(result.status).toBe(secret.length < 32 ? 'unavailable' : 'ready');
      expect(await stored(id)).toEqual(original);
      expect(g.calls).toHaveLength(0);
    },
  );

  it.each(['', 'environment-circle-receiver-secret-at-least-32-characters'])(
    'preserves a resolved Circle receiver secret without copying or replacing it (%j)',
    async (secret) => {
      const id = await create('circle');
      const original = { token: 'circle-admin-token' };
      await t.db.tenant(ws, (tx) => setCredentials(tx, id, original));
      const g = gateway();
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...directOptions(g.fetcher),
        credentialsFor: (_connector, saved) => ({ ...saved, secret }),
      });
      expect(result).toMatchObject(
        secret
          ? {
              status: 'ready',
              url: `https://app.community.test/webhooks/circle/${id}/${secret}`,
            }
          : { status: 'unavailable', url: null },
      );
      expect(await stored(id)).toEqual(original);
      expect(g.calls).toHaveLength(0);
    },
  );

  it('routes Circle through the configured gateway while forwarding, never injecting, its URL secret', async () => {
    const id = await create('circle');
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, { token: 'circle-admin-token' }));
    const g = gateway();
    const first = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const saved = await stored(id);
    const suffix = `/${encodeURIComponent(saved.secret ?? '')}`;
    expect(saved.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toMatchObject({
      status: 'ready',
      transport: 'hookdeck',
      url: `${customUrl}${suffix}`,
    });
    expect(g.calls[1]?.body).toMatchObject({
      type: 'WEBHOOK',
      config: {
        allowed_http_methods: ['POST'],
        custom_response: { content_type: 'json', body: '{"ok":true,"queued":true}' },
      },
    });
    expect(g.calls[2]?.body).toMatchObject({
      config: {
        url: `https://app.community.test/webhooks/circle/${id}`,
        path_forwarding_disabled: false,
        auth: { key: GATEWAY_HEADER, api_key: saved.hookdeckDeliveryToken, to: 'header' },
      },
    });
    expect(JSON.stringify(g.calls[2]?.body)).not.toContain(saved.secret);
    expect(g.calls[3]?.body?.rules).toEqual([
      { type: 'filter', path: { $eq: suffix } },
      {
        type: 'retry',
        strategy: 'exponential',
        interval: 60000,
        count: 10,
        response_status_codes: ['408', '409', '429', '500-599'],
      },
    ]);
    expect(JSON.parse(saved.hookdeckState ?? '{}').url).toBe(first.url);
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toEqual(first);
    expect((await stored(id)).secret).toBe(saved.secret);
    expect((await stored(id)).hookdeckDeliveryToken).toBe(saved.hookdeckDeliveryToken);
    // A management outage must retain the whole published URL, including its
    // secret. Returning the bare Hookdeck source would silently lose delivery.
    expect(await prepareConnectionWebhook(t.db, ws, id, directOptions(g.fetcher))).toMatchObject({
      url: first.url,
      transport: 'hookdeck',
      status: 'unavailable',
    });
    expect(
      await prepareConnectionWebhook(
        t.db,
        ws,
        id,
        options(async () => new Response('', { status: 500 })),
      ),
    ).toMatchObject({
      url: first.url,
      transport: 'hookdeck',
      status: 'unavailable',
    });
  });

  it.each(['destination-secret', 'forwarding-off', 'filter-missing'])(
    'refuses a Circle gateway that returns unsafe forwarding (%s)',
    async (broken) => {
      const id = await create('circle');
      const secret = 'circle-secret-of-at-least-32-characters';
      await t.db.tenant(ws, (tx) => setCredentials(tx, id, { secret }));
      const g = gateway();
      const unsafe: typeof fetch = async (url, init) => {
        const response = await g.fetcher(url, init);
        const data = (await response.json()) as Record<string, unknown>;
        if (String(url).endsWith('/destinations')) {
          const config = data.config as Record<string, unknown>;
          if (broken === 'destination-secret') config.url = `${config.url}/${secret}`;
          if (broken === 'forwarding-off') config.path_forwarding_disabled = true;
        }
        if (String(url).endsWith('/connections') && init?.body && broken === 'filter-missing')
          data.rules = [];
        return Response.json(data);
      };
      expect(await prepareConnectionWebhook(t.db, ws, id, options(unsafe))).toMatchObject({
        status: 'unavailable',
        transport: 'direct',
      });
      expect(JSON.parse((await stored(id)).hookdeckState ?? '{}').url).toBeUndefined();
    },
  );

  it.each(['calendly', 'hubspot'])(
    'previews missing legacy %s secrets without vault or provider writes',
    async (kind) => {
      const id = await create(`piece:${kind}`);
      await t.db.tenant(ws, (tx) => setCredentials(tx, id, { apiKey: 'provider-token' }));
      const before = await stored(id),
        g = gateway();
      expect(
        await prepareConnectionWebhook(t.db, ws, id, {
          ...options(g.fetcher),
          dryRun: true,
          connectorFor: () => createPieceConnector(pieceMapping(kind)),
        }),
      ).toMatchObject({ status: 'preview', url: null });
      expect(await stored(id)).toEqual(before);
      expect(g.calls).toHaveLength(0);
    },
  );

  it.each(['', 'short', 'existing-hubspot-url-secret-at-least-32-characters'])(
    'never rotates a supplied HubSpot URL secret (%j)',
    async (secret) => {
      const id = await create('piece:hubspot');
      const original = {
        accessToken: 'provider-token',
        clientSecret: 'provider-secret',
        ...(secret ? { secret } : {}),
      };
      await t.db.tenant(ws, (tx) => setCredentials(tx, id, original));
      const g = gateway();
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...directOptions(g.fetcher),
        connectorFor: () => createPieceConnector(pieceMapping('hubspot')),
        credentialsFor: (_connector, saved) => ({ ...saved, secret }),
      });
      expect(result.status).toBe(secret.length < 32 ? 'unavailable' : 'ready');
      expect(await stored(id)).toEqual(original);
      expect(g.calls).toHaveLength(0);
    },
  );

  it('fills only the missing signing key and never rotates an existing URL secret', async () => {
    const id = await create('piece:calendly');
    const secret = 'preserve-this-existing-url-secret-of-32-characters';
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, { apiKey: 'provider-token', secret }));
    const g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher),
      connectorFor: () => createPieceConnector(pieceMapping('calendly')),
    });
    expect(await stored(id)).toMatchObject({
      apiKey: 'provider-token',
      secret,
      webhookSigningKey: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('honours resolved environment secrets without persisting them', async () => {
    const id = await create('piece:calendly');
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, { apiKey: 'provider-token' }));
    const g = gateway();
    const secret = 'environment-url-secret-of-at-least-32-characters';
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher),
      connectorFor: () => createPieceConnector(pieceMapping('calendly')),
      credentialsFor: (_connector, saved) => ({
        ...saved,
        secret,
        webhookSigningKey: 'environment-key',
      }),
    });
    expect(await stored(id)).toEqual({ apiKey: 'provider-token' });
  });

  it.each(['', 'short'])(
    'does not replace an invalid effective URL secret (%j)',
    async (secret) => {
      const id = await create('piece:calendly');
      const original = { apiKey: 'provider-token', webhookSigningKey: 'keep-existing-signing-key' };
      await t.db.tenant(ws, (tx) => setCredentials(tx, id, original));
      const g = gateway();
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        connectorFor: () => createPieceConnector(pieceMapping('calendly')),
        credentialsFor: (_connector, saved) => ({ ...saved, secret }),
      });
      expect(result).toMatchObject({ status: 'unavailable', url: null });
      expect(await stored(id)).toEqual(original);
      expect(g.calls).toHaveLength(0);
    },
  );

  it('does not generate a provider-owned Slack signing secret', async () => {
    const id = await create('slack');
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, { token: 'provider-token' }));
    const g = gateway();
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'unavailable',
      url: null,
    });
    expect(await stored(id)).toEqual({ token: 'provider-token' });
    expect(g.calls).toHaveLength(0);
  });

  it('validates the key before any write, and dry-run does not provision', async () => {
    const id = await create(),
      before = await stored(id);
    for (const status of [401, 403, 429, 500]) {
      const result = await prepareConnectionWebhook(
        t.db,
        ws,
        id,
        options(async () => new Response('secret', { status })),
      );
      expect(result).toMatchObject({ transport: 'direct', status: 'unavailable' });
      expect(JSON.stringify(result)).not.toContain('secret');
      expect(await stored(id)).toEqual(before);
    }
    const g = gateway();
    expect(
      await prepareConnectionWebhook(t.db, ws, id, { ...options(g.fetcher), dryRun: true }),
    ).toMatchObject({ status: 'preview' });
    expect(g.calls).toHaveLength(0);
    expect(await stored(id)).toEqual(before);
  });
  it('uses the API custom-domain URL, encrypts delivery auth and upserts stable resources on repeat', async () => {
    const id = await create(),
      g = gateway();
    // A verified source stays verified: the gateway's bookkeeping shares the
    // credential record but is not a new key for the source.
    // So does a sink writing through the same connection.
    const verifiedAt = new Date('2026-10-01T09:00:00.000Z');
    const sinkId = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ lastVerifyAt: verifiedAt, lastVerifyOk: true })
        .where(eq(schema.connections.id, id));
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'crm',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId: id,
          enabled: true,
          topics: ['member.updated'],
          verifiedAt,
        })
        .returning({ id: schema.sinks.id });
      return sink?.id as string;
    });
    const first = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    expect(first).toMatchObject({ url: customUrl, status: 'ready', transport: 'hookdeck' });
    const [verified] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(verified).toMatchObject({ lastVerifyAt: verifiedAt, lastVerifyOk: true });
    const [sinkAfter] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinks).where(eq(schema.sinks.id, sinkId)),
    );
    expect(sinkAfter).toMatchObject({ verifiedAt, lastError: null });
    const saved = await stored(id);
    expect(saved.hookdeckDeliveryToken).toHaveLength(64);
    expect(JSON.stringify(first)).not.toContain(saved.hookdeckDeliveryToken ?? 'missing-token');
    expect(g.calls[1]?.body).toMatchObject({
      type: 'SLACK',
      config: { auth: { webhook_secret_key: 'signing-secret' } },
    });
    expect(g.calls[2]?.body).toMatchObject({
      config: {
        url: `https://app.community.test/webhooks/slack/${id}`,
        auth: { key: GATEWAY_HEADER, api_key: saved.hookdeckDeliveryToken, to: 'header' },
      },
    });
    expect(g.calls[3]?.body?.rules?.[0]).toMatchObject({
      type: 'retry',
      strategy: 'exponential',
      count: 10,
    });
    expect(
      await prepareConnectionWebhook(t.db, ws.toUpperCase(), id.toUpperCase(), options(g.fetcher)),
    ).toEqual(first);
    expect(g.calls[1]?.body?.name).toBe(g.calls[5]?.body?.name);
    expect((await stored(id)).hookdeckDeliveryToken).toBe(saved.hookdeckDeliveryToken);
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.credentialsEnc?.toString()).not.toContain(
      saved.hookdeckDeliveryToken ?? 'missing-token',
    );
    const { apiKey: _, ...noKey } = options(g.fetcher);
    expect(await prepareConnectionWebhook(t.db, ws, id, noKey)).toMatchObject({
      url: customUrl,
      transport: 'hookdeck',
      status: 'unavailable',
    });
    expect(
      await prepareConnectionWebhook(
        t.db,
        ws,
        id,
        options(async () => new Response('', { status: 404 })),
      ),
    ).toMatchObject({ url: customUrl, transport: 'hookdeck', status: 'unavailable' });
  });
  it('sets the configured delivery rate on a new destination, by kind', async () => {
    const id = await create('github');
    const g = gateway();
    const result = await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher),
      deliveryRate: '2',
      deliveryRates: 'github=300/minute,slack=8/minute',
    });
    expect(result).toMatchObject({ status: 'ready', transport: 'hookdeck' });
    expect(g.calls.find((call) => call.path === 'destinations')?.body).toMatchObject({
      config: { delivery_policy: { rate: 300, period: 'minute' } },
    });

    const plain = await create('discourse');
    const h = gateway();
    await prepareConnectionWebhook(t.db, ws, plain, options(h.fetcher));
    const body = h.calls.find((call) => call.path === 'destinations')?.body as {
      config: Record<string, unknown>;
    };
    expect(body.config).not.toHaveProperty('delivery_policy');
  });

  it('refuses an invalid delivery rate before any gateway or vault write', async () => {
    const id = await create('github');
    const before = await stored(id);
    const g = gateway();
    const result = await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher),
      deliveryRate: 'fast',
    });
    expect(result).toMatchObject({ status: 'unavailable', transport: 'direct' });
    expect(result.hint).toMatch(/OCMGR_HOOKDECK_CONNECTION_RATE /);
    expect(g.calls).toHaveLength(0);
    expect(await stored(id)).toEqual(before);
  });

  it('rejects invalid rates before generating missing legacy secrets, including previews', async () => {
    const id = await create('piece:hubspot');
    const original = { accessToken: 'provider-token', clientSecret: 'provider-secret' };
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, original));
    const g = gateway();
    for (const dryRun of [true, false]) {
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        connectorFor: () => createPieceConnector(pieceMapping('hubspot')),
        deliveryRates: 'piece:hubspot=10,slack=0',
        dryRun,
      });
      expect(result).toMatchObject({ status: 'unavailable' });
      expect(result.hint).toContain('OCMGR_HOOKDECK_CONNECTION_RATES');
      expect(await stored(id)).toEqual(original);
      expect(g.calls).toHaveLength(0);
    }
  });

  it('reapplies the configured rate to the same destination on preparation', async () => {
    const id = await create('github');
    const g = gateway();
    const first = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const token = (await stored(id)).hookdeckDeliveryToken;
    for (const deliveryRate of ['5', '5', '20/minute']) {
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        deliveryRate,
      });
      expect(result).toMatchObject({ status: 'ready', url: first.url });
      expect((await stored(id)).hookdeckDeliveryToken).toBe(token);
    }
    const destinations = g.calls.filter((call) => call.path === 'destinations');
    expect(new Set(destinations.map((call) => call.body?.name)).size).toBe(1);
    expect(destinations.at(-1)?.body).toMatchObject({
      config: { delivery_policy: { rate: 20, period: 'minute' } },
    });
  });

  it('enforces tenant isolation before touching the provider', async () => {
    const id = await create(),
      g = gateway();
    await expect(prepareConnectionWebhook(t.db, other, id, options(g.fetcher))).rejects.toThrow(
      'not found',
    );
    expect(g.calls).toHaveLength(0);
  });
  it('forwards generic secret paths and keeps generic signatures at the destination', async () => {
    const id = await create('generic', { signature: { algorithm: 'none' } }),
      g = gateway();
    // An unsigned source's URL secret is its only proof; a short
    // one would be a URL the gateway 404s, so none is handed out.
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      url: null,
      status: 'unavailable',
      hint: expect.stringContaining('shorter than 32 characters'),
    });
    const long = 'generic-secret-of-at-least-32-characters';
    await t.db.tenant(ws, async (tx) =>
      setCredentials(tx, id, { ...(await readCredentials(tx, id)), secret: long }),
    );
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      transport: 'hookdeck',
      status: 'ready',
      url: `${customUrl}/${long}`,
      urlContainsSecret: true,
    });
    expect(g.calls[2]?.body).toMatchObject({
      config: {
        url: `https://app.community.test/webhooks/generic/${id}`,
        path_forwarding_disabled: false,
      },
    });
    const signed = await create('generic');
    expect(await prepareConnectionWebhook(t.db, ws, signed, options(g.fetcher))).toMatchObject({
      transport: 'hookdeck',
      status: 'ready',
      urlContainsSecret: false,
    });
    expect(g.calls[1]?.body?.type).toBe('WEBHOOK');
  });
  it.each(['reused', 'replaced', 'legacy'] as const)(
    'keeps saved secret URLs marked private with a %s credential on a signed source',
    async (scenario) => {
      const id = await create('generic');
      const original = randomBytes(32).toString('hex');
      const url = `${customUrl}/${original}`;
      await t.db.tenant(ws, (tx) =>
        setCredentials(tx, id, {
          secret: scenario === 'replaced' ? randomBytes(32).toString('hex') : original,
          hookdeckState: JSON.stringify({
            url,
            ...(scenario === 'legacy'
              ? {}
              : {
                  receiverKind: 'generic',
                  urlSecretDigest: createHash('sha256').update(original).digest('hex'),
                }),
          }),
        }),
      );
      const g = gateway();
      for (const opts of [
        { ...options(g.fetcher), dryRun: true },
        directOptions(g.fetcher),
        { ...options(g.fetcher), rotateDeliveryToken: true },
        { ...options(g.fetcher), finishPendingRotationOnly: true },
      ]) {
        expect(await prepareConnectionWebhook(t.db, ws, id, opts)).toMatchObject({
          url,
          transport: 'hookdeck',
          urlContainsSecret: true,
        });
      }
      expect(g.calls).toHaveLength(0);
    },
  );
  it('keeps synchronous generic challenge mappings direct', async () => {
    const id = await create('generic', {
      signature: { algorithm: 'none' },
      mapping: { ...mappingById('generic-users-activities'), challenge: '/challenge' },
    });
    const secret = 'challenge-secret-of-at-least-32-characters';
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, { secret }));
    const g = gateway();
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      transport: 'direct',
      status: 'ready',
      url: `https://app.community.test/webhooks/generic/${id}/${secret}`,
      hint: expect.stringContaining('synchronous challenge'),
    });
    expect(g.calls).toHaveLength(0);
  });
  it('protects a HubSpot callback through the gateway without injecting its URL secret', async () => {
    const id = await create('piece:hubspot');
    const secret = 'hubspot-url-secret-of-at-least-32-characters';
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, { secret }));
    const g = gateway();
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        connectorFor: () => createPieceConnector(pieceMapping('hubspot')),
      }),
    ).toMatchObject({
      transport: 'hookdeck',
      url: `${customUrl}/${secret}`,
      urlContainsSecret: true,
    });
    expect(g.calls[1]?.body).toMatchObject({ type: 'WEBHOOK' });
    expect(g.calls[2]?.body).toMatchObject({
      config: {
        url: `https://app.community.test/webhooks/piece/${id}`,
        path_forwarding_disabled: false,
      },
    });
  });
  /** What a rotation reads and writes at the gateway, without its reads. */
  const writes = (g: ReturnType<typeof gateway>, from = 0) =>
    g.calls
      .slice(from)
      .filter((call) => call.body)
      .map((call) => call.path);
  const lockFree = () =>
    t.db.tenant(ws, async (tx) => {
      const held = await tx.execute(
        sql`select pg_catalog.pg_try_advisory_xact_lock(20260910, pg_catalog.hashtext((${ws}::uuid)::text)) as free`,
      );
      return (held.rows[0] as { free: boolean }).free;
    });
  it('rotates only the prepared delivery key, preserving source, sinks, config and other connections', async () => {
    const id = await create('piece:hubspot'),
      otherId = await create();
    const g = gateway();
    const opts = {
      ...options(g.fetcher),
      connectorFor: () => createPieceConnector(pieceMapping('hubspot')),
    };
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, id, {
        accessToken: 'oauth-access',
        refreshToken: 'oauth-refresh',
        clientSecret: 'oauth-client',
        secret: 'receiver-secret-'.repeat(4),
      }),
    );
    const prepared = await prepareConnectionWebhook(t.db, ws, id, opts);
    const before = await stored(id),
      otherBefore = await stored(otherId);
    const verifiedAt = new Date('2026-10-01T09:00:00Z');
    const [sink] = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ lastVerifyAt: verifiedAt, lastVerifyOk: true })
        .where(eq(schema.connections.id, id));
      return tx
        .insert(schema.sinks)
        .values({
          name: 'rotation sink',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId: id,
          enabled: false,
          topics: ['member.updated'],
          verifiedAt,
        })
        .returning();
    });
    // Settings an operator tuned at the gateway after it was provisioned.
    const tuned = {
      delivery_timeout: 45,
      delivery_policy: { rate: 3, period: 'concurrent' },
    };
    g.tune(tuned);
    const priorCalls = g.calls.length;
    const result = await prepareConnectionWebhook(t.db, ws, id, {
      ...opts,
      rotateDeliveryToken: true,
      deliveryRate: '10/second',
    });
    const rotation = g.calls.slice(priorCalls);
    expect(rotation.map((call) => call.path)).toEqual(['conn_1', 'dst_1', 'dst_1', 'dst_1']);
    expect(writes(g, priorCalls)).toEqual(['dst_1']);
    const body = rotation[2]?.body as { config: Record<string, unknown> };
    // No name, and no source or connection write: retry rules cannot be reset.
    expect(Object.keys(body).sort()).toEqual(['config', 'type']);
    expect(body.config).toMatchObject(tuned);
    const after = await stored(id);
    expect(body.config.auth).toEqual({
      key: GATEWAY_HEADER,
      api_key: after.hookdeckDeliveryToken,
      to: 'header',
    });
    expect(result).toMatchObject({
      status: 'ready',
      transport: 'hookdeck',
      url: prepared.url,
      deliveryTokenRotation: 'complete',
    });
    expect(after.hookdeckDeliveryToken).toMatch(/^[0-9a-f]{64}$/);
    expect(after.hookdeckDeliveryToken).not.toBe(before.hookdeckDeliveryToken);
    expect({ ...after, hookdeckDeliveryToken: before.hookdeckDeliveryToken }).toEqual(before);
    expect(await stored(otherId)).toEqual(otherBefore);
    expect(JSON.stringify(result)).not.toContain(after.hookdeckDeliveryToken);
    expect(JSON.stringify(result)).not.toContain(before.hookdeckDeliveryToken);
    expect(
      trustedGatewayDelivery(
        { [GATEWAY_HEADER]: before.hookdeckDeliveryToken as string },
        after,
        id,
      ),
    ).toBe(false);
    expect(
      trustedGatewayDelivery(
        { [GATEWAY_HEADER]: after.hookdeckDeliveryToken as string },
        after,
        id,
      ),
    ).toBe(true);
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row).toMatchObject({
      lastVerifyAt: verifiedAt,
      lastVerifyOk: true,
      config: { connector: 'piece:hubspot' },
    });
    expect(row?.credentialsEnc?.toString()).not.toContain(after.hookdeckDeliveryToken);
    const [savedSink] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.sinks)
        .where(eq(schema.sinks.id, sink?.id as string)),
    );
    expect(savedSink).toMatchObject({ verifiedAt, enabled: false, lastError: null });
  });
  it.each(['plaintext', 'redacted', 'omitted'] as const)(
    'confirms rotation when the gateway answers with auth %s',
    async (authView) => {
      const id = await create(),
        g = gateway(authView);
      await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
      const before = await stored(id);
      expect(
        await prepareConnectionWebhook(t.db, ws, id, {
          ...options(g.fetcher),
          rotateDeliveryToken: true,
        }),
      ).toMatchObject({ status: 'ready', deliveryTokenRotation: 'complete' });
      const after = await stored(id);
      expect(after.hookdeckDeliveryToken).not.toBe(before.hookdeckDeliveryToken);
      expect(JSON.parse(after.hookdeckState as string).pendingDeliveryToken).toBeUndefined();
    },
  );
  it('asks for destination auth explicitly, since a default response leaves it out', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const from = g.calls.length;
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher),
      rotateDeliveryToken: true,
    });
    expect(
      g.calls
        .slice(from)
        .filter((call) => call.path === 'dst_1' && !call.body)
        .map((call) => call.search),
    ).toEqual(['?include=config.auth', '?include=config.auth']);
  });
  it('holds the vault lock across no gateway call, on success or failure', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    // The probe does see the lock when it is held.
    await t.db.tenant(ws, async (tx) => {
      await lockVault(tx);
      expect(await lockFree()).toBe(false);
    });
    const seen: boolean[] = [];
    const watched =
      (fail: boolean): typeof fetch =>
      async (url, init) => {
        seen.push(await lockFree());
        if (fail && init?.body) throw new Error('lost acknowledgement');
        return g.fetcher(url, init);
      };
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(watched(true)),
      rotateDeliveryToken: true,
    });
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(watched(false)),
      rotateDeliveryToken: true,
    });
    expect(seen.length).toBeGreaterThanOrEqual(7);
    expect(seen.every(Boolean)).toBe(true);
  });
  it('keeps a token refreshed during gateway setup and refuses the stale save', async () => {
    const id = await create();
    await t.db.tenant(ws, async (tx) =>
      setCredentials(tx, id, {
        ...(await readCredentials(tx, id)),
        access_token: 'old',
        refresh_token: 'spent',
      }),
    );
    const g = gateway();
    let refreshed = false;
    const racing: typeof fetch = async (url, init) => {
      if (!refreshed && init?.body) {
        refreshed = true;
        // What a refresh does: no vault lock, the same save.
        await t.db.tenant(ws, async (tx) => {
          const current = (await loadCredentialRow(tx, id)).open();
          await saveMintedCredentials(
            tx,
            id,
            { ...current, access_token: 'new', refresh_token: 'rotated' },
            current,
          );
        });
      }
      return g.fetcher(url, init);
    };
    const result = await prepareConnectionWebhook(t.db, ws, id, options(racing));
    expect(refreshed).toBe(true);
    expect(result.status).not.toBe('ready');
    const stored = await t.db.tenant(ws, (tx) => readCredentials(tx, id));
    expect(stored).toMatchObject({ access_token: 'new', refresh_token: 'rotated' });
    expect(JSON.parse(stored.hookdeckState ?? '{}').lease).toBeUndefined();
  });
  it('does not rotate on preview, missing management key, missing route or failed management validation', async () => {
    const id = await create(),
      g = gateway();
    const unprepared = await stored(id);
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({ status: 'unavailable' });
    expect(await stored(id)).toEqual(unprepared);
    expect(g.calls).toHaveLength(0);
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const before = await stored(id),
      calls = g.calls.length;
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
        dryRun: true,
      }),
    ).toMatchObject({ status: 'preview' });
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...directOptions(g.fetcher),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({ status: 'unavailable' });
    expect(g.calls).toHaveLength(calls);
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(async () => new Response('', { status: 403 })),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({ status: 'unavailable' });
    expect(await stored(id)).toEqual(before);
  });
  it.each([
    ['another auth type', { auth_type: 'HOOKDECK_SIGNATURE' }],
    ['another auth header', { auth: { key: 'x-other', to: 'header' } }],
    ['another receiver', { url: 'https://elsewhere.test/hook' }],
  ])('stages nothing against a destination with %s', async (_name, drift) => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const before = await stored(id),
      from = g.calls.length;
    g.tune(drift);
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({ status: 'unavailable' });
    expect(writes(g, from)).toEqual([]);
    expect(await stored(id)).toEqual(before);
  });
  it.each(['destination-failure', 'destination-timeout', 'unconfirmed-auth', 'moved-settings'])(
    'retains one bound candidate through %s and resumes it on ordinary Prepare',
    async (failure) => {
      const id = await create(),
        g = gateway();
      await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
      const before = await stored(id);
      const failing: typeof fetch = async (url, init) => {
        const target = new URL(String(url));
        const write = target.pathname.endsWith('/dst_1') && init?.body;
        if (failure === 'destination-failure' && write) return new Response('', { status: 500 });
        const response = await g.fetcher(url, init);
        if (failure === 'destination-timeout' && write) throw new Error('lost acknowledgement');
        // The confirming read is the destination read after the write.
        if (target.pathname.endsWith('/dst_1') && !init?.body && g.lastWrote('dst_1')) {
          const view = (await response.json()) as { config: Record<string, unknown> };
          if (failure === 'unconfirmed-auth')
            view.config.auth = { key: GATEWAY_HEADER, api_key: 'f'.repeat(64), to: 'header' };
          if (failure === 'moved-settings') view.config.delivery_timeout = 900;
          return Response.json(view);
        }
        return response;
      };
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...options(failing),
        rotateDeliveryToken: true,
      });
      expect(result).toMatchObject({
        status: 'unavailable',
        deliveryTokenRotation: 'pending',
        hint: expect.stringContaining('previous credential may still be accepted'),
      });
      expect(result.hint.match(/Rotation is incomplete/g)).toHaveLength(1);
      const pending = await stored(id),
        saved = JSON.parse(pending.hookdeckState as string);
      expect(pending.hookdeckDeliveryToken).toBe(before.hookdeckDeliveryToken);
      expect(saved.pendingDeliveryToken.token).not.toBe(before.hookdeckDeliveryToken);
      expect(saved.lease).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(saved.pendingDeliveryToken.token);
      expect(
        await prepareConnectionWebhook(t.db, ws, id, { ...options(g.fetcher), dryRun: true }),
      ).toMatchObject({ status: 'preview', deliveryTokenRotation: 'pending' });
      const headers = {
        [GATEWAY_HEADER]: saved.pendingDeliveryToken.token,
        'x-slack-request-timestamp': '1788000000',
      };
      expect(gatewaySlackClock(headers, pending, 'signing-secret', 1_789_000_000_000, id)).toBe(
        1_788_000_000_000,
      );
      // Both keys, for this receiver only, and never a third.
      expect(
        trustedGatewayDelivery(
          { [GATEWAY_HEADER]: before.hookdeckDeliveryToken as string },
          pending,
          id,
        ),
      ).toBe(true);
      expect(trustedGatewayDelivery(headers, pending)).toBe(false);
      expect(trustedGatewayDelivery(headers, pending, 'another-connection')).toBe(false);
      expect(gatewayCalendlyClock(headers, pending, id, 1_789_000_000_000)).toBe(1_789_000_000_000);
      expect(trustedGatewayDelivery({ [GATEWAY_HEADER]: 'f'.repeat(64) }, pending, id)).toBe(false);
      for (const key of ['destinationId', 'sourceId', 'connectionId', 'receiverKind']) {
        expect(
          trustedGatewayDelivery(
            headers,
            { ...pending, hookdeckState: JSON.stringify({ ...saved, [key]: 'wrong' }) },
            id,
          ),
        ).toBe(false);
      }
      expect(
        trustedGatewayDelivery(headers, { ...pending, hookdeckDeliveryToken: 'b'.repeat(64) }, id),
      ).toBe(false);
      expect(
        gatewaySlackClock(headers, pending, 'changed-signing-key', 1_789_000_000_000, id),
      ).toBe(1_789_000_000_000);
      const from = g.calls.length;
      const retry = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
      expect(retry).toMatchObject({ status: 'ready', deliveryTokenRotation: 'complete' });
      expect(writes(g, from)).toEqual(['dst_1']);
      const after = await stored(id);
      expect(after.hookdeckDeliveryToken).toBe(saved.pendingDeliveryToken.token);
      expect(JSON.parse(after.hookdeckState as string).pendingDeliveryToken).toBeUndefined();
      expect(
        trustedGatewayDelivery(
          { [GATEWAY_HEADER]: before.hookdeckDeliveryToken as string },
          after,
          id,
        ),
      ).toBe(false);
    },
  );
  it('reuses the one candidate across repeated explicit retries', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const sent: string[] = [];
    const failing: typeof fetch = async (url, init) => {
      if (init?.body && String(url).endsWith('/dst_1')) {
        sent.push(JSON.parse(String(init.body)).config.auth.api_key);
        return new Response('', { status: 500 });
      }
      return g.fetcher(url, init);
    };
    const rotate = { ...options(failing), rotateDeliveryToken: true };
    await prepareConnectionWebhook(t.db, ws, id, rotate);
    await prepareConnectionWebhook(t.db, ws, id, rotate);
    await prepareConnectionWebhook(t.db, ws, id, rotate);
    expect(sent).toHaveLength(3);
    expect(new Set(sent).size).toBe(1);
    expect(JSON.parse((await stored(id)).hookdeckState as string).pendingDeliveryToken.token).toBe(
      sent[0],
    );
  });
  it('audits rotation by id and actor alone, and never writes a key to the audit log', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const before = await stored(id);
    const actor = { type: 'api' as const, id: 'rotation-test-key' };
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher),
      rotateDeliveryToken: true,
      actor,
    });
    const after = await stored(id);
    const rows = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.actorId, actor.id)),
    );
    expect(rows.map((row) => row.action).sort()).toEqual([
      'connection.webhook_credential_rotated',
      'connection.webhook_credential_rotation_started',
    ]);
    for (const row of rows) expect(row.subjects).toEqual({ connectionId: id });
    expect(JSON.stringify(rows)).not.toContain(after.hookdeckDeliveryToken);
    expect(JSON.stringify(rows)).not.toContain(before.hookdeckDeliveryToken);
  });
  it('serializes rotation and reuses the same candidate after an expired lease without stale promotion', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    let release!: () => void, started!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const slow: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/dst_1') && init?.body) {
        started();
        await pause;
      }
      return g.fetcher(url, init);
    };
    const first = prepareConnectionWebhook(t.db, ws, id, {
      ...options(slow),
      rotateDeliveryToken: true,
    });
    await entered;
    try {
      await expect(
        prepareConnectionWebhook(t.db, ws, id, {
          ...options(g.fetcher),
          rotateDeliveryToken: true,
        }),
      ).rejects.toBeInstanceOf(WebhookSetupBusyError);
      const pending = await stored(id),
        saved = JSON.parse(pending.hookdeckState as string);
      await t.db.tenant(ws, (tx) =>
        setCredentials(tx, id, {
          ...pending,
          hookdeckState: JSON.stringify({ ...saved, leaseUntil: 0 }),
        }),
      );
      expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
        status: 'ready',
        deliveryTokenRotation: 'complete',
      });
      release();
      // The attempt that lost its lease reports what happened to the rotation.
      expect(await first).toMatchObject({ status: 'ready', deliveryTokenRotation: 'complete' });
      const after = await stored(id),
        afterState = JSON.parse(after.hookdeckState as string);
      expect(after.hookdeckDeliveryToken).toBe(saved.pendingDeliveryToken.token);
      expect(afterState.pendingDeliveryToken).toBeUndefined();
      expect(afterState.lease).toBeUndefined();
    } finally {
      release();
      await first;
    }
  });
  it('keeps a rotation pending when local state moves during it', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const before = await stored(id);
    const racing: typeof fetch = async (url, init) => {
      const response = await g.fetcher(url, init);
      if (String(url).endsWith('/dst_1') && init?.body)
        await t.db.tenant(ws, async (tx) =>
          setCredentials(tx, id, {
            ...(await readCredentials(tx, id)),
            refreshToken: 'moved-during-rotation',
          }),
        );
      return response;
    };
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(racing),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({ status: 'unavailable', deliveryTokenRotation: 'pending' });
    const pending = await stored(id);
    expect(pending.refreshToken).toBe('moved-during-rotation');
    expect(pending.hookdeckDeliveryToken).toBe(before.hookdeckDeliveryToken);
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
      deliveryTokenRotation: 'complete',
    });
    expect((await stored(id)).refreshToken).toBe('moved-during-rotation');
  });
  it('re-provisions with the same candidate when a pending route moved, and only on ordinary Prepare', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const failing: typeof fetch = async (url, init) =>
      String(url).endsWith('/dst_1') && init?.body
        ? new Response('', { status: 500 })
        : g.fetcher(url, init);
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(failing),
      rotateDeliveryToken: true,
    });
    const pending = await stored(id),
      { token } = JSON.parse(pending.hookdeckState as string).pendingDeliveryToken;
    await t.db.tenant(ws, async (tx) =>
      setCredentials(tx, id, {
        ...(await readCredentials(tx, id)),
        signingSecret: 'changed-after-failure',
      }),
    );
    // An explicit rotation will not re-provision; it says how to recover.
    const calls = g.calls.length;
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({
      status: 'unavailable',
      deliveryTokenRotation: 'pending',
      hint: expect.stringContaining('Refresh the webhook URL'),
    });
    expect(g.calls).toHaveLength(calls);
    const from = g.calls.length;
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
      deliveryTokenRotation: 'complete',
    });
    expect(writes(g, from)).toEqual(['sources', 'destinations', 'connections']);
    expect(g.calls.slice(from).find((call) => call.path === 'destinations')?.body).toMatchObject({
      config: { auth: { api_key: token } },
    });
    const after = await stored(id);
    expect(after.hookdeckDeliveryToken).toBe(token);
    expect(JSON.parse(after.hookdeckState as string).pendingDeliveryToken).toBeUndefined();
  });
  it('re-provisions a pending rotation whose gateway route changed, on ordinary Prepare only', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const failing: typeof fetch = async (url, init) =>
      String(url).endsWith('/dst_1') && init?.body
        ? new Response('', { status: 500 })
        : g.fetcher(url, init);
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(failing),
      rotateDeliveryToken: true,
    });
    const { token } = JSON.parse((await stored(id)).hookdeckState as string).pendingDeliveryToken;
    g.tune({ url: 'https://elsewhere.test/hook' });
    const from = g.calls.length;
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({ status: 'unavailable', deliveryTokenRotation: 'pending' });
    expect(writes(g, from)).toEqual([]);
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
      deliveryTokenRotation: 'complete',
    });
    expect(writes(g, from)).toEqual(['sources', 'destinations', 'connections']);
    expect((await stored(id)).hookdeckDeliveryToken).toBe(token);
  });
  it('refuses a moved source URL before writing, and publishes it on ordinary Prepare', async () => {
    const moved = 'https://hooks.moved.test/e/webhook-source';
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const before = await stored(id);
    g.moveSource(moved);
    const from = g.calls.length;
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({
      status: 'unavailable',
      url: customUrl,
      hint: expect.stringContaining('Refresh the webhook URL'),
    });
    expect(writes(g, from)).toEqual([]);
    expect(await stored(id)).toEqual(before);
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
      url: moved,
    });
    expect((await stored(id)).hookdeckDeliveryToken).toBe(before.hookdeckDeliveryToken);
  });
  it('finishes a pending rotation whose source URL moved, through ordinary Prepare', async () => {
    const moved = 'https://hooks.moved.test/e/webhook-source';
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const failing: typeof fetch = async (url, init) =>
      String(url).endsWith('/dst_1') && init?.body
        ? new Response('', { status: 500 })
        : g.fetcher(url, init);
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(failing),
      rotateDeliveryToken: true,
    });
    const { token } = JSON.parse((await stored(id)).hookdeckState as string).pendingDeliveryToken;
    g.moveSource(moved);
    const from = g.calls.length;
    expect(
      await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
      }),
    ).toMatchObject({ status: 'unavailable', deliveryTokenRotation: 'pending', url: customUrl });
    expect(writes(g, from)).toEqual([]);
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
      deliveryTokenRotation: 'complete',
      url: moved,
    });
    expect(writes(g, from)).toEqual(['sources', 'destinations', 'connections']);
    const after = await stored(id),
      saved = JSON.parse(after.hookdeckState as string);
    expect(after.hookdeckDeliveryToken).toBe(token);
    expect(saved.pendingDeliveryToken).toBeUndefined();
    expect(saved.url).toBe(moved);
  });
  const pendingRotation = async (id: string, g: ReturnType<typeof gateway>) => {
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const failing: typeof fetch = async (url, init) =>
      String(url).endsWith('/dst_1') && init?.body
        ? new Response('', { status: 500 })
        : g.fetcher(url, init);
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(failing),
      rotateDeliveryToken: true,
    });
    return JSON.parse((await stored(id)).hookdeckState as string).pendingDeliveryToken as {
      token: string;
      pendingSince: string;
      teamId: string;
    };
  };
  it.each([
    ['destination', 'deleteDestination'],
    ['connection', 'deleteConnection'],
  ] as const)(
    'finishes a pending rotation whose %s was deleted, through ordinary Prepare',
    async (_name, remove) => {
      const id = await create(),
        g = gateway();
      const { token } = await pendingRotation(id, g);
      g[remove]();
      const from = g.calls.length;
      expect(
        await prepareConnectionWebhook(t.db, ws, id, {
          ...options(g.fetcher),
          rotateDeliveryToken: true,
        }),
      ).toMatchObject({
        status: 'unavailable',
        deliveryTokenRotation: 'pending',
        hint: expect.stringContaining('Refresh the webhook URL to rebuild it'),
      });
      expect(writes(g, from)).toEqual([]);
      expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
        status: 'ready',
        deliveryTokenRotation: 'complete',
      });
      expect(writes(g, from)).toEqual(['sources', 'destinations', 'connections']);
      const after = await stored(id);
      expect(after.hookdeckDeliveryToken).toBe(token);
      expect(JSON.parse(after.hookdeckState as string).pendingDeliveryToken).toBeUndefined();
    },
  );
  it('does not re-provision on a 404 from a key of another project', async () => {
    const id = await create(),
      g = gateway();
    const { teamId } = await pendingRotation(id, g);
    expect(teamId).toBe('team_1');
    g.deleteDestination();
    g.listProject('team_other');
    const before = await stored(id),
      from = g.calls.length;
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'unavailable',
      deliveryTokenRotation: 'pending',
      url: customUrl,
    });
    expect(writes(g, from)).toEqual([]);
    expect(await stored(id)).toEqual(before);
    // The same 404 with the prepared project in view is a deleted route.
    g.listProject('team_1');
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
      deliveryTokenRotation: 'complete',
    });
  });
  it('dates a pending rotation once, reports it, and keeps both keys past 24 hours', async () => {
    const id = await create(),
      g = gateway();
    const first = await pendingRotation(id, g);
    const pending = await stored(id);
    const since = Date.parse(first.pendingSince);
    expect(gatewayRotationStatus(pending, new Date(since + 1000))).toEqual({
      since: first.pendingSince,
      overdue: false,
    });
    // A further failed attempt does not restart the clock.
    const failing: typeof fetch = async (url, init) =>
      String(url).endsWith('/dst_1') && init?.body
        ? new Response('', { status: 500 })
        : g.fetcher(url, init);
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(failing),
      rotateDeliveryToken: true,
    });
    const retried = await stored(id);
    expect(JSON.parse(retried.hookdeckState as string).pendingDeliveryToken.pendingSince).toBe(
      first.pendingSince,
    );
    const late = new Date(since + 24 * 60 * 60 * 1000 + 1000);
    expect(gatewayRotationStatus(retried, late)).toEqual({
      since: first.pendingSince,
      overdue: true,
    });
    for (const key of [retried.hookdeckDeliveryToken as string, first.token])
      expect(trustedGatewayDelivery({ [GATEWAY_HEADER]: key }, retried, id)).toBe(true);
    // A live lease hides only a rotation that is not yet overdue.
    const leased = {
      ...retried,
      hookdeckState: JSON.stringify({
        ...JSON.parse(retried.hookdeckState as string),
        leaseUntil: late.getTime() + 60000,
      }),
    };
    expect(gatewayRotationStatus(leased, new Date(since + 1000))).toBeUndefined();
    expect(gatewayRotationStatus(leased, late)?.overdue).toBe(true);
    expect(gatewayRotationStatus({ hookdeckState: 'not json' }, late)).toBeUndefined();
    expect(gatewayRotationStatus({}, late)).toBeUndefined();
    // With no management key there is no way to finish it, and the result says so.
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, id, {
        ...retried,
        hookdeckState: JSON.stringify({
          ...JSON.parse(retried.hookdeckState as string),
          pendingDeliveryToken: {
            ...JSON.parse(retried.hookdeckState as string).pendingDeliveryToken,
            pendingSince: '2020-01-01T00:00:00.000Z',
          },
        }),
      }),
    );
    expect(await prepareConnectionWebhook(t.db, ws, id, directOptions(g.fetcher))).toMatchObject({
      status: 'unavailable',
      deliveryTokenRotation: 'pending',
      hint: expect.stringContaining('over 24 hours'),
    });
  });
  describe('hourly rotation sweep', () => {
    // A workspace per test: the sweep visits every connection in one, including
    // rotations other tests leave pending.
    let shared: string;
    beforeEach(async () => {
      shared = ws;
      ws = await seedWorkspace(t.system);
    });
    afterEach(() => {
      ws = shared;
    });
    const sweep = (fetcher: typeof fetch, now?: () => Date, withKey = true) =>
      sweepGatewayRotations(t.db, [ws], {
        ...(withKey ? options(fetcher) : directOptions(fetcher)),
        ...(now ? { now } : {}),
      });
    const unhealthy = async (id: string) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select()
            .from(schema.outboundEvents)
            .where(eq(schema.outboundEvents.topic, 'connection.unhealthy')),
        )
      ).filter((row) => JSON.stringify(row.payload).includes(id));
    it('finishes a pending rotation by the narrow update, holding no lock across a call', async () => {
      const id = await create(),
        g = gateway();
      const { token } = await pendingRotation(id, g);
      const seen: boolean[] = [];
      const from = g.calls.length;
      const watched: typeof fetch = async (url, init) => {
        seen.push(await lockFree());
        return g.fetcher(url, init);
      };
      const totals = await sweep(watched);
      expect(totals.finished).toBeGreaterThanOrEqual(1);
      expect(writes(g, from)).toEqual(['dst_1']);
      expect(seen.length).toBeGreaterThanOrEqual(4);
      expect(seen.every(Boolean)).toBe(true);
      const after = await stored(id);
      expect(after.hookdeckDeliveryToken).toBe(token);
      expect(JSON.parse(after.hookdeckState as string).pendingDeliveryToken).toBeUndefined();
      expect(await unhealthy(id)).toEqual([]);
    });
    it('never starts a rotation, including one finished after the sweep read it', async () => {
      const id = await create(),
        g = gateway();
      await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
      const before = await stored(id),
        from = g.calls.length;
      await sweep(g.fetcher);
      expect(await stored(id)).toEqual(before);
      expect(writes(g, from)).toEqual([]);
      expect(
        await prepareConnectionWebhook(t.db, ws, id, {
          ...options(g.fetcher),
          rotateDeliveryToken: true,
          finishPendingRotationOnly: true,
        }),
      ).toMatchObject({
        status: 'unavailable',
        hint: 'No gateway credential rotation is pending.',
      });
      expect(await stored(id)).toEqual(before);
    });
    it('leaves a changed route for a person, without writing', async () => {
      const id = await create(),
        g = gateway();
      const { token } = await pendingRotation(id, g);
      g.moveSource('https://hooks.moved.test/e/webhook-source');
      const from = g.calls.length;
      await sweep(g.fetcher);
      expect(writes(g, from)).toEqual([]);
      expect(
        JSON.parse((await stored(id)).hookdeckState as string).pendingDeliveryToken.token,
      ).toBe(token);
    });
    it('alerts once when overdue, with no key and no secret, and keeps both keys', async () => {
      const id = await create(),
        g = gateway();
      const { token, pendingSince } = await pendingRotation(id, g);
      const active = (await stored(id)).hookdeckDeliveryToken as string;
      const late = () => new Date(Date.parse(pendingSince) + 25 * 60 * 60 * 1000);
      const from = g.calls.length;
      expect((await sweep(g.fetcher, undefined, false)).finished).toBe(0);
      expect(await unhealthy(id)).toEqual([]);
      const competing = await Promise.all([
        sweep(g.fetcher, late, false),
        sweep(g.fetcher, late, false),
      ]);
      expect(competing.map((result) => result.alerted).sort()).toEqual([0, 1]);
      expect(competing.every((result) => result.failed === 0)).toBe(true);
      expect(g.calls).toHaveLength(from);
      const events = await unhealthy(id);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({
        connection_id: id,
        source: expect.any(String),
        reason: expect.stringContaining('over 24 hours'),
      });
      for (const key of [token, active]) {
        expect(JSON.stringify(events)).not.toContain(key);
        expect(trustedGatewayDelivery({ [GATEWAY_HEADER]: key }, await stored(id), id)).toBe(true);
      }
      // A later failed attempt keeps the mark, so it cannot alert again.
      const failing: typeof fetch = async (url, init) =>
        String(url).endsWith('/dst_1') && init?.body
          ? new Response('', { status: 500 })
          : g.fetcher(url, init);
      await sweep(failing, late);
      expect(await unhealthy(id)).toHaveLength(1);
      expect(
        JSON.parse((await stored(id)).hookdeckState as string).pendingDeliveryToken
          .overdueAlertedAt,
      ).toBeTruthy();
      // The next success clears it all.
      await sweep(g.fetcher, late);
      expect((await stored(id)).hookdeckDeliveryToken).toBe(token);
    });
    it('spends no time past its budget, but still alerts', async () => {
      const id = await create(),
        g = gateway();
      const { pendingSince } = await pendingRotation(id, g);
      const late = () => new Date(Date.parse(pendingSince) + 25 * 60 * 60 * 1000);
      const from = g.calls.length;
      await sweepGatewayRotations(t.db, [ws], {
        ...options(g.fetcher),
        now: late,
        budgetMs: 0,
      });
      expect(g.calls).toHaveLength(from);
      expect(await unhealthy(id)).toHaveLength(1);
    });
    it('rides analytics.refresh, reporting counts and no secret', async () => {
      const id = await create(),
        g = gateway();
      const { token } = await pendingRotation(id, g);
      const log = vi.fn();
      await analyticsRefreshJob(t.db, { gatewayRotations: options(g.fetcher) }).run({}, {
        log,
      } as never);
      expect(log).toHaveBeenCalledWith(
        'Gateway rotation sweep',
        expect.objectContaining({ finished: expect.any(Number) }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain(token);
      expect((await stored(id)).hookdeckDeliveryToken).toBe(token);
    });
  });
  it('refuses a candidate whose binding no longer matches, without calling the gateway', async () => {
    const id = await create(),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const failing: typeof fetch = async (url, init) =>
      String(url).endsWith('/dst_1') && init?.body
        ? new Response('', { status: 500 })
        : g.fetcher(url, init);
    await prepareConnectionWebhook(t.db, ws, id, {
      ...options(failing),
      rotateDeliveryToken: true,
    });
    const pending = await stored(id);
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, id, { ...pending, hookdeckDeliveryToken: 'c'.repeat(64) }),
    );
    const calls = g.calls.length;
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'unavailable',
      deliveryTokenRotation: 'pending',
    });
    expect(g.calls).toHaveLength(calls);
    expect((await stored(id)).hookdeckDeliveryToken).toBe('c'.repeat(64));
  });
  it('recovers partial provisioning with the same destination token', async () => {
    const id = await create(),
      g = gateway();
    const flaky: typeof fetch = async (url, init) =>
      String(url).endsWith('/connections')
        ? new Response('', { status: 500 })
        : g.fetcher(url, init);
    expect(await prepareConnectionWebhook(t.db, ws, id, options(flaky))).toMatchObject({
      status: 'unavailable',
    });
    const before = await stored(id);
    expect(JSON.parse(before.hookdeckState ?? '{}').lease).toBeUndefined();
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
    });
    expect((await stored(id)).hookdeckDeliveryToken).toBe(before.hookdeckDeliveryToken);
  });
  it('serializes concurrent setup and refuses a stale credential snapshot', async () => {
    const id = await create(),
      g = gateway();
    let release!: () => void, started!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const slow: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/sources')) {
        started();
        await pause;
      }
      return g.fetcher(url, init);
    };
    const first = prepareConnectionWebhook(t.db, ws, id, options(slow));
    await entered;
    try {
      // Somebody else holds the lease. A retry condition the
      // surfaces must print as CONFLICT (exit 6, HTTP 409), not as "a bug in
      // ocmgr; please report it" with a 500 beside it.
      const busy: unknown = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher)).then(
        () => new Error('the second setup should have been refused'),
        (error: unknown) => error,
      );
      expect(busy).toBeInstanceOf(WebhookSetupBusyError);
      expect((busy as Error).message).toContain('already running');
      expect(classifyError(busy)).toMatchObject({
        code: 'CONFLICT',
        kind: 'webhook_setup_busy',
        hint: expect.stringContaining('retry'),
      });
      await t.db.tenant(ws, async (tx) =>
        setCredentials(tx, id, {
          ...(await readCredentials(tx, id)),
          signingSecret: 'rotated-secret',
        }),
      );
    } finally {
      release();
    }
    expect(await first).toMatchObject({ status: 'unavailable' });
    expect((await stored(id)).signingSecret).toBe('rotated-secret');
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toMatchObject({
      status: 'ready',
    });
  });
  it('answers unsupported for a connector the catalogue does not offer a webhook URL for', async () => {
    // `list_connectors.webhook` is `supportsWebhookSetup`; this is the other half
    // of that promise. A handler with no signing secret of its own (a polling
    // piece that kept one, a future catalogue piece with a webhook trigger) must
    // be refused here exactly as the Sources menu hides it.
    const id = await create('piece:reddit'),
      g = gateway();
    const base = options(g.fetcher);
    for (const connector of [
      { name: 'piece:reddit', handleWebhook: async () => ({}) },
      { name: 'discourse', verifyWebhook: () => {}, webhookSecretKey: 'webhookSecret' },
    ]) {
      expect(supportsWebhookSetup(connector as unknown as Connector)).toBe(false);
      expect(
        await prepareConnectionWebhook(t.db, ws, id, {
          ...base,
          connectorFor: () => connector as unknown as Connector,
        }),
      ).toMatchObject({ status: 'unsupported', url: null });
    }
    expect(g.calls).toHaveLength(0);
  });
  it('refuses provider responses that did not enable native verification', async () => {
    const id = await create(),
      g = gateway();
    const unsafe: typeof fetch = async (url, init) => {
      const response = await g.fetcher(url, init);
      if (String(url).endsWith('/sources'))
        return Response.json({
          ...((await response.json()) as Record<string, unknown>),
          authenticated: false,
        });
      return response;
    };
    expect(await prepareConnectionWebhook(t.db, ws, id, options(unsafe))).toMatchObject({
      status: 'unavailable',
      transport: 'direct',
    });
  });
});
