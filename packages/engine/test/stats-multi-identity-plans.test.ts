import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type TenantDb } from '@ocmgr/db';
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
import { addIdentityFragment } from '../src/fragments.js';
import { needsBoundedMemberLookup } from '../src/member-plan-estimate.js';
import { stats } from '../src/stats.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 10000 : 200;
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);

describe.skipIf(databaseUrl() === null)('stats multi-identity count plan recovery', () => {
  let t: TestDatabase;
  let measured: ReturnType<typeof measurePool>;
  let db: TenantDb;
  let healthy: string;
  let unseen: string;
  let tiny: string;
  beforeAll(async () => {
    t = await freshDatabase();
    measured = measurePool(t.pool);
    db = createDb(measured.pool);
    await t.superuser.query(
      'alter table identities set(autovacuum_enabled=false); alter table members set(autovacuum_enabled=false)',
    );
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        await tx.execute(sql`with m as (insert into members(id) select gen_random_uuid() from generate_series(1,${size}) returning id)
          insert into identities(connection_id,source_kind,external_id,member_id)
          select ${connection}::uuid,'github',m.id::text || ':' || g,m.id from m cross join generate_series(1,3) g`);
        const boundary = (
          await tx.execute<{ id: string }>(sql`select id from members order by id limit 1`)
        ).rows[0]?.id;
        const last = (
          await tx.execute<{ id: string }>(sql`select id from members order by id desc limit 2`)
        ).rows;
        if (!boundary || !last[0] || !last[1]) throw new Error('missing fixture member');
        await tx.execute(
          sql`update members set status='tombstone',merged_into=${last[0].id}::uuid where id=${boundary}::uuid`,
        );
        await tx.execute(
          sql`insert into audit_events(action,actor_type,subjects) values('member.redacted','user',jsonb_build_object('memberId',${last[1].id}::text))`,
        );
      });
      return ws;
    };
    healthy = await seed();
    await t.superuser.query('analyze identities; analyze members; analyze audit_events');
    unseen = await seed();
    tiny = await seedWorkspace(t.system);
    await t.db.tenant(tiny, async (tx) => {
      const connection = await seedConnection(tx);
      await seedIdentity(tx, connection);
      await tx.execute(sql`insert into members default values`);
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  async function check(workspace: string, recovered: boolean, expected: number, lowMemory = false) {
    await db.tenant(workspace, async (tx) => {
      if (lowMemory) await tx.execute(sql`set local work_mem='64kB'`);
      measured.statements.length = 0;
      expect((await stats(tx)).members.multiIdentity).toBe(expected);
      const query = measured.statements.find((q) => /having count\(\*\) > 1/.test(q.text));
      if (!query) throw new Error('missing multi-identity query');
      expect(query.text.includes('i.member_id not in')).toBe(recovered);
      expect(
        measured.statements.some(
          (q) =>
            q.text.includes("set_config('enable_nestloop'") ||
            q.text.includes("set_config('jit','off'"),
        ),
      ).toBe(false);
      if (benchmark && recovered) {
        const bound = sql.join(
          query.text
            .split(/(\$\d+)/)
            .map((part) =>
              /^\$\d+$/.test(part)
                ? sql`${query.values[Number(part.slice(1)) - 1]}`
                : sql.raw(part),
            ),
          sql``,
        );
        const plan = (
          await tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
            sql`explain(analyze,buffers,format json) ${bound}`,
          )
        ).rows[0]?.['QUERY PLAN'][0];
        if (!plan) throw new Error('missing plan');
        expect(work(plan.Plan)).toBeLessThan(size * 30);
        writeFileSync(
          join(
            tmpdir(),
            `ocmgr-stats-multi-recovery-${expected === 0 ? 'all-inactive' : lowMemory ? 'inactive' : 'sparse'}.json`,
          ),
          JSON.stringify(plan),
        );
      }
    });
  }

  it('keeps healthy and genuinely tiny tenants on the ordinary grouped join', async () => {
    await check(healthy, false, size - 2);
    await check(tiny, false, 0);
  });
  it('recovers an unseen tenant while retaining inactive and erased exclusions', async () => {
    await check(unseen, true, size - 2);
  });
  it('keeps a large inactive set bounded at low memory', async () => {
    await t.db.tenant(unseen, async (tx) => {
      const boundary = (
        await tx.execute<{ id: string }>(
          sql`select id from members order by id offset ${size * 0.9 - 1} limit 1`,
        )
      ).rows[0]?.id;
      const survivor = (
        await tx.execute<{ id: string }>(sql`select id from members order by id desc limit 1`)
      ).rows[0]?.id;
      if (!boundary || !survivor) throw new Error('missing fixture boundary');
      await tx.execute(
        sql`update members set status='tombstone',merged_into=${survivor}::uuid where id<=${boundary}::uuid`,
      );
    });
    await check(unseen, true, size * 0.1 - 1, true);
  });
  it('counts zero when every account belongs to an inactive member', async () => {
    await t.db.tenant(unseen, async (tx) => {
      const target = (
        await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
      ).rows[0]?.id;
      if (!target) throw new Error('missing fixture target');
      await tx.execute(
        sql`update members set status='tombstone',merged_into=${target}::uuid where id<>${target}::uuid`,
      );
    });
    await check(unseen, true, 0, true);
  });
  it('ignores profile corrections in the recovery query', async () => {
    await t.db.tenant(unseen, async (tx) => {
      const { memberId } = await seedIdentity(tx, await seedConnection(tx));
      const before = (await stats(tx)).members.multiIdentity;
      await addIdentityFragment(tx, {
        memberId,
        source: 'manual',
        field: 'title',
        value: 'Speaker',
      });
      expect(await needsBoundedMemberLookup(tx)).toBe(true);
      expect((await stats(tx)).members.multiIdentity).toBe(before);
    });
  });
});
