/**
 * The delivery boundary across every workspace.
 *
 * Under deny the per-publish check disables a workspace's queue destinations
 * before its next publish. It cannot reach one whose retries the delivery
 * service scheduled while it was allowed, or one created with the service's own
 * admin key for a workspace that is not publishing. The walk here can: it
 * lists every workspace through the sweeper role's one-column grant and asks
 * the delivery service about each, without creating a tenant for any.
 */
import { configureEgress } from '@ocmgr/egress';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { BoundaryProbeError, sweepDeliveryBoundary } from '../src/boundary.js';
import { createOutpostClient } from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

describe.skipIf(databaseUrl() === null)('the delivery boundary across workspaces', () => {
  let t: TestDatabase;
  let fake: Awaited<ReturnType<typeof fakeDeliveryServer>>;
  let leftOver: string;
  let quiet: string;
  let alreadyOff: string;
  let queueId: string;
  let hookId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    fake = await fakeDeliveryServer();
    leftOver = await seedWorkspace(t.system);
    quiet = await seedWorkspace(t.system);
    alreadyOff = await seedWorkspace(t.system);
    // Created while private egress was allowed, and never published to since.
    const allowed = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const queue = await allowed.createDestination(leftOver, {
      type: 'aws_sqs',
      topics: '*',
      config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
      credentials: { key: 'k', secret: 's' },
    });
    queueId = queue.destination.id;
    const hook = await allowed.createDestination(leftOver, {
      type: 'webhook',
      topics: '*',
      config: { url: 'https://93.184.215.14/hooks/ocmgr' },
    });
    hookId = hook.destination.id;
    const off = await allowed.createDestination(alreadyOff, {
      type: 'aws_sqs',
      topics: '*',
      config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
      credentials: { key: 'k', secret: 's' },
    });
    await allowed.setDestinationEnabled(alreadyOff, off.destination.id, false);
  });
  afterAll(async () => {
    await fake?.close();
    await t?.close();
  });
  afterEach(() => configureEgress('allow'));

  const disabledAt = (workspaceId: string, id: string) =>
    fake.tenants.get(workspaceId)?.get(id)?.disabled_at ?? null;

  it('reports without changing anything when asked only to look', async () => {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const walked = await sweepDeliveryBoundary(t.db, client, { disable: false });
    expect(walked).toEqual({
      workspaces: 3,
      tenants: 2,
      uncovered: [{ workspaceId: leftOver, destinationId: queueId, type: 'aws_sqs' }],
    });
    expect(disabledAt(leftOver, queueId)).toBeNull();
  });

  it('disables every workspace’s uncovered destinations, and creates no tenant', async () => {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const walked = await sweepDeliveryBoundary(t.db, client, { disable: true });
    expect(walked?.uncovered).toEqual([
      { workspaceId: leftOver, destinationId: queueId, type: 'aws_sqs' },
    ]);
    expect(disabledAt(leftOver, queueId)).not.toBeNull();
    expect(disabledAt(leftOver, hookId)).toBeNull();
    expect(fake.tenants.has(quiet)).toBe(false);
    expect(fake.calls.filter((c) => c.method === 'PUT' && c.path.includes(quiet))).toEqual([]);
    expect((await sweepDeliveryBoundary(t.db, client, { disable: false }))?.uncovered).toEqual([]);
  });

  it('disables legacy HTTP webhooks while leaving allowed queues alone', async () => {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const legacy = fake.tenants.get(leftOver)?.get(hookId);
    if (!legacy) throw new Error('Missing webhook');
    const config = legacy.config;
    legacy.config = { url: 'http://example.com/events' };
    await client.setDestinationEnabled(leftOver, queueId, true);
    try {
      const walked = await sweepDeliveryBoundary(t.db, client, {
        disable: true,
        env: { OCMGR_QUEUE_DESTINATIONS: 'allow' },
      });
      expect(walked?.uncovered).toEqual([
        { workspaceId: leftOver, destinationId: hookId, type: 'webhook' },
      ]);
      expect(disabledAt(leftOver, queueId)).toBeNull();
      expect(disabledAt(leftOver, hookId)).toBeTruthy();
    } finally {
      legacy.config = config;
      await client.setDestinationEnabled(leftOver, queueId, false);
      await client.setDestinationEnabled(leftOver, hookId, true);
    }
  });

  it('stops at the first workspace it cannot ask about', async () => {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    fake.failApi(503);
    const before = fake.calls.length;
    try {
      await expect(
        sweepDeliveryBoundary(t.db, client, { disable: true, concurrency: 1 }),
      ).rejects.toThrow();
      // The health check, then the one workspace that failed.
      expect(fake.calls.slice(before).map((c) => c.path)).toEqual([
        '/healthz',
        expect.stringMatching(/^\/tenants\//),
      ]);
    } finally {
      fake.failApi(0);
    }
  });

  /*
   * An OUTPOST_URL with the wrong path prefix answers 404 to every tenant.
   * Treating that as "no tenant" would complete the walk without finding
   * anything or retrying.
   */
  it('refuses to read 404s from a service that does not answer its health check', async () => {
    configureEgress('deny', { admit: { events: fake.url } });
    const wrong = createOutpostClient({ url: `${fake.url}/wrong-prefix`, apiKey: 'test-key' });
    await expect(sweepDeliveryBoundary(t.db, wrong, { disable: true })).rejects.toThrow(
      BoundaryProbeError,
    );
  });

  it('reads only the delivery service’s own JSON 404 as no tenant', async () => {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    fake.plainNotFound(true);
    try {
      await expect(sweepDeliveryBoundary(t.db, client, { disable: false })).rejects.toThrow();
    } finally {
      fake.plainNotFound(false);
    }
  });

  it('walks within a budget and resumes where it stopped', async () => {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    // An unbudgeted walk asks about every workspace this database holds,
    // whatever the suite seeded.
    const total = (await sweepDeliveryBoundary(t.db, client, { disable: false }))?.workspaces ?? 0;
    expect(total).toBeGreaterThan(1);
    const from = fake.calls.length;
    // Each reading of the clock is a second later: the budget is spent after
    // the first workspace, and at least one is always asked about.
    let clock = 0;
    const now = () => (clock += 1000);
    let after: string | undefined;
    let slices = 0;
    let asked = 0;
    do {
      const walked = await sweepDeliveryBoundary(t.db, client, {
        disable: false,
        concurrency: 1,
        budgetMs: 1500,
        now,
        ...(after !== undefined ? { after } : {}),
      });
      slices++;
      expect(walked?.workspaces).toBeGreaterThan(0);
      if (walked?.next !== undefined) expect(walked.workspaces).toBeLessThan(total);
      asked += walked?.workspaces ?? 0;
      after = walked?.next;
    } while (after !== undefined && slices <= total);
    expect(after).toBeUndefined();
    expect(slices).toBeGreaterThan(1);
    // The resumed slices together asked about every workspace exactly once.
    expect(asked).toBe(total);
    const tenantCalls = fake.calls
      .slice(from)
      .filter((c) => /^\/tenants\/[^/]+\/destinations$/.test(c.path));
    expect(tenantCalls).toHaveLength(total);
    expect(new Set(tenantCalls.map((c) => c.path)).size).toBe(total);
  });
});
