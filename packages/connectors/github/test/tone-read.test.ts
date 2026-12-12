import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createGitHubConnector, GitHubConfig } from '../src/index.js';

const selectedRepository = { full_name: 'acme/widget', fork: false, archived: false };

it('re-reads only the labelled issue and comment, without profiles or repository walks', async () => {
  const body = randomBytes(40).toString('hex');
  const paths: string[] = [];
  const connector = createGitHubConnector({
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      expect(init?.redirect).toBe('error');
      return Response.json(path === '/repos/acme/widget' ? selectedRepository : { body }, {
        headers: { 'x-ratelimit-remaining': '4999' },
      });
    },
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { token: 'test' },
      config: GitHubConfig.parse({ org: 'acme' }),
      now: () => '2026-09-25T00:00:00Z',
    },
    ['issue:acme/widget#12', 'comment:acme/widget:33'].map((externalId) => ({
      externalId,
      payload: {},
      occurredAt: '2026-09-25T00:00:00Z',
    })),
  );
  expect(paths).toEqual([
    '/repos/acme/widget',
    '/repos/acme/widget/issues/12',
    '/repos/acme/widget/issues/comments/33',
  ]);
  expect(result?.size).toBe(2);
  expect(result?.get('comment:acme/widget:33') === body).toBe(true);
});

it('re-reads a discussion comment whose node id carries a base64url dash', async () => {
  const body = randomBytes(40).toString('hex');
  const ids: unknown[] = [];
  const connector = createGitHubConnector({
    fetch: async (url, init) => {
      if (new URL(String(url)).pathname === '/repos/acme/widget')
        return Response.json(selectedRepository);
      ids.push(JSON.parse(String(init?.body)).variables);
      return Response.json(
        { data: { node: { body, discussion: { repository: { nameWithOwner: 'acme/widget' } } } } },
        { headers: { 'x-ratelimit-remaining': '4999' } },
      );
    },
  });
  const externalId = 'discussion_comment:acme/widget:DC_kwDOK-x9Ys4AbC-d';
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { token: 'test' },
      config: GitHubConfig.parse({ org: 'acme' }),
      now: () => '2026-09-25T00:00:00Z',
    },
    [{ externalId, payload: {}, occurredAt: '2026-09-25T00:00:00Z' }],
  );
  expect(ids).toEqual([
    { id: 'DC_kwDOK-x9Ys4AbC-d', readBody: false },
    { id: 'DC_kwDOK-x9Ys4AbC-d', readBody: true },
  ]);
  expect(result?.get(externalId) === body).toBe(true);
});

it('honours current repository filters and withholds a transferred discussion comment', async () => {
  const paths: string[] = [];
  const connector = createGitHubConnector({
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === '/repos/acme/widget') return Response.json(selectedRepository);
      if (path === '/repos/acme/archived')
        return Response.json({ ...selectedRepository, full_name: 'acme/archived', archived: true });
      if (path === '/graphql') {
        expect(JSON.parse(String(init?.body)).variables.readBody).toBe(false);
        return Response.json({
          data: {
            node: {
              discussion: { repository: { nameWithOwner: 'other/widget' } },
            },
          },
        });
      }
      throw new Error('Unexpected fixture read');
    },
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { token: 'test' },
      config: GitHubConfig.parse({
        org: 'acme',
        repos: ['widget', 'acme/archived'],
        includeArchived: false,
      }),
      now: () => '2026-09-25T00:00:00Z',
    },
    [
      'issue:acme/excluded#1',
      'issue:other/widget#1',
      'issue:acme/archived#1',
      'discussion_comment:acme/widget:DC_sample',
    ].map((externalId) => ({ externalId, payload: {}, occurredAt: '2026-09-25T00:00:00Z' })),
  );
  expect(result?.size).toBe(0);
  expect(paths).toEqual(['/repos/acme/archived', '/repos/acme/widget', '/graphql']);
});

it('skips a comment deleted since it was ingested rather than failing the re-read', async () => {
  const connector = createGitHubConnector({
    fetch: async (url) =>
      new URL(String(url)).pathname === '/repos/acme/widget'
        ? Response.json(selectedRepository)
        : new URL(String(url)).pathname.includes('/comments/')
          ? Response.json(
              { message: 'Not Found' },
              { status: 404, headers: { 'x-ratelimit-remaining': '4999' } },
            )
          : Response.json({ body: 'still here' }, { headers: { 'x-ratelimit-remaining': '4999' } }),
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { token: 'test' },
      config: GitHubConfig.parse({ org: 'acme' }),
      now: () => '2026-09-25T00:00:00Z',
    },
    ['comment:acme/widget:33', 'issue:acme/widget#12'].map((externalId) => ({
      externalId,
      payload: {},
      occurredAt: '2026-09-25T00:00:00Z',
    })),
  );
  expect([...(result ?? new Map()).keys()]).toEqual(['issue:acme/widget#12']);
});

it('never sleeps to the rate-limit reset in verify or a tone re-read', async () => {
  // A queued backfill defers at the reserve, so a token below it is the
  // ordinary state when somebody runs `verify` or `evaluate_tone`. Neither may
  // hold a served request until `x-ratelimit-reset`, up to an hour away.
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const slept: number[] = [];
  const connector = createGitHubConnector({
    sleep: async (ms) => {
      slept.push(ms);
    },
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      return Response.json(
        path === '/user'
          ? { login: 'tester' }
          : path === '/orgs/acme'
            ? { login: 'acme', public_repos: 3 }
            : path === '/repos/acme/widget'
              ? selectedRepository
              : { body: 'hello there' },
        { headers: { 'x-ratelimit-remaining': '7', 'x-ratelimit-reset': reset } },
      );
    },
  });
  const ctx = {
    connectionId: 'c',
    ingestRunId: 'eval',
    credentials: { token: 'test' },
    config: GitHubConfig.parse({ org: 'acme' }),
    now: () => '2026-09-25T00:00:00Z',
  };
  expect((await connector.verify(ctx)).ok).toBe(true);
  const bodies = await connector.readActivityBodies?.(ctx, [
    { externalId: 'issue:acme/widget#12', payload: {}, occurredAt: '2026-09-25T00:00:00Z' },
  ]);
  expect(bodies?.get('issue:acme/widget#12')).toBe('hello there');
  expect(slept).toEqual([]);
});

it('reports a spent rate limit from verify instead of waiting it out', async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const slept: number[] = [];
  const connector = createGitHubConnector({
    sleep: async (ms) => {
      slept.push(ms);
    },
    fetch: async () =>
      Response.json(
        { message: 'API rate limit exceeded' },
        { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } },
      ),
  });
  const verified = await connector.verify({
    connectionId: 'c',
    ingestRunId: 'verify',
    credentials: { token: 'test' },
    config: GitHubConfig.parse({ org: 'acme' }),
    now: () => '2026-09-25T00:00:00Z',
  });
  expect(verified.ok).toBe(false);
  expect(slept).toEqual([]);
});
