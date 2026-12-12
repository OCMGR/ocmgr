import { type ConnectorContext, GamificationSnapshot } from '@ocmgr/core';
import type { CircleConfig } from './config.js';
import { assertCommunity, identity, optionalId, optionalRow, type Row } from './parse.js';

/** Reads metadata already on member pages; never reward history or activity. */
export function memberGamification(
  ctx: ConnectorContext<CircleConfig>,
  member: Row,
): GamificationSnapshot | undefined {
  if (!Object.hasOwn(member, 'gamification_stats')) return undefined;
  assertCommunity(ctx, member.community_id);
  const memberId = optionalId(member.id);
  const userId = optionalId(member.user_id);
  if (!memberId || !userId) return undefined;
  const base = { externalId: identity(ctx, userId), observedAt: ctx.now() };
  if (member.gamification_stats === null) return { ...base, stats: null };
  const stats = optionalRow(member.gamification_stats);
  if (!stats) return undefined;
  if (optionalId(stats.community_member_id) !== memberId)
    throw new Error('Circle gamification belongs to a different community member');
  const parsed = GamificationSnapshot.safeParse({
    ...base,
    stats: {
      totalPoints: stats.total_points,
      currentLevel: stats.current_level ?? null,
      currentLevelName: stats.current_level_name ?? null,
      pointsToNextLevel: stats.points_to_next_level ?? null,
      levelProgress: stats.level_progress ?? null,
    },
  });
  return parsed.success ? parsed.data : undefined;
}
