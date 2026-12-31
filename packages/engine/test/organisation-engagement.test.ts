import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics } from '../src/analytics.js';
import { exportOrganisationPages } from '../src/exports.js';
import { ingest } from '../src/ingest.js';
import { tagMember } from '../src/labels.js';
import { communityOrganisationsRelation } from '../src/organisation-community.js';
import {
  getOrganisation,
  listOrganisations,
  organisationEngagement,
  organisationsToCsv,
  rebuildOrganisations,
} from '../src/organisations.js';
import { getWorkspaceSettings, setWorkspaceSettings } from '../src/team.js';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing test fixture value');
  return value;
}

it.each([
  [0, 10, 10, 'quiet'],
  [1, 0, 1, 'quiet'],
  [2, 0, 21, 'quiet'],
  [2, 0, 20, 'warming'],
  [10, 8, 20, 'warming'],
  [9, 8, 20, 'active'],
  [8, 10, 20, 'cooling'],
  [9, 10, 20, 'active'],
  [10, 10, 20, 'active'],
] as const)('classifies a=%i p=%i m=%i as %s', (a, p, m, expected) => {
  expect(organisationEngagement(a, p, m)).toBe(expected);
});

describe.skipIf(databaseUrl() === null)('organisation contribution metrics', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function seed(
    tx: TenantTx,
    name: string,
    count: number,
    kind: 'github' | 'vanilla' | 'slack' = 'github',
  ) {
    const connection = await seedConnection(tx, kind);
    const [org] = await tx
      .insert(schema.organisations)
      .values({
        key: `domain:${randomUUID()}.test`,
        kind: 'email_domain',
        name,
        memberCount: count,
      })
      .returning();
    if (!org) throw new Error('missing organisation');
    const people = [];
    for (let n = 0; n < count; n++) {
      const [member] = await tx.insert(schema.members).values({}).returning();
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId: connection,
          sourceKind: kind,
          memberId: must(member).id,
          externalId: randomUUID(),
        })
        .returning();
      const person = must(identity);
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: person.memberId });
      people.push(person);
    }
    return { org, people, connection };
  }
  async function event(
    tx: TenantTx,
    person: { id: string; connectionId: string },
    at = sql`now() - interval '1 hour'`,
    type = 'comment',
  ) {
    await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
      values (${person.connectionId}::uuid, ${person.id}::uuid, ${randomUUID()}, ${type}, ${at})`);
  }

  it('excludes future sightings and activity from stored and live organisation windows', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      // From the database's clock, which is the one the windows compare against.
      const clock = await tx.execute<{ at: Date }>(sql`select now() + interval '40 days' as at`);
      const future = new Date(must(clock.rows[0]).at).toISOString();
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [
          {
            source: 'github',
            connectionId,
            ingestRunId,
            externalId: 'ana',
            field: 'email',
            value: 'ana@tomorrow.test',
            verified: true,
            observedAt: future,
          },
        ],
        activities: [
          {
            source: 'github',
            connectionId,
            ingestRunId,
            externalId: 'future',
            identityExternalId: 'ana',
            type: 'comment',
            payload: {},
            occurredAt: future,
          },
        ],
      });
      await rebuildOrganisations(tx);
      for (const team of [true, false]) {
        const page = await listOrganisations(tx, { team });
        expect(page.total).toBe(1);
        const org = must(page.organisations[0]);
        const counts = { members: 1, activity90d: 0, growth12w: 0, activeMembers90d: 0 };
        expect(org).toMatchObject(counts);
        expect(page.newThisMonth).toBe(0);
        expect(await getOrganisation(tx, org.id, { team })).toMatchObject(counts);
      }
    });
  });

  it('leaves future activity out of the count a CRM is sent when a company has staff in it', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const { org, people } = await seed(tx, 'Staffed', 2);
      const person = must(people[0]);
      await tagMember(tx, { memberId: must(people[1]).memberId, tag: 'team' });
      await event(tx, person);
      await event(tx, person, sql`now() + interval '40 days'`);
      const relation = await communityOrganisationsRelation(tx, await getWorkspaceSettings(tx), [
        org.id,
      ]);
      const sent = await tx.execute(sql`select o.member_count, o.activity_90d from ${relation} o`);
      expect(sent.rows).toEqual([{ member_count: 1, activity_90d: 1 }]);
      expect((await getOrganisation(tx, org.id, { team: false })).activity90d).toBe(1);
    });
  });

  it('rounds growth at half a percentage point consistently in both directions', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const [prior, current, expected] of [
        [40, 63, 58],
        [40, 17, -58],
        [8, 7, -13],
        [8, 9, 13],
        [0, 1, undefined],
      ] as const) {
        const { org } = await seed(tx, `Growth ${current}`, 0);
        await tx.execute(sql`with people as (
          insert into members(id) select gen_random_uuid() from generate_series(1,${prior + current}::int) returning id
        ) insert into organisation_members(organisation_id,member_id,first_seen)
          select ${org.id}::uuid,id,case when row_number() over(order by id)<=${prior}
            then now()-interval '100 days' else now()-interval '10 days' end from people`);
        const row = await getOrganisation(tx, org.id, { team: false });
        expect(row.growth12w).toBe(current);
        expect(row.growthPercent).toBe(expected);
      }
    });
  });

  it('counts distinct live contributors through now and assigns the 90-day cutoff only to the current window', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const { org, people: p, connection } = await seed(tx, 'Windows', 7);
      await event(tx, must(p[0]), sql`now() - interval '90 days'`);
      await event(tx, must(p[0]));
      const [second] = await tx
        .insert(schema.identities)
        .values({
          connectionId: connection,
          sourceKind: 'github',
          memberId: must(p[0]).memberId,
          externalId: randomUUID(),
        })
        .returning();
      await event(tx, must(second));
      await event(tx, must(p[1]), sql`now() - interval '180 days'`);
      await event(tx, must(p[2]), sql`now() - interval '90 days 1 microsecond'`);
      await event(tx, must(p[3]), sql`now()`);
      await event(tx, must(p[3]), sql`now() + interval '1 day'`);
      await event(tx, must(p[4]), sql`now() - interval '1 day'`, 'membership');
      await event(tx, must(p[5]));
      await event(tx, must(p[6]));
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.redacted',
        subjects: { memberId: must(p[5]).memberId, twinIdentityIds: [must(p[6]).id] },
      });
      const page = await listOrganisations(tx, { team: false });
      expect(page.organisations[0]).toMatchObject({
        activeMembers90d: 2,
        activeMembersPrev90d: 2,
        engagement: 'active',
      });
      expect(await getOrganisation(tx, org.id, { team: false })).toMatchObject({
        activeMembers90d: 2,
        activeMembersPrev90d: 2,
        teamExcluded: 0,
      });
      expect(await getOrganisation(tx, org.id)).toMatchObject({
        activeMembers90d: 2,
        activeMembersPrev90d: 2,
        teamExcluded: 0,
      });
    });
  });

  it('scopes active counts and staff-only details; includes verified-domain and tagged staff', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const { org, people } = await seed(tx, 'Staff', 2);
      for (const p of people) await event(tx, p);
      await tagMember(tx, { memberId: must(people[0]).memberId, tag: 'team' });
      await tx.insert(schema.observations).values({
        identityId: must(people[1]).id,
        field: 'email',
        value: 'staff@our.test',
        valueNorm: 'staff@our.test',
        observedAt: new Date(),
        ingestRunId: await seedIngestRun(tx, must(people[1]).connectionId),
        verified: true,
      });
      await setWorkspaceSettings(tx, { teamDomains: ['our.test'] });
      expect((await listOrganisations(tx, { team: false })).total).toBe(0);
      expect((await listOrganisations(tx, { team: true })).organisations[0]).toMatchObject({
        activeMembers90d: 2,
        engagement: 'warming',
      });
      expect(await getOrganisation(tx, org.id, { team: false })).toMatchObject({
        members: 0,
        peopleTotal: 0,
        teamExcluded: 2,
        activeMembers90d: 0,
      });
      expect(await getOrganisation(tx, org.id)).toMatchObject({
        members: 0,
        peopleTotal: 2,
        teamExcluded: 0,
        activeMembers90d: 0,
      });
      expect(await getOrganisation(tx, org.id, { team: true })).toMatchObject({
        members: 0,
        peopleTotal: 2,
        teamExcluded: 0,
        activeMembers90d: 0,
      });
    });
  });

  it.each(['withdrawn Vanilla trust', 'newer unverified Slack export'] as const)(
    'keeps weekly community trends aligned with live counts after %s',
    async (scenario) => {
      const ws = await seedWorkspace(t.system);
      const data = await t.db.tenant(ws, async (tx) => {
        const kind = scenario === 'withdrawn Vanilla trust' ? 'vanilla' : 'slack';
        const data = await seed(tx, 'Trust', 1, kind);
        const person = must(data.people[0]);
        await tx
          .update(schema.connections)
          .set({
            kind,
            config:
              kind === 'vanilla' ? { trustEmailConfirmed: true } : { connector: 'slack-export' },
          })
          .where(eq(schema.connections.id, data.connection));
        await tx.insert(schema.observations).values({
          identityId: person.id,
          field: 'email',
          value: 'staff@our.test',
          valueNorm: 'staff@our.test',
          verified: true,
          observedAt: new Date('2026-01-01'),
          ingestRunId: await seedIngestRun(tx, data.connection),
        });
        await setWorkspaceSettings(tx, { teamDomains: ['our.test'] });
        await event(tx, person, sql`now() - interval '1 microsecond'`);
        await tx.execute(sql`select analytics_private.refresh()`);
        expect((await getOrganisation(tx, data.org.id, { team: false })).activeTrend12w).toEqual(
          Array(12).fill(0),
        );
        return data;
      });
      await t.db.tenant(ws, async (tx) => {
        if (scenario === 'withdrawn Vanilla trust') {
          await tx
            .update(schema.connections)
            .set({ config: { trustEmailConfirmed: false } })
            .where(eq(schema.connections.id, data.connection));
        } else {
          await tx.insert(schema.observations).values({
            identityId: must(data.people[0]).id,
            field: 'email',
            value: 'staff@our.test',
            valueNorm: 'staff@our.test',
            verified: false,
            observedAt: new Date('2026-02-01'),
            ingestRunId: await seedIngestRun(tx, data.connection),
          });
        }
        // Policy changes must apply immediately, without rebuilding the hourly rollup.
        for (const refreshed of [false, true]) {
          if (refreshed) await tx.execute(sql`select analytics_private.refresh()`);
          const detail = await getOrganisation(tx, data.org.id, { team: false });
          expect(detail).toMatchObject({ members: 1, activeMembers90d: 1, teamExcluded: 0 });
          expect(detail.activeTrend12w).toEqual([...Array(11).fill(0), 1]);
          for (const team of [false, true]) {
            const page = await listOrganisations(tx, { team });
            expect(page.organisations[0]).toMatchObject({
              members: 1,
              activeMembers90d: 1,
              activeTrend12w: detail.activeTrend12w,
            });
          }
        }
      });
    },
  );

  it('applies aggregate filters after the community recount in mixed boolean trees', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const selected = await seed(tx, 'Selected', 2);
      const other = await seed(tx, 'Other', 2);
      await tagMember(tx, { memberId: must(selected.people[0]).memberId, tag: 'team' });
      for (const person of [...selected.people, ...other.people]) await event(tx, person);
      const search = { field: 'organisation.search', op: 'contains', value: 'Selected' };
      const oneMember = { field: 'organisation.members', op: 'eq', value: 1 };
      const read = async (filter: unknown) =>
        await listOrganisations(tx, { team: false, filter, sort: 'name' });
      const conjunct = await read({ all: [search, oneMember] });
      expect(conjunct.total).toBe(1);
      expect(conjunct.organisations[0]).toMatchObject({
        id: selected.org.id,
        members: 1,
        activeMembers90d: 1,
      });
      const either = await read({ any: [{ ...search, value: 'absent' }, oneMember] });
      expect(either.organisations.map((o) => o.id)).toEqual([selected.org.id]);
      const negated = await read({ not: { all: [search, { ...oneMember, value: 2 }] } });
      expect(negated.organisations.map((o) => o.id)).toEqual([other.org.id, selected.org.id]);
    });
  });

  it('sorts on the complete warming tuple, counts the filtered set and exports every page', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const [name, current, previous] of [
        ['A', 2, 0],
        ['A', 2, 0],
        ['B', 3, 1],
        ['Cooling', 2, 4],
        ['Quiet', 0, 0],
      ] as const) {
        const { people } = await seed(tx, name, Math.max(current, previous));
        for (let i = 0; i < current; i++) await event(tx, must(people[i]));
        for (let i = 0; i < previous; i++)
          await event(tx, must(people[i]), sql`now() - interval '100 days'`);
      }
      const page = await listOrganisations(tx, { sort: 'warming', limit: 1, team: false });
      expect(page).toMatchObject({ total: 5, warmingCount: 3 });
      expect(must(page.organisations[0]).name).toBe('B');
      expect(
        await listOrganisations(tx, { sort: 'warming', query: 'Cooling', team: false }),
      ).toMatchObject({ total: 1, warmingCount: 0 });
      expect(
        await listOrganisations(tx, { sort: 'warming', query: 'absent', team: false }),
      ).toMatchObject({ total: 0, warmingCount: 0 });
      const rows = [...page.organisations];
      let cursor = page.nextCursor;
      while (cursor) {
        const next = await listOrganisations(tx, {
          sort: 'warming',
          limit: 1,
          cursor,
          team: false,
        });
        expect(next.warmingCount).toBe(3);
        rows.push(...next.organisations);
        cursor = next.nextCursor;
      }
      expect(rows.map((r) => r.name)).toEqual(['B', 'A', 'A', 'Quiet', 'Cooling']);
      expect(must(rows[1]).id < must(rows[2]).id).toBe(true);
      expect(new Set(rows.map((r) => r.id)).size).toBe(5);
      await expect(
        listOrganisations(tx, { sort: 'name', cursor: must(page.nextCursor) }),
      ).rejects.toThrow(/Cursor/);
      const csv = organisationsToCsv(rows);
      expect(csv.split('\n')[0]).toContain('active_members_90d,active_members_prev_90d,engagement');
    });
    const exported = [];
    for await (const page of exportOrganisationPages((fn) => t.db.tenant(ws, fn), {
      sort: 'warming',
      team: false,
    }))
      exported.push(...page);
    expect(exported.map((r) => r.name)).toEqual(['B', 'A', 'A', 'Quiet', 'Cooling']);
  });

  it('does not shift a keyset page when an earlier organisation is inserted', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const { org: first } = await seed(tx, 'B', 0);
      const { org: second } = await seed(tx, 'C', 0);
      const page = await listOrganisations(tx, { sort: 'warming', limit: 1 });
      expect(must(page.organisations[0]).id).toBe(first.id);
      await seed(tx, 'A', 0);
      const next = await listOrganisations(tx, {
        sort: 'warming',
        limit: 1,
        cursor: must(page.nextCursor),
      });
      expect(next.organisations.map((o) => o.id)).toEqual([second.id]);
      expect(next.nextCursor).toBeUndefined();
      // The last remaining organisation moves ahead of the cursor.
      await tx
        .update(schema.organisations)
        .set({ name: 'AA' })
        .where(eq(schema.organisations.id, second.id));
      expect(
        await listOrganisations(tx, { sort: 'warming', cursor: must(page.nextCursor) }),
      ).toMatchObject({ total: 3, warmingCount: 0, organisations: [] });
    });
  });

  it('zero-fills UTC ISO weeks and applies membership, team, merges and erasure before refresh', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const data = await seed(tx, 'Trend', 3);
      const [another] = await tx
        .insert(schema.organisations)
        .values({ key: 'github:another', kind: 'github_org', name: 'Another', memberCount: 1 })
        .returning();
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: must(another).id, memberId: must(data.people[0]).memberId });
      for (const p of data.people) {
        await event(
          tx,
          p,
          sql`(date_trunc('week', now() at time zone 'UTC') - interval '1 week') at time zone 'UTC'`,
        );
        await event(
          tx,
          p,
          sql`(date_trunc('week', now() at time zone 'UTC') - interval '11 weeks') at time zone 'UTC'`,
        );
        await event(
          tx,
          p,
          sql`(date_trunc('week', now() at time zone 'UTC') - interval '11 weeks 1 microsecond') at time zone 'UTC'`,
        );
      }
      await event(tx, must(data.people[0]), sql`now() - interval '1 microsecond'`, 'join');
      await event(tx, must(data.people[0]), sql`now() - interval '1 microsecond'`);
      await tx.execute(sql`select analytics_private.refresh()`);
      return { ...data, another: must(another).id };
    });
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local time zone 'Pacific/Honolulu'`);
      const read = () => getOrganisation(tx, data.org.id, { team: false });
      const trend = [3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 1];
      expect((await read()).activeTrend12w).toEqual(trend);
      expect((await getOrganisation(tx, data.another)).activeTrend12w[0]).toBe(1);
      await tagMember(tx, { memberId: must(data.people[0]).memberId, tag: 'team' });
      expect((await read()).activeTrend12w[0]).toBe(2);
      expect((await getOrganisation(tx, data.org.id)).activeTrend12w[0]).toBe(2);
      // Simulate the identity reassignment and membership removal a merge commits.
      await tx
        .update(schema.identities)
        .set({ memberId: must(data.people[1]).memberId })
        .where(eq(schema.identities.id, must(data.people[2]).id));
      await tx
        .delete(schema.organisationMembers)
        .where(eq(schema.organisationMembers.memberId, must(data.people[2]).memberId));
      expect((await read()).activeTrend12w[0]).toBe(1);
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.redacted',
        subjects: { memberId: must(data.people[1]).memberId },
      });
      expect((await read()).activeTrend12w).toEqual(Array(12).fill(0));
    });
    await t.db.tenant(other, async (tx) => {
      expect((await listOrganisations(tx)).organisations).toEqual([]);
      expect(
        (await tx.execute(sql`select * from analytics_private.organisation_activity_weeks`)).rows,
      ).toEqual([]);
    });
    await expectDbError(
      t.db.tenant(ws, (tx) => tx.execute(sql`select * from analytics_private.contribution_weeks`)),
      /permission denied/,
    );
    const role = await t.superuser.query(
      "select reloptions, pg_get_userbyid(relowner) as owner from pg_class where oid='analytics_private.organisation_activity_weeks'::regclass",
    );
    expect(role.rows[0]).toMatchObject({
      reloptions: ['security_barrier=true'],
      owner: 'ocmgr_analytics',
    });
    const grants = await t.superuser.query(`select
      has_column_privilege('ocmgr_sweeper','public.activity_events','type','SELECT') as type,
      has_column_privilege('ocmgr_sweeper','public.activity_events','payload','SELECT') as payload,
      has_table_privilege('ocmgr_analyst','analytics_private.organisation_activity_weeks','SELECT') as analyst`);
    expect(grants.rows[0]).toEqual({ type: true, payload: false, analyst: false });
    await t.db.tenant(ws, refreshAnalytics);
  });
});
