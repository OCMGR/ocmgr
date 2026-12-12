import { schema, type TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { exportMemberPages } from '../src/exports.js';
import { getOrganisation } from '../src/organisations.js';
import { listPresence } from '../src/presence.js';
import { communityPulse } from '../src/pulse.js';
import { listActivity, searchMemberIds, searchMembers } from '../src/query.js';
import { previewSegment } from '../src/segment-surface.js';
import { segmentMemberCounts } from '../src/v2-queries.js';

const company = { filter: { field: 'contact.company', op: 'is', value: 'Acme' } } as const;
function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error('Missing fixture value');
  return value;
}
function text(query: string | SQLWrapper): string {
  return typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
}
describe.skipIf(databaseUrl() === null)('read profile joins under stale tenant estimates', () => {
  let t: TestDatabase;
  let current: string;
  let unseen: string;
  let activityDay: string;
  const ids = new Map<string, string[]>();
  const segments = new Map<string, string>();
  async function seed() {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      await tx.execute(
        sql`insert into members(id,created_at) select gen_random_uuid(), '2026-01-01'::timestamptz + n*interval '1 microsecond' from generate_series(1,605)n`,
      );
      const own = (
        await tx.execute<{ id: string }>(sql`select id from members order by created_at,id`)
      ).rows.map((r) => r.id);
      ids.set(ws, own);
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id,first_seen,last_seen)
     select ${conn}::uuid,'github',m.id::text||':'||n,m.id,'2026-01-01'::timestamptz,
       '2026-09-01'::timestamptz+n*interval '1 hour' from members m cross join generate_series(1,2)n where m.id<>${own[604]}::uuid`);
      await tx.execute(sql`insert into member_profiles(member_id,attrs) select id,
     jsonb_build_object('company','Acme','name','Person','email','private@example.test','location_city','London','location_country','United Kingdom') from members where id<>${own[604]}::uuid`);
      // Keep pulse fixtures inside its rolling 28-day window as the calendar advances.
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select connection_id,id::text,id,'comment',${activityDay}::timestamptz from identities`);
      const [segment] = await tx
        .insert(schema.segments)
        .values({ name: 'Acme', definition: company })
        .returning({ id: schema.segments.id });
      if (!segment) throw Error('Missing segment');
      segments.set(ws, segment.id);
      await tx
        .insert(schema.segmentMembers)
        .values({ segmentId: segment.id, memberId: required(own[0]) });
      await tx.execute(
        sql`insert into organisations(key,kind,name,member_count) values('domain:acme.test','email_domain','Acme',605)`,
      );
      await tx.execute(
        sql`insert into organisation_members(organisation_id,member_id) select o.id,m.id from organisations o cross join members m`,
      );
      await tx.execute(
        sql`insert into presence_days(connection_id,identity_id,day,basis) select connection_id,id,${activityDay}::date,'daily_active' from identities`,
      );
    });
    return ws;
  }
  beforeAll(async () => {
    t = await freshDatabase();
    activityDay = (await t.superuser.query('select (current_date - 1)::text as day')).rows[0].day;
    await t.superuser.query(
      'alter table members set(autovacuum_enabled=false); alter table identities set(autovacuum_enabled=false); alter table member_profiles set(autovacuum_enabled=false); alter table activity_events set(autovacuum_enabled=false)',
    );
    current = await seed();
    await t.superuser.query(
      'analyze members; analyze identities; analyze member_profiles; analyze activity_events',
    );
    unseen = await seed();
  });
  afterAll(async () => {
    await t?.close();
  });
  it.each(['healthy', 'unseen'] as const)(
    'preserves search cursors and ID export in %s tenants',
    async (state) => {
      const ws = state === 'healthy' ? current : unseen;
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const page = await searchMembers(tx, { company: 'Acme', limit: 10 });
        const queries = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(page.total).toBe(604);
        expect(page.members).toHaveLength(10);
        expect(
          queries.some((q) => q.includes('count(*)::int as n') && q.includes('left join lateral')),
        ).toBe(state === 'unseen');
        expect(page.members.every((m) => m.identityCount === 2)).toBe(true);
        expect(JSON.stringify(page.members)).not.toContain('private@example.test');
        const ordered = required(ids.get(ws)).slice(0, 604).sort();
        expect(page.members.map((m) => m.memberId)).toEqual(ordered.slice(0, 10));
        const next = await searchMembers(tx, {
          company: 'Acme',
          limit: 10,
          cursor: required(page.nextCursor),
        });
        expect(next.members.map((m) => m.memberId)).toEqual(ordered.slice(10, 20));
        expect(await searchMemberIds(tx, { company: 'Acme' })).toEqual(
          required(ids.get(ws)).slice(0, 604),
        );
        expect(await searchMemberIds(tx, { query: 'Absent' })).toEqual([]);
      });
    },
  );
  it('retains healthy and unfiltered plans and skips explicit-only segment preflight', async () => {
    await t.db.tenant(unseen, async (tx) => {
      const capture = vi.spyOn(tx, 'execute');
      expect((await searchMembers(tx)).total).toBe(605);
      // Search hydration independently checks account/link statistics. An
      // unfiltered search still needs no member/profile estimate preflight.
      const searchPlans = capture.mock.calls
        .map(([q]) => text(q))
        .filter((q) => q.includes('explain (format json)'));
      expect(searchPlans.length).toBeGreaterThan(0);
      expect(searchPlans.every((q) => /from "(?:identities|links)"/.test(q))).toBe(true);
      capture.mockClear();
      expect(await searchMemberIds(tx)).toHaveLength(605);
      expect(
        (
          await segmentMemberCounts(tx, [{ id: required(segments.get(unseen)), definition: {} }])
        ).get(required(segments.get(unseen))),
      ).toBe(1);
      const queries = capture.mock.calls.map(([q]) => text(q));
      capture.mockRestore();
      expect(queries.some((q) => q.includes('explain (format json)'))).toBe(false);
    });
  });
  it.each(['healthy', 'unseen'] as const)(
    'preserves preview aggregates, missing profiles and segment unions in %s tenants',
    async (state) => {
      const ws = state === 'healthy' ? current : unseen;
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const preview = await previewSegment(tx, company);
        const counts = await segmentMemberCounts(tx, [
          { id: required(segments.get(ws)), definition: company },
        ]);
        const queries = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(preview.count).toBe(604);
        expect(preview.sample.map((m) => m.memberId)).toEqual(
          required(ids.get(ws)).slice(0, 604).sort().slice(0, 10),
        );
        expect(
          preview.sample.every(
            (m) =>
              m.identityCount === 2 &&
              m.sources.join() === 'github' &&
              m.lastSeen === '2026-09-01T02:00:00.000Z',
          ),
        ).toBe(true);
        expect(JSON.stringify(preview.sample)).not.toContain('private@example.test');
        expect(counts.get(required(segments.get(ws)))).toBe(604);
        expect(queries.some((q) => q.includes('left join lateral'))).toBe(state === 'unseen');
        const empty = await previewSegment(tx, {
          filter: { field: 'contact.company', op: 'is', value: 'Absent' },
        });
        expect(empty).toEqual({
          count: 0,
          sample: [],
          teamExcluded: 0,
          sentence: 'company is Absent',
        });
      });
    },
  );
  it('pages filtered exports without losing microsecond ordering or reading another tenant', async () => {
    const got: string[] = [];
    const lengths: number[] = [];
    for await (const page of exportMemberPages((fn) => t.db.tenant(unseen, fn), {
      company: 'Acme',
    })) {
      lengths.push(page.length);
      got.push(...page.map((m) => m.memberId));
      expect(page.every((m) => m.identities.length === 2)).toBe(true);
    }
    expect(lengths).toEqual([500, 104]);
    expect(got).toEqual(required(ids.get(unseen)).slice(0, 604));
    expect(got.some((id) => required(ids.get(current)).includes(id))).toBe(false);
  });
  it.each(['healthy', 'unseen'] as const)(
    'preserves organisation people and deduplicated presence in %s tenants',
    async (state) => {
      const ws = state === 'healthy' ? current : unseen;
      await t.db.tenant(ws, async (tx) => {
        const org = await getOrganisation(tx, 'domain:acme.test', { limit: 10 });
        expect(org.people.map((m) => m.memberId)).toEqual(
          required(ids.get(ws)).slice().sort().slice(0, 10),
        );
        const presence = await listPresence(tx, {
          from: activityDay,
          to: activityDay,
          limit: 10,
        });
        expect(presence.days.map((m) => m.memberId)).toEqual(
          required(ids.get(ws)).slice(0, 604).sort().reverse().slice(0, 10),
        );
        expect(presence.days.every((m) => m.daysVisited === 1 && m.contributions === 2)).toBe(true);
      });
    },
  );
  it('keeps profile-less and identity-less members in negative preview and export filters', async () => {
    const filter = { field: 'contact.name', op: 'is_empty' } as const;
    const preview = await t.db.tenant(unseen, (tx) => previewSegment(tx, { filter }));
    expect(preview).toMatchObject({
      count: 1,
      sample: [{ memberId: required(ids.get(unseen))[604], identityCount: 0, sources: [] }],
    });
    const output = [];
    for await (const page of exportMemberPages((fn) => t.db.tenant(unseen, fn), { filter }))
      output.push(...page);
    expect(output).toMatchObject([
      { memberId: required(ids.get(unseen))[604], attrs: {}, identities: [] },
    ]);
  });
  it.each(['healthy', 'unseen'] as const)(
    'hydrates bounded activity actors in %s tenants without personal fields',
    async (state) => {
      const ws = state === 'healthy' ? current : unseen;
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await listActivity(tx, { include: ['actor'], limit: 200 });
        const queries = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.events).toHaveLength(200);
        expect(result.events.every((e) => e.actorName === 'Person')).toBe(true);
        expect(JSON.stringify(result.events)).not.toContain('private@example.test');
        expect(queries.some((q) => q.includes('left join lateral'))).toBe(state === 'unseen');
      });
    },
  );
  it.each([
    ['on', 'on'],
    ['off', 'on'],
    ['on', 'off'],
    ['off', 'off'],
  ] as const)(
    'restores presence jit=%s/nestloop=%s and preserves windows and cursors',
    async (jit, nestloop) => {
      await t.db.tenant(unseen, async (tx) => {
        await tx.execute(
          sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
        );
        const first = await listPresence(tx, { from: activityDay, to: activityDay, limit: 10 });
        expect(first.perDay).toEqual([{ day: activityDay, members: 604 }]);
        const next = await listPresence(tx, {
          from: activityDay,
          to: activityDay,
          limit: 10,
          cursor: required(first.nextCursor),
        });
        expect(next.perDay).toBeUndefined();
        expect(next.days.map((d) => d.memberId)).toEqual(
          required(ids.get(unseen)).slice(0, 604).sort().reverse().slice(10, 20),
        );
        expect(
          (await listPresence(tx, { from: activityDay, to: activityDay, quiet: true })).days,
        ).toEqual([]);
        expect(
          (await listPresence(tx, { from: activityDay, to: activityDay, minDays: 2 })).days,
        ).toEqual([]);
        const own = required(first.days[0]);
        const selected = await listPresence(tx, {
          from: activityDay,
          to: activityDay,
          memberId: own.memberId,
          connectionId: own.connectionId,
        });
        expect(selected.days).toEqual([own]);
        await communityPulse(tx);
        const settings = (
          await tx.execute(
            sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`,
          )
        ).rows;
        expect(settings).toEqual([{ jit, nestloop }]);
      });
    },
  );
  it('preserves the presence SQL error and restores settings through savepoint rollback and pool reuse', async () => {
    const initial = (
      await t.pool.query(
        "select current_setting('jit') jit,current_setting('enable_nestloop') nestloop",
      )
    ).rows;
    await t.db.tenant(unseen, async (tx) => {
      await tx.execute(
        sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
      );
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: tx.workspaceId }) as TenantTx;
          const broken = new Proxy(tenant, {
            get(target, key, receiver) {
              if (key === 'execute')
                return (query: string | SQLWrapper) =>
                  target.execute(text(query).includes('with daily as') ? sql`select 1/0` : query);
              return Reflect.get(target, key, receiver);
            },
          });
          await listPresence(broken, { from: activityDay, to: activityDay });
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect(
        (
          await tx.execute(
            sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`,
          )
        ).rows,
      ).toEqual([{ jit: 'on', nestloop: 'on' }]);
    });
    expect(
      (
        await t.pool.query(
          "select current_setting('jit') jit,current_setting('enable_nestloop') nestloop",
        )
      ).rows,
    ).toEqual(initial);
  });
  it.each(['healthy', 'unseen'] as const)(
    'keeps one pulse snapshot, source and team coverage in %s tenants',
    async (state) => {
      const ws = state === 'healthy' ? current : unseen;
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const pulse = await communityPulse(tx, 'github');
        const queries = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(pulse.events).toBe(1208);
        expect(pulse.activeMembers).toBe(604);
        expect(pulse.mappedMembers).toBe(604);
        expect(pulse.histogram.reduce((sum, n) => sum + n, 0)).toBe(1208);
        expect(pulse.recentEvents).toHaveLength(6);
        expect(queries.some((q) => q.includes('set_config('))).toBe(state === 'unseen');
        expect(queries.filter((q) => q.includes('place_counts'))).toHaveLength(1);
        expect(queries.find((q) => q.includes('offset 49'))).toContain('desc nulls last');
        expect((await communityPulse(tx, 'slack')).events).toBe(0);
        await expect(
          tx.transaction(async (inner) => {
            const tenant = Object.assign(inner, { workspaceId: tx.workspaceId }) as TenantTx;
            const [tag] = await inner
              .insert(schema.tags)
              .values({ name: 'team' })
              .returning({ id: schema.tags.id });
            await inner
              .insert(schema.memberTags)
              .values({ tagId: required(tag).id, memberId: required(required(ids.get(ws))[0]) });
            const reduced = await communityPulse(tenant);
            expect(reduced.events).toBe(1206);
            expect(reduced.activeMembers).toBe(603);
            expect(reduced.mappedMembers).toBe(603);
            throw Error('Rollback fixture tag');
          }),
        ).rejects.toThrow('Rollback fixture tag');
      });
    },
  );
  it('keeps the pulse SQL error and caller settings when its snapshot fails', async () => {
    await t.db.tenant(unseen, async (tx) => {
      await tx.execute(
        sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
      );
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: tx.workspaceId }) as TenantTx;
          const broken = new Proxy(tenant, {
            get(target, key, receiver) {
              if (key === 'execute')
                return (query: string | SQLWrapper) =>
                  target.execute(text(query).includes('place_counts') ? sql`select 1/0` : query);
              return Reflect.get(target, key, receiver);
            },
          });
          await communityPulse(broken);
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect(
        (
          await tx.execute(
            sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`,
          )
        ).rows,
      ).toEqual([{ jit: 'on', nestloop: 'on' }]);
    });
  });
});
