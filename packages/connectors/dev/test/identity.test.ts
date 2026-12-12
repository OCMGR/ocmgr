import { type Identity, scorePair } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDevConnector, DevConfig } from '../src/index.js';
import { profileUrls } from '../src/parse.js';

const ctx = {
  connectionId: 'dev',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { apiKey: 'key' },
  config: DevConfig.parse({ organization: 'org' }),
};
it('a website link the member typed needs review without ownership corroboration', () => {
  const observations = profileUrls(ctx, 'dev', '7', ['https://github.com/Ada']);
  const source: Identity = {
    id: 'dev',
    connectionId: 'dev',
    externalId: '7',
    sourceKind: 'dev',
    observations: observations.map((f) => ({
      ...f,
      identityId: 'dev',
      valueNorm: f.value.toLowerCase(),
    })),
  };
  const github: Identity = {
    id: 'gh',
    connectionId: 'gh',
    externalId: '9',
    sourceKind: 'github',
    observations: [
      {
        identityId: 'gh',
        field: 'profile_url',
        value: 'https://github.com/ada',
        valueNorm: 'https://github.com/ada',
        verified: false,
        observedAt: ctx.now(),
        ingestRunId: 'run',
      },
    ],
  };
  expect(scorePair(source, github)).toMatchObject({
    tier: 'probabilistic',
    decision: 'review',
    forcedReview: expect.arrayContaining(['xref_unverified_one_sided_claim']),
  });
});
it('a GitHub account DEV linked through GitHub sign-in links deterministically', () => {
  const observations = profileUrls(ctx, 'dev', '7', ['https://github.com/Ada'], { verified: true });
  expect(observations.find((f) => f.field === 'xref')).toMatchObject({ verified: true });
  expect(observations.find((f) => f.field === 'url')).toMatchObject({ verified: false });
  const source: Identity = {
    id: 'dev',
    connectionId: 'dev',
    externalId: '7',
    sourceKind: 'dev',
    observations: observations.map((f) => ({
      ...f,
      identityId: 'dev',
      valueNorm: f.value.toLowerCase(),
    })),
  };
  const github: Identity = {
    id: 'gh',
    connectionId: 'gh',
    externalId: '9',
    sourceKind: 'github',
    observations: [
      {
        identityId: 'gh',
        field: 'profile_url',
        value: 'https://github.com/ada',
        valueNorm: 'https://github.com/ada',
        verified: false,
        observedAt: ctx.now(),
        ingestRunId: 'run',
      },
    ],
  };
  expect(scorePair(source, github)).toMatchObject({ tier: 'deterministic', decision: 'auto' });
});
it('does not invent a username-keyed account when profile lookup lacks numeric ID', async () => {
  const connector = createDevConnector({
    sleep: async () => {},
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes('/users/by_username') ? { username: 'ada' } : [{ username: 'ada' }],
        ),
      ),
  });
  const page = await connector.backfill(ctx, null);
  assertTransientPrivacy(page);
  expect(page.fragments).toEqual([]);
  expect(page.activities).toEqual([]);
  expect(page.stats).toMatchObject({ skippedUsers: 1 });
  expect(page.warnings?.join(' ')).toContain('stable numeric user ID');
  expect(page.nextCursor).toMatchObject({ stream: 'articles' });
});
