/**
 * ingest → keys → match → profiles against a real Postgres, reusing db's
 * container harness. Covers the deterministic rules (verified email, commit
 * email), the review band, negative assertions, idempotent re-ingest, and the
 * backfill driver's cursor checkpoints.
 */
import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  IdentityFragment,
  ObservationField,
} from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  exportMembers,
  ingest,
  matchIdentities,
  rebuildKeys,
  recomputeProfiles,
  refreshKeyCounts,
  runBackfill,
  stats,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';

function frag(
  source: 'github' | 'slack',
  connectionId: string,
  externalId: string,
  field: ObservationField,
  value: string,
  opts: { verified?: boolean; observedAt?: string; ingestRunId: string },
): IdentityFragment {
  return {
    source,
    connectionId,
    externalId,
    field,
    value,
    verified: opts.verified ?? false,
    observedAt: opts.observedAt ?? T0,
    ingestRunId: opts.ingestRunId,
  };
}

describe.skipIf(databaseUrl() === null)('engine pipeline', () => {
  let t: TestDatabase;
  let ws: string;
  let gh: string;
  let sl: string;
  let ghRun: string;
  let slRun: string;
  let ghPage: { fragments: IdentityFragment[]; activities: ActivityEvent[] };
  let slPage: { fragments: IdentityFragment[]; activities: ActivityEvent[] };

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      gh = await seedConnection(tx, 'github');
      sl = await seedConnection(tx, 'slack');
      ghRun = await seedIngestRun(tx, gh);
      slRun = await seedIngestRun(tx, sl);
    });
    const g = (ext: string, field: ObservationField, value: string, verified = false) =>
      frag('github', gh, ext, field, value, { verified, ingestRunId: ghRun });
    const s = (ext: string, field: ObservationField, value: string, verified = false) =>
      frag('slack', sl, ext, field, value, { verified, ingestRunId: slRun });
    ghPage = {
      fragments: [
        // alice: verified email on both sides → deterministic:verified_email
        g('1001', 'handle', 'alice'),
        g('1001', 'name', 'Alice Example'),
        g('1001', 'email', 'alice@acme.io', true),
        g('1001', 'profile_url', 'https://github.com/alice'),
        g('1001', 'avatar_url', 'https://avatars.githubusercontent.com/u/1001?v=4'),
        // bob: commit email equals Slack's verified email → deterministic:commit_email
        g('1002', 'handle', 'bobb'),
        g('1002', 'name', 'Bob Builder'),
        g('1002', 'commit_email', 'bob@builder.dev'),
        // carol: same name and city only → review band
        g('1003', 'handle', 'caroldanvers'),
        g('1003', 'name', 'Carol Danvers'),
        g('1003', 'location_city', 'Leeds'),
        // dave: would link on verified email, but a negative assertion says no
        g('1004', 'handle', 'dgrohl'),
        g('1004', 'name', 'Dave Grohl'),
        g('1004', 'email', 'dave@foo.io', true),
      ],
      activities: [
        {
          source: 'github',
          connectionId: gh,
          externalId: 'star:acme/widgets:alice',
          identityExternalId: '1001',
          type: 'star',
          occurredAt: '2026-08-30T10:00:00.000Z',
          ref: 'https://github.com/acme/widgets',
          payload: {},
          ingestRunId: ghRun,
        },
      ],
    };
    slPage = {
      fragments: [
        s('U1', 'handle', 'alice.e'),
        s('U1', 'name', 'Alice Example'),
        s('U1', 'email', 'alice@acme.io', true),
        s('U2', 'handle', 'bob'),
        s('U2', 'name', 'Bob Builder'),
        s('U2', 'email', 'bob@builder.dev', true),
        s('U3', 'name', 'Carol Danvers'),
        s('U3', 'email', 'carol@x.io', true),
        s('U3', 'location_city', 'Leeds'),
        s('U4', 'handle', 'dave'),
        s('U4', 'name', 'Dave Grohl'),
        s('U4', 'email', 'dave@foo.io', true),
      ],
      activities: ['U1', 'U1', 'U3'].map((u, i) => ({
        source: 'slack' as const,
        connectionId: sl,
        externalId: `msg:general:${i}`,
        identityExternalId: u,
        type: 'message',
        occurredAt: `2026-08-2${i}T10:00:00.000Z`,
        ref: '#general',
        payload: { channel: 'general' },
        ingestRunId: slRun,
      })),
    };
  });
  afterAll(async () => {
    await t?.close();
  });

  const identityId = async (connectionId: string, externalId: string): Promise<string> =>
    t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ id: schema.identities.id })
        .from(schema.identities)
        .where(
          and(
            eq(schema.identities.connectionId, connectionId),
            eq(schema.identities.externalId, externalId),
          ),
        );
      if (row === undefined) throw new Error(`no identity ${externalId}`);
      return row.id;
    });

  it('ingests fragments and activity, creating one member per identity', async () => {
    const r1 = await t.db.tenant(ws, (tx) =>
      ingest(tx, { connectionId: gh, ingestRunId: ghRun, ...ghPage }),
    );
    expect(r1.identitiesCreated).toBe(4);
    expect(r1.observations).toBe(ghPage.fragments.length);
    expect(r1.activityEvents).toBe(1);
    expect(r1.foreign).toBe(0);
    const r2 = await t.db.tenant(ws, (tx) =>
      ingest(tx, { connectionId: sl, ingestRunId: slRun, ...slPage }),
    );
    expect(r2.identitiesCreated).toBe(4);
    expect(r2.activityEvents).toBe(3);

    const seen = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ first: schema.identities.firstSeen, last: schema.identities.lastSeen })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'U1'));
      return row;
    });
    expect(seen?.first?.toISOString()).toBe('2026-08-20T10:00:00.000Z');
    expect(seen?.last?.toISOString()).toBe(T0);
  });

  it('re-ingesting the same page appends nothing', async () => {
    const r = await t.db.tenant(ws, (tx) =>
      ingest(tx, { connectionId: gh, ingestRunId: ghRun, ...ghPage }),
    );
    expect(r.identitiesCreated).toBe(0);
    expect(r.observations).toBe(0);
    expect(r.observationsSkipped).toBe(ghPage.fragments.length);
    expect(r.activityEvents).toBe(0);
    expect(r.activityEventsSkipped).toBe(1);
  });

  it('a changed single-valued field is appended; a repeated multi-valued one is not', async () => {
    const r = await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        fragments: [
          frag('github', gh, '1001', 'name', 'Alice B. Example', {
            ingestRunId: ghRun,
            observedAt: '2026-09-02T00:00:00.000Z',
          }),
          frag('github', gh, '1001', 'email', 'alice@acme.io', {
            ingestRunId: ghRun,
            verified: true,
            observedAt: '2026-09-02T00:00:00.000Z',
          }),
        ],
        activities: [],
      }),
    );
    expect(r.observations).toBe(1);
    expect(r.observationsSkipped).toBe(1);
  });

  it('rebuilds blocking keys and counts', async () => {
    const r = await t.db.tenant(ws, async (tx) => {
      const keys = await rebuildKeys(tx, 'all');
      const counts = await refreshKeyCounts(tx);
      return { keys, counts };
    });
    expect(r.keys.identities).toBe(8);
    expect(r.keys.keys).toBeGreaterThan(8);
    expect(r.counts.values).toBeGreaterThan(0);
    const aliceEmailKey = await t.db.tenant(ws, async (tx) =>
      tx
        .select()
        .from(schema.identityKeyCounts)
        .where(
          and(
            eq(schema.identityKeyCounts.kind, 'email'),
            eq(schema.identityKeyCounts.value, 'alice@acme.io'),
          ),
        ),
    );
    expect(aliceEmailKey[0]?.n).toBe(2);
  });

  it('honours a negative assertion at candidate generation', async () => {
    const a = await identityId(gh, '1004');
    const b = await identityId(sl, 'U4');
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.negativeAssertions).values({
        aIdentityId: a < b ? a : b,
        bIdentityId: a < b ? b : a,
        authorType: 'user',
        authorId: 'u1',
        groupId: '00000000-0000-0000-0000-000000000001',
        reason: 'not the same Dave',
      }),
    );
  });

  it('matches: deterministic links merge members, the review band gets an item', async () => {
    // The fixture's activity has fixed dates and the activity window is measured
    // from the database clock, so use a window wide enough to reach the fixture
    // whatever today is; otherwise the review priority ages out. A constant, not
    // one derived from the wall clock, keeps this file clear of
    // test/calendar-clock.test.ts.
    const activityWindowDays = 36_500;
    const report = await t.db.tenant(ws, (tx) =>
      matchIdentities(tx, 'all', { activityWindowDays }),
    );
    expect(report.scope).toBe('all');
    expect(report.identities).toBe(8);
    expect(report.links.byMethod).toEqual({
      'deterministic:verified_email': 1,
      'deterministic:commit_email': 1,
    });
    expect(report.links.total).toBe(2);
    expect(report.review.created).toBe(1);

    const [aliceGh, aliceSl, bobGh, bobSl, carolGh, carolSl, daveGh, daveSl] = await Promise.all([
      identityId(gh, '1001'),
      identityId(sl, 'U1'),
      identityId(gh, '1002'),
      identityId(sl, 'U2'),
      identityId(gh, '1003'),
      identityId(sl, 'U3'),
      identityId(gh, '1004'),
      identityId(sl, 'U4'),
    ]);
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, aliceGh)).toBe(await memberOf(tx, aliceSl));
      expect(await memberOf(tx, bobGh)).toBe(await memberOf(tx, bobSl));
      expect(await memberOf(tx, carolGh)).not.toBe(await memberOf(tx, carolSl));
      expect(await memberOf(tx, daveGh)).not.toBe(await memberOf(tx, daveSl));
      const items = await tx.select().from(schema.reviewItems);
      expect(items).toHaveLength(1);
      const item = items[0];
      expect([item?.aIdentityId, item?.bIdentityId].sort()).toEqual([carolGh, carolSl].sort());
      expect(item?.status).toBe('open');
      expect(item?.score).toBeGreaterThanOrEqual(0.6);
      expect(item?.score).toBeLessThan(0.92);
      // Alice's Slack side has 2 messages in the window; priority = score × activity_value.
      expect(item?.activityValue).toBeGreaterThan(1);
      const open = await tx.select().from(schema.links).where(isNull(schema.links.removedAt));
      expect(open).toHaveLength(2);
      expect(open.every((l) => l.createdByType === 'system')).toBe(true);
      const audit = await tx.select().from(schema.auditEvents);
      expect(audit.map((a) => a.action).sort()).toEqual([
        'link.added',
        'link.added',
        'member.merged',
        'member.merged',
      ]);
    });
  });

  it('a second full match is idempotent', async () => {
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.total).toBe(0);
    expect(report.candidates).toBe(1); // only carol's pair remains a candidate
    expect(report.review.updated).toBe(1);
    expect(report.review.created).toBe(0);
    const links = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.links).where(isNull(schema.links.removedAt)),
    );
    expect(links).toHaveLength(2);
  });

  it('a scoped match only touches the neighbourhood', async () => {
    const carolGh = await identityId(gh, '1003');
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, [carolGh]));
    expect(report.scope).toBe('identities');
    expect(report.scoped).toBe(1);
    expect(report.identities).toBeGreaterThanOrEqual(2);
    expect(report.identities).toBeLessThan(8);
    expect(report.candidates).toBe(1);
    expect(report.review.updated).toBe(1);
  });

  it('recomputes profiles with source-ranked survivorship', async () => {
    const r = await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all'));
    expect(r.members).toBe(6);
    const aliceGh = await identityId(gh, '1001');
    const profile = await t.db.tenant(ws, async (tx) => {
      const m = await memberOf(tx, aliceGh);
      const [row] = await tx
        .select()
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, m));
      return row;
    });
    expect(profile?.attrs.name).toBe('Alice B. Example'); // GitHub outranks Slack; latest observation
    expect(profile?.attrs.handle).toBe('alice');
    expect(profile?.attrs.email).toEqual(['alice@acme.io']);
    expect(profile?.attrs.avatar_url).toContain('avatars.githubusercontent.com');
    expect(profile?.version).toBe(1);
    const again = await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all'));
    expect(again.members).toBe(6);
  });

  it('reports stats and exports members', async () => {
    const s = await t.db.tenant(ws, (tx) => stats(tx));
    expect(s.identities).toEqual({
      total: 8,
      bySource: { github: 4, slack: 4 },
      provenance: 0,
      accounts: 8,
    });
    // `community` equals `active` because this workspace has set no team
    // domains and tagged nobody `team` — which is the state every workspace
    // starts in, and the one where the two numbers must agree.
    expect(s.members).toEqual({
      active: 6,
      tombstone: 2,
      multiIdentity: 2,
      community: 6,
      bySource: { github: 4, slack: 4 },
    });
    expect(s.links.open).toBe(2);
    expect(s.review.open).toBe(1);
    expect(s.activityEvents).toBe(4);
    const exported = await t.db.tenant(ws, (tx) => exportMembers(tx));
    expect(exported).toHaveLength(6);
    const alice = exported.find((m) => m.attrs.handle === 'alice');
    expect(alice?.identities.map((i) => i.source).sort()).toEqual(['github', 'slack']);
  });

  it('runBackfill checkpoints the cursor per page and resumes', async () => {
    const conn = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const pages = 3;
    const connector: Connector<Record<string, unknown>, { page: number }, string[]> = {
      name: 'fake',
      source: 'github',
      setup: { inputs: [], humanSteps: [], verify: { description: 'nothing' } },
      configSchema: z.record(z.string(), z.unknown()),
      cursorSchema: z.object({ page: z.number().int() }),
      verify: async () => ({ ok: true, message: 'ok', details: {} }),
      discover: async () => [],
      backfill: async (ctx, cursor): Promise<BackfillPage<{ page: number }>> => {
        const page = cursor?.page ?? 0;
        return {
          fragments: [
            frag('github', ctx.connectionId, `p${page}`, 'handle', `user${page}`, {
              ingestRunId: ctx.ingestRunId,
              observedAt: ctx.now(),
            }),
          ],
          activities: [],
          nextCursor: page + 1 < pages ? { page: page + 1 } : null,
          stats: { requests: 1 },
        };
      },
    };
    const first = await runBackfill(t.db, ws, conn, connector as Connector, {}, { pages: 1 });
    expect(first.pages).toBe(1);
    expect(first.done).toBe(false);
    expect(first.nextCursor).toEqual({ page: 1 });
    expect(first.identitiesCreated).toBe(1);
    const stored = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ cursor: schema.connections.backfillCursor })
        .from(schema.connections)
        .where(eq(schema.connections.id, conn));
      return row?.cursor;
    });
    expect(stored).toEqual({ page: 1 });

    const rest = await runBackfill(t.db, ws, conn, connector as Connector, {});
    expect(rest.pages).toBe(2);
    expect(rest.done).toBe(true);
    expect(rest.nextCursor).toBeNull();
    expect(rest.connectorStats).toEqual({ requests: 2 });
    const runs = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.connectionId, conn)),
    );
    expect(runs.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
    expect(runs[1]?.counts.pages).toBe(2);

    const dry = await runBackfill(
      t.db,
      ws,
      conn,
      connector as Connector,
      {},
      { dryRun: true, cursor: null },
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.pages).toBe(3);
    expect(dry.ingestRunId).toBeNull();
    expect(dry.identitiesCreated).toBe(0);
  });
});

/**
 * A blocking key value over its cap generates no candidate pairs, so loading
 * the identities behind it is waste. One such value shared by a whole
 * community (every account with the same first name on the same domain) would
 * make each `match.identity` job load the whole community.
 */
describe.skipIf(databaseUrl() === null)('a scoped match skips key values over their cap', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    await t?.close();
  });

  it('loads the neighbourhood through under-cap keys only, and still links through them', async () => {
    const ws = await seedWorkspace(t.system);
    // Sixty accounts called Ada on one corporate domain: `domain_name` is
    // `corp.example:ada` on all of them, and its cap is 50. Two of them share
    // a verified address, which is a key of its own and well under its cap.
    const crowd = 60;
    // Distinct surnames, so the crowd shares nothing but the over-cap value:
    // `Surname${i}` would give them all one phonetic key as well.
    const surnames = [
      'Lovelace',
      'Turing',
      'Hopper',
      'Hamilton',
      'Babbage',
      'Knuth',
      'Dijkstra',
      'Liskov',
      'Ritchie',
      'Thompson',
      'Kay',
      'McCarthy',
      'Minsky',
      'Shannon',
      'Wiener',
      'Church',
      'Curry',
      'Milner',
      'Wirth',
      'Backus',
      'Naur',
      'Perlis',
      'Iverson',
      'Codd',
      'Gray',
      'Stonebraker',
      'Lamport',
      'Cerf',
      'Kahn',
      'Berners',
      'Torvalds',
      'Stallman',
      'Wozniak',
      'Engelbart',
      'Sutherland',
      'Kernighan',
      'Pike',
      'Joy',
      'Gosling',
      'Stroustrup',
      'Hejlsberg',
      'Matsumoto',
      'Rossum',
      'Wall',
      'Eich',
      'Odersky',
      'Armstrong',
      'Hickey',
      'Hoare',
      'Floyd',
      'Rabin',
      'Karp',
      'Cook',
      'Tarjan',
      'Ullman',
      'Aho',
      'Sedgewick',
      'Bentley',
      'Cormen',
      'Rivest',
    ];
    expect(new Set(surnames).size).toBe(crowd);
    const { first, second } = await t.db.tenant(ws, async (tx) => {
      const gh = await seedConnection(tx, 'github');
      const sl = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, gh);
      const runSl = await seedIngestRun(tx, sl);
      const fragments: IdentityFragment[] = [];
      for (let i = 0; i < crowd; i += 1) {
        const ext = `gh-${i}`;
        fragments.push(
          frag('github', gh, ext, 'name', `Ada ${surnames[i]}`, { ingestRunId: run }),
          frag('github', gh, ext, 'email', `ada.${surnames[i]?.toLowerCase()}@corp.example`, {
            verified: true,
            ingestRunId: run,
          }),
        );
      }
      await ingest(tx, { connectionId: gh, ingestRunId: run, fragments, activities: [] });
      // The Slack account that is the same person as gh-7.
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: runSl,
        fragments: [
          frag('slack', sl, 'U07', 'name', 'Ada Liskov', { ingestRunId: runSl }),
          frag('slack', sl, 'U07', 'email', 'ada.liskov@corp.example', {
            verified: true,
            ingestRunId: runSl,
          }),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      const [count] = await tx
        .select({ n: schema.identityKeyCounts.n })
        .from(schema.identityKeyCounts)
        .where(
          and(
            eq(schema.identityKeyCounts.kind, 'domain_name'),
            eq(schema.identityKeyCounts.value, 'corp.example:ada'),
          ),
        );
      expect(count?.n).toBe(crowd + 1);
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      return {
        first: rows.find((r) => r.externalId === 'gh-7')?.id as string,
        second: rows.find((r) => r.externalId === 'U07')?.id as string,
      };
    });

    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, [first]));
    expect(report.identities).toBe(2);
    expect(report.links.total).toBe(1);
    const same = await t.db.tenant(ws, async (tx) => [
      await memberOf(tx, first),
      await memberOf(tx, second),
    ]);
    expect(same[0]).toBe(same[1]);
  });
});
