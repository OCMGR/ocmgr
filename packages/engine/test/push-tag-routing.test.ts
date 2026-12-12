/**
 * A generic push is history for the tag routing gate unless the push says
 * it is live. A tag written before a historical push's events were ingested
 * does not announce them; the same
 * push marked live does, once, as a webhook delivery would.
 */
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { processInbound, pushSourceData } from '../src/inbound.js';
import { createRoutingRule, createTag, evaluateActivity, tagActivity } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('tag routing for generic pushes', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function taggedGenericThread() {
    const ws = await seedWorkspace(t.system);
    const { mappingById } = await import('@ocmgr/connector-catalogue');
    const mapping = structuredClone(mappingById('generic-users-activities'));
    const activities = mapping.streams.activities;
    if (!activities) throw new Error('Missing activities stream');
    // The conversation a pushed reply belongs to, kept as activity metadata.
    activities.columns.thread = {
      ...activities.columns.type,
      aliases: ['thread'],
      skip: false,
      custom_key: 'thread',
      label_kind: 'custom',
    } as (typeof activities.columns)[string];
    const setup = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'generic', mapping } })
        .where(eq(schema.connections.id, connection));
      const actor = await seedIdentity(tx, connection);
      const [root] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: connection,
          identityId: actor.id,
          externalId: 'root',
          type: 'topic',
          occurredAt: new Date(Date.now() - 91 * 86400000),
          threadRef: 'generic:escalated',
          ingestRunId: await seedIngestRun(tx, connection, 'webhook'),
        })
        .returning({ id: schema.activityEvents.id });
      if (!root) throw new Error('root missing');
      const destination = await seedConnection(tx, 'slack');
      await createTag(tx, { name: 'escalate' });
      const rule = await createRoutingRule(tx, {
        name: 'Escalations',
        source: 'generic',
        eventTypes: [],
        filter: { activity_tags: ['escalate'] },
        destinationConnectionId: destination,
        destinationChannelId: 'C123',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      return { connection, root: root.id, ruleId: rule.id };
    });
    // The conversation is tagged before any reply is pushed.
    await t.db.tenant(ws, (tx) => tagActivity(tx, { eventId: setup.root, tag: 'escalate' }));
    /** An old reply into the tagged conversation, pushed and processed. */
    const push = async (id: string, live?: boolean) => {
      const receipt = await t.db.tenant(ws, (tx) =>
        pushSourceData(tx, {
          id: setup.connection,
          payload: {
            users: [{ id: `author-${id}`, name: `Author ${id}` }],
            activities: [
              {
                id,
                userId: `author-${id}`,
                type: 'comment',
                occurredAt: new Date(Date.now() - 90 * 86400000).toISOString(),
                thread: 'escalated',
              },
            ],
          },
          ...(live === undefined ? {} : { live }),
        }),
      );
      const effects = await processInbound(t.db, ws, receipt.inbound_event_id);
      const [activityId] = effects?.activityIds ?? [];
      if (!activityId) throw new Error('push ingested no activity');
      const [run] = await t.db.tenant(ws, (tx) =>
        tx
          .select({ kind: schema.ingestRuns.kind, threadRef: schema.activityEvents.threadRef })
          .from(schema.activityEvents)
          .innerJoin(schema.ingestRuns, eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId))
          .where(eq(schema.activityEvents.id, activityId)),
      );
      expect(run?.threadRef).toBe('generic:escalated');
      return { activityId, kind: run?.kind };
    };
    const evaluate = (activityId: string) =>
      t.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
    return { push, evaluate };
  }

  it('posts nothing for a default push of an old reply into a tagged thread', async () => {
    const f = await taggedGenericThread();
    for (const live of [undefined, false]) {
      const reply = await f.push(`historical-${String(live)}`, live);
      expect((await f.evaluate(reply.activityId)).created).toHaveLength(0);
      expect(reply.kind).toBe('push');
    }
  });

  it('posts once for the same push marked live', async () => {
    const f = await taggedGenericThread();
    const reply = await f.push('live-reply', true);
    expect(reply.kind).toBe('webhook');
    expect((await f.evaluate(reply.activityId)).created).toHaveLength(1);
    // Exactly once on (rule_id, activity_id).
    const again = await f.evaluate(reply.activityId);
    expect(again.created).toHaveLength(0);
    expect(again.existing).toBe(1);
  });
});
