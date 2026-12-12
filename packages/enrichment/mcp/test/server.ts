import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pkceChallenge } from '@ocmgr/connector-oauth';
export async function fakeMcpServer() {
  const state = {
    mode: 'ok' as
      | 'ok'
      | 'tool_error'
      | 'malformed'
      | 'oversize'
      | 'rate_limit'
      | 'timeout'
      | 'body_timeout'
      | 'disconnect'
      | 'miss'
      | 'sse',
    bearer: 'fake-bearer',
    tool: 'lookup',
    argument: 'key',
    calls: 0,
    lists: 0,
    result: {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      company: 'Example',
      title: 'Engineer',
      domain: 'example.com',
      employees: 42,
    } as Record<string, unknown>,
    oauth: false,
    cimd: true,
    challenge: '',
    tokenRequests: 0,
    refreshRequests: 0,
    gate: undefined as Promise<void> | undefined,
    called: undefined as (() => void) | undefined,
  };
  let url = '';
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url ?? '/', url || 'http://localhost').pathname;
    if (path.startsWith('/.well-known/oauth-protected-resource'))
      return send(200, {
        resource: url,
        authorization_servers: [new URL(url).origin],
        scopes_supported: ['enrich'],
      });
    if (path.startsWith('/.well-known/oauth-authorization-server'))
      return send(200, {
        issuer: new URL(url).origin,
        authorization_endpoint: new URL('/authorize', url).href,
        token_endpoint: new URL('/token', url).href,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [
          'none',
          'client_secret_post',
          'client_secret_basic',
        ],
        client_id_metadata_document_supported: state.cimd,
      });
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const body = Buffer.concat(parts).toString();
    if (path === '/token') {
      state.tokenRequests++;
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'refresh_token') {
        state.refreshRequests++;
        if (form.get('refresh_token') !== 'fake-refresh')
          return send(400, { error: 'invalid_grant' });
      } else if (
        !state.challenge ||
        pkceChallenge(form.get('code_verifier') ?? '') !== state.challenge ||
        form.get('code') !== 'fake-code'
      )
        return send(400, { error: 'invalid_grant' });
      return send(200, {
        access_token: state.bearer,
        refresh_token: 'fake-refresh',
        expires_in: 3600,
        token_type: 'Bearer',
      });
    }
    if (path !== '/mcp') return send(404, {});
    if (req.headers.authorization !== `Bearer ${state.bearer}`) {
      res.setHeader(
        'www-authenticate',
        `Bearer resource_metadata="${new URL('/.well-known/oauth-protected-resource/mcp', url)}"`,
      );
      return send(401, { error: 'unauthorized' });
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const rpc = JSON.parse(body);
    if (rpc.method === 'initialize')
      return send(200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          protocolVersion: rpc.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-enrichment', version: '1.0.0' },
        },
      });
    if (rpc.method.startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (rpc.method === 'tools/list') {
      state.lists++;
      return send(200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            {
              name: state.tool,
              inputSchema: {
                type: 'object',
                properties: { [state.argument]: { type: 'string' } },
                required: [state.argument],
              },
            },
          ],
        },
      });
    }
    if (rpc.method !== 'tools/call')
      return send(200, {
        jsonrpc: '2.0',
        id: rpc.id,
        error: { code: -32601, message: 'Unknown method' },
      });
    state.calls++;
    state.called?.();
    if (state.gate) await state.gate;
    if (state.mode === 'timeout') return;
    if (state.mode === 'disconnect') {
      req.socket.destroy();
      return;
    }
    if (state.mode === 'body_timeout') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      return;
    }
    if (state.mode === 'rate_limit') {
      res.setHeader('retry-after', '7');
      return send(429, { error: 'rate limit' });
    }
    if (rpc.params.name !== state.tool)
      return send(200, {
        jsonrpc: '2.0',
        id: rpc.id,
        error: { code: -32602, message: 'Tool not found' },
      });
    const result =
      state.mode === 'tool_error'
        ? { isError: true, content: [{ type: 'text', text: 'sensitive provider error' }] }
        : state.mode === 'malformed'
          ? { content: [{ type: 'text', text: 'not JSON' }] }
          : state.mode === 'oversize'
            ? { content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }] }
            : {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ result: state.mode === 'miss' ? null : state.result }),
                  },
                ],
              };
    const envelope = { jsonrpc: '2.0', id: rpc.id, result };
    if (state.mode === 'sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`);
      return;
    }
    send(200, envelope);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return {
    url,
    state,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
