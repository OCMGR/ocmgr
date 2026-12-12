import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from '../../db/test/harness.js';

it.skipIf(databaseUrl() === null)(
  'CLI and MCP expose the same opt-in pulse and source filter',
  async () => {
    const t = await freshDatabase();
    const bin = resolve(import.meta.dirname, '../../cli/dist/bin.js');
    const client = new Client({ name: 'pulse-test', version: '1' });
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        await seedIdentity(tx, await seedConnection(tx), { activity: 3 });
      });
      const env = { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws };
      const cli = spawnSync(
        process.execPath,
        [bin, 'stats', '--pulse', '--source', 'github', '--json'],
        { env, encoding: 'utf8' },
      );
      expect(cli.status, cli.stderr).toBe(0);
      const cliData = JSON.parse(cli.stdout);
      expect(cliData.pulse).toMatchObject({ windowMinutes: 40320, events: 3, activeMembers: 1 });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [bin, 'mcp'],
          env: { DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
          stderr: 'pipe',
        }),
      );
      const result = await client.callTool({
        name: 'workspace_stats',
        arguments: { pulse: true, source: 'github' },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        pulse: { windowMinutes: 40320, events: 3, activeMembers: 1 },
      });
      const empty = await client.callTool({
        name: 'workspace_stats',
        arguments: { pulse: true, source: 'slack' },
      });
      expect(empty.structuredContent).toMatchObject({
        pulse: { events: 0, activeMembers: 0, recentEvents: [] },
      });
    } finally {
      await client.close();
      await t.close();
    }
  },
);
