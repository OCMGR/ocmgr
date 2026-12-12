import { Resolver } from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscourseConfig } from '../../connectors/discourse/src/config.js';
import { McpConfig } from '../../enrichment/mcp/src/config.js';
import { assertConnectionEgress } from '../src/egress.js';
import { classifyError } from '../src/errors.js';

describe('connection egress', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['url', 'baseUrl', 'endpoint'])(
    'classifies unresolved %s without exposing URL credentials',
    async (key) => {
      vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue([]);
      vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([]);
      const error = await assertConnectionEgress(
        { [key]: 'https://secret@forum.example.com' },
        'deny',
      ).catch((e) => e);
      expect(classifyError(error)).toMatchObject({ code: 'USAGE' });
      expect(error.message).toContain(key);
      expect(error.message).toContain('public web address');
      expect(JSON.stringify(error)).not.toContain('secret@');
    },
  );
  it('accepts a public community URL with mocked DNS', async () => {
    vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([]);
    await expect(
      assertConnectionEgress({ baseUrl: 'https://forum.example.com' }, 'deny'),
    ).resolves.toBeUndefined();
  });
  it('rejects private Discourse under deny and permits it under allow', async () => {
    const config = DiscourseConfig.parse({ baseUrl: 'http://10.0.0.5' });
    await expect(assertConnectionEgress(config, 'deny')).rejects.toThrow('public web address');
    await expect(assertConnectionEgress(config, 'allow')).resolves.toBeUndefined();
  });
  it('rejects the otherwise permitted loopback enrichment MCP endpoint', async () => {
    const config = McpConfig.parse({
      url: 'http://127.0.0.1/mcp',
      tool: 'lookup',
      keyKinds: ['email'],
      argument: 'email',
      mapping: 'test',
      costRank: 1,
      auth: 'none',
    });
    await expect(assertConnectionEgress(config, 'deny')).rejects.toThrow('public web address');
  });
});
