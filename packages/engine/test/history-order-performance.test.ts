/** Actual history calls must stop on their existing ordered indexes. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { FAKE_ENV } from '@ocmgr/judgment';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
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
import { listJudgments } from '../src/judgment.js';
import { evaluateJudgment } from '../src/judgment-eval.js';
import { listAudit } from '../src/unmerge.js';

interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Actual Rows': number;
  Plans?: PlanNode[];
}
interface Explained {
  Plan: PlanNode;
  'Execution Time': number;
}
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

/** Explain the real SELECT with its real binds on the same tenant connection. */
function explainHistory(pool: pg.Pool) {
  const plans: { table: string; version: string; plan: Explained }[] = [];
  const bind = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'connect' && typeof value === 'function')
          return async () => bind(await value.call(t));
        if (prop === 'query' && typeof value === 'function')
          return async (...args: unknown[]) => {
            const result = await value.apply(t, args);
            const config = args[0] as string | { text: string };
            const text = typeof config === 'string' ? config : config.text;
            const table = /from "(audit_events|judgments|match_decisions)"/.exec(text)?.[1];
            // The pair listing has no DISTINCT; evaluation's stored-answer lookup does.
            if (
              benchmark &&
              table &&
              text.includes('order by') &&
              !text.includes('select distinct') &&
              !text.includes('union all')
            ) {
              for (const version of benchmark ? ['before', 'after'] : ['after']) {
                const query =
                  version === 'before' ? text.replaceAll(' desc nulls last', ' desc') : text;
                const explain = `explain(analyze,buffers,format json) ${query}`;
                const configWithExplain =
                  typeof config === 'string' ? explain : { ...config, text: explain };
                const explained = await value.apply(t, [configWithExplain, ...args.slice(1)]);
                const row = explained.rows[0];
                const plan = (Array.isArray(row) ? row[0] : row['QUERY PLAN']) as Explained[];
                const first = plan[0];
                if (!first) throw new Error('missing history plan');
                plans.push({ table, version, plan: first });
              }
            }
            return result;
          };
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  return { pool: bind(pool), plans };
}

describe.skipIf(databaseUrl() === null)('ordered audit and judgment history', () => {
  let t: TestDatabase;
  let ws: string;
  let pair: [string, string];
  const auditRows = benchmark ? 100000 : 10000;
  const judgmentRows = benchmark ? 10000 : 1000;
  const decisionRows = benchmark ? 50000 : 5000;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      // Timestamp ties exercise the audit UUID tie-break and offset cursor.
      await tx.execute(sql`insert into audit_events(actor_type,action,subjects,created_at)
        select 'system','member.updated',jsonb_build_object('sequence',n),
          '2026-09-01'::timestamptz-(n / 2)*interval '1 second'
        from generate_series(1,${auditRows}) n`);
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      pair = [a.id, b.id].sort() as [string, string];
      await tx.execute(sql`insert into judgments(a_identity_id,b_identity_id,provider,model,question,probability,created_at)
        select ${pair[0]}::uuid,${pair[1]}::uuid,'fake','model-'||n,'same_person',0.9,
          '2026-09-01'::timestamptz-n*interval '1 second'
        from generate_series(1,${judgmentRows}) n`);
      const [review] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: pair[0],
          bIdentityId: pair[1],
          score: 0.9,
          logit: 1,
          breakdown: {},
        })
        .returning();
      if (!review) throw new Error('missing review fixture');
      // Repeated decisions stress the query's history access, not provider accuracy.
      await tx.execute(sql`insert into match_decisions(review_item_id,decision,score,breakdown,actor_type,created_at)
        select ${review.id}::uuid,'accept',.9,'{}'::jsonb,'user',
          '2026-09-01'::timestamptz-n*interval '1 second'
        from generate_series(1,${decisionRows}) n`);
    });
    for (const table of ['audit_events', 'judgments', 'match_decisions', 'review_items'])
      await t.superuser.query(`vacuum analyze ${table}`);
  });
  afterAll(async () => t?.close());

  it('returns stable audit pages and newest judgments without sorting entire histories', async () => {
    const measured = explainHistory(t.pool);
    const db = createDb(measured.pool);
    for (let repeat = 0; repeat < (benchmark ? 3 : 1); repeat++) {
      const { first, second, expected, judgments } = await db.tenant(ws, async (tx) => {
        const first = await listAudit(tx, { limit: 25 });
        if (!first.nextCursor) throw new Error('missing next audit page');
        const second = await listAudit(tx, { limit: 25, cursor: first.nextCursor });
        const expected = await tx.execute<{ id: string }>(
          sql`select id from audit_events order by created_at desc,id desc limit 50`,
        );
        const judgments = await listJudgments(tx, { pair, limit: 25 });
        return { first, second, expected, judgments };
      });
      expect(first.total).toBe(auditRows);
      expect([...first.events, ...second.events].map((row) => row.id)).toEqual(
        expected.rows.map((row) => row.id),
      );
      expect(judgments.judgments.map((row) => row.model)).toEqual(
        Array.from({ length: 25 }, (_, n) => `model-${n + 1}`),
      );
      await evaluateJudgment(
        db,
        ws,
        { provider: 'fake', source: 'decisions', limit: 500 },
        { env: { [FAKE_ENV]: '1' } },
      );
    }
    if (benchmark)
      for (const [table, index, maxRows] of [
        ['audit_events', 'audit_events_created_idx', 55],
        ['judgments', 'judgments_pair_idx', 25],
        ['match_decisions', 'match_decisions_created_idx', 500],
      ] as const) {
        const selected = measured.plans.filter((p) => p.version === 'after' && p.table === table);
        expect(selected.length).toBeGreaterThan(0);
        for (const { plan } of selected) {
          const nodes = walk(plan.Plan);
          const scan = nodes.find((node) => node['Index Name'] === index);
          expect(scan).toBeDefined();
          expect(scan?.['Actual Rows']).toBeLessThanOrEqual(maxRows);
          expect(nodes.some((node) => node['Node Type'] === 'Sort')).toBe(false);
        }
      }
    if (benchmark)
      writeFileSync(
        join(tmpdir(), 'ocmgr-history-order-performance.json'),
        JSON.stringify(measured.plans, null, 2),
      );
  });

  it('reads links once, not once per undone merge, before statistics catch up', async () => {
    const fill = async (workspace: string, count: number) =>
      t.db.tenant(workspace, async (tx) => {
        const connection = await seedConnection(tx, 'github');
        const member = await seedIdentity(tx, connection);
        await addIdentityFragment(tx, {
          memberId: member.memberId,
          source: 'manual',
          field: 'title',
          value: 'Organizer',
        });
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
          select ${connection}::uuid,'github','history-'||n,${member.memberId}::uuid
          from generate_series(1,${count}) n`);
        await tx.execute(sql`insert into links(a_identity_id,b_identity_id,method,confidence,
            created_by_type,evidence,removed_at,removed_by_type)
          select id,next_id,'manual',1,'user','{}'::jsonb,now(),'user'
          from (select id,lead(id) over (order by id) next_id from identities
            where external_id like 'history-%') pairs where next_id is not null`);
        await tx.execute(sql`insert into audit_events(actor_type,action,subjects)
          select 'user','link.removed',jsonb_build_object('linkId',id)
          from links where removed_at is not null`);
        // A links scan per removal takes over 10 s here; one read takes about 50 ms.
        await tx.execute(sql`set local statement_timeout = '4s'`);
        return (await listAudit(tx, { kind: 'undone', limit: 1 })).total;
      });
    expect(await fill(await seedWorkspace(t.system), 2000)).toBe(1999);
    for (const table of ['links', 'identities', 'connections', 'audit_events'])
      await t.superuser.query(`vacuum analyze ${table}`);
    // Uncommitted until it has been read, so no autovacuum can analyze it first.
    expect(await fill(await seedWorkspace(t.system), 8000)).toBe(7999);
  });
});
