/**
 * Writing a pushed user or activity into the graph: one `ingest_runs` row, one
 * `ingest()` call, one blocking-key rebuild, one profile recompute — the exact
 * path a connector's backfill page takes.
 *
 * That sameness is the point. A pushed user is a connector page of one, so it
 * gets the same idempotency (`ingest` skips an observation it already holds and
 * an activity it has already seen), the same provenance (a real connection, a
 * real run, a real `observed_at`), and the same matching policy. Re-posting the
 * same body writes nothing new, which is what "Add or Edit User" means when the
 * caller is a Zapier zap that fires twice.
 */

import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import {
  applyLabelAssertions,
  erasedSourceIdentities,
  ingest,
  MemberErasedError,
  rebuildKeys,
  recomputeProfiles,
  startIngestRun,
  type ToneEvent,
} from '@ocmgr/engine';
import { and, eq } from 'drizzle-orm';
import type { CompatConnection } from './connection.js';
import type { HeldAttribute, MappedActivity, MappedUser } from './map.js';

const { activityEvents, identities, ingestRuns } = schema;

export interface PushResult {
  ingestRunId: string;
  memberId: string;
  identityId: string;
  identityCreated: boolean;
  observationsWritten: number;
  attributesWritten: number;
  activityId?: string;
  activityCreated?: boolean;
}

/**
 * A push's tags, custom fields and unmodellable profile attributes, written to
 * the label tables (ADR 0023).
 *
 * Upsert rather than append, because these are the caller's *current* opinion
 * and Common Room's own semantics for `customFields` are "update" — including
 * "omitting the value clears it". They land on the *member*, not the identity,
 * so a later merge keeps them and a re-push updates rather than duplicates.
 *
 * The `profile` namespace — `companyDomain`, `roleAtCompany`, `region`,
 * `rawLocation` — becomes custom fields carrying `provided_by:
 * 'commonroom-compat'`. ocmgr has no observation field for any of them,
 * and a custom field is what they are: a value the pushing system keeps about
 * this person. Marking the provenance is what stops them reading as fields
 * somebody in this workspace chose to define.
 */
async function writeAttributes(
  tx: TenantTx,
  externalId: string,
  identityId: string,
  held: readonly HeldAttribute[],
  now: Date,
): Promise<number> {
  if (held.length === 0) return 0;
  const result = await applyLabelAssertions(
    tx,
    compatLabels(externalId, held),
    new Map([[externalId, identityId]]),
    { actor: { type: 'api' }, now },
  );
  return result.tags + result.segments + result.customValues;
}

/** The live request and a replay must resolve the same field IDs and value shapes. */
export function compatLabels(externalId: string, held: readonly HeldAttribute[]) {
  return held.map((h) => ({
    kind: h.namespace === 'tag' ? ('tag' as const) : ('custom' as const),
    externalId,
    ...(h.namespace === 'custom' ? { commonRoomField: true as const } : {}),
    key: h.key,
    ...(h.value !== null ? { value: h.value } : {}),
    ...(h.items ? { items: h.items } : {}),
    ...(h.valueType !== undefined ? { valueType: h.valueType } : {}),
    ...(h.namespace === 'profile' ? { providedBy: PROFILE_PROVIDER } : {}),
  }));
}

/** What `provided_by` says for a field this compat layer invented. */
export const PROFILE_PROVIDER = 'commonroom-compat';

/**
 * A compatibility push is history for tag routing: Common Room's push API has
 * no field that says an activity is happening now, so it never opens the tag
 * gate for an event a tag predates. Usage counts a `push` run as movement
 * (ADR 0034).
 */
async function run(tx: TenantTx, connection: CompatConnection): Promise<string> {
  return startIngestRun(tx, connection.id, 'push');
}

/**
 * A push naming an erased source ID (ADR 0016's amendment).
 *
 * `ingest` drops the facts and touches no identity. A 500 would make a Zap or
 * script retry, so this single-person push gets the dated `CONFLICT` an
 * explicit member write gets, and the transaction (receipt included) rolls back.
 */
async function refuseErased(tx: TenantTx, connectionId: string, externalId: string) {
  const erased = (await erasedSourceIdentities(tx, connectionId, [externalId])).get(externalId);
  if (erased) throw new MemberErasedError(erased.memberId, erased.erasedAt);
}

export async function pushUser(
  tx: TenantTx,
  connection: CompatConnection,
  mapped: MappedUser,
  now: Date,
): Promise<PushResult> {
  // The run insert takes a connection FK lock: fence before it, not at ingest.
  await lockWorkspace(tx);
  const ingestRunId = await run(tx, connection);
  const result = await ingest(tx, {
    connectionId: connection.id,
    ingestRunId,
    fragments: mapped.fragments.map((f) => ({ ...f, ingestRunId })),
    activities: [],
    // A body that only sets a tag or a custom field names the account too.
    identityExternalIds: [mapped.externalId],
  });
  const identityId = result.touchedIdentityIds[0];
  if (identityId === undefined) {
    await refuseErased(tx, connection.id, mapped.externalId);
    throw new Error('the pushed user produced no identity');
  }
  await rebuildKeys(tx, [identityId]);
  const [identity] = await tx
    .select({ memberId: identities.memberId })
    .from(identities)
    .where(eq(identities.id, identityId))
    .limit(1);
  const memberId = identity?.memberId;
  if (memberId === undefined) throw new Error('the pushed user vanished during ingest');
  // After the identity has a member: labels hang off the member (ADR 0023).
  const attributesWritten = await writeAttributes(
    tx,
    mapped.externalId,
    identityId,
    mapped.held,
    now,
  );
  await recomputeProfiles(tx, [memberId]);
  await tx
    .update(ingestRuns)
    .set({
      status: 'succeeded',
      finishedAt: now,
      counts: {
        fragments: mapped.fragments.length,
        observations: result.observations,
        attributes: attributesWritten,
      },
    })
    .where(eq(ingestRuns.id, ingestRunId));
  return {
    ingestRunId,
    memberId,
    identityId,
    identityCreated: result.identitiesCreated > 0,
    observationsWritten: result.observations,
    attributesWritten,
  };
}

export async function pushActivity(
  tx: TenantTx,
  connection: CompatConnection,
  mapped: MappedActivity,
  now: Date,
  onToneEvents?: (events: ToneEvent[]) => void,
): Promise<PushResult> {
  await lockWorkspace(tx);
  const ingestRunId = await run(tx, connection);
  const result = await ingest(tx, {
    connectionId: connection.id,
    ingestRunId,
    fragments: mapped.fragments.map((f) => ({ ...f, ingestRunId })),
    activities: [{ ...mapped.activity, ingestRunId }],
    // The body names the account even when its activity ID is already stored.
    identityExternalIds: [mapped.externalId],
    ...(onToneEvents ? { onToneEvents } : {}),
  });
  const identityId = result.touchedIdentityIds[0];
  if (identityId === undefined) {
    await refuseErased(tx, connection.id, mapped.activity.identityExternalId);
    throw new Error('the pushed activity produced no identity');
  }
  await rebuildKeys(tx, [identityId]);
  const [identity] = await tx
    .select({ memberId: identities.memberId })
    .from(identities)
    .where(eq(identities.id, identityId))
    .limit(1);
  const memberId = identity?.memberId;
  if (memberId === undefined) throw new Error('the pushed activity vanished during ingest');
  const attributesWritten = await writeAttributes(
    tx,
    mapped.activity.identityExternalId,
    identityId,
    mapped.held,
    now,
  );
  await recomputeProfiles(tx, [memberId]);
  // The row is there whether this call inserted it or a previous one did:
  // "Add or Edit Activity" is answered with the same id both times.
  const [event] = await tx
    .select({ id: activityEvents.id })
    .from(activityEvents)
    .where(
      and(
        eq(activityEvents.connectionId, connection.id),
        eq(activityEvents.externalId, mapped.activity.externalId),
      ),
    )
    .limit(1);
  await tx
    .update(ingestRuns)
    .set({
      status: 'succeeded',
      finishedAt: now,
      counts: {
        fragments: mapped.fragments.length,
        observations: result.observations,
        activities: result.activityEvents,
        attributes: attributesWritten,
      },
    })
    .where(eq(ingestRuns.id, ingestRunId));
  return {
    ingestRunId,
    memberId,
    identityId,
    identityCreated: result.identitiesCreated > 0,
    observationsWritten: result.observations,
    attributesWritten,
    ...(event !== undefined ? { activityId: event.id } : {}),
    activityCreated: result.activityEvents > 0,
  };
}
