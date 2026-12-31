import { describe, expect, it } from 'vitest';
import type { GitHubClient, GraphqlError } from '../src/client.js';
import { GitHubConfig } from '../src/config.js';
import { fetchStream } from '../src/streams.js';

const ctx = { connectionId: 'conn-1', ingestRunId: 'run-1', now: () => '2026-10-02T00:00:00Z' };
const config = GitHubConfig.parse({ org: 'acme' });
function read(
  stream: 'stars' | 'discussions',
  data: unknown,
  errors: GraphqlError[],
  page: number | string = 1,
) {
  const client = { graphql: async () => ({ data, errors }) } as unknown as GitHubClient;
  return fetchStream(client, ctx, config, { repoIndex: 0, stream, page }, 'acme/widgets');
}

describe('GraphQL stream failures preserve the page for retry', () => {
  it.each([null, '', '  ', 'before'])(
    'rejects an unusable stargazer continuation %j',
    async (endCursor) => {
      const stargazers = { edges: [], pageInfo: { hasNextPage: true, endCursor } };
      await expect(read('stars', { repository: { stargazers } }, [], 'before')).rejects.toThrow(
        /cursor/,
      );
    },
  );

  it('does not treat missing stargazer page information as a completed stream', async () => {
    const stargazers = { edges: [] };
    await expect(read('stars', { repository: { stargazers } }, [], 'before')).rejects.toThrow(
      /cursor/,
    );
  });

  it('accepts an unchanged stargazer cursor on a terminal page', async () => {
    const stargazers = { edges: [], pageInfo: { hasNextPage: false, endCursor: 'before' } };
    await expect(
      read('stars', { repository: { stargazers } }, [], 'before'),
    ).resolves.toMatchObject({ nextPage: null });
  });

  it('does not skip discussions when a transient error names that field', async () => {
    await expect(
      read('discussions', null, [{ message: 'Timeout while loading discussions.' }]),
    ).rejects.toThrow(/discussions query/);
  });

  it.each(['stars', 'discussions'] as const)(
    'rejects partial %s data with errors',
    async (stream) => {
      const data = {
        repository: {
          stargazers: { edges: [], pageInfo: { hasNextPage: true, endCursor: 'next' } },
          discussions: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'next' } },
        },
      };
      await expect(
        read(stream, data, [{ type: 'INTERNAL', message: 'An activity node failed to resolve.' }]),
      ).rejects.toThrow('An activity node failed to resolve.');
    },
  );

  it('does not let an unavailable error hide a transient error', async () => {
    await expect(
      read('stars', null, [
        { type: 'NOT_FOUND', message: 'Repository not found.' },
        { type: 'INTERNAL', message: 'Query execution failed.' },
      ]),
    ).rejects.toThrow(/stargazers query/);
  });

  it('still skips discussions explicitly disabled on the repository', async () => {
    await expect(
      read('discussions', null, [{ message: 'Discussions are not enabled for this repository.' }]),
    ).resolves.toMatchObject({ unavailable: 'Discussions are not enabled for this repository.' });
  });
});
