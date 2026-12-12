/** Compatibility response fields stay synchronous; the same log drives replay and dispatch. */
import { schema, type TenantTx } from '@ocmgr/db';
import { type InboundPrepare, recordInbound } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import type { CompatConnection } from './connection.js';
import { mapActivity, mapUser } from './map.js';
import { PROFILE_PROVIDER, type PushResult } from './push.js';
import { ApiActivitySchema, ApiUserSchema } from './schemas.js';

export async function loggedCompatPush(
  tx: TenantTx,
  connection: CompatConnection,
  body: unknown,
  kind: 'user' | 'activity',
  now: Date,
  apply: (observedAt: Date) => Promise<PushResult>,
) {
  // compatConnection holds the graph fence from the source trust check.
  const receipt = await recordInbound(tx, {
    connectionId: connection.id,
    raw: Buffer.from(JSON.stringify(body)),
    verified: true,
    adapter: `commonroom-${kind}`,
    now,
    // Equal user/activity JSON must not deduplicate across adapter kinds.
    headers: {},
    providerEventId:
      kind +
      ':' +
      (await import('node:crypto')).createHash('sha256').update(JSON.stringify(body)).digest('hex'),
  });
  const [row] = await tx
    .select()
    .from(schema.inboundEvents)
    .where(eq(schema.inboundEvents.id, receipt.inbound_event_id))
    .for('update');
  if (!row) throw new Error('Missing inbound receipt');
  /*
   * A repeated body shares the first one's receipt, but not its clock. "Add or
   * Edit User" sent A, then B, then A again is a person whose value is A now:
   * applied at the first receipt's time, the third body is an exact replay of
   * the first observation and is skipped, and B stays the latest value for
   * good. Applied now, a true retry still writes nothing — ingest skips a
   * single-valued field whose latest value is the same and a multi-valued one
   * it already holds — and a reversion lands as the newest observation.
   */
  const result = await apply(receipt.duplicate ? now : row.observedAt);
  // Repeated pushes preserve the original dispatch receipt rather than erasing it.
  if (!row.effects)
    await tx
      .update(schema.inboundEvents)
      .set({
        status: 'processed',
        processedAt: now,
        ingestRunId: result.ingestRunId,
        effects: {
          identityIds: result.identityCreated ? [result.identityId] : [],
          activityIds: result.activityCreated && result.activityId ? [result.activityId] : [],
          // The account the push was about, created or not, for erasure.
          touchedIdentityIds: [result.identityId],
        },
      })
      .where(eq(schema.inboundEvents.id, row.id));
  return { ...result, ...receipt };
}
export const compatInboundPrepare: InboundPrepare = async ({ row, connection, runId }) => {
  if (!row.verified || connection.config.connector !== 'commonroom-compat')
    throw new Error('Not a compatibility delivery');
  const compat: CompatConnection = {
    id: connection.id,
    sourceId: String(connection.config.sourceId),
    trusted: connection.config.trusted === true,
    storeText: connection.config.storeText === true,
    created: false,
  };
  const context = {
    connection: compat,
    ingestRunId: runId,
    observedAt: row.observedAt.toISOString(),
  };
  const body = row.rawPayload ? JSON.parse(row.rawPayload.toString('utf8')) : row.payload;
  const activity =
    row.adapter === 'commonroom-activity'
      ? mapActivity(ApiActivitySchema.parse(body), context)
      : undefined;
  const mapped =
    activity ??
    (row.adapter === 'commonroom-user' ? mapUser(ApiUserSchema.parse(body), context) : null);
  if (!mapped) throw new Error('Unknown compatibility delivery');
  const externalId = mapped.externalId;
  return {
    page: {
      fragments: mapped.fragments,
      activities: activity ? [activity.activity] : [],
      labels: mapped.held.map((h) => ({
        kind: h.namespace === 'tag' ? ('tag' as const) : ('custom' as const),
        externalId,
        key: h.key,
        ...(h.value !== null ? { value: h.value } : {}),
        ...(h.valueType !== undefined ? { valueType: h.valueType } : {}),
        ...(h.namespace === 'profile' ? { providedBy: PROFILE_PROVIDER } : {}),
      })),
    },
  };
};
