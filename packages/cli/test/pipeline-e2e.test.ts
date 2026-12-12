/**
 * An automatic merge relabels the card already in the channel.
 *
 * `match.identity` gives each merged pair its own job, which can enqueue its
 * own relabel. The relabel pre-filter avoids flooding the queue for members
 * without cards. This test drives a real backfill, queue and worker, with a
 * poster that records posts and edits.
 *
 * A queue with no worker must not silently stop matching. With no live canary,
 * nothing is enqueued and `ocmgr match` remains the terminal path.
 */
import type {
  BackfillPage,
  Connector,
  ConnectorContext,
  IdentityFragment,
  MessagePost,
  MessagePoster,
  MessageRef,
} from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createRoutingRule,
  ingest,
  pipelineJobs,
  rebuildKeys,
  refreshKeyCounts,
  runBackfill,
} from '@ocmgr/engine';
import { CANARY_QUEUE, workerIsLive } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { buildWorker, createIngestRouter } from '../src/worker.js';

const hasDb = databaseUrl() !== null;
const EMAIL = 'ada@lattice.example';

class RecordedSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  readonly updates: { ref: MessageRef; post: MessagePost }[] = [];
  private seq = 0;
  async post(post: MessagePost) {
    this.posts.push(post);
    this.seq += 1;
    return { channelId: post.channelId, ts: `171000000.0000${this.seq}` };
  }
  async update(ref: MessageRef, post: MessagePost) {
    this.updates.push({ ref, post });
  }
}

/**
 * One account, with a verified address, optionally doing one thing.
 *
 * The address is what makes the merge deterministic rather than probabilistic:
 * ADR 0006's top tier is a verified email seen on two sources, which is exactly
 * what the two connectors below hand over.
 */
function personConnector(options: {
  source: 'github' | 'slack';
  externalId: string;
  handle: string;
  activity?: boolean;
}): Connector {
  return {
    name: `fake-${options.source}`,
    source: options.source,
    setup: { inputs: [], humanSteps: [], verify: { description: 'nothing' } },
    configSchema: z.record(z.string(), z.unknown()),
    cursorSchema: z.unknown(),
    verify: async () => ({ ok: true, message: 'ok', details: {} }),
    discover: async () => [],
    backfill: async (ctx: ConnectorContext): Promise<BackfillPage> => {
      const base = {
        source: options.source,
        connectionId: ctx.connectionId,
        externalId: options.externalId,
        observedAt: new Date(ctx.now()).toISOString(),
        ingestRunId: ctx.ingestRunId ?? 'test',
      };
      return {
        fragments: [
          { ...base, field: 'handle', value: options.handle, verified: false },
          { ...base, field: 'email', value: EMAIL, verified: true },
        ],
        activities:
          options.activity === true
            ? [
                {
                  source: options.source,
                  connectionId: ctx.connectionId,
                  externalId: 'issue-12',
                  identityExternalId: options.externalId,
                  type: 'issue_opened',
                  occurredAt: new Date().toISOString(),
                  ref: 'https://github.com/acme/widgets/issues/12',
                  payload: { repo: 'acme/widgets', title: 'Crash on startup' },
                },
              ]
            : [],
        nextCursor: null,
        stats: {},
      };
    },
  } as unknown as Connector;
}

async function until<T>(check: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the queue');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!hasDb)('ingest → match.identity → relabel', () => {
  let dbx: TestDatabase;
  let ws: string;
  let github: string;
  let slack: string;
  let destination: string;

  beforeAll(async () => {
    dbx = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    await dbx?.close();
  });

  beforeEach(async () => {
    ws = await seedWorkspace(dbx.system);
    github = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    slack = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    destination = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
  });

  const members = () =>
    dbx.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities),
    );

  it('merges what an ingest brought in, and edits the card already posted', async () => {
    const poster = new RecordedSlack();
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      publicUrl: 'https://cf.example',
      posterFor: async () => ({ poster }),
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    /*
     * A canary the worker has completed, which is the evidence `workerIsLive`
     * reads. The cron would supply one every five minutes; a test that waited
     * for it would take five minutes, so this asks for one now and waits for
     * the same worker to finish it.
     */
    await handles.worker.boss.send(CANARY_QUEUE, {});
    await until(async () => ((await workerIsLive(dbx.superuser)) ? true : undefined));

    const router = createIngestRouter({
      db: dbx.db,
      connectionString: dbx.url,
      workspaceId: ws,
      ops: dbx.superuser,
    });
    try {
      await dbx.db.tenant(ws, (tx) =>
        createRoutingRule(tx, {
          name: 'New issues → #support',
          source: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'C0SUPPORT',
          destinationChannelName: 'support',
          eventTypes: ['issue_opened'],
          checkDestination: async () => ({
            connector: 'slack',
            scopes: ['chat:write'],
            hasChatWrite: true,
            joinChannels: false,
          }),
        }),
      );

      // 1. GitHub arrives and opens an issue. The card names the handle,
      //    because that is all the graph knows about this person yet.
      await runBackfill(
        dbx.db,
        ws,
        github,
        personConnector({ source: 'github', externalId: 'gh-42', handle: 'ada-l', activity: true }),
        {},
        {
          onActivityEvents: (ids) => router.onActivityEvents(ids),
          onIdentities: (ids) => router.onIdentities(ids),
        },
      );
      await until(async () => {
        const [row] = await dbx.db.tenant(ws, (tx) =>
          tx.select({ status: schema.deliveries.status }).from(schema.deliveries),
        );
        return row?.status === 'sent' ? row : undefined;
      });
      expect(poster.posts).toHaveLength(1);
      expect(JSON.stringify(poster.posts[0]?.blocks)).toContain('ada-l');

      // 2. Slack arrives with the same verified address. Nobody runs
      //    `ocmgr match`: the ingest enqueued a `match.identity` for the
      //    account it created, and the worker takes it from there.
      await runBackfill(
        dbx.db,
        ws,
        slack,
        personConnector({ source: 'slack', externalId: 'U0ADA', handle: 'ada' }),
        {},
        {
          onActivityEvents: (ids) => router.onActivityEvents(ids),
          onIdentities: (ids) => router.onIdentities(ids),
        },
      );
      expect(router.enqueued).toBeGreaterThan(1);

      // 3. One person, on the strength of the address the two sources agree on.
      const merged = await until(async () => {
        const rows = await members();
        return rows.length === 2 && rows[0]?.memberId === rows[1]?.memberId ? rows : undefined;
      });
      expect(new Set(merged.map((r) => r.memberId)).size).toBe(1);

      // 4. …and the golden record was rebuilt for the survivor, which is
      //    `profile.recompute` having run off the back of the same merge.
      const survivor = merged[0]?.memberId as string;
      await until(async () => {
        const [row] = await dbx.db.tenant(ws, (tx) =>
          tx
            .select({ attrs: schema.memberProfiles.attrs })
            .from(schema.memberProfiles)
            .where(eq(schema.memberProfiles.memberId, survivor)),
        );
        return row === undefined ? undefined : row;
      });

      // 5. The point of all of it: the card in the channel was edited, without
      //    anybody touching that person by hand.
      await until(async () => (poster.updates.length > 0 ? poster.updates : undefined));
      expect(poster.updates[0]?.ref.channelId).toBe('C0SUPPORT');
    } finally {
      await router.close();
      await handles.worker.stop();
    }
  }, 120_000);

  it('enqueues no matching at all when nothing is working the queue', async () => {
    /*
     * The upgrade case. `serve` without `--embedded-worker` and no separate
     * `ocmgr worker` is a supported way to run this, and on it an ingest
     * that enqueued matching would be an ingest that silently stopped matching.
     * No canary has ever completed here, so nothing is sent.
     */
    /*
     * Its own database, because the question is whether a canary has *ever*
     * been completed here and the test above completed one. Sharing would make
     * this pass or fail on the order the file happens to run in.
     */
    const clean = await freshDatabase();
    try {
      const workspace = await seedWorkspace(clean.system);
      const connection = await clean.db.tenant(workspace, (tx) => seedConnection(tx, 'github'));
      const warnings: string[] = [];
      const router = createIngestRouter({
        db: clean.db,
        connectionString: clean.url,
        workspaceId: workspace,
        ops: clean.superuser,
        warn: (m) => warnings.push(m),
      });
      try {
        const report = await runBackfill(
          clean.db,
          workspace,
          connection,
          personConnector({ source: 'github', externalId: 'gh-42', handle: 'ada-l' }),
          {},
          { onIdentities: (ids) => router.onIdentities(ids) },
        );
        expect(report.identitiesCreated).toBe(1);
        expect(router.enqueued).toBe(0);
        // Nothing went wrong, so nothing is warned about: this is the supported
        // shape, not a degraded one.
        expect(warnings).toEqual([]);
      } finally {
        await router.close();
      }
    } finally {
      await clean.close();
    }
  }, 120_000);
});

/**
 * Concurrent `match.identity` jobs share a workspace lock and a bounded pool.
 *
 * Each job that links holds `lock_workspace()` until commit, serialising jobs
 * in one workspace under a 30 s statement timeout. The runner already holds a
 * pool connection before the handler starts. If the relabel callback opened
 * another `db.tenant`, concurrent jobs could exhaust the pool: the lock holder
 * would wait for a connection held by a job waiting for its lock.
 *
 * The callback therefore uses the job's own transaction. The queue runs two
 * jobs at a time and bursts through a backlog. Every identity here merges,
 * and all are queued before any runs, so both slots contend for the lock and
 * pool from the first fetch.
 */
describe.skipIf(!hasDb)('match.identity, several at once in one workspace', () => {
  let dbx: TestDatabase;

  beforeAll(async () => {
    dbx = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    await dbx?.close();
  });

  it('merges everything and loses nothing to the workspace lock', async () => {
    const ws = await seedWorkspace(dbx.system);
    const people = 8;
    const identityIds = await dbx.db.tenant(ws, async (tx) => {
      for (const source of ['github', 'slack', 'discourse'] as const) {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const fragments: IdentityFragment[] = [];
        for (let p = 0; p < people; p += 1) {
          const base = {
            source,
            connectionId,
            externalId: `${source}-${p}`,
            observedAt: '2026-01-01T00:00:00.000Z',
            ingestRunId,
          };
          // A verified address on every account is ADR 0006's top tier, so
          // every job below links, and every job below takes the lock.
          fragments.push({
            ...base,
            field: 'email',
            value: `p${p}@lattice.example`,
            verified: true,
          });
          fragments.push({ ...base, field: 'name', value: `Person Number ${p}`, verified: false });
        }
        await ingest(tx, { connectionId, ingestRunId, fragments, activities: [] });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      const rows = await tx.select({ id: schema.identities.id }).from(schema.identities);
      return rows.map((r) => r.id);
    });
    expect(identityIds).toHaveLength(people * 3);

    // Two slots leave spare connections in this four-connection fixture.
    // Batching lets a pg-boss slot process more than one job per poll; NOTIFY
    // lets a single job run without waiting for the next poll.
    expect(pipelineJobs({}).matchIdentity.work).toMatchObject({
      localConcurrency: 2,
      batchSize: 25,
      burstWhenBatchFull: true,
    });
    expect(pipelineJobs({}).matchIdentity.queue).toMatchObject({ notify: true });

    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      posterFor: async () => ({ skip: 'no Slack in this test' }),
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    try {
      // All of them queued before any of them runs, so the workers are
      // contending from the first poll rather than trickling.
      for (const identityId of identityIds) {
        await handles.worker.enqueue(handles.pipeline.matchIdentity, {
          workspaceId: ws,
          identityId,
        });
      }
      const settled = await until(async () => {
        const { rows } = await dbx.superuser.query<{
          state: string;
          retry_count: number;
          identity_id: string;
          busy_deferrals: number;
        }>(
          `select state, retry_count, data->>'identityId' as identity_id,
                  coalesce((data->>'busyDeferrals')::integer, 0) as busy_deferrals
             from pgboss.job
             where name = 'match.identity' and data->>'workspaceId' = $1`,
          [ws],
        );
        // Contention completes the originals and enqueues replacements, so an
        // identity can have several rows. Wait for every continuation as well.
        if (rows.some((r) => ['created', 'active', 'retry'].includes(r.state))) return undefined;
        const completed = new Set(
          rows.filter((r) => r.state === 'completed').map((r) => r.identity_id),
        );
        return identityIds.every((id) => completed.has(id)) ? rows : undefined;
      }, 120_000);

      // Nothing died waiting: a lock wait that reached the 30 s statement
      // timeout is a `failed` row here, and a job that got its connection back
      // only on the second attempt is a non-zero `retry_count`.
      expect(settled.map((r) => r.state)).toEqual(settled.map(() => 'completed'));
      expect(settled.map((r) => Number(r.retry_count))).toEqual(settled.map(() => 0));
      // Deferrals depend on timing; any marked replacements must also finish.
      for (const row of settled.filter((r) => r.busy_deferrals > 0)) {
        expect(row.state).toBe('completed');
      }

      // …and jobs racing on one workspace produced the graph one job at a time
      // would have: every person's accounts on one member, one member each.
      const rows = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({
            memberId: schema.identities.memberId,
            externalId: schema.identities.externalId,
          })
          .from(schema.identities),
      );
      const byPerson = new Map<string, Set<string>>();
      for (const row of rows) {
        const person = row.externalId.split('-')[1] as string;
        const seen = byPerson.get(person) ?? new Set<string>();
        seen.add(row.memberId);
        byPerson.set(person, seen);
      }
      expect([...byPerson.values()].map((s) => s.size)).toEqual([...byPerson].map(() => 1));
      expect(new Set(rows.map((r) => r.memberId)).size).toBe(people);
    } finally {
      await handles.worker.stop();
    }
  }, 240_000);
});
