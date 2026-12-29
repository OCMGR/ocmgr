/** Authoritative publication state; initialized on event insertion and retained with the ledger. */
import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  pgTable,
  pgView,
  primaryKey,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { outboundEvents } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

export const outboundPublications = pgTable(
  'outbound_publications',
  {
    workspaceId: workspaceIdColumn(),
    id: uuid('id').notNull(),
    // Immutable routing/order metadata, copied by the event INSERT trigger. No payload.
    topic: text('topic').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    occurredAt: timestamptz('occurred_at').notNull(),
    attempts: integer('attempts').notNull().default(0),
    publishJobId: uuid('publish_job_id'),
    publishClaimedAt: timestamptz('publish_claimed_at'),
    publishedAt: timestamptz('published_at'),
    unpublishedAt: timestamptz('unpublished_at'),
    publishStoppedAt: timestamptz('publish_stopped_at'),
    lastError: text('last_error'),
    deliveryBodyChanged: boolean('delivery_body_changed'),
    status: text('status').generatedAlwaysAs(sql`case
    when published_at is not null then 'published'
    when unpublished_at is not null then 'unpublished'
    when last_error is not null and attempts > 0 then 'failed'
    else 'pending' end`),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    foreignKey({
      columns: [t.workspaceId, t.id],
      foreignColumns: [outboundEvents.workspaceId, outboundEvents.id],
    }),
    index('outbound_publications_pending_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`published_at is null and unpublished_at is null`),
    // Delivery-boundary discovery must not walk permanent failures, which the
    // broader pending index retains for retry/recovery readers.
    index('outbound_publications_delivery_pending_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`status = 'pending' and published_at is null and unpublished_at is null`),
    index('outbound_publications_unpublished_idx')
      .on(t.workspaceId)
      .where(sql`published_at is null and unpublished_at is not null`),
    index('outbound_publications_claimable_idx')
      .on(t.workspaceId, t.createdAt, t.id)
      .where(sql`published_at is null and unpublished_at is null and publish_stopped_at is null
      and publish_job_id is null and attempts < 9
      and (attempts = 0 or publish_claimed_at is not null)`),
    // Events published long after they were recorded, by when that happened: a
    // disable must hold the ones the delivery service had not attempted yet.
    index('outbound_publications_late_idx')
      .on(t.workspaceId, t.publishedAt)
      .where(sql`published_at - created_at > interval '15 minutes'`),
    index('outbound_publications_publish_owner_idx')
      .on(t.workspaceId, t.publishJobId, t.id)
      .where(sql`publish_job_id is not null and published_at is null
      and unpublished_at is null and publish_stopped_at is null`),
    tenantPolicy(),
  ],
).enableRLS();

/** Override legacy columns retained for old workers until the next contract release. */
export const publicationStateColumns = {
  attempts: outboundPublications.attempts,
  publishJobId: outboundPublications.publishJobId,
  publishClaimedAt: outboundPublications.publishClaimedAt,
  publishedAt: outboundPublications.publishedAt,
  unpublishedAt: outboundPublications.unpublishedAt,
  publishStoppedAt: outboundPublications.publishStoppedAt,
  lastError: outboundPublications.lastError,
  deliveryBodyChanged: outboundPublications.deliveryBodyChanged,
  status: outboundPublications.status,
};

// An invoker view keeps RLS on BOTH tables and presents the existing event shape.
export const outboundEventRead = pgView('outbound_event_read')
  .with({ securityInvoker: true })
  .as((qb) =>
    qb
      .select({ ...getTableColumns(outboundEvents), ...publicationStateColumns })
      .from(outboundEvents)
      .innerJoin(
        outboundPublications,
        and(
          eq(outboundPublications.workspaceId, outboundEvents.workspaceId),
          eq(outboundPublications.id, outboundEvents.id),
        ),
      ),
  );
