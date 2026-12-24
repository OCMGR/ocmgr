/** Outcomes tests in analytics sinks: who joined which group, and their result. */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { amplitudeConnector } from '../../connectors/registry/src/amplitude.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { mergeMembers } from '../src/merge-members.js';
import { saveOutcome, saveOutcomeInput } from '../src/outcomes.js';
import { redactMember } from '../src/redact.js';
import { testEvent } from '../src/sinks/analytics-taxonomy.js';
import {
  backfillSink,
  backfillSinkPage,
  createSink,
  deliverSink,
  previewSinkBackfill,
  type SinkRuntime,
  sweepTestEntries,
  updateSink,
} from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';

describe('test events', () => {
  const experiment = {
    experiment_id: '3f2a9c1b-0000-4000-8000-000000000000-2',
    experiment_name: 'Workshop follow-up',
    variation_id: 'B',
    variation_name: 'Send the recap',
    variation_workflow_id: 'rt_1',
  };
  const same = {
    experiment_id: experiment.experiment_id,
    experiment_name: 'Workshop follow-up',
    variation_id: 'B',
    variation_name: 'Send the recap',
  };
  it('uses the event each vendor reads for its own experiment report', () => {
    expect(testEvent('amplitude', experiment, {})).toEqual({
      name: '$exposure',
      properties: {
        ...same,
        flag_key: '3f2a9c1b-0000-4000-8000-000000000000',
        experiment_key: experiment.experiment_id,
        variant: 'B',
      },
    });
    expect(testEvent('mixpanel', experiment, {})).toEqual({
      name: '$experiment_started',
      properties: {
        ...same,
        'Experiment name': 'Workshop follow-up (3f2a9c1b-2)',
        'Variant name': 'B',
      },
    });
    expect(testEvent('posthog', experiment, {})).toEqual({
      name: 'community_experiment_viewed',
      properties: { ...same, [`$feature/${experiment.experiment_id}`]: 'B' },
    });
    expect(testEvent('segment', experiment, {})).toEqual({
      name: 'Experiment Viewed',
      properties: same,
    });
  });
  it('names a result like other events in the sink', () => {
    const result = { result: 'missed', format: 'descriptive' } as const;
    expect(testEvent('amplitude', experiment, result)).toEqual({
      name: 'Community: Test Result Recorded',
      properties: {
        ...same,
        'Community Test Result': 'Not Met',
        'Community Is Correction': false,
      },
    });
    expect(testEvent('posthog', experiment, result)).toEqual({
      name: 'community_test_result_recorded',
      properties: {
        ...same,
        community_test_result: 'Not Met',
        community_is_correction: false,
        [`$feature/${experiment.experiment_id}`]: 'B',
      },
    });
    expect(testEvent('segment', experiment, { result: 'met', correction: true })).toEqual({
      name: 'Community: Test result',
      properties: { ...same, result: 'Met', correction: true },
    });
  });
});

describe.skipIf(databaseUrl() === null)('outcome tests in analytics sinks', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `analytics:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  const connectorFor = () => amplitudeConnector as unknown as Connector;
  type Sent = {
    event_type: string;
    user_id: string;
    time: number;
    insert_id: string;
    event_properties: Record<string, unknown>;
  };
  async function fixture(config: Record<string, unknown> = { outcome_tests: true }) {
    const ws = await seedWorkspace(t.system);
    const events: Sent[] = [];
    const paths: string[] = [];
    const runtime: SinkRuntime = {
      connectorFor,
      amplitudeFetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        paths.push(path);
        if (path !== '/identify')
          events.push(...((JSON.parse(String(init?.body ?? '{}')).events ?? []) as Sent[]));
        return Response.json({ code: 200 });
      },
    };
    const { connection, sink, plan } = await t.db.tenant(ws, async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'amplitude',
          config: { connector: 'amplitude', region: 'eu' },
          credentials: { apiKey: 'test-api-key', secretKey: 'test-secret-key' },
        },
        connectorFor(),
      );
      const { id } = await createSink(tx, {
        name: 'Community analytics',
        mapping: 'amplitude',
        connectionId: connection.id,
        config: { user_key: 'member_id', ...config },
      });
      await tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, id));
      const sink = await updateSink(tx, id, { enabled: true });
      return { connection, sink, plan: await test(tx) };
    });
    const f = { ws, connection, sink, plan, events, paths, runtime };
    return f;
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  // Two groups with no action: no workflow is needed to split people.
  const test = async (tx: TenantTx, groups: object[] = [{}, {}]) => {
    const plan = await saveOutcome(
      tx,
      saveOutcomeInput.parse({
        name: 'Welcome',
        state: 'draft',
        request_key: randomUUID(),
        definition: { start: 'activity', startActivity: 'post', goal: 'contribution', hours: 24 },
      }),
    );
    await tx.execute(sql`update outcome_plans set state='active',since=now()-interval '9 days',
      definition=definition||${JSON.stringify({ groups, change: 20, people: 40 })}::jsonb where id=${plan.id}`);
    return plan.id;
  };
  const person = (f: Fixture) =>
    t.db.tenant(f.ws, async (tx) => {
      const id = randomUUID();
      const identityId = randomUUID();
      await tx.insert(schema.members).values({ id, anchorIdentityId: null });
      await tx.insert(schema.memberProfiles).values({ memberId: id, attrs: { name: 'Ada' } });
      await tx.insert(schema.identities).values({
        id: identityId,
        connectionId: f.connection.id,
        memberId: id,
        sourceKind: 'github',
        externalId: identityId,
      });
      await tx
        .update(schema.members)
        .set({ anchorIdentityId: identityId })
        .where(eq(schema.members.id, id));
      return id;
    });
  async function join(f: Fixture, memberId?: string, days = 2) {
    const id = memberId ?? (await person(f));
    await t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`select enrol_outcome_for_holder(p,${id}::uuid,gen_random_uuid(),null,null,now()-${days}*interval '1 day',${id}::uuid)
        from outcome_plans p where p.id=${f.plan}`),
    );
    return id;
  }
  const settle = (f: Fixture, member: string, state: string) =>
    t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`update outcome_cases set state=${state},
        observed_at=case when ${state}='met' then started_at+interval '3 hours' end where member_id=${member}`),
    );
  const entry = async (f: Fixture, member: string) => {
    const [row] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.outcomeCases).where(eq(schema.outcomeCases.memberId, member)),
    );
    if (!row) throw new Error('No entry');
    return row;
  };
  const sweep = (f: Fixture) => t.db.tenant(f.ws, (tx) => sweepTestEntries(tx));
  async function send(f: Fixture, rows: { deliveryId?: string; id?: string }[]) {
    const out = [];
    for (const row of rows)
      out.push(await deliverSink(t.db, f.ws, (row.deliveryId ?? row.id) as string, f.runtime));
    return out;
  }
  async function backfill(f: Fixture) {
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    for (let n = 0; n < 20; n++) {
      const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id, {}));
      await send(f, page.deliveries);
      if (page.done) return;
    }
    throw new Error('The backfill did not finish');
  }

  it('sends the group after the person, then their result and each correction', async () => {
    const f = await fixture();
    const member = await join(f);
    const { created } = await sweep(f);
    expect(created).toHaveLength(2);
    expect((await sweep(f)).created).toEqual([]);
    expect(await send(f, created)).toMatchObject([{ status: 'sent' }, { status: 'sent' }]);
    expect(f.paths[0]).toBe('/identify');
    const e = await entry(f, member);
    const variant = 'AB'[e.groupIndex as number];
    const experiment = {
      experiment_id: `${f.plan}-1`,
      experiment_name: 'Welcome',
      variation_id: variant,
      variation_name: 'No action',
    };
    expect(f.events).toMatchObject([
      {
        event_type: '$exposure',
        user_id: member,
        time: e.startedAt.getTime(),
        event_properties: {
          ...experiment,
          flag_key: f.plan,
          experiment_key: `${f.plan}-1`,
          variant,
        },
      },
    ]);

    // Nothing to say while the result could not be measured.
    await settle(f, member, 'incomplete');
    expect((await sweep(f)).created).toEqual([]);
    for (const state of ['met', 'missed', 'incomplete', 'met']) {
      await settle(f, member, state);
      const next = (await sweep(f)).created;
      expect(next).toHaveLength(1);
      expect(await send(f, next)).toMatchObject([{ status: 'sent' }]);
    }
    const results = f.events.slice(1);
    expect(
      results.map((r) => [
        r.event_type,
        r.event_properties['Community Test Result'],
        r.event_properties['Community Is Correction'],
      ]),
    ).toEqual([
      ['Community: Test Result Recorded', 'Met', false],
      ['Community: Test Result Recorded', 'Not Met', true],
      ['Community: Test Result Recorded', 'Unknown', true],
      ['Community: Test Result Recorded', 'Met', true],
    ]);
    expect(results[0]).toMatchObject({
      time: e.startedAt.getTime() + 3 * 3_600_000,
      event_properties: experiment,
    });
    expect(new Set(f.events.map((r) => r.insert_id)).size).toBe(5);
  });

  it('marks nothing unless a live sink asks, and only for a test', async () => {
    const f = await fixture({});
    const quiet = await join(f);
    expect((await entry(f, quiet)).sinkDue).toBe(false);
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { user_key: 'member_id', outcome_tests: true } }),
    );
    const member = await join(f);
    expect((await entry(f, member)).sinkDue).toBe(true);
    // A result reaches a sink that missed the start, with the group first.
    await settle(f, quiet, 'missed');
    const { created } = await sweep(f);
    expect(created.filter((r) => r.memberId === quiet).map((r) => r.analyticsEvent?.type)).toEqual([
      undefined,
      'Community: Test joined',
      'Community: Test result',
    ]);
    // Rechecked when sent.
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { user_key: 'member_id' } }),
    );
    await send(f, created);
    expect(f.events).toEqual([]);

    await t.db.tenant(f.ws, async (tx) => {
      await updateSink(tx, f.sink.id, { config: { user_key: 'member_id', outcome_tests: true } });
      f.plan = await test(tx, [{}]);
    });
    expect((await entry(f, await join(f))).sinkDue).toBe(false);
  });

  it('is delivered by the sink sweep, page by page', async () => {
    const f = await fixture();
    await join(f);
    await join(f);
    const sent: { deliveryId?: string }[] = [];
    const ctx = {
      db: t.db,
      now: () => new Date(),
      log: vi.fn(),
      jobId: 'test',
      jobName: 'sync.sweep',
      enqueue: async (_job: unknown, payload: { deliveryId?: string }) => {
        sent.push(payload);
      },
    } as unknown as JobContext;
    const { sweep: job } = sinkJobs(f.runtime);
    await job.run({ workspaceId: f.ws, prune: false }, ctx);
    expect(ctx.log).not.toHaveBeenCalledWith('sink: test entries failed', expect.anything());
    expect(sent.filter((row) => row.deliveryId)).toHaveLength(4);
    await send(f, sent);
    expect(f.events.map((e) => e.event_type)).toEqual(['$exposure', '$exposure']);
    await job.run({ workspaceId: f.ws, prune: false }, ctx);
    expect(sent).toHaveLength(4);
  });

  it('leaves out people the sink does not select and clears their mark', async () => {
    const f = await fixture();
    const segmentId = randomUUID();
    const [inside, outside] = [await person(f), await person(f)];
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.segments).values({ id: segmentId, name: 'Customers' });
      await tx.insert(schema.segmentMemberships).values({ segmentId, memberId: inside });
      await updateSink(tx, f.sink.id, { filter: { segmentId } });
    });
    await join(f, inside);
    await join(f, outside);
    const { created } = await sweep(f);
    expect(new Set(created.map((r) => r.memberId))).toEqual(new Set([inside]));
    expect((await entry(f, outside)).sinkDue).toBe(false);
  });

  it('backfills running tests once, and sends again what was skipped', async () => {
    const f = await fixture({});
    const [met, waiting] = [await join(f), await join(f, undefined, 0)];
    await settle(f, met, 'met');
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { user_key: 'member_id', outcome_tests: true } }),
    );
    const preview = () => t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id));
    expect(await preview()).toEqual({ users: 2, events: 3, groups: 0 });
    await backfill(f);
    const kinds = () => f.events.map((e) => [e.user_id, e.event_type]).sort();
    const all = [
      [met, '$exposure'],
      [met, 'Community: Test Result Recorded'],
      [waiting, '$exposure'],
    ].sort();
    expect(kinds()).toEqual(all);
    expect((await preview()).events).toBe(0);
    await backfill(f);
    expect(f.events).toHaveLength(3);

    await t.db.tenant(f.ws, (tx) =>
      tx.execute(
        sql`update sink_deliveries set status='skipped',far_id=null where analytics_event is not null`,
      ),
    );
    f.events.length = 0;
    expect((await preview()).events).toBe(3);
    await backfill(f);
    expect(kinds()).toEqual(all);
  });

  it('sends a result for merged accounts to the member who holds them', async () => {
    const f = await fixture();
    const [a, b] = [await join(f), await person(f)];
    await send(f, (await sweep(f)).created);
    // The survivor is the member with more history.
    await t.db.tenant(f.ws, async (tx) => {
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
        select ${f.connection.id}::uuid,i.id,gen_random_uuid(),'issue',now() from identities i,generate_series(1,2) where i.member_id=${b}`);
      expect(await mergeMembers(tx, { memberId: b, otherMemberId: a })).toMatchObject({
        memberId: b,
      });
    });
    await settle(f, a, 'missed');
    const { created } = await sweep(f);
    expect(new Set(created.map((r) => r.memberId))).toEqual(new Set([b]));
  });

  it('forgets the entry and result of an erased member', async () => {
    const f = await fixture();
    const member = await join(f);
    await send(f, (await sweep(f)).created);
    await settle(f, member, 'met');
    const { created } = await sweep(f);
    await redactMember(t.db, f.ws, { memberId: member, reason: 'request' });
    await send(f, created);
    expect(f.events).toHaveLength(1);
    expect((await sweep(f)).created).toEqual([]);
  });
});
