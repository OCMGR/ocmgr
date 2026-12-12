import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { schema } from '@ocmgr/db';
import { createMcpServer, directContext } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const mailbox = 'private.analytics.member@example.test';
// Neither returned string contains an email token. The query contains only
// positions, not the stored mailbox, so output masking cannot recognize it.
const query = `select substring(title, 1, 24) as prefix,
  substring(title, 25) as suffix from analytics.activity`;

describe.skipIf(databaseUrl() === null)('analytics expressions preserve read privacy', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values({
        connectionId,
        identityId: identity.id,
        externalId: 'expression-private-title',
        type: 'message',
        occurredAt: new Date(),
        payload: { title: mailbox },
      });
    });
  });
  afterAll(async () => h?.close());

  it('does not let a REST read token reconstruct a stored mailbox from substring results', async () => {
    const read = await h.request('/v1/analytics/query', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ sql: 'select title from analytics.activity' }),
    });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ rows: [{ title: 'p***@example.test' }] });
    const transformed = await h.request('/v1/analytics/query', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ sql: query }),
    });
    expect(transformed.status).toBe(200);
    const body = (await transformed.json()) as { rows: { prefix: string; suffix: string }[] };
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]?.prefix + (body.rows[0]?.suffix ?? '')).not.toBe(mailbox);
  });

  it('does not expose reconstructable mailbox fragments over actual MCP', async () => {
    const server = createMcpServer(directContext({ db: h.t.db, workspaceId: h.workspaceId }));
    const client = new Client({ name: 'analytics-expression-privacy-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name: 'run_query', arguments: { sql: query } });
      expect(result.isError).not.toBe(true);
      const text = (result.content as { type: string; text?: string }[])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      const body = JSON.parse(text) as { rows: { prefix: string; suffix: string }[] };
      expect(body.rows).toHaveLength(1);
      expect(body.rows[0]?.prefix + (body.rows[0]?.suffix ?? '')).not.toBe(mailbox);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
