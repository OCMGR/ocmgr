import { z } from 'zod';

/** A bounded explanation of a membership move, never source message text. */
export const SegmentChange = z.object({
  summary: z.string(),
  field: z.string().optional(),
  from: z.union([z.string(), z.number(), z.null()]).optional(),
  to: z.union([z.string(), z.number(), z.null()]).optional(),
  cause: z
    .enum(['link', 'split', 'unmerge', 'activity', 'tag', 'filter_edit', 'explicit', 'time'])
    .optional(),
  note: z.string().optional(),
});
export type SegmentChange = z.infer<typeof SegmentChange>;
