import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';
import { toolList } from '../src/tool-list.js';

it('does not advertise events on the local server without a hosted principal', async () => {
  const context = {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    writeEnabled: false,
    adminEnabled: false,
    actor: { type: 'system' },
    run: async () => {
      throw new Error('Unexpected database access');
    },
  } as unknown as ToolContext;
  const server = createMcpServer(context);
  const client = new Client({ name: 'local', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    expect(client.getServerCapabilities()).not.toHaveProperty('events');
    expect((await client.listTools()).tools).toHaveLength(toolList().tools.length);
  } finally {
    await client.close();
    await server.close();
  }
});
