/** Provenance consumes winner metadata while preserving complete historical trust checks. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { memberEnrichmentRows, memberProvenance } from '../src/provenance.js';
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
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const planWork = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((sum, child) => sum + planWork(child), 0);
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 2000 : 160;
const history = benchmark ? 200 : 20;
it.skipIf(databaseUrl() === null)(
  'bounds deep history reads and keeps provenance sentences and full enrichment history',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const reports: unknown[] = [];
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      return t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx, 'slack');
        const run = await seedIngestRun(tx, c);
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid() from generate_series(1,${size})`,
        );
        const member = (
          await tx.execute<{ id: string }>(sql`select id from members order by id limit 1`)
        ).rows[0]?.id;
        if (!member) throw Error('missing member');
        await tx.execute(
          sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'slack',id::text,id from members`,
        );
        await tx.execute(
          sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'slack','extra'||g,${member}::uuid from generate_series(1,2)g`,
        );
        await tx.execute(
          sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)select id,${run}::uuid,'email','person@community.example','person@community.example',true,now()-g*interval '1 day' from identities cross join generate_series(1,${history})g where member_id=${member}::uuid`,
        );
        await tx.execute(
          sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)select id,${run}::uuid,'email',id::text||'@community.example',id::text||'@community.example',true,now() from identities where member_id<>${member}::uuid`,
        );
        const ec = await seedConnection(tx, 'enrichment');
        const er = await seedIngestRun(tx, ec);
        await tx.execute(
          sql`update connections set config='{"provenance":"enrichment:pdl"}' where id=${ec}::uuid`,
        );
        const ei = (
          await tx.execute<{ id: string }>(
            sql`insert into identities(connection_id,source_kind,external_id,member_id)values(${ec}::uuid,'enrichment','enriched',${member}::uuid)returning id`,
          )
        ).rows[0]?.id;
        await tx.execute(
          sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,observed_at)select ${ei}::uuid,${er}::uuid,'title','Engineer','Engineer',now()-g*interval '1 day' from generate_series(1,${history})g`,
        );
        const wins = (
          await tx.execute<{ id: string; field: string }>(
            sql`select distinct on(o.field)o.id,o.field from observations o join identities i on i.id=o.identity_id where i.member_id=${member}::uuid order by o.field,o.observed_at desc,o.id desc`,
          )
        ).rows;
        const why = Object.fromEntries(
          wins.map((w) => [
            w.field,
            {
              value: w.field === 'email' ? 'person@community.example' : 'Engineer',
              rule: 'observed_at',
              chosen_obs: w.id,
              considered: [
                {
                  obs: w.id,
                  source: w.field === 'email' ? `slack:${c}` : `enrichment:${ec}`,
                  value: w.field === 'email' ? 'person@community.example' : 'Engineer',
                  lost_on: 'won',
                },
              ],
            },
          ]),
        );
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs,why)values(${member}::uuid,'{"email":"person@community.example","title":"Engineer"}',${JSON.stringify(why)}::jsonb)`,
        );
        return { ws, member, c, run, ei, ec, wins: wins.map((w) => w.id) };
      });
    };
    try {
      await t.superuser.query(
        'alter table observations set(autovacuum_enabled=false); alter table identities set(autovacuum_enabled=false); alter table activity_events set(autovacuum_enabled=false); alter table activity_tags set(autovacuum_enabled=false); alter table tags set(autovacuum_enabled=false)',
      );
      const healthy = await seed();
      await t.superuser.query('analyze');
      for (const state of ['healthy', 'unseen']) {
        const f = state === 'healthy' ? healthy : await seed();
        await db.tenant(f.ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          measured.statements.length = 0;
          const start = performance.now();
          const actual = await memberProvenance(tx, f.member);
          const elapsed = performance.now() - start;
          expect(actual).toEqual({
            memberId: f.member,
            rows: [
              {
                field: 'title',
                value: ['Engineer'],
                sentence: expect.stringMatching(/^People Data Labs · \d{4}-\d{2}-\d{2}$/),
              },
              { field: 'company', value: ['Community'], sentence: 'Email domain', derived: true },
              { field: 'email', value: ['person@community.example'], sentence: 'Slack, verified' },
            ],
          });
          const queries = measured.statements.filter(
            (q) =>
              /from "observations"|select o.id, o.observed_at/.test(q.text) &&
              !/^explain/i.test(q.text),
          );
          expect(queries).toHaveLength(2);
          expect(queries.every((q) => q.rows === 1)).toBe(true);
          const plans: unknown[] = [];
          if (benchmark)
            for (const q of queries) {
              const plan = (
                await tx.execute(sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`)
              ).rows;
              const root = (plan[0] as { 'QUERY PLAN': { Plan: Plan }[] })['QUERY PLAN'][0]?.Plan;
              if (!root) throw Error('missing plan');
              expect(planWork(root)).toBeLessThan(size * 8 + 100);
              expect(
                (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0),
              ).toBeLessThan(size * 5 + 100);
              plans.push({ text: q.text, rows: q.rows, plan });
            }
          expect(await memberEnrichmentRows(tx, f.member)).toHaveLength(history);
          // A losing alternative changes the sentence from the inline why data;
          // it must not acquire the winning enrichment source or verification.
          const profile = (
            await tx.execute<{ why: Record<string, unknown> }>(
              sql`select why from member_profiles where member_id=${f.member}::uuid`,
            )
          ).rows[0];
          const why = profile?.why ?? {};
          const [name] = (
            await tx.execute<{
              id: string;
            }>(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,observed_at)
            select id,${f.run}::uuid,'name','Ada','Ada',now() from identities where member_id=${f.member}::uuid and source_kind='slack' limit 1 returning id`)
          ).rows;
          if (!name) throw Error('missing name');
          const whyName = {
            value: 'Ada',
            rule: 'observed_at',
            chosen_obs: name.id,
            considered: [
              { obs: name.id, source: `slack:${f.c}`, value: 'Ada', lost_on: 'won' },
              {
                obs: f.wins[0],
                source: 'github:other',
                value: 'Other name',
                lost_on: 'observed_at',
              },
            ],
          };
          await tx.execute(
            sql`update member_profiles set attrs=attrs||'{"name":"Ada"}',why=${JSON.stringify({ ...why, name: whyName })}::jsonb where member_id=${f.member}::uuid`,
          );
          expect(
            (await memberProvenance(tx, f.member)).rows.find((r) => r.field === 'name')?.sentence,
          ).toBe('Slack, newer than GitHub');
          // Both union winners contribute metadata, even when chosen_obs names only one.
          const union = {
            value: ['one', 'two'],
            rule: 'union',
            chosen_obs: f.wins[0],
            considered: f.wins.map((obs, index) => ({
              obs,
              source: index === 0 ? `slack:${f.c}` : `enrichment:${f.ec}`,
              value: index === 0 ? 'one' : 'two',
              lost_on: 'won',
            })),
          };
          await tx.execute(
            sql`update member_profiles set attrs='{"url":["one","two"]}',why=${JSON.stringify({ url: union })}::jsonb where member_id=${f.member}::uuid`,
          );
          expect(await memberProvenance(tx, f.member)).toEqual({
            memberId: f.member,
            rows: [
              {
                field: 'links',
                value: ['one', 'two'],
                sentence: expect.stringMatching(/^Slack and People Data Labs · \d{4}-\d{2}-\d{2}$/),
              },
            ],
          });
          // A provider's corporate email can appear in the profile without establishing an employer.
          const emails = ['Person <person@gmail.com>', 'person@enriched.example'];
          const emailWhy = {
            ...union,
            value: emails,
            considered: union.considered.map((claim, index) => ({
              ...claim,
              value: emails[index],
            })),
          };
          await tx.execute(sql`update member_profiles set attrs=${JSON.stringify({ email: emails })}::jsonb,
            why=${JSON.stringify({ email: emailWhy })}::jsonb where member_id=${f.member}::uuid`);
          expect((await memberProvenance(tx, f.member)).rows.map((row) => row.field)).not.toContain(
            'company',
          );
          // The selected raw spelling can differ from the independent sighting.
          // Clearing that sighting leaves only the provider's address.
          const corporate = 'Person <person@company.example>';
          for (const lost_on of ['won', 'source_cleared']) {
            const employerWhy = {
              ...union,
              value: [corporate],
              considered: union.considered.map((claim, i) => ({
                ...claim,
                value: i === 0 ? 'person@COMPANY.example.' : corporate,
                lost_on: i === 0 ? lost_on : 'won',
              })),
            };
            await tx.execute(sql`update member_profiles set attrs=${JSON.stringify({ email: [corporate] })}::jsonb,
              why=${JSON.stringify({ email: employerWhy })}::jsonb where member_id=${f.member}::uuid`);
            const company = (await memberProvenance(tx, f.member)).rows.find(
              (r) => r.field === 'company',
            );
            expect(company?.value).toEqual(lost_on === 'won' ? ['Company'] : undefined);
          }
          // The unreferenced newer Slack-export sighting still revokes the old winner.
          await tx.execute(
            sql`update connections set config='{"connector":"slack-export"}' where id=${f.c}::uuid`,
          );
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select id,${f.run}::uuid,'email','person@community.example','person@community.example',false,now()+interval '1 day' from identities where member_id=${f.member}::uuid and source_kind='slack'`);
          await tx.execute(
            sql`update member_profiles set attrs='{"email":"person@community.example"}',why=${JSON.stringify(why)}::jsonb where member_id=${f.member}::uuid`,
          );
          expect(
            (await memberProvenance(tx, f.member)).rows.find((r) => r.field === 'email')?.sentence,
          ).toBe('Slack');
          const synthetic = {
            name: {
              value: 'Manual',
              rule: 'override',
              chosen_obs: 'override:member:name',
              considered: [
                { obs: 'override:member:name', source: 'self', value: 'Manual', lost_on: 'won' },
              ],
            },
            title: {
              value: 'Imported',
              rule: 'observed_at',
              chosen_obs: 'source:external',
              considered: [
                {
                  obs: 'source:external',
                  source: 'github:external',
                  value: 'Imported',
                  lost_on: 'won',
                },
              ],
            },
            company: {
              value: 'Manual company',
              rule: 'override',
              chosen_obs: f.wins[0],
              considered: [
                { obs: f.wins[0], source: `slack:${f.c}`, value: 'Manual company', lost_on: 'won' },
              ],
            },
          };
          await tx.execute(
            sql`update member_profiles set attrs='{"name":"Manual","title":"Imported","company":"Manual company"}',why=${JSON.stringify(synthetic)}::jsonb where member_id=${f.member}::uuid`,
          );
          measured.statements.length = 0;
          expect(await memberProvenance(tx, f.member)).toEqual({
            memberId: f.member,
            rows: [
              { field: 'name', value: ['Manual'], sentence: 'Set by hand' },
              { field: 'title', value: ['Imported'], sentence: 'GitHub' },
              { field: 'company', value: ['Manual company'], sentence: 'Set by hand' },
            ],
          });
          expect(measured.statements).toHaveLength(1);
          await tx.execute(
            sql`update member_profiles set attrs='{}',why='{}' where member_id=${f.member}::uuid`,
          );
          measured.statements.length = 0;
          expect(await memberProvenance(tx, f.member)).toEqual({ memberId: f.member, rows: [] });
          expect(measured.statements).toHaveLength(1);
          reports.push({ state, elapsed, actual, plans });
          writeFileSync(
            join(tmpdir(), `ocmgr-provenance-history-${benchmark ? 'benchmark' : 'default'}.json`),
            JSON.stringify(reports, null, 2),
          );
        });
      }
    } finally {
      await t.close();
    }
  },
  90000,
);
