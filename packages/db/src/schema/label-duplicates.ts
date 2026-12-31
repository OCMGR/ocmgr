import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgTable, uuid } from 'drizzle-orm/pg-core';
import { memberCustomValues, memberTags, segmentMembers, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

/**
 * The second of two equal labels on a merged member (ADR 0023).
 *
 * When both people had the same tag, segment or custom field, the member that
 * keeps its id keeps its own row, and the other person's row waits here for the
 * merge to be undone. It stands behind the row that is shown: when somebody
 * takes that label off, the foreign key takes this row with it, and a new value
 * for the field deletes it (`replaceCustomValues`). A member's readers never
 * look here.
 */
export const labelDuplicates = pgTable(
  'label_duplicates',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** The member that shows the other row now. Exactly one key is set. */
    memberId: uuid('member_id').notNull(),
    tagId: uuid('tag_id'),
    segmentId: uuid('segment_id'),
    fieldId: uuid('field_id'),
    /** The whole row, as it was on `from_member_id`. */
    label: jsonb('label').$type<Record<string, unknown>>().notNull(),
    /** Whose it is: the account that it was written about. */
    originIdentityId: uuid('origin_identity_id'),
    /** The member that it was on until the merge at `merged_at`. */
    fromMemberId: uuid('from_member_id').notNull(),
    mergedAt: timestamptz('merged_at').notNull(),
    /** The order in which the rows of a member show when the ones before them go. */
    rank: integer('rank').notNull(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'label_duplicates_tag_fk',
      columns: [t.workspaceId, t.memberId, t.tagId],
      foreignColumns: [memberTags.workspaceId, memberTags.memberId, memberTags.tagId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'label_duplicates_segment_fk',
      columns: [t.workspaceId, t.segmentId, t.memberId],
      foreignColumns: [
        segmentMembers.workspaceId,
        segmentMembers.segmentId,
        segmentMembers.memberId,
      ],
    }).onDelete('cascade'),
    foreignKey({
      name: 'label_duplicates_value_fk',
      columns: [t.workspaceId, t.memberId, t.fieldId],
      foreignColumns: [
        memberCustomValues.workspaceId,
        memberCustomValues.memberId,
        memberCustomValues.fieldId,
      ],
    }).onDelete('cascade'),
    index('label_duplicates_member_idx').on(t.workspaceId, t.memberId),
    check('label_duplicates_one_key', sql`num_nonnulls(tag_id, segment_id, field_id) = 1`),
  ],
);
