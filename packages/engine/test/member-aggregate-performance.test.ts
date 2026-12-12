/**
 * Opt-in aggregate plan matrix. Run with DATABASE_PERFORMANCE_BENCHMARK=1.
 * Uses disposable, separately seeded tenants and retains results in TMPDIR.
 * The baseline omits the estimate probe, preserving materialised impact
 * candidates and the caller’s planner settings. Its statement timeout bounds
 * the deliberate stale-statistics slowdown; there are no timing assertions.
 */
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
import { type ListMembersOptions, listMembers } from '../src/members-list.js';

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'member aggregate performance matrix',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => await t?.close());
    it('records current and unseen tenants across broad, intermediate, narrow and sparse inputs', async () => {
      async function seed(size: number, events: number) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          await tx.execute(sql`with seeded as(insert into members(id)select gen_random_uuid()from generate_series(1,${size})returning id)
          insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from seeded`);
          await tx.execute(
            sql`insert into member_profiles(member_id,attrs)select id,jsonb_build_object('name',case when row_number()over(order by id)<=10 then 'Selected' else 'Other' end)from members`,
          );
          if (events > 0)
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
          select ${c}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour' from identities i cross join generate_series(1,${events})n`);
        });
        return ws;
      }
      await t.superuser.query(
        'alter table members set(autovacuum_enabled=false);alter table identities set(autovacuum_enabled=false);alter table activity_events set(autovacuum_enabled=false);alter table member_profiles set(autovacuum_enabled=false)',
      );
      const current = await seed(3000, 100);
      await t.superuser.query(
        'analyze members;analyze identities;analyze activity_events;analyze member_profiles',
      );
      const results: unknown[] = [];
      for (const statistics of ['current', 'unseen', 'sparse'] as const) {
        const ws =
          statistics === 'current'
            ? current
            : await seed(statistics === 'sparse' ? 20 : 3000, statistics === 'sparse' ? 0 : 100);
        await t.db.tenant(ws, async (tx) => {
          const ids = (
            await tx.execute<{ id: string }>(sql`select id from members order by id limit 750`)
          ).rows.map((r) => r.id);
          const scopes =
            statistics === 'sparse'
              ? (['default'] as const)
              : ([
                  'default',
                  'source',
                  'intermediate',
                  'narrow',
                  'selective',
                  'one',
                  'nine',
                ] as const);
          for (const sort of [
            'impact',
            'most_active',
            'most_active_histogram',
            'name',
            'last_seen',
          ] as const)
            for (const scope of scopes) {
              if (
                (sort === 'name' || sort === 'last_seen') &&
                scope !== 'selective' &&
                !(sort === 'name' && scope === 'default')
              )
                continue;
              const options: ListMembersOptions = {
                sort: sort === 'most_active_histogram' ? 'most_active' : sort,
                ...(sort === 'most_active_histogram' ? { include: ['activity'] } : {}),
                ...(scope === 'source' ? { source: 'github' } : {}),
                ...(scope === 'selective' ? { query: 'Selected' } : {}),
                ...(scope === 'narrow' ||
                scope === 'intermediate' ||
                scope === 'one' ||
                scope === 'nine'
                  ? {
                      memberIds: ids.slice(
                        0,
                        scope === 'one' ? 1 : scope === 'nine' ? 9 : scope === 'narrow' ? 10 : 750,
                      ),
                    }
                  : {}),
              };
              const total =
                scope === 'one'
                  ? 1
                  : scope === 'nine'
                    ? 9
                    : statistics === 'sparse'
                      ? 20
                      : scope === 'narrow' || scope === 'selective'
                        ? 10
                        : scope === 'intermediate'
                          ? 750
                          : 3000;
              for (const variant of ['baseline', 'guarded'] as const) {
                for (
                  let sample = 0;
                  sample < (statistics === 'current' || statistics === 'sparse' ? 3 : 1);
                  sample++
                ) {
                  let estimateMs = 0;
                  const start = performance.now();
                  try {
                    const page = await tx.transaction(async (inner) => {
                      await inner.execute(sql`set local statement_timeout='3s'`);
                      const tenant = Object.assign(inner, { workspaceId: ws }) as TenantTx;
                      const measured = new Proxy(tenant, {
                        get(target, property, receiver) {
                          if (property === 'execute')
                            return async (query: string | SQLWrapper) => {
                              const text =
                                typeof query === 'string'
                                  ? query
                                  : new PgDialect().sqlToQuery(query.getSQL()).sql;
                              if (text.includes('explain (format json)')) {
                                if (variant === 'baseline') return { rows: [] };
                                const before = performance.now();
                                const result = await target.execute(query);
                                estimateMs += performance.now() - before;
                                return result;
                              }
                              return target.execute(query);
                            };
                          return Reflect.get(target, property, receiver);
                        },
                      });
                      return listMembers(measured, options);
                    });
                    expect(page.total).toBe(total);
                    expect(page.members.map((r) => r.memberId)).toEqual(
                      sort === 'name' && scope === 'default'
                        ? [...ids.slice(10), ...ids.slice(0, 10)].slice(0, Math.min(total, 25))
                        : ids.slice(0, Math.min(total, 25)),
                    );
                    if (sort === 'most_active_histogram')
                      expect(
                        page.members.every(
                          (r) => r.activityCount === (statistics === 'sparse' ? 0 : 100),
                        ),
                      ).toBe(true);
                    results.push({
                      statistics,
                      sort,
                      scope,
                      variant,
                      sample,
                      ms: performance.now() - start,
                      estimateMs,
                    });
                  } catch (error) {
                    const cause =
                      error instanceof Error && 'cause' in error ? error.cause : undefined;
                    if (
                      variant !== 'baseline' ||
                      typeof cause !== 'object' ||
                      cause === null ||
                      !('code' in cause) ||
                      cause.code !== '57014'
                    )
                      throw error;
                    results.push({ statistics, sort, scope, variant, sample, timeoutMs: 3000 });
                    break;
                  }
                  writeFileSync(
                    join(tmpdir(), 'ocmgr-member-aggregate-performance.json'),
                    JSON.stringify(results, null, 2),
                  );
                }
              }
            }
        });
      }
    });
  },
);
