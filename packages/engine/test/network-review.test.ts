import { applyJson, mappingById } from '@ocmgr/connector-catalogue';
import type { ActivityEvent } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { communityNetwork, networkEvidence } from '../src/network.js';
import { redactMember } from '../src/redact.js';

const window = { since: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' };
describe.skipIf(databaseUrl() === null)('network review regressions', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  async function fixture(
    kind: 'github' | 'generic' | 'slack' | 'discord' = 'github',
    connector?: string,
  ) {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, kind);
      if (connector)
        await tx
          .update(schema.connections)
          .set({ config: { connector } })
          .where(eq(schema.connections.id, id));
      return id;
    });
    const run = await t.db.tenant(ws, (tx) => seedIngestRun(tx, connectionId));
    const add = async (
      id: string,
      author: string,
      target?: string,
      extra: Partial<ActivityEvent> = {},
    ) => {
      await t.db.tenant(ws, (tx) =>
        ingest(tx, {
          connectionId: extra.connectionId ?? connectionId,
          ingestRunId: extra.ingestRunId ?? run,
          fragments: [],
          activities: [
            {
              source: kind,
              connectionId,
              ingestRunId: run,
              externalId: id,
              identityExternalId: author,
              occurredAt: '2026-10-25T00:00:00Z',
              type: 'comment',
              payload: { networkVisibility: 'public' },
              context: {
                version: 1,
                contentKey: id,
                ...(target ? { response: { kind: 'reply', targetContentKey: target } } : {}),
              },
              ...extra,
            },
          ],
        }),
      );
    };
    const push = async (ref: string) => {
      const page = applyJson(
        mappingById('generic-users-activities'),
        {
          activities: [
            {
              id: 'mapped-root',
              userId: 'B',
              type: 'comment',
              occurredAt: window.since,
              context: { version: 1, visibility: 'public', contentKey: 'mapped-root' },
            },
            {
              id: 'mapped-reply',
              userId: 'A',
              type: 'comment',
              occurredAt: window.since,
              ref,
              context: {
                version: 1,
                visibility: 'public',
                contentKey: 'mapped-reply',
                response: { kind: 'reply', targetContentKey: 'mapped-root' },
              },
            },
          ],
        },
        { connectionId, ingestRunId: run, observedAt: window.since },
      );
      await t.db.tenant(ws, (tx) =>
        ingest(tx, {
          connectionId,
          ingestRunId: run,
          fragments: page.fragments,
          activities: page.activities,
        }),
      );
    };
    const account = async (id: string) => {
      const [account] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.identities).where(eq(schema.identities.externalId, id)),
      );
      if (!account) throw new Error(`Missing fixture account ${id}`);
      return account;
    };
    return {
      ws,
      connectionId,
      add,
      push,
      account,
      graph: () => t.db.tenant(ws, (tx) => communityNetwork(tx, window)),
      evidence: async (id: string) =>
        t.db.tenant(ws, (tx) => networkEvidence(tx, { ...window, memberId: id })),
    };
  }
  it.each(['piece:youtube', 'piece:reddit', 'slack-export'])(
    'labels stored %s connections and evidence by connector',
    async (connector) => {
      const f = await fixture(connector === 'slack-export' ? 'slack' : 'generic', connector);
      await f.add('root', 'B');
      await f.add('reply', 'A', 'root');
      const graph = await f.graph();
      expect(graph.sources[0]?.source).toBe(connector);
      expect(graph.sources[0]?.kinds.length).toBeGreaterThan(0);
      expect((await f.evidence((await f.account('A')).memberId)).events[0]?.source).toBe(connector);
    },
  );
  it.each([
    'Quoted reply: contact alice@example.test',
    'mailto:alice@example.test',
    'https://example.test/thread?email=alice%40example.test',
    'https://discord.com/channels/1/2/3?email=alice@example.test',
    'https://alice@example.test/thread',
    'https://example.test/alice%40example.test',
    'https://example.test/secret-message',
  ])('withholds untrusted evidence ref %s', async (ref) => {
    const f = await fixture('generic');
    await f.push(ref);
    const events = (await f.evidence((await f.account('id:A')).memberId)).events;
    expect(events).toHaveLength(1);
    expect(events[0]?.ref).toBeNull();
  });
  it.each(['root', 'reply'])(
    'defensively excludes legacy, private and restricted %s rows at read time',
    async (key) => {
      const f = await fixture();
      await f.add('root', 'B');
      await f.add('reply', 'A', 'root');
      expect((await f.graph()).totalEdges).toBe(1);
      // Seed retained rows directly to exercise reader-side validation.
      for (const visibility of [undefined, 'private', 'restricted', 'direct', ['public']]) {
        await t.superuser.query(
          'update activity_events set payload = $1::jsonb where connection_id = $2 and external_id = $3',
          [
            JSON.stringify(visibility ? { networkVisibility: visibility } : {}),
            f.connectionId,
            key,
          ],
        );
        expect((await f.graph()).totalEdges).toBe(0);
        expect((await f.evidence((await f.account('A')).memberId)).events).toEqual([]);
      }
    },
  );
  it('erases retained raw target copies across twin connections, and late ingest cannot restore them', async () => {
    const f = await fixture();
    await f.add('root', 'B');
    await f.add('reply', 'A', 'root');
    const twin = await t.db.tenant(f.ws, (tx) => seedConnection(tx, 'github'));
    const twinRun = await t.db.tenant(f.ws, (tx) => seedIngestRun(tx, twin));
    await t.db.tenant(f.ws, (tx) =>
      ingest(tx, {
        connectionId: twin,
        ingestRunId: twinRun,
        fragments: [],
        activities: [
          {
            source: 'github',
            connectionId: twin,
            identityExternalId: 'B',
            externalId: 'twin-root',
            type: 'comment',
            occurredAt: window.since,
            payload: {},
          },
        ],
      }),
    );
    await t.db.tenant(f.ws, async (tx) => {
      const [author] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'A'));
      if (!author) throw new Error('Missing fixture author');
      await tx.insert(schema.activityEvents).values({
        connectionId: twin,
        identityId: author.id,
        externalId: 'twin-reply',
        type: 'comment',
        occurredAt: new Date(window.since),
        payload: { targetIdentityExternalId: 'B' },
      });
    });
    // Seed a legacy raw copy without relying on the collector’s sanitisation.
    await t.superuser.query(
      'update activity_events set payload = payload || \'{"targetIdentityExternalId":"B"}\'::jsonb where connection_id = $1 and external_id = \'reply\'',
      [f.connectionId],
    );
    await redactMember(t.db, f.ws, {
      memberId: (await f.account('B')).memberId,
      reason: 'target erasure',
      actor: { type: 'system' },
    });
    await f.add('late', 'A', 'root', {
      payload: { networkVisibility: 'public', targetIdentityExternalId: 'B' },
    });
    const rows = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.activityEvents));
    expect(
      rows.filter((r) => ['reply', 'late'].includes(r.externalId)).map((r) => r.payload),
    ).toEqual([{ networkVisibility: 'public' }, { networkVisibility: 'public' }]);
    expect(rows.find((r) => r.externalId === 'twin-reply')?.payload).toEqual({});
    expect((await f.graph()).totalEdges).toBe(0);
    expect((await f.evidence((await f.account('A')).memberId)).events).toEqual([]);
  });
  it('erases a target-only copy on a Slack connection with no target account or proven team', async () => {
    const f = await fixture('slack');
    await f.add('root', 'B');
    const twin = await t.db.tenant(f.ws, (tx) => seedConnection(tx, 'slack'));
    const run = await t.db.tenant(f.ws, (tx) => seedIngestRun(tx, twin));
    const addTarget = (externalId: string) =>
      t.db.tenant(f.ws, (tx) =>
        ingest(tx, {
          connectionId: twin,
          ingestRunId: run,
          fragments: [],
          activities: [
            {
              source: 'slack',
              connectionId: twin,
              identityExternalId: 'A',
              externalId,
              type: 'message',
              occurredAt: window.since,
              payload: { networkVisibility: 'public' },
              context: {
                version: 1,
                contentKey: externalId,
                response: { kind: 'reply', targetIdentityExternalId: 'B' },
              },
            },
          ],
        }),
      );
    await addTarget('target-only');
    await t.superuser.query(
      'update activity_events set payload = payload || \'{"targetIdentityExternalId":"B"}\'::jsonb where connection_id = $1',
      [twin],
    );
    await redactMember(t.db, f.ws, {
      memberId: (await f.account('B')).memberId,
      reason: 'target erasure',
      actor: { type: 'system' },
    });
    await addTarget('late-target-only');
    const rows = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ context: schema.activityContexts, payload: schema.activityEvents.payload })
        .from(schema.activityContexts)
        .innerJoin(
          schema.activityEvents,
          eq(schema.activityContexts.activityEventId, schema.activityEvents.id),
        )
        .where(eq(schema.activityEvents.connectionId, twin)),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.payload).not.toHaveProperty('targetIdentityExternalId');
      expect(row.context.targetIdentityHash).toBeNull();
      expect(row.context.targetRedactedAt).toBeInstanceOf(Date);
    }
  });

  /** The same GitHub, read by a second connection: one account stored twice. */
  async function again(f: Awaited<ReturnType<typeof fixture>>) {
    return t.db.tenant(f.ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      return { connectionId, ingestRunId: await seedIngestRun(tx, connectionId) };
    });
  }
  it('counts a reply to somebody whose account two connections read', async () => {
    const f = await fixture();
    await f.add('root', 'B');
    const second = await again(f);
    await f.add('there', 'B', undefined, { ...second, externalId: 'there' });
    await t.db.tenant(f.ws, async (tx) => {
      const accounts = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'B'));
      expect(accounts).toHaveLength(2);
      await tx
        .update(schema.identities)
        .set({ memberId: accounts[0]?.memberId as string })
        .where(eq(schema.identities.externalId, 'B'));
    });
    await f.add('reply', 'A', undefined, {
      context: {
        version: 1,
        contentKey: 'reply',
        response: { kind: 'reply', targetIdentityExternalId: 'B' },
      },
    });
    expect(await f.graph()).toMatchObject({
      totalEdges: 1,
      coverage: { resolved: 1, unresolved: 0 },
    });
  });
  it('leaves out a reply whose two copies name different people', async () => {
    const f = await fixture();
    await f.add('root', 'B');
    await f.add('other', 'C');
    await f.add('reply', 'A', 'root');
    expect((await f.graph()).totalEdges).toBe(1);
    const second = await again(f);
    // The same author, and both targets there, on the second connection too.
    await f.add('there', 'C', undefined, { ...second, externalId: 'there' });
    const context = (response: object) => ({
      version: 1 as const,
      contentKey: 'reply',
      response: { kind: 'reply' as const, ...response },
    });
    await f.add('copy', 'A', undefined, {
      ...second,
      externalId: 'copy',
      context: context({ targetIdentityExternalId: 'C' }),
    });
    await t.db.tenant(f.ws, async (tx) => {
      for (const id of ['A', 'C']) {
        const accounts = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.externalId, id));
        expect(accounts).toHaveLength(2);
        await tx
          .update(schema.identities)
          .set({ memberId: accounts[0]?.memberId as string })
          .where(eq(schema.identities.externalId, id));
      }
    });
    expect((await f.graph()).totalEdges).toBe(0);
  });
  it('calls a connection reciprocal only when both people replied', async () => {
    const f = await fixture();
    await f.add('root', 'B');
    await f.add('reply', 'A', 'root');
    const reciprocal = async () => (await f.graph()).nodes.map((n) => n.reciprocal);
    expect(await reciprocal()).toEqual([0, 0]);
    await f.add('back', 'B', 'reply');
    expect(await reciprocal()).toEqual([1, 1]);
  });
});
