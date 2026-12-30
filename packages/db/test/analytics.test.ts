import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

const views = [
  'members',
  'activity',
  'segment_memberships',
  'organisations',
  'segments',
  'tags',
  'connections',
  'daily_activity',
  'member_months',
  'usage_days',
  'events',
  'presence',
  'threads',
  'event_rsvps',
  'event_attendance',
  'contribution_days',
  'thread_firsts',
];
describe.skipIf(databaseUrl() === null)('analytics role boundaries', () => {
  let t: TestDatabase;
  let a: string;
  let b: string;
  beforeAll(async () => {
    t = await freshDatabase();
    a = await seedWorkspace(t.system);
    b = await seedWorkspace(t.system);
    for (const [i, ws] of [a, b].entries())
      await t.superuser.query(
        "insert into usage_days(workspace_id,day,metric,count) values ($1,current_date,'events_in',$2)",
        [ws, i + 1],
      );
    for (const ws of [a, b])
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        const member = await seedIdentity(tx, c, { activity: 2 });
        await tx.insert(schema.communityEvents).values({
          connectionId: c,
          externalId: `event-${ws}`,
          threadRef: `event:${ws}`,
          title: 'Community event',
          startsAt: new Date('2026-09-01T12:00:00Z'),
          venue: 'online',
          status: 'scheduled',
        });
        await tx.insert(schema.eventRsvpObservations).values({
          connectionId: c,
          identityId: member.id,
          ingestRunId: await seedIngestRun(tx, c),
          threadRef: `event:${ws}`,
          rsvpStatus: 'yes',
          basis: 'circle_roster_listed',
          observedAt: new Date('2026-09-01T12:00:00Z'),
        });
        const circle = await seedConnection(tx, 'circle');
        const [account] = await tx
          .insert(schema.identities)
          .values({
            connectionId: circle,
            externalId: '42:user:77',
            sourceKind: 'circle',
            memberId: member.memberId,
          })
          .returning();
        if (!account) throw new Error('missing Circle account');
        await tx.insert(schema.attendanceObservations).values({
          connectionId: circle,
          identityId: account.id,
          ingestRunId: await seedIngestRun(tx, circle),
          eventId: '30',
          spaceId: '5',
          observedAt: new Date('2026-09-01T14:00:00Z'),
          basis: 'circle_attended_live_event_workflow',
        });
        // A reader's day and a titled thread, per tenant.
        await tx.insert(schema.presenceDays).values({
          connectionId: c,
          identityId: member.id,
          day: '2026-09-01',
          basis: 'daily_active',
        });
        await tx.insert(schema.threadFacts).values({
          connectionId: c,
          threadRef: `slack:C1:${ws}`,
          title: 'A thread',
          origin: 'site',
          postedAt: new Date('2026-09-01T12:00:00Z'),
          rootIdentityId: member.id,
          source: 'tightknit',
        });
        // A threaded event, for analytics.thread_firsts.
        await tx.insert(schema.activityEvents).values({
          connectionId: c,
          externalId: `threaded-${ws}`,
          identityId: member.id,
          type: 'message',
          occurredAt: new Date('2026-09-01T12:00:00Z'),
          threadRef: `slack:C1:${ws}`,
        });
        const [tag] = await tx
          .insert(schema.tags)
          .values({ name: `tag-${ws}` })
          .returning();
        const [segment] = await tx
          .insert(schema.segments)
          .values({ name: `segment-${ws}` })
          .returning();
        const [org] = await tx
          .insert(schema.organisations)
          .values({ key: `github:${ws}`, kind: 'github_org', name: ws })
          .returning();
        if (!tag || !segment || !org) throw new Error('missing seeded labels');
        await tx.insert(schema.memberTags).values({ memberId: member.memberId, tagId: tag.id });
        await tx
          .insert(schema.segmentMemberships)
          .values({ memberId: member.memberId, segmentId: segment.id });
        await tx
          .insert(schema.organisationMembers)
          .values({ memberId: member.memberId, organisationId: org.id });
      });
    await t.db.tenant(a, (tx) => tx.execute(sql`select analytics_private.refresh()`));
  });
  afterAll(async () => t?.close());
  it('refreshes exactly the three live rollups, retaining the legacy views', async () => {
    const live = ['daily_activity', 'member_months', 'contribution_weeks_v5'];
    const legacy = ['contribution_weeks', 'contribution_weeks_v2'];
    const definition = await t.superuser.query<{ body: string }>(
      "select prosrc as body from pg_proc where oid = 'analytics_private.refresh()'::regprocedure",
    );
    expect(
      [...(definition.rows[0]?.body ?? '').matchAll(/'analytics_private\.(\w+)'/g)].map(
        (match) => match[1],
      ),
    ).toEqual(live);

    // Force the initial-population branch, then the concurrent branch. The
    // Simulate an upgrade with populated legacy views and an empty live set.
    for (const name of legacy) {
      await t.superuser.query(`refresh materialized view analytics_private.${name}`);
      const { rows } = await t.superuser.query(
        `select 1 from analytics_private.${name} where workspace_id=$1 limit 1`,
        [a],
      );
      expect(rows, name).toHaveLength(1);
    }
    for (const name of [...live].reverse())
      await t.superuser.query(`refresh materialized view analytics_private.${name} with no data`);
    for (let attempt = 0; attempt < 2; attempt++) {
      await t.db.tenant(a, (tx) => tx.execute(sql`select analytics_private.refresh()`));
      const rollups = await t.superuser.query<{ relname: string; relispopulated: boolean }>(
        `select relname, relispopulated from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'analytics_private' and c.relkind = 'm' order by relname`,
      );
      expect(rollups.rows).toEqual(
        [...live, ...legacy].sort().map((relname) => ({
          relname,
          relispopulated: live.includes(relname),
        })),
      );
      for (const name of live) {
        const rows = await t.superuser.query<{ n: number }>(
          `select count(*)::int as n from analytics_private.${name} where workspace_id = $1`,
          [a],
        );
        expect(rows.rows[0]?.n, name).toBeGreaterThan(0);
      }
    }
  });
  async function assertBarriers() {
    const r = await t.superuser.query(
      "select relname,reloptions from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='analytics'",
    );
    expect(r.rows.map((row) => row.relname).sort()).toEqual([...views].sort());
    for (const row of r.rows)
      expect(row.reloptions, row.relname).toContain('security_barrier=true');
  }
  it('requires every barrier, including a negative control', async () => {
    await assertBarriers();
    await t.superuser.query('alter view analytics.members set (security_barrier=false)');
    try {
      await expect(assertBarriers()).rejects.toThrow();
    } finally {
      await t.superuser.query('alter view analytics.members set (security_barrier=true)');
    }
  });
  it('reaches every view with disjoint tenants and no personal columns', async () => {
    for (const view of views) {
      const answers = [];
      for (const ws of [a, b])
        answers.push(
          await t.db.analyst(ws, (tx) => tx.execute(sql.raw(`select * from analytics.${view}`))),
        );
      if (view === 'usage_days') {
        expect(answers[0]?.rows[0]?.count).toBe('1');
        expect(answers[1]?.rows[0]?.count).toBe('2');
      }
      for (const field of answers[0]?.fields ?? [])
        expect(field.name).not.toMatch(/email|url|handle|location|payload|body|ref$/);
      expect(answers[0]?.rows.length, view).toBeGreaterThan(0);
      expect(answers[1]?.rows.length, view).toBeGreaterThan(0);
      const firstIds = new Set(
        answers[0]?.rows.flatMap((r) =>
          Object.entries(r)
            .filter(([k, v]) => k.endsWith('_id') && typeof v === 'string')
            .map(([, v]) => v),
        ),
      );
      const secondIds = answers[1]?.rows.flatMap((r) =>
        Object.entries(r)
          .filter(([k, v]) => k.endsWith('_id') && typeof v === 'string')
          .map(([, v]) => v),
      );
      expect(
        secondIds?.some((id) => firstIds.has(id)),
        view,
      ).toBe(false);
    }
  });
  it('has no base-table or rollup grants, no owner membership and no extra application schema', async () => {
    const tables = await t.superuser.query(
      "select n.nspname,c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','analytics_private') and c.relkind in ('r','m','p')",
    );
    for (const row of tables.rows) {
      const name = `${row.nspname}.${row.relname}`;
      const r = await t.superuser.query(
        "select has_table_privilege('ocmgr_analyst',$1,'SELECT') as allowed",
        [name],
      );
      expect(r.rows[0].allowed, name).toBe(false);
      await expect(
        t.db.analyst(a, (tx) => tx.execute(sql.raw(`select * from ${name} limit 0`))),
      ).rejects.toThrow();
    }
    const roles = await t.superuser.query(
      "select rolname,rolcanlogin,rolbypassrls,rolsuper,rolinherit from pg_roles where rolname in ('ocmgr_analytics','ocmgr_analyst')",
    );
    for (const r of roles.rows) {
      expect(r.rolcanlogin).toBe(false);
      expect(r.rolbypassrls).toBe(false);
      expect(r.rolsuper).toBe(false);
      expect(r.rolinherit).toBe(false);
    }
    const r = await t.superuser.query(
      "select pg_has_role('ocmgr_analyst','ocmgr_analytics','MEMBER') as member,has_schema_privilege('ocmgr_analyst','public','USAGE') as public",
    );
    expect(r.rows[0]).toEqual({ member: false, public: false });
  });
  it('sets real transaction bounds and times out', async () => {
    await t.db.analyst(a, async (tx) => {
      for (const [key, value] of [
        ['statement_timeout', '5s'],
        ['transaction_read_only', 'on'],
        ['default_transaction_read_only', 'on'],
        ['work_mem', '16MB'],
        ['search_path', 'analytics'],
      ]) {
        const r = await tx.execute(sql.raw(`show ${key}`));
        expect(Object.values(r.rows[0] ?? {})[0]).toBe(value);
      }
    });
    await expect(t.db.analyst(a, (tx) => tx.execute(sql`select pg_sleep(6)`))).rejects.toThrow();
  }, 10000);
});
