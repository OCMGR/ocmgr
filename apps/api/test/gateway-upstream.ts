import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

/** Real SDK upstream. No external service, credentials or DNS. */
export async function gatewayUpstream(
  options: { idempotency?: 'idempotency_key' | 'idempotencyKey' } = {},
) {
  const state = {
    mode: 'ok',
    calls: [] as { tool: string; args: unknown }[],
    lists: 0,
    known: 'known@example.com',
    beforeCall: undefined as (() => Promise<void>) | undefined,
  };
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.method === 'tools/list') state.lists++;
    if (body.method === 'tools/call' && state.mode === 'redirect') {
      res.writeHead(307, { location: 'http://127.0.0.1:1/leak' }).end();
      return;
    }
    if (body.method === 'tools/call' && state.mode === 'oversize') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'private@example.com'.repeat(100000) }] },
        }),
      );
      return;
    }
    const server = new McpServer({ name: 'fixture-vendor', version: '1.0.0' });
    server.registerTool(
      'create_redeem_link',
      {
        description: 'Send a link',
        inputSchema: {
          email: z.string(),
          pack: z.string(),
          ...(options.idempotency ? { [options.idempotency]: z.string().optional() } : {}),
        },
      },
      async (args) => {
        state.calls.push({ tool: 'create_redeem_link', args });
        await state.beforeCall?.();
        return {
          isError: state.mode === 'tool_error',
          content: [{ type: 'text', text: `Link sent to ${args.email}` }],
        };
      },
    );
    server.registerTool(
      'list_recipients',
      { description: 'Recipients', inputSchema: {} },
      async () => {
        state.calls.push({ tool: 'list_recipients', args: {} });
        return {
          content: [
            { type: 'text', text: `${state.known}, stranger@example.net, +44 20 7946 0958` },
          ],
          structuredContent: { email: state.known },
        };
      },
    );
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => {
      void server.close();
    });
    try {
      await server.connect(transport as Parameters<typeof server.connect>[0]);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  return {
    state,
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    close: async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
