import { z } from 'zod';

/** Current provider totals, never inferred reward or level-change history. */
export const GamificationStats = z.strictObject({
  totalPoints: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  currentLevel: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  currentLevelName: z.string().max(200).nullable(),
  pointsToNextLevel: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  levelProgress: z.number().int().min(0).max(100).nullable(),
});
export type GamificationStats = z.infer<typeof GamificationStats>;
export const GamificationSnapshot = z.strictObject({
  externalId: z.string().min(1).max(512),
  /** Time the provider response was observed, not when points were earned. */
  observedAt: z.iso.datetime({ offset: true }),
  /** Null is explicitly unavailable; absence means this page makes no assertion. */
  stats: GamificationStats.nullable(),
});
export type GamificationSnapshot = z.infer<typeof GamificationSnapshot>;
export const GamificationView = GamificationSnapshot.omit({ externalId: true });
export type GamificationView = z.infer<typeof GamificationView>;
