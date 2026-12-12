import { runSamples } from '@ocmgr/connector-catalogue';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcp, enrichmentMapping, McpConfig } from '../src/index.js';
import { fakeMcpServer } from './server.js';

const servers: Awaited<ReturnType<typeof fakeMcpServer>>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
async function setup() {
  const server = await fakeMcpServer();
  servers.push(server);
  const config = McpConfig.parse({
    url: server.url,
    tool: 'lookup',
    argument: 'key',
    keyKinds: ['email', 'domain'],
    mapping: 'mcp-example',
    costRank: 5,
  });
  return { ...server, config, adapter: createMcp(config), token: server.state.bearer };
}
const key = { kind: 'email' as const, value: 'ada@example.com' };
describe('MCP enrichment over streamable HTTP', () => {
  it('maps sampled fields, discovers schemas and verifies without spending calls', async () => {
    const s = await setup();
    expect(await s.adapter.discover(s.token)).toMatchObject({
      tools: [{ name: 'lookup', inputSchema: { properties: { key: { type: 'string' } } } }],
    });
    expect(await s.adapter.verify(s.token)).toBe(true);
    expect(s.state.calls).toBe(0);
    const result = await s.adapter.lookup(key, s.token);
    expect(result).toMatchObject({
      provenance: { server: '127.0.0.1', tool: 'lookup' },
      fragments: [
        { field: 'email', value: key.value },
        { field: 'name', value: 'Ada Lovelace' },
        { field: 'title', value: 'Engineer' },
        { field: 'company', value: 'Example' },
      ],
    });
    expect(result?.fragments.some((f) => f.field === 'employees')).toBe(false);
    expect(s.state.calls).toBe(1);
  });
  it('matches headcount to the requested domain only', async () => {
    const s = await setup();
    expect(await s.adapter.lookup({ kind: 'domain', value: 'example.com' }, s.token)).toMatchObject(
      {
        organisationDomain: 'example.com',
        fragments: expect.arrayContaining([{ field: 'employees', value: '42' }]),
      },
    );
    // An answer about another company carries nothing this domain may keep:
    // a miss the engine caches for the domain, not a failure each member of
    // the organisation pays for again.
    expect(await s.adapter.lookup({ kind: 'domain', value: 'other.example' }, s.token)).toBeNull();
  });
  it('reads SSE and caches only explicit provider misses', async () => {
    const s = await setup();
    s.state.mode = 'sse';
    expect(await s.adapter.lookup(key, s.token)).not.toBeNull();
    s.state.mode = 'miss';
    expect(await s.adapter.lookup(key, s.token)).toBeNull();
    s.state.mode = 'ok';
    s.state.result = { unmapped: 'ignore' };
    await expect(s.adapter.lookup(key, s.token)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });
  it('checks both tool and required argument', async () => {
    const s = await setup();
    s.state.tool = 'renamed';
    expect(await s.adapter.verify(s.token)).toBe(false);
    await expect(s.adapter.lookup(key, s.token)).rejects.toMatchObject({ kind: 'http' });
    s.state.tool = 'lookup';
    s.state.argument = 'different';
    expect(await s.adapter.verify(s.token)).toBe(false);
  });
  it.each([
    ['tool_error', 'http'],
    ['malformed', 'invalid_response'],
    ['oversize', 'invalid_response'],
    ['rate_limit', 'rate_limit'],
    ['disconnect', 'network'],
    ['timeout', 'network'],
    ['body_timeout', 'invalid_response'],
  ] as const)('%s is %s and makes one call', async (mode, kind) => {
    const s = await setup();
    s.state.mode = mode;
    const adapter = createMcp(s.config, { timeoutMs: 1000 });
    await expect(adapter.lookup(key, s.token)).rejects.toMatchObject({
      kind,
      ...(mode === 'rate_limit' ? { retryAfterSeconds: 7 } : {}),
    });
    expect(s.state.calls).toBe(1);
  });
  it('does not reveal bearer tokens or error results', async () => {
    const s = await setup();
    s.state.mode = 'tool_error';
    await expect(s.adapter.lookup(key, s.token)).rejects.toThrow('Enrichment provider refused');
    await expect(s.adapter.verify('wrong-fake-token')).rejects.toMatchObject({
      kind: 'http',
      status: 401,
    });
  });
  it('requires auth outside loopback and separates cache configurations', async () => {
    const s = await setup();
    expect(() =>
      createMcp({ ...s.config, url: 'https://provider.example/mcp', auth: 'none' }),
    ).toThrow();
    expect(() => createMcp({ ...s.config, url: 'http://provider.example/mcp' })).toThrow();
    expect(() => createMcp({ ...s.config, url: 'https://secret@provider.example/mcp' })).toThrow();
    expect(createMcp({ ...s.config, tool: 'other' }).cacheNamespace).not.toBe(
      s.adapter.cacheNamespace,
    );
  });
  it('runs catalogue samples', () => {
    expect(runSamples(enrichmentMapping('mcp-example'))).toEqual([]);
  });
});
