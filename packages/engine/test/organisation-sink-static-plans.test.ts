/** Static selection avoids a community recount; membership classification stays per event. */
import { writeFileSync } from 'node:fs';
import type { Connector } from '@ocmgr/core';
import { createDb, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq, type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { updateConnection } from '../src/connections.js';
import { organisationSinkSelects } from '../src/sinks/configuration.js';
import { sweepSinkEvents } from '../src/sinks/selection.js';
import { measurePool } from './measure-pool.js';

const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
interface Plan {
  [key: string]: unknown;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (Number(p['Actual Rows'] ?? 0) +
    Number(p['Rows Removed by Filter'] ?? 0) +
    Number(p['Rows Removed by Join Filter'] ?? 0)) *
    Number(p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
const relations = [
  'organisations',
  'organisation_members',
  'members',
  'member_profiles',
  'identities',
  'activity_events',
  'tags',
  'member_tags',
  'sink_deliveries',
  'sink_event_receipts',
  'outbound_events',
];
describe.skipIf(databaseUrl() === null)('organisation sink static selection', () => {
  let t: TestDatabase;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof measurePool>;
  beforeAll(async () => {
    t = await freshDatabase();
    meter = measurePool(t.pool);
    db = createDb(meter.pool);
    for (const relation of relations)
      await t.superuser.query(`alter table ${relation} set(autovacuum_enabled=false)`);
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture(size: number) {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx.execute(
        sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size * 2})`,
      );
      await tx.execute(
        sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${connectionId}::uuid,'github',id::text,id from members`,
      );
      await tx.execute(
        sql`insert into member_profiles(member_id,attrs)select id,'{"name":"Fixture"}'from members`,
      );
      await tx.execute(
        sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)select ${connectionId}::uuid,id,id::text,'comment',now(),'{}'from identities`,
      );
      await tx.execute(
        sql`insert into organisations(key,kind,name,member_count)select 'domain:company'||g||'.test','email_domain','Company '||g,2 from generate_series(1,${size})g`,
      );
      await tx.execute(
        sql`insert into organisation_members(organisation_id,member_id)select o.id,m.id from(select id,row_number()over(order by id)n from organisations)o join(select id,row_number()over(order by id)n from members)m on o.n=(m.n-1)/2+1`,
      );
      await tx.execute(sql`insert into tags(name)select 'tag'||g from generate_series(1,25)g`);
      const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!team) throw Error('missing team');
      await tx.execute(
        sql`insert into member_tags(member_id,tag_id)select m.id,t.id from members m cross join tags t where t.name in('tag1','tag2')`,
      );
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'Companies',
          kind: 'crm',
          mapping: 'hubspot-companies',
          connectionId,
          subject: 'organisation',
          enabled: true,
          topics: ['organisation.updated', 'organisation.dissolved'],
          createdAt: new Date('2020-01-01'),
        })
        .returning();
      if (!sink) throw Error('missing sink');
      await tx.execute(
        sql`insert into sink_deliveries(sink_id,event_id,subject_kind,organisation_id,action,status,sent_at)select ${sink.id}::uuid,gen_random_uuid(),'organisation',id,'upsert','sent',now()-interval '1 day'from organisations`,
      );
      await tx.execute(
        sql`insert into outbound_events(topic,payload,created_at)select 'organisation.updated',jsonb_build_object('organisation_id',id),'2026-10-01'::timestamptz+row_number()over(order by id)*interval '1 second'from organisations`,
      );
      const orgs = (
        await tx.execute<{ id: string; key: string }>(
          sql`select id,key from organisations order by id`,
        )
      ).rows;
      return { ws, orgs, sinkId: sink.id, teamId: team.id };
    });
  }
  async function density(f: Awaited<ReturnType<typeof fixture>>, value: string) {
    await t.db.tenant(f.ws, async (tx) => {
      await tx.execute(sql`delete from member_tags where tag_id=${f.teamId}::uuid`);
      await tx.execute(
        sql`insert into member_tags(member_id,tag_id)select id,${f.teamId}::uuid from(select id,row_number()over(order by id)n from members)m where ${value === 'none' ? sql`false` : value === 'all' ? sql`true` : sql`m.n%2=0`}`,
      );
    });
  }
  it('preserves empty/protected, staff-only, alias and recursive static/dynamic filters', async () => {
    const f = await fixture(4);
    await density(f, 'all');
    await t.db.tenant(f.ws, async (tx) => {
      const [empty, staff, mixed, alias] = f.orgs;
      if (!empty || !staff || !mixed || !alias) throw Error('missing orgs');
      await tx.execute(
        sql`delete from organisation_members where organisation_id=${empty.id}::uuid`,
      );
      await tx
        .update(schema.organisations)
        .set({ memberCount: 0 })
        .where(eq(schema.organisations.id, empty.id));
      const [tag] = await tx.insert(schema.tags).values({ name: 'protected' }).returning();
      if (!tag) throw Error('missing tag');
      await tx.insert(schema.organisationTags).values({ organisationId: empty.id, tagId: tag.id });
      await tx.execute(
        sql`delete from member_tags where tag_id=${f.teamId}::uuid and member_id=(select member_id from organisation_members where organisation_id=${mixed.id}::uuid limit 1)`,
      );
      await tx
        .insert(schema.organisationAliases)
        .values({ canonicalKey: mixed.key, aliasKey: alias.key });
      const check = async (filter: unknown, expected: string[]) => {
        const actual: string[] = [];
        for (const org of f.orgs)
          if (await organisationSinkSelects(tx, { filter }, org.id)) actual.push(org.id);
        expect(actual.sort()).toEqual([...expected].sort());
      };
      await check(undefined, [empty.id, mixed.id]);
      await check(null, [empty.id, mixed.id]);
      await check(
        {
          any: [
            { field: 'organisation.key', op: 'any_of', value: [empty.key] },
            { field: 'organisation.key', op: 'any_of', value: [mixed.key] },
          ],
        },
        [empty.id, mixed.id],
      );
      await check(
        {
          all: [
            { field: 'organisation.kind', op: 'any_of', value: ['email_domain'] },
            { not: { field: 'organisation.key', op: 'any_of', value: [mixed.key] } },
          ],
        },
        [empty.id],
      );
      await check({ field: 'organisation.members', op: 'gte', value: 2 }, []);
      await check(
        {
          any: [
            { field: 'organisation.key', op: 'any_of', value: [empty.key] },
            { field: 'organisation.members', op: 'gte', value: 1 },
          ],
        },
        [empty.id, mixed.id],
      );
    });
  });
  it('reclassifies the next event after concurrent organisation membership changes', async () => {
    const f = await fixture(2);
    await density(f, 'all');
    const org = f.orgs[0];
    if (!org) throw Error('missing org');
    await t.db.tenant(f.ws, async (tx) => {
      await tx.update(schema.outboundEvents).set({ payload: { organisation_id: org.id } });
    });
    let classified = 0;
    const result = await t.db.tenant(f.ws, async (tx) => {
      const measured = new Proxy(tx, {
        get(target, property, receiver) {
          if (property === 'execute')
            return async (query: string | SQLWrapper) => {
              const text =
                typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
              const result = await target.execute(query);
              if (
                text.includes('select o.id from "organisations" o') &&
                text.includes('o.id = any(') &&
                ++classified === 1
              )
                await t.db.tenant(f.ws, async (concurrent) => {
                  await lockWorkspace(concurrent);
                  const [member] = await concurrent.insert(schema.members).values({}).returning();
                  if (!member) throw Error('missing new member');
                  await concurrent
                    .insert(schema.organisationMembers)
                    .values({ organisationId: org.id, memberId: member.id });
                });
              return result;
            };
          return Reflect.get(target, property, receiver);
        },
      }) as TenantTx;
      return sweepSinkEvents(measured);
    });
    expect(classified).toBe(2);
    expect(result.map((r) => [r.organisationId, r.action])).toEqual([
      [org.id, 'dissolve'],
      [org.id, 'upsert'],
    ]);
  });
  it('rereads connector email trust between events when team domains are configured', async () => {
    const f = await fixture(2),
      org = f.orgs[0];
    if (!org) throw Error('missing org');
    const connection = await t.db.tenant(f.ws, async (tx) => {
      const connection = await seedConnection(tx, 'vanilla');
      await tx
        .update(schema.connections)
        .set({ config: { trustEmailConfirmed: true } })
        .where(eq(schema.connections.id, connection));
      await tx
        .update(schema.workspaceSettings)
        .set({ teamDomains: ['staff.test'] })
        .where(eq(schema.workspaceSettings.workspaceId, f.ws));
      const run = await seedIngestRun(tx, connection);
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${connection}::uuid,'vanilla',member_id::text,member_id from organisation_members where organisation_id=${org.id}::uuid`);
      await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
        select id,${run}::uuid,'email',id::text||'@staff.test',id::text||'@staff.test',true,now()
        from identities where connection_id=${connection}::uuid`);
      await tx.update(schema.outboundEvents).set({ payload: { organisation_id: org.id } });
      return connection;
    });
    const unused = async () => {
      throw Error('network connector method must not run');
    };
    const connector: Connector = {
      name: 'vanilla',
      source: 'vanilla',
      runKind: 'backfill',
      configSchema: z.object({ trustEmailConfirmed: z.boolean() }),
      cursorSchema: z.unknown(),
      setup: { inputs: [], humanSteps: [], verify: { description: 'Local config-only fixture' } },
      verify: unused,
      discover: unused,
      backfill: unused,
    };
    let classified = 0;
    meter.statements.length = 0;
    const result = await db.tenant(f.ws, async (tx) => {
      const measured = new Proxy(tx, {
        get(target, property, receiver) {
          if (property === 'execute')
            return async (query: string | SQLWrapper) => {
              const text =
                typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
              const result = await target.execute(query);
              if (
                text.includes('select o.id from "organisations" o') &&
                text.includes('o.id = any(') &&
                ++classified === 1
              )
                await t.db.tenant(f.ws, (concurrent) =>
                  updateConnection(concurrent, {
                    connectionId: connection,
                    config: { trustEmailConfirmed: false },
                    connectorFor: () => connector,
                  }),
                );
              return result;
            };
          return Reflect.get(target, property, receiver);
        },
      }) as TenantTx;
      return sweepSinkEvents(measured);
    });
    expect(classified).toBe(2);
    expect(result.map((r) => [r.organisationId, r.action])).toEqual([
      [org.id, 'dissolve'],
      [org.id, 'upsert'],
    ]);
    expect(
      meter.statements.filter((q) => q.text.includes('"workspace_settings"."team_domains"')),
    ).toHaveLength(3);
  });

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'measures ordinary and full pages across independent statistics states',
    async () => {
      const report: unknown[] = [];
      for (const state of [
        'healthy',
        'unseen',
        'metadata-only',
        'organisations-only',
        'memberships-only',
      ]) {
        await t.superuser.query('analyze');
        const f = await fixture(500);
        if (state === 'healthy') await t.superuser.query('analyze');
        else if (state !== 'unseen')
          for (const r of relations.filter((r) =>
            state === 'metadata-only'
              ? !['tags', 'member_tags'].includes(r)
              : state === 'organisations-only'
                ? r !== 'organisations'
                : r !== 'organisation_members',
          ))
            await t.superuser.query(`analyze ${r}`);
        for (const staff of ['none', 'all', 'mixed']) {
          await density(f, staff);
          if (state === 'healthy') await t.superuser.query('analyze');
          for (const size of [1, 25, 500]) {
            const rollback = Error('rollback sample');
            let completed = false;
            try {
              await db.tenant(f.ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                meter.statements.length = 0;
                const start = performance.now();
                const result = await sweepSinkEvents(tx, { limit: size });
                const ms = performance.now() - start,
                  statements = [...meter.statements];
                expect(result.map((r) => r.organisationId).sort()).toEqual(
                  f.orgs
                    .slice(0, size)
                    .map((r) => r.id)
                    .sort(),
                );
                expect(
                  result.every((r) => r.action === (staff === 'all' ? 'dissolve' : 'upsert')),
                ).toBe(true);
                const settings = statements.filter((q) =>
                  q.text.includes('"workspace_settings"."team_domains"'),
                ).length;
                expect(settings).toBe(staff === 'all' ? 1 : 2);
                const staffQueries = statements.filter(
                  (q) =>
                    q.text.includes('select o.id from "organisations" o') &&
                    q.text.includes('o.id = any('),
                );
                expect(staffQueries).toHaveLength(size);
                const selection = statements.find((q) =>
                  q.text.includes('select o.id from "organisations" o where o.id in ('),
                );
                expect(Boolean(selection)).toBe(staff !== 'all');
                const plans = [];
                for (const q of [staffQueries[0], selection].filter((q) => q !== undefined)) {
                  const plan = (
                    await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                    )
                  ).rows[0]?.['QUERY PLAN'][0];
                  if (!plan) throw Error('missing plan');
                  plans.push(plan);
                }
                const rowWork = plans.reduce((n, p) => n + work(p.Plan), 0),
                  buffers = plans.reduce(
                    (n, p) =>
                      n +
                      Number(p.Plan['Shared Hit Blocks'] ?? 0) +
                      Number(p.Plan['Shared Read Blocks'] ?? 0),
                    0,
                  );
                report.push({
                  state,
                  staff,
                  size,
                  ms,
                  statements: statements.length,
                  settings,
                  rowWork,
                  buffers,
                  plans,
                });
                writeFileSync(
                  '/tmp/commonfolk-org-static-final.json',
                  JSON.stringify(report, null, 2),
                );
                // Includes one per-event classification and final page selection.
                // Fixture has 1k memberships and 2–3k labels; no activity recount.
                expect(rowWork).toBeLessThan(100000);
                expect(buffers).toBeLessThan(20000);
                completed = true;
                throw rollback;
              });
            } catch (e) {
              if (e !== rollback) throw e;
            }
            expect(completed).toBe(true);
          }
        }
      }
    },
  );
});
