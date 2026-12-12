import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { contactPage } from '../../../apps/api/src/v2/contacts.js';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { chunk } from '../src/chunk.js';
import { type MemberLabels, memberLabels } from '../src/labels.js';
import { getMember } from '../src/query.js';
import { measurePool } from './measure-pool.js';

type Plan = {
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const statisticsTarget = 10_000;
const { memberTags, tags, segmentMembers, segments, memberCustomValues, customFields } = schema;
// Baseline label reader for paired whole-operation overhead comparisons.
type LegacyMemberLabels = Omit<MemberLabels, 'tags'> & {
  tags: Pick<MemberLabels['tags'][number], 'id' | 'name'>[];
};
async function legacyMemberLabels(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Map<string, LegacyMemberLabels>> {
  const out = new Map<string, LegacyMemberLabels>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  const get = (id: string): LegacyMemberLabels => {
    const existing = out.get(id);
    if (existing !== undefined) return existing;
    const fresh: LegacyMemberLabels = { tags: [], segments: [], customFields: [] };
    out.set(id, fresh);
    return fresh;
  };
  for (const id of ids) get(id);

  for (const slice of chunk(ids)) {
    const tagRows = await tx
      .select({ memberId: memberTags.memberId, id: tags.id, name: tags.name })
      .from(memberTags)
      .innerJoin(tags, eq(tags.id, memberTags.tagId))
      .where(and(inArray(memberTags.memberId, slice), isNull(tags.deletedAt)))
      .orderBy(tags.name);
    for (const r of tagRows) get(r.memberId).tags.push({ id: r.id, name: r.name });

    const segmentRows = await tx
      .select({ memberId: segmentMembers.memberId, id: segments.id, name: segments.name })
      .from(segmentMembers)
      .innerJoin(segments, eq(segments.id, segmentMembers.segmentId))
      .where(and(inArray(segmentMembers.memberId, slice), isNull(segments.deletedAt)))
      .orderBy(segments.name);
    for (const r of segmentRows) get(r.memberId).segments.push({ id: r.id, name: r.name });

    const valueRows = await tx
      .select({
        memberId: memberCustomValues.memberId,
        id: customFields.id,
        key: customFields.key,
        name: customFields.name,
        valueType: customFields.valueType,
        value: memberCustomValues.value,
      })
      .from(memberCustomValues)
      .innerJoin(customFields, eq(customFields.id, memberCustomValues.fieldId))
      .where(inArray(memberCustomValues.memberId, slice))
      .orderBy(customFields.key);
    for (const r of valueRows) {
      get(r.memberId).customFields.push({
        id: r.id,
        key: r.key,
        name: r.name,
        valueType: r.valueType,
        value: r.value,
      });
    }
  }
  return out;
}

it.skipIf(databaseUrl() === null)(
  'measures shared label hydration in actual optional v2 pages',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool),
      report: { error?: unknown; plans: { error?: unknown }[] }[] = [];
    const tables = [
      'members',
      'member_profiles',
      'tags',
      'member_tags',
      'segments',
      'segment_members',
      'custom_fields',
      'member_custom_values',
    ];
    try {
      // PostgreSQL 17 shares one sample across all columns, sized by the largest
      // target. 10,000 gives 3M rows, above this matrix's 361,220-row maximum;
      // member_id/field_id statistics therefore also see every row. Keep tiny
      // workspaces in the workspace_id MCV list: sampling can leave residual
      // frequency that puts an unseen tenant at/above the ten-row recovery cutoff.
      // This controls the fixture, not ADR 0039's production recovery policy.
      for (const table of tables)
        await t.superuser.query(
          `alter table ${table} set(autovacuum_enabled=false),alter column workspace_id set statistics ${statisticsTarget}`,
        );
      for (const shape of [
        { name: 'tiny', size: 1, fields: 1, tags: 1, segments: 1 },
        { name: 'one-field', size: 8, fields: 1, tags: 1, segments: 1 },
        { name: 'normal', size: benchmark ? 1000 : 80, fields: 20, tags: 40, segments: 20 },
        { name: 'wide', size: benchmark ? 1000 : 80, fields: 100, tags: 200, segments: 100 },
        { name: 'chunks', size: 601, fields: 1, tags: 2, segments: 2 },
      ])
        for (const state of shape.name === 'normal'
          ? ['healthy', 'unseen', ...tables.slice(2)]
          : ['healthy', 'unseen']) {
          const { size, fields, tags, segments } = shape;
          await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
          const ws = await seedWorkspace(t.system);
          const f = await t.db.tenant(ws, async (tx) => {
            await tx.execute(
              sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size})`,
            );
            await tx.execute(
              sql`insert into tags(name,deleted_at)select 'Tag '||lpad(n::text,3,'0'),case when n=1 and ${tags}>1 then now()end from generate_series(1,${tags})n`,
            );
            await tx.execute(
              sql`insert into segments(name,deleted_at)select 'Segment '||lpad(n::text,3,'0'),case when n=1 and ${segments}>1 then now()end from generate_series(1,${segments})n`,
            );
            await tx.execute(
              sql`insert into custom_fields(key,name)select case when n=4 then 'companyDomain' when n=5 then 'company_domain' else 'field'||lpad(n::text,3,'0') end,'Field '||n from generate_series(1,${fields})n`,
            );
            await tx.execute(
              sql`insert into member_tags(member_id,tag_id)select m.id,t.id from members m cross join tags t where t.name<=${`Tag ${String(Math.min(5, tags)).padStart(3, '0')}`}`,
            );
            await tx.execute(
              sql`insert into segment_members(member_id,segment_id)select m.id,s.id from members m cross join segments s where s.name<='Segment 003'`,
            );
            await tx.execute(
              sql`insert into member_custom_values(member_id,field_id,value)select m.id,f.id,case when f.key='field001' then null when f.key='field002' then '  value  ' when f.key='field003' then '00123' when f.key='companyDomain' then 'https://primary.example' when f.key='company_domain' then 'https://secondary.example' else m.id::text||':'||f.key end from members m cross join custom_fields f`,
            );
            return {
              members: (
                await tx.execute<{ id: string }>(sql`select id from members order by id`)
              ).rows.map((r) => r.id),
              tags: (
                await tx.execute<{ id: string }>(
                  sql`select id from tags where deleted_at is null and name<=${`Tag ${String(Math.min(5, tags)).padStart(3, '0')}`} order by name`,
                )
              ).rows.map((r) => `l_${r.id}`),
              segments: (
                await tx.execute<{ id: string; name: string }>(
                  sql`select id,name from segments where deleted_at is null and name<='Segment 003' order by name`,
                )
              ).rows.map((r) => ({ id: `s_${r.id}`, name: r.name })),
              fields: (
                await tx.execute<{ id: string; key: string }>(
                  sql`select id,key from custom_fields order by key`,
                )
              ).rows,
            };
          });
          for (const table of tables)
            if (state === 'healthy' || (state !== 'unseen' && state !== table))
              await t.superuser.query(`analyze ${table}`);
          const expectedValue = (id: string, key: string) =>
            key === 'field001'
              ? null
              : key === 'field002'
                ? '  value  '
                : key === 'field003'
                  ? '00123'
                  : key === 'companyDomain'
                    ? 'https://primary.example'
                    : key === 'company_domain'
                      ? 'https://secondary.example'
                      : `${id}:${key}`;
          for (const limit of shape.name === 'chunks'
            ? [601]
            : [...new Set([1, Math.min(25, size), Math.min(100, size)])]) {
            const selected = f.members.slice(0, limit);
            const timings: unknown[] = [];
            for (const pass of [0, 1])
              for (const variant of pass === 0 ? ['legacy', 'current'] : ['current', 'legacy']) {
                meter.statements.length = 0;
                const start = performance.now();
                const labels = await db.tenant(ws, (tx) =>
                  (variant === 'legacy' ? legacyMemberLabels : memberLabels)(tx, [
                    ...selected,
                    ...selected.slice(0, 2),
                  ]),
                );
                const ms = performance.now() - start;
                for (const id of selected) {
                  const mine = labels.get(id);
                  expect(mine?.tags.map((t) => `l_${t.id}`)).toEqual(f.tags);
                  expect(mine?.segments.map((t) => ({ id: `s_${t.id}`, name: t.name }))).toEqual(
                    f.segments,
                  );
                  expect(mine?.customFields.map((c) => ({ id: c.id, value: c.value }))).toEqual(
                    f.fields.map((field) => ({
                      id: field.id,
                      value: expectedValue(id, field.key),
                    })),
                  );
                }
                expect(labels.size).toBe(selected.length);
                if (shape.name === 'chunks') {
                  for (const relation of ['tags', 'segments', 'custom_fields'])
                    expect(
                      meter.statements.filter((q) => q.text.includes(`inner join "${relation}"`)),
                    ).toHaveLength(2);
                  if (variant === 'current') {
                    let recovery = false;
                    for (const q of meter.statements) {
                      if (q.text.includes("set_config('enable_nestloop','off'")) recovery = true;
                      else if (q.text.includes("set_config('enable_nestloop',")) recovery = false;
                      if (q.text.includes('inner join'))
                        expect(recovery, `${state} chunk: ${q.text}`).toBe(state === 'unseen');
                    }
                  }
                }
                timings.push({ variant, pass, ms });
              }
            if (shape.name === 'chunks') {
              report.push({ shape, state, limit, timings, plans: [] } as (typeof report)[number]);
              continue;
            }
            await db.tenant(ws, async (tx) => {
              const before = meter.statements.length;
              expect((await memberLabels(tx, [])).size).toBe(0);
              expect(meter.statements.length).toBe(before);
            });
            meter.statements.length = 0;
            const start = performance.now();
            let error: unknown,
              result: unknown,
              ms = 0;
            try {
              const r = await db.tenant(ws, async (tx) => {
                if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                return contactPage(tx, {
                  limit,
                  offset: 0,
                  direction: 'asc',
                  cols: new Set(['tags', 'segments', 'cf_*', 'companywebsite']),
                  wantsRecordCount: false,
                  publicUrl: 'https://example.test',
                });
              });
              ms = performance.now() - start;
              expect(r.contacts.map((c) => c.id)).toEqual(
                f.members.slice(0, limit).map((id) => `c_${id}`),
              );
              for (const c of r.contacts) {
                const companyField = f.fields.find(
                  (field) => field.key === 'companyDomain' || field.key === 'company_domain',
                );
                expect(c.companyWebsite).toBe(
                  companyField ? expectedValue(c.id.slice(2), companyField.key) : null,
                );
                expect(c.tags).toEqual(f.tags);
                expect(c.segments).toEqual(f.segments);
                // A cleared value is omitted from the v2 contact (docs/api-compat.md).
                expect(c.customFields).toEqual(
                  Object.fromEntries(
                    f.fields
                      .filter((field) => expectedValue(c.id.slice(2), field.key) !== null)
                      .map((field) => [
                        `cf_${field.id}`,
                        { type: 'string', value: expectedValue(c.id.slice(2), field.key) },
                      ]),
                  ),
                );
              }
              result = { contacts: r.contacts.length };
            } catch (e) {
              ms ||= performance.now() - start;
              error = { message: String(e), cause: String((e as Error).cause) };
            }
            const statements = [...meter.statements],
              plans: { error?: unknown }[] = [];
            const id = selected[0];
            if (id) {
              const member = await db.tenant(ws, (tx) => getMember(tx, id, { fields: ['custom'] }));
              expect(member.customFields?.map((c) => ({ key: c.key, value: c.value }))).toEqual(
                f.fields.map((field) => ({ key: field.key, value: expectedValue(id, field.key) })),
              );
            }
            let recovery = false;
            let matched = 0;
            for (const q of statements) {
              if (q.text.includes("set_config('enable_nestloop','off'")) recovery = true;
              else if (q.text.includes("set_config('enable_nestloop',")) recovery = false;
              if (
                !/select/i.test(q.text) ||
                !['member_tags', 'segment_members', 'member_custom_values'].some(
                  (table) => q.text.includes(`"${table}"`) && q.text.includes('inner join'),
                )
              )
                continue;
              matched += 1;
              const pair = q.text.includes('member_custom_values')
                ? ['member_custom_values', 'custom_fields']
                : q.text.includes('member_tags')
                  ? ['member_tags', 'tags']
                  : ['segment_members', 'segments'];
              if (state === 'healthy' || shape.name === 'tiny') expect(recovery).toBe(false);
              // The unseen one-field shape has exactly eight assignments: it
              // must disprove a one-row estimate, even with only one definition.
              else expect(recovery).toBe(state === 'unseen' || pair.includes(state));
              if (!benchmark) continue;
              const bound = sql.join(
                q.text
                  .split(/(\$\d+)/)
                  .map((p) =>
                    /^\$\d+$/.test(p)
                      ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}`
                      : sql.raw(p),
                  ),
                sql``,
              );
              const plan = await t.db.tenant(ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                if (recovery)
                  await tx.execute(sql`set local enable_nestloop=off;set local jit=off`);
                return (
                  await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                    sql`explain(analyze,buffers,format json)${bound}`,
                  )
                ).rows[0]?.['QUERY PLAN'][0];
              });
              if (!plan) throw Error('missing plan');
              const perMember = q.text.includes('member_custom_values')
                ? fields
                : q.text.includes('member_tags')
                  ? Math.min(5, tags)
                  : Math.min(3, segments);
              expect(work(plan.Plan)).toBeLessThan(10000 + selected.length * perMember * 12);
              plans.push({ text: q.text, plan, recovery } as (typeof plans)[number]);
            }
            expect(matched).toBe(3);
            expect(plans).toHaveLength(benchmark ? 3 : 0);
            report.push({
              shape,
              state,
              limit,
              ms,
              result,
              error,
              timings,
              statements,
              plans,
            } as (typeof report)[number]);
          }
        }
      // Guard the full-sample premise if future shapes grow this disposable DB.
      // Counts are outside the measured operations and include every tenant.
      for (const table of tables) {
        const rows = await t.superuser.query<{ n: number }>(
          `select count(*)::int as n from ${table}`,
        );
        expect(rows.rows[0]?.n, `${table} must fit the ANALYZE sample`).toBeLessThanOrEqual(
          300 * statisticsTarget,
        );
      }
      expect(report.filter((r) => r.error || r.plans.some((p) => p.error))).toEqual([]);
    } finally {
      writeFileSync(
        join(tmpdir(), `commonfolk-member-labels-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  180000,
);
