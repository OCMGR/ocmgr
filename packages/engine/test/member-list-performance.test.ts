/**
 * Opt-in synthetic read benchmark; no timing assertions in CI.
 * DATABASE_PERFORMANCE_BENCHMARK=1 pnpm --filter @ocmgr/engine exec vitest run test/member-list-performance.test.ts
 * Writes EXPLAIN ANALYZE plans to $TMPDIR/ocmgr-read-performance.json.
 * The regular database harness creates and drops its own database on tmpfs.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';
import { listOrganisations } from '../src/organisations.js';

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'synthetic database read performance',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });

    it('records filtered and whole-workspace member and organisation plans', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        await tx.execute(sql`
          with seeded as (
            insert into members (id)
            select gen_random_uuid() from generate_series(1, 3000) returning id
          )
          insert into identities(connection_id, source_kind, external_id, member_id)
          select ${connection}::uuid, 'github', id::text, id from seeded
        `);
        await tx.execute(sql`
          insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
          select ${connection}::uuid, i.id::text || ':' || g.n, i.id, 'comment',
                 now() - g.n * interval '1 hour'
          from identities i cross join generate_series(1, 100) g(n)
        `);
        await tx.execute(sql`
          insert into organisations(id, key, kind, name, member_count)
          select id, 'domain:' || id || '.example', 'email_domain',
                 case when row_number() over(order by id) <= 10 then 'Selected' else 'Other' end, 1
          from members
        `);
        await tx.execute(sql`
          insert into organisation_members(organisation_id, member_id) select id, id from members
        `);
      });
      await t.superuser.query(`
        analyze members; analyze identities; analyze activity_events;
        analyze organisations; analyze organisation_members;
      `);
      const results: { scenario: string; plans: unknown[] }[] = [];
      await t.db.tenant(ws, async (tx) => {
        const ids = (
          await tx.execute<{ id: string }>(sql`select id from members order by id limit 10`)
        ).rows.map((row) => row.id);
        const scenarios: [string, (tx: TenantTx) => Promise<unknown>][] = [
          [
            'members-selected-count',
            (tx) => listMembers(tx, { sort: 'most_active', memberIds: ids }),
          ],
          [
            'members-selected-histogram',
            (tx) => listMembers(tx, { sort: 'most_active', memberIds: ids, include: ['activity'] }),
          ],
          ['members-all-count', (tx) => listMembers(tx, { sort: 'most_active' })],
          [
            'members-broad-source-count',
            (tx) => listMembers(tx, { sort: 'most_active', source: 'github' }),
          ],
          [
            'members-community-broad-source-count',
            (tx) => listMembers(tx, { sort: 'most_active', source: 'github', team: false }),
          ],
          [
            'members-community-count',
            (tx) => listMembers(tx, { sort: 'most_active', team: false }),
          ],
          [
            'organisations-selected-impact',
            (tx) => listOrganisations(tx, { sort: 'impact', query: 'Selected' }),
          ],
          [
            'organisations-community-selected-name',
            (tx) => listOrganisations(tx, { sort: 'name', query: 'Selected', team: false }),
          ],
          [
            'organisations-community-selected-impact',
            (tx) => listOrganisations(tx, { sort: 'impact', query: 'Selected', team: false }),
          ],
          [
            'organisations-community-broad-name',
            (tx) => listOrganisations(tx, { sort: 'name', query: 'Other', team: false }),
          ],
          [
            'organisations-community-broad-impact',
            (tx) => listOrganisations(tx, { sort: 'impact', query: 'Other', team: false }),
          ],
        ];
        for (const [scenario, run] of scenarios) {
          const capture = vi.spyOn(tx, 'execute');
          await run(tx);
          const statements = capture.mock.calls.map(([query]) => ({
            query,
            text:
              typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql,
          }));
          const query = statements.filter(({ text }) => /\blimit\b/i.test(text)).at(-1)?.query;
          capture.mockRestore();
          if (!query || typeof query === 'string') throw new Error('missing page query');
          const priorJit = (await tx.execute<{ jit: string }>(sql`show jit`)).rows[0]?.jit ?? 'on';
          if (statements.some(({ text }) => text.includes("set_config('jit','off'"))) {
            await tx.execute(sql`set local jit=off`);
          }
          const plans: unknown[] = [];
          for (let repeat = 0; repeat < 3; repeat++) {
            const result = await tx.execute<{ 'QUERY PLAN': unknown[] }>(
              sql`explain (analyze, buffers, format json) ${query}`,
            );
            plans.push(result.rows[0]?.['QUERY PLAN'][0]);
          }
          results.push({ scenario, plans });
          await tx.execute(sql`select set_config('jit', ${priorJit}, true)`);
        }
      });
      writeFileSync(
        join(tmpdir(), 'ocmgr-read-performance.json'),
        JSON.stringify(
          {
            members: 3000,
            events: 300000,
            organisations: 3000,
            results,
          },
          null,
          2,
        ),
      );
    });
  },
);
