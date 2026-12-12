import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('hosted MCP tool input budget', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  const call = async (args?: Record<string, unknown>) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_tags', ...(args === undefined ? {} : { arguments: args }) },
    });
    // These attacks fit comfortably within the independent 1 MiB byte limit.
    expect(Buffer.byteLength(body)).toBeLessThan(1024 * 1024);
    const response = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token: h.readToken,
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
      },
      body,
    });
    expect(response.status).toBe(200);
    return response.json() as Promise<{
      result: { isError?: boolean; content: { text: string }[]; resultType: string };
    }>;
  };

  it.each([
    ['array elements', { extra: Array.from({ length: 10_000 }, () => 0) }],
    [
      'nested object keys',
      { extra: Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [String(i), 0])) },
    ],
  ])('bounds %s before schema validation, including unknown fields', async (_name, args) => {
    const { result } = await call(args);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('maximum of 10000 elements');
    expect(result.resultType).toBe('complete');
    expect(JSON.stringify(result).length).toBeLessThan(512);
  });

  it('still accepts ordinary calls and SDK 1.32 calls with omitted arguments', async () => {
    expect((await call({})).result.isError).not.toBe(true);
    expect((await call()).result.isError).not.toBe(true);
  });
});
