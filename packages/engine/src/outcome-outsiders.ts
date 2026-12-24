import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isOutsideCommunitySql,
} from './team-state.js';

/**
 * Name the team members and bots among people entering a segment, before their
 * events are recorded. `capture_outcome_events` enrols from those events, and
 * who is team depends on email trust, which only the engine reads. A profile
 * merged away in the same pass is named too: its accounts and tags have moved,
 * so it no longer reads as team.
 */
export async function skipOutcomeOutsiders(
  tx: TenantTx,
  entered: readonly { segmentId: string; memberId: string }[],
): Promise<void> {
  if (!entered.length) return;
  const segments = JSON.stringify([...new Set(entered.map((e) => e.segmentId))]);
  const { rows } = await tx.execute<{ segment: string }>(sql`
    select distinct definition->>'startSegment' segment from outcome_plans
    where workspace_id=${tx.workspaceId} and state='active' and definition->>'start'='segment'
      and definition->>'startSegment' in (select jsonb_array_elements_text(${segments}::jsonb))`);
  if (!rows.length) return;
  const watched = new Set(rows.map((r) => r.segment));
  const members = [
    ...new Set(entered.filter((e) => watched.has(e.segmentId)).map((e) => e.memberId)),
  ];
  const settings = await getWorkspaceSettings(tx);
  // A filter edit can move the whole community, where the set form is far cheaper.
  const outside = members.length > 500 ? isOutsideCommunitySetSql : isOutsideCommunitySql;
  await tx.execute(sql`select set_config('app.outcome_outsiders',coalesce((
    select string_agg(m.id::text,',') from members m
    where m.id in (select jsonb_array_elements_text(${JSON.stringify(members)}::jsonb)::uuid)
      and (m.status = 'tombstone' or ${outside(settings, sql`m.id`)})),''),true)`);
}
