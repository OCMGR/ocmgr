import { foreignKey, index, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { activityEvents, tags, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

/** Thread labels are metadata, never observations or message content. */
export const activityTags = pgTable(
  'activity_tags',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    activityEventId: uuid('activity_event_id').notNull(),
    tagId: uuid('tag_id').notNull(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    removedAt: timestamptz('removed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.activityEventId, t.tagId] }),
    foreignKey({
      columns: [t.workspaceId, t.activityEventId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
    foreignKey({ columns: [t.workspaceId, t.tagId], foreignColumns: [tags.workspaceId, tags.id] }),
    index('activity_tags_workspace_tag_idx').on(t.workspaceId, t.tagId),
    tenantPolicy(),
  ],
);
