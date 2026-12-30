import { randomBytes, randomUUID } from 'node:crypto';
import {
  connectionHealthDescriptor,
  connectorForConnection,
  credentialsFor,
} from '@ocmgr/connectors';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { setCredentials } from '../src/connections.js';
import { setupStatus } from '../src/setup.js';
import { listConnections } from '../src/unmerge.js';

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing fixture row');
  return value;
}

const now = new Date('2026-10-20T12:00:00Z');
const boundary = new Date('2026-10-13T12:00:00Z');
const setup = {
  connectorFor: connectorForConnection,
  credentialsFor: (
    connector: Parameters<typeof credentialsFor>[0],
    stored: Record<string, string>,
  ) => credentialsFor(connector, {}, stored),
  publicUrl: 'https://ocmgr.test',
};
describe.skipIf(databaseUrl() === null)('source health read', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `health-test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it.each([
    ['oauth2', 'oauth2', 'reconnect'],
    ['cimd', 'oauth2', 'reconnect'],
    ['secret', 'secret', 'replace_token'],
    ['none', 'secret', 'verify'],
  ] as const)(
    'reports the configured MCP repair for %s even without a client secret',
    async (auth, authKind, action) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.connections)
          .values({
            kind: 'enrichment',
            name: 'Provider',
            status: 'needs_reauth',
            config: {
              connector: 'enrichment',
              provider: 'mcp',
              auth,
              url: 'http://127.0.0.1/mcp',
              tool: 'lookup',
              argument: 'key',
              mapping: 'mcp-example',
              keyKinds: ['email'],
              costRank: 0,
            },
          })
          .returning();
        const id = present(row).id;
        if (auth === 'oauth2') await setCredentials(tx, id, { clientId: 'public-client' });
        expect(
          (await listConnections(tx, connectionHealthDescriptor, { now, setup, id }))[0],
        ).toMatchObject({
          authKind,
          status: 'needs_reauth',
          health: { state: 'attention', fix: { action } },
        });
        expect((await setupStatus(tx, setup)).connections[0]).toMatchObject({
          auth: { kind: authKind, configured: false },
          missing: ['authorization'],
        });
      });
    },
  );

  it.each([
    ['token only', { token: 'synthetic-slack-token' }, 'replace_token', 'replace_token'],
    [
      'missing client secret',
      { token: 'synthetic-slack-token', clientId: 'test-client' },
      'replace_token',
      'replace_token',
    ],
    [
      'OAuth configured',
      {
        token: 'synthetic-slack-token',
        clientId: 'test-client',
        clientSecret: 'synthetic-client-secret',
      },
      'grant_scope',
      'reconnect',
    ],
  ] as const)(
    'offers a usable repair for Slack with %s',
    async (_name, credentials, scopeAction, reconnectAction) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.connections)
          .values({
            kind: 'slack',
            name: 'Slack',
            config: { connector: 'slack' },
          })
          .returning();
        const id = present(row).id;
        await setCredentials(tx, id, credentials);
        await tx
          .update(schema.connections)
          .set({
            lastVerifyOk: true,
            lastVerifyAt: now,
            lastVerifyDetail: {
              ok: true,
              message: 'Missing email scope',
              details: { emailScope: false },
            },
          })
          .where(eq(schema.connections.id, id));
        const read = async () =>
          present((await listConnections(tx, connectionHealthDescriptor, { now, setup, id }))[0]);
        const view = await read();
        expect(view.authKind).toBe(reconnectAction === 'reconnect' ? 'oauth2' : 'secret');
        expect(view.health).toEqual({
          state: 'attention',
          reason: 'email_scope_missing',
          fix: { action: scopeAction, scopes: ['users:read.email'] },
        });
        for (const [status, reason] of [
          ['needs_reauth', 'reconnect_required'],
          ['disconnected', 'disconnected'],
        ] as const) {
          await tx.update(schema.connections).set({ status }).where(eq(schema.connections.id, id));
          expect((await read()).health).toEqual({
            state: 'attention',
            reason,
            fix: { action: reconnectAction },
          });
        }
        expect(JSON.stringify(view)).not.toMatch(/synthetic-|test-client/);
      });
    },
  );

  it('offers Calendly reconnect only when its instance flow accepts this connection', async () => {
    const ws = await seedWorkspace(t.system);
    vi.stubEnv('OCMGR_CALENDLY_APP_CLIENT_ID', 'calendly-client');
    vi.stubEnv('OCMGR_CALENDLY_APP_CLIENT_SECRET', 'fixture-secret');
    vi.stubEnv('OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY', 'fixture-signing-key'.repeat(3));
    vi.stubEnv('OCMGR_AUTH_SECRET', 'x'.repeat(32));
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'generic',
          name: 'Calendly',
          config: { connector: 'piece:calendly' },
          status: 'needs_reauth',
        })
        .returning();
      const id = present(row).id;
      const read = async () =>
        present((await listConnections(tx, connectionHealthDescriptor, { now, setup, id }))[0]);
      expect(await read()).toMatchObject({
        authKind: 'oauth2',
        health: { fix: { action: 'reconnect' } },
      });
      await setCredentials(tx, id, { apiKey: 'personal-fixture' });
      expect(await read()).toMatchObject({
        authKind: 'secret',
        health: { fix: { action: 'replace_token' } },
      });
    });
  });

  it.each([
    ['piece:hubspot', 'HUBSPOT', { OCMGR_HUBSPOT_APP_ID: '123' }],
    ['piece:typeform', 'TYPEFORM', {}],
    ['piece:google-sheets', 'GOOGLE_SHEETS', {}],
    [
      'slack',
      'SLACK',
      { OCMGR_SLACK_APP_ID: 'A0FIXTURE', OCMGR_SLACK_APP_SIGNING_SECRET: 'fixture-signing' },
    ],
  ] as const)(
    'offers reconnect for %s only when shared sign-in is available',
    async (connector, prefix, extra) => {
      const ws = await seedWorkspace(t.system);
      const kind = connector === 'slack' ? 'slack' : 'generic';
      const names = [`OCMGR_${prefix}_APP_CLIENT_ID`, `OCMGR_${prefix}_APP_CLIENT_SECRET`];
      for (const name of names) vi.stubEnv(name, 'fixture-value');
      for (const [name, value] of Object.entries(extra)) vi.stubEnv(name, value);
      vi.stubEnv('OCMGR_AUTH_SECRET', 'x'.repeat(32));
      await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.connections)
          .values({ kind, name: connector, config: { connector }, status: 'needs_reauth' })
          .returning();
        const id = present(row).id;
        const read = async () =>
          present((await listConnections(tx, connectionHealthDescriptor, { now, setup, id }))[0]);
        const setApp = (app: 'instance' | 'customer') =>
          tx
            .update(schema.connections)
            .set({ config: { connector, app } })
            .where(eq(schema.connections.id, id));
        if (connector === 'slack') expect((await read()).health.fix?.action).toBe('reconnect');

        // A pasted token has no shared grant.
        const token =
          connector === 'slack'
            ? { token: 'synthetic-token' }
            : { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' };
        await setCredentials(tx, id, token);
        expect((await read()).health.fix?.action).toBe('replace_token');

        const shared = {
          ...(connector === 'slack' ? { access_token: 'synthetic-access' } : token),
          app_owner: 'instance',
          instance_grant: 'synthetic-grant',
        };
        if (connector === 'slack') await setApp('instance');
        await setCredentials(tx, id, shared);
        expect(await read()).toMatchObject({
          authKind: 'oauth2',
          health: { reason: 'reconnect_required', fix: { action: 'reconnect' } },
        });
        if (connector === 'slack' || connector === 'piece:hubspot') {
          await setApp('customer');
          expect((await read()).health.fix?.action).toBe('replace_token');
          await setApp('instance');
        }
        // Without the app there is no sign-in to offer.
        for (const name of names) vi.stubEnv(name, '');
        expect((await read()).health.fix?.action).toBe('replace_token');
        if (connector === 'slack') {
          await setCredentials(tx, id, { ...token, app_owner: 'instance' });
          expect(await read()).toMatchObject({
            authKind: 'secret',
            health: { fix: { action: 'replace_token' } },
          });
        }
      });
    },
  );

  it.each([true, false])(
    'offers Typeform auth repair only for a failed401 check (OAuth configured: %s)',
    async (oauth) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.connections)
          .values({
            kind: 'generic',
            name: 'Typeform',
            config: { connector: 'piece:typeform', form_mode: 'single', form_id: 'FormAA' },
          })
          .returning();
        const id = present(row).id;
        await setCredentials(tx, id, {
          access_token: 'synthetic-access',
          secret: 'synthetic-gateway-secret-at-least32',
          webhookSigningKey: 'synthetic-webhook-key-at-least32chars',
          ...(oauth
            ? { clientId: 'synthetic-client', clientSecret: 'synthetic-client-secret' }
            : {}),
        });
        const read = async () =>
          present((await listConnections(tx, connectionHealthDescriptor, { now, setup, id }))[0]);
        for (const status of [401, 403, 404, 503]) {
          await tx
            .update(schema.connections)
            .set({
              lastVerifyOk: false,
              lastVerifyAt: now,
              lastVerifyDetail: {
                ok: false,
                message: 'Synthetic check failure',
                details: { status },
              },
            })
            .where(eq(schema.connections.id, id));
          const view = await read();
          expect(view.health).toEqual({
            state: 'attention',
            reason: status === 401 ? 'reconnect_required' : 'verify_failed',
            fix: { action: status === 401 ? (oauth ? 'reconnect' : 'replace_token') : 'verify' },
          });
          expect(view.status).toBe('active'); // Guidance does not alter refresh/scheduling state.
          expect(JSON.stringify(view)).not.toContain('synthetic-access');
        }
        // Successful re-verification clears the repair, even if old details survive.
        await tx
          .update(schema.connections)
          .set({
            lastVerifyOk: true,
            lastVerifyDetail: { ok: true, message: 'Accepted', details: { status: 401 } },
          })
          .where(eq(schema.connections.id, id));
        expect((await read()).health?.reason).toBeUndefined();
      });
    },
  );

  it('counts a multi-page walk once, and clears its failed count after recovery', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const walkId = randomUUID();
      await tx.insert(schema.ingestRuns).values(
        [0, 1, 2].map((i) => ({
          connectionId: id,
          kind: 'backfill' as const,
          walkId,
          status: 'failed' as const,
          startedAt: now,
          finishedAt: new Date(now.getTime() + i),
        })),
      );
      expect(
        (await listConnections(tx, connectionHealthDescriptor, { now }))[0]?.runs7d,
      ).toMatchObject({
        total: 1,
        failed: 1,
      });
      await tx.insert(schema.ingestRuns).values({
        connectionId: id,
        kind: 'backfill',
        walkId,
        status: 'succeeded',
        startedAt: now,
        finishedAt: new Date(now.getTime() + 3),
        counts: { pages: 1 },
      });
      expect(
        (await listConnections(tx, connectionHealthDescriptor, { now }))[0]?.runs7d,
      ).toMatchObject({
        total: 1,
        failed: 0,
      });
    });
  });

  it('counts each group by when it started, and applies the recovery rules per group', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const day = 24 * 60 * 60 * 1000;
      const at = (offset: number) => new Date(now.getTime() + offset);
      const walk = async (
        runs: {
          status: 'failed' | 'succeeded' | 'running' | 'deferred';
          at: number;
          pages?: number;
        }[],
      ) => {
        const id = await seedConnection(tx);
        const walkId = randomUUID();
        await tx.insert(schema.ingestRuns).values(
          runs.map((run) => ({
            connectionId: id,
            kind: 'backfill' as const,
            walkId,
            status: run.status,
            startedAt: at(run.at),
            finishedAt: run.status === 'running' ? null : at(run.at + 1),
            counts: run.pages === undefined ? {} : { pages: run.pages },
          })),
        );
        return id;
      };
      const cases = new Map([
        // Started before the cutoff: a later failed page does not bring it back in.
        [
          await walk([
            { status: 'failed', at: -8 * day },
            { status: 'failed', at: -day },
          ]),
          { total: 0, failed: 0 },
        ],
        // A zero-page close after a failure recovers nothing.
        [
          await walk([
            { status: 'failed', at: -2 * day },
            { status: 'succeeded', at: -day, pages: 0 },
          ]),
          { total: 1, failed: 1 },
        ],
        // Still running: not failed yet.
        [
          await walk([
            { status: 'failed', at: -2 * day },
            { status: 'running', at: -day },
          ]),
          { total: 1, failed: 0 },
        ],
        // Deferred only: not failed.
        [await walk([{ status: 'deferred', at: -day }]), { total: 1, failed: 0 }],
        // An earlier page recorded after a later one moves the group's start back
        // past the cutoff, so the group is out even though its first row is recent.
        [
          await walk([
            { status: 'failed', at: -day },
            { status: 'failed', at: -8 * day },
          ]),
          { total: 0, failed: 0 },
        ],
        // The same inside the window: one group, counted once.
        [
          await walk([
            { status: 'failed', at: -day },
            { status: 'failed', at: -3 * day },
          ]),
          { total: 1, failed: 1 },
        ],
      ]);
      // A webhook day that straddles the cutoff started before it: out entirely.
      const straddling = await seedConnection(tx);
      await tx.insert(schema.ingestRuns).values(
        [-7 * day - 60 * 60 * 1000, -7 * day + 60 * 60 * 1000].map((offset) => ({
          connectionId: straddling,
          kind: 'webhook' as const,
          status: 'failed' as const,
          startedAt: at(offset),
          finishedAt: at(offset + 1),
          counts: { pages: 1 },
        })),
      );
      cases.set(straddling, { total: 0, failed: 0 });
      const webhook = await seedConnection(tx);
      await tx.insert(schema.ingestRuns).values(
        (['failed', 'succeeded'] as const).map((status, i) => ({
          connectionId: webhook,
          kind: 'webhook' as const,
          status,
          startedAt: at(-day + i),
          finishedAt: at(-day + i + 1),
          counts: { pages: 1 },
        })),
      );
      // A webhook day's later success recovers nothing.
      cases.set(webhook, { total: 1, failed: 1 });
      const rows = await listConnections(tx, connectionHealthDescriptor, { now });
      for (const [id, expected] of cases)
        expect(rows.find((row) => row.id === id)?.runs7d).toMatchObject(expected);
    });
  });

  it('counts runs at the seven-day boundary and distinct verified accounts, without returning personal data', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        ingestRunId: await seedIngestRun(tx, connection),
        field: 'email',
        value: 'foreign@example.test',
        verified: true,
        observedAt: now,
      });
    });
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const accounts = [];
      for (let i = 0; i < 5; i++) accounts.push(await seedIdentity(tx, id));
      const runs = await tx
        .insert(schema.ingestRuns)
        .values([
          {
            connectionId: id,
            kind: 'backfill',
            status: 'succeeded',
            startedAt: new Date(boundary.getTime() - 1),
            finishedAt: boundary,
          },
          {
            connectionId: id,
            kind: 'backfill',
            status: 'failed',
            startedAt: boundary,
            error: 'private diagnostic',
          },
          { connectionId: id, kind: 'poll', status: 'succeeded', startedAt: now, finishedAt: now },
        ])
        .returning();
      const observation = {
        field: 'email' as const,
        verified: true,
        observedAt: now,
        ingestRunId: present(runs[0]).id,
      };
      await tx.insert(schema.observations).values([
        { ...observation, identityId: present(accounts[0]).id, value: 'private@example.test' },
        { ...observation, identityId: present(accounts[0]).id, value: 'second@example.test' },
        { ...observation, identityId: present(accounts[1]).id, value: 'staff@example.test' },
        {
          ...observation,
          identityId: present(accounts[2]).id,
          value: 'unverified@example.test',
          verified: false,
        },
        { ...observation, identityId: present(accounts[3]).id, value: null, redactedAt: now },
        {
          ...observation,
          identityId: present(accounts[4]).id,
          field: 'name',
          value: 'Other field',
        },
      ]);
      // Source counts deliberately include staff.
      const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      await tx
        .insert(schema.memberTags)
        .values({ memberId: present(accounts[1]).memberId, tagId: present(tag).id });
      const [row] = await listConnections(tx, connectionHealthDescriptor, { now });
      expect(row).toMatchObject({
        identityCount: 5,
        health: { state: 'healthy' },
        runs7d: { total: 2, failed: 1 },
        matching: { verifiedEmailAccounts: 2, share: 0.4 },
      });
      expect(row?.runs7d.days).toEqual(
        Array.from({ length: 7 }, (_, i) => ({
          startedAt: new Date(boundary.getTime() + i * 86400000).toISOString(),
          total: i === 0 || i === 6 ? 1 : 0,
          failed: i === 0 ? 1 : 0,
        })),
      );
      const legacy = await tx.execute<{ n: number; verified: number }>(sql`
        select count(*)::int n, count(*) filter (where exists (
          select 1 from observations o where o.identity_id = i.id
            and o.field = 'email' and o.verified = true and o.value is not null
        ))::int verified from identities i where i.connection_id = ${id}::uuid`);
      expect({ n: row?.identityCount, verified: row?.matching.verifiedEmailAccounts }).toEqual(
        present(legacy.rows[0]),
      );
      expect(JSON.stringify(row)).not.toMatch(/@example|private diagnostic/);
      expect(row).not.toHaveProperty('config');
    });
    const empty = await seedWorkspace(t.system);
    expect(
      await t.db.tenant(empty, (tx) =>
        listConnections(tx, connectionHealthDescriptor, { now, setup }),
      ),
    ).toEqual([]);
    await t.db.tenant(empty, async (tx) => {
      await seedConnection(tx);
      const rows = await listConnections(tx, connectionHealthDescriptor, { now });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        identityCount: 0,
        runs7d: { total: 0, failed: 0 },
        matching: { verifiedEmailAccounts: 0, share: null },
      });
    });
  });

  // A failed delivery rolls its run back, so source health must read failed
  // deliveries too or it could report "Healthy · 0 failed".
  it('counts failed deliveries and keeps unresolved failures visible until replay succeeds', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const delivery = (status: 'processed' | 'failed', minutesAgo: number) => ({
        connectionId: id,
        providerEventId: `delivery-${status}-${minutesAgo}`,
        receivedAt: new Date(now.getTime() - minutesAgo * 60_000),
        verified: true,
        status,
      });
      await tx
        .insert(schema.inboundEvents)
        .values([
          delivery('processed', 30),
          delivery('failed', 3 * 24 * 60),
          delivery('failed', 10),
        ]);
      await tx
        .update(schema.connections)
        .set({ lastEventAt: now })
        .where(eq(schema.connections.id, id));
      const [row] = await listConnections(tx, connectionHealthDescriptor, { now });
      expect(row).toMatchObject({
        health: { state: 'attention', reason: 'delivery_failed' },
        runs7d: { total: 2, failed: 2 },
      });
      expect(row?.runs7d.days?.map((d) => d.failed)).toEqual([0, 0, 0, 0, 1, 0, 1]);
      // An unrelated success cannot repair these failed payloads.
      await tx.insert(schema.inboundEvents).values(delivery('processed', 5));
      const [after] = await listConnections(tx, connectionHealthDescriptor, { now });
      expect(after).toMatchObject({
        health: { state: 'attention', fix: { action: 'open_log' } },
        runs7d: { failed: 2 },
      });
      const failed = await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.connectionId, id));
      await tx.insert(schema.inboundEvents).values(
        failed
          .filter((event) => event.status === 'failed')
          .map((event) => ({
            ...delivery('processed', 1),
            providerEventId: `${event.providerEventId}#replay-success`,
            replayedFrom: event.id,
          })),
      );
      const [replayed] = await listConnections(tx, connectionHealthDescriptor, { now });
      expect(replayed).toMatchObject({ health: { state: 'healthy' }, runs7d: { failed: 2 } });
    });
  });

  it('shares missing inputs with setup status and uses the connector selector for export reasons', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.connections).values([
        { kind: 'slack', name: 'App', config: { connector: 'slack' } },
        {
          kind: 'slack',
          name: 'Export',
          config: { connector: 'slack-export', path: '/not-opened.zip' },
        },
        { kind: 'self', name: 'manual', config: { provenance: 'manual' } },
        {
          kind: 'enrichment',
          name: 'Enrichment',
          config: { connector: 'enrichment', provider: 'pdl' },
        },
      ]);
      const status = await setupStatus(tx, setup);
      const rows = await listConnections(tx, connectionHealthDescriptor, { now, setup });
      for (const row of rows) {
        const missing = present(status.connections.find((c) => c.id === row.id)).missing.length > 0;
        expect(row.health.reason === 'setup_incomplete', row.name).toBe(missing);
        expect(row.matching.share).toBeNull();
      }
      expect(present(rows.find((r) => r.name === 'Export')).matching.reason).toBe(
        'export_has_no_emails',
      );
      expect(present(rows.find((r) => r.name === 'manual')).health.state).toBe('never');
    });
  });

  it.each([
    { mode: 'all', authorized: true, missing: [] },
    { mode: 'single', authorized: true, missing: ['form_id'] },
    { mode: undefined, authorized: true, missing: ['form_id'] },
    { mode: 'all', authorized: false, missing: ['authorization'] },
  ])('shares mode-aware Typeform readiness: $mode, authorized=$authorized', async (fixture) => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'generic',
          name: 'Typeform readiness',
          config: {
            connector: 'piece:typeform',
            ...(fixture.mode === undefined ? {} : { form_mode: fixture.mode }),
          },
        })
        .returning();
      const id = present(row).id;
      await setCredentials(tx, id, {
        clientId: 'synthetic-typeform-client',
        clientSecret: 'synthetic-typeform-client-secret',
        ...(fixture.authorized ? { access_token: 'synthetic-typeform-token' } : {}),
      });
      const status = present((await setupStatus(tx, setup)).connections.find((c) => c.id === id));
      const health = present(
        (await listConnections(tx, connectionHealthDescriptor, { now, setup, id }))[0],
      );
      expect(status.missing).toEqual(fixture.missing);
      expect(status.auth.configured).toBe(fixture.authorized);
      expect(health.health.reason === 'setup_incomplete').toBe(fixture.missing.length > 0);
      expect(JSON.stringify({ status, health })).not.toContain('synthetic-typeform-');
    });
  });

  it('folds seven-day runs over only the credential provider siblings', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .insert(schema.connections)
        .values([
          {
            kind: 'enrichment',
            name: 'Enrichment',
            config: { connector: 'enrichment', provider: 'mcp' },
          },
          {
            kind: 'enrichment',
            name: 'enrichment:mcp:old.example (old)',
            config: { provenance: 'enrichment:mcp:old.example' },
          },
          {
            kind: 'enrichment',
            name: 'enrichment:mcp:new.example (new)',
            config: { provenance: 'enrichment:mcp:new.example' },
          },
          { kind: 'enrichment', name: 'enrichment:pdl', config: { provenance: 'enrichment:pdl' } },
        ])
        .returning();
      await tx.insert(schema.ingestRuns).values([
        {
          connectionId: present(rows[1]).id,
          kind: 'import',
          status: 'succeeded',
          startedAt: boundary,
          finishedAt: boundary,
        },
        { connectionId: present(rows[2]).id, kind: 'import', status: 'failed', startedAt: now },
        { connectionId: present(rows[3]).id, kind: 'import', status: 'failed', startedAt: now },
      ]);
      const [view] = await listConnections(tx, connectionHealthDescriptor, {
        now,
        id: present(rows[0]).id,
      });
      expect(view?.runs7d.days?.map((d) => d.total)).toEqual([1, 0, 0, 0, 0, 0, 1]);
      expect(view?.runs7d.days?.map((d) => d.failed)).toEqual([0, 0, 0, 0, 0, 0, 1]);
      expect(view).toMatchObject({
        runs7d: { total: 2, failed: 1 },
        matching: { share: null },
        health: { state: 'attention', reason: 'run_failed' },
      });
    });
  });

  it('recognises a completed import and an audited newer path without reading the filesystem', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'csv',
          name: 'Import',
          config: { connector: 'csv', path: '/not-opened.csv' },
          updatedAt: now,
        })
        .returning();
      const id = present(row).id;
      await tx.insert(schema.ingestRuns).values({
        connectionId: id,
        kind: 'import',
        status: 'succeeded',
        startedAt: boundary,
        finishedAt: boundary,
        completedIngest: true,
      });
      const read = async () =>
        present((await listConnections(tx, connectionHealthDescriptor, { now }))[0]).health.state;
      expect(await read()).toBe('no_recent_data');
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'connection.updated',
        subjects: { connectionId: id, changed: ['name'] },
        createdAt: now,
      });
      expect(await read()).toBe('no_recent_data');
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'connection.updated',
        subjects: { connectionId: id, changed: ['path'] },
        createdAt: now,
      });
      expect(await read()).toBe('healthy');
      await tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, id));
      expect(await read()).toBe('paused');
    });
  });
});
