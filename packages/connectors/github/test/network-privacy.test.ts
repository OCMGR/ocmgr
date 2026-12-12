import { describe, expect, it } from 'vitest';
import { createGitHubConnector, GitHubConfig } from '../src/index.js';
import { parseGitHubWebhook } from '../src/webhook.js';
import { fakeGitHub } from './fake-github.js';

const ctx = {
  connectionId: 'conn',
  ingestRunId: 'run',
  now: () => '2026-10-25T00:00:00Z',
  config: GitHubConfig.parse({ org: 'acme' }),
  credentials: { token: 'fixture' },
  webhookVerified: true,
};

describe.each([
  { private: true, visibility: 'private' },
  { private: false, visibility: 'internal' },
  {},
  { private: false, visibility: 'public' },
])('GitHub network visibility %j', (repositoryVisibility) => {
  const expected = repositoryVisibility.visibility === 'public' ? 'public' : 'restricted';
  it('checks repository visibility when resuming a discussion page', async () => {
    const fake = fakeGitHub({ repositoryVisibility });
    const connector = createGitHubConnector({ fetch: fake.fetch });
    const page = await connector.backfill(ctx, {
      repoIndex: 0,
      repos: ['acme/widgets'],
      stream: 'discussions',
      page: 1,
    });
    expect(page.activities.length).toBeGreaterThan(0);
    for (const activity of page.activities) {
      expect(activity.payload.networkVisibility).toBe(expected);
      if (expected !== 'public') expect(activity.context).toBeUndefined();
    }
  });

  it('retains visibility provenance for signed webhook comments', async () => {
    const page = await parseGitHubWebhook(ctx, {
      method: 'POST',
      url: 'https://example.test/webhook',
      headers: { 'x-github-event': 'issue_comment' },
      rawBody: JSON.stringify({
        action: 'created',
        repository: {
          full_name: 'acme/widgets',
          owner: { login: 'acme' },
          ...repositoryVisibility,
        },
        issue: { number: 1 },
        comment: { id: 2, user: { id: 3, login: 'alice' }, created_at: ctx.now() },
      }),
    });
    expect(page.activities).toHaveLength(1);
    expect(page.activities[0]?.payload.networkVisibility).toBe(expected);
  });
});
