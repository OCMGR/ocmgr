import { genericConnector } from '@ocmgr/connector-generic';
import { lockWorkspace, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { processInbound, pushSourceData, recordInbound, replayInbound } from '../src/inbound.js';
import {
  createConnection,
  createRoutingRule,
  evaluateActivity,
  listActivity,
  redactMember,
} from '../src/index.js';
import { splitMemberIdentity } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('manual activity through generic push', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('reuses one Manual connection, refuses message text, ingests, pins the chosen actor, counts and routes once', async () => {
    const ws = await seedWorkspace(t.system);
    const input = { kind: 'generic', name: 'Manual', config: { manual: true } };
    const connections = await Promise.all(
      [0, 1].map(() => t.db.tenant(ws, (tx) => createConnection(tx, input, genericConnector))),
    );
    expect(connections[0]?.id).toBe(connections[1]?.id);
    const connectionId = connections[0]?.id as string;
    const memberId = await t.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      const slack = await seedConnection(tx, 'slack');
      await createRoutingRule(tx, {
        name: 'Talks',
        source: 'generic',
        eventTypes: ['talk'],
        filter: {},
        destinationConnectionId: slack,
        destinationChannelId: 'C123',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      return member.memberId;
    });
    const payload = {
      member_id: memberId,
      id: 'talk-1',
      type: 'talk',
      title: 'Local meetup talk',
      ref: 'https://example.org/talk',
      occurred_at: new Date().toISOString(),
    };
    await expect(
      t.db.tenant(ws, (tx) =>
        pushSourceData(tx, { id: connectionId, payload: { ...payload, text: 'message body' } }),
      ),
    ).rejects.toThrow();
    const receipt = await t.db.tenant(ws, (tx) =>
      pushSourceData(tx, { id: connectionId, payload }, { type: 'user', id: 'manual-author' }),
    );
    expect(
      await t.db.tenant(ws, (tx) => pushSourceData(tx, { id: connectionId, payload })),
    ).toMatchObject({ duplicate: true });
    const replay = await t.db.tenant(ws, (tx) => replayInbound(tx, receipt.inbound_event_id));
    const replayAgain = await t.db.tenant(ws, (tx) => replayInbound(tx, replay.inbound_event_id));
    const effects = await processInbound(t.db, ws, replayAgain.inbound_event_id);
    await processInbound(t.db, ws, receipt.inbound_event_id);
    expect(effects?.activityIds).toHaveLength(1);
    await t.db.tenant(ws, async (tx) => {
      const recorded = await tx
        .select()
        .from(schema.outboundEvents)
        .orderBy(schema.outboundEvents.createdAt, schema.outboundEvents.id);
      expect(recorded.map((e) => e.topic)).toEqual(['identity.created', 'activity.created']);
      const identityEvent = (await tx.select().from(schema.outboundEvents)).find(
        (e) => e.topic === 'identity.created',
      );
      expect(identityEvent?.payload).toMatchObject({
        member_id: memberId,
        source: 'generic',
        connection_id: connectionId,
      });
      expect(await tx.select().from(schema.members)).toHaveLength(1);
      const links = await tx.select().from(schema.links);
      expect(links).toHaveLength(1);
      expect(links[0]).toMatchObject({
        method: 'manual',
        pinned: true,
        createdByType: 'user',
        createdById: 'manual-author',
      });
      expect(
        (await tx.select().from(schema.auditEvents)).filter((e) => e.action === 'member.merged'),
      ).toEqual([]);
      const page = await listActivity(tx, { memberId });
      expect(page.events).toHaveLength(1);
      expect(page.events[0]).toMatchObject({
        title: payload.title,
        type: 'talk',
        source: 'generic',
      });
      const eventId = effects?.activityIds[0] as string;
      expect((await evaluateActivity(tx, eventId)).created).toHaveLength(1);
      expect((await evaluateActivity(tx, eventId)).created).toHaveLength(0);
      expect(await tx.select().from(schema.connections)).toHaveLength(3);
    });
  });
  it('deduplicates before attaching a manual actor from a changed retry payload', async () => {
    const ws = await seedWorkspace(t.system);
    const first = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const payload = {
        member_id: a.memberId,
        id: 'retry-id',
        type: 'talk',
        title: 'Contribution',
        occurred_at: new Date().toISOString(),
      };
      const first = await pushSourceData(tx, { id: 'manual', payload });
      const retry = await pushSourceData(tx, {
        id: 'manual',
        payload: { ...payload, member_id: b.memberId },
      });
      expect(retry).toEqual({ ...first, duplicate: true });
      expect(
        (await tx.select().from(schema.identities)).filter((i) => i.sourceKind === 'generic'),
      ).toEqual([]);
      expect(await tx.select().from(schema.links)).toHaveLength(0);
      expect(await tx.select().from(schema.inboundEvents)).toHaveLength(1);
      return { receipt: first, memberId: a.memberId };
    });
    await processInbound(t.db, ws, first.receipt.inbound_event_id);
    await t.db.tenant(ws, async (tx) => {
      expect(
        (await tx.select().from(schema.identities))
          .filter((i) => i.sourceKind === 'generic')
          .map((i) => i.memberId),
      ).toEqual([first.memberId]);
      expect(await tx.select().from(schema.links)).toHaveLength(1);
    });
  });

  it('accepts pushes to an existing Manual source while the graph fence is busy', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => ({
      person: await seedIdentity(tx, await seedConnection(tx)),
      manual: await createConnection(
        tx,
        { kind: 'generic', name: 'Manual', config: { manual: true } },
        genericConnector,
      ),
    }));
    await t.db.tenant(ws, async (locked) => {
      await lockWorkspace(locked);
      for (const id of ['manual', seeded.manual.id]) {
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`set local lock_timeout = '250ms'`);
          await pushSourceData(tx, {
            id,
            payload: {
              member_id: seeded.person.memberId,
              id,
              type: 'talk',
              title: 'Queued',
              occurred_at: new Date().toISOString(),
            },
          });
          expect(await tx.select().from(schema.links)).toHaveLength(0);
        });
      }
    });
  });

  it('erases a queued contribution with its member, and still drops an unattributed one at processing', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const manual = await createConnection(
        tx,
        { kind: 'generic', name: 'Manual', config: { manual: true } },
        genericConnector,
      );
      const contribution = (id: string) => ({
        member_id: person.memberId,
        id,
        type: 'talk',
        title: 'Queued contribution',
        occurred_at: new Date().toISOString(),
      });
      const receipt = await pushSourceData(tx, { id: manual.id, payload: contribution('late') });
      // A receipt accepted before the acceptance row named its member: the
      // transport copy erasure cannot attribute, dropped when it is processed.
      const legacy = await recordInbound(tx, {
        connectionId: manual.id,
        providerEventId: 'legacy',
        adapter: 'manual',
        raw: Buffer.from(JSON.stringify(contribution('legacy'))),
        verified: true,
      });
      return { person, receipt, legacy, manual };
    });
    const erased = await redactMember(t.db, ws, {
      memberId: seeded.person.memberId,
      reason: 'Erasure request',
    });
    // Accepted but unprocessed: no ingest run or effects exist, so erasure
    // must attribute the payload through the acceptance row.
    expect(erased.inboundEvents).toBe(1);
    await t.db.tenant(ws, async (tx) => {
      const [queued] = await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, seeded.receipt.inbound_event_id));
      expect(queued).toMatchObject({ payload: null, rawPayload: null });
      expect(queued?.redactedAt).not.toBeNull();
    });
    await processInbound(t.db, ws, seeded.receipt.inbound_event_id);
    // ADR 0016’s amendment: a tombstone drop, not a failed delivery to replay.
    await expect(processInbound(t.db, ws, seeded.legacy.inbound_event_id)).resolves.toMatchObject({
      activityIds: [],
      identityIds: [],
    });
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(0);
      expect(
        await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.connectionId, seeded.manual.id)),
      ).toHaveLength(0);
      const [queued] = await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, seeded.receipt.inbound_event_id));
      expect(queued).toMatchObject({ status: 'ignored' });
      const [receipt] = await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, seeded.legacy.inbound_event_id));
      expect(receipt).toMatchObject({ status: 'processed', error: null });
      const [run] = await tx
        .select()
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.id, receipt?.ingestRunId as string));
      expect(run?.counts).toMatchObject({ erasedDropped: 1, activityEvents: 0 });
    });
  });
  it('creates a fresh actor after a split and keeps earlier activity with the split account', async () => {
    const ws = await seedWorkspace(t.system);
    const target = await t.db.tenant(ws, async (tx) =>
      seedIdentity(tx, await seedConnection(tx), { activity: 3 }),
    );
    const payload = {
      member_id: target.memberId,
      id: 'before-split',
      type: 'talk',
      title: 'Talk',
      occurred_at: new Date().toISOString(),
    };
    const first = await t.db.tenant(ws, (tx) => pushSourceData(tx, { id: 'manual', payload }));
    await processInbound(t.db, ws, first.inbound_event_id);
    const previous = await t.db.tenant(ws, async (tx) => {
      const [actor] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, `manual:${target.memberId}`));
      if (!actor) throw new Error('Missing manual actor');
      await splitMemberIdentity(tx, actor.id, {
        by: { type: 'user', id: 'reviewer' },
        allowPinned: true,
        reason: 'Different contributor',
      });
      const [split] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, actor.id));
      expect(split?.memberId).not.toBe(target.memberId);
      return split;
    });
    for (const id of ['after-split', 'next-contribution']) {
      const receipt = await t.db.tenant(ws, (tx) =>
        pushSourceData(tx, { id: 'manual', payload: { ...payload, id } }),
      );
      expect((await processInbound(t.db, ws, receipt.inbound_event_id))?.activityIds).toHaveLength(
        1,
      );
    }
    await t.db.tenant(ws, async (tx) => {
      const actors = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.sourceKind, 'generic'));
      expect(actors).toHaveLength(2);
      expect(actors.find((actor) => actor.id === previous?.id)?.memberId).toBe(previous?.memberId);
      const fresh = actors.find((actor) => actor.id !== previous?.id);
      expect(fresh?.memberId).toBe(target.memberId);
      const activities = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, fresh?.connectionId as string));
      expect(
        activities.find((activity) => activity.externalId === 'before-split')?.identityId,
      ).toBe(previous?.id);
      expect(
        activities
          .filter((activity) => activity.externalId !== 'before-split')
          .every((activity) => activity.identityId === fresh?.id),
      ).toBe(true);
    });
  });
});
