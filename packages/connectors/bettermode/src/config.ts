import { z } from 'zod';
export const BettermodeConfig = z
  .object({
    connector: z.literal('bettermode').optional(),
    networkId: z.string().min(1).max(200),
    region: z.enum(['us', 'eu']).default('us'),
    discoveryAfter: z.string().min(1).max(4096).optional(),
    pageSize: z.number().int().min(1).max(20).default(20),
    spaceIds: z
      .array(z.string().min(1))
      .max(100)
      .default([])
      .transform((v) => [...new Set(v)].sort()),
  })
  .strict();
export type BettermodeConfig = z.infer<typeof BettermodeConfig>;
const Task = z
  .object({
    stream: z.enum(['members', 'posts', 'replies', 'reactions']),
    after: z.string().min(1).nullable().default(null),
    postId: z.string().optional(),
    threadRootId: z.string().nullable().optional(),
    reaction: z.string().optional(),
    ancestors: z.array(z.string()).max(100).default([]),
    seenCursors: z.array(z.string()).max(20000).default([]),
  })
  .strict();
export type Task = z.infer<typeof Task>;
export const BettermodeCursor = z
  .object({ version: z.literal(1), scope: z.string(), tasks: z.array(Task).min(1).max(10000) })
  .strict();
export type BettermodeCursor = z.infer<typeof BettermodeCursor>;
export function scope(config: BettermodeConfig): string {
  return JSON.stringify([config.networkId, config.region, config.pageSize, config.spaceIds]);
}
