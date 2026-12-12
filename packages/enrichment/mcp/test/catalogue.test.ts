import { beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => vi.resetModules());

it('may warm the catalogue before another test', async () => {
  const { enrichmentMapping } = await import('../src/index.js');
  expect(enrichmentMapping('mcp-example').id).toBe('mcp-example');
});

it('loads the built-in catalogue once across adapter instances and mapping lookups', async () => {
  const catalogue = await import('@ocmgr/connector-catalogue');
  const { createMcp, enrichmentMapping, McpConfig } = await import('../src/index.js');
  const load = vi.spyOn(catalogue, 'loadCatalogue');
  try {
    const config = McpConfig.parse({
      url: 'https://people.example/mcp',
      tool: 'lookup',
      argument: 'key',
      keyKinds: ['email'],
      mapping: 'mcp-example',
      costRank: 5,
      auth: 'secret',
    });
    createMcp(config);
    createMcp({ ...config, tool: 'other-lookup' });
    expect(catalogue.runSamples(enrichmentMapping('mcp-example'))).toEqual([]);
    expect(() => enrichmentMapping('no-such-map')).toThrow(/no-such-map.*mcp-example/);
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    load.mockRestore();
  }
});
