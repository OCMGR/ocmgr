import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createReport,
  deleteReport,
  getReport,
  listReports,
  runReport,
  updateReport,
} from '../src/analytics-reports.js';
import { DEFAULT_REPORTS, initializeWorkspace } from '../src/default-reports.js';
import { classifyError } from '../src/errors.js';
import { createSegment, segmentStatus } from '../src/segments.js';

const chart = {
  data: { name: 'rows' },
  mark: 'bar',
  encoding: { x: { field: 'source', type: 'nominal' }, y: { field: 'n', type: 'quantitative' } },
};
describe.skipIf(databaseUrl() === null)('saved reports', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  const actor = { type: 'user' as const, id: 'ada' };
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
  });
  afterAll(async () => t?.close());
  it('counts a report that queries a segment using an uppercase UUID', async () => {
    const tenant = await seedWorkspace(t.system);
    const segment = await t.db.tenant(tenant, (tx) => createSegment(tx, { name: 'Readers' }));
    const report = await t.db.tenant(tenant, (tx) =>
      createReport(
        tx,
        {
          name: 'Readers',
          sql: 'select segment_id from analytics.segments where segment_id = $1::uuid',
          params: { 1: segment.id.toUpperCase() },
        },
        actor,
      ),
    );
    expect((await runReport(t.db, tenant, { id: report.id })).rows).toEqual([
      { segment_id: segment.id },
    ]);
    await t.db.tenant(tenant, async (tx) => {
      expect((await listReports(tx, { segment: segment.name })).reports).toEqual([report]);
      expect((await segmentStatus(tx, segment.id)).usedBy.reports).toBe(1);
    });
  });

  it('matches Unicode names and tags the same way as the directory and tag edits', async () => {
    const tenant = await seedWorkspace(t.system);
    await t.db.tenant(tenant, async (tx) => {
      for (const [word, match, distinct] of [
        ['ΟΣ', 'ος', 'οσ'],
        ['İzmir', 'i\u0307zmir', 'izmir'],
        ['Kelvin', 'kelvin', 'ke%vin'],
      ] as const) {
        const report = await createReport(
          tx,
          {
            name: `Weekly ${word}`,
            sql: 'select 1',
            tags: [word, match],
          },
          actor,
        );
        expect(report.tags).toEqual([word]);
        expect((await listReports(tx, { query: match, tag: match })).reports).toEqual([report]);
        expect((await listReports(tx, { query: distinct })).reports).toEqual([]);
        expect((await listReports(tx, { tag: distinct })).reports).toEqual([]);
        const edited = await updateReport(tx, { id: report.id, remove_tags: [match] }, actor);
        expect(edited.tags).toEqual([]);
      }
    });
  });

  it('labels reports from terminal operators without copying the operator ID into the label', async () => {
    const tenant = await seedWorkspace(t.system);
    await t.db.tenant(tenant, async (tx) => {
      const report = await createReport(
        tx,
        { name: 'Activity', sql: 'select 1' },
        {
          type: 'operator',
          id: 'local-user',
        },
      );
      expect(report).toMatchObject({
        created_by: 'operator:local-user',
        created_by_label: 'Terminal operator',
      });
      expect((await listReports(tx)).reports).toEqual([report]);
    });
  });

  it('keeps tags shared and stars personal across reads, edits, runs and deletion', async () => {
    const tenant = await seedWorkspace(t.system);
    const otherActor = { type: 'api' as const, id: actor.id };
    const saved = await t.db.tenant(tenant, (tx) =>
      createReport(
        tx,
        { name: 'Growth', sql: 'select 1', tags: [' Growth ', 'growth', 'Review'] },
        actor,
        true,
      ),
    );
    const { id } = saved;
    expect(saved).toMatchObject({ tags: ['Growth', 'Review'], starred: false, via_agent: true });
    const star = await t.db.tenant(tenant, (tx) => updateReport(tx, { id, starred: true }, actor));
    expect(star).toMatchObject({ starred: true, updated_at: saved.updated_at, pinned: false });
    expect((await t.db.tenant(tenant, (tx) => getReport(tx, id, otherActor))).starred).toBe(false);
    expect(
      (await t.db.tenant(tenant, (tx) => listReports(tx, { tag: 'GROWTH', starred: true }, actor)))
        .reports,
    ).toEqual([star]);
    expect(
      (await t.db.tenant(tenant, (tx) => listReports(tx, { starred: true }, otherActor))).reports,
    ).toEqual([]);
    expect((await runReport(t.db, tenant, { id }, {}, actor)).report.starred).toBe(true);
    await expect(
      t.db.tenant(other, (tx) => updateReport(tx, { id, starred: true }, actor)),
    ).rejects.toThrow(/not found/);
    // Even a direct write with a valid report UUID cannot link across tenants.
    await expect(
      t.db.tenant(other, (tx) =>
        tx.insert(schema.reportStars).values({ actor: 'user:other', reportId: id }),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    await t.db.tenant(tenant, (tx) => updateReport(tx, { id, pinned: true }, otherActor));
    expect(
      await t.db.tenant(tenant, (tx) =>
        updateReport(tx, { id, add_tags: ['review', 'East'] }, actor),
      ),
    ).toMatchObject({ tags: ['Growth', 'Review', 'East'], pinned: true, starred: true });
    // Another author added East after the editor opened. Keep it on a same-size swap.
    const delta = { id, remove_tags: ['REVIEW'], add_tags: ['New'] };
    const swapped = await t.db.tenant(tenant, (tx) => updateReport(tx, delta, otherActor));
    expect(swapped.tags).toEqual(['Growth', 'East', 'New']);
    expect(await t.db.tenant(tenant, (tx) => updateReport(tx, delta, otherActor))).toEqual(swapped);
    // Retrying a full replacement should be as quiet as retrying the delta.
    await t.db.tenant(tenant, async (tx) => {
      const audit = () =>
        tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'report.updated'));
      const before = await audit();
      const retry = await updateReport(tx, { id, tags: [...swapped.tags, ' new '] }, otherActor);
      expect(await audit()).toHaveLength(before.length);
      expect(retry).toEqual(swapped);
    });
    await expect(
      t.db.tenant(tenant, (tx) => updateReport(tx, { id, tags: [], remove_tags: ['East'] }, actor)),
    ).rejects.toThrow(/tags/);
    await expect(
      t.db.tenant(tenant, (tx) => updateReport(tx, { id, tags: ['  '] }, actor)),
    ).rejects.toThrow();
    await t.db.tenant(tenant, (tx) => updateReport(tx, { id, tags: [], starred: false }, actor));
    expect(
      (await t.db.tenant(tenant, (tx) => listReports(tx, { untagged: true }, actor))).reports,
    ).toMatchObject([{ id, tags: [], starred: false }]);
    await t.db.tenant(tenant, (tx) => updateReport(tx, { id, starred: true }, actor));
    await t.db.tenant(tenant, (tx) => deleteReport(tx, id, actor));
    expect(await t.db.tenant(tenant, (tx) => tx.select().from(schema.reportStars))).toEqual([]);
  });
  it('CRUD, bound overrides, CSV, image rendering and soft deletion are tenant-scoped', async () => {
    const report = await t.db.tenant(ws, (tx) =>
      createReport(
        tx,
        {
          name: 'Activity',
          description: 'Not team · selected source',
          sql: 'select $1::text as source, 3 as n',
          params: { 1: 'github' },
          chart,
        },
        actor,
      ),
    );
    expect(report).toMatchObject({ created_by_label: 'Team member', chart_type: 'Bar chart' });
    await expect(t.db.tenant(other, (tx) => getReport(tx, report.id))).rejects.toThrow(/not found/);
    const json = await runReport(t.db, ws, { id: report.id, params: { 1: 'slack' } });
    expect(json.rows).toEqual([{ source: 'slack', n: 3 }]);
    const vega = await runReport(t.db, ws, {
      id: report.id,
      params: { 1: 'slack' },
      format: 'vega',
    });
    expect(vega.spec).toEqual(chart);
    expect(vega.rows).toEqual(json.rows);
    expect(vega.truncated).toBe(false);
    expect(vega.data).toBeUndefined();
    const csv = await runReport(t.db, ws, { id: report.id, params: { 1: 'a,b' }, format: 'csv' });
    expect(csv.data).toBe('source,n\n"a,b",3\n');
    const svg = await runReport(t.db, ws, { id: report.id, format: 'svg' });
    expect(svg.data).toContain('<svg');
    const compact = await runReport(t.db, ws, { id: report.id, format: 'svg', compact: true });
    expect(compact.data).toContain('width="552" height="224"');
    expect(compact.data).toContain('role-axis');
    expect(compact.data).toContain('source');
    expect(compact.data).toContain('github');
    expect(compact.data).not.toMatch(/Generated|Not team/);
    const png = await runReport(t.db, ws, { id: report.id, format: 'png' });
    expect((await sharp(Buffer.from(png.data ?? '', 'base64')).metadata()).width).toBe(800);
    await t.db.tenant(ws, (tx) =>
      updateReport(tx, { id: report.id, name: 'Renamed', pinned: true }, actor),
    );
    expect((await t.db.tenant(ws, (tx) => listReports(tx, { pinned: true }))).reports).toHaveLength(
      1,
    );
    const renamed = await t.db.tenant(ws, (tx) => getReport(tx, report.id));
    expect(renamed.params).toEqual({ 1: 'github' });
    expect(renamed.chart).toEqual(chart);
    await t.db.tenant(ws, (tx) => deleteReport(tx, report.id, actor));
    await expect(t.db.tenant(ws, (tx) => deleteReport(tx, report.id, actor))).rejects.toThrow(
      /not found/,
    );
    expect((await t.db.tenant(ws, (tx) => listReports(tx))).reports).toEqual([]);
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.reports).where(eq(schema.reports.id, report.id)),
    );
    expect(row?.deletedAt).not.toBeNull();
  });
  it.each(
    DEFAULT_REPORTS.filter((r) =>
      ['active-weekly', 'responsiveness', 'retention-cohorts'].includes(r.key),
    ),
  )(
    'runs shared $key as a saved Vega spec with the compatible row columns',
    async ({ key: _key, columns, ...definition }) => {
      const tenant = await seedWorkspace(
        t.system,
        randomUUID(),
        'Saved defaults',
        initializeWorkspace,
      );
      const report = await t.db.tenant(tenant, async (tx) =>
        (await listReports(tx)).reports.find((r) => r.default_key === _key),
      );
      if (!report) throw new Error('missing seeded default');
      for (const params of [definition.params, { 1: '2026-08-15', 2: '2026-10-01' }]) {
        const result = await runReport(t.db, tenant, { id: report.id, params, format: 'vega' });
        expect(result.spec).toEqual(definition.chart);
        expect(result.columns?.map((c) => c.name)).toEqual(columns);
        if (_key === 'retention-cohorts') expect(result.rows).toEqual([]);
        else {
          expect(result.rows.length).toBeGreaterThan(0);
          for (const row of result.rows)
            expect(row).toMatchObject(
              _key === 'active-weekly'
                ? { members: 0 }
                : { known_threads: 0, answered_threads: 0, median_hours: null },
            );
        }
        expect(result.truncated).toBe(false);
      }
    },
  );
  it('uses merged bounds in the export without changing the saved definition', async () => {
    const tenant = await seedWorkspace(t.system, randomUUID(), 'Dates', initializeWorkspace);
    const report = await t.db.tenant(tenant, async (tx) => {
      const source = (await listReports(tx)).reports.find((r) => r.default_key === 'source-mix');
      if (!source) throw new Error('Missing source mix');
      return updateReport(tx, { id: source.id, params: { 1: '2026-09-21', 2: null } }, actor);
    });
    const run = await runReport(t.db, tenant, {
      id: report.id,
      format: 'svg',
      params: { 2: '2026-12-14' },
    });
    expect(run.data).toContain('2026-09-21');
    expect(run.data).toContain('2026-12-14');
    expect(run.data).toContain('exclusive');
    expect(run.data).not.toContain('90 days');
    expect(run.caption).toMatch(/^2026-09-21 to 2026-12-14 \(exclusive\), UTC\. /);
    // The run's report is the saved definition: copying it back into
    // update_report must not freeze this run's dates into the description.
    expect(run.report).toEqual(report);
    expect(await t.db.tenant(tenant, (tx) => getReport(tx, report.id))).toEqual(report);
    const rolling = await runReport(t.db, tenant, { id: report.id, params: { 1: '' } });
    expect(rolling.caption).toBe(report.description);
    await t.db.tenant(tenant, (tx) =>
      updateReport(tx, { id: report.id, description: 'Our own caption' }, actor),
    );
    const custom = await runReport(t.db, tenant, { id: report.id, format: 'svg' });
    expect(custom.data).toContain('Our own caption');
    expect(custom.caption).toBe('Our own caption');
  });
  it('saves an empty date parameter as null, so the SQL fallback applies (F-reports-13)', async () => {
    const sql =
      "select coalesce($1::timestamptz, now() - interval '90 days') < now() as ok, $2::text as label";
    const report = await t.db.tenant(ws, (tx) =>
      createReport(tx, { name: 'Since', sql, params: { 1: '', 2: '' } }, actor),
    );
    // The text parameter keeps its empty string; the date one falls back.
    expect(report.params).toEqual({ 1: null, 2: '' });
    expect((await runReport(t.db, ws, { id: report.id, params: { 1: '', 2: '' } })).rows).toEqual([
      { ok: true, label: '' },
    ]);
    expect((await runReport(t.db, ws, { id: report.id })).rows).toEqual([{ ok: true, label: '' }]);
    const updated = await t.db.tenant(ws, (tx) =>
      updateReport(tx, { id: report.id, params: { 1: '', 2: 'x' } }, actor),
    );
    expect(updated.params).toEqual({ 1: null, 2: 'x' });
  });
  it('recognizes date casts in the query tree and ignores cast-like text', async () => {
    const sql = `select cast($1 as date) is null as fallback,
      ($2)::timestamp is null as missing, $3::text as label, '$3::date' as example`;
    const params = { 1: '', 2: '', 3: '' };
    const report = await t.db.tenant(ws, (tx) =>
      createReport(tx, { name: 'Dates', sql, params }, actor),
    );
    expect(report.params).toEqual({ 1: null, 2: null, 3: '' });
    expect((await runReport(t.db, ws, { id: report.id, params })).rows).toEqual([
      { fallback: true, missing: true, label: '', example: '$3::date' },
    ]);
    const updated = await t.db.tenant(ws, (tx) =>
      updateReport(tx, { id: report.id, params }, actor),
    );
    expect(updated.params).toEqual(report.params);
  });
  it('rejects unsafe SQL at save and partial-update time', async () => {
    await expect(
      t.db.tenant(ws, (tx) => createReport(tx, { name: 'Bad', sql: 'select pg_sleep(1)' }, actor)),
    ).rejects.toThrow();
    const report = await t.db.tenant(ws, (tx) =>
      createReport(tx, { name: 'Good', sql: 'select 1' }, actor),
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        updateReport(tx, { id: report.id, sql: 'delete from public.members' }, actor),
      ),
    ).rejects.toThrow();
  });
  it('names only creators who still belong to this workspace, without exposing auth rows', async () => {
    const tenant = await seedWorkspace(t.system);
    const user = randomUUID();
    await t.superuser.query(
      "insert into auth_organization (id, name, slug) values ($1, 'Reports', $2)",
      [tenant, `reports-${tenant}`],
    );
    await t.superuser.query(
      "insert into auth_user (id, name, email, email_verified) values ($1, 'Report Author', $2, true)",
      [user, `${user}@example.com`],
    );
    await t.superuser.query(
      "insert into auth_member (id, organization_id, user_id, role) values ($1, $2, $3, 'owner')",
      [randomUUID(), tenant, user],
    );
    const report = await t.db.tenant(tenant, (tx) =>
      createReport(tx, { name: 'Named creator', sql: 'select 1' }, { type: 'user', id: user }),
    );
    expect(report.created_by_label).toBe('Report Author');
    expect(report.chart_type).toBe('Table');
    const second = await t.db.tenant(tenant, (tx) =>
      createReport(
        tx,
        { name: 'Second named creator', sql: 'select 2' },
        { type: 'user', id: user },
      ),
    );
    // The lookup must bind both single ids and a page of ids as an SQL array.
    const page = await t.db.tenant(tenant, (tx) => listReports(tx));
    expect(page.reports).toHaveLength(2);
    expect(new Set(page.reports.map((r) => r.id))).toEqual(new Set([report.id, second.id]));
    expect(page.reports.every((r) => r.created_by_label === 'Report Author')).toBe(true);
    expect(
      (
        await t.db.tenant(other, (tx) =>
          tx.execute(sql`select * from report_creator_names(array[${report.id}::uuid])`),
        )
      ).rows,
    ).toEqual([]);
    await t.superuser.query('delete from auth_member where organization_id=$1 and user_id=$2', [
      tenant,
      user,
    ]);
    expect((await t.db.tenant(tenant, (tx) => getReport(tx, report.id))).created_by_label).toBe(
      'Team member',
    );
  });

  it('enforces six pins under the workspace lock', async () => {
    for (let i = 0; i < 6; i++)
      await t.db.tenant(ws, (tx) =>
        createReport(tx, { name: `Pin ${i}`, sql: 'select 1', pinned: true }, actor),
      );
    const seventh = await t.db
      .tenant(ws, (tx) =>
        createReport(tx, { name: 'Seventh', sql: 'select 1', pinned: true }, actor),
      )
      .catch((e: unknown) => e);
    expect(seventh).toBeInstanceOf(Error);
    expect((seventh as Error).message).toMatch(/six/);
    // The refusal says what to do about a pin, not about a query's date range.
    const hint = classifyError(seventh).hint ?? '';
    expect(hint).toContain('Unpin');
    expect(hint).not.toContain('date range');
  });
  it('gives a chart refusal a hint about charts, not SQL', async () => {
    const report = await t.db.tenant(ws, (tx) =>
      createReport(tx, { name: 'No chart', sql: 'select 1 as n' }, actor),
    );
    const error = await runReport(t.db, ws, { id: report.id, format: 'svg' }).catch(
      (e: unknown) => e,
    );
    expect(classifyError(error)).toMatchObject({ code: 'USAGE' });
    expect(classifyError(error).hint).toContain('Vega-Lite');
  });
});
