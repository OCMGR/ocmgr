/**
 * `observations.verified` as every SQL reader must read it.
 *
 * A stored `verified: true` on an email sighting counts only while the
 * connection that recorded it would still say so. `loadIdentities` applies
 * that rule in TypeScript (core's `effectiveEmailVerification`); this is the
 * same rule in SQL for the readers that ask the database directly: who is
 * team, who may be enriched, what a sink tells a CRM, what a segment's email
 * domain matches, what the provenance view calls verified. A test runs both
 * over one table of cases.
 *
 * **Which connections the rule applies to is decided in TypeScript, before
 * any SQL is built**. Correlated subqueries per sighting would inflate the
 * planner's cost estimate past the JIT threshold and restrict parallelism
 * even in a workspace the rule does not touch:
 *
 * - a workspace with no connection either rule applies to gets each reader's
 *   own plain `verified` test;
 * - otherwise the connections are literal id arrays compared with the
 *   identity row each reader already joins (`<> all(…)`, no subquery), and
 *   the newest-sighting `NOT EXISTS` runs only for an identity whose
 *   connection is one where the newest sighting decides.
 *
 * Both lists come from core's `emailTrustPolicy`, the function the loader
 * applies, so the two readers cannot drift.
 */
import { EMAIL_TRUST_FLAGS, emailTrustPolicy, NEWEST_SIGHTING_SOURCES } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';

const { connections, observations } = schema;

/** The connections in this workspace whose stored email verifications are re-read. */
export interface EmailTrustReading {
  /** Connections that no longer trust their stored verifications (core's `trusted: false`). */
  readonly withholding: readonly string[];
  /** Connections on which the newest sighting of an address decides (core's `newestDecides`). */
  readonly newestDecides: readonly string[];
}

/** No connection is re-read: every reader keeps its plain `verified` test. */
export const PLAIN_EMAIL_TRUST: EmailTrustReading = { withholding: [], newestDecides: [] };

/** The connection kinds either rule names: no other connection can be re-read. */
const TRUST_KINDS = [
  ...new Set([
    ...EMAIL_TRUST_FLAGS.map((r) => r.kind),
    ...NEWEST_SIGHTING_SOURCES.map((r) => r.kind),
  ]),
];

/**
 * A scalar subquery: the connections of the kinds either rule names, as a
 * jsonb array of `{id, kind, config}`, for a statement that reads them beside
 * something else (`getWorkspaceSettings`, whose one statement pages count on).
 */
export function emailTrustConnectionsSql(): SQL<TrustConnectionRow[]> {
  if (TRUST_KINDS.length === 0) return sql`'[]'::jsonb`;
  return sql`(select coalesce(jsonb_agg(jsonb_build_object('id', etc.id, 'kind', etc.kind, 'config', etc.config)), '[]'::jsonb)
    from ${connections} etc where etc.kind::text in (${sql.join(
      TRUST_KINDS.map((k) => sql`${k}`),
      sql`, `,
    )}))`;
}

/** Read the workspace's connections once and decide which of them the rule touches. */
export async function readEmailTrust(tx: TenantTx): Promise<EmailTrustReading> {
  const [row] = (
    await tx.execute<{ connections: unknown }>(
      sql`select ${emailTrustConnectionsSql()} as connections`,
    )
  ).rows;
  return emailTrustFromConnections((row?.connections ?? []) as TrustConnectionRow[]);
}

interface TrustConnectionRow {
  id: string;
  kind: string;
  config: Record<string, unknown> | null;
}

/** Decide the reading from connection rows, with core's `emailTrustPolicy` (the loader's rule). */
export function emailTrustFromConnections(rows: readonly TrustConnectionRow[]): EmailTrustReading {
  const withholding: string[] = [];
  const newestDecides: string[] = [];
  for (const r of rows) {
    const policy = emailTrustPolicy(r.kind, r.config);
    if (!policy.trusted) withholding.push(r.id);
    else if (policy.newestDecides) newestDecides.push(r.id);
  }
  withholding.sort();
  newestDecides.sort();
  return { withholding, newestDecides };
}

/** True when the reading leaves every sighting as it was recorded. */
export function emailTrustIsPlain(reading: EmailTrustReading): boolean {
  return reading.withholding.length === 0 && reading.newestDecides.length === 0;
}

/**
 * A literal uuid array. Literal rather than a parameter: the planner sees the
 * constants, and a statement rendered with its parameters inlined (as the plan
 * tests do) stays valid. Every element is checked to be a uuid first.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidArray = (ids: readonly string[]): SQL => {
  for (const id of ids) if (!UUID.test(id)) throw new Error(`not a uuid: ${id}`);
  return sql.raw(`array[${ids.map((id) => `'${id.toLowerCase()}'`).join(', ')}]::uuid[]`);
};

/** True for a `connections` row (aliased `c`) that withholds trust from its stored email verifications. */
function connectionWithholdsEmailTrustSql(c: SQL): SQL {
  if (EMAIL_TRUST_FLAGS.length === 0) return sql`false`;
  return sql`(${sql.join(
    EMAIL_TRUST_FLAGS.map(
      (r) =>
        sql`(${c}.kind::text = ${r.kind} and (${c}.config -> ${r.flag}) is distinct from 'true'::jsonb)`,
    ),
    sql` or `,
  )})`;
}

/** True for a `connections` row (aliased `c`) on which the newest sighting of an address decides. */
function newestSightingDecidesSql(c: SQL): SQL {
  if (NEWEST_SIGHTING_SOURCES.length === 0) return sql`false`;
  return sql`(${sql.join(
    NEWEST_SIGHTING_SOURCES.map(
      (r) => sql`(${c}.kind::text = ${r.kind} and case
        when jsonb_typeof(${c}.config -> 'connector') = 'string'
          then ${c}.config ->> 'connector' = ${r.connector}
        else ${r.whenUnset ? sql`true` : sql`false`} end)`,
    ),
    sql` or `,
  )})`;
}

/**
 * The two id lists as the statement reads them: literal arrays when the
 * reading was taken, and otherwise each decided once per statement in SQL
 * (an uncorrelated `array(select …)`, an InitPlan), for a caller holding a
 * settings object `getWorkspaceSettings` did not build. The SQL conditions
 * mirror core's `emailTrustPolicy`: `withholding` is "not trusted", and
 * `newestDecides` is "trusted and the newest sighting decides".
 */
function idLists(reading: EmailTrustReading | null): {
  withholding: SQL | null;
  newest: SQL | null;
} {
  if (reading !== null) {
    return {
      withholding: reading.withholding.length === 0 ? null : uuidArray(reading.withholding),
      newest: reading.newestDecides.length === 0 ? null : uuidArray(reading.newestDecides),
    };
  }
  return {
    withholding: sql`array(select ecw.id from ${connections} ecw where ${connectionWithholdsEmailTrustSql(sql`ecw`)})`,
    newest: sql`array(select ecn.id from ${connections} ecn
      where ${newestSightingDecidesSql(sql`ecn`)} and not ${connectionWithholdsEmailTrustSql(sql`ecn`)})`,
  };
}

/**
 * Whether the observation row aliased `o` is verified as the matcher reads it
 * (core's `effectiveEmailVerification`): its stored flag, unless it is an
 * email sighting and either its connection has since withdrawn its trust, or
 * its connection is one where the newest sighting decides and a strictly newer
 * sighting of the same address on the same identity is unverified (newer by
 * `observed_at`, then `created_at`).
 *
 * `connectionId` is the observation's identity's `connection_id`, from the
 * identity row the reader already joins (`sql\`ti.connection_id\``). `plain`
 * is the reader's own stored-flag test, returned unchanged when `reading`
 * touches no connection, so an unaffected workspace needs no trust predicates.
 * `reading: null` (not taken) decides the lists in SQL instead.
 */
export function verifiedSightingSql(
  reading: EmailTrustReading | null,
  o: SQL,
  connectionId: SQL,
  plain: SQL,
): SQL {
  if (reading !== null && emailTrustIsPlain(reading)) return plain;
  const lists = idLists(reading);
  const rule: SQL[] = [];
  if (lists.withholding !== null) rule.push(sql`${connectionId} <> all(${lists.withholding})`);
  if (lists.newest !== null) {
    // Correlate the tenant as well as the identity. On a newly ingested
    // tenant the RLS-only workspace estimate can otherwise price a complete
    // observation scan below the identity/time index, once per sighting.
    // Both observations already belong to this tenant; this leaves the
    // planner free to choose its ordinary healthy plan.
    rule.push(sql`(${connectionId} <> all(${lists.newest}) or not exists (
      select 1 from ${observations} eon
      where eon.workspace_id = ${o}.workspace_id
        and eon.identity_id = ${o}.identity_id and eon.field = ${o}.field
        and coalesce(eon.value_norm, '') = coalesce(${o}.value_norm, '')
        and eon.value is not null and not eon.verified
        and (eon.observed_at, eon.created_at) > (${o}.observed_at, ${o}.created_at)
    ))`);
  }
  return sql`(${o}.verified and (${o}.field not in ('email', 'commit_email') or (${sql.join(rule, sql` and `)})))`;
}
