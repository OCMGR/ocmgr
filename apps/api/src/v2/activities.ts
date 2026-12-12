/**
 * `/api/v2/activities` — who did something, where, and when.
 *
 * `content` is in their column list and is always `null` here. That is ADR
 * 0007 showing through the API: ocmgr does not store message or post text,
 * so there is no body to return. Returning null rather than omitting the field
 * is deliberate — a client reading `content` gets the honest answer instead
 * of `undefined` and a guess about why.
 *
 * `providerId` is the connection the event arrived through, which is exactly
 * what their "signal source" means, so `GET /providers` lists the same ids.
 */
import { filterInstant, postgresMicrosecondBound } from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import {
  activityFrom,
  notErasedActivitySql,
  resolveOrganisationKey,
  underestimatedActivityRelations,
} from '@ocmgr/engine';
import { type SQL, sql } from 'drizzle-orm';
import { type ListParams, PREFIX, prefixed, wants } from './envelope.js';

const { activityEvents, connections, identities, organisationMembers, organisations } = schema;

export interface ApiActivity {
  id: string;
  type: string;
  activityTime: string;
  contactId?: string;
  content?: string | null;
  providerId?: string;
  providerName?: string | null;
  url?: string;
  sentiment?: string | null;
  subSourceNames?: string[];
}

export interface ActivityRow {
  id: string;
  memberId: string;
  type: string;
  occurredAt: string;
  ref: string | null;
  connectionId: string;
  connectionName?: string | null;
}

/** One activity in their shape. Optional columns follow `cols`, as everywhere. */
export function activityBody(row: ActivityRow, params: ListParams): ApiActivity {
  const body: ApiActivity = {
    id: prefixed('activity', row.id),
    type: row.type,
    // The filters accept this exact instant back, including PostgreSQL's microseconds.
    activityTime: filterInstant(row.occurredAt)?.text ?? new Date(row.occurredAt).toISOString(),
  };
  if (wants(params, 'contactId')) body.contactId = prefixed('contact', row.memberId);
  // Always null: ingest discards the text (ADR 0007).
  if (wants(params, 'content')) body.content = null;
  if (wants(params, 'providerId')) body.providerId = prefixed('provider', row.connectionId);
  if (wants(params, 'providerName')) body.providerName = row.connectionName ?? null;
  // We have no sentiment model and do not intend to buy one.
  if (wants(params, 'sentiment')) body.sentiment = null;
  if (wants(params, 'url') && row.ref !== null && /^https?:\/\//.test(row.ref)) body.url = row.ref;
  if (wants(params, 'subSourceNames')) {
    // A channel, a repo, a category — whatever located the event on its source.
    body.subSourceNames = row.ref !== null && !/^https?:\/\//.test(row.ref) ? [row.ref] : [];
  }
  return body;
}

export interface ActivityPageOptions extends ListParams {
  offset: number;
  /** Only this member's activity (a uuid). */
  memberId?: string;
  startDate?: string;
  endDate?: string;
  /**
   * Their `organizationId`: an `o_<uuid>`, a bare organisation uuid, or the
   * organisation key `GET /v1/organisations` prints (`domain:acme.io`,
   * `github:acme`). An id nothing matches is an empty page, not an error — see
   * `organisationFilter`.
   */
  organizationId?: string;
}

export interface ActivityPage {
  activities: ApiActivity[];
  hasMore: boolean;
  recordCount?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `organizationId` → "this activity's member is in that organisation".
 *
 * ocmgr's organisations are derived rather than asserted (the
 * `organisations` / `organisation_members` pair), and they are addressed two
 * ways: by uuid, and by the stable key a domain or a GitHub org produces —
 * `domain:acme.io`, `github:acme`. Both are accepted here, with or without
 * their `o_` prefix, because both are what the native surface hands out and a
 * client pasting either should get the same page.
 *
 * **An id nothing matches is an empty page, not a 404.** Their own
 * specification documents 200, 400, 403 and 429 for `GET /activities` and no
 * 404 at all — `org_not_found` belongs to `GET /organizations/{id}`, which we
 * answer 501 — so a filter that selects nobody is a filter that returned
 * nothing. It also keeps a client's paging loop working, which a 404 in the
 * middle of one would not.
 */
export async function organisationFilter(tx: TenantTx, raw: string, member: SQL, bounded = false) {
  const value = raw.startsWith(PREFIX.organization) ? raw.slice(PREFIX.organization.length) : raw;
  const key = await resolveOrganisationKey(tx, value);
  // A retained organisation with pending erasure may resolve to its UUID. Its
  // unaffected memberships remain eligible, just as on the native activity list.
  const match = UUID.test(key) ? sql`o.id = ${key}::uuid` : sql`o.key = ${key}`;
  if (
    bounded ||
    (await anyEstimateDisproved(
      tx,
      [organisations, organisationMembers].map((relation) => ({
        select: sql`select workspace_id from ${relation}`,
        label: 'v2_activity_organisation_sample',
      })),
    ))
  )
    return sql`${member} = any(array(
    select om.member_id from ${organisations} o
    cross join lateral (
      select om.member_id from ${organisationMembers} om
      where om.workspace_id = o.workspace_id and om.organisation_id = o.id and not om.erasure_pending offset 0
    ) om where ${match}
  ))`;
  return sql`exists (
    select 1 from ${organisationMembers} om
    join ${organisations} o on o.id = om.organisation_id
    where om.member_id = ${member} and not om.erasure_pending and ${match}
  )`;
}

async function filters(tx: TenantTx, options: ActivityPageOptions, boundedOrganisation = false) {
  const parts = [sql`true`];
  /*
   * Not an erased member's retained activity, nor an erased twin's on a live
   * member (ADR 0016) — the exclusion `list_activity` applies.
   * Those rows are valueless and would list under an erased contact's id, or
   * under somebody else's.
   */
  const erased = await notErasedActivitySql(tx);
  if (erased !== undefined) parts.push(erased);
  if (options.memberId !== undefined) parts.push(sql`i.member_id = ${options.memberId}::uuid`);
  if (options.organizationId !== undefined) {
    parts.push(
      await organisationFilter(tx, options.organizationId, sql`i.member_id`, boundedOrganisation),
    );
  }
  if (options.startDate !== undefined) {
    parts.push(
      sql`a.occurred_at >= ${postgresMicrosecondBound(options.startDate, 'ceil')}::timestamptz`,
    );
  }
  if (options.endDate !== undefined) {
    parts.push(
      sql`a.occurred_at <= ${postgresMicrosecondBound(options.endDate, 'floor')}::timestamptz`,
    );
  }
  return sql.join(parts, sql` and `);
}

export async function activityPage(
  tx: TenantTx,
  options: ActivityPageOptions,
): Promise<ActivityPage> {
  // Reuse the native activity proof and join shape. A selected member or
  // organisation starts from accounts, with its date window inside the barrier.
  // Healthy estimates retain ordinary joins, including the organisation EXISTS.
  const bounded = await underestimatedActivityRelations(tx);
  const where = await filters(tx, options, bounded);
  const from = activityFrom(
    bounded,
    options.memberId !== undefined || options.organizationId !== undefined,
    where,
  );
  const connectionJoin = bounded
    ? sql`join lateral (
        select c.name from ${connections} c
        where c.workspace_id = a.workspace_id and c.id = a.connection_id offset 0
      ) c on true`
    : sql`join ${connections} c on c.id = a.connection_id`;
  const dir = options.direction === 'desc' ? sql`desc` : sql`asc`;
  const order = options.sort === 'id' ? sql`a.id ${dir}` : sql`a.occurred_at ${dir}, a.id`;
  const rows = (
    await tx.execute<{
      id: string;
      member_id: string;
      type: string;
      occurred_at: string;
      ref: string | null;
      connection_id: string;
      connection_name: string | null;
    }>(sql`
      select a.id, i.member_id, a.type, a.occurred_at::text as occurred_at, a.ref, a.connection_id, c.name as connection_name
      ${from}
      ${connectionJoin}
      where ${where}
      order by ${order}
      limit ${options.limit + 1} offset ${options.offset}
    `)
  ).rows;
  const page: ActivityPage = {
    hasMore: rows.length > options.limit,
    activities: rows.slice(0, options.limit).map((r) =>
      activityBody(
        {
          id: r.id,
          memberId: r.member_id,
          type: r.type,
          occurredAt: r.occurred_at,
          ref: r.ref,
          connectionId: r.connection_id,
          connectionName: r.connection_name,
        },
        options,
      ),
    ),
  };
  if (options.wantsRecordCount) {
    const [count] = (
      await tx.execute<{ n: number }>(sql`
        select count(*)::int as n
        ${from}
        where ${where}
      `)
    ).rows;
    page.recordCount = count?.n ?? 0;
  }
  return page;
}

export async function oneActivity(
  tx: TenantTx,
  activityId: string,
  params: ListParams,
): Promise<ApiActivity | undefined> {
  const [row] = (
    await tx.execute<{
      id: string;
      member_id: string;
      type: string;
      occurred_at: string;
      ref: string | null;
      connection_id: string;
      connection_name: string | null;
    }>(sql`
      select a.id, i.member_id, a.type, a.occurred_at::text as occurred_at, a.ref, a.connection_id, c.name as connection_name
      from ${activityEvents} a
      join ${identities} i on i.id = a.identity_id
      join ${connections} c on c.id = a.connection_id
      where a.id = ${activityId}::uuid
    `)
  ).rows;
  if (row === undefined) return undefined;
  return activityBody(
    {
      id: row.id,
      memberId: row.member_id,
      type: row.type,
      occurredAt: row.occurred_at,
      ref: row.ref,
      connectionId: row.connection_id,
      connectionName: row.connection_name,
    },
    params,
  );
}
