import { expect, it, vi } from 'vitest';
import { createDevConnector, DevConfig } from '../src/index.js';
import { profileUrls } from '../src/parse.js';

vi.mock('../src/parse.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/parse.js')>();
  return { ...original, profileUrls: vi.fn(original.profileUrls) };
});
it.each(['ada', 'ada/repos', 'ada?tab=1', 'ada#bio'])(
  'encodes social handles as single path components: %s',
  async (handle) => {
    vi.mocked(profileUrls).mockClear();
    const ctx = {
      connectionId: 'dev',
      ingestRunId: 'run',
      now: () => '2026-01-01T00:00:00Z',
      credentials: { apiKey: 'key' },
      config: DevConfig.parse({ organization: 'org' }),
    };
    const connector = createDevConnector({
      sleep: async () => {},
      fetch: async (url) =>
        new Response(
          JSON.stringify(
            String(url).includes('/users/by_username')
              ? { id: 7, username: 'ada', github_username: handle, twitter_username: handle }
              : [{ username: 'ada' }],
          ),
        ),
    });
    await connector.backfill(ctx, null);
    expect(profileUrls).toHaveBeenCalledWith(ctx, 'dev', '7', [undefined]);
    expect(profileUrls).toHaveBeenCalledWith(
      ctx,
      'dev',
      '7',
      [
        `https://github.com/${encodeURIComponent(handle)}`,
        `https://twitter.com/${encodeURIComponent(handle)}`,
      ],
      { verified: true },
    );
  },
);
