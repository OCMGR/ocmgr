import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeMcpServer } from '../../enrichment/mcp/test/server.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('MCP provider CLI', () => {
  let t: TestDatabase,
    server: Awaited<ReturnType<typeof fakeMcpServer>>,
    workspace: string,
    masterKey: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    server = await fakeMcpServer();
    masterKey = `test:${randomBytes(32).toString('base64')}`;
  });
  afterAll(async () => {
    await server?.close();
    await t?.close();
  });
  async function cli(args: string[], ws = workspace) {
    const result = await exec(
      process.execPath,
      [join(import.meta.dirname, '../dist/bin.js'), ...args, '--json'],
      {
        env: {
          ...process.env,
          DATABASE_URL: t.url,
          // The provider in this test is a loopback server.
          OCMGR_EGRESS_PRIVATE: 'allow',
          OCMGR_WORKSPACE: ws,
          OCMGR_MASTER_KEYS: masterKey,
        },
      },
    );
    return JSON.parse(result.stdout) as Record<string, unknown>;
  }
  it.each(['oauth2', 'cimd'])(
    'reports missing %s authorization and records verification',
    async (auth) => {
      const ws = await seedWorkspace(t.system);
      const created = await cli(
        [
          'connection',
          'create',
          '--kind',
          'enrichment',
          '--config',
          JSON.stringify({
            provider: 'mcp',
            url: server.url,
            tool: 'lookup',
            argument: 'key',
            keyKinds: ['email'],
            mapping: 'mcp-example',
            costRank: 5,
            auth,
          }),
        ],
        ws,
      );
      const id = String(created.id);
      const row = () =>
        t.db.tenant(
          ws,
          async (tx) =>
            (await tx.select().from(schema.connections).where(eq(schema.connections.id, id)))[0],
        );
      for (const dryRun of [true, false]) {
        const result = await cli(
          ['connection', 'verify', id, ...(dryRun ? ['--dry-run'] : [])],
          ws,
        ).catch((error) => error);
        expect(result.code).toBe(5);
        expect(JSON.parse(result.stdout)).toMatchObject({
          ok: false,
          message: 'Reconnect from Settings → Sources.',
        });
        expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'CONNECTOR' } });
        expect((await row())?.lastVerifyOk).toBe(dryRun ? null : false);
        if (!dryRun)
          expect((await row())?.lastVerifyDetail).toMatchObject({
            ok: false,
            message: 'Reconnect from Settings → Sources.',
          });
      }
      const discovery = await cli(['connection', 'discover', id], ws).catch((error) => error);
      expect(discovery.code).toBe(5);
      expect(JSON.parse(discovery.stderr)).toMatchObject({
        error: { code: 'CONNECTOR', message: 'Reconnect from Settings → Sources.' },
      });
      expect(server.state.calls).toBe(0);
      expect(server.state.tokenRequests).toBe(0);
    },
  );
  it('configures the provider and prints discover/verify JSON without a lookup', async () => {
    const setup = await cli(['connection', 'setup', 'enrichment']);
    expect(JSON.stringify(setup)).toContain('costRank');
    const created = await cli([
      'connection',
      'create',
      '--kind',
      'enrichment',
      '--config',
      JSON.stringify({
        provider: 'mcp',
        url: server.url,
        tool: 'lookup',
        argument: 'key',
        keyKinds: ['email'],
        mapping: 'mcp-example',
        costRank: 5,
      }),
      '--secret',
      `apiKey=${server.state.bearer}`,
    ]);
    const id = String(created.id);
    expect(JSON.stringify(created)).not.toContain(server.state.bearer);
    expect(await cli(['connection', 'verify', id])).toMatchObject({ ok: true });
    expect(await cli(['connection', 'discover', id])).toMatchObject({
      details: {
        tools: [{ name: 'lookup', inputSchema: { properties: { key: { type: 'string' } } } }],
      },
    });
    expect(server.state.calls).toBe(0);
    expect(await cli(['enrichment', 'usage'])).toMatchObject({
      providers: expect.arrayContaining([
        { provider: 'mcp', connectionId: id, hasKey: true, calls: 0, cap: 0, remaining: 0 },
      ]),
    });
  });
});
