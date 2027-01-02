import { randomUUID } from 'node:crypto';
import type { ActivityContext } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { recordActivityContexts } from '../src/activity-contexts.js';
import { InvalidCursorError } from '../src/errors.js';
import { ingest } from '../src/ingest.js';
import { tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { communityNetwork, networkEvidence } from '../src/network.js';
import { splitMemberIdentity } from '../src/unmerge.js';

const window = { since: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' };
describe.skipIf(databaseUrl() === null)('network member lifecycle', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  async function fixture(uppercaseInput = false) {
    const ws = await seedWorkspace(t.system);
    const [connectionId, ingestRunId] = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      return [c, await seedIngestRun(tx, c)] as const;
    });
    const add = async (
      id: string,
      author: string,
      target?: string,
      options: { key?: string; direct?: string; date?: string } = {},
    ) => {
      const context: ActivityContext = {
        version: 1,
        contentKey: options.key ?? id,
        ...(target || options.direct
          ? {
              response: {
                kind: 'reply',
                ...(target ? { targetContentKey: target } : {}),
                ...(options.direct ? { targetIdentityExternalId: options.direct } : {}),
              },
            }
          : {}),
      };
      await t.db.tenant(ws, (tx) =>
        ingest(tx, {
          connectionId: uppercaseInput ? connectionId.toUpperCase() : connectionId,
          ingestRunId,
          fragments: [],
          activities: [
            {
              connectionId,
              ingestRunId,
              source: 'github',
              externalId: id,
              identityExternalId: author,
              type: 'comment',
              occurredAt: options.date ?? '2026-10-25T00:00:00Z',
              payload: { networkVisibility: 'public' },
              context,
            },
          ],
        }),
      );
    };
    const account = async (id: string) => {
      const [a] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.identities).where(eq(schema.identities.externalId, id)),
      );
      if (!a) throw new Error(`missing ${id}`);
      return a;
    };
    const graph = (includeTeam = false) =>
      t.db.tenant(ws, (tx) => communityNetwork(tx, { ...window, includeTeam }));
    return { ws, add, account, graph };
  }
  it('retains public reply evidence when the connection UUID has uppercase letters', async () => {
    const f = await fixture(true);
    await f.add('question', 'A');
    await f.add('answer', 'B', 'question');
    expect((await f.graph()).edges).toHaveLength(1);
    const author = (await f.account('B')).memberId;
    const evidence = await t.db.tenant(f.ws, (tx) =>
      networkEvidence(tx, { ...window, memberId: author }),
    );
    expect(evidence.events).toMatchObject([{ authorMemberId: author, kind: 'reply' }]);
  });
  it('uses current members after merge/split and excludes staff at either endpoint', async () => {
    const f = await fixture();
    await f.add('a', 'A', undefined, { date: '2025-01-01T00:00:00Z' });
    await f.add('b', 'B', 'a');
    await f.add('c', 'C', 'b');
    await f.add('c2', 'C', 'b');
    const a = await f.account('A'),
      b = await f.account('B'),
      c = await f.account('C');
    let g = await f.graph();
    expect(g.totalEdges).toBe(2);
    expect(g.nodes.find((n) => n.memberId === b.memberId)).toMatchObject({
      connections: 2,
      incoming: 2,
      outgoing: 1,
      betweenness: 1,
    });
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same person fixture',
        actor: userActor,
      }),
    );
    g = await f.graph();
    expect(g.totalNodes).toBe(2);
    expect(g.totalEdges).toBe(1);
    expect(g.edges[0]?.interactions).toBe(2); // B → A is now a self response.
    expect(g.nodes.some((n) => n.memberId === merged.memberId)).toBe(true);
    const loser = merged.memberId === a.memberId ? b.memberId : a.memberId;
    const evidenceFor = (memberId: string, peerId?: string, includeTeam = false) =>
      t.db.tenant(f.ws, (tx) => networkEvidence(tx, { ...window, memberId, peerId, includeTeam }));
    const mergedEdge = await evidenceFor(merged.memberId, c.memberId);
    expect(mergedEdge.events).toHaveLength(2);
    expect(await evidenceFor(loser)).toEqual(mergedEdge);
    expect(await evidenceFor(loser, c.memberId)).toEqual(mergedEdge);
    expect(await evidenceFor(c.memberId, loser)).toEqual(mergedEdge);
    expect((await evidenceFor(loser, merged.memberId)).events).toEqual([]);
    expect((await evidenceFor(randomUUID())).events).toEqual([]);
    expect((await evidenceFor(loser, randomUUID())).events).toEqual([]);
    await t.db.tenant(f.ws, (tx) =>
      splitMemberIdentity(tx, b.id, {
        by: userActor,
        allowPinned: true,
        reason: 'restore separate people',
      }),
    );
    expect((await f.graph()).totalEdges).toBe(2);
    const currentB = await f.account('B');
    const splitEdge = await evidenceFor(b.memberId, c.memberId);
    expect(splitEdge.events).toHaveLength(2);
    expect(splitEdge.events.every((edge) => edge.targetMemberId === currentB.memberId)).toBe(true);
    expect(await evidenceFor(c.memberId, b.memberId)).toEqual(splitEdge);
    expect((await evidenceFor(a.memberId, c.memberId)).events).toEqual([]);
    await t.db.tenant(f.ws, (tx) =>
      tagMember(tx, { memberId: currentB.memberId, tag: 'team', actor: userActor }),
    );
    expect((await f.graph()).totalEdges).toBe(0);
    expect((await f.graph(true)).totalEdges).toBe(2);
    expect((await evidenceFor(c.memberId, b.memberId)).events).toEqual([]);
    expect(await evidenceFor(c.memberId, b.memberId, true)).toEqual(splitEdge);
    const evidence = await t.db.tenant(f.ws, (tx) =>
      networkEvidence(tx, { ...window, memberId: c.memberId }),
    );
    expect(evidence.events).toEqual([]);
  });
  it('does not pick one of conflicting duplicate targets, including a missing parent', async () => {
    const f = await fixture();
    await f.add('a', 'A');
    await f.add('b', 'B');
    await f.add('one', 'C', 'a', { key: 'same-contribution' });
    await f.add('two', 'C', 'missing', { key: 'same-contribution' });
    expect((await f.graph()).totalEdges).toBe(0);
    await f.add('direct-conflict', 'C', 'a', { direct: 'B' });
    expect((await f.graph()).totalEdges).toBe(0);
    // Somebody here in one copy, somebody never seen in the other.
    await f.add('known', 'C', undefined, { key: 'two-people', direct: 'A' });
    await f.add('unknown', 'C', undefined, { key: 'two-people', direct: 'nobody' });
    expect((await f.graph()).totalEdges).toBe(0);
    await f.add('duplicate1', 'C', 'a', { key: 'valid-contribution' });
    await f.add('duplicate2', 'C', 'a', { key: 'valid-contribution' });
    expect((await f.graph()).edges[0]?.interactions).toBe(1);
  });
  it('pages both directions of one peer edge and returns no evidence for a self pair', async () => {
    const f = await fixture();
    await f.add('root', 'A');
    await f.add('reply', 'B', 'root');
    await f.add('followup', 'A', 'reply');
    await f.add('other', 'C', 'root');
    const a = (await f.account('A')).memberId;
    const b = (await f.account('B')).memberId;
    const page = (peerId: string, cursor?: string) =>
      t.db.tenant(f.ws, (tx) =>
        networkEvidence(tx, {
          ...window,
          memberId: a,
          peerId,
          limit: 1,
          ...(cursor ? { cursor } : {}),
        }),
      );
    const graph = await f.graph();
    expect(graph.totalEdges).toBe(2);
    const edge = graph.edges.find((e) => [e.source, e.target].includes(b));
    expect(edge?.interactions).toBe(2);
    const first = await page(b.toUpperCase());
    expect(first.nextCursor).toBeDefined();
    const second = await page(b, first.nextCursor);
    expect(second.nextCursor).toBeUndefined();
    expect([first.events[0]?.authorMemberId, second.events[0]?.authorMemberId].sort()).toEqual(
      [a, b].sort(),
    );
    expect(await page(a.toUpperCase())).toEqual({ events: [] });
    expect(await page(a, first.nextCursor)).toEqual({ events: [] });
  });
  it('never resolves another tenant’s parent with the same key', async () => {
    const f = await fixture(),
      other = await fixture();
    await other.add('a', 'A');
    await f.add('b', 'B', 'a');
    expect((await f.graph()).coverage.unresolved).toBe(1);
    expect((await f.graph()).totalEdges).toBe(0);
    await f.add('a', 'C');
    expect((await f.graph()).totalEdges).toBe(1);
    expect((await other.graph()).totalEdges).toBe(0);
  });
  it('pages recent replies by timestamp and UUID, including ties within a millisecond', async () => {
    const f = await fixture();
    await f.add('root', 'A');
    await f.add('other', 'B');
    const author = await f.account('B');
    const memberId = (await f.account('A')).memberId;
    await t.db.tenant(f.ws, async (tx) => {
      const rows = ['123455', '123456', '123456', '123454'].map((fraction, i) => ({
        id: `00000000-0000-4000-8000-00000000000${i}`,
        connectionId: author.connectionId,
        identityId: author.id,
        externalId: `r${i}`,
        occurredAt: sql`${`2026-10-26T00:00:00.${fraction}Z`}::timestamptz`,
        type: 'comment',
        payload: { networkVisibility: 'public' },
      }));
      await tx.insert(schema.activityEvents).values(rows);
      await recordActivityContexts(
        tx,
        author.connectionId,
        rows.map((row) => ({
          id: row.id,
          context: {
            version: 1,
            contentKey: row.externalId,
            response: { kind: 'reply', targetContentKey: 'root' },
          },
        })),
      );
      const query = { ...window, memberId, limit: 1 };
      const first = await networkEvidence(tx, query);
      expect(first.nextCursor).toBe(rows[2]?.id);
      const rest = await networkEvidence(tx, { ...query, limit: 3, cursor: first.nextCursor });
      expect(rest.events.map((e) => e.activityId)).toEqual([rows[1]?.id, rows[0]?.id, rows[3]?.id]);
      expect(rest.nextCursor).toBeUndefined();
      // An empty page would read as the end of the evidence.
      await expect(networkEvidence(tx, { ...query, cursor: randomUUID() })).rejects.toThrow(
        InvalidCursorError,
      );
    });
  });

  it('breaks equal bridge scores by member ID before applying the limit', async () => {
    const f = await fixture();
    // Each member connects to the two nearest neighbours on each side of a ring.
    const ids = [];
    for (let i = 0; i < 10; i++) {
      await f.add(`root${i}`, String(i));
      ids.push({ id: (await f.account(String(i))).memberId, index: i });
    }
    ids.sort((a, b) => a.id.localeCompare(b.id));
    for (const [i, person] of ids.entries()) {
      for (const distance of [1, 2]) {
        const target = ids[(i + distance) % ids.length];
        if (!target) throw new Error('missing neighbour');
        await f.add(`reply-${i}-${distance}`, String(person.index), `root${target.index}`);
      }
    }
    const graph = await t.db.tenant(f.ws, (tx) =>
      communityNetwork(tx, { ...window, rankBy: 'bridges', limit: 4 }),
    );
    expect(graph.totalEdges).toBe(20);
    expect(graph.nodes.map((node) => node.memberId)).toEqual(
      ids.slice(0, 4).map((person) => person.id),
    );
  });

  it('uses the same microsecond bounds for counts and evidence', async () => {
    const f = await fixture();
    await f.add('root', 'A');
    await f.add('reply', 'B', 'root', { date: '2026-11-01T00:00:00.123Z' });
    const memberId = (await f.account('A')).memberId;
    const since = '2026-11-01T00:00:00.123Z';
    const until = '2026-11-01T00:00:00.123900Z';
    const b = await f.account('B');
    await t.db.tenant(f.ws, async (tx) => {
      // Seed a timestamp at PostgreSQL precision, beyond what JS Date can write.
      const [reply] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: b.connectionId,
          identityId: b.id,
          externalId: 'boundary',
          type: 'comment',
          occurredAt: sql`${until}::timestamptz`,
          payload: { networkVisibility: 'public' },
        })
        .returning({ id: schema.activityEvents.id });
      if (!reply) throw new Error('missing boundary reply');
      await recordActivityContexts(tx, b.connectionId, [
        {
          id: reply.id,
          context: {
            version: 1,
            contentKey: 'boundary',
            response: { kind: 'reply', targetContentKey: 'root' },
          },
        },
      ]);
    });
    const graph = (start: string | undefined, end: string) =>
      t.db.tenant(f.ws, (tx) => communityNetwork(tx, { since: start, until: end }));
    const evidence = (start: string, end: string) =>
      t.db.tenant(f.ws, (tx) => networkEvidence(tx, { memberId, since: start, until: end }));
    expect(await graph(since, until)).toMatchObject({ since, until, totalEdges: 1 });
    expect((await evidence(since, until)).events.map((e) => e.occurredAt)).toEqual([since]);
    expect(
      (await evidence(until, '2026-11-01T00:00:00.123901Z')).events.map((e) => e.occurredAt),
    ).toEqual([until]);
    const pastStart = '2026-11-01T00:00:00.1230001Z';
    const pastStop = '2026-11-01T00:00:00.1239001Z';
    expect((await evidence(pastStart, pastStop)).events.map((e) => e.occurredAt)).toEqual([until]);
    expect((await graph(pastStart, '2026-11-01T00:00:00.1230002Z')).totalEdges).toBe(0);
    await expect(graph('2025-10-31T00:00:00.123900Z', pastStop)).rejects.toMatchObject({
      code: 'USAGE',
    });
    const before = '2026-11-01T00:00:00.122999Z';
    expect((await graph(before, since)).coverage.activities).toBe(0);
    expect((await evidence(before, since)).events).toEqual([]);
    expect((await graph(undefined, until)).since).toBe('2026-08-03T00:00:00.123900Z');
    await expect(graph(since, since)).rejects.toMatchObject({ code: 'USAGE' });
    await expect(graph('2025-10-31T00:00:00.123899Z', until)).rejects.toMatchObject({
      code: 'USAGE',
    });
  });
});
