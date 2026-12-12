/**
 * The activity-type registry, seeded with the ids Common Room's
 * `GET /activityTypes` returns for an API signal source.
 *
 * A pushing integration sends `activityType: "started_training"` and expects it
 * to be a known word, so the seed list has to be theirs rather than ours. What
 * it deliberately is *not* is a closed set: rooms define their own signal types,
 * and refusing a type this list has never heard of would turn a working Zapier
 * zap into a 400 on the day of the migration. So an id that looks like an id is
 * accepted and becomes the event's type verbatim.
 *
 * `GET /activityTypes` then answers with the seed *plus* every type this
 * workspace has actually received, which is the more useful answer anyway: it
 * tells a caller what is really in their graph, not what a vendor's catalogue
 * once said.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { type ActivityType, SEEDED_ACTIVITY_TYPES } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';

export { type ActivityType, SEEDED_ACTIVITY_TYPES };

const SEEDED = new Map(SEEDED_ACTIVITY_TYPES.map((t) => [t.id, t]));

/** What a type id may look like. Anything else is a mistake worth reporting. */
export const ACTIVITY_TYPE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isActivityTypeId(value: string): boolean {
  return ACTIVITY_TYPE_RE.test(value);
}

/** `started_training` → `Started training`, for a type nobody has named. */
export function displayNameFor(id: string): string {
  const seeded = SEEDED.get(id);
  if (seeded !== undefined) return seeded.displayName;
  const words = id.replaceAll(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The seed, plus every type this workspace has actually recorded. */
export async function activityTypes(tx: TenantTx): Promise<ActivityType[]> {
  const rows = await tx
    .selectDistinct({ type: schema.activityEvents.type })
    .from(schema.activityEvents)
    .orderBy(sql`1`);
  const byId = new Map(SEEDED);
  for (const r of rows) {
    if (!byId.has(r.type)) byId.set(r.type, { id: r.type, displayName: displayNameFor(r.type) });
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
