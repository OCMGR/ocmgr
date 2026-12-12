/**
 * An `events.publish` job that claims its event and dead-letters before the
 * first attempt leaves the row owned and unattempted, and the sweep skips
 * owned rows. So the sweep releases rows whose owner has not claimed them for well past the retry window, and
 * leaves live owners, attempted rows and published rows alone.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { eventsJobs } from '../src/jobs.js';
import {
  claimAutomaticPublish,
  markAttempted,
  PUBLISH_OWNER_STALE_MINUTES,
  pendingEventWorkspaces,
  reclaimStalePublishOwnersAcrossWorkspaces,
  recordEvents,
  staleUnattemptedOwner,
} from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import type { EventsPublishBatchPayload } from '../src/publish-batch.js';
import { seedDeliveryWorkspace } from './workspace.js';

describe.skipIf(databaseUrl() === null)('reclaiming a dead publication owner', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  const merged = () => ({
    topic: 'member.merged',
    data: { member_id: randomUUID(), merged_member_ids: [randomUUID()], method: 'review' },
  });
  const row = (ws: string, id: string) =>
    t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx
            .select()
            .from(schema.outboundEventRead)
            .where(eq(schema.outboundEventRead.id, id))
        )[0],
    );
  const claimedAgo = (id: string, minutes: number) =>
    t.superuser.query(
      `update outbound_publications set publish_claimed_at = now() - make_interval(mins => $2) where id = $1`,
      [id, minutes],
    );

  it('releases an owned, never-attempted row once its owner is long silent, and the sweep republishes it', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const [dead, live, attempted] = await t.db.tenant(ws, (tx) =>
      recordEvents(tx, [merged(), merged(), merged()]),
    );
    if (!dead || !live || !attempted) throw new Error('missing events');
    const deadOwner = randomUUID();
    for (const e of [dead, live, attempted]) {
      expect(
        await t.db.tenant(ws, (tx) => claimAutomaticPublish(tx, e.id, deadOwner)),
      ).toBeDefined();
    }
    // Every claim is stamped; an attempt by its owner leaves the row to pg-boss.
    expect((await row(ws, dead.id))?.publishClaimedAt).not.toBeNull();
    await t.db.tenant(ws, (tx) => markAttempted(tx, attempted.id, deadOwner));
    await claimedAgo(dead.id, PUBLISH_OWNER_STALE_MINUTES + 5);
    await claimedAgo(attempted.id, PUBLISH_OWNER_STALE_MINUTES + 5);
    await claimedAgo(live.id, PUBLISH_OWNER_STALE_MINUTES - 30);

    const publish = vi.fn(async (_e: { id: string }) => {});
    const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
    const sent: EventsPublishBatchPayload[] = [];
    const jobs = eventsJobs({
      client: () => client,
      pending: () => t.db.eventSweep((tx) => pendingEventWorkspaces(tx)),
      reclaim: () => reclaimStalePublishOwnersAcrossWorkspaces(t.db),
    });
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: 'events.sweep',
      now: () => new Date(),
      log: () => {},
      enqueue: async (_job, payload) => {
        sent.push(payload as EventsPublishBatchPayload);
        return randomUUID();
      },
    };
    await jobs.sweep.run({}, ctx);
    expect(sent.filter((p) => p.workspaceId === ws)).toEqual([
      { workspaceId: ws, lane: 0 },
      { workspaceId: ws, lane: 1 },
    ]);
    expect(await row(ws, dead.id)).toMatchObject({ publishJobId: null, attempts: 0 });
    expect(await row(ws, live.id)).toMatchObject({ publishJobId: deadOwner, attempts: 0 });
    expect(await row(ws, attempted.id)).toMatchObject({ publishJobId: null, attempts: 1 });

    const [queued] = sent;
    await jobs.publishDrain.run(jobs.publishDrain.schema.parse(queued), {
      ...ctx,
      jobId: randomUUID(),
    });
    expect(publish.mock.calls.map(([e]) => e.id)).toEqual([dead.id]);
    expect(await row(ws, dead.id)).toMatchObject({
      attempts: 1,
      publishJobId: null,
      publishClaimedAt: null,
    });
    expect((await row(ws, dead.id))?.publishedAt).not.toBeNull();
    // The dead owner's late retry claims nothing.
    expect(await t.db.tenant(ws, (tx) => claimAutomaticPublish(tx, dead.id, deadOwner))).toBe(
      undefined,
    );
    expect(await reclaimStalePublishOwnersAcrossWorkspaces(t.db)).toBe(0);
  });

  it('a pre-migration claim with no timestamp is aged by when the row was recorded', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const [old, recent] = await t.db.tenant(ws, (tx) => recordEvents(tx, [merged(), merged()]));
    if (!old || !recent) throw new Error('missing events');
    await t.superuser.query(
      `update outbound_publications set publish_job_id = $2, publish_claimed_at = null,
         created_at = case when id = $1 then now() - interval '1 day' else created_at end
       where id = any($3::uuid[])`,
      [old.id, randomUUID(), [old.id, recent.id]],
    );
    expect(await reclaimStalePublishOwnersAcrossWorkspaces(t.db)).toBe(1);
    expect(await row(ws, old.id)).toMatchObject({ publishJobId: null });
    expect((await row(ws, recent.id))?.publishJobId).not.toBeNull();
  });

  it('finds stale owners through a partial index over unfinished events', async () => {
    // Either index excludes published history. The owner index also excludes
    // unclaimed rows; the planner chooses between them as the backlog changes.
    const plan = await t.db.sweeper(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const query = tx
        .selectDistinct({ workspaceId: schema.outboundPublications.workspaceId })
        .from(schema.outboundPublications)
        .where(staleUnattemptedOwner);
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${query}`);
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(/outbound_publications_(?:pending|publish_owner)_idx/);
  });
});
