import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { parseMapping, runSamples } from '@ocmgr/connector-catalogue';
import { mcpOAuthFetch, mcpOAuthProvider, pkceChallenge } from '@ocmgr/connector-oauth';
import { describe, expect, it } from 'vitest';
import { createMcp, enrichmentMapping, McpConfig, mapMcpResult } from '../src/index.js';

const config = McpConfig.parse({
  url: 'https://provider.example/mcp',
  tool: 'lookup',
  argument: 'key',
  keyKinds: ['email'],
  mapping: 'mcp-example',
  costRank: 0,
});
const key = { kind: 'email' as const, value: 'ada@example.com' };
/** A tiny reusable source buffer detects readers that retain rather than copy chunks. */
function fragmentedJson(value: unknown): Response {
  const json = new TextEncoder().encode(JSON.stringify(value));
  const shared = new Uint8Array(1);
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset === json.length) controller.close();
          else {
            shared[0] = json[offset++] as number;
            controller.enqueue(shared);
          }
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-type': 'application/json' } },
  );
}
function wire(
  outcome: 'ok' | 'error' | 'malformed' | 'oversize' | 'network' | 'rate_limit' | 'fragmented',
) {
  let calls = 0;
  const request: typeof fetch = async (_input, init) => {
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-token');
    const rpc = JSON.parse(String(init?.body));
    if (rpc.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === 'initialize')
      result = {
        protocolVersion: rpc.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fake', version: '1' },
      };
    else if (rpc.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'lookup',
            inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
          },
        ],
      };
    else {
      calls++;
      if (outcome === 'network') throw new Error('Do not disclose fake-token');
      if (outcome === 'rate_limit')
        return new Response('no', { status: 429, headers: { 'retry-after': '7' } });
      result =
        outcome === 'error'
          ? { isError: true, content: [{ type: 'text', text: 'Do not disclose fake-token' }] }
          : {
              content: [
                {
                  type: 'text',
                  text:
                    outcome === 'malformed'
                      ? 'bad'
                      : outcome === 'oversize'
                        ? 'x'.repeat(1024 * 1024)
                        : JSON.stringify({ result: { name: 'Ada' } }),
                },
              ],
            };
    }
    return (outcome === 'fragmented' ? fragmentedJson : Response.json)({
      jsonrpc: '2.0',
      id: rpc.id,
      result,
    });
  };
  return { request, calls: () => calls };
}
describe('MCP wire and mapping contracts without sockets', () => {
  it('runs the SDK initialize, tools/list and tools/call with bounded mapped output', async () => {
    const server = wire('ok'),
      adapter = createMcp(config, { fetch: server.request });
    expect(await adapter.verify('fake-token')).toBe(true);
    expect(server.calls()).toBe(0);
    expect(await adapter.lookup(key, 'fake-token')).toEqual({
      fragments: [{ field: 'name', value: 'Ada' }],
      provenance: { server: 'provider.example', tool: 'lookup' },
    });
    expect(server.calls()).toBe(1);
  });
  it('bounds fragmented JSON before the SDK consumes the response', async () => {
    const server = wire('fragmented');
    const adapter = createMcp(config, { fetch: server.request });
    expect(await adapter.lookup(key, 'fake-token')).toMatchObject({
      fragments: [{ field: 'name', value: 'Ada' }],
    });
  });
  it.each([
    ['error', 'http'],
    ['malformed', 'invalid_response'],
    ['oversize', 'invalid_response'],
    ['network', 'network'],
    ['rate_limit', 'rate_limit'],
  ] as const)('classifies %s as %s', async (outcome, kind) => {
    const server = wire(outcome),
      adapter = createMcp(config, { fetch: server.request });
    await expect(adapter.lookup(key, 'fake-token')).rejects.toMatchObject({ kind });
    expect(server.calls()).toBe(1);
  });
  it('validates samples, ignores unknown fields, and distinguishes missing from null', () => {
    const mapping = enrichmentMapping('mcp-example');
    expect(runSamples(mapping)).toEqual([]);
    expect(mapMcpResult(mapping, { result: null }, key)).toBeNull();
    expect(() => mapMcpResult(mapping, {}, key)).toThrow();
    expect(() => mapMcpResult(mapping, { result: { phone: 'ignored' } }, key)).toThrow();
    expect(
      mapMcpResult(mapping, { result: { name: 'Ada', verified: true, phone: 'ignored' } }, key),
    ).toEqual({ fragments: [{ field: 'name', value: 'Ada' }] });
  });
  it('marks initialization refusals as occurring before a lookup', async () => {
    const adapter = createMcp(config, { fetch: async () => new Response(null, { status: 401 }) });
    await expect(adapter.lookup(key, 'fake-token')).rejects.toMatchObject({
      kind: 'http',
      beforeLookup: true,
    });
  });
  it.each(['initialize', 'tools/call'])(
    'preserves a known rate limit when %s response cancellation never settles',
    async (method) => {
      const server = wire('ok');
      let cancelled = false;
      const adapter = createMcp(config, {
        timeoutMs: 50,
        fetch: async (input, init) => {
          const rpc = JSON.parse(String(init?.body));
          if (rpc.method !== method) return server.request(input, init);
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
                return new Promise(() => {});
              },
            }),
            { status: 429, headers: { 'retry-after': '7200' } },
          );
        },
      });
      await expect(adapter.lookup(key, 'fake-token')).rejects.toMatchObject({
        kind: 'rate_limit',
        status: 429,
        retryAfterSeconds: 7200,
        beforeLookup: method === 'initialize',
      });
      expect(cancelled).toBe(true);
    },
  );
  it('requires authentication outside loopback and validates canonical URLs', () => {
    expect(() => createMcp({ ...config, auth: 'none' })).toThrow();
    expect(() => createMcp({ ...config, url: 'http://provider.example/mcp' })).toThrow();
    expect(() => createMcp({ ...config, url: 'https://secret@provider.example/mcp' })).toThrow();
    expect(() => createMcp({ ...config, auth: 'none', url: 'http://[::1]/mcp' })).not.toThrow();
    expect(McpConfig.parse({ ...config, url: 'https://PROVIDER.example/mcp' }).url).toBe(
      config.url,
    );
  });
  it('accepts headcount only for an explicitly domain-matched lookup', () => {
    const mapping = enrichmentMapping('mcp-example'),
      payload = { result: { name: 'Example', domain: 'https://www.example.com./', employees: 42 } };
    expect(mapMcpResult(mapping, payload, { kind: 'domain', value: 'example.com' })).toMatchObject({
      organisationDomain: 'example.com',
      fragments: expect.arrayContaining([{ field: 'employees', value: '42' }]),
    });
    const idn = { result: { domain: 'https://例え.テスト', employees: 42 } };
    expect(mapMcpResult(mapping, idn, { kind: 'domain', value: 'xn--r8jz45g.xn--zckzah' })).toEqual(
      {
        organisationDomain: 'xn--r8jz45g.xn--zckzah',
        fragments: [{ field: 'employees', value: '42' }],
      },
    );
    expect(mapMcpResult(mapping, idn, { kind: 'domain', value: 'other.xn--zckzah' })).toBeNull();
    // A company that is not the one asked about yields nothing usable: a
    // miss, cached like one, rather than a failure every member re-pays for.
    expect(mapMcpResult(mapping, payload, { kind: 'domain', value: 'other.example' })).toBeNull();
    expect(
      mapMcpResult(
        mapping,
        { result: { ...payload.result, domain: 'example.com.other.' } },
        { kind: 'domain', value: 'example.com' },
      ),
    ).toBeNull();
    expect(
      mapMcpResult(mapping, payload, key)?.fragments.some((f) => f.field === 'employees'),
    ).toBe(false);
  });
  it('keeps no person fields from a domain lookup', () => {
    // A domain names a company; the person a tool returns for it is not the
    // member, and the cached answer is shared with everyone at that company.
    const mapping = enrichmentMapping('mcp-example'),
      domainKey = { kind: 'domain', value: 'example.com' } as const,
      person = {
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        title: 'Engineer',
        url: 'https://www.linkedin.com/in/ada',
        domain: 'example.com',
      };
    expect(mapMcpResult(mapping, { result: { ...person, employees: 42 } }, domainKey)).toEqual({
      organisationDomain: 'example.com',
      fragments: [{ field: 'employees', value: '42' }],
    });
    // Nothing left for the company is a miss (cached and shared like one),
    // not a failure that keeps the unit and caches nothing.
    expect(mapMcpResult(mapping, { result: person }, domainKey)).toBeNull();
    expect(
      mapMcpResult(mapping, { result: { domain: 'example.com', employees: '11-50' } }, domainKey),
    ).toBeNull();
    // A headcount without the domain to match it is the same kind of answer:
    // read, and unusable for this domain.
    expect(mapMcpResult(mapping, { result: { employees: 42 } }, domainKey)).toBeNull();
    expect(() => mapMcpResult(mapping, { result: { phone: 'x' } }, domainKey)).toThrow();
    // A person field sent as an object cannot cost the headcount beside it.
    expect(
      mapMcpResult(
        mapping,
        { result: { domain: 'example.com', employees: 42, company: { name: 'Example' } } },
        domainKey,
      ),
    ).toEqual({
      organisationDomain: 'example.com',
      fragments: [{ field: 'employees', value: '42' }],
    });
  });
  it('preserves an exact www employer key and still rejects other domains', () => {
    const mapping = enrichmentMapping('mcp-example');
    const domainKey = { kind: 'domain' as const, value: 'www.example.com' };
    const lookup = (domain: string) =>
      mapMcpResult(mapping, { result: { domain, employees: 42 } }, domainKey);
    expect(lookup('WWW.Example.com.')).toEqual({
      organisationDomain: domainKey.value,
      fragments: [{ field: 'employees', value: '42' }],
    });
    expect(lookup('example.com')).toBeNull();
    expect(lookup('other.example.com')).toBeNull();
    expect(lookup('www.www.example.com')).toBeNull();
    expect(lookup('https://www.example.com/')).toBeNull();
    // The usual employer key: the provider's www. names the same company.
    for (const domain of ['www.example.com', 'WWW.Example.com.', 'https://www.example.com/'])
      expect(
        mapMcpResult(
          mapping,
          { result: { domain, employees: 42 } },
          { kind: 'domain', value: 'example.com' },
        ),
      ).toEqual({
        organisationDomain: 'example.com',
        fragments: [{ field: 'employees', value: '42' }],
      });
  });
  it.each([true, false])('drops a boolean %s from every field it was sent in', (flag) => {
    const mapping = enrichmentMapping('mcp-example');
    expect(
      mapMcpResult(
        mapping,
        { result: { email: flag, name: 'Ada', title: flag, company: flag, city: flag, url: flag } },
        key,
      ),
    ).toEqual({ fragments: [{ field: 'name', value: 'Ada' }] });
  });
  it.each([true, false])('drops a boolean name %s and retains valid text fields', (name) => {
    const mapping = enrichmentMapping('mcp-example');
    expect(
      mapMcpResult(mapping, { result: { name, title: 'Engineer', country: 'NA' } }, key),
    ).toEqual({
      fragments: [
        { field: 'title', value: 'Engineer' },
        { field: 'location_country', value: 'NA' },
      ],
    });
    expect(mapMcpResult(mapping, { result: { name: String(name) } }, key)).toEqual({
      fragments: [{ field: 'name', value: String(name) }],
    });
  });
  it('drops a value it cannot read as a cell rather than the whole paid result', () => {
    const mapping = enrichmentMapping('mcp-example');
    expect(
      mapMcpResult(
        mapping,
        { result: { name: 'Ada', company: { name: 'Example' }, email: ['ada@example.com'] } },
        key,
      ),
    ).toEqual({ fragments: [{ field: 'name', value: 'Ada' }] });
    expect(() => mapMcpResult(mapping, { result: { name: { first: 'Ada' } } }, key)).toThrow();
  });
  it('drops one over-long value rather than the whole paid result', () => {
    const mapping = enrichmentMapping('mcp-example');
    expect(
      mapMcpResult(mapping, { result: { name: 'Ada', title: 'x'.repeat(2049) } }, key),
    ).toEqual({ fragments: [{ field: 'name', value: 'Ada' }] });
  });
  it('refuses catalogue verification and unsupported fields', () => {
    const base = `id: bad\nversion: 1\ntitle: Bad\nformat: json\nsource_kind: enrichment\nenrichment: {stream: person, result: /result}\nstreams:\n  person:\n    records: /result\n    unknown_columns: ignore\n    columns:\n      email: {aliases: [email], field: email, verified: true}\nsamples:\n  - name: bad\n    stream: person\n    json: {}\n    expect: {}\n`;
    expect(() => parseMapping(base, 'bad.yaml')).toThrow('unverified');
    expect(() =>
      parseMapping(base.replace('email, verified: true', 'xref, verified: false'), 'bad.yaml'),
    ).toThrow('unverified');
  });
});
describe('provider OAuth client glue', () => {
  it('copies fragmented metadata before passing it to SDK JSON readers', async () => {
    const fetchFn = mcpOAuthFetch(async () => fragmentedJson({ issuer: 'https://auth.example' }));
    const response = await fetchFn('https://auth.example/.well-known/oauth-authorization-server');
    expect(await response.json()).toEqual({ issuer: 'https://auth.example' });
  });

  it.each(['oauth2', 'cimd'] as const)(
    'uses %s, PKCE, stored tokens and refresh without DCR',
    async (mode) => {
      const credentials: Record<string, string> =
        mode === 'oauth2' ? { clientId: 'customer-client', clientSecret: 'fake-secret' } : {};
      let verifier = '',
        redirect: URL | undefined,
        refreshed = false;
      const options = {
        url: config.url,
        mode,
        publicUrl: 'https://ocmgr.example',
        read: async () => credentials,
        write: async (change: (c: Record<string, string>) => void) => {
          change(credentials);
        },
        saveVerifier: async (value: string) => {
          verifier = value;
        },
        redirect: (url: URL) => {
          redirect = url;
        },
      };
      const request: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.includes('oauth-protected-resource'))
          return Response.json({
            resource: config.url,
            authorization_servers: ['https://auth.example'],
          });
        if (url.pathname.includes('oauth-authorization-server'))
          return Response.json({
            issuer: 'https://auth.example',
            authorization_endpoint: 'https://auth.example/authorize',
            token_endpoint: 'https://auth.example/token',
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
            client_id_metadata_document_supported: true,
          });
        expect(url.href).toBe('https://auth.example/token');
        const params = new URLSearchParams(String(init?.body));
        if (params.get('grant_type') === 'authorization_code') {
          expect(params.get('code_verifier')).toBe(verifier);
          expect(pkceChallenge(verifier)).toBe(redirect?.searchParams.get('code_challenge'));
        } else {
          expect(params.get('refresh_token')).toBe('fake-refresh');
          refreshed = true;
        }
        return Response.json({
          access_token: 'fake-token',
          refresh_token: 'fake-refresh',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      };
      const fetchFn = mcpOAuthFetch(request);
      expect(
        await auth(
          mcpOAuthProvider({ ...options, authorization: true, state: 'session-bound-state' }),
          { serverUrl: config.url, fetchFn },
        ),
      ).toBe('REDIRECT');
      expect(redirect?.searchParams.get('state')).toBe('session-bound-state');
      expect(redirect?.searchParams.get('client_id')).toBe(
        mode === 'oauth2'
          ? 'customer-client'
          : 'https://ocmgr.example/connect/enrichment/client-metadata.json',
      );
      expect(
        await auth(mcpOAuthProvider({ ...options, authorization: true, verifier }), {
          serverUrl: config.url,
          authorizationCode: 'fake-code',
          fetchFn,
        }),
      ).toBe('AUTHORIZED');
      expect(
        await auth(mcpOAuthProvider({ ...options, tokenVersion: credentials.mcp_tokens }), {
          serverUrl: config.url,
          fetchFn,
        }),
      ).toBe('AUTHORIZED');
      expect(refreshed).toBe(true);
    },
  );
});
