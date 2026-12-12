import { type Identity, scorePair } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  createStackoverflowConnector,
  StackoverflowConfig,
  StackoverflowCursor,
} from '../src/index.js';
import { profileUrls } from '../src/parse.js';

const ctx = {
  connectionId: 'so',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: {},
  config: StackoverflowConfig.parse({ comments: false, tags: ['typescript', 'node.js'] }),
};
it('a website profile URL needs review without ownership corroboration', () => {
  const observations = profileUrls(ctx, 'stackoverflow', '7', ['https://github.com/Ada']);
  const source: Identity = {
    id: 'so',
    connectionId: 'so',
    externalId: '7',
    sourceKind: 'stackoverflow',
    observations: observations.map((f) => ({
      ...f,
      identityId: 'so',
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
it('skips deleted owners and moves from an exhausted tag to the next tag', async () => {
  const connector = createStackoverflowConnector({
    fetch: async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              question_id: 1,
              title: 'Question',
              creation_date: 1700000000,
              owner: { user_id: -1, display_name: 'Deleted' },
            },
          ],
          has_more: false,
          quota_remaining: 5,
        }),
      ),
  });
  const page = await connector.backfill(ctx, null);
  assertTransientPrivacy(page);
  expect(page.fragments).toEqual([]);
  expect(page.activities).toEqual([]);
  const empty = createStackoverflowConnector({
    fetch: async () => new Response('{"items":[],"has_more":false,"quota_remaining":5}'),
  });
  const next = await empty.backfill(ctx, StackoverflowCursor.parse(page.nextCursor));
  assertTransientPrivacy(next);
  expect(next.nextCursor).toMatchObject({ stream: 'questions', tag: 1, page: 1 });
});
