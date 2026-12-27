import { sql } from 'drizzle-orm';
import { foreignKey, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { connections, identities, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

/** Latest observed source result per account/course/quiz; no completion history. */
export const identityQuizResults = pgTable(
  'identity_quiz_results',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    identityId: uuid('identity_id').notNull(),
    // Erasure clears provider identifiers too, retaining only internal graph keys.
    courseId: text('course_id'),
    quizId: text('quiz_id'),
    attemptId: text('attempt_id'),
    attemptCreatedAt: timestamptz('attempt_created_at'),
    result: text('result').$type<'passed' | 'failed' | null>(),
    observedAt: timestamptz('observed_at'),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    uniqueIndex('identity_quiz_results_source_key').on(
      t.workspaceId,
      t.connectionId,
      t.identityId,
      t.courseId,
      t.quizId,
    ),
    index('identity_quiz_results_identity_idx')
      .on(t.workspaceId, t.identityId, t.observedAt.desc(), t.courseId, t.quizId)
      .where(sql`${t.redactedAt} is null`),
    index('identity_quiz_results_recent_idx')
      .on(t.workspaceId, t.attemptCreatedAt, t.id)
      .where(sql`${t.redactedAt} is null`),
    tenantPolicy(),
  ],
);
