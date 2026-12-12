import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { CircleConfig } from '../src/config.js';
import { memberGamification } from '../src/gamification.js';
import { createCircleConnector } from '../src/index.js';

const ctx: ConnectorContext<CircleConfig> = {
  connectionId: 'connection',
  ingestRunId: 'run',
  credentials: { token: 'test' },
  config: CircleConfig.parse({ communityId: '1', monthlyRequestBudget: 100 }),
  now: () => '2026-09-13T12:00:00.000Z',
};
const member = { id: 2, user_id: 30, community_id: 1 };
const stats = {
  community_member_id: 2,
  total_points: 100,
  current_level: 3,
  current_level_name: 'Contributor',
  points_to_next_level: 25,
  level_progress: 50,
};

describe('Circle current gamification metadata', () => {
  it('maps only documented current fields using the user identity and observation time', () => {
    expect(
      memberGamification(ctx, { ...member, gamification_stats: { ...stats, secret: 'discard' } }),
    ).toEqual({
      externalId: '1:user:30',
      observedAt: ctx.now(),
      stats: {
        totalPoints: 100,
        currentLevel: 3,
        currentLevelName: 'Contributor',
        pointsToNextLevel: 25,
        levelProgress: 50,
      },
    });
  });
  it('distinguishes omission, explicit unavailable, zero and optional nulls', () => {
    expect(memberGamification(ctx, member)).toBeUndefined();
    expect(memberGamification(ctx, { ...member, gamification_stats: null })?.stats).toBeNull();
    expect(
      memberGamification(ctx, {
        ...member,
        gamification_stats: {
          community_member_id: 2,
          total_points: 0,
        },
      })?.stats,
    ).toEqual({
      totalPoints: 0,
      currentLevel: null,
      currentLevelName: null,
      pointsToNextLevel: null,
      levelProgress: null,
    });
  });
  it('rejects another member or community and never invents an absent identity', () => {
    expect(() =>
      memberGamification(ctx, {
        ...member,
        gamification_stats: { ...stats, community_member_id: 3 },
      }),
    ).toThrow();
    expect(() =>
      memberGamification(ctx, { ...member, community_id: 9, gamification_stats: stats }),
    ).toThrow();
    expect(
      memberGamification(ctx, { id: 2, community_id: 1, gamification_stats: stats }),
    ).toBeUndefined();
  });
  it.each([
    { total_points: -1 },
    { total_points: '100' },
    { total_points: Number.MAX_SAFE_INTEGER + 1 },
    { total_points: Infinity },
    { current_level: 1.2 },
    { level_progress: 101 },
    { current_level_name: 'x'.repeat(201) },
  ])('omits malformed metadata without changing identity ingestion: %j', (invalid) => {
    expect(
      memberGamification(ctx, { ...member, gamification_stats: { ...stats, ...invalid } }),
    ).toBeUndefined();
  });
});

it('reuses paginated member responses without additional API calls or checkpointed stats', async () => {
  const calls: string[] = [];
  const responses = [
    { id: 1 },
    {
      records: [{ ...member, gamification_stats: stats }],
      page: 1,
      per_page: 100,
      has_next_page: true,
    },
    {
      records: [{ id: 3, user_id: 31, community_id: 1, gamification_stats: null }],
      page: 2,
      per_page: 100,
      has_next_page: false,
    },
  ];
  const connector = createCircleConnector({
    fetch: async (input) => {
      calls.push(String(input));
      return Response.json(responses.shift());
    },
  });
  let now = Date.parse(ctx.now());
  const context = {
    ...ctx,
    now: () => new Date(now).toISOString(),
    config: CircleConfig.parse({
      communityId: '1',
      monthlyRequestBudget: 100,
      posts: false,
      comments: false,
      events: false,
    }),
  };
  const community = await connector.backfill(context, null);
  if (!community.pieceStore) throw new Error('Community page did not return sync state');
  now += 2000;
  const first = await connector.backfill(
    { ...context, pieceStore: community.pieceStore },
    community.nextCursor,
  );
  if (!first.pieceStore) throw new Error('Member page did not return sync state');
  now += 2000;
  const second = await connector.backfill(
    { ...context, pieceStore: first.pieceStore },
    first.nextCursor,
  );
  expect(calls).toHaveLength(3);
  expect(first.gamification?.[0]?.stats?.totalPoints).toBe(100);
  expect(second.gamification?.[0]).toMatchObject({ externalId: '1:user:31', stats: null });
  expect(second.nextCursor).toBeNull();
  expect(first.activities).toEqual([]);
  expect(JSON.stringify(second.pieceStore)).not.toMatch(/totalPoints|total_points|Contributor/);
});
