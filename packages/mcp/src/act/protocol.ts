import { z } from 'zod';
import { ExploreInput, ExploreOutput, ExploreStats } from '../explore/protocol.js';

export const ActInput = ExploreInput.extend({
  run_id: z.uuid().optional(),
  dry_run: z.boolean().optional(),
  plan_hash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export const ActPlanEntry = z.object({
  ordinal: z.int().positive(),
  server: z.string(),
  tool: z.string(),
  references: z.array(
    z.object({
      memberRef: z.string(),
      memberLabel: z.string(),
      field: z.string(),
      path: z.string().optional(),
      position: z.object({ start: z.int(), end: z.int() }).optional(),
      token: z.string().optional(),
    }),
  ),
  wouldResolve: z.boolean(),
  refusal: z.string().optional(),
});
export const ActOutput = ExploreOutput.extend({
  stats: ExploreStats.extend({
    gatewayCalls: z.int().nonnegative(),
    membersResolved: z.int().nonnegative(),
  }),
  plan: z.array(ActPlanEntry).optional(),
  plan_hash: z.string().optional(),
});
