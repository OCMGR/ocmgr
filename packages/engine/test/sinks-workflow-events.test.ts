import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Connector } from '@ocmgr/core';
import { SKEW_MS, schema, type TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { amplitudeConnector } from '../../connectors/registry/src/amplitude.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { createTag, tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { validateAnalyticsConfig } from '../src/sinks/configuration.js';
import {
  warehouseActivityErasureOwed,
  warehouseActivityProperties,
} from '../src/sinks/warehouse-activity.js';
import { workflowPage } from '../src/sinks/workflow-events.js';
import {
  backfillSink,
  backfillSinkPage,
  deliverSink,
  enqueueSinkDeliveries,
  previewSinkBackfill,
  type SinkRuntime,
  sinkRecordsForMember,
  sweepTestEntries,
  sweepWorkflowEvents,
} from '../src/sinks.js';
import { splitMemberIdentity } from '../src/unmerge.js';

import { seedOutcomeTest } from './helpers/sink-outcome.js';

const warehouses = [
  'postgres-activities',
  'snowflake-activities',
  'bigquery-activities',
  's3-activities',
];
const both = ['amplitude', 'postgres-activities'];

describe.skipIf(databaseUrl() === null)('workflow runs and outreach', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `workflow:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(mapping: string, on = true) {
    const ws = await seedWorkspace(t.system);
    const tenant = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const analytics = mapping === 'amplitude';
    const connectorFor = () => amplitudeConnector as unknown as Connector;
    const externalId = randomUUID();
    const dispatchId = randomUUID();
    const data = await tenant(async (tx) => {
      const connectionId = await seedConnection(tx);
      const person = await seedIdentity(tx, connectionId, { externalId });
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: person.memberId, attrs: { name: 'Test' } });
      const sinkId = randomUUID();
      const destination = analytics
        ? (
            await createConnection(
              tx,
              {
                kind: 'amplitude',
                config: { connector: 'amplitude', region: 'eu' },
                credentials: { apiKey: 'test-api-key', secretKey: 'test-secret-key' },
              },
              connectorFor(),
            )
          ).id
        : mapping === 'postgres-activities'
          ? (
              await createConnection(
                tx,
                {
                  kind: 'piece:postgres',
                  config: { host: 'warehouse.example', port: '5432', database: 'community' },
                  credentials: { user: 'test', password: 'test' },
                },
                createPieceConnector(pieceMapping('postgres'), {}) as unknown as Connector,
              )
            ).id
          : connectionId;
      await tx.insert(schema.sinks).values({
        id: sinkId,
        connectionId: destination,
        mapping,
        name: mapping,
        kind: analytics ? 'analytics' : 'warehouse',
        subject: 'activity',
        enabled: true,
        verifiedAt: new Date(),
        topics: ['activity.created', 'member.redacted'],
        config: {
          workflow_events: on,
          ...(analytics ? { user_key: 'member_id', event_format: 'descriptive' } : {}),
        },
      });
      const event = await recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: person.memberId, sources: ['github'] },
      });
      await tx.execute(sql`insert into workflow_definitions(subscription_id,principal,revision,enabled,plan)
       values('welcome','user',1,true,'{"name":"Say hello","agent":"Claude","steps":[{"label":"private step"}]}')`);
      await tx.execute(sql`insert into workflow_dispatches(id,definition_id,tenant,destination_id,event_key,transport_id)
       select ${dispatchId},id,'mcp',subscription_id,${event.id},'delivery' from workflow_definitions`);
      return { person, sinkId };
    });
    const events: Record<string, unknown>[] = [];
    const runtime: SinkRuntime = {
      connectorFor,
      amplitudeFetch: async (input, init) => {
        if (new URL(String(input)).pathname !== '/identify')
          events.push(...JSON.parse(String(init?.body)).events);
        return Response.json({ code: 200 });
      },
    };
    const runId = randomUUID(),
      actionId = randomUUID();
    const evidence = (state: string, key: string, at?: string) =>
      tenant((tx) =>
        tx
          .insert(schema.communityActionEvidence)
          .values({
            principal: 'user',
            actionId,
            source: 'reported',
            evidenceKey: key,
            ...(at ? { createdAt: sql`${at}::timestamptz` } : {}),
            state,
            memberId: data.person.memberId,
          })
          .onConflictDoNothing(),
      );
    const start = async (subject = data.person.memberId, at?: string) => {
      await tenant(async (tx) => {
        await tx.execute(
          sql`insert into workflow_runs(id,dispatch_id,execution_key,principal,created_at)
            select ${runId},id,'first','user',coalesce(${at ?? null}::timestamptz,clock_timestamp()) from workflow_dispatches`,
        );
        await tx.insert(schema.communityActions).values({
          id: actionId,
          principal: 'user',
          runId,
          operationKey: 'hello',
          kind: 'welcome',
          state: 'attempted',
          evidence: 'reported',
          occurredAt: new Date(),
        });
        await tx.insert(schema.communityActionSubjects).values({
          actionId,
          memberId: subject,
          role: 'recipient',
          occurredAt: new Date(),
        });
      });
      await evidence('attempted', 'first', at);
    };
    const finish = (state: string) =>
      tenant((tx) => tx.update(schema.workflowRuns).set({ state, updatedAt: new Date() }));
    const sweep = () => tenant((tx) => sweepWorkflowEvents(tx));
    const rows = () =>
      tenant((tx) =>
        tx.select().from(schema.sinkDeliveries).orderBy(schema.sinkDeliveries.sequence),
      );
    const send = (id: string) => deliverSink(t.db, ws, id, runtime);
    const erase = async (person = data.person) => {
      await redactMember(t.db, ws, { memberId: person.memberId, reason: 'Workflow erasure' });
      const cleanup = () =>
        tenant((tx) =>
          enqueueSinkDeliveries(tx, {
            eventId: randomUUID(),
            topic: 'member.redacted',
            payload: { member_id: person.memberId, identity_ids: [person.id] },
          }),
        );
      const result = await cleanup();
      if (!analytics) expect(await cleanup()).toHaveLength(0);
      return result;
    };
    return {
      ...data,
      dispatchId,
      ws,
      tenant,
      externalId,
      runId,
      actionId,
      start,
      finish,
      evidence,
      sweep,
      rows,
      send,
      events,
      erase,
    };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function mergeSecond(f: Fixture) {
    const second = await f.tenant(async (tx) => {
      const person = await seedIdentity(tx, f.person.connectionId);
      const merged = await mergeMembers(tx, {
        memberId: f.person.memberId,
        otherMemberId: person.memberId,
      });
      expect(merged.memberId).toBe(f.person.memberId);
      return person;
    });
    const split = async () => {
      const { toMemberId } = await f.tenant((tx) =>
        splitMemberIdentity(tx, second.id, {
          by: { type: 'user' },
          allowPinned: true,
          reason: 'Different people',
        }),
      );
      expect(toMemberId).not.toBe(f.person.memberId);
      return { ...second, memberId: toMemberId };
    };
    return { second, split };
  }

  async function mergedRun(mapping: string) {
    const f = await fixture(mapping);
    const { second, split } = await mergeSecond(f);
    // The member-only run stays with the first person. The action names the
    // second person's original ID, but its evidence records the merged ID.
    await f.start(second.memberId);
    const activityRun = randomUUID();
    await f.tenant(async (tx) => {
      const activityId = randomUUID();
      await tx.insert(schema.activityEvents).values({
        id: activityId,
        connectionId: second.connectionId,
        externalId: randomUUID(),
        identityId: second.id,
        type: 'message',
        occurredAt: new Date(),
      });
      const event = await recordEvent(tx, {
        topic: 'activity.created',
        data: {
          member_id: f.person.memberId,
          activity_id: activityId,
          identity_id: second.id,
          connection_id: second.connectionId,
          source: 'github',
          type: 'message',
          ref: null,
          activity_at: new Date().toISOString(),
        },
      });
      const dispatch = randomUUID();
      await tx.execute(sql`insert into workflow_dispatches(id,definition_id,tenant,destination_id,event_key,transport_id)
        select ${dispatch},id,'mcp',subscription_id,${event.id},'activity' from workflow_definitions`);
      await tx.insert(schema.workflowRuns).values({
        id: activityRun,
        dispatchId: dispatch,
        executionKey: 'second',
        principal: 'user',
      });
    });
    return { ...f, activityRun, split };
  }

  async function walk(f: Fixture) {
    await f.tenant((tx) => backfillSink(tx, f.sinkId, { restart: true }));
    return drain(f);
  }

  async function drain(f: Fixture) {
    let count = 0;
    for (let n = 0; n < 20; n++) {
      const page = await f.tenant((tx) => backfillSinkPage(tx, f.sinkId, { pageSize: 1 }));
      count += await f.tenant(
        async (tx) =>
          (
            await tx.execute(sql`update sink_deliveries set status='sent',sent_at=clock_timestamp()
          where status='pending' and usage_backfill returning analytics_event`)
          ).rows.filter((r) => r.analytics_event).length,
      );
      if (page.done) return count;
    }
    throw new Error('walk did not finish');
  }

  it.each(both)(
    '%s keeps event instants independent of the database date style',
    async (mapping) => {
      const f = await fixture(mapping);
      const start = '2025-09-01T13:45:01.234567Z';
      const end = '2025-09-23T13:45:01.987654Z';
      await f.start(undefined, start);
      await f.evidence('succeeded', 'next', end);
      await f.tenant(async (tx) => {
        await tx.execute(sql`set local datestyle = 'SQL, DMY'`);
        await tx.execute(sql`set local time zone 'Asia/Kathmandu'`);
        await sweepWorkflowEvents(tx);
      });
      expect(
        (await f.rows()).flatMap((r) => (r.analyticsEvent ? [r.analyticsEvent.time] : [])),
      ).toEqual([Date.parse(start), Date.parse(start), Date.parse(end)]);
    },
  );

  it.each(['09', '23'])(
    'resumes outreach across date styles from January %s, including pre-upgrade cursors',
    async (day) => {
      const f = await fixture('postgres-activities');
      const stamp = `2025-01-${day}T12:34:56.123456Z`;
      await f.start(undefined, stamp);
      await f.evidence('succeeded', 'next', `2025-01-${day}T12:34:56.123457Z`);
      const { sink, next } = await f.tenant(async (tx) => {
        const [sink] = await tx.select().from(schema.sinks);
        if (!sink) throw new Error('missing sink');
        await tx.execute(sql`set local datestyle = 'SQL, DMY'`);
        const { next } = await workflowPage(tx, sink, { phase: 'outreach' }, 1, sql`true`);
        if (!next) throw new Error('missing cursor');
        return { sink, next };
      });
      expect(next.time).toBe(stamp);
      for (const cursor of [next, { ...next, time: `${day}/01/2025 12:34:56.123456 UTC` }]) {
        const page = await f.tenant(async (tx) => {
          await tx.execute(sql`set local datestyle = 'ISO, MDY'`);
          return workflowPage(tx, sink, cursor, 1, sql`true`);
        });
        expect(page.rows.map((r) => r.analyticsEvent?.type)).toEqual([
          'outreach.welcome.succeeded',
        ]);
      }
    },
  );

  it('backfills a run that finished before the setting was on, even when it was updated after the cutoff', async () => {
    const f = await fixture('postgres-activities', false);
    const updated = '2025-01-23T12:34:56.123457Z';
    await f.start(undefined, '2025-01-23T12:34:56.123455Z');
    await f.finish('completed');
    await f.tenant(async (tx) => {
      await tx.execute(sql`update sinks set config=config||'{"workflow_events":true}'`);
      // A later provider check keeps the state and moves only the update time.
      await tx.execute(
        sql`update workflow_runs set state='completed',updated_at=${updated}::timestamptz`,
      );
      const [sink] = await tx.select().from(schema.sinks);
      if (!sink) throw new Error('missing sink');
      await tx.execute(sql`set local datestyle = 'German, DMY'`);
      for (const cutoff of ['2025-01-23T12:34:56.123456Z', updated]) {
        const page = await workflowPage(tx, sink, { phase: 'runs' }, 1, sql`true`, cutoff);
        expect(page.rows.map((r) => r.analyticsEvent)).toMatchObject([
          { type: 'workflow.started' },
          { type: 'workflow.completed', time: Date.parse(updated) },
        ]);
      }
    });
    // Nothing marked the run, so live delivery will never send it.
    expect((await f.sweep()).created).toEqual([]);
  });

  it.each(both)(
    '%s leaves corrections after the backfill cutoff for the live sweep',
    async (mapping) => {
      const f = await fixture(mapping);
      await f.start();
      await f.finish('completed');
      await f.tenant((tx) => backfillSink(tx, f.sinkId, { restart: true }));
      await f.finish('failed');
      // Keep the fallback clock at the cutoff. The captured failure is one
      // microsecond later and must take precedence over that fallback.
      await f.tenant((tx) =>
        tx.execute(sql`update workflow_runs set updated_at=backfill_started_at,
          sink_finals=jsonb_build_object('completed',cutoff,'failed',cutoff + 0.001)
          from (select backfill_started_at, extract(epoch from backfill_started_at)*1000 as cutoff from sinks) s`),
      );
      expect(await drain(f)).toBe(3);
      expect(
        (await f.sweep()).created.flatMap((r) => (r.analyticsEvent ? [r.analyticsEvent.type] : [])),
      ).toEqual(['workflow.failed']);
      expect(
        (await f.rows())
          .filter((r) => r.analyticsEvent?.type === 'workflow.failed')
          .map((r) => r.usageBackfill),
      ).toEqual([false]);
    },
  );

  it.each(both)(
    '%s follows the triggering account and outreach subject across a split before sweep',
    async (mapping) => {
      const f = await mergedRun(mapping);
      const second = await f.split();
      // Keep the first person's delivery outside the shared membership window.
      await sleep(SKEW_MS + 50);
      await f.sweep();
      const before = await f.rows();
      const own = before.find((r) => r.analyticsEvent?.runId === f.runId);
      expect(own).toMatchObject({
        memberId: f.person.memberId,
        analyticsEvent: { workflowName: 'Say hello' },
      });
      expect(before.find((r) => r.analyticsEvent?.runId === f.activityRun)?.memberId).toBe(
        second.memberId,
      );
      expect(before.find((r) => r.analyticsEvent?.actionId === f.actionId)?.memberId).toBe(
        second.memberId,
      );
      await f.erase(second);
      const after = await f.rows();
      expect(after.find((r) => r.id === own?.id)).toEqual(own);
      expectStripped(after.filter((r) => r.memberId === second.memberId && r.analyticsEvent));
    },
  );

  function expectStripped(rows: Awaited<ReturnType<Fixture['rows']>>) {
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.analyticsEvent?.workflow).toBe(true);
      for (const key of ['runId', 'actionId', 'workflowName', 'service'])
        expect(row.analyticsEvent).not.toHaveProperty(key);
    }
  }

  it.each(both)(
    '%s erases retargeted runs and outreach before the next delivery attempt',
    async (mapping) => {
      const f = await mergedRun(mapping);
      const { created } = await f.sweep();
      const pending = created.filter(
        (r) =>
          r.analyticsEvent?.runId === f.activityRun || r.analyticsEvent?.actionId === f.actionId,
      );
      expect(pending.map((r) => r.memberId)).toEqual([f.person.memberId, f.person.memberId]);
      // Without a new updated_at, neither row reaches the new member's window.
      await sleep(SKEW_MS + 50);
      const second = await f.split();
      for (const row of pending) expect((await f.send(row.deliveryId)).status).toBe('retry_after');
      const moved = async () =>
        (await f.rows()).filter((r) => pending.some((p) => p.deliveryId === r.id));
      expect((await moved()).map((r) => r.memberId)).toEqual([second.memberId, second.memberId]);
      await f.erase(second);
      expectStripped(await moved());
    },
  );

  it.each(both)(
    '%s backfills the first person’s outreach after erasure clears the evidence holder',
    async (mapping) => {
      const f = await fixture(mapping);
      await f.start();
      await sleep(SKEW_MS + 50);
      const { split } = await mergeSecond(f);
      await f.erase(await split());
      expect(
        await f.tenant((tx) => tx.select().from(schema.communityActionEvidence)),
      ).toMatchObject([{ memberId: null }]);
      await walk(f);
      expect(
        (await f.rows()).filter((r) => r.analyticsEvent?.actionId === f.actionId),
      ).toMatchObject([{ memberId: f.person.memberId }]);
      await f.evidence('attempted', 'same state');
      expect((await f.sweep()).created).toEqual([]);
    },
  );

  it('keeps warehouse workflow keys out of the member’s sink records', async () => {
    const f = await fixture('postgres-activities');
    await f.start();
    expect((await f.sweep()).created).toHaveLength(2);
    expect(await f.tenant((tx) => sinkRecordsForMember(tx, f.person.memberId))).toEqual([]);
  });

  it.each(both)(
    '%s marks no work by default and never feeds workflows back into the graph',
    async (mapping) => {
      const f = await fixture(mapping, false);
      const counts = () =>
        f.tenant(
          async (tx) =>
            (
              await tx.execute(sql`select (select count(*) from activity_events) activities,(select count(*) from outbound_events) outbound,
     (select count(*) from workflow_runs where sink_due) runs,(select count(*) from community_action_evidence where sink_due) evidence`)
            ).rows,
        );
      const before = await counts();
      await f.start();
      await f.finish('skipped');
      expect(await counts()).toEqual(before);
      expect((await f.sweep()).created).toEqual([]);
      expect(await f.rows()).toEqual([]);
    },
  );
  it('matches test, workflow and outreach receipts to the same member only on the opted-in sink', async () => {
    const f = await fixture('amplitude');
    const member = f.person.memberId;
    expect(await f.rows()).toEqual([]);
    const plan = await f.tenant(async (tx) => {
      // Both sinks are enabled and watch the same topics. Only one takes the extra events.
      const optedOut =
        await tx.execute(sql`insert into sinks(connection_id, mapping, name, kind, subject, enabled, verified_at, topics, config)
        select connection_id, mapping, 'Opted out', kind, subject, enabled, verified_at, topics,
          config || '{"workflow_events":false,"outcome_tests":false}'::jsonb
        from sinks where id=${f.sinkId} returning id`);
      expect(optedOut.rows).toHaveLength(1);
      await tx.execute(
        sql`update sinks set config=config||'{"outcome_tests":true}'::jsonb where id=${f.sinkId}`,
      );
      const id = await seedOutcomeTest(tx);
      await tx.execute(sql`select enrol_outcome_for_holder(p,${member}::uuid,gen_random_uuid(),null,null,now(),${member}::uuid)
        from outcome_plans p where p.id=${id}`);
      return id;
    });
    const send = async (batch: { created: { deliveryId: string }[] }) => {
      for (const row of batch.created) expect((await f.send(row.deliveryId)).status).toBe('sent');
    };
    const sweepTest = () => f.tenant((tx) => sweepTestEntries(tx));
    await send(await sweepTest());
    expect(f.events).toMatchObject([{ event_type: '$exposure' }]);
    await f.start();
    await f.finish('completed');
    await f.evidence('succeeded', 'welcome-sent');
    await send(await f.sweep());
    await f.tenant((tx) =>
      tx.execute(
        sql`update outcome_cases set state='met',observed_at=now() where plan_id=${plan} and member_id=${member}`,
      ),
    );
    await send(await sweepTest());
    expect((await sweepTest()).created).toEqual([]);
    expect((await f.sweep()).created).toEqual([]);

    const rows = await f.rows();
    expect(
      rows.every((r) => r.sinkId === f.sinkId && r.memberId === member && r.status === 'sent'),
    ).toBe(true);
    const [entry] = await f.tenant((tx) => tx.select().from(schema.outcomeCases));
    if (!entry || entry.groupIndex === null) throw new Error('Missing test assignment');
    const receipts = rows.flatMap((r) => (r.analyticsEvent ? [r.analyticsEvent] : []));
    expect(receipts).toMatchObject([
      { type: 'Community: Test joined', caseId: entry.id },
      { type: 'workflow.started', runId: f.runId },
      { type: 'workflow.completed', runId: f.runId },
      { type: 'outreach.welcome.attempted', actionId: f.actionId },
      { type: 'outreach.welcome.succeeded', actionId: f.actionId },
      { type: 'Community: Test result', result: 'met', caseId: entry.id },
    ]);
    const experiment = {
      experiment_id: `${plan}-1`,
      variation_id: 'AB'[entry.groupIndex],
    };
    expect(f.events).toMatchObject([
      { event_type: '$exposure', event_properties: experiment },
      { event_type: 'Community: Workflow Started' },
      { event_type: 'Community: Workflow Completed' },
      {
        event_type: 'Community: Outreach Recorded',
        event_properties: { 'Community State': 'attempted' },
      },
      {
        event_type: 'Community: Outreach Recorded',
        event_properties: { 'Community State': 'succeeded' },
      },
      {
        event_type: 'Community: Test Result Recorded',
        event_properties: { ...experiment, 'Community Test Result': 'Met' },
      },
    ]);
    expect(f.events.map((e) => [e.user_id, e.time])).toEqual(receipts.map((r) => [member, r.time]));
  });

  it.each(both)(
    '%s preserves corrections between sweeps and suppresses replay and adjacent repeats',
    async (mapping) => {
      const f = await fixture(mapping);
      await f.start();
      await f.finish('completed');
      await f.finish('failed');
      await f.evidence('attempted', 'first');
      await f.evidence('attempted', 'again');
      await f.evidence('succeeded', 'ok');
      await f.evidence('failed', 'retry');
      await f.evidence('succeeded', 'recovered');
      const { created } = await f.sweep();
      expect(created.flatMap((r) => (r.analyticsEvent ? [r.analyticsEvent.type] : []))).toEqual([
        'workflow.started',
        'workflow.completed',
        'workflow.failed',
        'outreach.welcome.attempted',
        'outreach.welcome.succeeded',
        'outreach.welcome.failed',
        'outreach.welcome.succeeded',
      ]);
      expect((await f.sweep()).created).toEqual([]);
      await f.finish('failed');
      await f.evidence('succeeded', 'replay');
      expect((await f.sweep()).created).toEqual([]);
      expect(JSON.stringify(await f.rows())).not.toContain('private step');
      if (mapping === 'amplitude') {
        expect(created[0]?.analyticsEvent).toBeUndefined();
        for (const r of created)
          expect(await f.send(r.deliveryId)).toMatchObject({ status: 'sent' });
        expect(f.events.map((e) => e.event_type)).toEqual([
          'Community: Workflow Started',
          'Community: Workflow Completed',
          'Community: Workflow Failed',
          ...Array(4).fill('Community: Outreach Recorded'),
        ]);
        expect(JSON.stringify(f.events)).not.toContain(f.runId);
        await f.erase();
        const stored = JSON.stringify(await f.rows());
        expect(stored).not.toContain(f.runId);
        expect(stored).not.toContain(f.actionId);
      }
    },
  );
  it.each(both)('%s applies audience, staff and non-person exclusions', async (mapping) => {
    for (const mode of ['audience', 'team', 'bot']) {
      const f = await fixture(mapping);
      await f.start();
      await f.tenant(async (tx) => {
        if (mode === 'team')
          await tagMember(tx, {
            memberId: f.person.memberId,
            tag: (await createTag(tx, { name: 'team' })).id,
          });
        else if (mode === 'bot')
          await tx.insert(schema.nonPersonAccounts).values({
            connectionId: f.person.connectionId,
            externalId: f.externalId,
            evidence: 'bot',
            evidenceAt: new Date(),
            classifiedAt: new Date(),
          });
        else {
          const segmentId = randomUUID();
          await tx.insert(schema.segments).values({ id: segmentId, name: 'Outside' });
          await tx.update(schema.sinks).set({ filter: { segmentId } });
        }
      });
      expect((await f.sweep()).created).toEqual([]);
      expect((await f.tenant((tx) => previewSinkBackfill(tx, f.sinkId))).events).toBe(0);
    }
  });
  it.each(both)(
    '%s backfills one source at a time, rearms skips, and shares sweep keys',
    async (mapping) => {
      const f = await fixture(mapping, false);
      await f.start();
      await f.finish('completed');
      await f.evidence('succeeded', 'second');
      await f.tenant((tx) =>
        tx.execute(sql`update sinks set config=config||'{"workflow_events":true}'`),
      );
      const preview = () => f.tenant((tx) => previewSinkBackfill(tx, f.sinkId));
      expect((await preview()).events).toBe(4);
      expect(await walk(f)).toBe(4);
      await f.finish('failed');
      expect((await f.sweep()).created.filter((r) => r.analyticsEvent)).toHaveLength(1);
      await f.tenant((tx) =>
        tx.execute(
          sql`update sink_deliveries set status='sent',sent_at=clock_timestamp() where status='pending'`,
        ),
      );
      expect(await walk(f)).toBe(0);
      await f.tenant((tx) =>
        tx.execute(
          sql`update sink_deliveries set status='skipped',sent_at=null where analytics_event->>'type'='workflow.failed'`,
        ),
      );
      expect((await preview()).events).toBe(1);
      expect(await walk(f)).toBe(1);
      expect((await f.rows()).filter((r) => r.analyticsEvent)).toHaveLength(5);
    },
  );
  it.each(both)(
    '%s resolves a merged member and rechecks a subsequent split before sending',
    async (mapping) => {
      const f = await fixture(mapping);
      await f.start();
      const holder = await f.tenant(async (tx) => {
        const other = await seedIdentity(tx, f.person.connectionId, {
          activity: 2,
          memberCreatedAt: new Date(Date.now() - 86400000),
        });
        return (
          await mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.person.memberId })
        ).memberId;
      });
      expect(holder).not.toBe(f.person.memberId);
      const { created } = await f.sweep();
      const copies = created.filter((r) => r.analyticsEvent);
      expect(copies.map((r) => r.memberId)).toEqual([holder, holder]);
      // The same state reported again under the new holder is not a change.
      await f.evidence('attempted', 'after the merge');
      expect((await f.sweep()).created).toEqual([]);
      const sent = copies[0],
        pending = copies[1];
      if (!sent || !pending) throw new Error('missing workflow deliveries');
      await f.tenant((tx) =>
        tx.execute(
          sql`update sink_deliveries set status='sent',sent_at=clock_timestamp() where id=${sent.deliveryId}`,
        ),
      );
      const split = await f.tenant((tx) =>
        splitMemberIdentity(tx, f.person.id, {
          by: { type: 'user' },
          allowPinned: true,
          reason: 'Different people',
        }),
      );
      expect((await f.send(pending.deliveryId)).status).toBe('retry_after');
      expect((await f.rows()).find((r) => r.id === pending.deliveryId)?.memberId).toBe(
        split.toMemberId,
      );
      const cleanup = await f.erase({ ...f.person, memberId: split.toMemberId });
      expect(cleanup.some((d) => d.memberId === holder && d.action === 'redact')).toBe(true);
    },
  );
  it('permits only the evidence mark to change and protects old event keys even from the sweeper', async () => {
    const f = await fixture('postgres-activities');
    await f.start();
    const { created } = await f.sweep();
    const grants = await f.tenant((tx) =>
      tx.execute(sql`select attname from pg_attribute
      where attrelid='community_action_evidence'::regclass and attnum>0
        and has_column_privilege(current_user,attrelid,attnum,'UPDATE')`),
    );
    expect(grants.rows).toEqual([{ attname: 'sink_due' }]);
    await f.tenant((tx) =>
      tx.execute(
        sql`update sink_deliveries set status='sent',updated_at=now()-interval '100 days'`,
      ),
    );
    const deleted = await t.db.sweeper((tx) =>
      tx.execute(sql`delete from sink_deliveries
      where id=any(${sql.param(created.map((d) => d.deliveryId))}::uuid[]) returning id`),
    );
    expect(deleted.rows).toEqual([]);
    expect(await f.rows()).toHaveLength(2);
  });
  it.each(both)('%s suppresses a pending event before the erasure sweep runs', async (mapping) => {
    const f = await fixture(mapping);
    await f.start();
    const { created } = await f.sweep();
    await redactMember(t.db, f.ws, { memberId: f.person.memberId, reason: 'Before cleanup' });
    for (const r of created.filter((r) => r.analyticsEvent))
      expect((await f.send(r.deliveryId)).status).toBe('skipped');
    expect(f.events).toEqual([]);
  });
  it('refuses the option on CRM, member and organisation destinations', async () => {
    const ws = await seedWorkspace(t.system);
    for (const id of ['hubspot', 'postgres', 'postgres-organisations'])
      await expect(
        t.db.tenant(ws, (tx) =>
          validateAnalyticsConfig(tx, sinkMappingById(id), { workflow_events: true }),
        ),
      ).rejects.toThrow();
  });
  it('ignores an unlinked run and provider evidence even with an enabled sink', async () => {
    const f = await fixture('postgres-activities');
    await f.tenant(async (tx) => {
      await tx.execute(sql`update workflow_dispatches set event_key='no_member'`);
      await tx.execute(
        sql`insert into workflow_runs(dispatch_id,execution_key,principal) select id,'first','user' from workflow_dispatches`,
      );
      for (const kind of ['slack_workflow', 'journey_completed', 'shortlist', 'decision']) {
        const actionId = randomUUID();
        await tx.insert(schema.communityActions).values({
          id: actionId,
          principal: 'user',
          operationKey: kind,
          kind,
          state: 'succeeded',
          evidence: 'reported',
          occurredAt: new Date(),
        });
        await tx.insert(schema.communityActionSubjects).values({
          actionId,
          memberId: f.person.memberId,
          role: 'subject',
          occurredAt: new Date(),
        });
        await tx.insert(schema.communityActionEvidence).values({
          principal: 'user',
          actionId,
          source: 'reported',
          evidenceKey: 'first',
          state: 'succeeded',
          memberId: f.person.memberId,
        });
      }
      expect(
        (await tx.execute(sql`select id from community_action_evidence where sink_due`)).rows,
      ).toEqual([]);
    });
    expect((await f.sweep()).created).toEqual([]);
  });
  it.each(warehouses)(
    '%s keeps independent keys and tombstones expired runs on inactive sinks',
    async (mapping) => {
      const f = await fixture(mapping);
      await f.start();
      await f.finish('completed');
      await f.evidence('succeeded', 'second');
      const { created } = await f.sweep();
      expect(created).toHaveLength(4);
      await f.tenant(async (tx) => {
        const [sink] = await tx.select().from(schema.sinks);
        if (!sink) throw new Error('missing sink');
        for (const row of await tx.select().from(schema.sinkDeliveries)) {
          const { properties } = await warehouseActivityProperties(
            tx,
            { sink, mapping: sinkMappingById(mapping) },
            row,
          );
          expect(properties).toMatchObject({
            activity_id: row.eventId,
            member_id: f.person.memberId,
            type: row.analyticsEvent?.type,
            source: 'datum',
            connection_id: null,
            container: 'Say hello',
            ref: row.analyticsEvent?.actionId ?? f.runId,
            title: null,
            url: null,
            tags: [],
            organisation_ids: [],
            redacted: false,
          });
        }
        await tx.execute(
          sql`update sink_deliveries set status='sent',sent_at=clock_timestamp() where analytics_event->>'type'<>'outreach.welcome.succeeded'`,
        );
        await tx.execute(
          sql`update sinks set enabled=false,deleted_at=${mapping === 'snowflake-activities' ? sql`now()` : sql`null`}`,
        );
        await tx.execute(sql`update workflow_dispatches set created_at=now()-interval '16 days'`);
      });
      await t.db.sweeper((tx) =>
        tx.execute(
          sql`delete from workflow_dispatches where id=${f.dispatchId} and created_at<now()-interval '14 days'`,
        ),
      );
      expect(await f.tenant((tx) => tx.select().from(schema.workflowRuns))).toHaveLength(0);
      expect(await f.erase()).toHaveLength(3);
      await f.tenant(async (tx) => {
        const [sink] = await tx.select().from(schema.sinks);
        if (!sink) throw new Error('missing sink');
        for (const row of await tx.select().from(schema.sinkDeliveries)) {
          expect(row.analyticsEvent).toEqual({
            workflow: true,
            time: expect.any(Number),
            type: expect.any(String),
          });
          if (row.action === 'redact') {
            expect(await warehouseActivityErasureOwed(tx, row, row.farId as string)).toBe(true);
            const { properties } = await warehouseActivityProperties(
              tx,
              { sink, mapping: sinkMappingById(mapping) },
              row,
            );
            expect(properties).toMatchObject({
              redacted: true,
              activity_id: row.farId,
              ref: null,
              container: null,
              type: row.analyticsEvent?.type,
              occurred_at: new Date(row.analyticsEvent?.time ?? 0).toISOString(),
            });
          }
        }
      });
      const pending = created.at(-1);
      expect((await f.send(pending?.deliveryId as string)).status).toBe('skipped');
    },
  );
});
