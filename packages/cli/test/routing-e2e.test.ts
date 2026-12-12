/**
 * The whole arrow, once: `ocmgr ingest` → pg-boss → `chat.postMessage`.
 *
 * Unit tests of separate routing components cannot prove that ingestion
 * reaches delivery. This drives a real Postgres, `runBackfill` ingesting a
 * connector's page, `createIngestRouter` turning its inserted ids into
 * `route.evaluate` jobs, a worker polling the queues, `evaluateActivity`
 * matching a rule, and `route.deliver` reaching a recording poster.
 *
 * The only stand-in is the poster. Everything a Slack outage could break lives
 * behind it, and everything this test is about lives in front of it.
 */
import type {
  BackfillPage,
  Connector,
  ConnectorContext,
  MessagePost,
  MessagePoster,
} from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createRoutingRule, runBackfill } from '@ocmgr/engine';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { buildWorker, createIngestRouter } from '../src/worker.js';

const hasDb = databaseUrl() !== null;

/** A Slack that records what it was asked to post. */
class RecordedSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  private seq = 0;
  async post(post: MessagePost) {
    this.posts.push(post);
    this.seq += 1;
    return { channelId: post.channelId, ts: `171000000.0000${this.seq}` };
  }
  async update() {}
}

/** One page, one identity, one issue — the smallest thing a rule can want. */
function oneIssueConnector(occurredAt: Date): Connector {
  return {
    name: 'fake-github',
    source: 'github',
    setup: { inputs: [], humanSteps: [], verify: { description: 'nothing' } },
    configSchema: z.record(z.string(), z.unknown()),
    cursorSchema: z.unknown(),
    verify: async () => ({ ok: true, message: 'ok', details: {} }),
    discover: async () => [],
    backfill: async (ctx: ConnectorContext): Promise<BackfillPage> => ({
      fragments: [
        {
          source: 'github',
          connectionId: ctx.connectionId,
          externalId: 'gh-42',
          field: 'handle',
          value: 'ada-l',
          verified: false,
          observedAt: new Date(ctx.now()).toISOString(),
          ingestRunId: ctx.ingestRunId ?? 'test',
        },
      ],
      activities: [
        {
          source: 'github',
          connectionId: ctx.connectionId,
          externalId: 'issue-12',
          identityExternalId: 'gh-42',
          type: 'issue_opened',
          occurredAt: occurredAt.toISOString(),
          ref: 'https://github.com/acme/widgets/issues/12',
          payload: { repo: 'acme/widgets', title: 'Crash on startup' },
        },
      ],
      nextCursor: null,
      stats: {},
    }),
  } as unknown as Connector;
}

/** Poll until `check` is true, or give up — the queue is asynchronous by design. */
async function until<T>(check: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the queue');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!hasDb)('ingest → queue → Slack', () => {
  let dbx: TestDatabase;
  let ws: string;
  let source: string;
  let destination: string;

  beforeAll(async () => {
    dbx = await freshDatabase();
  }, 180_000);

  afterAll(async () => {
    await dbx?.close();
  });

  beforeEach(async () => {
    ws = await seedWorkspace(dbx.system);
    source = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    destination = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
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
  });

  it('posts the card an ingest produced, exactly once, and records the ts', async () => {
    const slack = new RecordedSlack();
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      // The worker gets its public URL from the environment when no
      // --public-url is passed; cards must still carry their member links.
      env: { ...process.env, OCMGR_PUBLIC_URL: 'https://cf.example' },
      posterFor: async () => ({ poster: slack }),
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    const router = createIngestRouter({ db: dbx.db, connectionString: dbx.url, workspaceId: ws });
    try {
      // The event happened a moment ago, which is after both anchors: the rule
      // was written above and the connection was made in `beforeEach`.
      const report = await runBackfill(
        dbx.db,
        ws,
        source,
        oneIssueConnector(new Date()),
        {},
        { onActivityEvents: (ids) => router.onActivityEvents(ids) },
      );
      expect(report.activityEvents).toBe(1);
      expect(router.enqueued).toBe(1);

      const delivery = await until(async () => {
        const [row] = await dbx.db.tenant(ws, (tx) =>
          tx
            .select({ status: schema.deliveries.status, ts: schema.deliveries.slackTs })
            .from(schema.deliveries),
        );
        return row?.status === 'sent' ? row : undefined;
      });
      expect(delivery.ts).toBeTruthy();
      expect(slack.posts).toHaveLength(1);
      const post = slack.posts[0];
      expect(post?.channelId).toBe('C0SUPPORT');
      expect(JSON.stringify(post?.blocks)).toContain('Crash on startup');
      expect(JSON.stringify(post?.blocks)).toContain('https://cf.example/members/');

      /*
       * The second ingest is the replayed webhook: the connector hands over the
       * same event, `ingest` skips the row it already has, no id is reported,
       * nothing is enqueued and Slack hears nothing further.
       */
      const again = await runBackfill(
        dbx.db,
        ws,
        source,
        oneIssueConnector(new Date()),
        {},
        { cursor: null, onActivityEvents: (ids) => router.onActivityEvents(ids) },
      );
      expect(again.activityEventsSkipped).toBe(1);
      expect(router.enqueued).toBe(1);
      await new Promise((r) => setTimeout(r, 1000));
      expect(slack.posts).toHaveLength(1);
    } finally {
      await router.close();
      await handles.worker.stop();
    }
  }, 90_000);

  it('routes nothing at all once the rule is switched off', async () => {
    const slack = new RecordedSlack();
    await dbx.db.tenant(ws, (tx) => tx.update(schema.routingRules).set({ enabled: false }));
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      posterFor: async () => ({ poster: slack }),
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    const router = createIngestRouter({ db: dbx.db, connectionString: dbx.url, workspaceId: ws });
    try {
      await runBackfill(
        dbx.db,
        ws,
        source,
        oneIssueConnector(new Date()),
        {},
        {
          onActivityEvents: (ids) => router.onActivityEvents(ids),
        },
      );
      // No live rule: the ingest router never even opens a queue connection.
      expect(router.enqueued).toBe(0);
      await new Promise((r) => setTimeout(r, 1000));
      expect(slack.posts).toHaveLength(0);
    } finally {
      await router.close();
      await handles.worker.stop();
    }
  }, 90_000);
});
