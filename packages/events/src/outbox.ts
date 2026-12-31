import {
  HELD_ERASURE_PREFIXES,
  HELD_UNTIL_ACTIVE_ISO,
  instantMillis,
  subMillisecondDigits,
} from '@ocmgr/core';
import type { Tx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { visibleWorkflowItem } from './attention-visibility.js';
import { claimProviders, MANUAL_RETRY_DAYS } from './automation-providers.js';
import { deliveryTimestamp, eventCutoff } from './event-cutoff.js';
import { OUTCOME_STARTED_TRIGGER, ROUTINE_OUTCOME_EVENT_PREFIX } from './routine-store.js';

const workflowState = z.enum(['no_update', 'running', 'waiting', 'failed', 'completed', 'skipped']);
const channel = z.enum(['agent', 'destination', 'sink', 'routine', 'hold']);
const result = z.enum([
  'received',
  'saved',
  'waiting',
  'held',
  'failed',
  'rejected',
  'skipped',
  'uncertain',
]);
const id = z.string().min(1).max(512);
const instant = z.iso.datetime({ offset: true });
const cursorFields = z.object({
  at: instant,
  source: z.enum(['remote', 'sink', 'routine', 'hold']),
  key: id,
});
function decode(value: string) {
  try {
    return cursorFields.parse(JSON.parse(Buffer.from(value, 'base64url').toString()));
  } catch {
    return null;
  }
}
const maxWindow = 31 * 86400000;
export const OutboxQuery = z
  .strictObject({
    id: id.optional(),
    destinationId: id.optional(),
    eventId: id.optional(),
    topic: id.optional(),
    channel: channel.optional(),
    workflow: workflowState.optional(),
    attention: z.enum(['any', 'workflow', 'input', 'delivery']).optional(),
    status: z.union([result, z.literal('attention')]).optional(),
    since: instant.optional(),
    until: instant.optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z
      .string()
      .max(2048)
      .refine((v) => !!decode(v), 'Invalid Outbox cursor')
      .optional(),
  })
  // Native streams are retained far longer than remote receipts. Keep every
  // read's index walk to a bounded window; page older history window by window.
  .refine(
    ({ since, until }) => {
      if (!since) return true;
      const span = (until ? instantMillis(until) : Date.now()) - instantMillis(since);
      if (span !== maxWindow) return span < maxWindow;
      return !until || subMillisecondDigits(until) <= subMillisecondDigits(since);
    },
    { message: 'since must be at most 31 days before until (or now)', path: ['since'] },
  );
export const OutboxDelivery = z.object({
  id,
  channel,
  destinationId: id,
  eventId: id,
  transportId: id.nullable(),
  topic: z.string().nullable(),
  status: result,
  result: z
    .union([
      result,
      workflowState,
      z.enum(['workflow_failed', 'blocked', 'check_outcome', 'needs_input']),
    ])
    .optional(),
  attention_reasons: z.array(z.enum(['workflow', 'input', 'delivery'])).optional(),
  workflow: workflowState.nullable().optional(),
  sessionUrl: z.string().nullable().optional(),
  runId: z.uuid().nullable().optional(),
  issueId: z.uuid().nullable().optional(),
  providerReceipt: z
    .enum(['crm', 'bigquery', 'google-sheets', 's3', 'postgres', 'snowflake'])
    .nullable()
    .optional(),
  issueKind: z.enum(['issue', 'request']).nullable().optional(),
  subject: z.string().nullable(),
  createdAt: instant,
  updatedAt: instant,
  attempts: z.number().nullable(),
  attemptId: z.string().nullable(),
  code: z.string().nullable(),
  manual: z.boolean(),
  nextAttemptAt: instant.nullable(),
  retryExpired: z
    .boolean()
    .optional()
    .describe('True when the manual retry window for this automation delivery has closed.'),
});
export const OutboxPage = z.object({
  deliveries: z.array(OutboxDelivery),
  nextCursor: z.string().optional(),
  remoteThrough: instant.nullable(),
});
type Query = z.infer<typeof OutboxQuery>;
type Source = z.infer<typeof cursorFields>['source'];
// Who is reading, as @ocmgr/engine's OperationsAccess describes them. Owners
// and operators see every Needs attention issue; anyone else sees an issue only
// while Needs attention itself would show it to them, and null sees none.
export type OutboxReader = {
  principal: string;
  client: string;
  owner: boolean;
  human: boolean;
  operator: boolean;
};
type Scope = {
  workspace: string;
  agents: { tenant: string; destination: string }[];
  memberNames?: ((ids: string[]) => Promise<Map<string, string>>) | undefined;
  webhookReports?: boolean;
  reader: OutboxReader | null;
};
function issueVisibility(reader: OutboxReader | null) {
  if (!reader) return sql`false`;
  if (reader.owner || reader.operator) return sql`true`;
  return sql`i.principal=${reader.principal} and (${reader.human} or i.client_id=${reader.client}) and ${visibleWorkflowItem(sql`i`)}`;
}
const empty = sql.raw('null::text');
const none = sql.raw('null::timestamptz');
const uuid = z.uuid();
const baseEvent = sql`case when split_part(d.event_id,'.',1) ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' then split_part(d.event_id,'.',1)::uuid end`;
const routineTopic = sql`case when starts_with(d.event_id,${ROUTINE_OUTCOME_EVENT_PREFIX}) then ${OUTCOME_STARTED_TRIGGER} else (select e.topic from outbound_events e where e.id=${baseEvent}) end`;
// Verification, reconnects and manual holds all park pending deliveries at
// the same deadline. A hold has no scheduled retry to show on the receipt.
const sinkParked = sql`d.next_attempt_at >= ${HELD_UNTIL_ACTIVE_ISO}::timestamptz`;
// An erasure that its destination does not complete is tried again by itself,
// so it keeps its next retry time, but a person should look at it.
const sinkHeld = sql`(coalesce(${sinkParked}, false) or (d.action in ('redact','dissolve') and coalesce(${sql.join(
  Object.values(HELD_ERASURE_PREFIXES).map((prefix) => sql`starts_with(d.last_error,${prefix})`),
  sql` or `,
)}, false)))`;
const branches = {
  remote: {
    table: 'outbox_deliveries',
    at: sql`d.first_at`,
    dest: sql`d.destination_id`,
    channel: sql`case when d.tenant=d.workspace_id::text then 'destination' else 'agent' end`,
    topic: sql`d.topic`,
    event: sql`d.original_id`,
    eventText: sql`d.event_key`,
    transport: sql`d.transport_id`,
    state: sql`d.state`,
    updated: sql`d.last_at`,
    attempts: sql`d.attempts`,
    code: sql`d.code`,
    attemptId: sql`d.attempt_id`,
    manual: sql`d.manual`,
  },
  sink: {
    table: 'sink_deliveries',
    at: sql`d.created_at`,
    dest: sql`d.sink_id`,
    channel: sql`'sink'::text`,
    topic: sql`('sink.'||case when d.analytics_event ? 'workflow' then 'activity' else d.subject_kind end||'.'||d.action)`,
    event: sql`d.event_id`,
    state: sql`case when d.status='sent' then 'saved' when d.status='pending' then case
 when ${sinkHeld} then 'held' else 'waiting' end else d.status end`,
    updated: sql`d.updated_at`,
    attempts: sql`d.attempts`,
    next: sql`case when d.status='pending' and not coalesce(${sinkParked}, false) then d.next_attempt_at end`,
  },
  routine: {
    table: 'routine_deliveries',
    at: sql`d.created_at`,
    dest: sql`d.destination_id`,
    channel: sql`'routine'::text`,
    topic: routineTopic,
    event: baseEvent,
    eventText: sql`d.event_id`,
    transport: sql`d.event_id`,
    state: sql`case when d.status='failed' and d.error_code='outcome_unknown' then 'uncertain' when d.status='success' then 'received' when d.status in ('pending','sending') then 'waiting' else d.status end`,
    updated: sql`coalesce(d.finished_at,d.last_attempt_at,d.created_at)`,
    attempts: sql`d.attempts`,
    next: sql`case when d.status='pending' then d.next_attempt_at end`,
    manual: sql`d.manual`,
    code: sql`d.error_code`,
  },
  hold: {
    table: 'destination_held_deliveries',
    at: sql`d.created_at`,
    dest: sql`d.destination_id`,
    channel: sql`'hold'::text`,
    topic: sql`d.topic`,
    event: sql`d.event_id`,
    state: sql`case when d.state in ('cancelled','expired','skipped') then 'skipped' when d.state in ('sending','published') then 'waiting' else d.state end`,
    updated: sql`coalesce(d.first_sent_at,d.created_at)`,
    attempts: sql`null::integer`,
  },
};
type Branch = (typeof branches)[Source] &
  Partial<{ eventText: SQL; transport: SQL; next: SQL; manual: SQL; attemptId: SQL; code: SQL }>;

const possibleStates: Record<Source, readonly string[]> = {
  remote: ['received', 'waiting', 'failed', 'rejected', 'attention'],
  sink: ['saved', 'waiting', 'held', 'failed', 'skipped', 'attention'],
  routine: ['uncertain', 'received', 'waiting', 'failed', 'skipped', 'attention'],
  hold: ['waiting', 'held', 'skipped', 'uncertain', 'attention'],
};

// Each stream seeks on its own native (workspace, time, id) index. The outer
// sort and all personal-data lookups are bounded by four small pages.
export function outboxStatement(query: Query, scope: Scope) {
  const limit = (query.limit ?? 50) + 1;
  const cursor = query.cursor ? decode(query.cursor) : null;
  const streams: SQL[] = [];
  // Preserve the upper bound's microseconds when deriving a seven-day window.
  const until = query.until ? eventCutoff(query.until, 'ceil') : undefined;
  const since = query.since
    ? sql`${eventCutoff(query.since, 'ceil')}::timestamptz`
    : until
      ? sql`(${until}::timestamptz - interval '168 hours')`
      : sql`${new Date(Date.now() - 7 * 86400000).toISOString()}::timestamptz`;
  for (const source of Object.keys(branches) as Source[]) {
    const b: Branch = branches[source];
    const remote = source === 'remote';
    const sink = source === 'sink';
    const named = source === 'routine' || sink;
    const uuidKey = remote || sink;
    // Don't scan unrelated native tables for a sparse or impossible match.
    if (query.topic && sink !== query.topic.startsWith('sink.')) continue;
    if (query.status && !possibleStates[source].includes(query.status)) continue;
    if (
      query.channel &&
      (remote ? !['destination', 'agent'].includes(query.channel) : query.channel !== source)
    )
      continue;
    const checks: SQL[] = [sql`d.workspace_id=${scope.workspace}::uuid`, sql`${b.at}>=${since}`];
    if (source === 'routine' && !scope.webhookReports)
      checks.push(sql`not starts_with(d.event_id,${ROUTINE_OUTCOME_EVENT_PREFIX})`);
    const enabled = process.env.OCMGR_WORKFLOWS !== 'off';
    const tracked = (remote || (source === 'routine' && scope.webhookReports === true)) && enabled;
    if (
      (query.workflow || query.attention === 'workflow' || query.attention === 'input') &&
      !tracked
    )
      continue;
    if (query.workflow) checks.push(sql`w.state=${query.workflow}`);
    if (query.attention) {
      const delivery = sql`${b.state} in ('failed','rejected','uncertain') or (${sink} and ${b.state}='held')`;
      const issue = tracked ? sql`work.id is not null` : sql`false`;
      checks.push(
        query.attention === 'delivery'
          ? sql`(${delivery})`
          : query.attention === 'any'
            ? sql`(${delivery} or ${issue})`
            : tracked
              ? query.attention === 'input'
                ? sql`work.has_input`
                : sql`work.has_issue`
              : sql`false`,
      );
    }
    if (until) checks.push(sql`${b.at}<${until}::timestamptz`);
    const key = (value: string) => (uuidKey ? sql`${value}::uuid` : sql`${value}::text`);
    if (query.id) {
      if (uuidKey && !uuid.safeParse(query.id).success) continue;
      checks.push(sql`d.id=${key(query.id)}`);
    }
    if (cursor) {
      if (source === cursor.source) {
        if (uuidKey && !uuid.safeParse(cursor.key).success) continue;
        checks.push(sql`(${b.at},d.id)<(${cursor.at}::timestamptz,${key(cursor.key)})`);
      } else
        checks.push(
          sql`${b.at} ${source < cursor.source ? sql`<=` : sql`<`} ${cursor.at}::timestamptz`,
        );
    }
    if (remote) {
      const allowed: SQL[] = [];
      if (query.channel !== 'agent') allowed.push(sql`d.tenant=${scope.workspace}`);
      if (query.channel !== 'destination' && scope.agents.length)
        allowed.push(sql`(d.tenant,d.destination_id) in
 (select tenant,destination from jsonb_to_recordset(${JSON.stringify(scope.agents)}::jsonb) as a(tenant text,destination text))`);
      if (!allowed.length) continue;
      checks.push(sql`(${sql.join(allowed, sql` or `)})`);
    }
    if (source === 'hold')
      checks.push(sql`d.state<>'attempted' and (d.state<>'published' or not exists(
 select 1 from outbox_deliveries r where r.workspace_id=d.workspace_id and r.tenant=${scope.workspace}
 and r.destination_id=d.destination_id and r.event_key=d.original_id))`);
    if (query.destinationId) {
      if (sink && !uuid.safeParse(query.destinationId).success) continue;
      checks.push(sql`${b.dest}=${query.destinationId}`);
    }
    if (query.topic) checks.push(sql`${b.topic}=${query.topic}`);
    if (query.eventId) {
      if (uuid.safeParse(query.eventId).success)
        checks.push(sql`${b.event}=${query.eventId}::uuid`);
      else if (b.eventText)
        checks.push(sql`(${b.eventText}=${query.eventId} or ${b.transport}=${query.eventId})`);
      else continue;
    }
    if (query.status === 'attention')
      checks.push(
        remote
          ? sql`d.state in ('failed','rejected')`
          : sink
            ? sql`(d.status='failed' or (d.status='pending' and ${sinkHeld}))`
            : named
              ? sql`d.status='failed'`
              : sql`d.state='uncertain'`,
      );
    else if (query.status === 'failed' && sink) checks.push(sql`d.status='failed'`);
    else if (query.status) checks.push(sql`${b.state}=${query.status}`);
    streams.push(sql`(select d.id::text as id,${source}::text as source,${b.at} as created,
 ${b.channel} as channel,
 ${source === 'routine' && scope.memberNames && scope.webhookReports ? sql`case when d.session_url ~ '^https://chatgpt[.]com/c/[a-zA-Z0-9_-]{1,128}$' then d.session_url when d.session_url ~ '^https://claude[.]ai/code/session_[A-Za-z0-9_-]{1,200}$' then d.session_url end` : empty} as "sessionUrl",
 ${tracked ? sql`w.state` : empty} as workflow,
 ${tracked ? sql`w.latest_run` : sql`null::uuid`} as "runId",
 ${tracked ? sql`work.id` : sql`null::uuid`} as "issueId",
 ${tracked ? sql`work.kind` : empty} as "issueKind",
 ${sink && enabled ? sql`case when d.status='sent' and d.action='upsert' and d.subject_kind='member' then d.provider_receipt end` : empty} as "providerReceipt",
 ${tracked ? sql`work.reason` : empty} as reason,
 ${tracked ? sql`work.has_input` : sql`false`} as has_input,
 ${tracked ? sql`work.has_issue` : sql`false`} as has_issue,
 ${b.dest}::text as "destinationId",${b.event} as original,${b.eventText ?? b.event}::text as "eventId",
 ${b.transport ?? empty} as "transportId",${b.topic} as topic,${b.state} as status,${b.updated} as updated,
 ${b.attempts} as attempts,${b.attemptId ?? empty} as "attemptId",${b.code ?? empty} as code,
 ${b.manual ?? sql`false`} as manual,${b.next ?? none} as retry,
 ${named ? sql`d.member_id` : sql`null::uuid`} as member,${named ? sql`d.organisation_id` : sql`null::uuid`} as org
 from ${sql.identifier(b.table)} d ${
   tracked
     ? sql`
 left join workflow_dispatches w on w.workspace_id=d.workspace_id and w.destination_id=d.destination_id and ${remote ? sql`w.tenant=d.tenant and w.event_key=d.event_key and (d.tenant<>d.workspace_id::text or ${scope.webhookReports === true})` : sql`w.tenant='routine' and w.transport_id=d.id`}
 left join lateral (select i.id,i.kind,i.reason,bool_or(i.kind='request') over() has_input,bool_or(i.kind='issue') over() has_issue from issue_occurrences o join attention_items i on i.workspace_id=o.workspace_id and i.id=o.item_id where o.workspace_id=d.workspace_id and o.dispatch_id=w.id and o.state='open' and i.closed_at is null and ${issueVisibility(scope.reader)} order by i.kind,i.updated_at desc limit 1) work on true`
     : sql.empty()
} where ${sql.join(checks, sql` and `)}
 order by ${b.at} desc,d.id desc limit ${limit})`);
  }
  if (!streams.length) return null;
  return sql`with page as materialized (select * from (${sql.join(streams, sql` union all `)}) as combined
 order by created desc,source desc,id desc limit ${limit})
 select p.*,p.source='routine' and p.status in ('failed','uncertain')
 and p.created<=now()-make_interval(days => ${MANUAL_RETRY_DAYS})
 and exists(select from routine_destinations where id=p."destinationId" and provider in ${claimProviders}) as retry_expired,
 to_char(p.created at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as stamp,
 ${deliveryTimestamp(sql`p.updated`)} as "updatedAt",
 ${deliveryTimestamp(sql`p.retry`)} as "nextAttemptAt",
 ${
   scope.memberNames
     ? sql`coalesce(p.member,a.member_id,
 case when e.payload->>'member_id' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' then (e.payload->>'member_id')::uuid end)`
     : sql`null::uuid`
} as "storedMember",
 ${scope.memberNames ? sql`o.name` : empty} as subject
 from page p ${
   scope.memberNames
     ? sql`
 left join outbound_events e on e.id=p.original
 left join agent_member_sends a on a.id=p.original and a.subscription_id=p."destinationId"
 left join organisations o on o.id=coalesce(p.org,a.organisation_id,
 case when e.payload->>'organisation_id' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' then (e.payload->>'organisation_id')::uuid end)`
     : sql.empty()
}
 order by p.created desc,p.source desc,p.id desc`;
}
function deliveryResult(row: {
  source: Source;
  status: string;
  workflow: string | null;
  reason: string | null;
  has_issue: boolean;
  has_input: boolean;
}) {
  const delivery =
    ['failed', 'rejected', 'uncertain'].includes(row.status) ||
    (row.source === 'sink' && row.status === 'held');
  const attention_reasons = [
    ...(delivery ? ['delivery'] : []),
    ...(row.has_issue ? ['workflow'] : []),
    ...(row.has_input ? ['input'] : []),
  ];
  let result = row.workflow ?? row.status;
  if (delivery) result = row.status;
  else if (row.has_issue)
    result =
      row.reason === 'blocked'
        ? 'blocked'
        : ['unknown', 'timeout'].includes(row.reason ?? '')
          ? 'check_outcome'
          : 'workflow_failed';
  else if (row.has_input) result = 'needs_input';
  else if (row.workflow === 'failed') result = 'workflow_failed';
  return { result, attention_reasons };
}
type SubjectRow = { storedMember: string | null; subject: string | null };

// Resolve a visible page in one batch so receipts and automation runs use the
// same current profile. Unresolved member references never become display names.
export async function fillDeliveryMemberNames(
  tx: Tx,
  workspace: string,
  page: SubjectRow[],
  resolve: NonNullable<Scope['memberNames']>,
) {
  const ids = new Set(page.map((row) => row.storedMember).filter((id) => id !== null));
  if (!ids.size) return;
  const current = await resolve([...ids]);
  if (!current.size) return;
  const members = [...new Set(current.values())];
  const profiles = await tx.execute<{ id: string; name: string | null }>(sql`
    select member_id as id, coalesce(attrs->>'name', attrs->>'handle') as name
    from member_profiles where workspace_id=${workspace}::uuid
    and member_id=any(${sql.param(members)}::uuid[])`);
  const names = new Map(profiles.rows.map((row) => [row.id, row.name]));
  for (const row of page) {
    const id = row.storedMember && current.get(row.storedMember);
    if (id) row.subject = names.get(id) ?? row.subject;
  }
}

export async function listOutbox(tx: Tx, query: Query, scope: Scope) {
  const statement = outboxStatement(query, scope);
  const rows = statement
    ? (
        await tx.execute<
          SubjectRow & {
            id: string;
            source: Source;
            status: string;
            workflow: string | null;
            reason: string | null;
            has_input: boolean;
            has_issue: boolean;
            stamp: string;
            updatedAt: string;
            nextAttemptAt: string | null;
            retry_expired: boolean;
          }
        >(statement)
      ).rows
    : [];
  const limit = query.limit ?? 50;
  const page = rows.slice(0, limit);
  const last = page[limit - 1];
  if (scope.memberNames)
    await fillDeliveryMemberNames(tx, scope.workspace, page, scope.memberNames);
  const [sync] = (
    await tx.execute<{ complete: Date | null }>(
      sql`select case when count(through)=${new Set(scope.agents.map((a) => a.tenant)).size + 1} then min(through) end as complete from outbox_scans where tenant in (select jsonb_array_elements_text(${JSON.stringify([scope.workspace, ...scope.agents.map((a) => a.tenant)])}::jsonb))`,
    )
  ).rows;
  return OutboxPage.parse({
    deliveries: page.map((row) => ({
      ...row,
      ...(process.env.OCMGR_WORKFLOWS !== 'off' ? deliveryResult(row) : {}),
      ...(row.retry_expired ? { retryExpired: true } : {}),
      createdAt: row.stamp,
    })),
    ...(rows.length > limit && last
      ? {
          nextCursor: Buffer.from(
            JSON.stringify({ at: last.stamp, source: last.source, key: last.id }),
          ).toString('base64url'),
        }
      : {}),
    remoteThrough: sync?.complete ? new Date(sync.complete).toISOString() : null,
  });
}

// Count the same logical rows as Outbox for a bounded event page. A positive
// value is a visible lower bound, since remote transport history can lag or expire.
export async function triggerCounts(tx: Tx, ids: string[], agents: Scope['agents']) {
  if (!ids.length) return new Map<string, number>();
  const result = await tx.execute<{ id: string; n: number }>(sql`
 with triggers as materialized(select unnest(${sql.param(ids)}::uuid[]) id),
 receipts as (
 select t.id from triggers t join outbox_deliveries d on d.original_id=t.id where d.tenant=d.workspace_id::text or (d.tenant,d.destination_id) in
 (select tenant,destination from jsonb_to_recordset(${JSON.stringify(agents)}::jsonb) as a(tenant text,destination text))
 union all select t.id from triggers t join sink_deliveries d on d.event_id=t.id
 union all select t.id from triggers t join routine_deliveries d on d.event_id in(t.id::text,t.id::text||'.commonroom')
 union all select t.id from triggers t join destination_held_deliveries d on d.event_id=t.id where d.state<>'attempted' and (d.state<>'published' or not exists(
 select 1 from outbox_deliveries r where r.workspace_id=d.workspace_id and r.tenant=d.workspace_id::text and r.destination_id=d.destination_id and r.event_key=d.original_id)))
 select id,count(*)::int n from receipts group by id`);
  return new Map(result.rows.map((r) => [r.id, r.n]));
}
