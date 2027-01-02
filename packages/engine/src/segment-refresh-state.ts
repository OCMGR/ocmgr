import { z } from 'zod';

/** Scheduling metadata only: cursors/member ids are deliberately private. */
export const SegmentRefreshState = z.object({
  state: z
    .enum(['running', 'queued'])
    .optional()
    .describe(
      'Durable walk state: queued before its first committed page, running after it. Absent when idle or the pending time is unknown.',
    ),
  since: z.iso
    .datetime()
    .optional()
    .describe(
      'When this walk entered the durable backlog. Absent when idle or unknown for an older pending segment.',
    ),
  inProgress: z
    .boolean()
    .describe(
      'A full refresh is pending or has committed only some pages; membership counts may be partial.',
    ),
  queuedAt: z.iso
    .datetime()
    .nullable()
    .describe(
      'When the refresh entered the durable segment backlog, awaiting the worker sweep. Null when complete or unknown for an older pending segment; not a pg-boss acceptance receipt.',
    ),
  pagesDone: z
    .int()
    .nonnegative()
    .describe(
      'Pages committed in the current or most recent walk. Zero while waiting for its first page.',
    ),
});
export type SegmentRefreshState = z.infer<typeof SegmentRefreshState>;

export function segmentRefreshState(row: {
  evaluated_at?: Date | string | null;
  refresh_queued_at?: Date | string | null;
  refresh_pages_done?: number;
  definition: object;
  statuses: { filter?: unknown }[] | null;
}): SegmentRefreshState {
  const inProgress =
    row.refresh_queued_at != null ||
    (row.evaluated_at == null &&
      (Object.keys(row.definition ?? {}).length > 0 ||
        (row.statuses ?? []).some((s) => s.filter !== undefined)));
  return {
    ...(inProgress && row.refresh_queued_at != null
      ? {
          state: (row.refresh_pages_done ?? 0) > 0 ? ('running' as const) : ('queued' as const),
          since: new Date(row.refresh_queued_at).toISOString(),
        }
      : {}),
    inProgress,
    queuedAt:
      inProgress && row.refresh_queued_at != null
        ? new Date(row.refresh_queued_at).toISOString()
        : null,
    pagesDone: row.refresh_pages_done ?? 0,
  };
}
