import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createReport,
  outcomeReportOutput,
  ReportOutput,
  RunReportOutput,
  saveOutcome,
  saveOutcomeInput,
} from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';

describe.skipIf(databaseUrl() === null)('MCP report image content', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('lets an agent supply shared tags on create and reuse them in list', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const server = createMcpServer(
      directContext({ db: t.db, workspaceId, writeEnabled: true, agentChannel: true }),
    );
    const client = new Client({ name: 'report-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const created = await client.callTool({
        name: 'create_report',
        arguments: { name: 'Weekly', sql: 'select 1 as n', tags: ['Growth', 'Weekly review'] },
      });
      expect(created.structuredContent, JSON.stringify(created.content)).toMatchObject({
        tags: ['Growth', 'Weekly review'],
        via_agent: true,
      });
      const listed = await client.callTool({ name: 'list_reports', arguments: { tag: 'growth' } });
      expect(listed.structuredContent).toMatchObject({
        reports: [{ name: 'Weekly', tags: ['Growth', 'Weekly review'] }],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('takes the outcome trend through MCP into a live, themed dashboard chart', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const plan = await t.db.tenant(workspaceId, async (tx) => {
      const p = await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Returns',
          request_key: 'returns',
          state: 'active',
          definition: { start: 'first', goal: 'contribution', hours: 24 },
        }),
      );
      await tx.execute(sql`insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,started_at,deadline,state)
      select id,revision,definition,gen_random_uuid(),gen_random_uuid(),now()-interval '2 days',now()-interval '1 day','met' from outcome_plans where id=${p.id}`);
      return p;
    });
    const server = createMcpServer(
      directContext({ db: t.db, workspaceId, writeEnabled: true, agentChannel: true }),
    );
    const client = new Client({ name: 'outcome-report-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const result = await client.callTool({
        name: 'get_outcome_report',
        arguments: { id: plan.id, days: 30 },
      });
      const { revision, trend } = outcomeReportOutput.parse(result.structuredContent);
      const saved = await client.callTool({
        name: 'create_report',
        arguments: {
          name: 'Returns',
          sql: trend.source,
          chart: trend.chart,
          params: { 1: plan.id, 2: revision, 3: 30 },
        },
      });
      const run = await client.callTool({
        name: 'run_report',
        arguments: { id: ReportOutput.parse(saved.structuredContent).id, format: 'vega' },
      });
      const report = RunReportOutput.parse(run.structuredContent);
      expect(report).toMatchObject({
        spec: trend.chart,
        config: expect.any(Object),
        outcome: { candidate: { met: 1, measured: 1 } },
      });
      expect(report.rows).toContainEqual(expect.objectContaining({ series: 'Candidate', rate: 1 }));
      expect(JSON.stringify(report.rows)).not.toContain('member');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('returns actual MCP image content beside structured rows', async () => {
    const ws = await seedWorkspace(t.system);
    const report = await t.db.tenant(ws, (tx) =>
      createReport(
        tx,
        {
          name: 'Example',
          sql: 'select 3 as n',
          chart: {
            data: { name: 'rows' },
            mark: 'bar',
            encoding: { y: { field: 'n', type: 'quantitative' } },
          },
        },
        { type: 'system' },
      ),
    );
    const server = createMcpServer(directContext({ db: t.db, workspaceId: ws }));
    const client = new Client({ name: 'report-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const result = await client.callTool({
        name: 'run_report',
        arguments: { id: report.id, format: 'png' },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(RunReportOutput.parse(result.structuredContent).rows).toEqual([{ n: 3 }]);
      expect(result.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'image', mimeType: 'image/png' })]),
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
});
