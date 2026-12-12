import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createReport, RunReportOutput } from '@ocmgr/engine';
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
