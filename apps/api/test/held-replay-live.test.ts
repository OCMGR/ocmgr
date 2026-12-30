/**
 * Opt in: OCMGR_HELD_REPLAY_LIVE=1. Held replay against a real Outpost, Redis,
 * RabbitMQ and HTTPS receiver. `packages/events/test/held-orderings.test.ts`
 * checks far more orders, but against a stand-in: this file checks that Outpost
 * does what the stand-in and `models/HeldReplay.tla` assume.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { configureEgress } from '@ocmgr/engine';
import {
  createOutpostClient,
  type DestinationView,
  type EventsClient,
  processHeldPage,
  recordEvent,
  recordEventsDeliverySince,
} from '@ocmgr/events';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness } from './harness.js';
import { liveStack, NEW_OUTPOST, waitFor } from './outpost-live-stack.js';

const live = process.env.OCMGR_HELD_REPLAY_LIVE === '1';
const image = process.env.OCMGR_TEST_OUTPOST_IMAGE ?? NEW_OUTPOST;
const seeds = (process.env.OCMGR_HELD_REPLAY_SEEDS ?? '1,2,3').split(',').map(Number);
const MINUTE = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Mulberry32: one seed always gives the same steps. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe.skipIf(!live)('held replay through a real Outpost', () => {
  let h: ApiHarness;
  let stack: ReturnType<typeof liveStack>;
  let client: EventsClient;
  let receiverUrl = '';
  let tlsDir: string | undefined;
  /** Paths whose requests get a 500. */
  const broken = new Set<string>();
  const received: { path: string; eventId: string; ok: boolean }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const path = req.url ?? '';
    const ok = !broken.has(path);
    received.push({ path, eventId: JSON.parse(body).event_id, ok });
    res.writeHead(ok ? 200 : 500);
    res.end();
  });

  beforeAll(async () => {
    configureEgress('allow');
    stack = liveStack();
    tlsDir = mkdtempSync(join(tmpdir(), 'held-replay-receiver-'));
    execFileSync('sh', [join(import.meta.dirname, 'host-reporting/certificates.sh')], {
      cwd: tlsDir,
      stdio: 'ignore',
    });
    server.setSecureContext({
      key: readFileSync(join(tlsDir, 'key.pem')),
      cert: readFileSync(join(tlsDir, 'leaf.pem')),
    });
    stack.env.SSL_CERT_FILE = '/receiver-ca.pem';
    h = await apiHarness({ eventsClient: () => client });
    await h.t.db.tenant(h.workspaceId, (tx) => recordEventsDeliverySince(tx));
    await stack.prepare(h.t);
    stack.migrate(image);
    await stack.serve('allow', '', image, [
      '-v',
      `${join(tlsDir, 'cert.pem')}:/receiver-ca.pem:ro`,
    ]);
    client = createOutpostClient({ url: stack.url, apiKey: stack.apiKey });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    receiverUrl = `https://host.docker.internal:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    stack?.close();
    if (tlsDir) rmSync(tlsDir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await h?.close();
  });

  const run = <T>(fn: Parameters<typeof h.t.db.tenant<T>>[1]) => h.t.db.tenant(h.workspaceId, fn);
  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const r = await h.request(path, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify(body),
    });
    // The body can hold a one-time signing secret: name the status only.
    expect(r.status, path).toBe(200);
    return r.json() as Promise<T>;
  };

  async function destination() {
    const path = `/${randomUUID()}`;
    const { destination: made } = await call<{ destination: DestinationView }>('/v1/destinations', {
      type: 'webhook',
      topics: ['member.created'],
      config: { url: receiverUrl + path },
    });
    const id = made.id;
    const record = async () =>
      (
        await run((tx) =>
          recordEvent(tx, {
            topic: 'member.created',
            data: { member_id: randomUUID(), sources: ['github'], profile: {} },
          }),
        )
      ).id;
    const publish = async () => {
      const event = await record();
      await call('/v1/events/publish', { event_id: event });
      return event;
    };
    const attempts = async (eventId: string) =>
      (await client.attempts(h.workspaceId, { eventId, destinationId: id })).attempts;
    const deliveries = (eventId: string) =>
      received.filter((r) => r.path === path && r.ok && r.eventId === eventId).length;
    /**
     * Run the catch-up of every window, as if it were this much later. In the
     * first minute after a disable, it leaves events without any attempt alone.
     */
    const settle = async (later = MINUTE) => {
      const now = () => new Date(Date.now() + later);
      const holds = await run((tx) =>
        tx.select().from(schema.destinationHolds).orderBy(asc(schema.destinationHolds.disabledAt)),
      );
      for (const hold of holds.filter((row) => row.destinationId === id))
        while (await processHeldPage(run, client, h.workspaceId, hold.id, now));
    };
    const states = async () =>
      Object.fromEntries(
        (await run((tx) => tx.select().from(schema.destinationHeldDeliveries)))
          .filter((row) => row.destinationId === id)
          .map((row) => [row.eventId, row.state]),
      );
    return {
      id,
      record,
      publish,
      attempts,
      deliveries,
      settle,
      states,
      fails: (on: boolean) => (on ? broken.add(path) : broken.delete(path)),
      disable: () => call<DestinationView>(`/v1/destinations/${id}/disable`, {}),
      enable: (held: 'deliver' | 'skip') =>
        call<DestinationView>(`/v1/destinations/${id}/enable`, { held }),
      arrived: (events: string[], ms = 20_000) =>
        waitFor(async () => events.every((event) => deliveries(event) > 0), ms),
    };
  }

  it('sends each event once: delivered before, published while off, and never published', async () => {
    const d = await destination();
    const before = await d.publish();
    await d.arrived([before]);
    await waitFor(async () => (await d.attempts(before)).length > 0);
    await d.disable();
    // The last one is recorded, and publishing never reaches it.
    const during = [await d.publish(), await d.publish(), await d.record()];
    await sleep(2000);
    // Outpost keeps nothing for a destination that is off.
    for (const event of during) {
      expect(d.deliveries(event)).toBe(0);
      expect(await d.attempts(event)).toEqual([]);
    }
    await d.enable('deliver');
    await d.settle();
    await d.arrived(during);
    await d.settle();
    await sleep(2000);
    expect([before, ...during].map(d.deliveries)).toEqual([1, 1, 1, 1]);
  });

  it('sends nothing after a skip, and nothing more after a later deliver', async () => {
    const d = await destination();
    await d.disable();
    const skipped = await d.publish();
    await d.enable('skip');
    await d.settle();
    await sleep(1500);
    await d.disable();
    const wanted = await d.publish();
    await d.enable('deliver');
    await d.settle();
    await d.arrived([wanted]);
    await sleep(2000);
    expect([skipped, wanted].map(d.deliveries)).toEqual([0, 1]);
  });

  it('sends a failed event whose retry came due while the destination was off', async () => {
    const d = await destination();
    d.fails(true);
    const event = await d.publish();
    await waitFor(async () => (await d.attempts(event)).length === 1);
    await d.disable();
    d.fails(false);
    // The first retry is due 30 seconds after the failure. Outpost drops it.
    await sleep(45_000);
    expect(d.deliveries(event)).toBe(0);
    expect(await d.attempts(event)).toHaveLength(1);
    await d.enable('deliver');
    await sleep(15_000);
    expect(d.deliveries(event)).toBe(0);
    // Its retry was due close to the enable, so the event waits for the doubt
    // to pass, and is then sent once.
    await d.settle();
    expect(await d.states()).toMatchObject({ [event]: 'held' });
    await d.settle(11 * MINUTE);
    await d.arrived([event]);
    await d.settle(12 * MINUTE);
    await sleep(2000);
    expect(d.deliveries(event)).toBe(1);
  });

  it('leaves a retry that is still to come to Outpost', async () => {
    const d = await destination();
    d.fails(true);
    const event = await d.publish();
    await waitFor(async () => (await d.attempts(event)).length === 1);
    await d.disable();
    d.fails(false);
    await d.enable('deliver');
    await d.settle();
    expect(d.deliveries(event)).toBe(0);
    await d.arrived([event], 60_000);
    await waitFor(async () => (await d.attempts(event)).length === 2);
    await d.settle(11 * MINUTE);
    await sleep(2000);
    expect(d.deliveries(event)).toBe(1);
  });

  it.each(seeds)(
    'loses nothing in a random order of steps, seed %i',
    async (seed) => {
      const next = random(seed);
      const d = await destination();
      const events: string[] = [];
      const steps: string[] = [];
      let on = true;
      for (let step = 0; step < 40; step++) {
        const pick = next();
        if (pick < 0.5) {
          const burst = 1 + Math.floor(next() * 4);
          steps.push(`publish ${burst}`);
          const sent = Array.from({ length: burst }, d.publish);
          // Half the time the next step races the publishing.
          if (next() < 0.5) events.push(...(await Promise.all(sent)));
          else {
            const other = on ? d.disable() : d.enable('deliver');
            on = !on;
            steps.push(on ? 'enable, racing' : 'disable, racing');
            events.push(...(await Promise.all(sent)));
            await other;
          }
        } else if (pick < 0.65) {
          steps.push(on ? 'disable' : 'enable');
          await (on ? d.disable() : d.enable('deliver'));
          on = !on;
        } else if (pick < 0.8) {
          const failing = next() < 0.5;
          steps.push(failing ? 'receiver fails' : 'receiver works');
          d.fails(failing);
        } else if (pick < 0.9) {
          steps.push('catch-up');
          await d.settle(0);
        } else {
          steps.push('wait');
          await sleep(Math.floor(next() * 1500));
        }
      }
      d.fails(false);
      if (!on) await d.enable('deliver');
      // Retries of the failed attempts: 30 s, then 60 s, then 120 s.
      const missing = () => events.filter((event) => d.deliveries(event) === 0);
      await d.settle();
      await sleep(35_000);
      await d.settle(11 * MINUTE);
      await waitFor(async () => missing().length === 0, 30_000).catch(() => {});
      expect(missing(), steps.join('; ')).toEqual([]);
    },
    240_000,
  );
});
