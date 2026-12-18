import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createGitHubConnector,
  GitHubConfig,
  parseGitHubWebhook,
} from '../../connectors/github/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection } from '../src/connections.js';
import { ingest } from '../src/ingest.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { pieceJobs } from '../src/piece-jobs.js';
import { readPieceStore } from '../src/piece-store.js';
import { recomputeProfiles } from '../src/profiles.js';
import {
  backfillSinkPage,
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';

// Real connector and engine, with every GitHub response supplied in-process.
function github(members: number[], onPage?: (page: number) => number | undefined) {
  return createGitHubConnector({
    fetch: async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      let body: unknown;
      let status = 200;
      if (url.pathname.endsWith('/repos')) body = [];
      else if (url.pathname.endsWith('/members')) {
        const page = Number(url.searchParams.get('page'));
        status = onPage?.(page) ?? 200;
        const perPage = Number(url.searchParams.get('per_page'));
        body =
          status === 200
            ? members
                .slice((page - 1) * perPage, page * perPage)
                .map((id) => ({ id, login: `user${id}`, type: 'User' }))
            : { message: 'test members refusal' };
      } else if (url.pathname === '/graphql') body = { data: {} };
      else throw new Error(`Unexpected GitHub request: ${url.pathname}`);
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    },
  }) as unknown as Connector;
}

describe.skipIf(databaseUrl() === null)('documented GitHub organisation upgrade', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `review:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function setupUpgrade(org = 'acme', externalIds = ['123']) {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const before = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx
        .update(schema.connections)
        // An installation from before membership evidence shipped.
        .set({
          config: { connector: 'github', org, perPage: 1 },
          createdAt: new Date('2026-11-01T00:00:00Z'),
        })
        .where(eq(schema.connections.id, connectionId));
      const people = [];
      for (const externalId of externalIds)
        people.push(await seedIdentity(tx, connectionId, { externalId }));
      // Old cursor already passed members. Normal ingestion must rewind it.
      await tx
        .update(schema.connections)
        .set({ backfillCursor: { repoIndex: 0, stream: 'stars', page: 1, repos: [] } })
        .where(eq(schema.connections.id, connectionId));
      // Model an older installation that predates durable polling state.
      expect(await tx.select().from(schema.pieceStates)).toEqual([]);
      const ingestRunId = await seedIngestRun(tx, connectionId, 'webhook');
      // Legacy derivation counted these repository actors, although stars
      // carry no membership evidence. Some are real members, others are not.
      for (const externalId of externalIds) {
        const result = await parseGitHubWebhook(
          {
            connectionId,
            ingestRunId,
            credentials: {},
            webhookVerified: true,
            config: GitHubConfig.parse({ org }),
            now: () => '2026-10-10T12:00:00Z',
          },
          {
            method: 'POST',
            url: 'https://ocmgr.example/webhooks/github',
            headers: { 'x-github-event': 'star' },
            rawBody: JSON.stringify({
              action: 'created',
              starred_at: '2026-10-10T12:00:00Z',
              sender: { id: Number(externalId), login: `user${externalId}`, type: 'User' },
              repository: {
                full_name: `${org}/public`,
                name: 'public',
                owner: { login: org },
                html_url: `https://github.com/${org}/public`,
              },
            }),
          },
        );
        expect(result.fragments.some((f) => f.field === 'github_org')).toBe(false);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: result.fragments,
          activities: result.activities,
        });
      }
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(externalIds.length);
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({
          key: `github:${org}`,
          kind: 'github_org',
          name: org,
          githubLogin: org,
          memberCount: people.length,
        })
        .returning();
      if (!organisation) throw new Error('missing org');
      await tx
        .insert(schema.organisationMembers)
        .values(
          people.map((person) => ({ organisationId: organisation.id, memberId: person.memberId })),
        );
      return { connectionId, ingestRunId, organisationId: organisation.id, people };
    });
    const connectorFor = () =>
      createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
    const hub = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'review-test' },
        },
        connectorFor(),
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Review Companies',
        mapping: 'hubspot-companies',
        connectionId: hub.id,
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      await updateSink(tx, sink.id, { enabled: true });
    });
    const bodies: unknown[] = [];
    const runtime = {
      connectorFor,
      invoke: async (_mapping: unknown, invocation: { propsValue?: Record<string, unknown> }) => {
        bodies.push(invocation.propsValue?.body);
        return {
          ok: true,
          result: { status: 200, body: { results: [{ id: '9001' }] } },
          store: {},
        };
      },
    } as unknown as SinkRuntime;
    const drain = async () => {
      // One subject may have several pending writes. deliverSink defers a
      // later sequence until the earlier one is terminal, regardless of the
      // index Postgres chooses for this fixture's workspace read.
      const pending = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).orderBy(schema.sinkDeliveries.sequence),
      );
      for (const delivery of pending.filter((d) => d.status === 'pending')) {
        expect((await deliverSink(t.db, ws, delivery.id, runtime)).status).toBe('sent');
      }
    };
    await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id));
    await drain();
    return { ws, before, sink, bodies, drain };
  }

  it.each([false, true])(
    'upgrades automatically without CRM churn (disabled sink: %s)',
    async (disabled) => {
      const { ws, before, sink, bodies, drain } = await setupUpgrade('acme', ['123', '456', '789']);
      if (disabled) await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
      const sweep = async () => {
        await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
        await drain();
      };
      const assertStable = async (count: number) => {
        await t.db.tenant(ws, async (tx) => {
          const [org] = await tx.select().from(schema.organisations);
          expect(org).toMatchObject({ id: before.organisationId, memberCount: count });
          expect(
            (await tx.select().from(schema.outboundEvents)).filter(
              (e) => e.topic === 'organisation.dissolved',
            ),
          ).toEqual([]);
          expect(
            (await tx.select().from(schema.sinkDeliveries)).every((d) => d.action === 'upsert'),
          ).toBe(true);
        });
      };
      // Exactly the upgrade race: the first background profile job runs before
      // any collection or operator command, followed by the live sink sweep.
      const person = before.people[0];
      if (!person) throw new Error('missing member');
      await t.db.tenant(ws, (tx) => recomputeProfiles(tx, [person.memberId]));
      await sweep();
      await assertStable(3);
      let fail = true;
      const connector = github([123, 456], (page) => (page === 2 && fail ? 403 : undefined));
      expect(connector.polling).toMatchObject({ defaultEnabled: true, walk: 'reconciliation' });
      const collect = () =>
        runBackfill(
          t.db,
          ws,
          before.connectionId,
          connector,
          { token: 'test' },
          { pages: 1, scheduled: true },
        );
      // Resume a pre-upgrade repository cursor: the first members page must
      // not certify the unseen second member or remove any legacy membership.
      // Drive the actual scheduler selection with no explicit ingest command.
      const queued: unknown[] = [];
      const jobs = pieceJobs({
        connectorFor: (row) => (row.kind === 'github' ? connector : undefined),
        dispatch: async () => {},
        nativeBackfill: { name: 'ingest.backfill_page' } as never,
      });
      await jobs.sweep.run({}, {
        db: t.db,
        now: () => new Date(),
        enqueue: async (_job: unknown, payload: unknown) => {
          queued.push(payload);
          return 'queued';
        },
      } as never);
      expect(queued).toContainEqual({
        workspaceId: ws,
        connectionId: before.connectionId,
        deferrals: 0,
        scheduled: true,
      });
      const first = await collect();
      expect(first.nextCursor).toMatchObject({ stream: 'members', page: 2 });
      expect(
        (await t.db.tenant(ws, (tx) => readPieceStore(tx, before.connectionId))).store[
          'github:membershipEvidenceOrg'
        ],
      ).toBeUndefined();
      await expect(collect()).rejects.toThrow();
      await t.db.tenant(ws, (tx) => rebuildOrganisations(tx));
      await sweep();
      await assertStable(3);
      fail = false;
      expect((await collect()).done).toBe(false);
      // Dry-run of the empty final page must not publish readiness or cleanup.
      await runBackfill(
        t.db,
        ws,
        before.connectionId,
        connector,
        { token: 'test' },
        { pages: 1, dryRun: true },
      );
      expect(
        (await t.db.tenant(ws, (tx) => readPieceStore(tx, before.connectionId))).store[
          'github:membershipEvidenceOrg'
        ],
      ).toBeUndefined();
      await assertStable(3);
      expect((await collect()).done).toBe(true);
      expect(
        (await t.db.tenant(ws, (tx) => readPieceStore(tx, before.connectionId))).store[
          'github:membershipEvidenceOrg'
        ],
      ).toBe('acme');
      await sweep();
      await assertStable(2);
      await t.db.tenant(ws, async (tx) => {
        await recomputeProfiles(tx, 'all');
        await rebuildOrganisations(tx);
        const rows = await tx.select().from(schema.organisationMembers);
        expect(rows.map((r) => r.memberId).sort()).toEqual(
          before.people
            .slice(0, 2)
            .map((p) => p.memberId)
            .sort(),
        );
      });
      await sweep();
      await assertStable(2);
      for (const body of bodies)
        expect(body).toMatchObject({
          data: {
            inputs: [
              {
                id: before.organisationId,
                properties: { ocmgr_organisation_id: before.organisationId },
              },
            ],
          },
        });
    },
  );

  it('switches only the completed connection when two connections share an organisation', async () => {
    const { ws, before, drain } = await setupUpgrade();
    const other = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({
          config: { connector: 'github', org: 'acme' },
          createdAt: new Date('2026-11-01T00:00:00Z'),
        })
        .where(eq(schema.connections.id, id));
      const outsider = await seedIdentity(tx, id, { externalId: '789' });
      await rebuildOrganisations(tx);
      return { id, outsider };
    });
    // The other connection's empty walk must not withdraw the first one's
    // uncollected real member, even though both derive the same stable key.
    await runBackfill(t.db, ws, other.id, github([]), { token: 'test' });
    await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    await drain();
    await t.db.tenant(ws, async (tx) => {
      expect((await tx.select().from(schema.organisations))[0]).toMatchObject({
        id: before.organisationId,
        memberCount: 1,
      });
      const memberships = await tx.select().from(schema.organisationMembers);
      expect(memberships.map((m) => m.memberId)).toEqual(before.people.map((p) => p.memberId));
      expect(memberships.some((m) => m.memberId === other.outsider.memberId)).toBe(false);
      expect(
        (await tx.select().from(schema.sinkDeliveries)).every((d) => d.action === 'upsert'),
      ).toBe(true);
      expect(
        (await tx.select().from(schema.outboundEvents)).some(
          (e) => e.topic === 'organisation.dissolved',
        ),
      ).toBe(false);
    });
  });

  it('dissolves an outsider-only legacy organisation after an empty walk, even at a disabled sink', async () => {
    const { ws, before, sink, bodies, drain } = await setupUpgrade('ghost', ['789']);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
    await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all'));
    await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    await drain();
    expect(bodies).toHaveLength(1);
    await runBackfill(
      t.db,
      ws,
      before.connectionId,
      github([]),
      { token: 'test' },
      { scheduled: true },
    );
    await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    await drain();
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.organisations)).toEqual([]);
      const dissolved = (await tx.select().from(schema.outboundEvents)).filter(
        (e) => e.topic === 'organisation.dissolved',
      );
      expect(dissolved).toHaveLength(1);
      expect(dissolved[0]?.payload.organisation_id).toBe(before.organisationId);
      expect((await tx.select().from(schema.sinkDeliveries)).map((d) => d.action).sort()).toEqual([
        'dissolve',
        'upsert',
      ]);
      expect(await tx.select().from(schema.identities)).toHaveLength(1);
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({
      data: {
        inputs: [
          {
            id: before.organisationId,
            properties: { ocmgr_organisation_id: '', ocmgr_members: 0 },
          },
        ],
      },
    });
  });

  it('documented GitHub upgrade repair should retain a real organisation id', async () => {
    const { ws, before, bodies, drain } = await setupUpgrade();
    // Execute the repair operations in the order the operator is told to use.
    const docs = readFileSync(
      new URL('../../../packages/mcp/resources/api.md', import.meta.url),
      'utf8',
    );
    const repair = docs
      .split('By default, Datum checks GitHub daily')[1]
      ?.split('Datum updates organizations when a member')[0];
    expect(repair).toBeDefined();
    const commands = [
      ...(repair ?? '').matchAll(
        /^ {1,2}ocmgr .*? (ingest|organisations rebuild|organisations list).*$/gm,
      ),
      ...(repair ?? '').matchAll(
        /^ocmgr .*? (ingest|organisations rebuild|organisations list).*$/gm,
      ),
    ].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    expect(commands.map((c) => c[1])).toContain('ingest');
    expect(commands.map((c) => c[1])).toContain('organisations rebuild');
    for (const command of commands) {
      if (command[1] === 'ingest')
        await runBackfill(
          t.db,
          ws,
          before.connectionId,
          github([123]),
          { token: 'test' },
          { cursor: null },
        );
      if (command[1] === 'organisations rebuild')
        await t.db.tenant(ws, (tx) => rebuildOrganisations(tx));
      await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      await drain();
    }
    const events = await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents));
    expect(events.filter((e) => e.topic === 'organisation.dissolved')).toEqual([]);
    const lifecycle = events.filter((e) => e.topic.startsWith('organisation.'));
    expect(lifecycle.every((e) => e.payload.organisation_id === before.organisationId)).toBe(true);
    expect(bodies.length).toBeGreaterThan(1);
    const deliveries = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(deliveries.every((d) => d.action === 'upsert')).toBe(true);
    for (const body of bodies) {
      expect(body).toMatchObject({
        data: {
          inputs: [
            {
              id: before.organisationId,
              properties: { ocmgr_organisation_id: before.organisationId },
            },
          ],
        },
      });
    }
    const [org] = await t.db.tenant(ws, (tx) => tx.select().from(schema.organisations));
    expect(org?.id).toBe(before.organisationId);
  });
});
