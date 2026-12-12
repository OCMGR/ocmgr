import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { connections, identities, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

/**
 * What a source says about a conversation as a whole: its title,
 * where it lives, whether an answer was chosen, and where it was first posted.
 * One row per `(workspace, connection, thread_ref)`, where `thread_ref` is the
 * string `threadRefOf` derives for the thread's root (`slack:<channel>:<ts>`),
 * so it joins `activity_events.thread_ref` directly.
 *
 * It describes a conversation rather than observing a person, so it is
 * **upserted**: a title is edited, an answer is selected, as a
 * `community_events` row is. A title can name or quote its author, so
 * `redact_member()` nulls `title` and `url` when the member behind
 * `root_identity_id` is erased, sets `redacted_at`, and nothing writes the
 * row again (`thread_facts_guard`). No post body is ever stored here.
 */
export const threadFacts = pgTable(
  'thread_facts',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    threadRef: text('thread_ref').notNull(),
    title: text('title'),
    url: text('url'),
    /** When the answer was first observed, not when it was chosen. */
    answeredAt: timestamptz('answered_at'),
    answerCount: integer('answer_count').notNull().default(0),
    /** Where the root was written: `slack`, or `site` (Tightknit's web community). */
    origin: text('origin', { enum: ['slack', 'site'] }).notNull(),
    postedAt: timestamptz('posted_at').notNull(),
    /** The root author's account on this connection, when the connection holds it. */
    rootIdentityId: uuid('root_identity_id'),
    /**
     * The root author's account id as the source names it (a Slack user id),
     * kept so erasure can find a fact written before that account existed
     * here: `root_identity_id` is null then, and nothing else
     * says whose thread it is. The same id an erased account keeps as its
     * tombstone in `identities.external_id`, so erasure leaves it too.
     */
    rootExternalId: text('root_external_id'),
    /** The system that reported the fact. */
    source: text('source', { enum: ['tightknit'] }).notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.rootIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    unique('thread_facts_thread_key').on(t.workspaceId, t.connectionId, t.threadRef),
    /** Erasure finds a member's facts by their root accounts. */
    index('thread_facts_root_identity_idx')
      .on(t.workspaceId, t.rootIdentityId)
      .where(sql`root_identity_id is not null`),
    /** …and an unattributed fact by its root's external id. */
    index('thread_facts_root_external_idx')
      .on(t.workspaceId, t.rootExternalId)
      .where(sql`root_identity_id is null and root_external_id is not null`),
    check('thread_facts_origin', sql`origin in ('slack','site')`),
    check('thread_facts_source', sql`source in ('tightknit')`),
    check('thread_facts_answer_count', sql`answer_count >= 0`),
    check('thread_facts_erasure', sql`redacted_at is null or (title is null and url is null)`),
  ],
);
