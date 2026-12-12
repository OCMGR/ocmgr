import { expect, it } from 'vitest';
import { createGitHubConnector, GitHubConfig, GitHubCursor } from '../src/index.js';
import { fakeGitHub } from './fake-github.js';

it('does not skip the second org member after editing the saved REST page size', async () => {
  const fake = fakeGitHub();
  const connector = createGitHubConnector({ fetch: fake.fetch, sleep: async () => {} });
  const ctx = {
    connectionId: 'conn',
    ingestRunId: 'run',
    now: () => '2026-01-01T00:00:00Z',
    credentials: { token: 'ghp_test' },
    config: GitHubConfig.parse({ org: 'acme', perPage: 1 }),
    pieceStore: {},
  };
  const first = await connector.backfill(ctx, null);
  expect(first.fragments.some((fragment) => fragment.externalId === '1001')).toBe(true);
  const cursor = GitHubCursor.parse(JSON.parse(JSON.stringify(first.nextCursor)));
  expect(cursor).toMatchObject({ stream: 'members', page: 2 });
  fake.calls.length = 0;
  await expect(
    connector.backfill({ ...ctx, config: { ...ctx.config, perPage: 2 } }, cursor),
  ).rejects.toThrow(/cursor.*page size/i);
  expect(fake.calls).toHaveLength(0);
  const second = await connector.backfill(ctx, cursor);
  expect(second.fragments.some((fragment) => fragment.externalId === '1002')).toBe(true);
  expect(second.warnings?.join(' ') ?? '').not.toContain('legacy');
});

it.each(['members', 'issues'] as const)(
  'restarts a legacy %s checkpoint once without rediscovering its snapshotted repos',
  async (stream) => {
    const fake = fakeGitHub();
    const connector = createGitHubConnector({ fetch: fake.fetch, sleep: async () => {} });
    const ctx = {
      connectionId: 'conn',
      ingestRunId: 'run',
      now: () => '2026-01-01T00:00:00Z',
      credentials: { token: 'ghp_test' },
      config: GitHubConfig.parse({ org: 'acme', perPage: 1, repos: ['empty'] }),
      pieceStore: { 'github:membershipEvidenceOrg': 'acme' },
    };
    const cursor = GitHubCursor.parse({
      stream,
      repoIndex: 0,
      page: 3,
      repos: ['acme/widgets'],
    });
    const restarted = await connector.backfill(ctx, cursor);
    expect(restarted.fragments.some((fragment) => fragment.externalId === '1001')).toBe(true);
    expect(restarted.warnings?.join(' ')).toContain('Restarted a legacy GitHub checkpoint');
    expect(restarted.nextCursor).toMatchObject({
      stream: 'members',
      page: 2,
      perPage: 1,
      repos: ['acme/widgets'],
    });
    expect(fake.calls.some((call) => call.includes('/orgs/acme/repos'))).toBe(false);
    const next = await connector.backfill(ctx, GitHubCursor.parse(restarted.nextCursor));
    expect(next.fragments.some((fragment) => fragment.externalId === '1002')).toBe(true);
    expect(next.warnings?.join(' ') ?? '').not.toContain('legacy');
  },
);

it.each(['stars', 'discussions'] as const)(
  'keeps %s GraphQL positions when the page size changes or is absent',
  async (stream) => {
    for (const perPage of [1, undefined]) {
      const fake = fakeGitHub();
      const connector = createGitHubConnector({ fetch: fake.fetch, sleep: async () => {} });
      const ctx = {
        connectionId: 'conn',
        ingestRunId: 'run',
        now: () => '2026-01-01T00:00:00Z',
        credentials: { token: 'ghp_test' },
        config: GitHubConfig.parse({ org: 'acme', perPage: 2 }),
        pieceStore: { 'github:membershipEvidenceOrg': 'acme' },
      };
      const cursor = GitHubCursor.parse({
        stream,
        repoIndex: 0,
        page: 'cursor:1',
        repos: ['acme/widgets'],
        ...(perPage === undefined ? {} : { perPage }),
      });
      const page = await connector.backfill(ctx, cursor);
      expect(fake.graphql.some((call) => call.variables.after === 'cursor:1')).toBe(true);
      expect(fake.calls.some((call) => call.includes('/orgs/acme/members'))).toBe(false);
      expect(page.warnings?.join(' ') ?? '').not.toContain('legacy');
      expect(page.nextCursor?.perPage).toBe(2);
    }
  },
);

it('resumes a saved walk after repository selection is narrowed', async () => {
  const fake = fakeGitHub();
  const connector = createGitHubConnector({ fetch: fake.fetch });
  const ctx = {
    connectionId: 'conn',
    ingestRunId: 'run',
    now: () => '2026-01-01T00:00:00Z',
    credentials: { token: 'fixture' },
    config: GitHubConfig.parse({ org: 'acme', repos: ['WIDGETS'] }),
  };
  const cursor = GitHubCursor.parse({
    stream: 'issues',
    page: 2,
    perPage: 100,
    repoIndex: 0,
    repos: ['acme/empty', 'acme/widgets'],
  });
  const skipped = await connector.backfill(ctx, cursor);
  expect(skipped.activities).toEqual([]);
  expect(skipped.fragments).toEqual([]);
  expect(fake.calls).toEqual([]);
  expect(skipped.nextCursor).toMatchObject({ stream: 'stars', repoIndex: 1, page: 1 });
  const next = await connector.backfill(ctx, skipped.nextCursor);
  expect(next.activities.length).toBeGreaterThan(0);
});

it.each([
  ['other/widgets', { full_name: 'other/widgets', fork: false, archived: false }, 0],
  ['acme/widgets', { full_name: 'another/widgets', fork: false, archived: false }, 1],
  ['acme/widgets', { full_name: 'acme/widgets', fork: false, archived: true }, 1],
  ['acme/widgets', { full_name: 'acme/widgets', fork: true, archived: false }, 1],
] as const)(
  'rechecks %s against the current organisation and repository metadata %j',
  async (repo, metadata, expectedReads) => {
    const requests: string[] = [];
    const connector = createGitHubConnector({
      fetch: async (input) => {
        requests.push(new URL(String(input)).pathname);
        return Response.json(metadata);
      },
    });
    const ctx = {
      connectionId: 'conn',
      ingestRunId: 'run',
      now: () => '2026-01-01T00:00:00Z',
      credentials: { token: 'fixture' },
      config: GitHubConfig.parse({ org: 'acme', includeArchived: false }),
    };
    const page = await connector.backfill(ctx, {
      stream: 'commits',
      page: 1,
      perPage: 100,
      repoIndex: 0,
      repos: [repo],
    });
    expect(requests).toEqual(expectedReads ? ['/repos/acme/widgets'] : []);
    expect(page).toMatchObject({ activities: [], fragments: [], nextCursor: null });
  },
);

it('drops a repository page before profile lookup if the repository leaves scope during the read', async () => {
  const fake = fakeGitHub();
  let reads = 0;
  const connector = createGitHubConnector({
    fetch: async (input, init) => {
      if (new URL(String(input)).pathname === '/repos/acme/widgets' && ++reads === 2)
        return Response.json({ full_name: 'new-owner/widgets', fork: false, archived: false });
      return fake.fetch(input, init);
    },
  });
  const page = await connector.backfill(
    {
      connectionId: 'conn',
      ingestRunId: 'run',
      now: () => '2026-01-01T00:00:00Z',
      credentials: { token: 'fixture' },
      config: GitHubConfig.parse({ org: 'acme' }),
    },
    { stream: 'commits', page: 1, perPage: 100, repoIndex: 0, repos: ['acme/widgets'] },
  );
  expect(page).toMatchObject({ activities: [], fragments: [], nextCursor: null });
  expect(reads).toBe(2);
  expect(fake.graphql).toEqual([]);
});
