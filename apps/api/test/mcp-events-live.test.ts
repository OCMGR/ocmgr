/** Opt in: OCMGR_MCP_EVENTS_LIVE=1. The bundled Outpost image and a disposable TLS receiver.
 * Add OCMGR_OUTPOST_UPGRADE_LIVE=1 to migrate populated v1.10.0 before delivery.
 * Only the test receiver bypasses public DNS validation; production always denies private IPs.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpsRequest, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureEgress, matchIdentities } from '@ocmgr/engine';
import {
  createOutpostClient,
  type EventsClient,
  mcpTenantId,
  publishEvent,
  publishMcpEvent,
  recordEvent,
  recordEventsDeliverySince,
  withEventActor,
} from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { Webhook } from '../../../packages/events/node_modules/standardwebhooks/dist/index.js';
import { mcpLiveEventId } from '../../../packages/events/src/mcp-tenant.js';
import { type ApiHarness, apiHarness } from './harness.js';
import { liveStack, NEW_OUTPOST, PREVIOUS_OUTPOST, waitFor } from './outpost-live-stack.js';

const receiver = vi.hoisted(() => ({ url: '', ca: Buffer.alloc(0) }));
vi.mock('@ocmgr/egress', async (original) => {
  const real = await original<typeof import('@ocmgr/egress')>();
  return {
    ...real,
    assertPublicDestination: (url: string | URL, ...args: unknown[]) =>
      String(url) === receiver.url
        ? Promise.resolve()
        : real.assertPublicDestination(url, args[0] as 'deny'),
  };
});
vi.mock('../../../packages/events/src/mcp-callback.js', async (original) => {
  const real = await original<typeof import('../../../packages/events/src/mcp-callback.js')>();
  return {
    ...real,
    verifyMcpCallback: real.createCallbackVerifier({
      validate: async (url) => {
        if (url.href !== receiver.url) throw new Error('Unexpected receiver');
      },
      fetch: async (url, init) =>
        new Promise<Response>((resolve, reject) => {
          const local = new URL(String(url));
          local.hostname = '127.0.0.1';
          const req = httpsRequest(
            local,
            {
              method: init?.method,
              headers: init?.headers as Record<string, string>,
              ca: receiver.ca,
              servername: 'host.docker.internal',
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () =>
                resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500 })),
              );
            },
          );
          req.on('error', reject);
          req.end(String(init?.body));
        }),
    }),
  };
});

describe.skipIf(process.env.OCMGR_MCP_EVENTS_LIVE !== '1')(
  'MCP Events through the bundled Outpost image',
  () => {
    let h: ApiHarness;
    let stack: ReturnType<typeof liveStack>;
    let client: EventsClient;
    let server: Server;
    let dir: string;
    const secret = `whsec_${randomBytes(32).toString('base64')}`;
    const received: { path: string; body: string; headers: Record<string, string> }[] = [];
    let verified = 0;
    let callbackDown = false;
    const firstResponse = new Map<string, number>();
    const rpc = async (method: string, params: unknown) => {
      const response = await h.request(`/mcp/${h.workspaceId}`, {
        method: 'POST',
        token: h.readToken,
        headers: {
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        result: { id: string; cursor: string };
        error?: { code: number };
      }>;
    };
    const upgrade = process.env.OCMGR_OUTPOST_UPGRADE_LIVE === '1';
    const migrationTenants = ['legacy:one', 'legacy:two'];
    const migrated = new Map<string, Awaited<ReturnType<EventsClient['createDestination']>>>();
    const subscribePair = async () => {
      const admin = await client.createDestination(h.workspaceId, {
        type: 'webhook',
        topics: '*',
        config: { url: receiver.url.replace('/agent', '/admin') },
      });
      const earlierPortal = await client.portalUrl(h.workspaceId);
      const subscribed = await rpc('events/subscribe', {
        name: 'member.created',
        arguments: { source: 'generic' },
        delivery: { mode: 'webhook', url: receiver.url, secret },
      });
      expect(subscribed.error).toBeUndefined();
      expect(subscribed.result?.id).toMatch(/^sub_/);
      expect(verified).toBe(1);
      return { admin, earlierPortal, subscribed };
    };
    let existing: Awaited<ReturnType<typeof subscribePair>> | undefined;
    const start = async (image: string) => {
      stack.migrate(image);
      await stack.serve('allow', '', image, ['-v', `${join(dir, 'cert.pem')}:/receiver-ca.pem:ro`]);
      client = createOutpostClient({ url: stack.url, apiKey: stack.apiKey });
      // Only this disposable test admits a TLS loopback receiver. Production's
      // deny-mode subscribe gate is exercised by mcp-review.test.ts.
      client.assertMcpDelivery = async () => {};
    };
    beforeAll(async () => {
      configureEgress('allow');
      dir = mkdtempSync(join(tmpdir(), 'ocmgr-mcp-receiver-'));
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          join(dir, 'key.pem'),
          '-out',
          join(dir, 'cert.pem'),
          '-days',
          '1',
          '-subj',
          '/CN=host.docker.internal',
          '-addext',
          'subjectAltName=DNS:host.docker.internal',
        ],
        { stdio: 'ignore' },
      );
      receiver.ca = readFileSync(join(dir, 'cert.pem'));
      server = createServer(
        { key: readFileSync(join(dir, 'key.pem')), cert: receiver.ca },
        async (req, res) => {
          let body = '';
          for await (const chunk of req) body += chunk;
          const headers = req.headers as Record<string, string>;
          const data = JSON.parse(body);
          if (data.type === 'verification') {
            new Webhook(secret).verify(body, headers);
            verified++;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ challenge: data.challenge }));
          } else {
            received.push({ path: req.url ?? '', body, headers });
            if (req.url === '/agent') {
              res.statusCode = firstResponse.get(data.eventId) ?? (callbackDown ? 503 : 200);
              firstResponse.delete(data.eventId);
            }
            res.end('ok');
          }
        },
      );
      await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No receiver port');
      receiver.url = `https://host.docker.internal:${address.port}/agent`;
      stack = liveStack();
      h = await apiHarness({ eventsClient: () => client });
      await h.t.db.tenant(h.workspaceId, (tx) => recordEventsDeliverySince(tx));
      await stack.prepare(h.t);
      stack.env.SSL_CERT_FILE = '/receiver-ca.pem';
      stack.env.MAX_DESTINATIONS_PER_TENANT = '2';
      stack.env.LOG_BATCH_THRESHOLD_SECONDS = '1';
      stack.env.RETRY_INTERVAL_SECONDS = '5';
      if (upgrade) {
        await start(PREVIOUS_OUTPOST);
        existing = await subscribePair();
        // A normal Datum workspace and MCP principal should require no key moves.
        expect(stack.plan(NEW_OUTPOST)).toMatch(/keys_to_move:\s*0\b/);
        for (const tenant of migrationTenants) {
          const created = await client.createDestination(tenant, {
            type: 'webhook',
            topics: ['member.updated'],
            config: {
              url: receiver.url.replace('/agent', '/migration'),
              custom_headers: JSON.stringify({ 'X-Old': 'remove', 'X-Tenant': tenant }),
            },
          });
          migrated.set(tenant, created);
        }
        stack.stopServer();
        expect(stack.plan(NEW_OUTPOST)).toMatch(/keys_to_move:\s*[1-9]\d*/);
      }
      await start(NEW_OUTPOST);
      if (upgrade) expect(stack.plan(NEW_OUTPOST)).toContain('All migrations are up to date');
    }, 180_000);
    afterAll(async () => {
      stack?.close();
      await h?.close();
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
      if (dir) rmSync(dir, { recursive: true, force: true });
      configureEgress('allow');
    });
    it.runIf(upgrade)(
      'moves Redis keys, scopes duplicate IDs by tenant and replaces webhook headers',
      async () => {
        const event = {
          id: randomUUID(),
          topic: 'member.updated',
          data: {},
          occurredAt: new Date(),
          createdAt: new Date().toISOString(),
        };
        for (const [workspaceId, { destination }] of migrated) {
          await client.updateDestination(workspaceId, destination.id, {
            config: { custom_headers: JSON.stringify({ 'x-tenant': workspaceId }) },
          });
          expect((await client.publish({ ...event, workspaceId }))?.duplicate).toBe(false);
          expect((await client.publish({ ...event, workspaceId }))?.duplicate).toBe(true);
        }
        const deliveries = () => received.filter((r) => r.path === '/migration');
        await waitFor(async () => deliveries().length >= migrationTenants.length);
        expect(
          deliveries()
            .map((r) => r.headers['x-tenant'])
            .sort(),
        ).toEqual(migrationTenants);
        for (const r of deliveries()) {
          expect(r.headers['x-old']).toBeUndefined();
          const tenant = r.headers['x-tenant'] ?? '';
          new Webhook(migrated.get(tenant)?.signingSecret ?? '').verify(r.body, r.headers);
        }

        // Clearing the migrated map must remove the headers from signed deliveries.
        for (const [workspaceId, { destination, signingSecret }] of migrated) {
          await client.updateDestination(workspaceId, destination.id, {
            config: { custom_headers: '' },
          });
          const id = randomUUID();
          await client.publish({ ...event, workspaceId, id });
          const cleared = () => deliveries().find((r) => r.headers['webhook-id'] === id);
          await waitFor(async () => Boolean(cleared()));
          const delivery = cleared();
          if (!delivery) throw new Error('Missing delivery after clearing headers');
          new Webhook(signingSecret ?? '').verify(delivery.body, delivery.headers);
          expect(delivery.headers['x-old']).toBeUndefined();
          expect(delivery.headers['x-tenant']).toBeUndefined();
        }
      },
      120_000,
    );
    it('verifies, filters and signs the MCP envelope while preserving native wildcard payloads', async () => {
      const { admin, earlierPortal, subscribed } = existing ?? (await subscribePair());
      await expect(client.portalUrl(h.workspaceId)).resolves.toEqual(expect.any(String));
      const token = new URL(earlierPortal).searchParams.get('token');
      // A workspace token minted before the upgrade must still reach its own destination.
      const ownDestination = await fetch(
        `${stack.url}/api/v1/tenants/${h.workspaceId}/destinations/${admin.destination.id}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(ownDestination.status).toBe(200);
      await ownDestination.arrayBuffer();
      const { schema: tables } = await import('@ocmgr/db');
      const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(tables.mcpSubscriptions),
      );
      if (!stored) throw new Error('Missing principal binding');
      const principalTenant = mcpTenantId(h.workspaceId, stored.principal);
      // A workspace token issued before creation cannot read the agent at
      // either the workspace path or the actual principal-tenant path.
      for (const tenant of [h.workspaceId, principalTenant]) {
        const reachable = await fetch(
          `${stack.url}/api/v1/tenants/${tenant}/destinations/${subscribed.result.id}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        expect([401, 403, 404]).toContain(reachable.status);
        await reachable.arrayBuffer();
      }
      expect((await client.destination(h.workspaceId, admin.destination.id)).topics).toEqual(['*']);
      const wrong = await rpc('events/subscribe', {
        name: 'member.created',
        arguments: { source: 'github' },
        delivery: { mode: 'webhook', url: receiver.url, secret },
      });
      expect(wrong.result?.id).toMatch(/^sub_/);
      const capped = await rpc('events/subscribe', {
        name: 'member.created',
        arguments: { source: 'slack' },
        delivery: { mode: 'webhook', url: receiver.url, secret },
      });
      expect(capped.error).toMatchObject({ code: -32013 });
      const pushed = await h.request('/community/v1/source/9101/user', {
        method: 'POST',
        body: JSON.stringify({
          id: 'mcp-live-person',
          fullName: 'Live Member',
          email: 'private@example.com',
        }),
      });
      expect(pushed.status).toBeLessThan(300);
      const events = await h.json<{
        events: { id: string; topic: string; payload: Record<string, unknown> }[];
      }>('/v1/events');
      const event = events.events.find((e) => e.topic === 'member.created');
      if (!event) throw new Error('Push produced no member event');
      const original = event;
      const published = await h.request('/v1/events/publish', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({ event_id: event.id }),
      });
      expect(published.status).toBe(200);
      expect(await published.json()).toMatchObject({ published: 1 });
      await waitFor(async () =>
        received.some((r) => r.path === '/admin' && JSON.parse(r.body).event_id === event.id),
      );
      await publishMcpEvent(
        (fn) => h.t.db.tenant(h.workspaceId, fn),
        h.workspaceId,
        event.id,
        stored.principal,
        client,
        'https://ocmgr.test',
      );
      expect(received.filter((r) => r.path === '/agent')).toHaveLength(0);
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const identities = await tx
          .select({ id: tables.identities.id })
          .from(tables.identities)
          .where(eq(tables.identities.memberId, String(event.payload.member_id)));
        expect(identities).toHaveLength(1);
        await matchIdentities(
          tx,
          identities.map((i) => i.id),
        );
      });
      await publishMcpEvent(
        (fn) => h.t.db.tenant(h.workspaceId, fn),
        h.workspaceId,
        event.id,
        stored.principal,
        client,
        'https://ocmgr.test',
      );
      await waitFor(
        async () =>
          received.some((r) => r.path === '/agent') &&
          received.some((r) => r.path === '/admin' && JSON.parse(r.body).event_id === event.id),
      );
      const agent = received.filter((r) => r.path === '/agent');
      expect(agent).toHaveLength(1);
      const delivery = agent[0];
      if (!delivery) throw new Error('Missing agent delivery');
      new Webhook(secret).verify(delivery.body, delivery.headers);
      const envelope = JSON.parse(delivery.body);
      expect(envelope).toMatchObject({
        eventId: `mcp.${h.workspaceId}.${event.id}.${principalTenant}.${subscribed.result.id}`,
        name: 'member.created',
        cursor: expect.any(String),
        data: { workspace_id: h.workspaceId },
      });
      expect(delivery.headers['webhook-id']).toBe(envelope.eventId);
      expect(delivery.headers['x-mcp-subscription-id']).toBe(subscribed.result.id);
      expect(delivery.body).not.toContain('private@example.com');
      const native = received.find(
        (r) => r.path === '/admin' && JSON.parse(r.body).event_id === event.id,
      );
      if (!native) throw new Error('Missing native delivery');
      expect(JSON.parse(native.body)).toEqual(original.payload);
      new Webhook(admin.signingSecret ?? '').verify(native.body, native.headers);
      expect(
        received.filter((r) => r.path === '/admin').every((r) => !JSON.parse(r.body).eventId),
      ).toBe(true);
      expect((await client.destinations(h.workspaceId)).map((d) => d.id)).toEqual([
        admin.destination.id,
      ]);
      await expect(
        client.updateDestination(h.workspaceId, subscribed.result.id, { topics: '*' }),
      ).rejects.toThrow();
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
        h.t.db.tenant(h.workspaceId, fn);
      const { schema } = await import('@ocmgr/db');
      const [subscription] = await run((tx) => tx.select().from(schema.mcpSubscriptions));
      if (!subscription) throw new Error('No subscription');
      const own = await withEventActor(
        { type: 'api', id: subscription.principal.slice('api:'.length) },
        () =>
          run((tx) =>
            recordEvent(tx, {
              topic: 'member.created',
              data: { member_id: randomUUID(), sources: ['generic'] },
            }),
          ),
      );
      await publishEvent(run, h.workspaceId, own.id, client, { publicUrl: 'https://ocmgr.test' });
      await publishMcpEvent(
        run,
        h.workspaceId,
        own.id,
        stored.principal,
        client,
        'https://ocmgr.test',
      );
      await waitFor(async () =>
        received.some((r) => r.path === '/admin' && JSON.parse(r.body).event_id === own.id),
      );
      expect(
        received.some((r) => r.path === '/agent' && JSON.parse(r.body).eventId.includes(own.id)),
      ).toBe(false);
      await rpc('events/unsubscribe', {
        name: 'member.created',
        arguments: { source: 'generic' },
        delivery: { mode: 'webhook', url: receiver.url },
      });
      const missed = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['generic'] },
        }),
      );
      await publishEvent(run, h.workspaceId, missed.id, client, {
        publicUrl: 'https://ocmgr.test',
      });
      await waitFor(async () =>
        received.some((r) => r.path === '/admin' && JSON.parse(r.body).event_id === missed.id),
      );
      // Count native deliveries only. The wildcard destination also receives each
      // event's `.commonroom` companion, which can land after this snapshot
      // without any replay reaching the native destination.
      const nativeDeliveries = () =>
        received.filter((r) => r.path === '/admin' && JSON.parse(r.body).event_id !== undefined);
      const nativeCount = nativeDeliveries().length;
      const resumed = await rpc('events/subscribe', {
        name: 'member.created',
        arguments: { source: 'generic' },
        delivery: { mode: 'webhook', url: receiver.url, secret },
        cursor: subscribed.result.cursor,
      });
      expect(resumed.error).toBeUndefined();
      await waitFor(async () =>
        received.some((r) => r.path === '/agent' && JSON.parse(r.body).eventId.includes(missed.id)),
      );
      expect(nativeDeliveries()).toHaveLength(nativeCount);
      const replayed = received.find(
        (r) => r.path === '/agent' && JSON.parse(r.body).eventId.includes(missed.id),
      );
      if (!replayed) throw new Error('Missing replay');
      new Webhook(secret).verify(replayed.body, replayed.headers);
      expect(replayed.headers['x-mcp-subscription-id']).toBe(resumed.result.id);
    }, 120_000);
    // Upgrade setup subscribes before any test runs. Release both destination
    // slots even when running a later delivery test on its own.
    const clearCreatedSubscriptions = async () => {
      for (const source of ['generic', 'github'])
        await rpc('events/unsubscribe', {
          name: 'member.created',
          arguments: { source },
          delivery: { mode: 'webhook', url: receiver.url },
        });
    };
    it('stops only the rejected MCP delivery on 410 or 413 and still retries 503', async () => {
      await clearCreatedSubscriptions();
      const input = {
        name: 'member.updated',
        arguments: {},
        delivery: { mode: 'webhook', url: receiver.url, secret },
      };
      const { result: sub, error } = await rpc('events/subscribe', input);
      expect(error).toBeUndefined();
      const { schema } = await import('@ocmgr/db');
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
        h.t.db.tenant(h.workspaceId, fn);
      const [stored] = await run((tx) =>
        tx.select().from(schema.mcpSubscriptions).where(eq(schema.mcpSubscriptions.id, sub.id)),
      );
      if (!stored) throw new Error('Missing subscription');
      const tenant = mcpTenantId(h.workspaceId, stored.principal);
      const send = async (status: number) => {
        const event = await run((tx) =>
          recordEvent(tx, {
            topic: 'member.updated',
            data: { member_id: randomUUID(), changed: ['profile'] },
          }),
        );
        const id = mcpLiveEventId(h.workspaceId, event.id, tenant, sub.id);
        firstResponse.set(id, status);
        await publishEvent(run, h.workspaceId, event.id, client);
        await publishMcpEvent(
          run,
          h.workspaceId,
          event.id,
          stored.principal,
          client,
          'https://ocmgr.test',
        );
        return id;
      };
      const gone = await send(410);
      const large = await send(413);
      const transient = await send(503);
      const hasAttempt = async (id: string, code: string) =>
        (await client.attempts(tenant, { destinationId: sub.id })).attempts.some(
          (a) => a.eventId === id && a.code === code,
        );
      await waitFor(
        async () => (await hasAttempt(gone, '410')) && (await hasAttempt(large, '413')),
      );
      // A later automatic retry proves the scheduler ran. Nothing has refreshed
      // or re-enabled the subscription before the next successful delivery.
      await waitFor(() => hasAttempt(transient, '200'));
      expect(await hasAttempt(transient, '503')).toBe(true);
      const next = await send(200);
      await waitFor(() => hasAttempt(next, '200'));
      const deliveries = (id: string) => received.filter((r) => r.headers['webhook-id'] === id);
      expect([gone, large, transient, next].map((id) => deliveries(id).length)).toEqual([
        1, 1, 2, 1,
      ]);
      for (const delivery of [gone, large, transient, next].flatMap(deliveries)) {
        expect(delivery.headers['x-mcp-subscription-id']).toBe(sub.id);
        new Webhook(secret).verify(delivery.body, delivery.headers);
      }
      const refresh = await rpc('events/subscribe', { ...input, cursor: sub.cursor });
      expect(refresh.error).toBeUndefined();
      expect(refresh.result.cursor).not.toBe(sub.cursor);
      await rpc('events/unsubscribe', input);
    }, 120_000);
    it('delivers to two authorized destinations and retries live failures under the same webhook IDs', async () => {
      await clearCreatedSubscriptions();
      const inputs = [{}, { skip_self: false }].map((args) => ({
        name: 'member.updated',
        arguments: args,
        delivery: { mode: 'webhook', url: receiver.url, secret },
      }));
      const subs = [];
      for (const input of inputs) {
        const result = await rpc('events/subscribe', input);
        expect(result.error).toBeUndefined();
        subs.push(result.result);
      }
      const { schema } = await import('@ocmgr/db');
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
        h.t.db.tenant(h.workspaceId, fn);
      const [stored] = await run((tx) => tx.select().from(schema.mcpSubscriptions));
      if (!stored) throw new Error('Missing subscription');
      const tenant = mcpTenantId(h.workspaceId, stored.principal);
      expect(tenant).toMatch(/^mcp_[a-f0-9]{64}$/);
      const event = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.updated',
          data: { member_id: randomUUID(), changed: ['profile'] },
        }),
      );
      callbackDown = true;
      await publishEvent(run, h.workspaceId, event.id, client);
      await publishMcpEvent(
        run,
        h.workspaceId,
        event.id,
        stored.principal,
        client,
        'https://ocmgr.test',
      );
      const deliveries = () =>
        received.filter(
          (r) => r.path === '/agent' && JSON.parse(r.body).eventId.includes(event.id),
        );
      await waitFor(async () => {
        const page = await client.attempts(tenant, { status: 'failed' });
        return (
          new Set(
            page.attempts.filter((a) => a.eventId.includes(event.id)).map((a) => a.destinationId),
          ).size === 2
        );
      });
      expect(new Set(deliveries().map((r) => r.headers['x-mcp-subscription-id'])).size).toBe(2);
      const liveIds = new Set(deliveries().map((r) => r.headers['webhook-id']));
      expect(liveIds.size).toBe(2);
      callbackDown = false;
      for (let i = 0; i < inputs.length; i++) {
        const result = await rpc('events/subscribe', { ...inputs[i], cursor: subs[i]?.cursor });
        expect(result.error).toBeUndefined();
      }
      await waitFor(async () => {
        const page = await client.attempts(tenant, { status: 'success' });
        return (
          new Set(
            page.attempts.filter((a) => a.eventId.includes(event.id)).map((a) => a.destinationId),
          ).size === 2
        );
      });
      expect(new Set(deliveries().map((r) => r.headers['webhook-id']))).toEqual(liveIds);
      for (const delivery of deliveries()) {
        new Webhook(secret).verify(delivery.body, delivery.headers);
        expect(JSON.parse(delivery.body).eventId).toBe(delivery.headers['webhook-id']);
      }
    }, 120_000);
    it('delivers filtered tag and organisation-set triggers with once-per-member admission', async () => {
      await clearCreatedSubscriptions();
      for (const args of [{}, { skip_self: false }])
        await rpc('events/unsubscribe', {
          name: 'member.updated',
          arguments: args,
          delivery: { mode: 'webhook', url: receiver.url },
        });
      const tagId = randomUUID();
      const setId = randomUUID();
      const subscribe = async (name: string, args: Record<string, string | boolean>) => {
        const result = await rpc('events/subscribe', {
          name,
          arguments: args,
          delivery: { mode: 'webhook', url: receiver.url, secret },
        });
        expect(result.error).toBeUndefined();
        return result.result.id;
      };
      const tagged = await subscribe('member.tagged', { tag_id: tagId, once_per_member: true });
      const entered = await subscribe('organisation_set.entered', { organisation_set_id: setId });
      const { schema } = await import('@ocmgr/db');
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
        h.t.db.tenant(h.workspaceId, fn);
      const member = await run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
      const [stored] = await run((tx) =>
        tx.select().from(schema.mcpSubscriptions).where(eq(schema.mcpSubscriptions.id, tagged)),
      );
      if (!stored) throw new Error('Missing subscription');
      const tenant = mcpTenantId(h.workspaceId, stored.principal);
      const inputs = [
        { topic: 'member.tagged', data: { member_id: member.memberId, tag_id: randomUUID() } },
        {
          topic: 'member.tagged',
          data: { member_id: member.memberId, tag_id: tagId },
          expected: tagged,
        },
        { topic: 'member.tagged', data: { member_id: member.memberId, tag_id: tagId } },
        {
          topic: 'organisation_set.entered',
          data: { organisation_set_id: setId, organisation_id: randomUUID() },
          expected: entered,
        },
      ];
      const expectedDeliveries = [];
      for (const { expected, ...input } of inputs) {
        const event = await run((tx) => recordEvent(tx, input));
        if (expected)
          expectedDeliveries.push({
            subscription: expected,
            event: mcpLiveEventId(h.workspaceId, event.id, tenant, expected),
          });
        await publishEvent(run, h.workspaceId, event.id, client);
        await publishMcpEvent(
          run,
          h.workspaceId,
          event.id,
          stored.principal,
          client,
          'https://ocmgr.test',
        );
      }
      const deliveries = () =>
        received.filter(
          (r) =>
            r.path === '/agent' &&
            [tagged, entered].includes(r.headers['x-mcp-subscription-id'] ?? ''),
        );
      await waitFor(async () => deliveries().length >= expectedDeliveries.length);
      const actual = deliveries().map((delivery) => {
        new Webhook(secret).verify(delivery.body, delivery.headers);
        return {
          subscription: delivery.headers['x-mcp-subscription-id'],
          event: JSON.parse(delivery.body).eventId,
        };
      });
      expect(actual).toHaveLength(2);
      expect(actual).toEqual(expect.arrayContaining(expectedDeliveries));
      expect(await run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toHaveLength(1);
    }, 120_000);
  },
);
