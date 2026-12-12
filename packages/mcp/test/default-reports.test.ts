import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { listReports } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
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
