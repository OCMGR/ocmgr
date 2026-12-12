import type { ActivityContext } from '@ocmgr/core';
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
import { contentScopeKey, contextHash } from '../src/activity-contexts.js';
import { ingest } from '../src/ingest.js';
import { communityNetwork, networkEvidence } from '../src/network.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('new activity reply context', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;
  let ingestRunId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      connectionId = await seedConnection(tx, 'github');
      ingestRunId = await seedIngestRun(tx, connectionId);
    });
  });
  afterAll(async () => t?.close());
  async function add(externalId: string, author: string, context?: ActivityContext) {
    return t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [],
        activities: [
          {
            source: 'github',
            connectionId,
            ingestRunId,
            externalId,
            identityExternalId: author,
            occurredAt: '2026-10-25T00:00:00Z',
            type: externalId === 'old' ? 'legacy_message' : 'comment',
            payload: { networkVisibility: 'public' },
            ...(context ? { context } : {}),
          },
        ],
      }),
    );
  }
  it('keeps a late parent pointer and never retrofits duplicate old activities', async () => {
    await add('old', 'A');
    await add('old', 'A', { version: 1, contentKey: 'old' });
    await add('reply', 'A', {
      version: 1,
      contentKey: 'reply',
      response: { kind: 'reply', targetContentKey: 'root', targetIdentityExternalId: 'B' },
    });
    const before = await t.db.tenant(ws, (tx) =>
      communityNetwork(tx, { since: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' }),
    );
    expect(before.totalEdges).toBe(0);
    await add('root', 'B', { version: 1, contentKey: 'root' });
    const graph = await t.db.tenant(ws, (tx) =>
      communityNetwork(tx, { since: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' }),
    );
    expect(graph.totalNodes).toBe(2);
    expect(graph.totalEdges).toBe(1);
    expect(graph.coverage).toEqual({
      activities: 2,
      withContext: 2,
      responses: 1,
      resolved: 1,
      unresolved: 0,
    });
    const pair = graph.edges[0];
    if (!pair) throw new Error('missing edge');
    const evidence = await t.db.tenant(ws, (tx) =>
      networkEvidence(tx, {
        memberId: pair.source,
        peerId: pair.target,
        since: '2026-10-01T00:00:00Z',
        until: '2026-11-01T00:00:00Z',
      }),
    );
    expect(evidence.events).toHaveLength(1);
    expect(evidence.events[0]?.kind).toBe('reply');

    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityContexts));
    expect(rows).toHaveLength(2);
    const root = rows.find((row) => row.kind === null);
    const reply = rows.find((row) => row.kind === 'reply');
    expect(reply?.targetContentHash).toBe(root?.contentHash);
    expect(JSON.stringify(rows)).not.toContain('"root"');
  });
  it('erases incoming targets but keeps surviving authors addressable, including late replies', async () => {
    await add('reply-to-A', 'C', {
      version: 1,
      contentKey: 'reply-to-A',
      response: { kind: 'reply', targetContentKey: 'reply' },
    });
    const [b] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'B')),
    );
    if (!b) throw new Error('missing B');
    await redactMember(t.db, ws, {
      memberId: b.memberId,
      reason: 'test erasure',
      actor: { type: 'system' },
    });
    await add('late', 'C', {
      version: 1,
      contentKey: 'late',
      response: { kind: 'reply', targetContentKey: 'root' },
    });
    await add('late-account', 'C', {
      version: 1,
      contentKey: 'late-account',
      response: { kind: 'reply', targetIdentityExternalId: 'B' },
    });
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({ key: schema.activityEvents.externalId, context: schema.activityContexts })
        .from(schema.activityContexts)
        .innerJoin(
          schema.activityEvents,
          eq(schema.activityEvents.id, schema.activityContexts.activityEventId),
        ),
    );
    const byKey = new Map(rows.map((row) => [row.key, row.context]));
    for (const key of ['reply', 'late', 'late-account']) {
      expect(byKey.get(key)?.targetRedactedAt, key).toBeInstanceOf(Date);
      expect(byKey.get(key)?.targetContentHash, key).toBeNull();
      expect(byKey.get(key)?.targetIdentityHash, key).toBeNull();
      expect(byKey.get(key)?.authorRedactedAt, key).toBeNull();
    }
    expect(byKey.get('root')?.authorRedactedAt).toBeInstanceOf(Date);
    expect(byKey.get('reply-to-A')?.targetRedactedAt).toBeNull();
    expect(byKey.get('reply-to-A')?.targetContentHash).toBe(byKey.get('reply')?.contentHash);
  });
  it('scopes content to a workspace and a proven source instance', () => {
    const slack = (id: string, teamId?: string) =>
      contentScopeKey({ id, kind: 'slack', config: teamId ? { teamId } : {} });
    expect(slack('a', 'T1')).toBe(slack('b', 'T1'));
    expect(slack('a', 'T1')).not.toBe(slack('b', 'T2'));
    expect(slack('a')).not.toBe(slack('b'));
    expect(contextHash('a', 'scope', 'content', '1')).not.toBe(
      contextHash('b', 'scope', 'content', '1'),
    );
  });
});
