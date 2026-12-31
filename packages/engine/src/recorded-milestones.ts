import { createHash, randomUUID } from 'node:crypto';
import type { ActivityEvent, BackfillPage, RecordedMilestoneType } from '@ocmgr/core';
import { inSet, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import type { IngestInput } from './ingest.js';

/**
 * Milestones that a source reports as records of their own, as the activity
 * that announces them. The original record is written beside it, in the same
 * transaction, and stays what lists of milestones read.
 *
 * Migration 0397 builds the same keys in SQL for the records stored before
 * this existed, so that reading one again announces nothing.
 */
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

const milestone = (
  source: ActivityEvent['source'],
  connectionId: string,
  account: string,
  type: RecordedMilestoneType,
  externalId: string,
  occurredAt: string,
  payload: Record<string, unknown>,
): ActivityEvent => ({
  source,
  connectionId,
  externalId,
  identityExternalId: account,
  type,
  occurredAt,
  payload: Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)),
});

/**
 * Tightknit's log and its journeys both say that a member finished a journey
 * or a milestone. Only the journeys name it, so only they are used for those.
 */
export function tightknitMilestones(
  workspaceId: string,
  connectionId: string,
  page: Pick<BackfillPage, 'outcomes' | 'journeys' | 'journeyProgress'>,
): ActivityEvent[] {
  workspaceId = workspaceId.toLowerCase();
  const journeys = new Map((page.journeys ?? []).map((journey) => [journey.id, journey]));
  return [
    ...(page.outcomes ?? []).flatMap((row) =>
      row.provider !== 'tightknit' ||
      row.kind === 'journey_completed' ||
      row.kind === 'milestone_completed'
        ? []
        : [
            milestone(
              'generic',
              connectionId,
              row.externalId,
              `tightknit.${row.kind}`,
              `outcome:${digest(JSON.stringify([workspaceId, connectionId, row.key]))}`,
              row.at,
              {},
            ),
          ],
    ),
    ...(page.journeyProgress ?? []).map((row) => {
      const journey = journeys.get(row.journeyId);
      const run = digest(
        JSON.stringify([workspaceId, connectionId, row.journeyId, row.externalId]),
      );
      const step = journey?.milestones.find((m) => m.id === row.milestoneId);
      return milestone(
        'generic',
        connectionId,
        row.externalId,
        row.milestoneId ? 'tightknit.milestone_completed' : 'tightknit.journey_completed',
        row.milestoneId ? `milestone:${run}:${row.milestoneId}` : `journey:${run}`,
        row.at,
        {
          title: row.milestoneId ? step?.name : journey?.name,
          journeyId: row.journeyId,
          journeyTitle: journey?.name,
          milestoneId: row.milestoneId,
        },
      );
    }),
  ];
}

/** Circle's live attendance and quiz results, for accounts that Datum knows. */
export async function circleMilestones(
  tx: TenantTx,
  input: Pick<
    IngestInput,
    | 'connectionId'
    | 'attendance'
    | 'quizResults'
    | 'events'
    | 'fragments'
    | 'activities'
    | 'identityExternalIds'
  >,
): Promise<ActivityEvent[]> {
  const { connectionId, attendance = [], quizResults = [] } = input;
  if (!attendance.length && !quizResults.length) return [];
  const accounts = [...new Set([...attendance, ...quizResults].map((row) => row.externalId))];
  const { identities, communityEvents } = schema;
  // These records never create an account, so neither does their activity.
  const stored = await tx
    .select({ id: identities.externalId })
    .from(identities)
    .where(
      and(
        eq(identities.connectionId, connectionId),
        inSet(identities.externalId, accounts, 'text'),
      ),
    );
  const known = new Set([
    ...stored.map((row) => row.id),
    ...input.fragments.map((row) => row.externalId),
    ...input.activities.map((row) => row.identityExternalId),
    ...(input.identityExternalIds ?? []),
  ]);
  const refs = [...new Set(attendance.map((row) => `circle:event:${row.eventId}`))];
  const titles = new Map<string, string>();
  if (refs.length)
    for (const row of await tx
      .select({ ref: communityEvents.threadRef, title: communityEvents.title })
      .from(communityEvents)
      .where(
        and(
          eq(communityEvents.connectionId, connectionId),
          inSet(communityEvents.threadRef, refs, 'text'),
        ),
      ))
      titles.set(row.ref, row.title);
  for (const event of input.events ?? []) titles.set(event.threadRef, event.title);
  return [
    ...attendance.map((row) =>
      milestone(
        'circle',
        connectionId,
        row.externalId,
        'circle.event_attended',
        `attendance:${row.eventId}:${digest(row.externalId)}`,
        row.observedAt,
        {
          title: titles.get(`circle:event:${row.eventId}`),
          eventId: row.eventId,
          datedBy: 'received',
        },
      ),
    ),
    ...quizResults.map((row) =>
      milestone(
        'circle',
        connectionId,
        row.externalId,
        row.result ? `circle.quiz_${row.result}` : 'circle.quiz_taken',
        `quiz:${digest(row.externalId)}:${row.attemptId}:${row.result ?? 'taken'}`,
        row.attemptCreatedAt,
        { quizId: row.quizId, courseId: row.courseId },
      ),
    ),
  ].filter((row) => known.has(row.identityExternalId));
}

/** An older replica can still write the original alone during rollout. Check
 * under the page's member locks, before changing any of those records. */
export async function previousMilestones(tx: TenantTx, connection: string, rows: ActivityEvent[]) {
  const keys = new Set<string>();
  if (!rows.length) return keys;
  const page = rows.map((row) => ({
    key: row.externalId,
    account: row.identityExternalId,
    event: row.payload.eventId,
    operation: row.source === 'generic' ? row.externalId.split(':')[1] : undefined,
    step: row.payload.milestoneId,
  }));
  const found = await tx.execute<{ key: string }>(sql`
    with page as (select * from jsonb_to_recordset(${JSON.stringify(page)}::jsonb)
      as p(key text,account text,event text,operation text,step text))
    select p.key from page p join identities i on i.connection_id=${connection} and i.external_id=p.account
    join attendance_observations o on o.workspace_id=i.workspace_id and o.connection_id=i.connection_id
      and o.identity_id=i.id and o.event_id=p.event and o.redacted_at is null
    union all
    select p.key from page p join identities i on i.connection_id=${connection} and i.external_id=p.account
    join identity_quiz_results q on q.workspace_id=i.workspace_id and q.connection_id=i.connection_id
      and q.identity_id=i.id and q.redacted_at is null and starts_with(p.key,'quiz:')
      and p.key='quiz:'||encode(sha256(convert_to(i.external_id,'UTF8')),'hex')||':'||q.attempt_id||':'||coalesce(q.result,'taken')
    union all
    select p.key from page p join community_actions a on a.workspace_id=${tx.workspaceId}
      and a.principal='workspace' and a.client_id=${connection} and a.operation_key=p.operation
    where starts_with(p.key,'outcome:') or exists (
      select from community_action_evidence e where e.workspace_id=a.workspace_id and e.action_id=a.id
        and case when p.step is null then e.source='journey_completed'
          else e.source='milestone_completed' and e.evidence_key=p.step end)`);
  for (const row of found.rows) keys.add(row.key);
  return keys;
}

/** The key of the same attempt when Circle gives no result for it. */
export const openQuizKey = (key: string) => key.replace(/:[a-z]+$/, ':taken');

/**
 * The first activity for an attempt and result keeps its original key, including
 * when repairing an old snapshot. If a correction returns to that result, the
 * key is taken. Give that transition one new key under the member lock. A retry
 * sees the result in the pre-write snapshot and never allocates another key.
 *
 * Circle can stop giving a result and then give the same one again. That
 * corrects nothing, so neither step is a return: `before` must also hold each
 * attempt's `openQuizKey` when its stored snapshot has no result.
 */
export async function returningQuizKeys(
  tx: TenantTx,
  connection: string,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
) {
  const changed = [...after].filter((key) => !before.has(key) && !before.has(openQuizKey(key)));
  const keys = new Map<string, string>();
  if (!changed.length) return keys;
  const t = schema.activityEvents;
  const existing = await tx
    .select({ key: t.externalId })
    .from(t)
    .where(and(eq(t.connectionId, connection), inSet(t.externalId, changed, 'text')));
  for (const { key } of existing)
    if (key !== openQuizKey(key)) keys.set(key, `${key}:return:${randomUUID()}`);
  return keys;
}
