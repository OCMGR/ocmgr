import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { githubConnector } from '@ocmgr/connector-github';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  getInbound,
  listInbound,
  markInboundDispatched,
  processInbound,
  replayInbound,
  setCredentials,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const fixtures: { event: string; payload: unknown }[] = JSON.parse(
  readFileSync(
    new URL(
      '../../../packages/connectors/github/test/fixtures/app-housekeeping.json',
      import.meta.url,
    ),
    'utf8',
  ),
);

describe.skipIf(databaseUrl() === null)('GitHub App housekeeping intake and replay', () => {
  let h: ApiHarness;
  let connectionId: string;
  const secret = 'fictional-github-housekeeping-secret';
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `housekeeping:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
    connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx
        .insert(schema.workspaceSettings)
        .values({ privacy: { events_include_personal_data: true } })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { privacy: { events_include_personal_data: true } },
        });
      const connection = await createConnection(
        tx,
        { kind: 'github', config: { org: 'lantern-labs', repos: ['lantern-labs/selected'] } },
        githubConnector,
      );
      await setCredentials(tx, connection.id, { webhook_secret: secret });
      return connection.id;
    });
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });

  it.each([
    ['issues', { repository: { owner: { login: 'other-org' }, full_name: 'other-org/example' } }],
    ['issues', { repository: { full_name: 'lantern-labs/unselected', fork: false } }],
    ['issues', { repository: { full_name: 'lantern-labs/selected', fork: true } }],
    ['installation_repositories', { installation: { id: 428, account: { login: 'other-org' } } }],
  ] as const)(
    'drops a customer App delivery outside its configured scope (%s)',
    async (event, payload) => {
      const raw = JSON.stringify(payload);
      const response = await h.request(`/webhooks/github/${connectionId}`, {
        method: 'POST',
        token: null,
        body: raw,
        headers: {
          'X-GitHub-Event': event,
          'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
        },
      });
      expect(response.status).toBe(202);
      const { inbound_event_id } = (await response.json()) as { inbound_event_id: string };
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, inbound_event_id)),
      );
      expect(row).toMatchObject({
        status: 'ignored',
        payload: null,
        rawPayload: null,
        headers: {},
      });
    },
  );

  it('checks saved repository selection again for historical inspection and replay', async () => {
    const [original] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({
          connectionId,
          providerEventId: 'prior-repo-selection',
          verified: true,
          rawPayload: Buffer.from(
            JSON.stringify({ repository: { full_name: 'lantern-labs/retired' } }),
          ),
        })
        .returning({ id: schema.inboundEvents.id }),
    );
    if (!original) throw new Error('Expected a stored fixture receipt');
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      expect(await getInbound(tx, original.id)).toMatchObject({
        payloadVisible: false,
        sizeBytes: null,
      });
      const replay = await replayInbound(tx, original.id);
      expect(await getInbound(tx, replay.inbound_event_id)).toMatchObject({
        status: 'ignored',
        redacted: true,
      });
    });
  });

  it('uses the installation held at original receipt time for pre-verifier history', async () => {
    const { id, own, orphanedReplay, other, afterRelease, customer, reconnectedCustomer } =
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const connection = await createConnection(
          tx,
          {
            kind: 'github',
            config: { org: 'lantern-labs' },
          },
          githubConnector,
        );
        const id = connection.id;
        const before = new Date('2026-11-01T09:00:00Z');
        const during = new Date('2026-11-01T11:00:00Z');
        await tx.insert(schema.instanceAppInstallations).values({
          connectionId: id,
          kind: 'github',
          tenantId: '7001',
          createdAt: new Date('2026-11-01T10:00:00Z'),
          releasedAt: new Date('2026-11-01T12:00:00Z'),
        });
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          action: 'connection.app_created',
          subjects: { connectionId: id, kind: 'github' },
          createdAt: new Date('2026-11-01T14:00:00Z'),
        });
        const seed = async (
          name: string,
          installation: number,
          receivedAt: Date,
          observedAt = before,
        ) => {
          const [row] = await tx
            .insert(schema.inboundEvents)
            .values({
              connectionId: id,
              verified: true,
              providerEventId: name,
              headers: { 'x-github-event': 'star' },
              receivedAt,
              observedAt,
              payload: {
                action: 'created',
                installation: { id: installation },
                repository: {
                  full_name: 'lantern-labs/selected',
                  owner: { login: 'lantern-labs' },
                  fork: false,
                },
              },
            })
            .returning({ id: schema.inboundEvents.id });
          if (!row) throw new Error('Expected a historical receipt');
          return row.id;
        };
        return {
          id,
          own: await seed('own', 7001, during),
          orphanedReplay: await seed(
            'own#replay-0c8d75db-4ce8-4ee2-8986-8fbd02a71447-1',
            7001,
            new Date('2026-11-01T13:00:00Z'),
            during,
          ),
          other: await seed('other', 7002, during),
          afterRelease: await seed('after-release', 7001, new Date('2026-11-01T13:00:00Z')),
          customer: await seed('customer', 7002, before),
          reconnectedCustomer: await seed(
            'reconnected-customer',
            7002,
            new Date('2026-11-01T15:00:00Z'),
          ),
        };
      });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const listed = (await listInbound(tx, { connection: id })).events;
      for (const accepted of [own, orphanedReplay, customer, reconnectedCustomer]) {
        expect((await getInbound(tx, accepted)).payloadVisible).toBe(true);
        expect(listed.find((row) => row.id === accepted)?.sizeBytes).toBeGreaterThan(0);
        const replay = await replayInbound(tx, accepted);
        expect((await getInbound(tx, replay.inbound_event_id)).payloadVisible).toBe(true);
      }
      expect((await getInbound(tx, afterRelease)).sizeBytes).toBeNull();
      expect(await getInbound(tx, other)).toMatchObject({
        payloadVisible: false,
        sizeBytes: null,
        eventType: null,
      });
      expect(listed.find((row) => row.id === other)).toMatchObject({
        sizeBytes: null,
        eventType: null,
      });
      const replay = await replayInbound(tx, other);
      expect(await getInbound(tx, replay.inbound_event_id)).toMatchObject({
        status: 'ignored',
        redacted: true,
      });
    });
    const prepare = vi.fn();
    await processInbound(h.t.db, h.workspaceId, other, prepare);
    expect(prepare).not.toHaveBeenCalled();
    expect(await h.t.db.tenant(h.workspaceId, (tx) => getInbound(tx, other))).toMatchObject({
      status: 'ignored',
      redacted: true,
    });
  });

  it.each(fixtures)(
    'processes and replays $event housekeeping with no community rows: $payload.action',
    async ({ event, payload }) => {
      const raw = JSON.stringify(payload);
      const response = await h.request(`/webhooks/github/${connectionId}`, {
        method: 'POST',
        token: null,
        body: raw,
        headers: {
          'X-GitHub-Event': event,
          'X-OCMGR-GitHub-Verifier': 'installation',
          'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
        },
      });
      expect(response.status).toBe(202);
      const original = (await response.json()) as { inbound_event_id: string };
      if (
        ['installation', 'installation_repositories', 'github_app_authorization', 'ping'].includes(
          event,
        )
      ) {
        await h.t.db.tenant(h.workspaceId, async (tx) => {
          const [stored] = await tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, original.inbound_event_id));
          expect(stored?.rawPayload).toBeNull();
          expect(stored?.headers['x-ocmgr-github-verifier']).toBe('connection');
          expect(JSON.stringify(stored?.payload)).not.toContain('garden');
          if (event === 'github_app_authorization' || event === 'ping')
            expect(stored?.payload).toEqual({});
          else
            expect(stored?.payload).toEqual({
              action: expect.any(String),
              installation: { id: 8241, account: { login: 'lantern-labs' } },
            });
        });
      }
      const process = async (id: string) => {
        expect(
          await processInbound(h.t.db, h.workspaceId, id, nativeInboundPrepare(h.t.db)),
        ).toMatchObject({ connectionId, activityIds: [], identityIds: [], touchedIdentityIds: [] });
        await h.t.db.tenant(h.workspaceId, async (tx) => {
          const [receipt] = await tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, id));
          expect(receipt).toMatchObject({
            status: 'processed',
            error: null,
            processedAt: expect.any(Date),
            headers: { 'x-github-event': event },
          });
          const [run] = await tx
            .select()
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.id, receipt?.ingestRunId as string));
          expect(run).toMatchObject({ status: 'succeeded' });
          await markInboundDispatched(tx, id);
        });
      };
      await process(original.inbound_event_id);
      const replayResponse = await h.request(`/v1/inbound/${original.inbound_event_id}/replay`, {
        method: 'POST',
        body: '{}',
      });
      expect(replayResponse.status).toBe(202);
      const replay = (await replayResponse.json()) as { inbound_event_id: string };
      expect(replay.inbound_event_id).not.toBe(original.inbound_event_id);
      await process(replay.inbound_event_id);
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        expect(await tx.select().from(schema.identities)).toEqual([]);
        expect(await tx.select().from(schema.observations)).toEqual([]);
        expect(await tx.select().from(schema.activityEvents)).toEqual([]);
        const [connection] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, connectionId));
        expect(connection?.config).toMatchObject({
          org: 'lantern-labs',
          repos: ['lantern-labs/selected'],
        });
      });
    },
  );

  it.each(['json', 'bytes'])(
    'protects historical %s App inventories on inspection and replay',
    async (format) => {
      const payload = fixtures[0]?.payload;
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const [original] = await tx
          .insert(schema.inboundEvents)
          .values({
            connectionId,
            providerEventId: `legacy-inventory-${format}`,
            verified: true,
            headers: { 'x-github-event': 'installation_repositories' },
            ...(format === 'json'
              ? { payload }
              : { rawPayload: Buffer.from(JSON.stringify(payload)) }),
          })
          .returning({ id: schema.inboundEvents.id });
        if (!original) throw new Error('Expected a fixture receipt');
        expect(await getInbound(tx, original.id)).toMatchObject({
          payloadVisible: false,
          sizeBytes: null,
          eventType: null,
        });
        expect(
          (await listInbound(tx, { connection: connectionId })).events.find(
            (row) => row.id === original.id,
          ),
        ).toMatchObject({ sizeBytes: null, eventType: null });
        const replay = await replayInbound(tx, original.id);
        const view = await getInbound(tx, replay.inbound_event_id);
        expect(view).toMatchObject({
          payloadVisible: true,
          payload: { action: 'added', installation: { id: 8241 } },
        });
        expect(JSON.stringify(view)).not.toContain('garden');
      });
    },
  );
});
