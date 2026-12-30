/** getMember must hydrate tag names and assignment metadata in one protected read. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, plannerSettings, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getMember } from '../src/query.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = 1000;
const addedAt = '2026-10-01T12:00:00.000Z';
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((sum, child) => sum + work(child), 0);

describe.skipIf(databaseUrl() === null)('member tag assignment read plans', () => {
  let t: TestDatabase;
  const reports: unknown[] = [];
  beforeAll(async () => {
    t = await freshDatabase();
    for (const table of ['tags', 'member_tags'])
      await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
  });
  afterAll(async () => {
    if (benchmark)
      writeFileSync(
        join(tmpdir(), 'ocmgr-member-tag-assignment-plans.json'),
        JSON.stringify(reports, null, 2),
      );
    await t?.close();
  });

  it.each(['both', 'tags', 'member_tags', 'healthy'])(
    'uses one scoped assignment join with %s statistics',
    async (state) => {
      // This tenant arrives after ANALYZE; each side can become stale independently.
      await t.superuser.query('analyze tags; analyze member_tags');
      const ws = await seedWorkspace(t.system);
      const memberId = await t.db.tenant(ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw Error('missing member');
        await tx.execute(sql`
          insert into tags(name, deleted_at)
          select 'Tag ' || lpad(n::text, 4, '0'), case when n=0 then now() end
          from generate_series(${count}, 0, -1) n
        `);
        await tx.execute(sql`
          insert into member_tags(member_id, tag_id, created_at, created_by_type, created_by_id)
          select ${member.id}::uuid, id, ${addedAt}::timestamptz,
            (case right(name, 1)::int % 4
              when 0 then 'user' when 1 then 'api' when 2 then 'import' else 'system'
            end)::actor_type, 'private@example.com'
          from tags
        `);
        return member.id;
      });
      for (const table of ['tags', 'member_tags'])
        if (state === 'healthy' || (state !== 'both' && state !== table))
          await t.superuser.query(`analyze ${table}`);

      const meter = measurePool(t.pool);
      const db = createDb(meter.pool);
      await db.tenant(ws, async (tx) => {
        const before = await plannerSettings(tx);
        const member = await getMember(tx, memberId);
        const names = Array.from(
          { length: count },
          (_, n) => `Tag ${String(n + 1).padStart(4, '0')}`,
        );
        expect(member.tags).toEqual(names);
        expect(member.tagAssignments).toEqual(
          names.map((name) => ({
            name,
            addedAt,
            addedBy: { type: ['user', 'api_key', 'system', 'system'][Number(name.at(-1)) % 4] },
          })),
        );
        expect(await plannerSettings(tx)).toEqual(before);
      });
      // Track the settings actually in effect for getMember's SQL, not a copy of its query.
      let recovery = false;
      const reads = [];
      for (const q of meter.statements) {
        if (q.text.includes("set_config('enable_nestloop','off'")) recovery = true;
        else if (q.text.includes("set_config('enable_nestloop',")) recovery = false;
        if (
          q.text.includes('from "member_tags" inner join "tags"') &&
          q.text.includes('order by "tags"."name"')
        )
          reads.push({ ...q, recovery });
      }
      expect(reads).toHaveLength(1);
      const read = reads[0];
      if (!read) throw Error('missing assignment read');
      expect(read.text).toContain('"member_tags"."created_at"');
      expect(read.text).toContain('"member_tags"."created_by_type"');
      // Only a workspace user's id is read, to look their name up by; no other actor's leaves the row.
      expect(read.text.match(/"created_by_id"/g)).toHaveLength(1);
      expect(read.text).toContain(
        `case when "member_tags"."created_by_type" = 'user' then "member_tags"."created_by_id" end`,
      );
      expect(read.recovery).toBe(state !== 'healthy');

      if (!benchmark) return;
      const bound = sql.join(
        read.text
          .split(/(\$\d+)/)
          .map((part) =>
            /^\$\d+$/.test(part)
              ? sql`${sql.param(read.values[Number(part.slice(1)) - 1])}`
              : sql.raw(part),
          ),
        sql``,
      );
      const plan = await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout='5s'`);
        if (read.recovery) await tx.execute(sql`set local enable_nestloop=off; set local jit=off`);
        return (
          await tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
            sql`explain(analyze,buffers,format json)${bound}`,
          )
        ).rows[0]?.['QUERY PLAN'][0];
      });
      if (!plan) throw Error('missing plan');
      reports.push({ state, text: read.text, recovery: read.recovery, ...plan });
      expect(work(plan.Plan)).toBeLessThan(count * 20);
      expect(plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks']).toBeLessThan(
        count * 10,
      );
    },
  );
});
