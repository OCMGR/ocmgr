import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { schema } from '@ocmgr/db';
import { initializeWorkspace, listReports, MetricOutput, RunReportOutput } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { MONTH_START_HOME_REPORTS } from '../../engine/src/default-report-versions.js';
import { CHART_APP_MIME_TYPE, CHART_META_KEY } from '../src/chart-app.js';
import { directContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';

describe.skipIf(databaseUrl() === null)('MCP restore defaults', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => t?.close());
  it('repairs the old monthly split and renders the selected dates in exports and MCP Apps', async () => {
    const tenant = await seedWorkspace(
      t.system,
      undefined,
      'Report overrides',
      initializeWorkspace,
    );
    const { monthly, funnel } = await t.db.tenant(tenant, async (tx) => {
      const connectionId = await seedConnection(tx);
      for (const first of ['2026-11-14', '2026-11-15']) {
        const { id } = await seedIdentity(tx, connectionId, { memberCreatedAt: new Date(first) });
        await tx.insert(schema.activityEvents).values({
          identityId: id,
          connectionId,
          type: 'pr',
          externalId: first,
          occurredAt: new Date('2026-11-20'),
        });
      }
      const [legacy] = MONTH_START_HOME_REPORTS['new-vs-returning'];
      if (!legacy) throw new Error('Missing historical default');
      await tx
        .update(schema.reports)
        .set(legacy)
        .where(eq(schema.reports.defaultKey, 'new-vs-returning'));
      const { reports } = await listReports(tx);
      const monthly = reports.find((r) => r.default_key === 'new-vs-returning');
      const funnel = reports.find((r) => r.default_key === 'contributor-funnel');
      if (!monthly || !funnel) throw new Error('Missing reports');
      return { monthly, funnel };
    });
    const server = createMcpServer(
      directContext({ db: t.db, workspaceId: tenant, writeEnabled: true }),
    );
    const client = new Client(
      { name: 'report-overrides', version: '1' },
      {
        capabilities: {
          extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [CHART_APP_MIME_TYPE] } },
        },
      },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return result;
      };
      for (const dry_run of [true, false]) {
        const restore = await call('restore_default_reports', { dry_run });
        expect(restore.structuredContent).toMatchObject({ updated: ['new-vs-returning'] });
      }
      const period = { start: '2026-11-15', end: '2026-12-01' };
      const metric = await call('get_metric', { name: 'new_members', grain: 'month', period });
      const rows = MetricOutput.parse(metric.structuredContent).rows;
      expect(rows).toEqual([
        { period: '2026-11-01', kind: 'new', members: 1 },
        { period: '2026-11-01', kind: 'returning', members: 1 },
      ]);
      const split = await call('run_report', {
        id: monthly.id,
        params: { 1: period.start, 2: period.end },
        format: 'svg',
      });
      const output = RunReportOutput.parse(split.structuredContent);
      expect(output.rows).toEqual(rows.map(({ period: month, ...row }) => ({ month, ...row })));
      expect(output.data).toContain('2026-11-15');
      expect(output.data).not.toContain('current month in progress');
      expect(output.caption).toContain('2026-11-15 to 2026-12-01 (exclusive), UTC');
      expect(output.report.description).toBe(monthly.description);
      const chart = await call('run_report', {
        id: funnel.id,
        params: { 1: '2026-09-21', 2: '2026-12-14' },
        format: 'png',
      });
      expect(chart.content).toContainEqual(
        expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
      );
      const meta = (chart._meta as Record<string, { svg: Record<string, string> }>)[CHART_META_KEY];
      expect(meta?.svg.dark).toContain('2026-09-21');
      expect(meta?.svg.dark).toContain('2026-12-14');
      expect(meta?.svg.dark).not.toContain('90 days');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('requires write scope and previews without writing', async () => {
    for (const writeEnabled of [false, true]) {
      const server = createMcpServer(
        directContext({ db: t.db, workspaceId: ws, actor: { type: 'api' }, writeEnabled }),
      );
      const client = new Client({ name: 'reports', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      try {
        const preview = await client.callTool({
          name: 'restore_default_reports',
          arguments: { dry_run: true },
        });
        expect(Boolean(preview.isError)).toBe(!writeEnabled);
        expect((await t.db.tenant(ws, (tx) => listReports(tx))).reports).toHaveLength(0);
        if (writeEnabled) {
          const restored = await client.callTool({
            name: 'restore_default_reports',
            arguments: {},
          });
          expect(restored.isError).toBeFalsy();
          expect((await t.db.tenant(ws, (tx) => listReports(tx))).reports).toHaveLength(6);
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
  });
});
