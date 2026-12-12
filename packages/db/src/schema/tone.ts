import { sql } from 'drizzle-orm';
import {
  check,
  doublePrecision,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { activityEvents, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

export const activityTone = pgTable(
  'activity_tone',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    activityEventId: uuid('activity_event_id').notNull(),
    threadRef: text('thread_ref'),
    label: text('label'),
    probability: doublePrecision('probability'),
    confidence: doublePrecision('confidence'),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    requestedModel: text('requested_model').notNull(),
    textHash: text('text_hash'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    primaryKey({ columns: [t.activityEventId] }),
    foreignKey({
      columns: [t.workspaceId, t.activityEventId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
    index('activity_tone_thread_idx').on(t.workspaceId, t.threadRef),
    tenantPolicy(),
    check('activity_tone_label', sql`label in ('positive','neutral','negative','mixed')`),
    check('activity_tone_probability', sql`probability >= 0 and probability <= 1`),
    check('activity_tone_confidence', sql`confidence >= 0 and confidence <= 1`),
    check('activity_tone_provider', sql`provider in ('jev','fake')`),
    check(
      'activity_tone_erasure',
      sql`(redacted_at is null and label is not null and probability is not null and confidence is not null and text_hash is not null) or (redacted_at is not null and label is null and probability is null and confidence is null and text_hash is null)`,
    ),
  ],
);
