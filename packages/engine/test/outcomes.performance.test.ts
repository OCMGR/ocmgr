import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import type { EventsClient, PublishInput } from '@ocmgr/events';
import { recordEvent } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { redactMember } from '../src/redact.js';
import {
  changeSignalWebhook,
  createSignalWebhook,
  drainSignals,
  listSignalWebhooks,
  signalSubject,
  webhookInput,
} from '../src/signal-webhooks.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('outcome measurement', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('preserves the exact tracking cutoff on rename and uses database time on reactivation', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const input = saveOutcomeInput.parse({
        name: 'Return',
        state: 'active',
        request_key: randomUUID(),
        definition: { start: 'first', goal: 'contribution', hours: 24 },
      });
      const { id, revision } = await saveOutcome(tx, input);
      const edit = { ...input, id, revision, name: 'Next visit' };
      await tx.execute(
        sql`update outcome_plans set since='2026-01-01T00:00:00.123456Z' where id=${id}`,
      );
      await saveOutcome(tx, { ...edit, request_key: randomUUID() });
      const exact = await tx.execute(
        sql`select since='2026-01-01T00:00:00.123456Z'::timestamptz as unchanged from outcome_plans where id=${id}`,
      );
      expect.soft(exact.rows[0]?.unchanged).toBe(true);
      await saveOutcome(tx, { ...edit, state: 'paused', request_key: randomUUID() });
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2000-01-01T00:00:00Z'));
        await saveOutcome(tx, { ...edit, request_key: randomUUID() });
      } finally {
        vi.useRealTimers();
      }
      const resumed = await tx.execute(
        sql`select since between now() and clock_timestamp() as current from outcome_plans where id=${id}`,
      );
      expect(resumed.rows[0]?.current).toBe(true);
    });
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
          occurredAt: sql`clock_timestamp()`,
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
      const query = { id: p.id, limit: 10, measured: 'yes' as const };
      expect((await outcomeReport(tx, query, true)).counts).toMatchObject({
        met: 1,
        withoutReport: 1,
      });
      for (const [offset, timing, total] of [
        [-1, 'after', 'afterReport'],
        [0, 'same', 'sameTime'],
        [1, 'before', 'beforeReport'],
      ] as const) {
        await tx.execute(
          sql`update outcome_cases set action_at=observed_at+${offset}::int*interval '1 microsecond'`,
        );
        const report = await outcomeReport(tx, { ...query, timing }, true);
        expect(report.counts[total]).toBe(1);
        const entry = report.entries[0];
        expect(entry?.timing).toBe(timing);
        if (!entry?.observed || !entry.actionAt) throw new Error('Expected both timestamps');
        expect(Math.sign(entry.actionAt.localeCompare(entry.observed))).toBe(offset);
        expect(
          (await outcomeReport(tx, { ...query, timing: 'unreported' }, true)).entries,
        ).toHaveLength(0);
      }
    });
    await expect(
      t.db.tenant(await seedWorkspace(t.system), (tx) =>
        outcomeReport(tx, { id: p.id, limit: 1 }, true),
      ),
    ).rejects.toThrow();
  });
  it('shares activity and first-contribution work across plans while preserving their filters', async () => {
    const ws = await seedWorkspace(t.system);
    const activities = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const m = await seedIdentity(tx, connectionId);
      await tx.execute(sql`insert into outcome_plans(name,request_key,state,since,definition)
        select 'Plan '||n, n::text, case when n=13 then 'paused' else 'active' end,
          case when n=10 then '2026-01-02T00:00:00Z' else '2026-01-01T00:00:00Z' end::timestamptz,
          '{"goal":"contribution","audience":[],"hours":24,"once":true}'::jsonb ||
          case when n<=6 then '{"start":"first"}'::jsonb
               when n=11 then '{"start":"activity","startActivity":"reaction"}'::jsonb
               when n=12 then '{"start":"activity","startActivity":"message","startSource":"slack"}'::jsonb
               else '{"start":"activity","startActivity":"message","startSource":"github"}'::jsonb end
        from generate_series(1,13) n`);
      // Input order must not decide which event consumes a once-only plan.
      // Plan 10 starts at the later event, so the earlier one cannot enrol it.
      const ids = [];
      for (const day of ['2026-01-02', '2026-01-01']) {
        const [a] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId,
            identityId: m.id,
            externalId: day,
            type: 'message',
            occurredAt: new Date(day),
          })
          .returning();
        if (!a) throw Error('Missing activity');
        ids.push(a.id);
        await recordEvent(tx, {
          topic: 'activity.created',
          data: {
            member_id: m.memberId,
            identity_id: m.id,
            activity_id: a.id,
            connection_id: connectionId,
            source: 'github',
            type: 'message',
            ref: null,
            activity_at: a.occurredAt.toISOString(),
          },
        });
      }
      return ids;
    });
    const meter = measurePool(t.pool);
    await createDb(meter.pool).tenant(ws, (tx) => enrolActivities(tx, activities));
    const enrolled = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`select request_key::int n, c.activity_id
      from outcome_cases c join outcome_plans p on p.id=c.plan_id order by n`),
    );
    expect(enrolled.rows).toEqual(
      Array.from({ length: 10 }, (_, i) => ({
        n: i + 1,
        activity_id: activities[i === 9 ? 0 : 1],
      })),
    );
    expect(
      meter.statements.filter((q) => q.text.includes('enrol_outcome_for_holder')),
    ).toHaveLength(2);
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
  it('uses event-time membership for delayed starts, previews and exclusions', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const m = await seedIdentity(tx, await seedConnection(tx));
      const [tag] = await tx.insert(schema.tags).values({ name: 'Champions' }).returning();
      const [seg] = await tx.insert(schema.segments).values({ name: 'Partners' }).returning();
      if (!tag || !seg) throw new Error('missing audience');
      const plan = await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Delayed',
          state: 'active',
          request_key: randomUUID(),
          definition: {
            start: 'activity',
            startActivity: 'message',
            goal: 'contribution',
            hours: 24,
            audience: [{ type: 'tag', id: tag.id }],
          },
        }),
      );
      const record = async (key: string) =>
        tx.execute(sql`insert into activity_events(connection_id,identity_id,type,external_id,occurred_at)
        select connection_id,id,'message',${key},clock_timestamp() from identities where id=${m.id}`);
      await record('before');
      await tx.insert(schema.memberTags).values({ tagId: tag.id, memberId: m.memberId });
      await record('during');
      await tx.execute(sql`delete from member_tags where tag_id=${tag.id}`);
      await record('after');
      await tx.execute(
        sql`select enrol_outcome(p,${m.memberId},gen_random_uuid(),a.id,a.connection_id,a.occurred_at) from outcome_plans p cross join activity_events a`,
      );
      expect((await outcomeReport(tx, { id: plan.id, limit: 10 }, true)).counts.pending).toBe(1);
      const d = { ...plan.definition, once: false };
      expect(await previewOutcome(tx, { definition: d })).toMatchObject({
        candidates: 3,
        eligible: 1,
      });
      await tx.execute(
        sql`insert into member_profiles(member_id,attrs) values(${m.memberId},'{"name":"Ada"}'::jsonb) on conflict(workspace_id,member_id) do update set attrs=excluded.attrs`,
      );
      const scoped = {
        definition: {
          ...d,
          audience: [...d.audience, { type: 'segment' as const, id: seg.id, exclude: false }],
        },
      };
      const summary = await previewOutcome(tx, scoped);
      expect(summary).not.toHaveProperty('examples');
      expect(summary.breakdown).toEqual([
        { reason: 'condition:0', count: 2 },
        { reason: 'condition:1', count: 1 },
      ]);
      expect((await previewOutcome(tx, scoped, true)).examples?.[0]?.name).toBe('Ada');
      // With "any", an exclusion failed every condition rather than the first.
      expect(
        await previewOutcome(tx, { definition: { ...scoped.definition, match: 'any' } }),
      ).toMatchObject({
        breakdown: [
          { reason: 'included', count: 1 },
          { reason: 'unmatched', count: 2 },
        ],
      });
      expect(
        (await previewOutcome(tx, { definition: { ...d, audience: [], once: true } })).breakdown,
      ).toEqual([
        { reason: 'included', count: 1 },
        { reason: 'repeat', count: 2 },
      ]);
      const exclude = { type: 'segment' as const, id: seg.id, exclude: true };
      expect(
        (
          await previewOutcome(tx, {
            definition: { ...d, match: 'any', audience: [...d.audience, exclude] },
          })
        ).eligible,
      ).toBe(3);
      expect(
        (
          await previewOutcome(tx, {
            definition: { ...d, audience: [{ type: 'tag', id: tag.id, exclude: true }] },
          })
        ).eligible,
      ).toBe(2);
      await tx.execute(sql`update tags set created_at=now()-interval '6 days' where id=${tag.id}`);
      await tx.execute(
        sql`insert into activity_events(connection_id,identity_id,type,external_id,occurred_at) select connection_id,id,'message','legacy',now()-interval '2 days' from identities where id=${m.id}`,
      );
      expect((await previewOutcome(tx, { definition: d })).note).toContain('unavailable for 1');
      await recordEvent(tx, {
        topic: 'member.tagged',
        occurredAt: new Date(Date.now() - 3 * 86400000),
        data: { member_id: m.memberId, tag_id: tag.id, tag_name: tag.name },
      });
      expect(await previewOutcome(tx, { definition: d })).toMatchObject({ eligible: 2 });
      expect(
        (await previewOutcome(tx, { definition: { ...d, start: 'workflow', workflow: 'demo' } }))
          .eligible,
      ).toBe(0);
    });
  });
  it('leaves the latest results out of the trend until misses have had their first recheck', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const p = await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Return',
          state: 'active',
          request_key: randomUUID(),
          definition: { start: 'first', goal: 'contribution', hours: 24 },
        }),
      );
      const k = await seedConnection(tx),
        back = await seedIdentity(tx, k),
        away = await seedIdentity(tx, k);
      await tx.execute(
        sql`insert into activity_events(connection_id,identity_id,type,external_id,occurred_at) values (${k},${back.id},'message','return',now()-interval '3 hours')`,
      );
      // The source last ran before these deadlines, so only the success is known.
      for (const m of [back, away])
        await tx.execute(
          sql`insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,started_at,deadline,next_check)
              select id,revision,definition,gen_random_uuid(),${m.memberId},now()-interval '25 hours',now()-interval '1 hour',now() from outcome_plans where id=${p.id}`,
        );
      await evaluateOutcomes(tx);
      const report = () => outcomeReport(tx, { id: p.id, days: 7, limit: 10 }, true);
      const early = await report();
      expect(early.counts).toMatchObject({ met: 1, missed: 0, incomplete: 1 });
      expect(early.trend).toMatchObject({ candidate: { met: 0, measured: 0 }, settling: 2 });
      await tx.execute(
        sql`insert into ingest_runs(connection_id,kind,status,started_at,finished_at) values (${k},'poll','succeeded',now(),now())`,
      );
      await tx.execute(sql`update outcome_cases set next_check=now() where state='incomplete'`);
      await evaluateOutcomes(tx);
      expect((await report()).trend).toMatchObject({
        candidate: { met: 1, measured: 2 },
        settling: 0,
      });
    });
  });
  it('orders merge and split corrections per destination without exposing raw graph ids', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const k = await seedConnection(tx),
        m = await seedIdentity(tx, k),
        other = await seedIdentity(tx, k),
        third = await seedIdentity(tx, k);
      const hooks = await tx
        .insert(schema.signalWebhooks)
        .values(
          ['a', 'b'].map((name) => ({
            name,
            destination: name,
            topics: ['activity.created', 'member.merged', 'member.split'],
            filters: {},
            enabled: true,
          })),
        )
        .returning();
      await recordEvent(tx, {
        topic: 'activity.created',
        data: {
          member_id: m.memberId,
          identity_id: other.id,
          connection_id: k,
          activity_id: randomUUID(),
          activity_at: new Date().toISOString(),
          source: 'github',
          type: 'message',
          ref: null,
        },
      });
      await recordEvent(tx, {
        topic: 'member.merged',
        data: {
          member_id: m.memberId,
          merged_member_ids: [third.memberId, other.memberId],
          method: 'manual',
        },
      });
      await recordEvent(tx, {
        topic: 'member.split',
        data: {
          member_id: m.memberId,
          new_member_ids: [other.memberId, third.memberId],
          identity_ids: [third.id, other.id],
          asserted_not_same: true,
        },
      });
      const rows = await tx.select().from(schema.signalDeliveries);
      expect(rows).toHaveLength(6);
      for (const h of hooks) {
        const get = (topic: string) =>
          rows.find((r) => r.hookId === h.id && r.topic === topic)?.data;
        const ref = signalSubject(h.id, other.memberId);
        expect(get('member.merged')).toMatchObject({
          graph_revision: 1,
          merged_subject_refs: expect.arrayContaining([ref]),
        });
        expect(get('activity.created')?.identity_ref).toEqual(
          expect.stringMatching(/^[a-f0-9]{64}$/),
        );
        expect(get('member.split')).toMatchObject({
          graph_revision: 2,
          new_subject_refs: expect.arrayContaining([ref]),
          moves: expect.arrayContaining([
            { identity_ref: get('activity.created')?.identity_ref, subject_ref: ref },
          ]),
        });
        for (const raw of [
          m.memberId,
          other.memberId,
          third.memberId,
          other.id,
          third.id,
          'manual',
        ])
          expect(JSON.stringify(rows.map((r) => r.data))).not.toContain(raw);
      }
    });
  });
  it('scrubs tag periods and secondary references without recreating erased history', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const k = await seedConnection(tx),
        m = await seedIdentity(tx, k),
        other = await seedIdentity(tx, k);
      const [tag] = await tx.insert(schema.tags).values({ name: 'Champions' }).returning();
      if (!tag) throw new Error('Missing tag');
      await tx
        .insert(schema.memberTags)
        .values([m, other].map((u) => ({ memberId: u.memberId, tagId: tag.id })));
      await tx.insert(schema.signalWebhooks).values({
        name: 'History',
        destination: 'test',
        topics: ['member.split', 'subject.erased'],
        filters: {},
        enabled: true,
      });
      await recordEvent(tx, {
        topic: 'member.split',
        data: {
          member_id: other.memberId,
          new_member_ids: [m.memberId],
          identity_ids: [m.id],
          asserted_not_same: false,
        },
      });
      const plan = await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Keep unrelated rows',
          state: 'active',
          request_key: randomUUID(),
          definition: { start: 'first', goal: 'contribution', hours: 24 },
        }),
      );
      await tx.execute(
        sql`select enrol_outcome(p,i.member_id,gen_random_uuid(),null,null,clock_timestamp()) from outcome_plans p cross join identities i where p.id=${plan.id}`,
      );
      await tx.execute(
        sql`insert into signal_deliveries(hook_id,topic,member_id,data) select id,'activity.created',${other.memberId},'{}' from signal_webhooks`,
      );
      return m.memberId;
    });
    await redactMember(t.db, ws, { memberId: id, reason: 'Erase' });
    await t.db.tenant(ws, async (tx) => {
      const periods = await tx.select().from(schema.outcomeTagPeriods);
      expect(periods).toHaveLength(2);
      expect(periods.filter((p) => p.memberId === null)).toHaveLength(1);
      expect(periods.some((p) => p.memberId === id)).toBe(false);
      const rows = await tx.select().from(schema.signalDeliveries);
      const cases = await tx.select().from(schema.outcomeCases);
      expect(cases.map((c) => c.state).sort()).toEqual(['erased', 'pending']);
      expect(rows.find((r) => r.topic === 'activity.created')?.state).toBe('queued');
      expect(rows.find((r) => r.topic === 'member.split')).toMatchObject({
        state: 'erased',
        memberId: null,
        relatedMembers: null,
        data: {},
        nextTry: null,
      });
      expect(rows.find((r) => r.topic === 'subject.erased')?.data.subject_ref).toBeTruthy();
    });
  });
  it('bounds filtered historical previews across many tag changes', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const m = await seedIdentity(tx, await seedConnection(tx));
      const [tag] = await tx.insert(schema.tags).values({ name: 'History' }).returning();
      if (!tag) throw new Error('missing tag');
      const n = process.env.DATABASE_PERFORMANCE_BENCHMARK ? 5000 : 200;
      await tx.execute(sql`insert into outcome_tag_periods(member_id,tag_id,entered_at,left_at)
        select ${m.memberId},${tag.id},now()-i*interval '2 minutes',now()-(i-1)*interval '2 minutes' from generate_series(1,500) i`);
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,type,external_id,occurred_at)
        select ${m.connectionId},${m.id},'message',i::text,now()-i*interval '1 second' from generate_series(1,${n}) i`);
      const plan = saveOutcomeInput.parse({
        name: 'Recent',
        state: 'draft',
        request_key: randomUUID(),
        definition: {
          start: 'activity',
          startActivity: 'message',
          goal: 'contribution',
          hours: 24,
          once: false,
          audience: [{ type: 'tag', id: tag.id }],
        },
      });
      const before = performance.now();
      expect(await previewOutcome(tx, plan)).toMatchObject({ eligible: n, candidates: n });
      expect(performance.now() - before).toBeLessThan(5000);
    });
  });
  it('checks 200 expired cases across long run histories and a backlog of newer deliveries', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const plan = await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Return',
          state: 'active',
          request_key: randomUUID(),
          definition: { start: 'first', goal: 'contribution', hours: 24 },
        }),
      );
      const live = await seedConnection(tx);
      const broken = await seedConnection(tx);
      const n = process.env.DATABASE_PERFORMANCE_BENCHMARK ? 250 : 100;
      await tx.execute(sql`insert into connections(kind,name)
        select 'github','Source '||i from generate_series(1,48) i`);
      await tx.execute(sql`update connections set status='error' where id=${broken}`);
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,started_at,finished_at)
        select k.id,'poll',case when k.id=${broken} then 'failed' else 'succeeded' end::ingest_run_status,
          now()-i*interval '1 hour',now()-i*interval '1 hour'
        from connections k cross join lateral generate_series(0,case when k.id=${broken} then ${n * 25}::int else ${n}::int end) i`);
      const backlog = process.env.DATABASE_PERFORMANCE_BENCHMARK ? 50000 : 5000;
      await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,adapter,verified,received_at)
        select ${live},i::text,'connector',true,now() from generate_series(1,${backlog}) i`);
      await tx.execute(sql`with people as (
        insert into members(id) select gen_random_uuid() from generate_series(1,200) returning id
      )
      insert into identities(connection_id,source_kind,external_id,member_id)
      select case when row_number() over () <= 100 then ${live}::uuid else ${broken}::uuid end,
        'github',id::text,id from people`);
      await tx.execute(sql`insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,next_check)
        select p.id,p.revision,p.definition,i.member_id,i.id,now()-interval '25 hours',now()-interval '1 hour',now()
        from outcome_plans p cross join identities i where p.id=${plan.id}`);
      const before = performance.now();
      expect(await evaluateOutcomes(tx)).toBe(200);
      expect(performance.now() - before).toBeLessThan(5000);
      const { rows } = await tx.execute(
        sql`select state,count(*)::int n from outcome_cases group by state order by state`,
      );
      expect(rows).toEqual([
        { state: 'incomplete', n: 100 },
        { state: 'missed', n: 100 },
      ]);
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
