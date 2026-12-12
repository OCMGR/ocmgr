/**
 * Legacy memberless organisations are swept by the hourly
 * `analytics.refresh` job, through the shared dissolution path.
 *
 * The incremental rebuild dissolves only companies its own members touched,
 * and untagging dissolves only what it unprotected. The sweep catches
 * orphans with stale `member_count` values without waiting for a full
 * `ocmgr organisations rebuild`, and announces their dissolution to sinks.
 */
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { analyticsRefreshJob, sweepLegacyOrganisations } from '../src/analytics-jobs.js';
import { ORPHAN_SWEEP_LIMIT, sweepOrphanedOrganisations } from '../src/organisation-dissolution.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

describe.skipIf(databaseUrl() === null)('legacy orphan organisation sweep', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function seedLegacy(orphans: number) {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      // Memberless, with the headcount it had when its last member left.
      await tx.execute(sql`insert into organisations(key,kind,name,domain,member_count,source_counts)
        select 'domain:orphan'||n||'.example','email_domain','Orphan '||n,'orphan'||n||'.example',3,'{"github":3}'::jsonb
        from generate_series(1,${orphans}) n`);
      const [tagged, aliased, noted, custom, alive] = (
        await tx.execute<{ id: string; key: string }>(sql`
          insert into organisations(key,kind,name,domain) values
            ('domain:tagged.example','email_domain','Tagged','tagged.example'),
            ('domain:aliased.example','email_domain','Aliased','aliased.example'),
            ('domain:noted.example','email_domain','Noted','noted.example'),
            ('domain:custom.example','email_domain','Custom','custom.example'),
            ('domain:alive.example','email_domain','Alive','alive.example')
          returning id, key`)
      ).rows;
      if (!tagged || !aliased || !noted || !custom || !alive) throw Error('fixture');
      const [tag] = await tx.insert(schema.tags).values({ name: 'customer' }).returning();
      if (!tag) throw Error('tag');
      await tx.insert(schema.organisationTags).values({ organisationId: tagged.id, tagId: tag.id });
      await tx.insert(schema.organisationAliases).values({
        canonicalKey: 'domain:canonical.example',
        aliasKey: aliased.key,
      });
      await tx
        .insert(schema.notes)
        .values({ organisationId: noted.id, body: 'Renewal in March', requestId: 'note-1' });
      const [field] = await tx
        .insert(schema.customFields)
        .values({ key: 'tier', name: 'Tier', subject: 'organisation' })
        .returning();
      if (!field) throw Error('field');
      await tx
        .insert(schema.organisationCustomValues)
        .values({ organisationId: custom.id, fieldId: field.id, value: 'gold' });
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw Error('member');
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        values (${conn}::uuid,'github','alive',${member.id}::uuid)`);
      await tx.insert(schema.organisationMembers).values({
        organisationId: alive.id,
        memberId: member.id,
      });
    });
    return ws;
  }
  const state = (ws: string) =>
    t.db.tenant(ws, async (tx) => ({
      names: (
        await tx.execute<{ name: string }>(sql`select name from organisations order by name`)
      ).rows.map((r) => r.name),
      dissolved: (
        await tx.execute<{ id: string }>(
          sql`select payload->>'organisation_id' as id from outbound_events
              where topic = 'organisation.dissolved' order by 1`,
        )
      ).rows.map((r) => r.id),
    }));

  const idsForKeys = (ws: string, keys: string[]) =>
    t.db.tenant(ws, async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`select id from organisations
        where key = any(${sql.param(keys)}::text[]) order by id`)
      ).rows.map((r) => r.id),
    );

  it('dissolves each orphan once, announces it once, spares the protected, then does nothing', async () => {
    const ws = await seedLegacy(3);
    const ids = await idsForKeys(ws, [
      'domain:orphan1.example',
      'domain:orphan2.example',
      'domain:orphan3.example',
    ]);
    expect(ids).toHaveLength(3);
    expect(await sweepLegacyOrganisations(t.db, [ws])).toBe(3);
    const once = await state(ws);
    expect(once.names).toEqual(['Aliased', 'Alive', 'Custom', 'Noted', 'Tagged']);
    expect(once.dissolved).toEqual(ids);
    // With no attributable members left, only the stable ID identifies the organisation.
    const named = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`select id from outbound_events
      where topic = 'organisation.dissolved' and payload ?| array['key','domain','name','github_login']`),
    );
    expect(named.rows).toHaveLength(0);
    // Idempotent: nothing left to dissolve, nothing announced twice.
    expect(await sweepLegacyOrganisations(t.db, [ws])).toBe(0);
    expect(await state(ws)).toEqual(once);
  });

  it('is bounded per run, and the next run takes the rest', async () => {
    const ws = await seedLegacy(5);
    expect(await t.db.tenant(ws, (tx) => sweepOrphanedOrganisations(tx, 2))).toBe(2);
    expect((await state(ws)).dissolved).toHaveLength(2);
    expect(await t.db.tenant(ws, (tx) => sweepOrphanedOrganisations(tx, 2))).toBe(2);
    expect(await t.db.tenant(ws, (tx) => sweepOrphanedOrganisations(tx, 2))).toBe(1);
    expect(await t.db.tenant(ws, (tx) => sweepOrphanedOrganisations(tx, 2))).toBe(0);
    const after = await state(ws);
    expect(after.dissolved).toHaveLength(5);
    expect(new Set(after.dissolved).size).toBe(5);
    expect(after.names).toEqual(['Aliased', 'Alive', 'Custom', 'Noted', 'Tagged']);
  });

  /*
   * The sweep runs every hour in every workspace, so it must not hold the
   * graph write fence (lock_workspace, which ingest, match and profiles take)
   * while it merely looks: most hours there is nothing to dissolve.
   */
  it('takes no workspace lock when there is nothing to sweep', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const advisory = await t.db.tenant(ws, async (tx) => {
      expect(await sweepOrphanedOrganisations(tx)).toBe(0);
      return (
        await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`,
        )
      ).rows[0]?.n;
    });
    expect(advisory).toBe(0);
  });

  /*
   * ADR 0039: a tenant the statistics have not seen yet looks nearly empty.
   * A nested-loop anti join for the whole-workspace NOT EXISTS scan would
   * read the whole tenant per organisation: quadratic work that can hit the
   * statement timeout. The candidate search is probed and, when the estimate
   * is disproved, planned without nested loops.
   */
  it('finds candidates without nested loops when the tenant is unseen by the statistics', async () => {
    const other = await seedLegacy(1);
    expect(other).toBeTruthy();
    await t.superuser.query(
      'analyze organisations; analyze organisation_members; analyze members; analyze organisation_tags; analyze notes; analyze organisation_aliases; analyze organisation_custom_values',
    );
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1, 3000)`,
      );
      await tx.execute(sql`insert into organisations(key,kind,name,domain)
        select 'domain:busy'||n||'.example','email_domain','Busy '||n,'busy'||n||'.example' from generate_series(1, 3000) n`);
      await tx.execute(sql`insert into organisation_members(organisation_id, member_id)
        select o.id, m.id
        from (select id, row_number() over (order by id) as n from organisations) o
        join (select id, row_number() over (order by id) as n from members) m using (n)`);
      await tx.execute(sql`insert into organisations(key,kind,name,domain)
        select 'domain:gone'||n||'.example','email_domain','Gone '||n,'gone'||n||'.example' from generate_series(1, 4) n`);
    });
    const text = (q: string | SQLWrapper) =>
      typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
    type Plan = {
      'Actual Rows': number;
      'Actual Loops': number;
      'Rows Removed by Filter'?: number;
      'Rows Removed by Join Filter'?: number;
      Plans?: Plan[];
    };
    const work = (p: Plan): number =>
      (p['Actual Rows'] +
        (p['Rows Removed by Filter'] ?? 0) +
        (p['Rows Removed by Join Filter'] ?? 0)) *
        p['Actual Loops'] +
      (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
    const searches: { nestloop: string; work?: number }[] = [];
    const swept = await t.db.tenant(ws, async (tx) => {
      const spy = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== 'execute') return Reflect.get(target, prop, receiver);
          return async (q: SQL) => {
            if (/order by c\.id/.test(text(q)) && !/^\s*delete/i.test(text(q))) {
              const [setting] = (
                await target.execute<{ n: string }>(
                  sql`select current_setting('enable_nestloop') as n`,
                )
              ).rows;
              const search: { nestloop: string; work?: number } = { nestloop: setting?.n ?? '' };
              searches.push(search);
              if (benchmark) {
                const [plan] = (
                  await target.execute<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
                    sql`explain (analyze, format json) ${q}`,
                  )
                ).rows;
                const root = plan?.['QUERY PLAN'][0]?.Plan;
                if (!root) throw new Error('no plan');
                search.work = work(root);
              }
            }
            return target.execute(q);
          };
        },
      });
      return sweepOrphanedOrganisations(spy as TenantTx);
    });
    expect(swept).toBe(4);
    expect(searches).toHaveLength(1);
    expect(searches[0]?.nestloop).toBe('off');
    // Linear in the tenant (a few passes over 3,004 organisations and 3,000
    // memberships), not the ~4.5M a per-organisation scan of the tenant costs.
    if (benchmark) expect(searches[0]?.work).toBeLessThan(100_000);
    expect((await state(ws)).dissolved).toHaveLength(4);
  });

  it('runs from the hourly analytics.refresh job for every workspace', async () => {
    const a = await seedLegacy(2);
    const b = await seedLegacy(1);
    await analyticsRefreshJob(t.db).run({}, {} as never);
    expect((await state(a)).dissolved).toHaveLength(2);
    expect((await state(b)).dissolved).toHaveLength(1);
    await analyticsRefreshJob(t.db).run({}, {} as never);
    expect((await state(a)).dissolved).toHaveLength(2);
    expect((await state(b)).dissolved).toHaveLength(1);
  });
  /*
   * The sweep is one transaction per workspace so that one workspace's
   * failure cannot cost the others their hour: they are still swept, and
   * the failure is still the job's, so the run reads as failed.
   */
  it('sweeps the other workspaces when one fails, and still reports the failure', async () => {
    const a = await seedLegacy(2);
    const broken = await seedLegacy(2);
    const b = await seedLegacy(1);
    const failure = new Error('one workspace could not be swept');
    const failing = (ws: string): Pick<TenantDb, 'tenant'> => ({
      tenant: (id, fn) =>
        t.db.tenant(id, (tx) =>
          fn(
            id !== ws
              ? tx
              : (new Proxy(tx, {
                  get(target, prop, receiver) {
                    if (prop !== 'execute') return Reflect.get(target, prop, receiver);
                    return async (q: SQLWrapper) => {
                      if (new PgDialect().sqlToQuery(q.getSQL()).sql.includes('order by c.id'))
                        throw failure;
                      return target.execute(q as SQL);
                    };
                  },
                }) as TenantTx),
          ),
        ),
    });
    // The broken workspace is in the middle: those before and after it both go.
    await expect(sweepLegacyOrganisations(failing(broken), [a, broken, b])).rejects.toBe(failure);
    expect((await state(a)).dissolved).toHaveLength(2);
    expect((await state(b)).dissolved).toHaveLength(1);
    expect((await state(broken)).dissolved).toEqual([]);
    expect((await state(broken)).names).toContain('Orphan 1');

    // The hourly job carries the same failure, after sweeping everybody else.
    const c = await seedLegacy(1);
    await expect(
      analyticsRefreshJob({ ...t.db, ...failing(broken) } as TenantDb).run({}, {} as never),
    ).rejects.toBe(failure);
    expect((await state(c)).dissolved).toHaveLength(1);
    expect((await state(broken)).dissolved).toEqual([]);
  });

  /*
   * Clearing a custom value writes a null-valued row. A cleared value is no
   * value: the orphan dissolves, its null row goes with it, and a company
   * still holding a real value beside a cleared one stays.
   */
  it('dissolves an orphan whose only custom value was cleared, and keeps a real value', async () => {
    const ws = await seedLegacy(0);
    await t.db.tenant(ws, async (tx) => {
      const [cleared] = (
        await tx.execute<{ id: string }>(sql`insert into organisations(key,kind,name,domain)
          values ('domain:cleared.example','email_domain','Cleared','cleared.example') returning id`)
      ).rows;
      const [field] = await tx
        .select()
        .from(schema.customFields)
        .where(sql`${schema.customFields.key} = 'tier'`);
      if (!cleared || !field) throw Error('fixture');
      await tx
        .insert(schema.organisationCustomValues)
        .values({ organisationId: cleared.id, fieldId: field.id, value: null });
      const [other] = await tx
        .insert(schema.customFields)
        .values({ key: 'region', name: 'Region', subject: 'organisation' })
        .returning();
      if (!other) throw Error('field');
      await tx.execute(sql`insert into organisation_custom_values(organisation_id, field_id, value)
        select id, ${other.id}::uuid, null from organisations where key = 'domain:custom.example'`);
    });
    const ids = await idsForKeys(ws, ['domain:cleared.example']);
    expect(ids).toHaveLength(1);
    expect(await sweepLegacyOrganisations(t.db, [ws])).toBe(1);
    expect((await state(ws)).names).toEqual(['Aliased', 'Alive', 'Custom', 'Noted', 'Tagged']);
    expect((await state(ws)).dissolved).toEqual(ids);
    const left = await t.db.tenant(ws, (tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int as n from organisation_custom_values`),
    );
    // `Custom`'s real value and its cleared one; the dissolved company's row went with it.
    expect(left.rows[0]?.n).toBe(2);
    // The app role's delete reaches cleared rows only (migration 0156).
    const refused = await t.db
      .tenant(ws, (tx) =>
        tx.execute(sql`delete from organisation_custom_values where value is not null`),
      )
      .catch((err: { cause?: { message?: string } }) => err.cause?.message);
    expect(refused).toMatch(/only a cleared value is deleted/);
  });

  it('dissolves an orphan whose alias was removed, and keeps one whose alias is live', async () => {
    const ws = await seedLegacy(0);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into organisations(key,kind,name,domain) values
        ('domain:unaliased.example','email_domain','Unaliased','unaliased.example'),
        ('domain:canonical.example','email_domain','Canonical','canonical.example')`);
      await tx.insert(schema.organisationAliases).values({
        canonicalKey: 'domain:somewhere.example',
        aliasKey: 'domain:unaliased.example',
        removedAt: new Date(),
      });
    });
    const ids = await idsForKeys(ws, ['domain:unaliased.example']);
    expect(ids).toHaveLength(1);
    expect(await sweepLegacyOrganisations(t.db, [ws])).toBe(1);
    // `Canonical` is the live alias's canonical side, `Aliased` its alias side.
    expect((await state(ws)).names).toEqual([
      'Aliased',
      'Alive',
      'Canonical',
      'Custom',
      'Noted',
      'Tagged',
    ]);
    expect((await state(ws)).dissolved).toEqual(ids);
  });

  it('honours the per-run limit in every workspace it sweeps', async () => {
    const a = await seedLegacy(ORPHAN_SWEEP_LIMIT + 2);
    const b = await seedLegacy(ORPHAN_SWEEP_LIMIT + 1);
    expect(await sweepLegacyOrganisations(t.db, [a, b])).toBe(2 * ORPHAN_SWEEP_LIMIT);
    expect((await state(a)).dissolved).toHaveLength(ORPHAN_SWEEP_LIMIT);
    expect((await state(b)).dissolved).toHaveLength(ORPHAN_SWEEP_LIMIT);
    expect(await sweepLegacyOrganisations(t.db, [a, b])).toBe(3);
    expect(await sweepLegacyOrganisations(t.db, [a, b])).toBe(0);
    expect((await state(a)).names).toEqual(['Aliased', 'Alive', 'Custom', 'Noted', 'Tagged']);
    expect((await state(b)).names).toEqual(['Aliased', 'Alive', 'Custom', 'Noted', 'Tagged']);
  });
});
