import { EnrichmentError } from '@ocmgr/enrichment-core';
import { describe, expect, it, vi } from 'vitest';
import { BoundedMcpError, withBoundedMcpClient } from '../src/bounded-client.js';
import { withMcpClient } from '../src/transport.js';

const url = 'https://fixture.example/mcp';
function transport(mode = 'json', sessionId?: string) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const rpc = JSON.parse(String(init?.body));
    if (rpc.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    const result =
      rpc.method === 'initialize'
        ? {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : {
            content: [
              {
                type: 'text',
                text:
                  mode === 'oversize' || mode === 'sse_oversize' ? 'secret'.repeat(200000) : 'ok',
              },
            ],
          };
    if (rpc.method !== 'initialize' && mode === 'redirect')
      return new Response('secret', {
        status: 307,
        headers: { location: 'https://elsewhere.example' },
      });
    if (rpc.method !== 'initialize' && mode === 'timeout')
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('secret')), { once: true }),
      );
    const json = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
    return mode.startsWith('sse') && rpc.method !== 'initialize'
      ? new Response(`event: message\ndata: ${json}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      : new Response(json, {
          headers: {
            'content-type': 'application/json',
            ...(sessionId && rpc.method === 'initialize' ? { 'mcp-session-id': sessionId } : {}),
          },
        });
  });
}
describe('shared bounded MCP client (in-memory transport)', () => {
  it.each(['json', 'sse'])(
    'keeps %s responses bounded and disables redirects/retries/background GET',
    async (mode) => {
      const request = transport(mode);
      const result = await withBoundedMcpClient(
        { url, auth: 'none' },
        '',
        { fetch: request, egress: 'allow' },
        (client, signal) => client.callTool({ name: 'test', arguments: {} }, undefined, { signal }),
      );
      expect(result).toMatchObject({ content: [{ text: 'ok' }] });
      expect(
        request.mock.calls.every(
          ([input, init]) =>
            String(input) === url && init?.redirect === 'error' && init.method !== 'GET',
        ),
      ).toBe(true);
      expect(request.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(
        request.mock.calls.filter(([, init]) => String(init?.body).includes('tools/call')),
      ).toHaveLength(1);
    },
  );
  it.each([204, 405, 503])(
    'ends the provider session after a successful call and preserves the result on cleanup HTTP %i',
    async (status) => {
      const upstream = transport('json', 'session-one');
      const request = vi.fn<typeof fetch>((input, init) =>
        init?.method === 'DELETE'
          ? Promise.resolve(new Response(null, { status }))
          : upstream(input, init),
      );
      const result = await withBoundedMcpClient(
        { url, auth: 'secret' },
        'fixture-token',
        { fetch: request, egress: 'allow' },
        (client) => client.callTool({ name: 'test' }),
      );
      expect(result).toMatchObject({ content: [{ text: 'ok' }] });
      const cleanup = request.mock.calls.filter(([, init]) => init?.method === 'DELETE');
      expect(cleanup).toHaveLength(1);
      const [input, init] = cleanup[0] ?? [];
      expect(String(input)).toBe(url);
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer fixture-token');
      expect(headers.get('mcp-session-id')).toBe('session-one');
      expect(headers.get('mcp-protocol-version')).toBe('2025-03-26');
    },
  );
  it('releases a session issued with an unreadable initialization body', async () => {
    let closed: string | null = null;
    const request: typeof fetch = async (_input, init) => {
      if (init?.method === 'DELETE') {
        closed = new Headers(init.headers).get('mcp-session-id');
        return new Response(null, { status: 204 });
      }
      return new Response(new Uint8Array(1024 * 1024 + 1), {
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'partial-init' },
      });
    };
    const operation = vi.fn();
    await expect(
      withBoundedMcpClient(
        { url, auth: 'none' },
        '',
        { fetch: request, egress: 'allow' },
        operation,
      ),
    ).rejects.toMatchObject({ kind: 'invalid_response', beforeLookup: true });
    expect(operation).not.toHaveBeenCalled();
    expect(closed).toBe('partial-init');
  });
  it('keeps the original failure when session cleanup also fails', async () => {
    const upstream = transport('json', 'session-two');
    const cleanup = vi.fn(async () => {
      throw new Error('provider diagnostic');
    });
    await expect(
      withBoundedMcpClient(
        { url, auth: 'none' },
        '',
        {
          fetch: (input, init) => (init?.method === 'DELETE' ? cleanup() : upstream(input, init)),
          egress: 'allow',
        },
        async () => {
          throw new BoundedMcpError('rate_limit', 429, 17);
        },
      ),
    ).rejects.toMatchObject({ kind: 'rate_limit', status: 429, retryAfterSeconds: 17 });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
  it.each(['json', 'timeout'])(
    'keeps the operation deadline when cleanup stalls after %s',
    async (mode) => {
      const upstream = transport(mode, 'slow-cleanup');
      let cleanupSignal: AbortSignal | null | undefined;
      const result = withBoundedMcpClient(
        { url, auth: 'none' },
        '',
        {
          fetch: (input, init) => {
            if (init?.method !== 'DELETE') return upstream(input, init);
            cleanupSignal = init.signal;
            return new Promise<Response>((_resolve, reject) =>
              init.signal?.addEventListener('abort', () => reject(new Error('closed')), {
                once: true,
              }),
            );
          },
          egress: 'allow',
          timeoutMs: 50,
        },
        (client, signal) => client.callTool({ name: 'test' }, undefined, { signal }),
      );
      if (mode === 'json')
        await expect(result).resolves.toMatchObject({ content: [{ text: 'ok' }] });
      else await expect(result).rejects.toMatchObject({ message: 'upstream deadline exceeded' });
      // A timeout still initiates a DELETE, using a fresh signal. It may start
      // just after the operation returns.
      await vi.waitFor(() => expect(cleanupSignal).toBeDefined());
      expect(cleanupSignal?.aborted).toBe(false);
    },
    750,
  );
  it('accepts the canonical spelling of a configured root endpoint', async () => {
    const request = transport();
    await withBoundedMcpClient(
      { url: 'https://FIXTURE.example:443', auth: 'none' },
      '',
      { fetch: request, egress: 'allow' },
      (client) => client.callTool({ name: 'test' }),
    );
    expect(request.mock.calls.map(([input]) => String(input))).toEqual(
      expect.arrayContaining(['https://fixture.example/']),
    );
  });
  it.each(['oversize', 'sse_oversize', 'redirect', 'timeout'])(
    'refuses %s without exposing the body',
    async (mode) => {
      const request = transport(mode);
      try {
        await withBoundedMcpClient(
          { url, auth: 'none' },
          '',
          { fetch: request, egress: 'allow', timeoutMs: 50 },
          (client, signal) => client.callTool({ name: 'test' }, undefined, { signal, timeout: 50 }),
        );
        throw new Error('accepted');
      } catch (error) {
        expect(error).toBeInstanceOf(BoundedMcpError);
        expect((error as Error).message).not.toContain('secret');
      }
    },
  );
  it('preserves enrichment operation error classification across extraction', async () => {
    await expect(
      withMcpClient(
        {
          url,
          auth: 'secret',
          tool: 'test',
          argument: 'key',
          mapping: 'test',
          keyKinds: ['email'],
          costRank: 0,
        },
        'token',
        { fetch: transport(), egress: 'allow' },
        async () => {
          throw new EnrichmentError('invalid_response');
        },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_response', beforeLookup: false });
  });
});
