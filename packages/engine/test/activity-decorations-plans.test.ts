import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listActivity } from '../src/query.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = benchmark ? 2_000 : 400;
const history = benchmark ? 10_000 : 2_000;
type Fixture = { ws: string; member: string; since: string };
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, p) => n + work(p), 0);
const dialect = new PgDialect();
const reports: unknown[] = [];
const reportPath = join(tmpdir(), 'ocmgr-activity-decorations-plans.json');

describe.skipIf(databaseUrl() === null)(
  'decorated activity pages with healthy and stale statistics',
  () => {
    let t: TestDatabase;
    let healthy: Fixture;
    let unseen: Fixture;
    beforeAll(async () => {
      t = await freshDatabase();
      const relations = [
        'members',
        'identities',
        'member_profiles',
        'activity_events',
        'review_items',
        'tags',
        'member_tags',
        'activity_tags',
      ];
      await t.superuser.query(
        relations.map((r) => `alter table ${r} set (autovacuum_enabled=false)`).join(';'),
      );
      const seed = async (): Promise<Fixture> => {
        const ws = await seedWorkspace(t.system);
        return t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`set local statement_timeout='60s'`);
          const c = await seedConnection(tx, 'github');
          await tx.execute(sql`with seeded as (
          insert into members(id) select gen_random_uuid() from generate_series(1,${count}) returning id
        ) insert into identities(connection_id,source_kind,external_id,member_id)
          select ${c}::uuid,'github',id::text||':'||g,id from seeded cross join generate_series(1,3)g`);
          await tx.execute(sql`insert into member_profiles(member_id,attrs)
          select id,jsonb_build_object('name','Member '||id::text,'title','Maintainer') from members`);
          await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,thread_ref,ref,payload)
          select connection_id,id,id::text,'issue',now()-interval '7 days'+split_part(external_id,':',2)::int*interval '1 minute',
            member_id::text,'https://example.test/thread/'||member_id::text,'{"title":"A question"}'::jsonb from identities`);
          await tx.execute(sql`with grouped as (
          select member_id,array_agg(id order by external_id) ids from identities group by member_id
        ), ordered as (
          select ids,lead(ids) over(order by member_id) next_ids,
            first_value(ids) over(order by member_id) first_ids from grouped
        ) insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown)
          select least(ids[g],(coalesce(next_ids,first_ids))[g]),
            greatest(ids[g],(coalesce(next_ids,first_ids))[g]),0.5,0,'{}'::jsonb
          from ordered cross join generate_series(1,3)g`);
          const tag = (
            await tx.execute<{ id: string }>(
              sql`insert into tags(name) values('team') returning id`,
            )
          ).rows[0]?.id;
          if (!tag) throw Error('Missing team tag');
          await tx.execute(sql`insert into member_tags(member_id,tag_id)
          select id,${tag}::uuid from members order by id limit ${count / 10}`);
          const member = (
            await tx.execute<{ id: string }>(sql`select id from members order by id desc limit 1`)
          ).rows[0]?.id;
          if (!member) throw Error('Missing selected member');
          const identity = (
            await tx.execute<{ id: string }>(
              sql`select id from identities where member_id=${member}::uuid order by id limit 1`,
            )
          ).rows[0]?.id;
          if (!identity) throw Error('Missing selected identity');
          await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
          select ${c}::uuid,${identity}::uuid,'history:'||g,'comment',now()-interval '100 days'+g*interval '1 minute','{}'::jsonb
          from generate_series(1,${history})g`);
          await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
          values(${c}::uuid,${identity}::uuid,'recent','comment',now()-interval '1 minute','{}'::jsonb)`);
          // One edge meets the selected member at both endpoints: count it once,
          // and retain skipped proposals in the marker.
          await tx.execute(sql`insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown,status)
          select min(id::text)::uuid,max(id::text)::uuid,0.5,0,'{}'::jsonb,'skipped'
          from identities where member_id=${member}::uuid`);
          await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,thread_ref,ref,payload)
          select ${c}::uuid,id,'singleton:'||member_id::text,'question',now()-interval '5 days',
            'singleton:'||member_id::text,'https://example.test/question','{"title":"Unanswered"}'::jsonb
          from identities where id in (
            select min(id::text)::uuid from identities
            where member_id in (${member}::uuid,(select min(id::text)::uuid from members))
            group by member_id)`);
          const topic = (
            await tx.execute<{ id: string }>(
              sql`insert into tags(name) values('topic') returning id`,
            )
          ).rows[0]?.id;
          if (!topic) throw Error('Missing activity tag');
          // Multiple assignments in a thread must decorate it only once. The
          // recent unthreaded event exercises the direct-subject branch too.
          await tx.execute(sql`insert into activity_tags(activity_event_id,tag_id)
          select id,${topic}::uuid from activity_events where thread_ref is not null or external_id='recent'`);
          const since = (
            await tx.execute<{ at: string }>(sql`select (now()-interval '1 hour')::text as at`)
          ).rows[0]?.at;
          if (!since) throw Error('Missing cutoff');
          return { ws, member, since };
        });
      };
      healthy = await seed();
      await t.superuser.query('analyze');
      unseen = await seed();
    }, 180_000);
    afterAll(async () => {
      writeFileSync(reportPath, JSON.stringify(reports, null, 2));
      await t?.close();
    });

    const run = async (
      fixture: Fixture,
      label: string,
      operation: (tx: TenantTx) => Promise<unknown>,
    ) => {
      const statements: {
        query: SQLWrapper;
        text: string;
        params: unknown[];
        ms: number;
        error?: string;
      }[] = [];
      const report: Record<string, unknown> = { label };
      reports.push(report);
      const started = performance.now();
      try {
        report.result = await t.db.tenant(fixture.ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key !== 'execute') return Reflect.get(target, key, receiver);
              return async (query: SQLWrapper) => {
                const compiled = dialect.sqlToQuery(query.getSQL());
                const { sql: text, params } = compiled;
                const start = performance.now();
                try {
                  const result = await target.execute(query as never);
                  statements.push({ query, text, params, ms: performance.now() - start });
                  return result;
                } catch (error) {
                  statements.push({
                    query,
                    text,
                    params,
                    ms: performance.now() - start,
                    error: String(error),
                  });
                  throw error;
                }
              };
            },
          }) as TenantTx;
          return operation(proxy);
        });
      } catch (error) {
        report.error = String(error);
      }
      report.ms = performance.now() - started;
      const plans: unknown[] = [];
      report.statements = statements.map(({ query: _query, ...rest }) => rest);
      report.plans = plans;
      writeFileSync(reportPath, JSON.stringify(reports, null, 2));
      for (const statement of benchmark ? statements : []) {
        if (
          !/with activity_page as|select i.member_id, count\(distinct r.id\)|as needs_reply|select m.id as member_id/.test(
            statement.text,
          )
        )
          continue;
        const item: Record<string, unknown> = { sql: statement.text, params: statement.params };
        plans.push(item);
        try {
          const result = await t.db.tenant(fixture.ws, async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            return tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
              sql`explain(analyze,buffers,format json) ${statement.query}`,
            );
          });
          const plan = result.rows[0]?.['QUERY PLAN'][0];
          item.plan = plan;
          if (plan) {
            item.hits = plan.Plan['Shared Hit Blocks'];
            item.work = work(plan.Plan);
            item.ms = plan['Execution Time'];
          }
        } catch (error) {
          item.error = String(error);
        }
        writeFileSync(reportPath, JSON.stringify(reports, null, 2));
        expect(item.error).toBeUndefined();
        expect(item.work).toBeLessThan(label.endsWith(':history') ? 100 : 100_000);
        expect(item.hits).toBeLessThan(100_000);
      }
      expect(report.error).toBeUndefined();
      if (benchmark) expect(plans).toHaveLength(label.endsWith(':history') ? 1 : 4);
      if (label.endsWith(':decorated')) {
        const reviews = statements.find(({ text }) => text.includes('count(distinct r.id)'));
        const status = statements.find(({ text }) => text.includes('as needs_reply'));
        expect(reviews?.text.includes('r.workspace_id = i.workspace_id')).toBe(
          label.startsWith('unseen'),
        );
        expect(status?.text.includes('nra.workspace_id = a.workspace_id offset 0')).toBe(
          label.startsWith('unseen'),
        );
      }
      expect(statements.some(({ text }) => text.includes('set_config('))).toBe(false);
      const page = statements.find(({ text }) => text.includes('with activity_page as'));
      expect(page?.text.includes('atg.workspace_id = tagged.workspace_id')).toBe(
        label.startsWith('unseen'),
      );
      expect(
        page?.text.includes('i.workspace_id = a.workspace_id') ||
          page?.text.includes('a.workspace_id = i.workspace_id'),
      ).toBe(label.startsWith('unseen'));
    };

    for (const label of ['healthy', 'unseen'] as const) {
      it(`bounds ${label} actor/status pages with populated review rows`, async () => {
        const f = label === 'healthy' ? healthy : unseen;
        await run(f, `${label}:decorated`, async (tx) => {
          const page = await listActivity(tx, { limit: 100, include: ['actor', 'status'] });
          expect(page.events).toHaveLength(100);
          expect(
            page.events.every(
              (e) =>
                e.pendingReview === (e.memberId === f.member ? 7 : 6) &&
                e.actorName?.startsWith('Member '),
            ),
          ).toBe(true);
          expect(page.events.every((e) => e.tags.length === 1 && e.tags[0] === 'topic')).toBe(true);
          const singletons = page.events.filter((e) => e.type === 'question');
          expect(singletons).toHaveLength(2);
          expect(singletons.find((e) => e.memberId === f.member)?.needsReply).toBe(true);
          expect(singletons.find((e) => e.memberId !== f.member)?.needsReply).toBe(false);
          expect(page.events.filter((e) => e.type !== 'question').every((e) => !e.needsReply)).toBe(
            true,
          );
          return { count: page.events.length, pending: page.events[0]?.pendingReview };
        });
      }, 120_000);
      it(`bounds ${label} narrow-window member history`, async () => {
        const f = label === 'healthy' ? healthy : unseen;
        await run(f, `${label}:history`, async (tx) => {
          const page = await listActivity(tx, { memberId: f.member, since: f.since });
          expect(page.events).toHaveLength(1);
          return { count: page.events.length };
        });
      }, 120_000);
      it(`keeps ${label} selected-member cursors inside the event window`, async () => {
        const f = label === 'healthy' ? healthy : unseen;
        await t.db.tenant(f.ws, async (tx) => {
          const options = {
            memberId: f.member,
            since: new Date(Date.now() - 6 * 24 * 3600 * 1000).toISOString(),
            limit: 1,
          };
          const first = await listActivity(tx, options);
          expect(first.events[0]?.type).toBe('comment');
          if (!first.nextCursor) throw Error('Missing selected member cursor');
          const next = await listActivity(tx, { ...options, cursor: first.nextCursor });
          expect(next.events).toHaveLength(1);
          expect(next.events[0]?.title).toBe('Unanswered');
          expect(next.nextCursor).toBeUndefined();
          expect(next.events[0]?.id).not.toBe(first.events[0]?.id);
        });
      });
    }
  },
);
