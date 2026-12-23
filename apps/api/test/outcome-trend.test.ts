import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { seedConnection } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

async function seed(h: ApiHarness) {
  const { id } = await h.json<{ id: string }>(
    '/v1/outcomes',
    post(
      {
        name: 'Newcomers returning',
        state: 'active',
        request_key: randomUUID(),
        definition: { start: 'first', goal: 'contribution', hours: 720 },
      },
      h.adminToken,
    ),
  );
  // Two 60-day cohorts. Half the previous cohort had later deadlines.
  await h.t.db.tenant(h.workspaceId, (tx) =>
    tx.execute(sql`
 insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,state)
 select p.id,p.revision,p.definition,gen_random_uuid(),gen_random_uuid(),s.start_at,s.start_at+interval '30 days',
 case when s.start_at>now()-interval '30 days' then 'pending'
 when mod(i*7,100)<(case when previous then 24 else 30 end) then 'met' else 'missed' end
 from outcome_plans p cross join (values (true),(false)) as period(previous)
 cross join generate_series(1,200) as n(i)
 cross join lateral (select now()-make_interval(days=>case when previous then 60 else 0 end)-i*interval '7 hours 10 minutes' as start_at) s
 where p.id=${id}
 `),
  );
  return id;
}
it.skipIf(databaseUrl() === null)(
  'keeps full-cohort trends live in saved reports and gates each overridden plan',
  async () => {
    const h = await apiHarness();
    try {
      const id = await seed(h);
      const { trend, entries } = await h.json<{
        entries: unknown[];
        trend: { source: string; chart: unknown; baseline: { measured: number }; rows: unknown[] };
      }>(`/v1/outcomes/${id}?limit=1&state=pending`);
      expect(entries).toHaveLength(1);
      expect(trend.baseline.measured).toBe(100);
      expect(trend.rows).toContainEqual(
        expect.objectContaining({ series: 'Candidate', current: true, measured: 100, met: 30 }),
      );
      expect(trend.rows).toContainEqual(
        expect.objectContaining({ series: 'Baseline', current: true, measured: 100, met: 24 }),
      );
      const report = await h.json<{ id: string }>(
        '/v1/reports',
        post({
          name: 'Outcomes',
          sql: trend.source,
          params: { 1: id, 2: 1, 3: 60 },
          chart: trend.chart,
          pinned: true,
        }),
      );
      const run = `/v1/reports/${report.id}/run`;
      const live = await h.json<{ rows: unknown[] }>(run, post({ format: 'vega' }, h.readToken));
      expect(live).toMatchObject({
        spec: trend.chart,
        config: expect.any(Object),
        outcome: {
          candidate: { met: 30, measured: 100 },
          baseline: { met: 24, measured: 100 },
          difference: { estimate: expect.closeTo(0.06) },
        },
      });
      expect(live.rows).toContainEqual(
        expect.objectContaining({ series: 'Forecast', lower: expect.any(Number) }),
      );
      const image = await h.json<{ data: string }>(run, post({ format: 'svg', compact: true }));
      expect(image.data).toContain('Candidate');
      expect(image.data).toContain('Baseline');
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.execute(sql`update outcome_cases set state='missed' where state='met'`),
      );
      expect((await h.json<{ rows: unknown[] }>(run, post({}))).rows).toContainEqual(
        expect.objectContaining({ series: 'Candidate', current: true, met: 0 }),
      );
      expect((await h.request(run, post({ params: { 1: randomUUID() } }))).status).toBe(404);
      expect((await h.request(run, post({ params: { 3: 731 } }))).status).toBe(400);
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.execute(
          sql`update outcome_plans set definition=definition||'{"follow":"private"}'::jsonb where id=${id}`,
        ),
      );
      expect((await h.request(run, post({}, h.readToken))).status).toBe(404);
      expect((await h.request(run, post({}, h.adminToken))).status).toBe(200);
    } finally {
      await h.close();
    }
  },
  60000,
);

it.runIf(process.env.OCMGR_OUTCOME_CHART_LIVE === '1')(
  'checks the chart at desktop and phone widths and pins it',
  async () => {
    const { checkOutcomeChart } = await import('../../web/scripts/outcomes-live.js');
    const h = await apiHarness({
      auth: true,
      webRoot: join(import.meta.dirname, '../../web/dist'),
    });

    try {
      const id = await seed(h);
      await h.t.db.tenant(h.workspaceId, (tx) => seedConnection(tx));
      if (!h.signIn) throw new Error('No session');
      const cookies = await h.signIn('results@example.test', {
        workspaceId: h.workspaceId,
        role: 'owner',
      });
      await checkOutcomeChart((path, init) => h.request(path, { ...init, cookies }), id);
    } finally {
      await h.close();
    }
  },
  90000,
);
