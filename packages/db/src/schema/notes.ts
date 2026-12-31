import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { members, organisations, segments, workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';
/** Human/integration-authored notes; never identity-matching evidence. */
export const notes = pgTable(
  'notes',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id'),
    segmentId: uuid('segment_id'),
    /**
     * A note about an organisation (ADR 0036, decision 7): the account team's
     * own writing about a company, on the organisation page. A derived
     * organisation that has a note is kept at zero rather than dissolved by
     * the rebuild, exactly as a tagged one is.
     */
    organisationId: uuid('organisation_id'),
    body: text('body'),
    mentionUserIds: text('mention_user_ids').array().notNull().default(sql`'{}'::text[]`),
    notifiedUserIds: text('notified_user_ids').array().notNull().default(sql`'{}'::text[]`),
    requestId: text('request_id').notNull(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: writeStamp('created_at'),
    redactedAt: timestamptz('redacted_at'),
    editedAt: timestamptz('edited_at'),
    deletedAt: timestamptz('deleted_at'),
    /** As on `member_tags`: whose note this is, once a merge has moved it. */
    originIdentityId: uuid('origin_identity_id'),
    originMemberId: uuid('origin_member_id'),
  },
  (t) => [
    tenantPolicy(),
    unique('notes_workspace_id_id_key').on(t.workspaceId, t.id),
    unique('notes_request_key').on(t.workspaceId, t.requestId),
    foreignKey({
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.segmentId],
      foreignColumns: [segments.workspaceId, segments.id],
    }),
    foreignKey({
      name: 'notes_organisation_fk',
      columns: [t.workspaceId, t.organisationId],
      foreignColumns: [organisations.workspaceId, organisations.id],
    }),
    index('notes_member_idx').on(t.workspaceId, t.memberId, t.createdAt, t.id),
    index('notes_segment_idx').on(t.workspaceId, t.segmentId, t.createdAt, t.id),
    index('notes_organisation_idx').on(t.workspaceId, t.organisationId, t.createdAt, t.id),
    /** Exactly one subject: a member, a segment or an organisation. */
    check('notes_one_target', sql`num_nonnulls(member_id, segment_id, organisation_id) = 1`),
    check('notes_body_length', sql`body is null or length(body) between 1 and 8192`),
    check('notes_request_length', sql`length(request_id) between 1 and 256`),
  ],
);

/** Previous bodies are retained until the note's member is erased. */
export const noteRevisions = pgTable(
  'note_revisions',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    noteId: uuid('note_id').notNull(),
    body: text('body'),
    mentionUserIds: text('mention_user_ids').array().notNull().default(sql`'{}'::text[]`),
    replacedAt: writeStamp('replaced_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.noteId],
      foreignColumns: [notes.workspaceId, notes.id],
    }),
    index('note_revisions_note_idx').on(t.workspaceId, t.noteId),
  ],
);
