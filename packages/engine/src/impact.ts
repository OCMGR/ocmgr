import { IMPACT_SOURCE_WEIGHTS, IMPACT_WEIGHTS } from '@ocmgr/core';
import { type SQL, sql } from 'drizzle-orm';
import { activityWindow } from './activity-window.js';
/**
 * Metadata only. Unknown event types contribute nothing; no payload inspection.
 * Reads `ae` (the activity row) and `ai` (its identity, for the source kind a
 * type like `post_created` depends on), so every caller joins both.
 */
export function impactWeight(): SQL {
  const bySource = Object.entries(IMPACT_SOURCE_WEIGHTS).flatMap(([source, types]) =>
    Object.entries(types ?? {}).map(
      ([type, value]) =>
        sql`when ai.source_kind = ${source} and ae.type = ${type} then ${value}::int`,
    ),
  );
  const byType = Object.entries(IMPACT_WEIGHTS).map(
    ([type, value]) => sql`when ae.type = ${type} then ${value}::int`,
  );
  return sql`case ${sql.join([...bySource, ...byType], sql` `)} else 0 end`;
}
// The same activity alias is used by the scalar score and both list sorts.
export const impactWindow = activityWindow(sql`interval '90 days'`).includes(sql`ae.occurred_at`);

export function memberImpact(memberId: SQL): SQL {
  return sql`(select coalesce(sum(${impactWeight()}), 0) from activity_events ae join identities ai on ai.id = ae.identity_id where ai.member_id = ${memberId} and ${impactWindow})`;
}
