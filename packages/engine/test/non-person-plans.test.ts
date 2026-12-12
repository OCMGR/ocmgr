/**
 * The community test once accounts are classified. `isOutsideCommunitySql` adds a
 * nested "every account of this member" question to what every headline count reads,
 * and a workspace with nothing classified never runs it, so this seeds classified
 * rows. Unseen statistics are the case that matters (ADR 0039): a planner estimating
 * one row per relation must not pair each classified account with a scan of the
 * tenant's identities. The bounds run under DATABASE_PERFORMANCE_BENCHMARK=1.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isOutsideCommunitySql,
  outsideCommunityIdsSql,
} from '../src/team-state.js';

interface Plan {
  'Relation Name'?: string;
  'Actual Loops': number;
  'Actual Rows': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const MEMBERS = benchmark ? 50_000 : 300;
const CLASSIFIED = benchmark ? 1_000 : 10;
// Each account of the tenant, and a few reads for each classified one. A planner that
// rescans the tenant's accounts per classified account reads MEMBERS * CLASSIFIED.
const ROW_BOUND = MEMBERS * 4 + CLASSIFIED * 20;

describe.skipIf(databaseUrl() === null)('the community test with classified accounts', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      ['members', 'identities', 'non_person_accounts']
        .map((name) => `alter table ${name} set (autovacuum_enabled = false)`)
        .join(';'),
    );
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      await tx.execute(sql`with m as (
          insert into members(id) select gen_random_uuid() from generate_series(1, ${MEMBERS}) returning id
        ) insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', id::text, id from m`);
      await tx.execute(sql`insert into non_person_accounts(connection_id, external_id, evidence, evidence_at, classified_at)
        select ${c}::uuid, external_id, 'bot', now(), now() from identities limit ${CLASSIFIED}`);
    });
  }, 600_000);
  afterAll(async () => {
    await t?.close();
  });

  const explain = async (tx: TenantTx, query: SQLWrapper) => {
    const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
      sql`explain (analyze, format json) ${query.getSQL()}`,
    );
    const root = rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (!root) throw new Error('no plan');
    return root;
  };
  const expectBounded = (plan: Plan) => {
    if (!benchmark) return;
    for (const node of nodes(plan))
      if (node['Relation Name'] === 'identities' || node['Relation Name'] === 'non_person_accounts')
        expect(
          (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'],
        ).toBeLessThanOrEqual(ROW_BOUND);
  };

  for (const statistics of ['unseen', 'analyzed'] as const)
    describe(`on ${statistics} statistics`, () => {
      beforeAll(async () => {
        if (statistics === 'analyzed')
          for (const table of ['members', 'identities', 'non_person_accounts'])
            await t.superuser.query(`analyze ${table}`);
      });

      it('counts the community once per statement, in the set form', async () => {
        await t.db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout = '60s'`);
          const settings = await getWorkspaceSettings(tx);
          const query = sql`select count(*)::int as n from members m
            where not ${isOutsideCommunitySetSql(settings)}`;
          expectBounded(await explain(tx, query));
          const { rows } = await tx.execute<{ n: number }>(query);
          expect(rows[0]?.n).toBe(MEMBERS - CLASSIFIED);
        });
      }, 120_000);

      it('asks about a page of members in the correlated form', async () => {
        await t.db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout = '60s'`);
          const settings = await getWorkspaceSettings(tx);
          const query = sql`select m.id, ${isOutsideCommunitySql(settings)} as outside
            from members m order by m.id limit 100`;
          expectBounded(await explain(tx, query));
        });
      }, 120_000);

      it('builds the shared ID list', async () => {
        await t.db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout = '60s'`);
          const settings = await getWorkspaceSettings(tx);
          const query = sql`select member_id from (${outsideCommunityIdsSql(settings)}) ids`;
          expectBounded(await explain(tx, query));
          expect((await tx.execute(query)).rows).toHaveLength(CLASSIFIED);
        });
      }, 120_000);

      it('lists the community', async () => {
        await t.db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout = '60s'`);
          const page = await listMembers(tx, { team: false, limit: 25 });
          expect(page.members).toHaveLength(25);
          const classified = await tx
            .select({ externalId: schema.nonPersonAccounts.externalId })
            .from(schema.nonPersonAccounts);
          expect(classified).toHaveLength(CLASSIFIED);
        });
      }, 120_000);
    });
});
