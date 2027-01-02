import { isDeepStrictEqual } from 'node:util';
import { chartStyle } from '@ocmgr/chart-theme';
import { filterInstant, postgresMicrosecondBound } from '@ocmgr/core';
import { TENANT_STATEMENT_TIMEOUT, type TenantDb, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ANALYTICS_VIEWS, boundQuery, QueryInput, type QueryResult } from './analytics-guard.js';
import { ChartStyleOutput } from './charts.js';
import { currentDefaultReport, isCurrentDefaultReport } from './default-report-sql.js';
import { maskEmailValues } from './email-masking.js';
import { AnalyticsQueryError } from './errors.js';
import { refreshMemberActivityRanks, refreshMemberViewSizes } from './members-list.js';
import { type MetricInput, metricQuery } from './metrics/query.js';
import { REPORT_WINDOW_START } from './metrics/reports.js';
import { getWorkspaceSettings } from './team-state.js';

export const ANALYTICS_COST_CEILING = 100000;

type AnalyticsRunOptions = {
  agentPseudonymous?: boolean;
  /** The report’s server-set key, null for a custom report, omitted for ad hoc SQL. */
  defaultReport?: string | null;
  /** The get_metric input the SQL was compiled from, if any (never a caller's own SQL). */
  metric?: z.input<typeof MetricInput>;
};
// The shipped default reports join every member and account of a community to
// resolve team, bots and erasure live, so their estimates also grow with the
// community while the rollups keep their run time small. Compiled metrics and
// unedited, server-seeded defaults share this ceiling and the analyst timeout.
const COMPILED_QUERY_COST_CEILING = 10_000_000;
/** The estimated-cost ceiling for a saved report: raised only for a shipped default, unedited. */
export function savedReportCostCeiling(text: string, defaultKey?: string | null): number {
  return isCurrentDefaultReport(text, defaultKey)
    ? COMPILED_QUERY_COST_CEILING
    : ANALYTICS_COST_CEILING;
}
export const ANALYTICS_RESULT_BYTES = 4_000_000;
/** The internal column that says the byte budget, not the row cap, truncated a result. */
const BYTE_TRUNCATED = '__ocmgr_result_bytes_truncated';
/**
 * `run_query` is the one place in OCMGR where a caller's own SQL reaches
 * Postgres, so most of what Postgres says back about it is a fact about the
 * request, not about the database. Left to the generic classifier, a mistyped
 * date, a division by zero and the five-second timeout would all return
 * `DATABASE` — exit 4, "Check DATABASE_URL and that Postgres is reachable" —
 * which is the analytics surface's ordinary failure mode reported as an
 * outage, and sends whoever reads it somewhere there is nothing wrong. Only
 * the classes Postgres raises *about a statement* are translated: data
 * exceptions, syntax and access rules, program limits, unsupported features
 * and a cancelled statement. A connection that is genuinely gone still says
 * so.
 */
const CALLER_SQLSTATE = /^(?:22|42|54|0A)|^57014$/;
const SQLSTATE_HINTS: Record<string, string> = {
  '22': 'A query value is invalid; check casts, arithmetic and date operations',
  '42': 'Check query syntax, column names and supported operations',
  '54': 'Query exceeds a database limit; simplify it or read a rollup',
  '0A': 'Query uses an unsupported operation',
  '22P02': 'A value cannot be converted to the requested type; check your casts',
  '22012': 'Division by zero; use NULLIF to guard the divisor',
};
function rethrowAsAnalyticsError(err: unknown): never {
  for (
    let e: unknown = err;
    typeof e === 'object' && e !== null;
    e = (e as { cause?: unknown }).cause
  ) {
    const o = e as { code?: unknown; message?: unknown };
    if (typeof o.code !== 'string' || !/^[0-9A-Z]{5}$/.test(o.code)) continue;
    if (!CALLER_SQLSTATE.test(o.code)) break;
    throw new AnalyticsQueryError(
      o.code === '22P02' && String(o.message).includes('analytics result exceeds budget')
        ? 'A single result row exceeds the 4 MB result budget; select fewer or smaller columns'
        : o.code === '57014'
          ? 'Query exceeded the five-second analytics timeout; narrow the range, aggregate, or read a rollup'
          : // Driver diagnostics can echo stored values (for example a cast's
            // input), bypassing the masking applied to successful result rows.
            // Keep actionable guidance closed over SQLSTATE, never driver text.
            `Postgres refused this query (SQLSTATE ${o.code}): ${SQLSTATE_HINTS[o.code] ?? SQLSTATE_HINTS[o.code.slice(0, 2)]}`,
    );
  }
  throw err;
}
type ResultField = { name: string; dataTypeID: number };

/**
 * Resolve result OIDs through Postgres itself, including arrays and extension
 * types. One catalogue read covers the shared types of every described view.
 */
async function typeNames(tx: TenantTx, fields: ResultField[]): Promise<Map<number, string>> {
  const oids = [...new Set(fields.map((field) => field.dataTypeID))];
  if (oids.length === 0) return new Map();
  const result = await tx.execute<{ oid: number; type: string }>(
    sql`select oid, pg_catalog.format_type(oid, null) as type
        from pg_catalog.pg_type where oid = any(${sql.param(oids)}::oid[])`,
  );
  return new Map(result.rows.map((row) => [row.oid, row.type]));
}

function namedColumns(fields: ResultField[], names: Map<number, string>) {
  return fields.map((field) => {
    const type = names.get(field.dataTypeID);
    if (!type) throw new Error('Postgres returned an unknown result type');
    return { name: field.name, type };
  });
}

async function resultColumns(tx: TenantTx, fields: ResultField[]) {
  if (fields.length === 0) return [];
  return namedColumns(fields, await typeNames(tx, fields));
}

// Both >= start and < end need the first representable tick at or after
// the cutoff. Only ISO inputs retain sub-microsecond digits in filterInstant.
// Leave all other spellings (including relative dates) to Postgres.
function reportBound(value: string) {
  if (value === '') return null;
  if (!/\.\d{7}/.test(value)) return value;
  const instant = filterInstant(value);
  return instant && /\.\d{7,}Z$/.test(instant.text)
    ? postgresMicrosecondBound(instant.text, 'ceil')
    : value;
}

export async function runQuery(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof QueryInput>,
  options: AnalyticsRunOptions = {},
): Promise<z.infer<typeof QueryResult>> {
  const input = QueryInput.parse(raw);
  // The SQL template is shared across periods. Match the bindings and analyst
  // settings too before granting the compiled metric's budget.
  const compiled =
    options.metric !== undefined && isDeepStrictEqual(metricQuery(options.metric).query, input);
  const ceiling = compiled
    ? COMPILED_QUERY_COST_CEILING
    : savedReportCostCeiling(input.sql, options.defaultReport);
  const home = currentDefaultReport(input.sql, options.defaultReport);
  // Normalize only the parsed copy, keeping the saved dates and caption intact.
  if (home) {
    for (const key of ['1', '2']) {
      const value = input.params[key];
      if (typeof value === 'string') input.params[key] = reportBound(value);
    }
  }
  // Syntax is a separate policy from cost: a pasted copy has neither server
  // provenance nor permission to construct the candidate array.
  const query = boundQuery(input.sql, input.params, {
    allowArraySelect: compiled || !!home,
    blankDatesAsNull: options.defaultReport !== undefined,
  });
  const start = performance.now();
  return db.analyst(workspaceId, async (tx) => {
    // Transaction-local; `db.analyst` starts it at off, so standard callers run no extra statement.
    if (options.agentPseudonymous)
      await tx.execute(sql`select set_config('ocmgr.agent_pseudonymous', 'on', true)`);
    // Resolve rolling and relative dates on the report's own transaction clock.
    // Check before calendar generation can round a reversed start back into range.
    const periodCheck = home
      ? sql`, coalesce(${input.params[1]}::timestamptz, ${sql.raw(REPORT_WINDOW_START[home.window])})
              < coalesce(${input.params[2]}::timestamptz, now()) as valid_period`
      : sql.empty();
    const settings = await tx
      .execute<{ valid_period?: boolean }>(
        sql`select set_config('app.analytics_include_non_persons', ${String(input.include_non_persons)}, true)${periodCheck}`,
      )
      .catch(rethrowAsAnalyticsError);
    if (settings.rows[0]?.valid_period === false)
      throw new AnalyticsQueryError(
        'Report start must be before the exclusive end.',
        'Check both dates, including any saved or rolling dates. Report timestamps use microsecond precision.',
      );
    const plan = await tx
      .execute<{ 'QUERY PLAN': { Plan: { 'Total Cost': number } }[] }>(
        sql`explain (format json) ${query}`,
      )
      .catch(rethrowAsAnalyticsError);
    const cost = plan.rows[0]?.['QUERY PLAN'][0]?.Plan['Total Cost'];
    if (cost === undefined || cost > ceiling)
      throw new AnalyticsQueryError(
        `Estimated query cost exceeds ${ceiling.toLocaleString('en-US')}; narrow the range or use a rollup`,
      );
    const result = await tx
      // A row count alone does not bound memory: concat/string_agg can return
      // hundreds of MB in one cell. PostgreSQL must withhold every row past the
      // byte budget; checking result.rows afterward would already have
      // allocated the attacker's data in Node. MATERIALIZED also ensures the
      // measured rows are the returned rows, in the same order: both scans read
      // one tuplestore. Native column types are preserved rather than returning
      // a JSON blob.
      //
      // The budget truncates, as the row cap does, and only refuses when the
      // first row alone exceeds it: a 10,000-row detail read of ordinary rows
      // is a truncated answer, not an error. The one extra column
      // says whether bytes truncated it; it is removed below.
      .execute(sql`
        with bounded_rows as materialized (
          select * from (${query}) as result limit ${input.limit + 1}
        ), sized as (
          select sum(octet_length(row_to_json(r)::text))
            over (rows between unbounded preceding and current row) as running
          from bounded_rows r
        ), result_budget as materialized (
          select count(*) filter (where running <= ${ANALYTICS_RESULT_BYTES}) as fits,
            count(*) as total
          from sized
        )
        select r.*, (select fits < total from result_budget) as ${sql.identifier(BYTE_TRUNCATED)}
        from bounded_rows r
        limit (
          select case when fits = 0 and total > 0
            then ('analytics result exceeds budget: first row of ' || total::text)::bigint
            else fits end
          from result_budget
        )
      `)
      // The refusal's text is built from a column so the planner cannot fold
      // the cast (and raise it) when that branch is not taken.
      .catch(rethrowAsAnalyticsError);
    // Ours is the last column; a caller's column may not share its name.
    if (result.fields.at(-1)?.name !== BYTE_TRUNCATED)
      throw new Error('Analytics result is missing its byte-budget column');
    const fields = result.fields.slice(0, -1);
    const names = new Set(fields.map((f) => f.name));
    if (names.size !== fields.length || names.has(BYTE_TRUNCATED))
      throw new AnalyticsQueryError('Every result column needs a distinct name; use SQL aliases');
    let byteTruncated = false;
    const rows = result.rows.map((row) => {
      const { [BYTE_TRUNCATED]: flag, ...rest } = row as Record<string, unknown>;
      if (flag === true) byteTruncated = true;
      for (const field of fields) {
        const timestamp = (value: unknown) =>
          typeof value === 'string'
            ? (filterInstant(value)?.text ?? value)
            : value instanceof Date
              ? value.toISOString()
              : value;
        if (field.dataTypeID === 1114 || field.dataTypeID === 1184)
          rest[field.name] = timestamp(rest[field.name]);
        if (
          (field.dataTypeID === 1115 || field.dataTypeID === 1185) &&
          Array.isArray(rest[field.name])
        )
          rest[field.name] = (rest[field.name] as unknown[]).map(timestamp);
      }
      return rest;
    });
    return {
      rows: maskEmailValues(rows.slice(0, input.limit)),
      columns: await resultColumns(tx, fields),
      truncated: byteTruncated || rows.length > input.limit,
      duration_ms: Math.round(performance.now() - start),
      sql: input.sql,
    };
  });
}
export const AnalyticsDescription = z.object({
  views: z.array(
    z.object({
      name: z.string(),
      columns: z.array(z.object({ name: z.string(), type: z.string(), definition: z.string() })),
    }),
  ),
  personal_data_enabled: z.boolean(),
  metrics: z.array(z.string()),
  limits: z.object({
    rows: z.number(),
    result_bytes: z.number(),
    timeout_ms: z.number(),
    estimated_cost: z.number(),
  }),
  chart_style: ChartStyleOutput,
});
export const METRIC_NAMES = [
  'active member',
  'new vs returning',
  'retention cohort',
  'reactivated',
  'responsiveness',
  'contributor funnel',
  'segment movement',
  'organisation coverage',
  'source mix',
];
// Some views reuse column names for different facts.
const viewDefinitions: Partial<Record<(typeof ANALYTICS_VIEWS)[number], Record<string, string>>> = {
  organisations: {
    first_seen: 'Earliest first-seen time among members of this organisation.',
    last_seen: 'Latest last-seen time among members of this organisation.',
  },
  event_attendance: {
    thread_id:
      'Confirmed Circle attendance, one row per member and event. Join to analytics.events.thread_id. Coverage depends on the configured workflow.',
  },
  event_rsvps: {
    thread_id:
      'Opaque Circle event identifier scoped to the connection. Join to analytics.events.thread_id.',
  },
  usage_days: {
    day: 'UTC day of the usage metric.',
    metric: 'Incoming or outgoing events, with separate metrics for backfills.',
    count: 'Number of events for this usage metric on this UTC day.',
    billed_at: 'Unused. A later release removes it.',
    submitted_count: 'Unused. A later release removes it.',
    rolled_up_at: 'When Datum last calculated this daily usage count.',
  },
};
const definitions: Record<string, string> = {
  member_id: 'Canonical active person; erased members are excluded.',
  first_seen: 'Earliest identity first-seen time, falling back to member creation.',
  last_seen: 'Latest source-reported identity last-seen time.',
  sources:
    'Source kinds the person has an account on; facts added by hand, an API client or enrichment are not accounts.',
  tags: 'Names of current, non-deleted member tags.',
  segments: 'IDs of current, non-deleted segments.',
  organisation_id: 'Derived organisation ID; lowest UUID if several.',
  is_team: 'Verified team-domain email or reserved team tag; standard metrics exclude true.',
  display_name: 'Golden-record name only while the personal-data gate is enabled; otherwise null.',
  activity_id: 'Unique activity event ID.',
  source: 'Connector source kind; generic for every piece.',
  connector:
    'Connector the connection was created with, such as piece:zoom or slack-export; tells pieces apart.',
  connection_id: 'Source connection ID; never credentials or config.',
  type: 'Source-reported event type.',
  title: 'Source title metadata; never message body. Null once its author is erased.',
  occurred_at: 'Source occurrence timestamp.',
  thread_id: 'Opaque conversation hash scoped to connection; null if unknown.',
  is_contribution:
    'False for channel-membership and account events (a join, an activation); active, posted and contributor metrics count only true.',
  is_thread_post:
    'A contribution to a known conversation. Excludes reactions, membership changes, event signups and attendance.',
  is_event_registration:
    'True for event_registered or a Circle event_rsvp explicitly reporting yes; no, maybe and unknown RSVPs are excluded. Describes this row only: analytics.event_rsvps says whether the member is still registered.',
  is_registered:
    "True while the latest answer Datum observed from any of the member's Circle accounts for this event is yes.",
  observed_at:
    'When Datum last observed an answer. Not when the member gave it: the source may not say.',
  segment_id: 'Saved segment ID.',
  entered_at: 'Membership interval start.',
  left_at: 'Membership interval end; null means current.',
  name: 'Customer or source label.',
  description: 'Customer-written label description.',
  kind: 'Derivation kind, email_domain or github_org.',
  employees: 'BYO enrichment headcount; null when unknown.',
  status: 'Connection lifecycle status, or scheduled/cancelled for community events.',
  event_id: 'Community event ID, independent of any person.',
  starts_at: 'Current event start timestamp; rescheduling updates it.',
  ends_at: 'Current event end timestamp, when known.',
  venue: 'in_person, online or unknown.',
  platform: 'Source location type, such as zoom or offline.',
  tag_id: 'Workspace tag ID.',
  origin:
    'Where the source reports a thread root was written: slack or site; null for activity-derived threads.',
  posted_at:
    'Source-reported posting time, or the earliest observed activity for an inferred thread.',
  answered:
    'Whether the source says an answer was chosen; null when no answer metadata exists. Does not change needs-reply.',
  day: 'UTC day: an activity day (an hourly snapshot in daily_activity, current in contribution_days), or a day presence was observed.',
  contributions:
    'Contributions (is_contribution activity) by one account of this member on this UTC day, not people.',
  first_post_at:
    'Earliest conversation post on this account in this thread. Null for activity such as reactions or event registrations alone.',
  first_at:
    "Earliest event this row covers: the account's first contribution that day, or its first event of any type in the thread.",
  last_at: 'Latest contribution by this account on this UTC day.',
  basis:
    'Presence evidence: event (a visit), last_seen (a snapshot) or daily_active (a source-reported active day).',
  count:
    'Activity events of every type, channel joins included, not people; for contributions read analytics.activity where is_contribution.',
  first_month: 'UTC month of member first_seen.',
  active_month:
    'UTC month with at least one activity of any type, channel joins included; hourly snapshot.',
};
export async function describeAnalytics(
  db: TenantDb,
  workspaceId: string,
  privacy: { agentPseudonymous?: boolean } = {},
): Promise<z.infer<typeof AnalyticsDescription>> {
  const personal = await db.tenant(
    workspaceId,
    async (tx) => (await getWorkspaceSettings(tx)).eventsIncludePersonalData,
  );
  // Shapes only (`limit 0`), so the pseudonymous setting changes no value here.
  const views = await db.analyst(workspaceId, async (tx) => {
    /*
     * The shapes first, one statement each and one at a time — a transaction
     * client serves one query at a time and a `Promise.all` here would interleave
     * them — and then *one* catalogue read for every type the views share.
     */
    const shapes: { name: (typeof ANALYTICS_VIEWS)[number]; fields: ResultField[] }[] = [];
    for (const name of ANALYTICS_VIEWS) {
      const r = await tx.execute(sql.raw(`select * from analytics.${name} limit 0`));
      shapes.push({ name, fields: r.fields });
    }
    const names = await typeNames(
      tx,
      shapes.flatMap((shape) => shape.fields),
    );
    return shapes.map((shape) => {
      const overrides = viewDefinitions[shape.name];
      return {
        name: `analytics.${shape.name}`,
        columns: namedColumns(shape.fields, names).map((f) => ({
          ...f,
          definition: overrides?.[f.name] ?? definitions[f.name] ?? f.name,
        })),
      };
    });
  });
  return {
    views,
    personal_data_enabled: personal && !privacy.agentPseudonymous,
    metrics: METRIC_NAMES,
    limits: {
      rows: 10000,
      result_bytes: ANALYTICS_RESULT_BYTES,
      timeout_ms: 5000,
      estimated_cost: ANALYTICS_COST_CEILING,
    },
    chart_style: chartStyle({ vega: true }),
  };
}
/**
 * The rollups behind `analytics.daily_activity` and `analytics.member_months`
 * cover every workspace's activity, so this statement's cost is the instance's
 * rather than one community's and it outgrows the 30 s a tenant statement gets
 * long before any single community does. Inheriting that budget would make the
 * hourly job start failing on a busy instance and — `retryLimit: 0`, cron,
 * nothing watching — go on failing every hour while the rollup views kept
 * answering with whatever the last successful refresh left behind.
 */
export const ANALYTICS_REFRESH_TIMEOUT = '15min';
/** Use a fresh tenant transaction after committing any graph rebuild. */
export async function refreshAnalytics(
  tx: TenantTx,
  options: { memberViews?: boolean } = {},
): Promise<void> {
  await tx.execute(sql.raw(`set local statement_timeout = '${ANALYTICS_REFRESH_TIMEOUT}'`));
  await tx.execute(sql`select analytics_private.refresh()`);
  if (options.memberViews !== false) {
    await refreshMemberActivityRanks(tx);
    await refreshMemberViewSizes(tx);
  }
  // Back to the caller's budget: a failure rolls the transaction back anyway.
  await tx.execute(sql.raw(`set local statement_timeout = '${TENANT_STATEMENT_TIMEOUT}'`));
}
