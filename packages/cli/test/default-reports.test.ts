import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('reports and analytics CLI', () => {
  let t: TestDatabase;
  const invoke = (args: string[], workspace?: string) => {
    const r = spawnSync(process.execPath, ['packages/cli/dist/bin.js', ...args], {
      cwd: new URL('../../..', import.meta.url),
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: workspace },
    });
    expect(r.status, r.stderr).toBe(0);
    return r;
  };
  const stdout = (args: string[], workspace?: string) => invoke(args, workspace).stdout;
  const cli = (args: string[], workspace?: string) =>
    JSON.parse(stdout([...args, '--json'], workspace));
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('keeps analytics cells on one line and distinguishes arrays, literal escapes and delimiters', async () => {
    const ws = await seedWorkspace(t.system);
    const sql = "select $1::text as team, array['North,West','Central'] as areas, $2::bigint as n";
    const r = invoke(
      ['analytics', 'query', sql, '--param', '1=A\tB\r\nC\\t', '2=9007199254740993'],
      ws,
    );
    expect(r.stdout).toBe(
      'team\tareas\tn\nA\\tB\\r\\nC\\\\t\t["North,West","Central"]\t9007199254740993\n',
    );
    expect(r.stderr).toBe('');
  });
  it('warns about partial results on stderr only for formats without a truncation flag', async () => {
    const ws = await seedWorkspace(t.system);
    const args = ['analytics', 'query', 'select 1 as n union all select 2 as n', '--limit', '1'];
    for (const format of ['table', 'csv']) {
      const r = invoke([...args, '--format', format], ws);
      expect(r.stdout).toBe('n\n1\n');
      expect(r.stderr).toMatch(/truncated/i);
    }
    const json = invoke([...args, '--format', 'csv', '--json'], ws);
    expect(JSON.parse(json.stdout).truncated).toBe(true);
    expect(json.stderr).toBe('');
  });
  it('keeps report text literal and distinguishes an explicit format from the terminal summary', async () => {
    const ws = await seedWorkspace(t.system);
    const { id } = cli(
      [
        'reports',
        'create',
        'Tool counts',
        '--description',
        'Track merge_members',
        '--sql',
        "select 'list_events' as message, 'run_backfill' as hint, $1::numeric as n",
        '--params',
        '{"1":19486283.19523802063}',
        '--chart',
        JSON.stringify({
          data: { name: 'rows' },
          mark: 'bar',
          encoding: {
            x: { field: 'message', type: 'nominal' },
            y: { field: 'n', type: 'quantitative' },
          },
        }),
      ],
      ws,
    );
    expect(stdout(['reports', 'show', id], ws)).toContain('description: Track merge_members');
    const args = ['reports', 'run', id];
    const summary = stdout(args, ws);
    expect(summary).toContain('rows:\n');
    expect(summary).toMatch(/list_events +run_backfill +19486283\.19523802063/);
    for (const format of ['json', 'vega']) {
      const data = JSON.parse(stdout([...args, '--format', format], ws));
      expect(data).toMatchObject({
        format,
        rows: [{ message: 'list_events', hint: 'run_backfill', n: '19486283.19523802063' }],
      });
      if (format === 'vega') expect(data.spec.mark).toBe('bar');
    }
  });
  it('exports signed totals without converting them to text', async () => {
    const ws = await seedWorkspace(t.system);
    const sql = 'select (-42)::bigint as change, (-42.25)::numeric as amount';
    expect(stdout(['analytics', 'query', sql, '--format', 'csv'], ws)).toBe(
      'change,amount\n-42,-42.25\n',
    );
  });
  it('runs both SQL guide queries and binds the inclusive start and exclusive end', async () => {
    const guide = readFileSync(
      new URL('../../../test/fixtures/site/analytics-sql.md', import.meta.url),
      'utf8',
    );
    const examples = [
      ...guide
        .replaceAll('\\\n', '')
        .matchAll(/ocmgr analytics query\s+'([^']+)'\s+(?:--param ([^\n]+) )?--json/g),
    ];
    expect(examples).toHaveLength(2);
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      // Different populations at the two boundaries catch an accidental (> start, <= end).
      for (const [externalId, at] of [
        ['before', '2026-07-31T23:59:59.999Z'],
        ['start-a', '2026-08-01T00:00:00Z'],
        ['start-b', '2026-08-01T00:00:00Z'],
        ['end', '2026-09-01T00:00:00Z'],
      ] as const) {
        const { id } = await seedIdentity(tx, connectionId);
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: id,
          externalId,
          type: 'message',
          occurredAt: new Date(at),
        });
      }
    });
    const [total, august] = examples.map(([, sql, params]) =>
      cli(
        ['analytics', 'query', sql ?? '', ...(params ? ['--param', ...params.split(' ')] : [])],
        ws,
      ),
    );
    expect(total).toMatchObject({ rows: [{ members: 4 }], truncated: false });
    expect(august).toMatchObject({ rows: [{ source: 'github', members: 2 }], truncated: false });
  });

  it('creates tagged reports, appends tags and filters the operator’s stars', async () => {
    const ws = await seedWorkspace(t.system);
    expect(
      cli(['reports', 'create', 'Weekly', '--sql', 'select 1', '--dry-run'], ws),
    ).toMatchObject({ dryRun: true, name: 'Weekly' });
    expect(cli(['reports', 'list'], ws).reports).toHaveLength(0);
    const report = cli(
      ['reports', 'create', 'Weekly', '--sql', 'select 1', '--tags', '["Growth"]'],
      ws,
    );
    expect(report).not.toHaveProperty('dryRun');
    expect(report.tags).toEqual(['Growth']);
    cli(['reports', 'update', report.id, '--add-tags', '["Review"]', '--star'], ws);
    expect(cli(['reports', 'list', '--tag', 'review', '--starred'], ws).reports).toMatchObject([
      { id: report.id, starred: true, tags: ['Growth', 'Review'] },
    ]);
    expect(cli(['reports', 'update', report.id, '--remove-tags', '["review"]'], ws).tags).toEqual([
      'Growth',
    ]);
    expect(cli(['reports', 'update', report.id, '--tags', '[]', '--unstar'], ws)).toMatchObject({
      tags: [],
      starred: false,
    });
  });
  it('creates six reports with three pins and previews missing defaults without writing', async () => {
    const ws = cli(['workspace', 'create', '--name', 'CLI defaults']);
    const reports = cli(['reports', 'list'], ws.id).reports;
    expect(reports).toHaveLength(6);
    expect(reports.filter((r: { pinned: boolean }) => r.pinned)).toHaveLength(3);
    const empty = await seedWorkspace(t.system);
    expect(cli(['reports', 'restore-defaults', '--dry-run'], empty).added).toHaveLength(6);
    expect(cli(['reports', 'list'], empty).reports).toHaveLength(0);
    expect(cli(['reports', 'restore-defaults'], empty).added).toHaveLength(6);
    expect(cli(['reports', 'restore-defaults'], empty).kept).toHaveLength(6);
  });
});
