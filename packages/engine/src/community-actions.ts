import { RequestRefusedError, SourceKind } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { actionHistoryAccess, visibleAction as visible } from './action-access.js';
import { activityTagIds } from './activity-tags.js';
import { isContributionSql, RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import {
  type SwappedReference,
  subjectHeldBy,
  subjectHolderSql,
  subjectHolders,
  swappedReferences,
  swappedSubjects,
} from './community-action-holders.js';
import { erasedGuard } from './erasedGuard.js';
import { displayInstant, instantKey, parseInstantBound } from './instant.js';
import { JOURNEY_KIND, readJourney } from './journey-progress.js';
import { resolveMemberId, resolveMemberIds } from './member-resolution.js';
import {
  attendanceSql,
  type ImportedMilestone,
  importedMilestones,
  milestoneActivitySql,
  milestoneTitleSql,
  newestFirst,
  quizSql,
  receivedSql,
} from './milestone-activity.js';
import {
  checkOperations,
  conflict,
  forbidden,
  type OperationsAccess,
  operationKey,
  pageInput,
  unavailable,
} from './operations-access.js';
import { resolveOrganisationKey } from './organisation-alias-resolution.js';
import { activityFrom, activityWhere } from './query.js';
import { getSegment } from './segment-store.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
} from './team-state.js';
import { workflowAccess } from './workflow.js';

const actions = schema.communityActions,
  subjects = schema.communityActionSubjects,
  evidence = schema.communityActionEvidence;
const reportable = z.enum([
  'invitation',
  'thanks',
  'welcome',
  'resource',
  'shortlist',
  'team_card',
  'profile_sync',
  'contact',
  'decision',
]);
const kind = z.enum([
  ...reportable.options,
  'slack_workflow',
  JOURNEY_KIND,
  'journey_completed',
  'milestone_completed',
  'award_given',
  'event_registered',
  'event_unregistered',
  'event_attended',
  'event_checked_in',
  'course_enrolled',
  'course_completed',
  'course_ended',
  'certificate_issued',
  'certificate_revoked',
  'onboarding_completed',
  'quiz_taken',
]);
const provider = z.enum(['tightknit', 'slack-workflows']);
const state = z.enum([
  'proposed',
  'approved',
  'declined',
  'attempted',
  'succeeded',
  'failed',
  'unknown',
]);
export const actionInput = z.strictObject({
  member_id: z.uuid(),
  kind: reportable,
  state,
  operation_key: operationKey,
  update_id: operationKey,
  run_id: z.uuid().optional(),
  parent_id: z.uuid().optional(),
});
const recordType = z.enum(['intervention', 'member_event', 'provider_execution']);
const classification = sql`case when community_actions.principal='workspace' and community_actions.kind in ('slack_workflow','tightknit_journey') then 'provider_execution' when community_actions.principal='workspace' and community_actions.kind in ('journey_completed','milestone_completed','award_given','event_registered','event_unregistered') then 'member_event' else 'intervention' end`;
export const actionQuery = z.strictObject({
  record_type: recordType
    .optional()
    .describe(
      'member_event is milestones and events: what Tightknit reports, and the event registrations and attendance, courses, quizzes, certificates, onboarding and badges that other sources import. The imported ones are listed only when you ask for member_event.',
    ),
  until: z.iso.datetime({ offset: true }).optional(),
  ...pageInput,
  member_id: z.uuid().optional(),
  provider: z
    .enum(['all', 'tightknit', 'slack-workflows'])
    .optional()
    .describe('Select observed community outcomes only. Use all for both providers.'),
  kind: kind.optional(),
  state: state.optional(),
  actor: z.string().max(250).optional(),
  evidence: z.enum(['reported', 'confirmed']).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  source: SourceKind.optional().describe(
    'Only what a connected source of this kind reported, named as list_activity names it: Tightknit is `generic`, a Slack workflow run is `slack`. Leaves out actions reported by agents and people.',
  ),
  team: z
    .boolean()
    .optional()
    .describe(
      'false leaves out your own staff and accounts classified as bots; true is your staff alone; omit it for everybody. A record with no member, such as a Slack workflow run, is not staff.',
    ),
  segment: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Only members in this segment now, by id or name.'),
  organisation: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Only people in this organisation, by key ("domain:acme.io", "github:acme") or id.'),
  actor_tags: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(20)
    .optional()
    .describe('Only members with any of these tags, by name or id.'),
});
const view = z.object({
  record_type: recordType,
  id: z.uuid(),
  member_id: z.uuid().nullable(),
  provider: provider.optional(),
  actor: z.string(),
  member_name: z.string().optional(),
  kind,
  state,
  evidence: z.string(),
  occurred_at: z.string(),
  parent_id: z.uuid().nullable(),
  run_id: z.uuid().nullable(),
  source: SourceKind.optional().describe('The source that this was imported from.'),
  dated_by: z
    .literal('received')
    .optional()
    .describe(
      'The source confirms that this happened but not when: occurred_at is when Datum received the confirmation.',
    ),
  title: z
    .string()
    .optional()
    .describe('What the event or course is called. Only for a person in the web app.'),
});
const limited = z.literal(true).optional().describe('The reporter and action details are hidden.');
const listedAction = view.extend({ limited });
export const actionPage = z.object({
  actions: z.array(listedAction),
  nextCursor: z.uuid().nullable(),
});
export const actionDetail = view.extend({
  history: z.array(z.object({ source: z.string(), state, at: z.string() })),
  journey: z
    .object({
      name: z.string(),
      state: z.enum(['running', 'stalled', 'completed']),
      milestones: z.array(
        z.object({ id: z.string(), name: z.string(), completed_at: z.string().nullable() }),
      ),
    })
    .optional()
    .describe('A Tightknit journey run: its milestones in order, finished or not.'),
});
const hiddenReporter = {
  limited: true,
  actor: 'another_reporter',
  parent_id: null,
  run_id: null,
} as const;
function project(row: {
  at: string;
  limited: boolean;
  liveRun: string | null;
  action: typeof actions.$inferSelect;
  member: string | null;
}) {
  const r = row.action;
  return listedAction.parse({
    id: r.id,
    record_type:
      r.principal === 'workspace' && (r.kind === 'slack_workflow' || r.kind === JOURNEY_KIND)
        ? 'provider_execution'
        : r.principal === 'workspace' && !reportable.safeParse(r.kind).success
          ? 'member_event'
          : 'intervention',
    member_id: row.member,
    ...(row.limited
      ? hiddenReporter
      : {
          parent_id: r.parentId,
          run_id: row.liveRun,
          actor:
            r.principal === 'workspace'
              ? r.kind === 'slack_workflow'
                ? 'Slack'
                : 'Tightknit'
              : r.principal,
        }),
    ...(r.principal === 'workspace'
      ? { provider: r.kind === 'slack_workflow' ? 'slack-workflows' : 'tightknit' }
      : {}),
    kind: r.kind,
    state: r.state,
    evidence: r.evidence,
    occurred_at: row.at.replace(/000Z$/, 'Z'),
  });
}
function projectImported(a: OperationsAccess, row: ImportedMilestone) {
  return view.parse({
    id: row.id,
    record_type: 'member_event',
    member_id: row.member,
    actor: (a.human && row.connection) || row.source,
    kind: row.kind,
    state: row.state,
    evidence: row.evidence,
    occurred_at: row.at.replace(/000Z$/, 'Z'),
    parent_id: null,
    run_id: null,
    source: row.source,
    ...(row.received ? { dated_by: 'received' } : {}),
    ...(a.human && row.title ? { title: row.title } : {}),
  });
}
function select(tx: TenantTx, holder?: SQL<string | null>, limited = sql<boolean>`false`) {
  return tx
    .select({
      action: actions,
      limited,
      member: holder ?? subjects.memberId,
      at: instantKey(sql`${actions.occurredAt}`),
      liveRun: sql<
        string | null
      >`(select r.id from workflow_runs r join workflow_dispatches d on d.id=r.dispatch_id where r.id=${actions.runId} and d.created_at>now()-interval '14 days')`,
    })
    .from(actions)
    .innerJoin(subjects, eq(actions.id, subjects.actionId));
}
/**
 * A subject row keeps the member id it was recorded against. Show the member
 * that id resolves to now: a tombstone follows the account it named (through
 * its anchor, so a split sends it to the side holding that account); an id
 * that was active when the action was recorded names no account and stays
 * with that id, unless an old unmerge demonstrably handed that id to the
 * other person (`swappedReferences`), when the row follows the account the
 * id held when it was recorded. A reference resolution cannot place keeps
 * its stored id.
 */
async function currentHolders(
  tx: TenantTx,
  rows: ReturnType<typeof project>[],
  swaps?: readonly SwappedReference[],
) {
  const stored = [...new Set(rows.flatMap((r) => (r.member_id ? [r.member_id] : [])))];
  if (!stored.length) return rows;
  const holders = await resolveMemberIds(tx, stored, 'omit');
  const swapped = await swappedSubjects(
    tx,
    rows.map((r) => r.id),
    swaps ?? (await swappedReferences(tx, { members: stored })),
  );
  return rows.map((row) =>
    row.member_id
      ? {
          ...row,
          member_id:
            swapped.get(`${row.id}:${row.member_id}`) ??
            holders.get(row.member_id) ??
            row.member_id,
        }
      : row,
  );
}
async function divisionMark(tx: TenantTx) {
  const { rows } = await tx.execute<{ mark: string }>(sql`
    select count(*) as mark from audit_events
    where action in ('member.split','identity.split','cache.rebuilt')`);
  return rows[0]?.mark;
}

/**
 * Filtering and display must agree about which side of a split owns an action.
 * READ COMMITTED gives each statement a fresh snapshot, so the second count
 * sees a split or rebuild committed during the page. Only take the shared
 * fence if both attempts saw a change. A matcher merge can still land mid-page
 * as before, but it only brings members together.
 */
async function readPage<T>(tx: TenantTx, read: () => Promise<T>): Promise<T> {
  let mark = await divisionMark(tx);
  for (let attempt = 0; attempt < 2; attempt++) {
    const page = await read();
    const after = await divisionMark(tx);
    if (after === mark) return page;
    mark = after;
  }
  await lockWorkspace(tx, 'shared');
  return read();
}

// Resolve names only after visibility and pagination. Keep machine projections pseudonymous.
async function namesFor(tx: TenantTx, a: OperationsAccess, rows: ReturnType<typeof project>[]) {
  if (!a.human || !rows.length) return rows;
  const labels = rows.some((r) => r.provider)
    ? await tx.execute<{ id: string; name: string }>(
        sql`select a.id,left(c.name,128) as name from community_actions a join connections c on c.id::text=a.client_id where a.principal='workspace' and a.id in(select value::uuid from jsonb_array_elements_text(${JSON.stringify(rows.filter((r) => r.provider).map((r) => r.id))}::jsonb))`,
      )
    : { rows: [] };
  const byAction = new Map(labels.rows.map((r) => [r.id, r.name]));
  const names = await tx.execute<{ id: string; name: string | null }>(
    sql`select member_id as id,left(coalesce(attrs->>'name',attrs->>'handle'),128) as name from member_profiles where member_id in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(rows.map((r) => r.member_id))}::jsonb))`,
  );
  const byId = new Map(names.rows.map((n) => [n.id, n.name]));
  return rows.map((row) => {
    const name = row.member_id ? byId.get(row.member_id) : undefined;
    const label = byAction.get(row.id);
    return { ...row, ...(label ? { actor: label } : {}), ...(name ? { member_name: name } : {}) };
  });
}
export async function listActions(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof actionQuery>,
) {
  checkOperations();
  return readPage(tx, () => actionList(tx, a, q));
}

/**
 * Filters on the member an action is about, read from who holds it today
 * (`subjectHolderSql`). Each is a set the member is in, and `coalesce` keeps
 * it one: as a bare condition Postgres may join it instead, and read the
 * segment again for every action when the statistics are stale.
 */
async function memberFilters(
  tx: TenantTx,
  q: Pick<z.infer<typeof actionQuery>, 'team' | 'segment' | 'organisation' | 'actor_tags'>,
): Promise<SQL[]> {
  const holder = sql`held.member_id`;
  const parts: SQL[] = [];
  const among = (members: SQL) => parts.push(sql`coalesce(${holder} in (${members}), false)`);
  if (q.team !== undefined) {
    const settings = await getWorkspaceSettings(tx);
    parts.push(
      q.team
        ? isTeamMemberSetSql(settings, holder)
        : sql`not ${isOutsideCommunitySetSql(settings, holder)}`,
    );
  }
  if (q.segment !== undefined) {
    const segment = await getSegment(tx, q.segment);
    among(sql`select sm.member_id from segment_memberships sm
      where sm.segment_id = ${segment.id}::uuid and sm.left_at is null`);
  }
  if (q.organisation !== undefined) {
    const key = await resolveOrganisationKey(tx, q.organisation);
    among(sql`select om.member_id from organisation_members om
      join organisations o on o.id = om.organisation_id
      where not om.erasure_pending and (o.key = ${key} or o.id::text = ${key})`);
  }
  if (q.actor_tags !== undefined) {
    const tags = await activityTagIds(tx, q.actor_tags, 'actor_tags');
    among(sql`select mt.member_id from member_tags mt
      where mt.tag_id = any(${sql.param(tags)}::uuid[])`);
  }
  return parts;
}

/** Only a question about members' milestones, whoever reported them, takes in the imported ones. */
const wantsImported = (q: z.infer<typeof actionQuery>) =>
  q.record_type === 'member_event' && !q.provider && !q.actor;

/** Where the last row of the previous page sits. It can be of either sort. */
async function pageStart(tx: TenantTx, where: SQL | undefined, id: string) {
  const [action] = await tx
    .select({ at: instantKey(sql`${actions.occurredAt}`) })
    .from(actions)
    .innerJoin(subjects, eq(actions.id, subjects.actionId))
    .where(and(eq(actions.id, id), where));
  if (action) return { at: action.at, id };
  const [imported] = await importedMilestones(tx, { ids: [id], limit: 1 });
  return imported && { at: imported.at, id };
}

async function actionList(tx: TenantTx, a: OperationsAccess, q: z.infer<typeof actionQuery>) {
  const access = actionHistoryAccess(a, q);
  const start = q.cursor ? await pageStart(tx, access.from, q.cursor) : undefined;
  if (q.cursor && !start) return { actions: [], nextCursor: null };
  const filter = q.member_id
    ? await subjectHeldBy(
        tx,
        await resolveMemberId(tx, q.member_id),
        sql`community_action_subjects`,
      )
    : undefined;
  const checks = [access.where, filter?.where];
  if (q.provider)
    checks.push(
      and(
        eq(actions.principal, 'workspace'),
        q.provider === 'all'
          ? undefined
          : q.provider === 'slack-workflows'
            ? eq(actions.kind, 'slack_workflow')
            : sql`${actions.kind}<>'slack_workflow'`,
      ),
    );
  if (q.record_type) checks.push(sql`${classification}=${q.record_type}`);
  if (q.until)
    checks.push(
      sql`${actions.occurredAt}<${parseInstantBound('since', q.until, 'until')}::timestamptz`,
    );
  if (q.actor) checks.push(eq(actions.principal, q.actor));
  if (q.kind) checks.push(eq(actions.kind, q.kind));
  if (q.state) checks.push(eq(actions.state, q.state));
  if (q.evidence) checks.push(eq(actions.evidence, q.evidence));
  if (q.since)
    checks.push(sql`${actions.occurredAt}>=${parseInstantBound('since', q.since)}::timestamptz`);
  if (q.source)
    checks.push(
      sql`(${actions.principal}='workspace' and
        case when ${actions.kind}='slack_workflow' then 'slack' else 'generic' end = ${q.source})`,
    );
  if (start)
    checks.push(
      sql`(${actions.occurredAt},${actions.id})<(${start.at}::timestamptz,${start.id}::uuid)`,
    );
  const people = await memberFilters(tx, q);
  const holder = people.length ? await subjectHolderSql(tx, and(...checks)) : undefined;
  if (holder)
    checks.push(
      sql`exists (select 1 from (select ${holder} as member_id offset 0) held where ${sql.join(people, sql` and `)})`,
    );
  // Display the id tested by the filter. A later statement can see a merge or erasure.
  const rows = await select(tx, holder, access.limited)
    .where(and(...checks))
    .orderBy(desc(actions.occurredAt), desc(actions.id))
    .limit(q.limit + 1);
  const imported = wantsImported(q)
    ? await importedMilestones(tx, {
        ...(q.member_id ? { memberId: q.member_id } : {}),
        ...(q.source ? { source: q.source } : {}),
        ...(q.team === undefined ? {} : { team: q.team }),
        ...(q.segment ? { segment: q.segment } : {}),
        ...(q.organisation ? { organisation: q.organisation } : {}),
        ...(q.actor_tags ? { actorTags: q.actor_tags } : {}),
        ...(q.since ? { since: q.since } : {}),
        ...(q.until ? { until: q.until } : {}),
        kind: q.kind,
        state: q.state,
        evidence: q.evidence,
        before: start,
        limit: q.limit + 1,
      })
    : [];
  // Both came newest first, so the page is the newest of the two together.
  const merged = newestFirst<
    { at: string; id: string } & ({ row: (typeof rows)[number] } | { imported: ImportedMilestone })
  >([
    ...rows.map((row) => ({ at: row.at, id: row.action.id, row })),
    ...imported.map((row) => ({ at: row.at, id: row.id, imported: row })),
  ]);
  const page = merged.slice(0, q.limit);
  const reported = page.flatMap((entry) => ('row' in entry ? [project(entry.row)] : []));
  const shown = new Map(
    (holder ? reported : await currentHolders(tx, reported, filter?.swaps)).map((r) => [r.id, r]),
  );
  return {
    actions: await namesFor(
      tx,
      a,
      page.flatMap((entry) =>
        'row' in entry ? (shown.get(entry.id) ?? []) : [projectImported(a, entry.imported)],
      ),
    ),
    nextCursor: merged.length > q.limit ? (page.at(-1)?.id ?? null) : null,
  };
}
/** A merge can retire even the id the caller just resolved. Compare both
 * sides by current holder, ignoring missing or ambiguous references. */
async function heldBy(
  tx: TenantTx,
  stored: readonly (string | null | undefined)[],
  member: string,
): Promise<boolean> {
  const ids = [
    ...new Set(
      stored.flatMap((id) => (id && z.uuid().safeParse(id).success ? [id.toLowerCase()] : [])),
    ),
  ];
  if (ids.includes(member)) return true;
  if (!ids.length) return false;
  const holders = await resolveMemberIds(tx, [member, ...ids], 'omit');
  const holder = holders.get(member);
  return holder !== undefined && ids.some((id) => holders.get(id) === holder);
}
/** The member a fetched subject row is about, after any handed-over id. */
async function recordedFor(tx: TenantTx, row: { action: { id: string }; member: string | null }) {
  if (!row.member) return row.member;
  const swaps = await swappedReferences(tx, { members: [row.member] });
  const swapped = await swappedSubjects(tx, [row.action.id], swaps);
  return swapped.get(`${row.action.id}:${row.member}`) ?? row.member;
}
/** Who new evidence on a fetched subject row is about, for its signal. */
async function evidenceHolder(
  tx: TenantTx,
  row: { action: { id: string }; member: string | null },
) {
  if (!row.member) return null;
  const holders = await subjectHolders(tx, [{ action: row.action.id, stored: row.member }]);
  return holders.get(`${row.action.id}:${row.member}`) ?? null;
}
export async function getAction(tx: TenantTx, a: OperationsAccess, id: string) {
  checkOperations();
  return readPage(tx, async () => {
    const [row] = await importedMilestones(tx, { ids: [id], limit: 1 });
    if (!row) return readAction(tx, a, id);
    return actionDetail.parse({
      ...(await namesFor(tx, a, [projectImported(a, row)]))[0],
      history: [{ source: row.source, state: row.state, at: row.importedAt }],
    });
  });
}

async function readAction(tx: TenantTx, a: OperationsAccess, id: string) {
  const [row] = await select(tx).where(and(eq(actions.id, id), visible(a)));
  if (!row) return unavailable();
  const facts = await tx
    .select({
      source: evidence.source,
      evidenceKey: evidence.evidenceKey,
      state: evidence.state,
      at: displayInstant(sql`${evidence.createdAt}`),
    })
    .from(evidence)
    .where(eq(evidence.actionId, id))
    .orderBy(desc(evidence.createdAt))
    .limit(100);
  const numbers = new Map(
    facts.flatMap((f) =>
      f.source.startsWith('workflow_step_started_')
        ? [[f.evidenceKey.split(':')[1], f.source.slice('workflow_step_started_'.length)] as const]
        : [],
    ),
  );
  const journey = row.action.kind === JOURNEY_KIND ? await readJourney(tx, id) : undefined;
  return actionDetail.parse({
    ...(await namesFor(tx, a, await currentHolders(tx, [project(row)])))[0],
    ...(journey ? { journey } : {}),
    history: facts.map((f) => ({
      source:
        f.source === 'workflow_step_execution_result' && numbers.has(f.evidenceKey.split(':')[1])
          ? `workflow_step_result_${numbers.get(f.evidenceKey.split(':')[1])}`
          : f.source,
      state: f.state,
      at: f.at,
    })),
  });
}
export async function reportAction(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof actionInput>,
  reportOnly = false,
) {
  checkOperations();
  if (reportOnly && (!q.run_id || q.parent_id))
    return forbidden('A workflow reporter needs its own run and cannot link a parent action.');
  await lockWorkspace(tx, 'shared');
  let sourceSubscriptionId: string | null = null;
  let recipients: (string | null)[] = [];
  if (q.run_id) {
    const { d, definition } = await workflowAccess(tx, a, q.run_id, true);
    if (reportOnly && (!definition.webhook_key || a.principal !== `api:${definition.webhook_key}`))
      return unavailable();
    sourceSubscriptionId = d.destinationId;
    const named = await tx.execute<{
      member: string | null;
    }>(sql`select payload->>'member_id' as member from outbound_events where id::text=${d.eventKey} and redacted_at is null
 union all select member_id::text from routine_deliveries where ${d.tenant === 'routine'} and id=${d.transportId} and destination_id=${d.destinationId}
 union all select member_id::text from agent_member_sends where id::text=${d.eventKey} and subscription_id=${d.destinationId}`);
    recipients = named.rows.map((r) => r.member);
    // A paired key can echo the delivered reference, never probe another
    // member or discover which other ids now resolve to the same person.
    if (reportOnly && !recipients.some((id) => id?.toLowerCase() === q.member_id.toLowerCase()))
      return unavailable();
  }
  const member = await resolveMemberId(tx, q.member_id);
  await erasedGuard(tx, [member]);
  if (q.run_id && !(await heldBy(tx, recipients, member))) return unavailable();
  // A handed-over parent can still be named by an exact retry of its child.
  // In that case we may look up the operation but must never create one.
  const parentMatches =
    !q.parent_id || (await heldBy(tx, [(await readAction(tx, a, q.parent_id)).member_id], member));
  const operation = { principal: a.principal, clientId: a.client, operationKey: q.operation_key };
  const occurredAt = new Date();
  const [fresh] = parentMatches
    ? await tx
        .insert(actions)
        .values({
          ...operation,
          sourceSubscriptionId,
          kind: q.kind,
          state: q.state,
          evidence: 'reported',
          occurredAt,
          parentId: q.parent_id ?? null,
          runId: q.run_id ?? null,
        })
        .onConflictDoNothing()
        .returning()
    : [];
  if (fresh)
    await tx.insert(subjects).values({
      memberId: member,
      role: q.kind === 'team_card' || q.kind === 'profile_sync' ? 'subject' : 'recipient',
      actionId: fresh.id,
      occurredAt,
    });
  const [row] = await select(tx)
    .where(
      and(
        eq(actions.principal, a.principal),
        eq(actions.clientId, a.client),
        eq(actions.operationKey, q.operation_key),
        // A paired webhook has no general action visibility. Match only the
        // operation on the dispatch just authorised, including on retries.
        reportOnly
          ? and(
              eq(actions.runId, q.run_id ?? unavailable()),
              eq(actions.sourceSubscriptionId, sourceSubscriptionId ?? unavailable()),
              isNull(actions.parentId),
              isNotNull(subjects.memberId),
            )
          : visible(a),
      ),
    )
    .for('update');
  if (!row) return unavailable();
  const r = row.action;
  // Acknowledge the submitted update without reading back names, resolved
  // identities, later state changes or evidence from other sources.
  const acknowledge = () =>
    reportOnly
      ? actionDetail.parse({
          ...project({ ...row, member: q.member_id }),
          state: q.state,
          evidence: 'reported',
          history: [],
        })
      : readAction(tx, a, r.id);
  const sameAction =
    r.kind === q.kind &&
    r.runId === (q.run_id?.toLowerCase() ?? null) &&
    r.parentId === (q.parent_id?.toLowerCase() ?? null);
  const [prior] = await tx
    .select()
    .from(evidence)
    .where(
      and(
        eq(evidence.actionId, r.id),
        eq(evidence.source, 'reported'),
        eq(evidence.evidenceKey, q.update_id),
      ),
    );
  // The original caller can repeat an update after an unmerge handed the
  // recorded id to somebody else. Only today's holder can add evidence.
  if (sameAction && row.member === q.member_id.toLowerCase() && prior?.state === q.state)
    return acknowledge();
  if (!parentMatches) return unavailable();
  if (!sameAction || !(await heldBy(tx, [await recordedFor(tx, row)], member)))
    return conflict('Operation already belongs to another action.');
  if (prior && prior.state !== q.state)
    return conflict('Update already recorded with another outcome.');
  if (!prior) {
    await tx.insert(evidence).values({
      principal: a.principal,
      clientId: a.client,
      actionId: r.id,
      source: 'reported',
      evidenceKey: q.update_id,
      state: q.state,
      // Resolved, held and not erased: checked above. If the matcher merges
      // this member before the insert, the evidence guard follows it.
      memberId: member,
    });
    if (!fresh && r.evidence === 'reported')
      await tx.update(actions).set({ state: q.state }).where(eq(actions.id, r.id));
  }
  return acknowledge();
}

// Seek both streams at the same microsecond boundary. The discriminator breaks
// ties between independently generated activity and action IDs.
export const timelineInput = z.strictObject({
  record_type: z
    .enum(['member_event', 'intervention', 'contribution'])
    .optional()
    .describe(
      'contribution excludes badges, membership and account events. member_event includes milestones such as registrations and completed courses. Omit for all history.',
    ),
  id: z.uuid(),
  limit: pageInput.limit,
  cursor: z.string().max(500).optional(),
});
const timelineCursor = z.tuple([
  z.iso.datetime({ offset: true }),
  z.enum(['action', 'contribution']),
  z.uuid(),
]);
const entry = { id: z.uuid(), at: z.string() };
export const timelineOutput = z.object({
  member_id: z.uuid(),
  items: z.array(
    z.discriminatedUnion('type', [
      z.object({
        ...entry,
        type: z.literal('action'),
        limited,
        actor: z.literal('another_reporter').optional(),
        parent_id: z.null().optional(),
        run_id: z.null().optional(),
        record_type: recordType,
        kind,
        state,
        evidence: z.string(),
        dated_by: view.shape.dated_by,
      }),
      z.object({
        ...entry,
        type: z.literal('contribution'),
        kind: z.string(),
        source: z.string(),
        title: z.string().nullable(),
        dated_by: view.shape.dated_by,
      }),
    ]),
  ),
  nextCursor: z.string().nullable(),
  coverage: z.literal('visible_records_only'),
});
export async function memberTimeline(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof timelineInput>,
) {
  checkOperations();
  return readPage(tx, () => timelinePage(tx, a, q));
}

async function timelinePage(tx: TenantTx, a: OperationsAccess, q: z.infer<typeof timelineInput>) {
  const member = await resolveMemberId(tx, q.id);
  await erasedGuard(tx, [member]);
  const { where: held } = await subjectHeldBy(tx, member, sql`community_action_subjects`);
  const where = await activityWhere(tx, { memberId: member }, await getWorkspaceSettings(tx));
  let after: z.infer<typeof timelineCursor> | undefined;
  if (q.cursor) {
    try {
      after = timelineCursor.parse(JSON.parse(Buffer.from(q.cursor, 'base64url').toString()));
    } catch {
      throw new RequestRefusedError('USAGE', 'Invalid history cursor.');
    }
  }
  const filter = after
    ? sql`(at_time,type,id)<(${after[0]}::timestamptz,${after[1]}::text,${after[2]}::uuid)`
    : sql`true`;
  const take = q.limit + 1;
  const contributed =
    q.record_type === 'member_event'
      ? milestoneActivitySql()
      : q.record_type === 'intervention'
        ? sql`false`
        : q.record_type === 'contribution'
          ? isContributionSql(sql`a.type`)
          : // The record behind one of these is in the list already.
            sql`a.type not in ${RECORDED_MILESTONE_SQL}`;
  const access = actionHistoryAccess(a);
  const rows = (
    await tx.execute<{
      type: string;
      id: string;
      at: string;
      dated_by: string | null;
      limited: boolean;
    }>(sql`
 with contributions as (
 select a.occurred_at at_time,'contribution'::text as type,a.id,'contribution'::text as record_type,a.type as kind,i.source_kind::text as source,${a.human ? milestoneTitleSql : sql`null::text`} as title,null::text as state,null::text as evidence,case when ${receivedSql} then 'received' end as dated_by,false as limited
 ${activityFrom(false, true)} where ${where} and ${contributed}
 ), outreach as (
 select community_action_subjects.occurred_at at_time,'action'::text as type,community_actions.id,${classification} as record_type,kind,null::text as source,null::text as title,state,evidence,null::text as dated_by,${access.limited} as limited
 from community_action_subjects join community_actions on community_actions.id=community_action_subjects.action_id
 where ${access.where} and ${held} and community_actions.kind<>${JOURNEY_KIND}
 ), observed as (
 select a.occurred_at at_time,'action'::text as type,a.id,'member_event'::text as record_type,case a.type when 'quiz' then 'quiz_taken' else 'event_attended' end as kind,null::text as source,null::text as title,a.state,'confirmed'::text as evidence,case a.type when 'attendance' then 'received' end as dated_by,false as limited
 from (select id,identity_id,type,occurred_at,state from ${attendanceSql} union all select id,identity_id,type,occurred_at,state from ${quizSql}) a join identities i on i.id=a.identity_id where ${where}
 )
 select *,to_char(at_time at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from (
 (select * from contributions where ${filter} order by at_time desc,id desc limit ${take})
 union all
 (select * from outreach where ${filter} ${q.record_type ? sql`and record_type=${q.record_type}` : sql.empty()} order by at_time desc,id desc limit ${take})
 union all
 (select * from observed where ${filter} and ${!q.record_type || q.record_type === 'member_event'} order by at_time desc,id desc limit ${take})
 ) page order by at_time desc,type desc,id desc limit ${take}`)
  ).rows;
  const last = rows[q.limit - 1];
  return timelineOutput.parse({
    member_id: member,
    items: rows
      .slice(0, q.limit)
      .map(({ dated_by, limited, ...row }) =>
        limited ? { ...row, ...hiddenReporter } : dated_by ? { ...row, dated_by } : row,
      ),
    coverage: 'visible_records_only',
    nextCursor:
      last && rows.length > q.limit
        ? Buffer.from(JSON.stringify([last.at, last.type, last.id])).toString('base64url')
        : null,
  });
}

// A CRM acknowledgement proves the contact record was saved. It cannot
// confirm an invitation, an email delivery or any other form of outreach.
export async function bindContactDelivery(
  tx: TenantTx,
  access: OperationsAccess,
  id: string,
  member: string,
  delivery?: string,
  kind: 'contact' | 'profile_sync' = 'contact',
) {
  checkOperations();
  const queue = kind === 'contact' ? 'crm_queue' : 'sync_queue';
  const [row] = await select(tx)
    .where(
      and(
        eq(actions.id, id),
        eq(actions.kind, kind),
        eq(actions.principal, access.principal),
        eq(actions.clientId, access.client),
        visible(access),
      ),
    )
    .for('update');
  // Reported against the member as it was then; the send names who holds it now.
  const holder = row && (await evidenceHolder(tx, row));
  if (!row || !holder || !(await heldBy(tx, [holder], member))) return unavailable();
  if (!['approved', 'attempted'].includes(row.action.state))
    return conflict('Link an approved or attempted action before sending.');
  const [prior] = await tx
    .select()
    .from(evidence)
    .where(and(eq(evidence.actionId, id), eq(evidence.source, queue)));
  if (prior) return conflict('This action already has a delivery. Check Outbox before retrying.');
  if (!delivery) return;
  await tx.insert(evidence).values({
    principal: access.principal,
    clientId: access.client,
    actionId: id,
    source: queue,
    evidenceKey: delivery,
    state: 'attempted',
    memberId: holder,
  });
}
// Process only the exact provider receipt that was bound before execution.
// Retried worker projections, even across processes, share one evidence key.
export async function confirmContact(tx: TenantTx, delivery: string | readonly string[]) {
  const ids = typeof delivery === 'string' ? [delivery] : [...delivery];
  const bound = await tx.execute<{
    action_id: string;
    binding: string;
    delivery: string;
    stored: string;
    sent: string;
  }>(sql`
 select b.action_id,b.id as binding,d.id as delivery,s.member_id as stored,d.member_id as sent
 from unnest(${sql.param(ids)}::uuid[]) receipt(id)
 join sink_deliveries d on d.id=receipt.id and d.subject_kind='member' and d.action='upsert'
 join community_action_evidence b on b.workspace_id=${tx.workspaceId}::uuid and b.evidence_key=receipt.id::text
 join community_action_subjects s on s.action_id=b.action_id
 where (b.source='crm_queue' or b.source='sync_queue') and d.member_id is not null and s.member_id is not null`);
  const refs = [...new Set(bound.rows.flatMap((r) => [r.stored, r.sent]))];
  if (!refs.length) return;
  // A delivery and a subject can still store the same id after an old
  // split handed it over. Check every subject, once for the whole batch.
  const swaps = await swappedReferences(tx, { members: bound.rows.map((r) => r.stored) });
  const swapped = await swappedSubjects(
    tx,
    bound.rows.map((r) => r.action_id),
    swaps,
  );
  const holders = await resolveMemberIds(tx, [...refs, ...swapped.values()], 'omit');
  const erased = await erasedGuard(tx, holders.values(), 'drop');
  const held = bound.rows.flatMap((r) => {
    const sent = holders.get(r.sent);
    const subject = swapped.get(`${r.action_id}:${r.stored}`) ?? r.stored;
    // The receipt's signal names the member both sides resolve to now.
    return sent && !erased.has(sent) && sent === holders.get(subject)
      ? [{ ...r, holder: sent }]
      : [];
  });
  if (!held.length) return;
  // Recheck the binding and both member ids in the write.
  await tx.execute(sql`with confirmed as (
 insert into community_action_evidence(principal,client_id,action_id,source,evidence_key,state,member_id)
 select 'system','',b.action_id,case when b.source='crm_queue' then 'crm_receipt' else d.provider_receipt||'_receipt' end,b.evidence_key,'succeeded',h.holder
 from jsonb_to_recordset(${JSON.stringify(held)}::jsonb) h(binding uuid,delivery uuid,stored uuid,sent uuid,holder uuid)
 join community_action_evidence b on b.id=h.binding and b.evidence_key=h.delivery::text
 join community_action_subjects s on s.action_id=b.action_id and s.member_id=h.stored
 join community_actions a on a.id=b.action_id and a.state in ('approved','attempted','succeeded','unknown')
 join sink_deliveries d on d.id=h.delivery and d.member_id=h.sent and d.subject_kind='member' and d.action='upsert'
 join sinks t on t.id=d.sink_id
 where d.status='sent' and d.sent_at is not null
 and ((b.source='crm_queue' and a.kind='contact' and t.kind='crm' and d.far_id is not null)
  or (b.source='sync_queue' and a.kind='profile_sync' and t.kind='warehouse'
    and d.provider_receipt in ('google-sheets','bigquery','s3','snowflake','postgres') and t.mapping=d.provider_receipt))
 on conflict do nothing returning action_id)
 update community_actions set state='succeeded',evidence='confirmed' where state in ('approved','attempted','succeeded','unknown') and id in (select action_id from confirmed)`);
}

// Team cards share information about a member with colleagues. They are
// never evidence of contact with the person the card describes.
export async function checkTeamCard(
  tx: TenantTx,
  access: OperationsAccess,
  id: string,
  member: string,
) {
  checkOperations();
  const [row] = await select(tx)
    .where(
      and(
        eq(actions.id, id),
        eq(actions.kind, 'team_card'),
        eq(actions.principal, access.principal),
        eq(actions.clientId, access.client),
        visible(access),
      ),
    )
    .for('update');
  if (!row || !(await heldBy(tx, [await recordedFor(tx, row)], member))) return unavailable();
  if (row.action.evidence === 'confirmed' || !['attempted', 'approved'].includes(row.action.state))
    return conflict('Choose an approved or attempted team card that has not already been posted.');
}
export async function confirmTeamCard(
  tx: TenantTx,
  access: OperationsAccess,
  id: string,
  member: string,
  source: 'teams_receipt' | 'slack_receipt',
  receipt: string,
) {
  await lockWorkspace(tx, 'shared');
  const [row] = await select(tx)
    .where(
      and(
        eq(actions.id, id),
        eq(actions.kind, 'team_card'),
        eq(actions.principal, access.principal),
        eq(actions.clientId, access.client),
        visible(access),
      ),
    )
    .for('update');
  const holder = row && (await evidenceHolder(tx, row));
  if (
    !row ||
    !holder ||
    !['approved', 'attempted', 'unknown', 'succeeded'].includes(row.action.state) ||
    !(await heldBy(tx, [holder], member))
  )
    return false;
  await tx
    .insert(evidence)
    .values({
      principal: 'system',
      clientId: '',
      actionId: id,
      source,
      evidenceKey: receipt,
      state: 'succeeded',
      memberId: holder,
    })
    .onConflictDoNothing();
  await tx
    .update(actions)
    .set({ state: 'succeeded', evidence: 'confirmed' })
    .where(eq(actions.id, id));
  return true;
}
