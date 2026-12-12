/**
 * Two workers, one card — and a worker being shut down mid-post.
 *
 * Both are properties of the *fleet* rather than of any function, so both are
 * driven through real `boss.work` loops on a real Postgres rather than by
 * calling `deliver` twice. The claim being a compare-and-swap is asserted
 * directly in `packages/engine/test/routing.test.ts`; what is asserted here is
 * that two processes polling the same queue cannot between them put two
 * messages in somebody's Slack, and that a stop does not orphan a message that
 * has already been posted.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { MessagePost, MessagePoster, MessageRef } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createRoutingRule, createTag, evaluateActivity } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  MIGRATOR,
  MIGRATOR_PASSWORD,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { buildWorker, createRelabelRouter, relabelAfterChange } from '../src/worker.js';

const hasDb = databaseUrl() !== null;
const BIN = join(import.meta.dirname, '..', 'dist', 'bin.js');

/** A Slack that takes its time, so a second claimant would overlap the first. */
class SlowSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  readonly updates: { ref: MessageRef; post: MessagePost }[] = [];
  started = 0;
  constructor(private readonly delayMs: number) {}
  async post(post: MessagePost) {
    this.started += 1;
    await new Promise((r) => setTimeout(r, this.delayMs));
    this.posts.push(post);
    return { channelId: post.channelId, ts: `171000000.0000${this.posts.length}` };
  }
  async update(ref: MessageRef, post: MessagePost) {
    this.updates.push({ ref, post });
  }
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

describe.skipIf(!hasDb)('routing under two workers', () => {
  let dbx: TestDatabase;
  let ws: string;
  let source: string;
  let destination: string;
  let ruleId: string;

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
    const rule = await dbx.db.tenant(ws, (tx) =>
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
    ruleId = rule.id;
  });

  /** One activity, evaluated, so there is a pending delivery to fight over. */
  const pendingDelivery = async (): Promise<string> => {
    const activityId = await dbx.db.tenant(ws, async (tx) => {
      const [member] = await tx
        .insert(schema.members)
        .values({})
        .returning({ id: schema.members.id });
      if (member === undefined) throw new Error('no member');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId: source,
          sourceKind: 'github',
          externalId: `gh-${Math.random()}`,
          memberId: member.id,
        })
        .returning({ id: schema.identities.id });
      if (identity === undefined) throw new Error('no identity');
      const [row] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: source,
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
    const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
    const created = result.created[0];
    if (created === undefined) throw new Error('no delivery');
    return created.deliveryId;
  };

  const deliveryRow = async (id: string) =>
    (
      await dbx.db.tenant(ws, (tx) =>
        tx
          .select({
            status: schema.deliveries.status,
            attempts: schema.deliveries.attempts,
            error: schema.deliveries.error,
            ts: schema.deliveries.slackTs,
          })
          .from(schema.deliveries)
          .where(eq(schema.deliveries.id, id)),
      )
    )[0];

  it('gives one card to two workers polling the same queue, and posts it once', async () => {
    /*
     * The delivery is enqueued twice on purpose. That is what pg-boss does to
     * itself when a job outlives `expireInSeconds` and is retried while the
     * first attempt is still in flight, and it is what two ingests of the same
     * page would do if the unique constraint were not there. The unique
     * constraint stops a second delivery *row* and says nothing at all about a
     * second *message*; the claim does that — and only because it takes a lease
     * that lasts as long as the post. Compare-and-swap alone could let a second
     * worker post the same card while the first Slack call is still running.
     */
    const slack = new SlowSlack(400);
    const workers = [1, 2].map(() =>
      buildWorker({
        db: dbx.db,
        connectionString: dbx.url,
        work: true,
        posterFor: async () => ({ poster: slack }),
        pollingIntervalSeconds: 0.5,
      }),
    );
    const deliveryId = await pendingDelivery();
    try {
      for (const w of workers) await w.worker.start();
      await workers[0]?.worker.enqueue(workers[0].jobs.deliver, { workspaceId: ws, deliveryId });
      await workers[1]?.worker.enqueue(workers[1].jobs.deliver, { workspaceId: ws, deliveryId });
      await until(async () =>
        (await deliveryRow(deliveryId))?.status === 'sent' ? true : undefined,
      );
      // Both jobs have to have been worked before this means anything.
      await until(async () => {
        const { rows } = await dbx.superuser.query<{ n: string }>(
          `select count(*) as n from pgboss.job
           where name = 'route.deliver' and state in ('created', 'retry', 'active')`,
        );
        return rows[0]?.n === '0' ? true : undefined;
      });
      expect(slack.posts).toHaveLength(1);
      expect(slack.started).toBe(1);
      expect((await deliveryRow(deliveryId))?.attempts).toBe(1);
    } finally {
      for (const w of workers) await w.worker.stop();
    }
  }, 90_000);

  it('links the member from OCMGR_PUBLIC_URL when `ocmgr worker` is given no flag (L2)', async () => {
    // A worker started with its public URL only in the environment must still
    // include member links in its cards.
    const slack = new SlowSlack(0);
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: false,
      env: { ...process.env, OCMGR_PUBLIC_URL: 'https://ocmgr.example' },
      posterFor: async () => ({ poster: slack }),
    });
    const deliveryId = await pendingDelivery();
    await handles.jobs.deliver.run({ workspaceId: ws, deliveryId }, {
      db: dbx.db,
      now: () => new Date(),
      log: () => {},
      jobId: 'l2',
      enqueue: async () => null,
    } as never);
    expect(slack.posts).toHaveLength(1);
    expect(JSON.stringify(slack.posts[0]?.blocks)).toContain('https://ocmgr.example/members/');
  }, 90_000);

  it('does not post a delivery whose rule was archived while it sat in the queue', async () => {
    const slack = new SlowSlack(0);
    const deliveryId = await pendingDelivery();
    // Between the evaluation and the worker: somebody switches the rule off.
    await dbx.db.tenant(ws, (tx) =>
      tx
        .update(schema.routingRules)
        .set({ enabled: false })
        .where(eq(schema.routingRules.id, ruleId)),
    );
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      posterFor: async () => ({ poster: slack }),
      pollingIntervalSeconds: 0.5,
    });
    try {
      await handles.worker.start();
      await handles.worker.enqueue(handles.jobs.deliver, { workspaceId: ws, deliveryId });
      const row = await until(async () => {
        const r = await deliveryRow(deliveryId);
        return r?.status === 'skipped' ? r : undefined;
      });
      expect(row.error).toContain('switched off');
      // And the skip did not cost an attempt: it is an answer, not a failure.
      expect(row.attempts).toBe(0);
      expect(slack.posts).toHaveLength(0);
    } finally {
      await handles.worker.stop();
    }
  }, 90_000);

  it('drains a post that is already in flight rather than orphaning it', async () => {
    /*
     * The exactly-once window is between `chat.postMessage` returning and the
     * row saying so. A worker killed inside it re-posts on retry, which is why
     * the compose file gives the container 45 seconds and why `stop` is
     * graceful: pg-boss waits for the handler, the handler writes `sent`, and
     * the window closes before the process goes.
     */
    const slack = new SlowSlack(2000);
    const deliveryId = await pendingDelivery();
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      posterFor: async () => ({ poster: slack }),
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    await handles.worker.enqueue(handles.jobs.deliver, { workspaceId: ws, deliveryId });
    // Stop the moment Slack has been called and has not yet answered.
    await until(async () => (slack.started === 1 ? true : undefined));
    expect((await deliveryRow(deliveryId))?.status).toBe('pending');
    await handles.worker.stop();
    const row = await deliveryRow(deliveryId);
    expect(row?.status).toBe('sent');
    expect(row?.ts).toBeTruthy();
    expect(slack.posts).toHaveLength(1);
  }, 90_000);

  it('edits the card already in the channel when a merge changes who it is about', async () => {
    /*
     * A merge, unmerge or split asks for cards posted about those people in
     * the last month to be re-rendered. Only people with a card need a job;
     * otherwise bulk matching would flood the queue with empty work.
     */
    const slack = new SlowSlack(0);
    const deliveryId = await pendingDelivery();
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      posterFor: async () => ({ poster: slack }),
      pollingIntervalSeconds: 0.5,
    });
    try {
      await handles.worker.start();
      await handles.worker.enqueue(handles.jobs.deliver, { workspaceId: ws, deliveryId });
      await until(async () =>
        (await deliveryRow(deliveryId))?.status === 'sent' ? true : undefined,
      );
      const memberId = (
        await dbx.db.tenant(ws, (tx) =>
          tx.select({ memberId: schema.identities.memberId }).from(schema.identities).limit(1),
        )
      )[0]?.memberId as string;

      // Somebody who has no card at all costs nothing: the router asks the
      // database before it asks the queue, which is what keeps a `match --all`
      // from enqueuing ten thousand jobs that each find nothing.
      const none = await relabelAfterChange({
        db: dbx.db,
        connectionString: dbx.url,
        workspaceId: ws,
        memberIds: ['00000000-0000-4000-8000-000000000123'],
      });
      expect(none).toBe(0);

      const enqueued = await relabelAfterChange({
        db: dbx.db,
        connectionString: dbx.url,
        workspaceId: ws,
        memberIds: [memberId],
      });
      expect(enqueued).toBe(1);
      const edit = await until(async () =>
        slack.updates.length > 0 ? slack.updates[0] : undefined,
      );
      expect(edit.ref.channelId).toBe('C0SUPPORT');
      expect(edit.ref.ts).toBe((await deliveryRow(deliveryId))?.ts);
    } finally {
      await handles.worker.stop();
    }
  }, 90_000);

  it('opens no queue for a tag write unless a live rule routes on activity tags, then shares one handle', async () => {
    /*
     * ADR 0037. Only a rule with `activity_tags` can change its answer after
     * a tag write. Other rules must not cause queue setup for every row of
     * a bulk tag operation or every request in `serve`.
     */
    const warnings: string[] = [];
    const unreachable = createRelabelRouter({
      db: dbx.db,
      // Nothing listens here: touching the queue at all would warn.
      connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none',
      warn: (m) => warnings.push(m),
    });
    await unreachable.activityTagged(ws, '00000000-0000-4000-8000-000000000001');
    await unreachable.close();
    expect(unreachable.enqueued).toBe(0);
    expect(warnings).toEqual([]);

    await dbx.db.tenant(ws, (tx) => createTag(tx, { name: 'docs-gap' }));
    await dbx.db.tenant(ws, (tx) =>
      createRoutingRule(tx, {
        name: 'docs gap',
        source: 'github',
        filter: { activity_tags: ['docs-gap'] },
        destinationConnectionId: destination,
        destinationChannelId: 'C0DOCS',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          joinChannels: false,
        }),
      }),
    );
    const router = createRelabelRouter({
      db: dbx.db,
      connectionString: dbx.url,
      warn: (m) => warnings.push(m),
    });
    try {
      await Promise.all([
        router.activityTagged(ws, '00000000-0000-4000-8000-000000000002'),
        router.activityTagged(ws, '00000000-0000-4000-8000-000000000003'),
      ]);
      expect(warnings).toEqual([]);
      expect(router.enqueued).toBe(2);
      const tagged = await dbx.superuser.query<{
        data: { activityTagged?: boolean };
        singleton_key: string;
      }>(
        "select data, singleton_key from pgboss.job where name = 'route.evaluate' and data->>'activityId' in ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003')",
      );
      expect(tagged.rows).toHaveLength(2);
      expect(
        tagged.rows.every(
          (row) => row.data.activityTagged === true && row.singleton_key.startsWith('tag:'),
        ),
      ).toBe(true);
    } finally {
      await router.close();
    }
  }, 90_000);

  it('edits the card when `ocmgr members merge` says two members are one person', async () => {
    /*
     * The manual merge (ADR 0036) relabels over REST and MCP; at a terminal it
     * has to ask for it the way `review decide` does, or a card keeps naming an
     * account the graph has just been told is somebody already known.
     */
    const slack = new SlowSlack(0);
    const deliveryId = await pendingDelivery();
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      posterFor: async () => ({ poster: slack }),
      pollingIntervalSeconds: 0.5,
    });
    try {
      await handles.worker.start();
      await handles.worker.enqueue(handles.jobs.deliver, { workspaceId: ws, deliveryId });
      await until(async () =>
        (await deliveryRow(deliveryId))?.status === 'sent' ? true : undefined,
      );
      const [carded, other] = await dbx.db.tenant(ws, async (tx) => {
        const [first] = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .limit(1);
        const [member] = await tx
          .insert(schema.members)
          .values({})
          .returning({ id: schema.members.id });
        if (first === undefined || member === undefined) throw new Error('no members');
        await tx.insert(schema.identities).values({
          connectionId: source,
          sourceKind: 'github',
          externalId: `gh-other-${Math.random()}`,
          memberId: member.id,
        });
        return [first.memberId, member.id];
      });
      const url = new URL(dbx.url);
      url.username = MIGRATOR;
      url.password = MIGRATOR_PASSWORD;
      const exit = await new Promise<{ code: number | null; err: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [BIN, 'members', 'merge', carded, other, '--reason', 'one person', '--json'],
          {
            env: { ...process.env, DATABASE_URL: url.toString(), OCMGR_WORKSPACE: ws },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let err = '';
        child.stderr.on('data', (b: Buffer) => {
          err += b.toString();
        });
        child.on('exit', (code) => resolve({ code, err }));
      });
      expect(exit.code, exit.err).toBe(0);
      const edit = await until(async () =>
        slack.updates.length > 0 ? slack.updates[0] : undefined,
      );
      expect(edit.ref.ts).toBe((await deliveryRow(deliveryId))?.ts);
    } finally {
      await handles.worker.stop();
    }
  }, 90_000);

  it('shuts the `ocmgr worker` process down on SIGTERM, without an error', async () => {
    // The other half of the drain: that a signal reaches `worker.stop()` at
    // all. A container stop is a SIGTERM, and a worker that ignored it would be
    // SIGKILLed 45 seconds later — inside the window the test above closes.
    const url = new URL(dbx.url);
    url.username = MIGRATOR;
    url.password = MIGRATOR_PASSWORD;
    const child = spawn(process.execPath, [BIN, 'worker'], {
      env: { ...process.env, DATABASE_URL: url.toString(), OCMGR_WORKSPACE: ws },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (b: Buffer) => {
      err += b.toString();
    });
    const exited = new Promise<number | null>((resolve) =>
      child.on('exit', (code) => resolve(code)),
    );
    await until(async () => (err.includes('worker: running') ? true : undefined));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(err).toContain('SIGTERM: shutting down');
  }, 120_000);
});
