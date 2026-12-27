import { QuizResultSnapshot, type QuizResultsView } from '@ocmgr/core';
import { requireGraphFence, schema, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from './chunk.js';
import { erasedGuard, erasedSourceIdentities } from './erasedGuard.js';

/** Current account state only. Neither this writer nor its reader creates identities. */
export async function recordQuizResults(
  tx: TenantTx,
  connectionId: string,
  input: readonly QuizResultSnapshot[],
) {
  const records = z.array(QuizResultSnapshot).max(1000).parse(input);
  if (
    records.some(
      (record) =>
        Date.parse(record.observedAt) > Date.now() ||
        Date.parse(record.attemptCreatedAt) > Date.parse(record.observedAt),
    )
  )
    throw new Error('Quiz-result timestamps must precede their observation and the current time.');
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockVault(tx, 'shared');
  await requireGraphFence(tx, 'quiz.record');
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (connection?.kind !== 'circle')
    throw new Error('Quiz-result snapshots require a Circle connection.');
  const totals = { written: 0, unknown: 0, erased: 0 };
  const t = schema.identityQuizResults;
  for (const batch of chunk(records)) {
    const accounts = await tx
      .select()
      .from(schema.identities)
      .where(
        and(
          eq(schema.identities.connectionId, connectionId),
          inArray(
            schema.identities.externalId,
            batch.map((record) => record.externalId),
          ),
        ),
      );
    const known = new Map(accounts.map((account) => [account.externalId, account]));
    const erased = await erasedGuard(
      tx,
      accounts.map((account) => account.memberId),
      'drop',
    );
    const tombstones = await erasedSourceIdentities(
      tx,
      connectionId,
      batch.map((record) => record.externalId),
    );
    const rows = new Map<string, typeof t.$inferInsert>();
    for (const record of batch) {
      const account = known.get(record.externalId);
      if (tombstones.has(record.externalId) || (account && erased.has(account.memberId))) {
        totals.erased++;
        continue;
      }
      if (!account) {
        totals.unknown++;
        continue;
      }
      const key = JSON.stringify([account.id, record.courseId, record.quizId]);
      const prior = rows.get(key);
      const observedAt = new Date(record.observedAt);
      const attemptCreatedAt = new Date(record.attemptCreatedAt);
      if (
        prior &&
        prior.attemptId !== record.attemptId &&
        prior.attemptCreatedAt?.getTime() === attemptCreatedAt.getTime() &&
        prior.observedAt?.getTime() === observedAt.getTime()
      )
        throw new Error('Circle returned conflicting latest quiz attempts for one account.');
      if (
        !prior ||
        (prior.attemptCreatedAt &&
          prior.attemptCreatedAt <= attemptCreatedAt &&
          prior.observedAt &&
          prior.observedAt <= observedAt)
      )
        rows.set(key, {
          connectionId,
          identityId: account.id,
          courseId: record.courseId,
          quizId: record.quizId,
          attemptId: record.attemptId,
          attemptCreatedAt,
          result: record.result,
          observedAt,
        });
    }
    if (!rows.size) continue;
    const written = await tx
      .insert(t)
      .values([...rows.values()])
      .onConflictDoUpdate({
        target: [t.workspaceId, t.connectionId, t.identityId, t.courseId, t.quizId],
        set: {
          attemptId: sql`excluded.attempt_id`,
          attemptCreatedAt: sql`excluded.attempt_created_at`,
          result: sql`excluded.result`,
          observedAt: sql`excluded.observed_at`,
        },
        // A shifted provider page cannot replace a newer attempt with an older one;
        // the same attempt may legitimately have a different current result.
        setWhere: sql`${t.redactedAt} is null and
          (${t.observedAt} < excluded.observed_at or
            (${t.observedAt} = excluded.observed_at and ${t.attemptId} = excluded.attempt_id and ${t.result} is distinct from excluded.result))
          and (${t.attemptId} = excluded.attempt_id or ${t.attemptCreatedAt} <= excluded.attempt_created_at)`,
      })
      .returning({ id: t.id });
    totals.written += written.length;
  }
  return totals;
}

/** Capped separately per account, with explicit truncation instead of false completeness. */
export async function readQuizResults(
  tx: TenantTx,
  identityIds: string[],
): Promise<Map<string, QuizResultsView>> {
  const result = new Map<string, QuizResultsView>();
  for (const ids of chunk(identityIds)) {
    const rows = await tx.execute<{
      identityId: string;
      courseId: string | null;
      quizId: string | null;
      attemptId: string | null;
      attemptCreatedAt: Date | string | null;
      result: 'passed' | 'failed' | null;
      observedAt: Date | string | null;
    }>(quizResultsReadQuery(ids));
    for (const row of rows.rows) {
      if (
        !row.courseId ||
        !row.quizId ||
        !row.attemptId ||
        !row.attemptCreatedAt ||
        !row.observedAt
      )
        continue;
      const entry = result.get(row.identityId) ?? { records: [], hasMore: false };
      if (entry.records.length === 100) entry.hasMore = true;
      else
        entry.records.push({
          courseId: row.courseId,
          quizId: row.quizId,
          attemptId: row.attemptId,
          attemptCreatedAt: new Date(row.attemptCreatedAt).toISOString(),
          result: row.result,
          observedAt: new Date(row.observedAt).toISOString(),
        });
      result.set(row.identityId, entry);
    }
  }
  return result;
}

/** Shared with the query-plan test so it explains the actual production read. */
export function quizResultsReadQuery(ids: string[]) {
  const t = schema.identityQuizResults;
  return sql`
      select q.identity_id as "identityId", q.course_id as "courseId",
        q.quiz_id as "quizId", q.attempt_id as "attemptId",
        q.attempt_created_at as "attemptCreatedAt", q.result,
        q.observed_at as "observedAt"
      from unnest(${sql.param(ids)}::uuid[]) as requested(identity_id)
      cross join lateral (
        select * from ${t} q
        where q.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
          and q.identity_id = requested.identity_id and q.redacted_at is null
        order by q.observed_at desc nulls last, q.course_id, q.quiz_id limit 101
      ) q
      order by q.identity_id, q.observed_at desc nulls last, q.course_id, q.quiz_id
    `;
}
