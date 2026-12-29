/** Opt in: OCMGR_OUTPOST_UPGRADE_LIVE=1; build the documented image and CLI first. */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { configureEgress } from '@ocmgr/engine';
import {
  type AttemptView,
  CATALOGUE,
  createOutpostClient,
  type DestinationView,
  type EventsClient,
  recordEvent,
  recordEventsDeliverySince,
} from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Webhook } from '../../../packages/events/node_modules/standardwebhooks/dist/index.js';
import { type ApiHarness, apiHarness } from './harness.js';
import { liveStack, NEW_OUTPOST, OLD_OUTPOST, waitFor } from './outpost-live-stack.js';

const live = process.env.OCMGR_OUTPOST_UPGRADE_LIVE === '1';
describe.skipIf(!live)('Outpost 1.2 → 1.11.1, real server through OCMGR', () => {
  let h: ApiHarness;
  let stack: ReturnType<typeof liveStack>;
  let client: EventsClient;
  let migrationMs = 0;
  let beforeHeaps: unknown;
  let receiverStatus = 200;
  const received: { body: string; headers: Record<string, string> }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ body, headers: req.headers as Record<string, string> });
    res.writeHead(receiverStatus);
    res.end('test receiver');
  });
  let receiverUrl = '';
  let tlsDir: string | undefined;
  const mounts: string[] = [];
  const call = async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => {
    const r = await h.request(path, {
      method,
      token: h.adminToken,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Never dump response bodies: create/rotate returns a one-time secret.
    expect(r.status, `${method} ${path}`).toBeGreaterThanOrEqual(200);
    expect(r.status, `${method} ${path}`).toBeLessThan(300);
    return r.json() as Promise<T>;
  };
  const publish = async () => {
    const sample = CATALOGUE.find((t) => t.topic === 'member.created');
    if (!sample) throw new Error('Missing catalogue sample');
    const event = await h.t.db.tenant(h.workspaceId, (tx) =>
      recordEvent(tx, { topic: sample.topic, data: sample.sample as Record<string, unknown> }),
    );
    expect(await call('/v1/events/publish', 'POST', { event_id: event.id })).toMatchObject({
      published: 1,
    });
    return event.id;
  };
  const delivery = async (id: string) => {
    await waitFor(async () => received.some((r) => JSON.parse(r.body).event_id === id));
    const result = received.find((r) => JSON.parse(r.body).event_id === id);
    if (!result) throw new Error('Missing received event');
    return result;
  };
  const vacuumOptions = [
    'autovacuum_vacuum_scale_factor=0.02',
    'autovacuum_vacuum_threshold=1000',
    'autovacuum_vacuum_insert_scale_factor=0.05',
  ];
  const leafOptions = async () =>
    (
      await h.t.superuser.query<{ relname: string; reloptions: string[] | null }>(`
        SELECT c.relname, c.reloptions FROM (
          SELECT relid FROM pg_partition_tree('outpost.attempts') WHERE isleaf
          UNION ALL
          SELECT relid FROM pg_partition_tree('outpost.events') WHERE isleaf
        ) leaves JOIN pg_class c ON c.oid=leaves.relid ORDER BY c.relname`)
    ).rows;
  beforeAll(async () => {
    configureEgress('allow');
    stack = liveStack();
    tlsDir = mkdtempSync(join(tmpdir(), 'outpost-receiver-'));
    execFileSync('sh', [join(import.meta.dirname, 'host-reporting/certificates.sh')], {
      cwd: tlsDir,
      stdio: 'ignore',
    });
    server.setSecureContext({
      key: readFileSync(join(tlsDir, 'key.pem')),
      cert: readFileSync(join(tlsDir, 'leaf.pem')),
    });
    stack.env.SSL_CERT_FILE = '/receiver-ca.pem';
    mounts.push('-v', `${join(tlsDir, 'cert.pem')}:/receiver-ca.pem:ro`);
    h = await apiHarness({ eventsClient: () => client });
    await h.t.db.tenant(h.workspaceId, (tx) => recordEventsDeliverySince(tx));
    await stack.prepare(h.t);
    stack.migrate(OLD_OUTPOST);
    // Populate 1.2's actual schema, then migrate as the restricted login.
    await h.t.superuser.query(`
      SET ROLE ocmgr_outpost;
      INSERT INTO outpost.events (id,tenant_id,time,topic,eligible_for_retry,data,metadata)
      SELECT 'retention-old-' || n, 'retention-fixture', now()-interval '15 days', 'member.created', true, '{}', '{}'
      FROM generate_series(1,2001) n;
      INSERT INTO outpost.events (id,tenant_id,time,topic,eligible_for_retry,data,metadata)
      VALUES ('retention-recent','retention-fixture',now()-interval '13 days','member.created',true,'{}','{}');
      INSERT INTO outpost.attempts (id,event_id,destination_id,status,time,tenant_id,topic,event_time,eligible_for_retry,event_data,event_metadata,response_data)
      SELECT 'retention-old-' || n, 'retention-old-' || n, 'synthetic', 'success', now()-interval '15 days', 'retention-fixture','member.created', now()-interval '15 days',true,'{}','{}','old response'
      FROM generate_series(1,2001) n;
      INSERT INTO outpost.attempts (id,event_id,destination_id,status,time,tenant_id,topic,event_time,eligible_for_retry,event_data,event_metadata,response_data)
      VALUES ('retention-retry','retention-old-1','synthetic','success',now(),'retention-fixture','member.created',now()-interval '15 days',true,'{}','{}','old payload retry'),
             ('retention-old-attempt','retention-recent','synthetic','success',now()-interval '15 days','retention-fixture','member.created',now()-interval '13 days',true,'{}','{}','old response'),
             ('retention-recent','retention-recent','synthetic','success',now()-interval '13 days','retention-fixture','member.created',now()-interval '13 days',true,'{}','{}','recent response');
      RESET ROLE;
    `);
    beforeHeaps = (
      await h.t.superuser.query(
        "SELECT relname, pg_relation_filenode(oid) AS heap FROM pg_class WHERE oid IN ('outpost.attempts_default'::regclass, 'outpost.events_default'::regclass) ORDER BY relname",
      )
    ).rows;
    const start = Date.now();
    stack.migrate(NEW_OUTPOST);
    migrationMs = Date.now() - start;
    await stack.serve('allow', 'publishmq,deliverymq,logmq,retrymq', NEW_OUTPOST, mounts);
    client = createOutpostClient({ url: stack.url, apiKey: stack.apiKey });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    receiverUrl = `https://host.docker.internal:${(server.address() as { port: number }).port}/events`;
  });
  afterAll(async () => {
    stack?.close();
    if (tlsDir) rmSync(tlsDir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await h?.close();
  });
  it('publishes, fails then retries, rotates and updates credentials for the NEXT delivery, and reads history on REST/CLI/MCP', async () => {
    const created = await call<{ destination: DestinationView; signingSecret?: string }>(
      '/v1/destinations',
      'POST',
      {
        type: 'webhook',
        topics: '*',
        config: { url: receiverUrl },
      },
    );
    if (!created.signingSecret) throw new Error('Missing signing secret');
    const id = created.destination.id;
    const original = new Webhook(created.signingSecret);
    receiverStatus = 500;
    const started = Date.now();
    const failedId = await publish();
    const first = await delivery(failedId);
    original.verify(first.body, first.headers);
    await waitFor(async () =>
      (await client.attempts(h.workspaceId, { eventId: failedId })).attempts.some(
        (a) => a.status === 'failed',
      ),
    );
    receiverStatus = 200;
    await call(`/v1/events/${failedId}/retry`, 'POST', { destinationId: id });
    await waitFor(async () =>
      (await client.attempts(h.workspaceId, { eventId: failedId })).attempts.some(
        (a) => a.status === 'success' && a.manual,
      ),
    );
    // Warm publisher, then mutate only credentials and immediately publish.
    // No 61-second sleep: the next delivery must use the new credentials.
    const rotated = await call<{ signingSecret: string }>(
      `/v1/destinations/${id}/rotate-secret`,
      'POST',
      {},
    );
    const next = await delivery(await publish());
    new Webhook(rotated.signingSecret).verify(next.body, next.headers);
    expect(() => original.verify(next.body, next.headers)).toThrow();
    const replacement = `whsec_${randomBytes(32).toString('base64')}`;
    await call(`/v1/destinations/${id}`, 'PATCH', {
      credentials: { secret: replacement },
    });
    const updated = await delivery(await publish());
    new Webhook(replacement).verify(updated.body, updated.headers);
    expect(() =>
      new Webhook(rotated.signingSecret).verify(updated.body, updated.headers),
    ).toThrow();
    expect(Date.now() - started).toBeLessThan(60_000);
    const page = await call<{ attempts: AttemptView[] }>(`/v1/events/attempts?destinationId=${id}`);
    expect(page.attempts.some((a) => a.manual)).toBe(true);
    const attempt = page.attempts[0];
    if (!attempt) throw new Error('Missing attempt');
    expect(await call(`/v1/events/attempts/${encodeURIComponent(attempt.id)}`)).toEqual(attempt);
    expect(JSON.stringify(await call(`/v1/destinations/${id}`)).includes(replacement)).toBe(false);
    const mcp = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token: h.adminToken,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_delivery_attempts', arguments: { destinationId: id } },
      }),
    });
    expect(mcp.status).toBe(200);
    const mcpBody = await mcp.text();
    expect(mcpBody).toContain(failedId);
    expect(mcpBody.includes(replacement)).toBe(false);
    // Compiled binary is prepared once before this opt-in suite, never built here.
    const cli = await promisify(execFile)(
      process.execPath,
      ['packages/cli/dist/bin.js', 'events', 'attempts', '--json'],
      {
        env: {
          ...process.env,
          DATABASE_URL: h.t.url,
          OCMGR_WORKSPACE: h.workspaceId,
          OUTPOST_URL: stack.url,
          OUTPOST_API_KEY: stack.apiKey,
          OCMGR_EGRESS_PRIVATE: 'allow',
        },
        timeout: 30_000,
      },
    );
    expect(cli.stdout).toContain(failedId);
    expect(cli.stdout.includes(replacement)).toBe(false);
    const disabled = await call<DestinationView>(`/v1/destinations/${id}/disable`, 'POST', {});
    expect(disabled.disabledAt).not.toBeNull();
    // The disable lookback includes the events just published. A positive
    // candidate count requires an explicit held-event decision on enable.
    expect(disabled.held?.count).toBeGreaterThan(0);
    expect(
      (await call<DestinationView>(`/v1/destinations/${id}/enable`, 'POST', { held: 'skip' }))
        .disabledAt,
    ).toBeNull();
    await call(`/v1/destinations/${id}`, 'DELETE');
    expect(
      (await call<{ attempts: AttemptView[] }>(`/v1/events/attempts?destinationId=${id}`)).attempts
        .length,
    ).toBeGreaterThan(0);
  });
  it('migrates populated 1.2 tables without heap rewrites and retains only the last 14 days as the restricted role', async () => {
    const afterHeaps = (
      await h.t.superuser.query(
        "SELECT relname, pg_relation_filenode(oid) AS heap FROM pg_class WHERE oid IN ('outpost.attempts_default'::regclass, 'outpost.events_default'::regclass) ORDER BY relname",
      )
    ).rows;
    expect(afterHeaps).toEqual(beforeHeaps);
    expect(
      (await h.t.superuser.query('SELECT version, dirty FROM outpost.schema_migrations')).rows,
    ).toEqual([{ version: '11', dirty: false }]);
    expect(
      (
        await h.t.superuser.query(
          "SELECT count(*)::int AS count FROM outpost.attempts WHERE tenant_id='retention-fixture' AND latency_ms IS NULL",
        )
      ).rows[0]?.count,
    ).toBe(2004);
    expect(
      (
        await h.t.superuser.query(
          "SELECT tablename FROM pg_tables WHERE schemaname='outpost' ORDER BY tablename",
        )
      ).rows.map((r) => r.tablename),
    ).toEqual(['attempts', 'attempts_default', 'events', 'events_default', 'schema_migrations']);
    expect(
      (
        await h.t.superuser.query(
          "SELECT bool_and(tableowner='ocmgr_outpost') AS owned FROM pg_tables WHERE schemaname='outpost'",
        )
      ).rows[0]?.owned,
    ).toBe(true);
    expect(
      (
        await h.t.superuser.query(
          "SELECT has_table_privilege('ocmgr_outpost','public.members','SELECT') AS can_read",
        )
      ).rows[0]?.can_read,
    ).toBe(false);
    // These two paths are independent: a retry must not extend old event data,
    // and an old response must expire even when its event timestamp is recent.
    expect(
      (
        await h.t.superuser.query(`
      SELECT id, event_time < now()-interval '14 days' AS old_event,
        time < now()-interval '14 days' AS old_attempt
      FROM outpost.attempts WHERE id IN ('retention-retry', 'retention-old-attempt')
      ORDER BY id`)
      ).rows,
    ).toEqual([
      { id: 'retention-old-attempt', old_event: false, old_attempt: true },
      { id: 'retention-retry', old_event: true, old_attempt: false },
    ]);
    const blocker = await h.t.superuser.connect();
    try {
      await blocker.query('begin');
      // Conflicts with ALTER reloptions, but permits retention's DELETEs.
      await blocker.query('lock table outpost.attempts_default in share update exclusive mode');
      // A queued five-second lock wait would time out the entire tuning
      // statement and lose the unlocked leaf's settings. Expiry has its own timeout.
      expect(stack.retention(3000)).toContain('2003 attempts, 2001 events');
      const leaves = await leafOptions();
      expect(
        leaves.find((leaf) => leaf.relname === 'attempts_default')?.reloptions ?? [],
      ).not.toEqual(expect.arrayContaining(vacuumOptions));
      // A failed leaf must not roll back the successful leaf's settings.
      expect(leaves.find((leaf) => leaf.relname === 'events_default')?.reloptions).toEqual(
        expect.arrayContaining(vacuumOptions),
      );
    } finally {
      await blocker.query('rollback');
      blocker.release();
    }
    const events = (
      await h.t.superuser.query("SELECT id FROM outpost.events WHERE tenant_id='retention-fixture'")
    ).rows;
    const attempts = (
      await h.t.superuser.query(
        "SELECT id, response_data FROM outpost.attempts WHERE tenant_id='retention-fixture'",
      )
    ).rows;
    expect(events).toEqual([{ id: 'retention-recent' }]);
    expect(attempts).toEqual([{ id: 'retention-recent', response_data: 'recent response' }]);
    expect(stack.retention()).toContain('0 attempts, 0 events');
    for (const leaf of await leafOptions()) {
      expect(leaf.reloptions, leaf.relname).toEqual(expect.arrayContaining(vacuumOptions));
    }
    console.info(
      `Populated Outpost migration: ${migrationMs}ms including container startup; 2002 events and 2004 attempts preserved; no heap rewrite. Retention: 2001/2003 old copies removed, recent copies retained.`,
    );
  });
  it('creates daily leaves on the vendor schema, drops expired leaves, and expires old-event retries in a new leaf', async () => {
    await h.t.superuser.query(`SET ROLE ocmgr_outpost;
      CREATE TABLE outpost.events_p20000101 PARTITION OF outpost.events FOR VALUES FROM ('2000-01-01') TO ('2000-01-02');
      CREATE TABLE outpost.attempts_p20000101 PARTITION OF outpost.attempts FOR VALUES FROM ('2000-01-01') TO ('2000-01-02');
      RESET ROLE;`);
    stack.retention();
    const leaves = (
      await h.t.superuser.query(`SELECT p.relname AS parent, c.relname, c.reloptions, r.rolname
      FROM pg_inherits i JOIN pg_class p ON p.oid=i.inhparent JOIN pg_class c ON c.oid=i.inhrelid
      JOIN pg_roles r ON r.oid=c.relowner
      WHERE p.oid IN ('outpost.events'::regclass,'outpost.attempts'::regclass)
        AND c.relname = p.relname || '_p' || to_char((now() AT TIME ZONE 'UTC')::date+2,'YYYYMMDD')`)
    ).rows;
    expect(leaves).toHaveLength(2);
    for (const leaf of leaves) {
      expect(leaf.rolname).toBe('ocmgr_outpost');
      expect(leaf.reloptions).toEqual(
        expect.arrayContaining([
          'autovacuum_vacuum_scale_factor=0.02',
          'autovacuum_vacuum_threshold=1000',
          'autovacuum_vacuum_insert_scale_factor=0.05',
        ]),
      );
    }
    expect(
      (
        await h.t.superuser.query(
          "SELECT to_regclass('outpost.events_p20000101') AS events, to_regclass('outpost.attempts_p20000101') AS attempts",
        )
      ).rows,
    ).toEqual([{ events: null, attempts: null }]);
    await h.t.superuser.query(`SET ROLE ocmgr_outpost;
      INSERT INTO outpost.attempts (id,event_id,destination_id,status,time,tenant_id,topic,event_time,eligible_for_retry,event_data,event_metadata,response_data)
      VALUES ('partition-retry','retention-old-1','synthetic','success',now()+interval '2 days','partition-fixture','member.created',now()-interval '15 days',true,'{}','{}','old payload retry'),
             ('partition-recent','retention-recent','synthetic','success',now()+interval '2 days','partition-fixture','member.created',now(),true,'{}','{}','recent response');
      RESET ROLE;`);
    expect(
      (
        await h.t.superuser.query(
          "SELECT tableoid::regclass::text AS leaf FROM outpost.attempts WHERE id='partition-retry'",
        )
      ).rows[0]?.leaf,
    ).toMatch(/attempts_p[0-9]{8}$/);
    stack.retention();
    expect(
      (
        await h.t.superuser.query(
          "SELECT id FROM outpost.attempts WHERE tenant_id='partition-fixture'",
        )
      ).rows,
    ).toEqual([{ id: 'partition-recent' }]);
  });
  it('reconciles drift and a leaf created after startup without restarting retention', async () => {
    const retention = stack.startRetention();
    try {
      await waitFor(async () => retention.logs().includes('0 attempts, 0 events'));
      await h.t.superuser.query(`
        SET ROLE ocmgr_outpost;
        CREATE TABLE outpost.events_retention_later PARTITION OF outpost.events
          FOR VALUES FROM ('2200-01-01') TO ('2201-01-01');
        ALTER TABLE outpost.events_default SET (autovacuum_vacuum_threshold=2000);
        RESET ROLE;
      `);
      await waitFor(async () => {
        const leaves = await leafOptions();
        return (
          leaves.some((leaf) => leaf.relname === 'events_retention_later') &&
          leaves.every((leaf) => vacuumOptions.every((option) => leaf.reloptions?.includes(option)))
        );
      });
      for (const leaf of await leafOptions()) {
        expect(leaf.reloptions, leaf.relname).toEqual(expect.arrayContaining(vacuumOptions));
      }
    } finally {
      retention.stop();
    }
  });
  it('recovers delivery and logging after a real broker restart without restarting Outpost', async () => {
    const created = await call<{ destination: DestinationView }>('/v1/destinations', 'POST', {
      type: 'webhook',
      topics: '*',
      config: { url: receiverUrl },
    });
    await delivery(await publish());
    const startedAt = stack.serverStartedAt();
    await stack.restartBroker();
    await waitFor(async () => (await client.health()).ok, 60_000);
    const id = await publish();
    await delivery(id);
    await waitFor(async () =>
      (await client.attempts(h.workspaceId, { eventId: id })).attempts.some(
        (a) => a.status === 'success',
      ),
    );
    expect(stack.serverStartedAt()).toBe(startedAt);
    await call(`/v1/destinations/${created.destination.id}`, 'DELETE');
  });
  it('keeps private, loopback and metadata refusals as recorded failed attempts on the real 1.11.1 transport', async () => {
    stack.stopServer();
    await stack.serve('deny', 'publishmq,deliverymq,logmq,retrymq', NEW_OUTPOST, mounts);
    client = createOutpostClient({ url: stack.url, apiKey: stack.apiKey });
    const before = received.length;
    // The app's private-egress check is deliberately allow in this fixture so
    // that private legacy destinations reach the actual delivery boundary.
    for (const url of [receiverUrl, 'https://127.0.0.1:3333/healthz', 'https://169.254.169.254/']) {
      const created = await call<{ destination: DestinationView }>('/v1/destinations', 'POST', {
        type: 'webhook',
        topics: '*',
        config: { url },
      });
      const id = await publish();
      await waitFor(
        async () => (await client.attempts(h.workspaceId, { eventId: id })).attempts.length > 0,
      );
      const attempts = (await client.attempts(h.workspaceId, { eventId: id })).attempts;
      expect(attempts.every((a) => a.status === 'failed' && a.code === 'network_unreachable')).toBe(
        true,
      );
      await call(`/v1/destinations/${created.destination.id}`, 'DELETE');
    }
    expect(received.length).toBe(before);
  });
  it('can serve and deliver on 1.2 after rollback without downgrading schema 11', async () => {
    stack.stopServer();
    // The 1.2 migration command treats version 11 as already current. It must
    // not lower the version or remove the additive column during rollback.
    stack.migrate(OLD_OUTPOST);
    expect(
      (await h.t.superuser.query('SELECT version, dirty FROM outpost.schema_migrations')).rows,
    ).toEqual([{ version: '11', dirty: false }]);
    await stack.serve('allow', '', OLD_OUTPOST, mounts);
    client = createOutpostClient({ url: stack.url, apiKey: stack.apiKey });
    const created = await call<{ destination: DestinationView }>('/v1/destinations', 'POST', {
      type: 'webhook',
      topics: '*',
      config: { url: receiverUrl },
    });
    const id = await publish();
    await delivery(id);
    await waitFor(async () =>
      (await client.attempts(h.workspaceId, { eventId: id })).attempts.some(
        (a) => a.status === 'success',
      ),
    );
    await call(`/v1/destinations/${created.destination.id}`, 'DELETE');
  });
});
