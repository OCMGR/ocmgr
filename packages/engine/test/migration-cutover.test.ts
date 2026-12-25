import type { ActivityEvent, MessagePost, MessagePoster } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { MigrationCutoverInput, migrationCutover } from '../src/migration/cutover.js';
import { startMigration } from '../src/migration/state.js';
import { type MigrationPage, MigrationRecord } from '../src/migration/types.js';
import { commitMigrationPage, migrationReport, runMigrationStep } from '../src/migration/worker.js';
import { createRoutingRule, deliver, evaluateActivity } from '../src/routing.js';
import { unmergeLink } from '../src/unmerge.js';

const extractedAt = '2026-09-11T10:00:00.000Z';
const page = (records: MigrationRecord[]): MigrationPage => ({
  records,
  nextCursor: null,
  total: records.length,
  rejected: 0,
  warnings: [],
});
describe.skipIf(databaseUrl() === null)('Migration cutover', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'csv');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'commonroom', sourceWorkspace: 'room' } })
        .where(eq(schema.connections.id, connectionId));
      const run = await startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [
          { dataset: 'contacts', transport: 'bundle' },
          { dataset: 'activities', transport: 'bundle' },
        ],
      });
      const native = await seedConnection(tx, 'discourse'),
        slack = await seedConnection(tx, 'slack');
      const since = new Date(Date.now() - 60000);
      for (const id of [native, slack])
        await tx
          .update(schema.connections)
          .set({ createdAt: since, lastVerifyAt: new Date(), lastVerifyOk: true })
          .where(eq(schema.connections.id, id));
      const rule = await createRoutingRule(tx, {
        name: 'Forum support',
        source: 'discourse',
        eventTypes: ['post_created'],
        filter: { category_ids: ['7'] },
        destinationConnectionId: slack,
        destinationChannelId: 'C0SUPPORT',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          joinChannels: false,
        }),
        now: since,
      });
      return { ws, connectionId, run, native, slack, ruleId: rule.id };
    });
  }
  it('imports, repairs, resumes, and delivers one live event without historical alerts', async () => {
    const { ws, connectionId, run, native, slack, ruleId } = await setup();
    const contact = MigrationRecord.parse({
      version: 1,
      dataset: 'contacts',
      id: 'c_1',
      extractedAt,
      name: 'Two people',
      accounts: [
        { provider: 'github', id: '1', url: 'https://github.com/one' },
        { provider: 'discourse', id: '2', url: 'https://forum.test/u/two' },
      ],
    });
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact]),
      }),
    );
    const [link] = await t.db.tenant(ws, (tx) => tx.select().from(schema.links));
    if (!link) throw new Error('No import link');
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, link.id, {
        by: { type: 'user' },
        reason: 'Common Room merged different people',
      }),
    );
    const afterRepair = await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents));
    // The last historical instant and first live event are in the same millisecond.
    const tick = new Date(Date.now() - 10000).toISOString().slice(0, -1);
    const boundary = `${tick}0009Z`;
    const firstLive = `${tick}001Z`;
    const historical = MigrationRecord.parse({
      version: 1,
      dataset: 'activities',
      id: 'a_1',
      contactId: 'c_1',
      extractedAt,
      occurredAt: boundary,
      activityType: 'post_created',
      provider: 'discourse',
    });
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([historical]),
      }),
    );
    await runMigrationStep(t.db, ws, run.id);
    const retry = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      }),
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: retry.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact]),
      }),
    );
    await runMigrationStep(t.db, ws, retry.id);
    expect(
      await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.links)
          .where(
            and(
              eq(schema.links.aIdentityId, link.aIdentityId),
              eq(schema.links.bIdentityId, link.bIdentityId),
              isNull(schema.links.removedAt),
            ),
          ),
      ),
    ).toHaveLength(0);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents))).toHaveLength(
      afterRepair.length,
    );
    const plan = {
      sources: [{ connectionId: native, service: 'discourse', liveAfter: boundary }],
      workflows: [
        {
          name: 'Forum category 7 to support',
          sourceConnectionId: native,
          ruleId,
          eventType: 'post_created',
          categoryId: '7',
          destinationChannelId: 'C0SUPPORT',
        },
      ],
    };
    const cutover = (
      action: 'prepare' | 'verify' | 'complete',
      extra: Record<string, unknown> = {},
    ) =>
      t.db.tenant(ws, (tx) =>
        migrationCutover(tx, MigrationCutoverInput.parse({ id: run.id, action, ...extra })),
      );
    const prepared = await cutover('prepare', { plan });
    expect(prepared.live.workflows[0]?.verified).toBe(false);
    await expect(
      cutover('complete', {
        acceptedGaps: prepared.blockers.map((gap) => ({
          gap,
          reason: 'Customer accepts missing optional archive.',
        })),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const ingestRun = await t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx
            .insert(schema.ingestRuns)
            .values({ connectionId: native, kind: 'backfill' })
            .returning()
        )[0],
    );
    if (!ingestRun) throw new Error('missing run');
    const event = (id: string, when: string, category = 7): ActivityEvent => ({
      source: 'discourse',
      connectionId: native,
      ingestRunId: ingestRun.id,
      externalId: id,
      identityExternalId: 'native-two',
      type: 'post_created',
      occurredAt: when,
      ref: `https://forum.test/t/1/${id}`,
      payload: { category_id: category },
    });
    const now = new Date().toISOString();
    const result = await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId: native,
        ingestRunId: ingestRun.id,
        fragments: [],
        activities: [
          event('old', boundary),
          event('new', firstLive),
          event('wrong-category', now, 9),
        ],
      }),
    );
    expect(result.activityEvents).toBe(2);
    expect(result.activityEventsSkipped).toBe(1);
    const posts: MessagePost[] = [];
    const poster: MessagePoster = {
      post: async (post) => {
        posts.push(post);
        return { channelId: post.channelId, ts: '123.456' };
      },
      update: async () => {},
      openDirectMessage: async () => 'D1',
    };
    for (const id of result.activityEventIds) {
      const evaluated = await t.db.tenant(ws, (tx) => evaluateActivity(tx, id));
      for (const d of evaluated.created)
        expect(
          (await deliver(t.db, ws, d.deliveryId, { connectionId: slack, poster })).status,
        ).toBe('sent');
    }
    expect(posts).toHaveLength(1);
    expect(posts[0]?.channelId).toBe('C0SUPPORT');
    const checked = await cutover('verify');
    expect(checked.live.blockers).toEqual([]);
    expect(checked.coverage[0]).toMatchObject({
      provider: 'discourse',
      records: 1,
      withoutNativeIds: 1,
    });
    await expect(cutover('complete')).rejects.toMatchObject({ code: 'CONFLICT' });
    const complete = await cutover('complete', {
      acceptedGaps: checked.blockers.map((gap) => ({
        gap,
        reason: 'Customer accepts the explicitly reported migration limitation.',
      })),
    });
    expect(complete.status).toBe('completed');
    expect((complete.cutover.overlap as Record<string, unknown>).boundarySkipped).toBe(1);
    const again = await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId: native,
        ingestRunId: ingestRun.id,
        fragments: [],
        activities: [event('old', boundary), event('new', firstLive)],
      }),
    );
    expect(again.activityEvents).toBe(0);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastVerifyOk: false })
        .where(eq(schema.connections.id, slack)),
    );
    expect((await cutover('verify')).live.blockers.length).toBeGreaterThan(0);
  });
  it('deduplicates confirmed upstream IDs only when their source URL also matches', async () => {
    const { ws, run, native } = await setup();
    const boundary = new Date(Date.now() - 10000).toISOString(),
      now = new Date().toISOString();
    const contact = MigrationRecord.parse({
      version: 1,
      dataset: 'contacts',
      id: 'c_1',
      name: 'Ada',
      extractedAt,
    });
    const historical = MigrationRecord.parse({
      version: 1,
      dataset: 'activities',
      id: 'a_1',
      contactId: 'c_1',
      occurredAt: now,
      extractedAt,
      activityType: 'post_created',
      provider: 'Discourse',
      sourceEventId: '8',
      url: 'https://forum.test/posts/8',
    });
    await t.db.tenant(ws, async (tx) => {
      await commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact]),
      });
      await commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([
          historical,
          {
            ...historical,
            id: 'unresolved',
            contactId: 'missing',
            sourceEventId: '9',
            url: 'https://forum.test/posts/9',
          },
        ]),
      });
    });
    await runMigrationStep(t.db, ws, run.id);
    await t.db.tenant(ws, (tx) =>
      migrationCutover(
        tx,
        MigrationCutoverInput.parse({
          id: run.id,
          action: 'prepare',
          plan: {
            sources: [
              {
                connectionId: native,
                service: 'Discourse',
                liveAfter: boundary,
                nativeIdPrefix: 'post:',
              },
            ],
            workflows: [],
            noRoutingRequiredReason: 'Customer uses downstream analytics only.',
          },
        }),
      ),
    );
    await t.db.tenant(ws, async (tx) => {
      const [nativeRun] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId: native, kind: 'backfill' })
        .returning();
      if (!nativeRun) throw new Error('missing native run');
      const event: ActivityEvent = {
        connectionId: native,
        ingestRunId: nativeRun.id,
        source: 'discourse',
        externalId: 'post:8',
        identityExternalId: 'person',
        type: 'post_created',
        occurredAt: now,
        ref: 'https://forum.test/posts/8',
        payload: {},
      };
      const first = await ingest(tx, {
        connectionId: native,
        ingestRunId: nativeRun.id,
        fragments: [],
        activities: [event, { ...event, externalId: 'post:9', ref: 'https://forum.test/posts/9' }],
      });
      // An unresolved source snapshot is not an imported activity to deduplicate.
      expect(first.activityEvents).toBe(1);
      expect(first.activityEventsSkipped).toBe(1);
      const second = await ingest(tx, {
        connectionId: native,
        ingestRunId: nativeRun.id,
        fragments: [],
        activities: [{ ...event, ref: 'https://different-forum.test/posts/8' }],
      });
      expect(second.activityEvents).toBe(1);
    });
  });
  it('rejects foreign, future and changed boundaries and requires a routing decision', async () => {
    const { ws, run, native } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([]),
      });
      await commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([]),
      });
    });
    await runMigrationStep(t.db, ws, run.id);
    // Completing a cutover nobody prepared is a CONFLICT naming the step that
    // is missing, not a Zod USAGE about a field the caller never sends.
    await expect(
      t.db.tenant(ws, (tx) =>
        migrationCutover(tx, MigrationCutoverInput.parse({ id: run.id, action: 'complete' })),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const plan = {
      sources: [{ connectionId: native, service: 'discourse', liveAfter: extractedAt }],
      workflows: [],
      noRoutingRequiredReason: 'This customer only exports data.',
    };
    await t.db.tenant(ws, (tx) =>
      migrationCutover(tx, MigrationCutoverInput.parse({ id: run.id, action: 'prepare', plan })),
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        migrationCutover(
          tx,
          MigrationCutoverInput.parse({
            id: run.id,
            action: 'prepare',
            plan: {
              ...plan,
              sources: [{ ...plan.sources[0], liveAfter: '2025-01-01T00:00:00.000Z' }],
            },
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const other = await seedWorkspace(t.system);
    await expect(t.db.tenant(other, (tx) => migrationReport(tx, run.id))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(
      MigrationCutoverInput.safeParse({
        id: run.id,
        action: 'prepare',
        plan: { ...plan, noRoutingRequiredReason: undefined },
      }).success,
    ).toBe(false);
  });
});
