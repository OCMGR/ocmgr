import {
  type CommunityNetwork,
  instantMillis,
  type NetworkEvidence,
  NetworkEvidenceQuery,
  NetworkQuery,
  networkBetweenness,
  postgresMicrosecondBound,
  preciseIsoTimestamp,
  subMillisecondDigits,
} from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { contextScopes } from './activity-contexts.js';
import { provenanceConnectionSql } from './carriers.js';
import { notErasedActivitySql } from './erasedGuard.js';
import { InvalidCursorError, MemberNotFoundError, RequestRefusedError } from './errors.js';
import { cursorInstant } from './link-sql.js';
import { resolveMemberIds } from './member-resolution.js';
import { networkSourceCoverage } from './network-coverage.js';
import { safeNetworkRef } from './network-ref.js';
import { getWorkspaceSettings, outsideCommunityIdsSql } from './team-state.js';

const MAX_BRIDGE_NODES = 1000;
const MAX_BRIDGE_EDGES = 10000;

// Keep the established three-digit ISO representation for whole milliseconds.
const networkInstant = (utc: string) => utc.replace(/(\.\d{3})000Z$/, '$1Z');

/** Probe independently: an import can outgrow activity statistics before accounts. */
export async function networkPlanRecovery(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(tx, [
    { select: sql`select id from identities`, label: 'network_accounts_sample' },
    { select: sql`select id from activity_events`, label: 'network_activity_sample' },
    {
      select: sql`select activity_event_id from activity_contexts`,
      label: 'network_context_sample',
    },
  ]);
}

async function networkRelation(tx: TenantTx, raw: NetworkQuery, view: 'snapshot' | 'evidence') {
  const input = NetworkQuery.parse(raw);
  // Compare whole milliseconds first, then their remaining decimal digits.
  // A positive interval can be shorter than a stored PostgreSQL microsecond.
  const stop = preciseIsoTimestamp(input.until ?? new Date().toISOString());
  const start = input.since === undefined ? undefined : preciseIsoTimestamp(input.since);
  const stopMs = instantMillis(stop);
  const startMs = start === undefined ? stopMs - 90 * 86_400_000 : instantMillis(start);
  const stopDigits = subMillisecondDigits(stop);
  const startDigits = start === undefined ? stopDigits : subMillisecondDigits(start);
  const span = stopMs - startMs;
  const maxSpan = 366 * 86_400_000;
  if (
    span < 0 ||
    (span === 0 && stopDigits <= startDigits) ||
    span > maxSpan ||
    (span === maxSpan && stopDigits > startDigits)
  )
    throw new RequestRefusedError(
      'USAGE',
      'Network interval must be positive and at most 366 days',
    );
  // Keep the established three/six-digit response spelling. Finer bounds are
  // returned intact so the evidence request can repeat the exact same window.
  const bound = (ms: number, digits: string) => {
    const iso = new Date(ms).toISOString();
    return digits ? `${iso.slice(0, -1)}${digits.padEnd(3, '0')}Z` : iso;
  };
  const since = bound(startMs, startDigits);
  const until = bound(stopMs, stopDigits);
  const scopes = [...(await contextScopes(tx))].map(([id, scope]) => ({ id, scope }));
  const live = await notErasedActivitySql(tx, {
    memberId: sql`i.member_id`,
    identityId: sql`i.id`,
  });
  const settings = await getWorkspaceSettings(tx);
  // Keep the materialized activity window narrow. A provider URL can be
  // long and only the evidence page returns it. Using JSONB containment
  // lets PostgreSQL estimate visibility from the payload statistics.
  const relation = sql`with scopes as (select * from jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb) s(id uuid, scope text)),
    accounts as materialized (
      select i.id, i.member_id, s.scope,
        encode(digest('1:' || ${tx.workspaceId} || ':' || s.scope || ':identity:' || i.external_id, 'sha256'), 'hex') as hash,
        (${live ?? sql`true`}) as live
      from identities i join scopes s on s.id = i.connection_id
    ), selected as materialized (
      select a.id, a.connection_id, a.occurred_at, ${view === 'evidence' ? sql`a.ref,` : sql``} i.member_id as author, c.scope_hash, c.content_hash, c.kind, c.target_content_hash, c.target_identity_hash,
        c.author_redacted_at, c.target_redacted_at
      from activity_events a join accounts i on i.id = a.identity_id
      left join activity_contexts c on c.activity_event_id = a.id
      where a.occurred_at >= ${postgresMicrosecondBound(since, 'ceil')}::timestamptz and a.occurred_at < ${postgresMicrosecondBound(until, 'ceil')}::timestamptz and i.live and a.payload @> '{"networkVisibility":"public"}'::jsonb
        ${input.connectionIds ? sql`and a.connection_id = any(${sql.param(input.connectionIds)}::uuid[])` : sql``}
    ), parent_keys as (select distinct scope_hash, target_content_hash from selected where target_content_hash is not null),
    parents as materialized (
      select c.scope_hash, c.content_hash, min(i.member_id::text) as member, count(distinct i.member_id) as n,
        bool_or(not i.live or c.author_redacted_at is not null or coalesce(a.payload->>'networkVisibility', 'unknown') <> 'public') as erased,
        min(i.hash) as hash, count(distinct i.hash) as hashes
      from parent_keys k join activity_contexts c on c.scope_hash = k.scope_hash and c.content_hash = k.target_content_hash
      join activity_events a on a.id = c.activity_event_id join accounts i on i.id = a.identity_id
      group by c.scope_hash, c.content_hash
    ), identity_keys as (select distinct scope_hash, target_identity_hash from selected where target_identity_hash is not null),
    recipients as materialized (
      select i.scope, i.hash, min(i.member_id::text) as member, count(distinct i.member_id) as n, bool_or(not i.live) as erased
      from identity_keys k join accounts i on i.scope = k.scope_hash and i.hash = k.target_identity_hash
      group by i.scope, i.hash
    ), attributed as (
      select r.*, p.member as parent_member, coalesce(p.n, 0) as parent_count, p.erased,
        (r.target_identity_hash is not null and (p.hashes > 1 or p.hash <> r.target_identity_hash)) as conflict,
        d.member as direct_member, coalesce(d.n, 0) as direct_count, d.erased as direct_erased
      from selected r
      left join parents p on p.scope_hash = r.scope_hash and p.content_hash = r.target_content_hash
      left join recipients d on d.scope = r.scope_hash and d.hash = r.target_identity_hash
      where r.kind is not null and r.author_redacted_at is null and r.target_redacted_at is null
        ${input.kinds ? sql`and r.kind = any(${sql.param(input.kinds)}::text[])` : sql``}
    ), checked as (
      -- MIN/MAX ignore nulls like count(distinct). A missing target is
      -- permitted but two distinct targets make the entire key ambiguous.
      -- Carry the verdict on each row to avoid joining the replies back to
      -- a grouped copy, which can turn quadratic on small row estimates.
      select *, min(author::text) over k = max(author::text) over k
        and min(target_content_hash) over k is not distinct from max(target_content_hash) over k
        and min(target_identity_hash) over k is not distinct from max(target_identity_hash) over k as consistent
      from attributed window k as (partition by scope_hash, content_hash)
    ), replies as (
      -- Retain unmatched replies for coverage. Both endpoints are non-null
      -- member IDs when resolution succeeds, before team and self filtering.
      select id, connection_id, occurred_at, scope_hash, content_hash, author,
        ${view === 'evidence' ? sql`kind, ref,` : sql``}
        case when consistent
        and parent_count <= 1 and direct_count <= 1 and not coalesce(erased, false) and not coalesce(direct_erased, false)
        and not coalesce(conflict, false) and (parent_count = 1 or direct_count = 1)
        and (parent_member is null or direct_member is null or parent_member = direct_member)
        then coalesce(parent_member, direct_member)::uuid end as recipient
      from checked
    ), eligible as (
      select * from replies where author <> recipient
        ${input.includeTeam ? sql`` : sql`and author not in (${outsideCommunityIdsSql(settings)}) and recipient not in (${outsideCommunityIdsSql(settings)})`}
    ), candidates as (
      -- Authors already agree. Keep the first eligible copy only when all
      -- eligible copies resolved to the same recipient.
      select distinct on (scope_hash, content_hash) *,
        min(recipient::text) over k = max(recipient::text) over k as unambiguous
      from eligible window k as (partition by scope_hash, content_hash)
      order by scope_hash, content_hash, occurred_at, id
    ), evidence as materialized (
      select author, recipient ${view === 'evidence' ? sql`, id, connection_id, kind, occurred_at, ref` : sql``}
      from candidates where unambiguous
    ), pairs as (
      select least(author, recipient) as source, greatest(author, recipient) as target, count(*)::int as interactions
      from evidence group by 1, 2
    )`;
  return { input, since, until, relation };
}

export async function communityNetwork(
  tx: TenantTx,
  raw: NetworkQuery = {},
): Promise<CommunityNetwork> {
  const { input, since, until, relation } = await networkRelation(tx, raw, 'snapshot');
  // One statement: degree, evidence, coverage and centrality inputs share one
  // snapshot, including a concurrent merge or erasure. Parent/recipient lookup
  // is set-based rather than one scan of all accounts for each response.
  // Group before joining connections so an idle connection never scans
  // the workspace's entire activity window. Unresolved counts use raw replies
  // before team filtering and deduplication, while resolved counts use evidence.
  const snapshotSql = sql`${relation}, coverage as materialized (
      select connection_id, count(*) as activities, count(content_hash) as contexts, count(kind) as responses
      from selected group by connection_id
    ), missing as materialized (
      select connection_id, count(*) as unresolved
      from replies where recipient is null group by connection_id
    ), counts as materialized (
    select coalesce(sum(activities),0)::int as activities,
      coalesce(sum(contexts),0)::int as "withContext",
      coalesce(sum(responses),0)::int as responses,
      (select count(*)::int from evidence) as resolved,
      (select coalesce(sum(unresolved),0)::int from missing) as unresolved,
      (select count(*)::int from (select source from pairs union select target from pairs) n) as "totalNodes",
      (select count(*)::int from pairs) as "totalEdges"
    from coverage
    ), directions as (
      select author as member, recipient as peer, 0 as incoming, count(*)::int as outgoing from evidence group by 1, 2
      union all select recipient, author, count(*)::int, 0 from evidence group by 1, 2
    ), peers as (select member, peer, sum(incoming)::int as incoming, sum(outgoing)::int as outgoing from directions group by 1, 2),
    ranked as (select member, count(*)::int as connections, sum(incoming)::int as incoming, sum(outgoing)::int as outgoing,
      count(*) filter (where incoming > 0 and outgoing > 0)::int as reciprocal from peers group by member),
    nodes as materialized (
      select r.member as "memberId", p.attrs->>'name' as name, r.connections, r.incoming, r.outgoing, r.reciprocal
      from ranked r left join member_profiles p on p.member_id = r.member
      order by connections desc, (incoming + outgoing) desc, r.member
      limit (select case when "totalNodes" <= ${MAX_BRIDGE_NODES} and "totalEdges" <= ${MAX_BRIDGE_EDGES} then ${MAX_BRIDGE_NODES}::int else ${input.limit}::int end from counts)
    ), admitted as (
      select p.* from pairs p cross join counts c
      where (c."totalNodes" <= ${MAX_BRIDGE_NODES} and c."totalEdges" <= ${MAX_BRIDGE_EDGES})
        or (p.source in (select "memberId" from nodes) and p.target in (select "memberId" from nodes))
      order by p.source, p.target
    ), source_counts as (
      select c.id as "connectionId", coalesce(nullif(c.config->>'connector', ''), c.kind::text) as source,
        json_build_object('state', case
          when c.status <> 'active' or c.config->>'enabled' = 'false'
            or (c.kind = 'slack' and c.config->>'history' = 'false')
            or (c.kind = 'discord' and c.config->>'messages' = 'false')
            or (c.kind = 'gradual' and c.config->>'forum' = 'false') then 'disabled'
          when latest.status = 'failed' then 'failed'
          when c.backfill_cursor is not null or latest.status in ('running', 'deferred') then 'in_progress'
          when c.last_success_at is null then 'not_started' else 'idle' end,
          'lastSuccessAt', c.last_success_at, 'lastRunStatus', latest.status) as collection,
        coalesce(a.activities,0)::int as activities,
        coalesce(a.contexts,0)::int as "withContext",
        coalesce(a.responses,0)::int as responses,
        coalesce(m.unresolved,0)::int as unresolved
      from connections c
      left join coverage a on a.connection_id = c.id
      left join missing m on m.connection_id = c.id
      left join lateral (
        select r.status from ingest_runs r where r.connection_id = c.id order by r.started_at desc, r.id desc limit 1
      ) latest on true
      where not ${provenanceConnectionSql(sql`c`)}
        ${input.connectionIds ? sql`and c.id = any(${sql.param(input.connectionIds)}::uuid[])` : sql``} order by c.id
    ) select (select row_to_json(c) from counts c) as counts,
      coalesce((select json_agg(n) from nodes n), '[]'::json) as nodes,
      coalesce((select json_agg(e) from admitted e), '[]'::json) as edges,
      coalesce((select json_agg(s) from source_counts s), '[]'::json) as sources`;
  const [snapshot] = (
    await withPlanRecovery(tx, (await networkPlanRecovery(tx)) && 'joins', () =>
      tx.execute<{
        counts: CommunityNetwork['coverage'] & { totalNodes: number; totalEdges: number };
        sources: Omit<CommunityNetwork['sources'][number], 'kinds' | 'limitation'>[];
        nodes: Omit<CommunityNetwork['nodes'][number], 'betweenness'>[];
        edges: CommunityNetwork['edges'];
      }>(snapshotSql),
    )
  ).rows;
  if (!snapshot) throw new Error('Missing network snapshot');
  const { counts, nodes, edges: admitted } = snapshot;
  const sources = snapshot.sources.map((row) => ({
    ...row,
    ...networkSourceCoverage(row.source),
    collection: {
      ...row.collection,
      lastSuccessAt: row.collection.lastSuccessAt
        ? new Date(row.collection.lastSuccessAt).toISOString()
        : null,
    },
  }));
  const safe = counts.totalNodes <= MAX_BRIDGE_NODES && counts.totalEdges <= MAX_BRIDGE_EDGES;
  const scores = safe ? networkBetweenness(admitted) : new Map<string, number>();
  if (input.rankBy === 'bridges' && safe) {
    // Ignore summation noise on symmetric graphs. A rounded sort key keeps the
    // comparator transitive and leaves the reported scores at full precision.
    const rank = new Map<string, number>();
    for (const [id, score] of scores) rank.set(id, Number(score.toPrecision(13)));
    nodes.sort(
      (a, b) =>
        (rank.get(b.memberId) ?? 0) - (rank.get(a.memberId) ?? 0) ||
        b.connections - a.connections ||
        a.memberId.localeCompare(b.memberId),
    );
  }
  const displayed = nodes.slice(0, input.limit);
  const selectedIds = new Set(displayed.map((node) => node.memberId));
  const edges = admitted.filter(
    (edge) => selectedIds.has(edge.source) && selectedIds.has(edge.target),
  );
  return {
    since,
    until,
    nodes: displayed.map((node) => ({
      ...node,
      betweenness: safe ? (scores.get(node.memberId) ?? 0) : null,
    })),
    edges,
    sources,
    totalNodes: counts.totalNodes,
    totalEdges: counts.totalEdges,
    bridges: {
      status: safe ? 'exact' : 'unavailable',
      reason: safe
        ? null
        : `Narrow the date or source filters: exact bridges require at most ${MAX_BRIDGE_NODES} members and ${MAX_BRIDGE_EDGES} pairs.`,
    },
    coverage: {
      activities: counts.activities,
      withContext: counts.withContext,
      responses: counts.responses,
      resolved: counts.resolved,
      unresolved: counts.unresolved,
    },
  };
}

export async function networkEvidence(
  tx: TenantTx,
  raw: NetworkEvidenceQuery,
): Promise<NetworkEvidence> {
  const input = NetworkEvidenceQuery.parse(raw);
  // NetworkQuery is strict: pass only its own fields, never the evidence-only ones.
  const { relation } = await networkRelation(
    tx,
    {
      since: input.since,
      until: input.until,
      connectionIds: input.connectionIds,
      kinds: input.kinds,
      includeTeam: input.includeTeam,
      rankBy: input.rankBy,
      limit: input.limit,
    },
    'evidence',
  );
  const references = input.peerId === undefined ? [input.memberId] : [input.memberId, input.peerId];
  let resolved: Map<string, string>;
  try {
    resolved = await resolveMemberIds(tx, references);
  } catch (error) {
    if (error instanceof MemberNotFoundError) return { events: [] };
    throw error;
  }
  const memberId = resolved.get(input.memberId);
  const peerId = input.peerId === undefined ? undefined : resolved.get(input.peerId);
  if (memberId === peerId) return { events: [] };
  // The cursor is an activity ID and its position is that activity's time. An
  // ID nobody has gives no position, and an empty page would read as the end.
  if (input.cursor !== undefined) {
    const [position] = await tx
      .select({ id: schema.activityEvents.id })
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.id, input.cursor));
    if (position === undefined)
      throw new InvalidCursorError(
        input.cursor,
        'cursor is not one this list returned; restart from the first page',
      );
  }
  const events = (
    await withPlanRecovery(tx, (await networkPlanRecovery(tx)) && 'joins', () =>
      tx.execute<{
        activityId: string;
        source: string;
        authorMemberId: string;
        targetMemberId: string;
        kind: 'reply' | 'root_response' | 'answer';
        occurredAt: string;
        ref: string | null;
      }>(sql`${relation}
    select e.id as "activityId", coalesce(nullif(c.config->>'connector', ''), c.kind::text) as source, e.author as "authorMemberId", e.recipient as "targetMemberId", e.kind, ${cursorInstant(sql`e.occurred_at`)} as "occurredAt", e.ref
    from evidence e join connections c on c.id = e.connection_id
    where ${
      peerId === undefined
        ? sql`(e.author = ${memberId}::uuid or e.recipient = ${memberId}::uuid)`
        : sql`((e.author = ${memberId}::uuid and e.recipient = ${peerId}::uuid)
          or (e.recipient = ${memberId}::uuid and e.author = ${peerId}::uuid))`
    }
      ${
        input.cursor
          ? sql`and (e.occurred_at, e.id) < (
        select a.occurred_at, a.id from activity_events a
        where a.workspace_id = ${tx.workspaceId}::uuid and a.id = ${input.cursor}::uuid
      )`
          : sql``
      }
    order by e.occurred_at desc, e.id desc limit ${input.limit + 1}`),
    )
  ).rows;
  const page = events.slice(0, input.limit);
  return {
    events: page.map((row) => ({
      ...row,
      ref: safeNetworkRef(row.source, row.ref),
      occurredAt: networkInstant(row.occurredAt),
    })),
    ...(events.length > input.limit && page.length
      ? { nextCursor: page[page.length - 1]?.activityId }
      : {}),
  };
}
