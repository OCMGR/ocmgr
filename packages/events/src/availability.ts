/**
 * When automatic delivery starts, per workspace.
 *
 * The boundary is compared with `created_at` — when a row was *recorded* —
 * never with `occurred_at`. The backlog this exists to hold back is the one
 * recorded while nothing was delivering; an `activity.created` recorded today
 * by a connection added today carries the source's timestamp in `occurred_at`,
 * which may be years old, and is news rather than history. Comparing
 * `occurred_at` would label every such row "recorded before delivery was
 * switched on", which is not true of it, and would hold back every activity a
 * workspace created after delivery was switched on ever ingests.
 *
 * `occurred_at` stays what explicit recovery filters on
 * (`ocmgr events publish --since`), because that is the question a person asks
 * of history: "from the 13th onwards".
 */
import { displayInstant, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { ORGANISATION_IDENTITY_KEYS, ORGANISATION_IDENTITY_TOPICS } from './catalogue.js';
import type { EventsClient } from './outpost.js';
import { lockPublicationBodies } from './publication-locks.js';

const { workspaceSettings, outboundPublications, outboundEvents, workspaces } = schema;
export const UNPUBLISHED_REASON = 'recorded before delivery was switched on';
/** Rows relabelled per workspace per sweep. */
export const UNPUBLISHED_BATCH = 1000;

export async function eventsDeliverySince(tx: TenantTx): Promise<Date | null> {
  const since = await eventsDeliverySinceIso(tx);
  return since === null ? null : new Date(since);
}

export async function eventsDeliverySinceIso(tx: TenantTx): Promise<string | null> {
  const [row] = await tx
    .select({ since: displayInstant(workspaceSettings.eventsDeliverySince) })
    .from(workspaceSettings)
    .limit(1);
  return row?.since ?? null;
}

/** Read only the instance availability timestamp through the restricted sweeper. */
export async function instanceEventsDeliverySince(db: TenantDb): Promise<string | undefined> {
  const [first] = await db.sweeper((tx) =>
    tx
      .select({
        since: sql<string | null>`coalesce(
        (select available_since from ops.events_delivery_state where singleton),
        min(${workspaceSettings.eventsDeliverySince}))::text`,
      })
      .from(workspaceSettings),
  );
  return first?.since ?? undefined;
}

/**
 * Register the first successful probe in the database, shared by sweep and
 * explicit recovery. The invoker trigger chooses the database timestamp (or
 * the earliest pre-upgrade workspace boundary); the caller cannot supply it.
 * A separate SELECT after the insert sees a concurrent winner's committed row.
 */
export async function ensureInstanceEventsDeliverySince(db: TenantDb): Promise<string> {
  return db.sweeper(async (tx) => {
    const read = async () =>
      (
        await tx.execute<{ since: string }>(
          sql`select available_since::text as since from ops.events_delivery_state where singleton`,
        )
      ).rows[0]?.since;
    const existing = await read();
    if (existing !== undefined) return existing;
    await tx.execute(sql`insert into ops.events_delivery_state (singleton)
      values (true) on conflict (singleton) do nothing`);
    const since = await read();
    if (since === undefined) throw new Error('delivery availability registration returned no row');
    return since;
  });
}

/**
 * Record this workspace's boundary, once. Only call after a configured client
 * answered successfully; concurrent callers keep the first value (and the
 * trigger from migration 0125 refuses any later change).
 *
 * `availableSince` is when delivery became available on this instance — the
 * durable instance registration (seeded from earlier workspace boundaries on
 * upgrade). The value stored is:
 *
 * - the workspace's own creation time, when it has already published events.
 *   Pending rows in a workspace that already delivers are its in-flight tail
 *   and retries, not a backlog. Relabelling them would drop live events and
 *   automatic retries.
 * - otherwise the later of the workspace's creation and `availableSince`. A
 *   workspace created after delivery was switched on therefore starts at its
 *   own creation, so nothing it records between being created and the next
 *   sweep is mistaken for history.
 */
export async function recordEventsDeliverySince(
  tx: TenantTx,
  availableSince?: Date | string,
): Promise<void> {
  const since = initialDeliveryBoundary(availableSince);
  await tx
    .insert(workspaceSettings)
    .values({ eventsDeliverySince: since })
    .onConflictDoUpdate({
      target: workspaceSettings.workspaceId,
      set: { eventsDeliverySince: since },
      setWhere: isNull(workspaceSettings.eventsDeliverySince),
    });
}

// The first dry run can project this same value without registering delivery.
function initialDeliveryBoundary(availableSince?: Date | string) {
  const available =
    availableSince === undefined
      ? sql`now()`
      : sql`${typeof availableSince === 'string' ? availableSince : availableSince.toISOString()}::timestamptz`;
  const created = sql`(select ${workspaces.createdAt} from ${workspaces} limit 1)`;
  return sql`case
    when exists (select 1 from ${outboundPublications} where ${outboundPublications.publishedAt} is not null)
      then ${created}
    else greatest(${created}, ${available}) end`;
}

/** Bounded, idempotent relabelling; never deletes history or spends an attempt. */
export async function markBeforeDeliveryUnpublished(
  tx: TenantTx,
  limit = UNPUBLISHED_BATCH,
): Promise<number> {
  const since = await eventsDeliverySince(tx);
  if (since === null) return 0;
  const eligible = and(
    isNull(outboundPublications.publishedAt),
    isNull(outboundPublications.unpublishedAt),
    eq(outboundPublications.status, 'pending'),
    // Against the stored column, in SQL, as `automaticDeliveryEligible` and the
    // sweeper's probe compare: a boundary written by `now()` has microseconds a
    // JS Date drops. Comparing through JS would leave a row in that
    // sub-millisecond neither eligible nor relabelled, pending for ever.
    sql`${outboundPublications.createdAt} < (select events_delivery_since from workspace_settings
      where workspace_id = ${outboundPublications.workspaceId})`,
  );
  const candidates = await tx
    .select({ id: outboundPublications.id })
    .from(outboundPublications)
    .where(eligible)
    .orderBy(asc(outboundPublications.createdAt), asc(outboundPublications.id))
    .limit(limit);
  const ids = candidates.map((row) => row.id);
  if (!ids.length) return 0;
  await lockPublicationBodies(tx, ids);
  const rows = await tx
    .update(outboundPublications)
    .set({
      unpublishedAt: sql`now()`,
      lastError: UNPUBLISHED_REASON,
      publishJobId: null,
      publishClaimedAt: null,
    })
    .where(and(eligible, sql`${outboundPublications.id} = any(${sql.param(ids)}::uuid[])`))
    .returning({ id: outboundPublications.id });
  return rows.length;
}

/**
 * A probe precedes all writes. Visits only the workspaces with something to do
 * — no boundary yet, or pending rows recorded before it — which the restricted
 * sweeper can see without reading a payload (migration 0125), so a steady-state
 * sweep opens no tenant transaction at all. Returns whether a workspace filled
 * its relabelling batch, so the sweep re-arms itself.
 */
export async function prepareEventsDelivery(
  db: TenantDb,
  client: EventsClient,
  now?: () => Date,
): Promise<boolean> {
  if (!(await client.health()).ok) return false;
  // The injected clock is a test seam. Production always registers once in the
  // database before opening any tenant transaction, including on an empty instance.
  const availableSince =
    now === undefined
      ? await ensureInstanceEventsDeliverySince(db)
      : ((await instanceEventsDeliverySince(db)) ?? now());
  let after: string | undefined;
  let more = false;
  for (;;) {
    const page = await db.sweeper((tx) =>
      tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .leftJoin(workspaceSettings, eq(workspaceSettings.workspaceId, workspaces.id))
        .where(
          and(
            after === undefined ? undefined : gt(workspaces.id, after),
            // Keep an ordered scalar probe: EXISTS let the planner guess
            // "many matches" and seq-scan 1.68M rows after the boundary (g1).
            // Match delivery_pending_idx exactly, excluding failed rows but
            // retaining stopped/claimed pending rows for relabelling. Bound
            // the index range too, so later rows need not be read at all.
            // No match yields NULL; the unchanged NULL-boundary arm still
            // discovers workspaces that have no pending rows.
            sql`(${workspaceSettings.eventsDeliverySince} is null or (
              select ${outboundPublications.createdAt} from ${outboundPublications}
              where ${outboundPublications.workspaceId} = ${workspaces.id}
                and ${outboundPublications.publishedAt} is null
                and ${outboundPublications.unpublishedAt} is null
                and ${outboundPublications.status} = 'pending'
                and ${outboundPublications.createdAt} < ${workspaceSettings.eventsDeliverySince}
              order by ${outboundPublications.createdAt}
              limit 1) < ${workspaceSettings.eventsDeliverySince})`,
          ),
        )
        .orderBy(asc(workspaces.id))
        .limit(100),
    );
    for (const { id } of page) {
      const marked = await db.tenant(id, async (tx) => {
        await recordEventsDeliverySince(tx, availableSince);
        return markBeforeDeliveryUnpublished(tx);
      });
      if (marked >= UNPUBLISHED_BATCH) more = true;
    }
    if (page.length < 100) break;
    after = page.at(-1)?.id;
  }
  return more;
}

/** Fail closed until availability has been recorded; rechecked under the event row lock. */
export function automaticDeliveryEligible(
  tx?: TenantTx,
  mode: 'range' | 'drain' = 'range',
  previewSince?: string,
) {
  // Within one tenant, bind the workspace so PostgreSQL reads the boundary
  // once per statement, even when many pre-delivery rows precede a page.
  // The cross-workspace sweep needs each publication's own boundary.
  const workspace = tx ? sql`${tx.workspaceId}::uuid` : outboundPublications.workspaceId;
  const stored = sql`(select events_delivery_since from workspace_settings where workspace_id = ${workspace})`;
  const boundary =
    previewSince === undefined
      ? stored
      : sql`coalesce(${stored}, ${initialDeliveryBoundary(previewSince)})`;
  const eligible = sql`${outboundPublications.createdAt} >= ${boundary}`;
  // For a drain this is a residual eligibility check. A direct time range
  // favours the broader pending index and walks stopped and owned history.
  return sql`${outboundPublications.unpublishedAt} is null and
    ${mode === 'drain' ? sql`(${eligible}) is true` : eligible}`;
}

/**
 * `events retry` asks the delivery service to deliver again an event it
 * already has. A row with no `published_at` was never accepted by it, so there
 * is nothing to retry — and the service's own "not found" would not say what
 * to do instead. Refused here, naming the call that does send it: the explicit
 * replay for history marked `unpublished`, and `events publish --id` for a
 * pending or failed row whose publication has not succeeded yet.
 */
export class UnpublishedEventRetryError extends Error {
  readonly hint: string;
  constructor(
    readonly eventId: string,
    occurredAt: Date | string,
    readonly reason: 'history' | 'not_published' = 'history',
  ) {
    const base = eventId.replace(/\.commonroom$/, '');
    super(
      reason === 'history'
        ? `event ${eventId} was ${UNPUBLISHED_REASON} and has never been published, so there is no delivery to retry`
        : `event ${eventId} has not been published to the delivery service yet, so there is no delivery to retry`,
    );
    this.name = 'UnpublishedEventRetryError';
    this.hint =
      reason === 'history'
        ? `Send recorded history explicitly: \`ocmgr events publish --since ${typeof occurredAt === 'string' ? occurredAt : occurredAt.toISOString()} --dry-run --json\`, then without --dry-run (REST POST /v1/events/publish with "since"; admin).`
        : `Publish it first with publish_events and \`event_id: "${base}"\` (CLI: \`ocmgr events publish --id ${base} --json\`), as an admin, then retry a destination's delivery if it still failed.`;
  }
}

/**
 * A retry of an event an erasure has since redacted (ADR 0016).
 *
 * Our row was tombstoned, but the delivery service still holds the body it was
 * sent — its API has no way to delete one (https://ocmgr.com/docs/events/operations, "Erasure and
 * retention") — and a retry delivers *that* body again: a fresh copy of the
 * erased person's data at a subscriber, after the erasure that was owed to
 * them. Refused as `CONFLICT`, the code the error table gives an erased member:
 * retrying will never help.
 */
export class ErasedEventRetryError extends Error {
  readonly hint =
    'The delivery service retries its stored body. Use the current event log for the cleaned snapshot and reconcile any earlier copy with the recipient.';
  constructor(
    readonly eventId: string,
    readonly redactedAt: Date | null,
  ) {
    super(
      redactedAt
        ? `event ${eventId} was redacted by an erasure on ${redactedAt.toISOString()}, so its delivery cannot be retried`
        : `the delivery service may hold a pre-erasure body for event ${eventId}, so its delivery cannot be retried`,
    );
    this.name = 'ErasedEventRetryError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Refuse a delivery retry of an event the delivery service was never given. */
export async function assertEventRetryable(tx: TenantTx, eventId: string): Promise<void> {
  // `<id>.commonroom` is the same row's compat dialect at the delivery service.
  const id = eventId.replace(/\.commonroom$/, '');
  if (!UUID.test(id)) return;
  // Lock the body, then read state in a fresh snapshot after any erasure wait.
  await tx.execute(sql`select id from outbound_events where id = ${id} for share`);
  const [row] = await tx
    .select({
      occurredAt: displayInstant(outboundPublications.occurredAt),
      publishedAt: outboundPublications.publishedAt,
      unpublishedAt: outboundPublications.unpublishedAt,
      redactedAt: outboundEvents.redactedAt,
      changed: outboundPublications.deliveryBodyChanged,
      // Retained rows without a tracked first-attempt body can carry either
      // partial erasure form; both must prevent redelivery.
      possiblyCleaned: sql<boolean>`(
        (${outboundEvents.topic} = any(${sql.param([...ORGANISATION_IDENTITY_TOPICS])}::text[])
          and not (${outboundEvents.payload} ?| ${sql.param([...ORGANISATION_IDENTITY_KEYS])}::text[]))
        or (${outboundEvents.topic} = 'activity.created'
          and ${outboundEvents.payload}->>'ref' ~ '(^erased:[0-9a-f]{64}$|/t/-/[0-9]+|/questions/[0-9]+([?#]|$))')
      )`,
    })
    .from(outboundEvents)
    .innerJoin(
      outboundPublications,
      and(
        eq(outboundEvents.id, outboundPublications.id),
        eq(outboundEvents.workspaceId, outboundPublications.workspaceId),
      ),
    )
    .where(eq(outboundPublications.id, id))
    .limit(1);
  if (row === undefined) return;
  // Checked before `published_at`: a retry redelivers the copy the delivery
  // service kept, which is the payload as it was *before* the erasure.
  if (row.redactedAt !== null) throw new ErasedEventRetryError(eventId, row.redactedAt);
  if (row.changed === true) throw new ErasedEventRetryError(eventId, null);
  if (row.publishedAt && row.changed === null && row.possiblyCleaned) {
    const erasure = await tx
      .select({ id: schema.auditEvents.id })
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.action, 'member.redacted'))
      .limit(1);
    if (erasure.length) throw new ErasedEventRetryError(eventId, null);
  }
  if (row.publishedAt !== null) return;
  throw new UnpublishedEventRetryError(
    eventId,
    row.occurredAt,
    row.unpublishedAt !== null ? 'history' : 'not_published',
  );
}
