import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage, Tool } from '@modelcontextprotocol/sdk/types.js';
import { CHART_APP_MIME_TYPE } from '../src/chart-app.js';
import type { ToolContext } from '../src/context.js';
import { createMcpServer, type McpServerOptions } from '../src/server.js';

// The only allowed change to a compact input is the conditional edit object.
// Check the wire shape independently of the server's Zod marker.
export const compactExpected = {
  type: 'object',
  description:
    'Optional. Current values of the fields you are changing; the edit is refused if one has changed.',
};
export function compactInputFixture(input: Tool['inputSchema']) {
  const field = input.properties?.expected;
  if (!field || typeof field !== 'object' || !('type' in field) || field.type !== 'object')
    return input;
  return { ...input, properties: { ...input.properties, expected: compactExpected } };
}

/** Exercise the SDK serializer without a database; discovery must never query one. */
export async function toolListFixture(
  writeEnabled: boolean,
  adminEnabled: boolean,
  options: McpServerOptions = {},
) {
  const server = createMcpServer(
    {
      agentChannel: true,
      workspaceId: '00000000-0000-4000-8000-000000000001',
      actor: { type: 'api', id: 'measurement' },
      writeEnabled,
      adminEnabled,
      run: async () => {
        throw new Error('Discovery must not touch the database');
      },
    } satisfies ToolContext,
    options,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const messages: JSONRPCMessage[] = [];
  const send = a.send.bind(a);
  a.send = async (message, ...rest) => {
    messages.push(message);
    await send(message, ...rest);
  };
  const client = new Client(
    { name: 'tool-list-measurement', version: '1' },
    {
      capabilities: {
        extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [CHART_APP_MIME_TYPE] } },
      },
    },
  );
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const result = await client.listTools();
    const response = messages.find((message) => 'result' in message && 'tools' in message.result);
    if (!response) throw new Error('No tools/list response');
    return { result, json: JSON.stringify(response), instructions: client.getInstructions() ?? '' };
  } finally {
    await client.close();
    await server.close();
  }
}
