/**
 * The attribution reads stay bounded (ADR 0046): the report
 * walks the stored answers and the window rather than the workspace's history, a
 * link's counts walk its own clicks, and a tenant ingested since the last ANALYZE
 * gets the recovered plan (ADR 0039). The semantics run in every suite; the plan
 * and buffer bounds only under `DATABASE_PERFORMANCE_BENCHMARK=1`.
 */
import { randomBytes } from 'node:crypto';
import { linkSettingsFrom } from '@ocmgr/core';
import { createDb, type TenantDb, withPlanRecovery } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getAttributionReport, reresolveActivities } from '../src/attribution.js';
import { organisationLinks } from '../src/link-reads.js';
import { attributionPlanRecovery } from '../src/link-sql.js';
import { getTrackedLink, type LinkRuntime, listTrackedLinks } from '../src/links.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const members = benchmark ? 4_000 : 120;
const oldConversions = benchmark ? 40_000 : 400;

type Statement = { text: string; values: unknown[] };
const statements: Statement[] = [];
function tracked<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (prop === 'connect' && typeof value === 'function')
        return async () => tracked(await value.call(object));
      if (prop === 'query' && typeof value === 'function')
        return async (...args: unknown[]) => {
          const config = args[0] as string | { text: string; values?: unknown[] };
          statements.push({
            text: typeof config === 'string' ? config : config.text,
            values:
              (Array.isArray(args[1])
                ? args[1]
                : typeof config === 'string'
                  ? []
                  : config.values) ?? [],
          });
          return value.apply(object, args);
        };
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
const bind = (q: Statement) =>
  sql.join(
    q.text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('attribution read plans', () => {
  let t: TestDatabase;
  let db: TenantDb;
  let healthy: string;
  let unseen: string;
  const settings = linkSettingsFrom({
    OCMGR_LINKS: 'on',
    OCMGR_LINK_POOL_HOSTS: 'goto.community',
    OCMGR_PUBLIC_URL: 'https://ocmgr.example',
  });

  const historical = new Map<string, string>();
  const seed = async (): Promise<string> => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      await tx.execute(sql`with seeded as (
          insert into members(id) select gen_random_uuid() from generate_series(1, ${members})
          returning id)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${connection}::uuid, 'github', id::text, id from seeded`);
      const slug = randomBytes(4)
        .toString('hex')
        .replace(/[01il o]/g, 'x')
        .slice(0, 7)
        .padEnd(7, 'x');
      const [link] = (
        await tx.execute<{ id: string }>(sql`insert into tracked_links
          (host, slug, target_url, channel, source, utm_source, utm_medium, utm_content, created_by_type, created_at)
          values ('goto.community', ${slug}, 'https://example.com', 'email', 'email', 'email',
            'email', 'shared-banner', 'user', now() - interval '1 year') returning id`)
      ).rows;
      const edits = benchmark ? 1000 : 10;
      await tx.execute(sql`insert into audit_events (actor_type, action, subjects, "before", "after", created_at)
        select 'system', 'tracked_link.updated', jsonb_build_object('linkId', ${link?.id}::text),
          jsonb_build_object('utmCampaign', 'campaign-' || (g-1)), jsonb_build_object('utmCampaign', 'campaign-' || g),
          now() - interval '91 days' + g * interval '1 second' from generate_series(1,${edits}) g`);
      await tx.execute(
        sql`update tracked_links set utm_campaign = ${`campaign-${edits}`} where id = ${link?.id}::uuid`,
      );
      await tx.execute(sql`insert into audit_events (actor_type, action, subjects)
        select 'system', 'test.unrelated', '{}'::jsonb from generate_series(1,${oldConversions})`);
      const [probe] = (
        await tx.execute<{ id: string }>(sql`insert into activity_events
         (connection_id, external_id, identity_id, type, occurred_at)
         select ${connection}::uuid, 'historical-probe', id, 'form_submitted', now() - interval '91 days' from identities limit 1 returning id`)
      ).rows;
      historical.set(ws, probe?.id as string);
      await tx.execute(sql`insert into activity_attributions (activity_event_id, utm_source, utm_medium,
        utm_campaign, utm_content) values (${probe?.id}::uuid, 'email', 'email', 'campaign-0', 'shared-banner')`);
      // Old history the default window must not walk, and a recent answered week.
      await tx.execute(sql`with people as (select array_agg(id) as ids from identities)
        insert into activity_events (connection_id, external_id, identity_id, type, occurred_at)
        select ${connection}::uuid, 'old-' || g, people.ids[1 + g % ${members}], 'form_submitted',
          now() - interval '200 days' - (g || ' minutes')::interval
        from generate_series(1, ${oldConversions}) g, people`);
      await tx.execute(sql`with recent as (
          insert into activity_events (connection_id, external_id, identity_id, type, occurred_at)
          select ${connection}::uuid, 'new-' || i.id, i.id, 'form_submitted',
            now() - interval '2 days'
          from identities i returning id)
        insert into conversion_attributions (activity_event_id, link_id, basis, model_version)
        select id, ${link?.id}::uuid, 'utm_link', 1 from recent`);
      await tx.execute(sql`insert into link_clicks (link_id, via, ua_class, clicked_at)
        select ${link?.id}::uuid, 'link', 'browser', now() - interval '200 days'
        from generate_series(1, ${oldConversions})`);
      await tx.execute(sql`insert into link_clicks (link_id, via, ua_class, clicked_at)
        select ${link?.id}::uuid, 'link', 'browser', now() - interval '2 days'
        from generate_series(1, ${members})`);
    });
    return ws;
  };

  beforeAll(async () => {
    t = await freshDatabase();
    db = createDb(tracked(t.pool));
    await t.superuser.query(
      ['identities', 'activity_events', 'link_clicks', 'conversion_attributions']
        .map((r) => `alter table ${r} set (autovacuum_enabled = false)`)
        .join(';'),
    );
    healthy = await seed();
    await t.superuser.query('analyze');
    unseen = await seed();
  }, 600_000);
  afterAll(async () => t?.close());

  /** Every captured read that names `relation`, explained as it ran. */
  async function explain(ws: string, relation: string, recovery: boolean) {
    const reads = statements.filter(
      (q) =>
        q.text.includes(relation) &&
        /^\s*(select|with)/i.test(q.text) &&
        !q.text.includes('explain'),
    );
    const plans: { text: string; plan: Plan }[] = [];
    for (const q of reads)
      await t.db.tenant(ws, (tx) =>
        withPlanRecovery(tx, recovery && 'joins', async () => {
          const row = (await tx.execute(sql`explain (analyze, buffers, format json) ${bind(q)}`))
            .rows[0] as { 'QUERY PLAN': { Plan: Plan }[] };
          const plan = row['QUERY PLAN'][0]?.Plan;
          if (plan) plans.push({ text: q.text, plan });
        }),
      );
    return plans;
  }

  it('reads the default window, and counts what is in it', async () => {
    const report = await db.tenant(healthy, (tx) => getAttributionReport(tx, {}, settings));
    expect(report.totals).toMatchObject({
      conversions: members,
      utm_link: members,
      unattributed: 0,
    });
    expect(report.rows.find((r) => r.key === 'email')).toMatchObject({ clicks: members });
  });

  for (const [label, workspace] of [
    ['healthy statistics', () => healthy],
    ['statistics that have not seen the tenant', () => unseen],
  ] as const)
    it(`bounds the report's work with ${label}`, async () => {
      const ws = workspace();
      statements.length = 0;
      const report = await db.tenant(ws, async (tx) => {
        if (benchmark) await tx.execute(sql`set local statement_timeout = '5s'`);
        return getAttributionReport(tx, {}, settings);
      });
      expect(report.totals.conversions).toBe(members);
      if (!benchmark) return;
      const recovery = await t.db.tenant(ws, (tx) => attributionPlanRecovery(tx));
      for (const relation of ['conversion_attributions', 'link_clicks', 'link_click_days']) {
        for (const { text, plan } of await explain(ws, relation, recovery)) {
          if (!text.includes('group by')) continue;
          // Old rows are in the window's way only through an index on it.
          const clicks = nodes(plan)
            .filter((n) => n['Relation Name'] === 'link_clicks')
            .reduce(
              (sum, n) =>
                sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
              0,
            );
          expect(clicks, text).toBeLessThan(members * 3);
          expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks'], text).toBeLessThan(40_000);
        }
      }
    });

  it.each(['healthy', 'unseen'])(
    'reads only link edits to recover a historical tuple with %s statistics',
    async (statistics) => {
      const ws = statistics === 'healthy' ? healthy : unseen;
      const id = historical.get(ws) as string;
      statements.length = 0;
      // Roll back this probe so the link-count cases can reuse their fixtures.
      await expect(
        db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout = '5s'`);
          await reresolveActivities(tx, [id]);
          const result = await tx.execute(
            sql`select basis from conversion_attributions where activity_event_id = ${id}::uuid`,
          );
          expect(result.rows).toEqual([{ basis: 'utm_link' }]);
          throw new Error('rollback historical probe');
        }),
      ).rejects.toThrow('rollback historical probe');
      if (!benchmark) return;
      const recovery = await t.db.tenant(ws, (tx) => attributionPlanRecovery(tx));
      const plans = await explain(ws, "action = 'tracked_link.updated'", recovery);
      expect(plans).toHaveLength(1);
      expect(plans.flatMap((p) => nodes(p.plan)).map((n) => n['Index Name'])).toContain(
        'audit_events_tracked_link_updated_idx',
      );
    },
  );

  it("keeps a link's counts to its own clicks", async () => {
    const ws = unseen;
    const runtime: Pick<LinkRuntime, 'settings'> = { settings };
    const listed = await db.tenant(ws, (tx) => listTrackedLinks(tx, {}, runtime));
    const id = listed.links[0]?.id as string;
    statements.length = 0;
    const view = await db.tenant(ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout = '10s'`);
      return getTrackedLink(tx, { id }, runtime);
    });
    expect(view.counts.clicks).toBe(oldConversions + members);
    expect(view.counts.conversions).toBe(members);
    if (!benchmark) return;
    const recovery = await t.db.tenant(ws, (tx) => attributionPlanRecovery(tx));
    for (const { text, plan } of await explain(ws, 'link_clicks', recovery)) {
      if (!text.includes('group by')) continue;
      const visits = nodes(plan)
        .filter((n) => n['Relation Name'] === 'link_clicks')
        .reduce(
          (sum, n) =>
            sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
          0,
        );
      expect(visits, text).toBeLessThan((oldConversions + members) * 2.5);
    }
  });

  it('answers an organisation’s rollup through the plan recovery with no organisation rows', async () => {
    const rows = await db.tenant(unseen, (tx) =>
      organisationLinks(tx, '00000000-0000-4000-8000-000000000000', settings),
    );
    expect(rows).toEqual([]);
  });
});
