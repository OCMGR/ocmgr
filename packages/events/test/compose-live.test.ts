/** Opt-in real delivery, signature verification and log retention; see test/fixtures/site/events.md. */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { Webhook } from 'standardwebhooks';
import { describe, expect, it } from 'vitest';
import { CATALOGUE, createOutpostClient, TOPICS } from '../src/index.js';

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected live test result');
  return value;
}

// Run apps/api/test/host-reporting/certificates.sh in a private directory.
// Mount only cert.pem into the test Outpost container as SSL_CERT_FILE.
function receiverTls() {
  const dir = process.env.OCMGR_EVENTS_TEST_TLS_DIR;
  if (!dir)
    throw new Error('Set OCMGR_EVENTS_TEST_TLS_DIR to the test receiver certificate directory.');
  return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'leaf.pem')) };
}

const live = process.env.OCMGR_EVENTS_LIVE === '1';

describe.skipIf(!live)('the events profile, live', () => {
  it('fences a later ordinary publish of an old event for only the skipped destination', async () => {
    const env = parseEnv(readFileSync(new URL('../../../deploy/.env', import.meta.url), 'utf8'));
    const client = createOutpostClient({
      url: `http://127.0.0.1:${env.OUTPOST_PORT || '3333'}`,
      apiKey: env.OUTPOST_API_KEY ?? '',
    });
    const ws = randomUUID(),
      destinations: string[] = [];
    const server = createServer(receiverTls(), (req, res) => {
      req.resume();
      res.writeHead(200);
      res.end('accepted');
    });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      for (let i = 0; i < 2; i++) {
        const result = await client.createDestination(ws, {
          type: 'webhook',
          topics: ['member.created'],
          config: { url: `https://host.docker.internal:${port}/events` },
        });
        destinations.push(result.destination.id);
      }
      const skipped = required(destinations[0]),
        other = required(destinations[1]);
      await client.setDestinationEnabled(ws, skipped, false);
      const decision = new Date();
      await client.setDestinationFence(ws, skipped, decision.toISOString());
      await client.setDestinationEnabled(ws, skipped, true);
      const old = await client.publish({
        id: randomUUID(),
        workspaceId: ws,
        topic: 'member.created',
        data: {},
        occurredAt: decision,
        createdAt: new Date(decision.getTime() - 60_000).toISOString(),
      });
      expect(old?.destinationIds).toEqual([other]);
      const fresh = await client.publish({
        id: randomUUID(),
        workspaceId: ws,
        topic: 'member.created',
        data: {},
        occurredAt: new Date(0),
        createdAt: decision.toISOString(),
      });
      expect(fresh?.destinationIds.sort()).toEqual([...destinations].sort());
    } finally {
      for (const id of destinations) await client.deleteDestination(ws, id);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('delivers every topic with Standard Webhooks, retries, and retires the old signing key', async () => {
    const env = parseEnv(readFileSync(new URL('../../../deploy/.env', import.meta.url), 'utf8'));
    const client = createOutpostClient({
      url: `http://127.0.0.1:${env.OUTPOST_PORT || '3333'}`,
      apiKey: env.OUTPOST_API_KEY ?? '',
    });
    const ws = randomUUID();
    const received: { body: string; headers: Record<string, string> }[] = [];
    const server = createServer(receiverTls(), async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received.push({ body, headers: req.headers as Record<string, string> });
      res.writeHead(200);
      res.end('accepted');
    });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    const port = (server.address() as { port: number }).port;
    let destinationId: string | undefined;
    const waitUntil = async (predicate: () => Promise<boolean> | boolean) => {
      const deadline = Date.now() + 45_000;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for live delivery');
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    };
    try {
      expect(await client.health()).toEqual({ ok: true });
      await client.ensureTenant(ws);
      expect(await client.destinations(ws)).toEqual([]);
      expect((await client.destinationTypes()).some((t) => t.type === 'webhook')).toBe(true);
      const created = await client.createDestination(ws, {
        type: 'webhook',
        topics: '*',
        config: { url: `https://host.docker.internal:${port}/events` },
      });
      destinationId = created.destination.id;
      if (!created.signingSecret) throw new Error('Missing one-time signing secret');
      const original = new Webhook(created.signingSecret);
      expect(JSON.stringify(await client.destination(ws, destinationId))).not.toContain(
        created.signingSecret,
      );
      // Wildcards cover native topics only. Compatibility deliveries require explicit opt-in.
      expect(await client.hasCommonRoomDestination?.(ws)).toBe(false);
      await client.updateDestination(ws, destinationId, { topics: TOPICS });
      expect(await client.hasCommonRoomDestination?.(ws)).toBe(true);
      expect(
        (await client.setDestinationEnabled(ws, destinationId, false)).disabledAt,
      ).not.toBeNull();
      expect((await client.setDestinationEnabled(ws, destinationId, true)).disabledAt).toBeNull();
      const eventIds: string[] = [];
      for (const item of CATALOGUE) {
        const id = randomUUID();
        eventIds.push(id);
        const published = await client.publish({
          id,
          workspaceId: ws,
          topic: item.topic,
          data: item.sample as Record<string, unknown>,
          createdAt: new Date().toISOString(),
          occurredAt: new Date(),
        });
        expect(published?.destinationIds, item.topic).toEqual([destinationId]);
      }
      await waitUntil(() => received.length >= CATALOGUE.length);
      for (const receivedEvent of received)
        expect(receivedEvent.headers['webhook-datum_created_at']).toMatch(/\.\d{6}Z$/);
      const verified = received.map((r) => original.verify(r.body, r.headers));
      for (const item of CATALOGUE) expect(verified).toContainEqual(item.sample);
      await waitUntil(
        async () =>
          (await client.attempts(ws, { pageLimit: 1000 })).attempts.length >= CATALOGUE.length,
      );
      const page = await client.attempts(ws, { destinationId });
      expect(page.attempts.every((a) => a.status === 'success')).toBe(true);
      expect(
        (await client.attempt(ws, required(page.attempts[0]).id, { includeResponse: false })).code,
      ).toBe('200');
      const beforeRetry = received.length;
      await client.retry(ws, required(eventIds[0]), destinationId);
      await waitUntil(() => received.length > beforeRetry);
      original.verify(required(received.at(-1)).body, required(received.at(-1)).headers);
      const rotated = await client.rotateWebhookSecret(ws, destinationId);
      if (rotated.signingSecret === created.signingSecret)
        throw new Error('Rotation did not change the secret');
      // Credentials are part of the publisher-cache key: prove the very
      // next delivery, without waiting for the cache TTL.
      const rotationId = randomUUID();
      await client.publish({
        id: rotationId,
        workspaceId: ws,
        topic: 'member.created',
        data: {
          ...(required(CATALOGUE.find((item) => item.topic === 'member.created')).sample as Record<
            string,
            unknown
          >),
          event_id: rotationId,
        },
        createdAt: new Date().toISOString(),
        occurredAt: new Date(),
      });
      await waitUntil(() => received.some((r) => JSON.parse(r.body).event_id === rotationId));
      const last = required(received.find((r) => JSON.parse(r.body).event_id === rotationId));
      new Webhook(rotated.signingSecret).verify(last.body, last.headers);
      expect(() => original.verify(last.body, last.headers)).toThrow();
      expect((await client.destinations(ws))[0]?.lastAttemptStatus).toBe('success');
    } finally {
      if (destinationId) await client.deleteDestination(ws, destinationId);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('expires both retained log copies after 14 days while retaining recent deliveries', () => {
    const id = randomUUID();
    const compose = [
      'compose',
      '-f',
      new URL('../../../deploy/docker-compose.yml', import.meta.url).pathname,
    ];
    const sql = (statement: string) =>
      execFileSync(
        'docker',
        [
          ...compose,
          'exec',
          '-T',
          'db',
          'psql',
          '-U',
          'ocmgr',
          '-d',
          'ocmgr',
          '-X',
          '-At',
          '-v',
          'ON_ERROR_STOP=1',
        ],
        { input: statement, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
      ).trim();
    sql(`INSERT INTO outpost.events (id,tenant_id,time,topic,eligible_for_retry,data,metadata)
      VALUES ('${id}', '${id}', now()-interval '14 days 1 hour','member.created',true,'{}','{}'),
             ('${id}-recent', '${id}', now()-interval '13 days 23 hours','member.created',true,'{}','{}');
      INSERT INTO outpost.attempts (id,event_id,destination_id,status,time,tenant_id,topic,event_time,eligible_for_retry,event_data,event_metadata)
      VALUES ('${id}', '${id}', 'synthetic','success',now(),'${id}','member.created',now()-interval '14 days 1 hour',true,'{}','{}'),
             ('${id}-recent', '${id}-recent', 'synthetic','success',now(),'${id}','member.created',now()-interval '13 days 23 hours',true,'{}','{}');`);
    execFileSync(
      'docker',
      [...compose, 'run', '--rm', '--no-deps', '-e', 'RETENTION_ONCE=1', 'outpost-retention'],
      { stdio: 'pipe' },
    );
    expect(
      sql(
        `SELECT id FROM outpost.events WHERE tenant_id='${id}';
         SELECT id FROM outpost.attempts WHERE tenant_id='${id}';`,
      ),
    ).toBe(`${id}-recent\n${id}-recent`);
  });
});
