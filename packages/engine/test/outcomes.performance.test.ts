import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { EventsClient, PublishInput } from '@ocmgr/events';
import { recordEvent } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { openAttention, recoverAttention } from '../src/attention.js';
import {
  enrolActivities,
  evaluateOutcomes,
  outcomeReport,
  previewOutcome,
  saveOutcome,
  saveOutcomeInput,
} from '../src/outcomes.js';
import {
  changeSignalWebhook,
  createSignalWebhook,
  drainSignals,
  listSignalWebhooks,
  signalSubject,
  webhookInput,
} from '../src/signal-webhooks.js';

describe.skipIf(databaseUrl() === null)('outcome measurement', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('tracks a distinct return, keeps open windows out of the rate and isolates workspaces', async () => {
    const ws = await seedWorkspace(t.system);
    const p = await t.db.tenant(ws, (tx) =>
      saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Return',
          state: 'active',
          request_key: randomUUID(),
          definition: { start: 'first', goal: 'contribution', hours: 24 },
        }),
      ),
    );
    await t.db.tenant(ws, async (tx) => {
      const k = await seedConnection(tx),
        m = await seedIdentity(tx, k);
      const [a] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: k,
          identityId: m.id,
          type: 'message',
          externalId: 'a',
          occurredAt: new Date(),
        })
        .returning();
      if (!a) throw new Error('Missing activity');
      await recordEvent(tx, {
        topic: 'activity.created',
        data: {
          member_id: m.memberId,
          activity_id: a.id,
          identity_id: m.id,
          connection_id: k,
          source: 'github',
          type: 'message',
          ref: null,
          activity_at: a.occurredAt.toISOString(),
        },
      });
      await enrolActivities(tx, [a.id]);
      await enrolActivities(tx, [a.id]);
      expect((await previewOutcome(tx, p)).eligible).toBe(1);
    });
    await t.db.tenant(ws, async (tx) => {
      expect(await evaluateOutcomes(tx)).toBe(0);
      const r = await outcomeReport(tx, { id: p.id, limit: 10 }, true);
      expect(r.counts.pending).toBe(1);
      expect(r.entries[0]?.observed).toBeNull();
      await tx.execute(
        sql`update outcome_cases set started_at=now()-interval '2 days',deadline=now()-interval '1 day',next_check=now()`,
      );
      await tx.execute(
        sql`insert into activity_events(connection_id,identity_id,type,external_id,occurred_at) select connection_id,identity_id,type,'reply',now()-interval '36 hours' from activity_events limit 1`,
      );
      await evaluateOutcomes(tx);
      expect((await outcomeReport(tx, { id: p.id, limit: 10 }, true)).counts.met).toBe(1);
    });
    await expect(
      t.db.tenant(await seedWorkspace(t.system), (tx) =>
        outcomeReport(tx, { id: p.id, limit: 1 }, true),
      ),
    ).rejects.toThrow();
  });
  it('freezes tag eligibility at entry and preserves the cohort across a pause', async () => {
    const ws = await seedWorkspace(t.system);
    const { member, tag, segment, p } = await t.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      const [tag] = await tx.insert(schema.tags).values({ name: 'Champions' }).returning();
      const [segment] = await tx
        .insert(schema.segments)
        .values({ name: 'New arrivals' })
        .returning();
      if (!tag || !segment) throw new Error('Missing audience');
      await tx.insert(schema.memberTags).values({ tagId: tag.id, memberId: member.memberId });
      const p = await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          request_key: randomUUID(),
          name: 'Champions',
          state: 'active',
          definition: {
            start: 'segment',
            startSegment: segment.id,
            audience: [{ type: 'tag', id: tag.id }],
            goal: 'contribution',
            hours: 24,
          },
        }),
      );
      return { member, tag, segment, p };
    });
    await t.db.tenant(ws, async (tx) => {
      await recordEvent(tx, {
        topic: 'segment.member_entered',
        data: {
          member_id: member.memberId,
          segment_id: segment.id,
          kind: 'filter',
          segment_name: segment.name,
          segment_filter: null,
        },
      });
      await tx.execute(sql`delete from member_tags where tag_id=${tag.id}`);
      const paused = await saveOutcome(tx, {
        id: p.id,
        name: p.name,
        state: 'paused',
        revision: p.revision,
        definition: p.definition,
        request_key: randomUUID(),
      });
      expect(paused.revision).toEqual(p.revision);
      const report = await outcomeReport(tx, { id: p.id, limit: 10 }, true);
      expect(report.counts.pending).toBe(1);
      expect(report.entries[0]?.member).toEqual(member.memberId);
    });
  });
  it('bounds worker and page sizes across a large backlog', async () => {
    const ws = await seedWorkspace(t.system);
    const p = await t.db.tenant(ws, (tx) =>
      saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Entries',
          state: 'active',
          request_key: randomUUID(),
          definition: { start: 'first', goal: 'contribution', hours: 24 },
        }),
      ),
    );
    const n = process.env.DATABASE_PERFORMANCE_BENCHMARK ? 10000 : 300;
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,next_check) select id,revision,definition,gen_random_uuid(),gen_random_uuid(),now(),now()+interval '1 day',now() from outcome_plans,generate_series(1,${n})`,
      );
      const now = performance.now();
      expect(await evaluateOutcomes(tx)).toBe(200);
      expect(await evaluateOutcomes(tx)).toBe(Math.min(200, n - 200));
      const remaining = await tx.execute(
        sql`select count(*)::int due from outcome_cases where next_check<=now()`,
      );
      expect(remaining.rows[0]?.due).toBe(Math.max(0, n - 400));
      const r = await outcomeReport(tx, { id: p.id, limit: 40 }, true);
      expect(r.entries.length).toBe(40);
      expect(r.counts.pending).toBe(n);
      if (!r.next) throw new Error('Missing cursor');
      const page = await outcomeReport(tx, { id: p.id, cursor: r.next, limit: 40 }, true);
      expect(page.entries.some((a) => r.entries.some((b) => a.id === b.id))).toBe(false);
      expect(performance.now() - now).toBeLessThan(5000);
    });
  });
});

it('refuses mixed analytics and workspace alerts, non-HTTPS endpoints and embedded credentials', () => {
  for (const v of [
    { url: 'https://example.test', topics: ['attention.opened', 'workflow.started'] },
    { url: 'http://example.test', topics: ['attention.opened'] },
    { url: 'https://user:password@example.test', topics: ['activity.created'] },
  ])
    expect(webhookInput.safeParse({ name: 'hook', ...v }).success).toBe(false);
});
describe.skipIf(databaseUrl() === null)('scoped Outpost transport', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('requires a receipt before enabling, isolates private alerts and honours lifecycle and service filters', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const sent: PublishInput[] = [];
    const client = {
      createDestination: async () => ({
        destination: { id: 'endpoint' },
        signingSecret: 'one_time',
      }),
      publish: async (i: PublishInput) => {
        sent.push(i);
      },
      attempts: async (_ws: string, q: { eventId: string }) => ({
        attempts: [{ destinationId: 'endpoint', eventId: q.eventId, status: 'success' }],
      }),
    } as unknown as EventsClient;
    const h = await createSignalWebhook(
      run,
      client,
      webhookInput.parse({
        name: 'Support desk',
        url: 'https://example.test',
        topics: ['attention.opened', 'attention.resolved'],
        filters: { service: 'slack' },
      }),
    );
    const id = h.hook.id;
    await expect(run((tx) => changeSignalWebhook(tx, { id, action: 'enable' }))).rejects.toThrow();
    await run((tx) => changeSignalWebhook(tx, { id, action: 'test' }));
    await drainSignals(t.db, ws, client);
    expect(sent[0]?.data.test).toBe(true);
    expect(sent[0]?.workspaceId).toMatch(/^signal_/);
    await run((tx) => tx.execute(sql`update signal_deliveries set next_try=now()`));
    await drainSignals(t.db, ws, client);
    await run((tx) => changeSignalWebhook(tx, { id, action: 'enable' }));
    const issue = {
      source: 'source_connection',
      principal: 'workspace',
      service: 'slack',
      client: '',
      reason: 'access_required',
      key: 'test',
    };
    await run(async (tx) => {
      await openAttention(tx, issue, { operation: 'one' });
      await openAttention(tx, issue, { operation: 'two' });
      await openAttention(
        tx,
        { ...issue, key: 'other', service: 'github' },
        { operation: 'other' },
      );
      await openAttention(
        tx,
        { ...issue, key: 'private', principal: 'user:1' },
        { operation: 'personal' },
      );
      await openAttention(tx, { ...issue, key: 'quiet', silent: true }, { operation: 'quiet' });
      await recoverAttention(tx, sql`operation in ('one','two')`);
    });
    await drainSignals(t.db, ws, client);
    expect(
      sent
        .slice(1)
        .map((s) => s.topic)
        .sort(),
    ).toEqual(['attention.opened', 'attention.resolved']);
    const page = await run((tx) => listSignalWebhooks(tx, { limit: 20 }));
    expect(JSON.stringify(page)).not.toContain('one_time');
    expect(page.deliveries).toHaveLength(3);
    expect(sent[1]?.data).not.toHaveProperty('member_id');
    expect(sent[1]?.data.item_id).toBe(sent[2]?.data.item_id);
  });
  it('exports pseudonymous community signals without a plan and queues erasure for the same subject', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const m = await seedIdentity(tx, await seedConnection(tx));
      const [h] = await tx
        .insert(schema.signalWebhooks)
        .values({
          name: 'Analytics',
          topics: ['member.tagged', 'subject.erased'],
          destination: 'analytics',
          filters: {},
          enabled: true,
          tested: true,
        })
        .returning();
      if (!h) throw new Error('Missing webhook');
      await recordEvent(tx, {
        topic: 'member.tagged',
        data: { member_id: m.memberId, tag_id: randomUUID(), tag_name: 'sensitive' },
      });
      await recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: m.memberId, identity_ids: [m.id] },
      });
      const d = await tx.select().from(schema.signalDeliveries);
      expect(d.length).toBe(2);
      expect(JSON.stringify(d.map((row) => row.data))).not.toContain('sensitive');
      expect(d.find((r) => r.topic === 'subject.erased')?.data.subject_ref).toBe(
        signalSubject(h.id, m.memberId),
      );
      expect(signalSubject(randomUUID(), m.memberId)).not.toBe(signalSubject(h.id, m.memberId));
    });
  });
});
