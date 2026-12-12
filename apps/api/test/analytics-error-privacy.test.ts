import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { schema } from '@ocmgr/db';
import { createMcpServer, directContext } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const mailbox = 'private.analytics.member@example.test';
const query = 'select title::integer as value from analytics.activity';

describe.skipIf(databaseUrl() === null)('analytics errors preserve read privacy', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values({
        connectionId,
        identityId: identity.id,
        externalId: 'private-title',
        type: 'message',
        occurredAt: new Date(),
        payload: { title: mailbox },
      });
    });
  });
  afterAll(async () => h?.close());

  it('keeps stored values out of REST query errors as well as successful rows', async () => {
    const read = await h.request('/v1/analytics/query', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ sql: 'select title from analytics.activity' }),
    });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ rows: [{ title: 'p***@example.test' }] });
    const failed = await h.request('/v1/analytics/query', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ sql: query }),
    });
    expect(failed.status).toBe(400);
    const body = await failed.text();
    expect(body).toContain('USAGE');
    expect(body).toContain('SQLSTATE 22P02');
    expect(body).toContain('check your casts');
    expect(body).not.toContain(mailbox);
  });

  it('keeps stored values out of real MCP query errors', async () => {
    const server = createMcpServer(directContext({ db: h.t.db, workspaceId: h.workspaceId }));
    const client = new Client({ name: 'analytics-privacy-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name: 'run_query', arguments: { sql: query } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('USAGE');
      expect(JSON.stringify(result)).not.toContain(mailbox);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
