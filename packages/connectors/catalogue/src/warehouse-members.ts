import { z } from 'zod';

/** Keep the settings form, catalogue validation and event selection in step. */
export function isMemberWarehouse(mapping: string) {
  return ['bigquery', 'postgres', 'snowflake', 's3'].includes(mapping);
}

export const WarehouseMemberConfig = z.strictObject({
  mark_merges: z
    .boolean()
    .optional()
    .describe(
      'Write a merged flag for retired member IDs. SQL tables require a nullable Boolean merged column. Verify and backfill after enabling.',
    ),
});
