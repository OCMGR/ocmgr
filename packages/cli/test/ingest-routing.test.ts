/**
 * Ingested activity → `route.evaluate`.
 *
 * `runBackfill` reports the activity ids a page inserts; `createIngestRouter`
 * turns them into jobs. Without that connection, rules and delivery workers
 * could pass their own tests while no ingested activity reaches them.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { createRoutingRule } from '@ocmgr/engine';
import { canaryJob, createWorker, Heartbeat, type JobDefinition } from '@ocmgr/jobs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createIngestRouter } from '../src/worker.js';

const hasDb = databaseUrl() !== null;

describe.skipIf(!hasDb)('ingest → route.evaluate', () => {
  let dbx: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    dbx = await freshDatabase();
  }, 180_000);

  afterAll(async () => {
    await dbx?.close();
  });

  beforeEach(async () => {
    ws = await seedWorkspace(dbx.system);
  });

  /** One activity row, as a connector's page would have written it. */
  const seedActivity = async (connectionId: string): Promise<string> =>
    dbx.db.tenant(ws, async (tx) => {
      const [member] = await tx
        .insert(schema.members)
        .values({})
        .returning({ id: schema.members.id });
      if (member === undefined) throw new Error('no member');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId,
          sourceKind: 'github',
          externalId: `gh-${Math.random()}`,
          memberId: member.id,
        })
        .returning({ id: schema.identities.id });
      if (identity === undefined) throw new Error('no identity');
      const [row] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId,
          externalId: `issue-${Math.random()}`,
          identityId: identity.id,
          type: 'issue_opened',
          occurredAt: new Date(),
          payload: { repo: 'acme/widgets', title: 'Crash on startup' },
        })
        .returning({ id: schema.activityEvents.id });
      if (row === undefined) throw new Error('no activity');
      return row.id;
    });

  const liveRule = async (): Promise<void> => {
    const destination = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    await dbx.db.tenant(ws, (tx) =>
      createRoutingRule(tx, {
        name: 'issues',
        source: 'github',
        destinationConnectionId: destination,
        destinationChannelId: 'C0SUPPORT',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          joinChannels: false,
        }),
      }),
    );
  };

  const queuedEvaluations = async (): Promise<number> => {
    const { rows } = await dbx.superuser.query<{ n: string }>(
      `select count(*) as n from pgboss.job where name = 'route.evaluate'`,
    );
    return Number(rows[0]?.n ?? 0);
  };

  it('enqueues one evaluation per newly ingested activity row', async () => {
    await liveRule();
    const connectionId = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const first = await seedActivity(connectionId);
    const second = await seedActivity(connectionId);

    const router = createIngestRouter({
      db: dbx.db,
      connectionString: dbx.url,
      workspaceId: ws,
    });
    try {
      await router.onActivityEvents([first, second]);
      expect(router.enqueued).toBe(2);
      expect(await queuedEvaluations()).toBe(2);
    } finally {
      await router.close();
    }
  });

  it('enqueues and replays 500-item activity and identity pages through the real batch handle', async () => {
    const heartbeatJob = canaryJob(new Heartbeat());
    const supervisor = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [heartbeatJob as JobDefinition<never>],
      work: false,
    });
    await supervisor.start();
    const canary = await supervisor.enqueue(heartbeatJob, {});
    await dbx.pool.query("update pgboss.job set state='completed',completed_on=now() where id=$1", [
      canary,
    ]);
    await supervisor.stop();
    const warnings: string[] = [];
    const router = createIngestRouter({
      db: dbx.db,
      connectionString: dbx.url,
      workspaceId: ws,
      ops: dbx.pool,
      warn: (message) => warnings.push(message),
    });
    const activity = Array.from({ length: 500 }, () => randomUUID());
    const identities = Array.from({ length: 500 }, () => randomUUID());
    try {
      await router.onActivityEvents(activity, true);
      await router.onIdentities(identities);
      await router.onActivityEvents(activity, true);
      await router.onIdentities(identities);
      expect(router.enqueued).toBe(2000); // Existing report counts acknowledged attempts, including replays.
      expect(warnings).toEqual([]);
      const rows = (
        await dbx.pool.query(
          `select name,data,singleton_key from pgboss.job
        where data->>'workspaceId'=$1 order by singleton_key`,
          [ws],
        )
      ).rows;
      const evaluations = rows.filter((row) => row.name === 'route.evaluate');
      const matches = rows.filter((row) => row.name === 'match.identity');
      expect(evaluations).toHaveLength(500);
      expect(matches).toHaveLength(500);
      // A native batch gives each page one transaction timestamp. A fallback
      // through 500 separate sends would produce distinct creation times.
      expect(
        (
          await dbx.pool.query(
            `select name,count(distinct created_on)::int n
        from pgboss.job where data->>'workspaceId'=$1 group by name order by name`,
            [ws],
          )
        ).rows,
      ).toEqual([
        { name: 'match.identity', n: 1 },
        { name: 'route.evaluate', n: 1 },
      ]);
      expect(evaluations.every((row) => row.data.toneWritten === true)).toBe(true);
      expect(new Set(evaluations.map((row) => row.data.activityId))).toEqual(new Set(activity));
      expect(new Set(matches.map((row) => row.singleton_key))).toEqual(
        new Set(identities.map((id) => `${ws}:${id}`)),
      );
    } finally {
      await router.close();
      await dbx.pool.query(
        "update pgboss.job set completed_on=now()-interval '1 day' where id=$1",
        [canary],
      );
    }
  });

  it('costs nothing at all on a workspace with no live rule', async () => {
    /*
     * Ingest is the command run most often and by every test on a fresh
     * install. A connection string that cannot possibly work proves the point:
     * with no rule, pg-boss is never reached, so nothing here can fail — and
     * nothing is warned about either, because nothing went wrong.
     */
    const warnings: string[] = [];
    const router = createIngestRouter({
      db: dbx.db,
      connectionString: 'postgres://nobody@127.0.0.1:1/nothing',
      workspaceId: ws,
      warn: (m) => warnings.push(m),
    });
    await router.onActivityEvents(['00000000-0000-4000-8000-000000000001']);
    await router.close();
    expect(router.enqueued).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('warns and carries on when the queue cannot be reached', async () => {
    /*
     * The rows are committed by the time this runs. Losing a page of ingested
     * activity because Slack routing was misconfigured would be the worse
     * trade, so an unreachable queue is a warning and an ingest that succeeded.
     */
    await liveRule();
    const warnings: string[] = [];
    const router = createIngestRouter({
      db: dbx.db,
      connectionString: 'postgres://nobody@127.0.0.1:1/nothing',
      workspaceId: ws,
      warn: (m) => warnings.push(m),
    });
    await router.onActivityEvents(['00000000-0000-4000-8000-000000000001']);
    // …and it stays inert rather than repeating the same failure per page.
    await router.onActivityEvents(['00000000-0000-4000-8000-000000000002']);
    await router.close();
    expect(router.enqueued).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('nothing was routed');
  });
});
