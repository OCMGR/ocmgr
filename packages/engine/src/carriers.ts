/**
 * Carrier identities: the identity rows that exist only to hold facts somebody
 * added, never an account the person holds.
 *
 * The graph has no fact that belongs to a member directly — every observation
 * and every activity belongs to an identity — so two write paths mint one on
 * the member they were asked about:
 *
 * - a profile correction or an agent/enrichment fragment (`fragments.ts`):
 *   `member:<uuid>` on a provenance connection (`isProvenanceConnection`);
 * - a manual activity (`manual-activity.ts`): `manual:<uuid>` on the Manual
 *   generic connection (`config.manual = true`).
 *
 * Both keep a correction apart from source evidence and survive a split with
 * its provenance: observations are append-only, and these rows are their
 * owners. They are not linked accounts, so they are left out of
 * `identityCount`, `sources`, the "linked accounts" header and the
 * matcher's account cap. Member account lists and link explanations omit them.
 */
import type { Actor } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { schema } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';

/**
 * Whether a connection row is one `connectionFor` minted to carry fragment
 * provenance, rather than a source somebody configured: no connector selector,
 * and one of the three names above (an MCP enrichment row is
 * `enrichment:mcp:<host> (<tool>)`). Every surface that lists sources asks this
 * instead of matching names itself, so Sources, `list_connections` and
 * `get_setup_status` cannot disagree about which rows are sources.
 */
export function isProvenanceConnection(row: {
  name: string;
  config: Record<string, unknown>;
}): boolean {
  return (
    row.config.connector == null &&
    (row.name === 'manual' || row.name.startsWith('enrichment:') || row.name.startsWith('api:'))
  );
}

/** A connection whose identities carry added facts rather than source accounts. */
export function isCarrierConnection(row: {
  name: string;
  config: Record<string, unknown>;
}): boolean {
  return isProvenanceConnection(row) || row.config.manual === true;
}

/**
 * The SQL twins of the two tests above, over a `connections` row alias. Kept
 * beside them so they cannot drift. A list or a count of sources leaves out
 * provenance connections: they hold added facts and never any activity.
 */
export function provenanceConnectionSql(alias: SQL): SQL<boolean> {
  return sql<boolean>`(${alias}.config->>'connector' is null and (
    ${alias}.name = 'manual' or ${alias}.name like 'enrichment:%' or ${alias}.name like 'api:%'
  ))`;
}
export function carrierConnectionSql(alias: SQL): SQL<boolean> {
  return sql<boolean>`(${provenanceConnectionSql(alias)}
    or ${alias}.config->>'manual' = 'true')`;
}

/**
 * Source kinds only carriers have: a hand correction and an enrichment result
 * (`kindFor` in `fragments.ts`). Nobody holds an account of these kinds, so a
 * filter that names one asks for the facts.
 */
export const CARRIER_ONLY_KINDS: readonly string[] = ['self', 'enrichment'];

/** This workspace's carrier connection ids: a handful at most, read once per call. */
export async function carrierConnectionIds(tx: TenantTx): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(
    sql`select c.id from ${schema.connections} c where ${carrierConnectionSql(sql`c`)}`,
  );
  return rows.rows.map((row) => row.id);
}

/**
 * `true` when the identity alias is a carrier. Correlated on the connection's
 * primary key (and the workspace, so a stale tenant estimate cannot turn it
 * into a scan), so it costs no statement of its own: the list and search reads
 * keep their statement budgets.
 */
export function carrierIdentitySql(alias: SQL = sql`i`): SQL<boolean> {
  return sql<boolean>`exists (select 1 from ${schema.connections} cc
    where cc.workspace_id = ${alias}.workspace_id and cc.id = ${alias}.connection_id
      and ${carrierConnectionSql(sql`cc`)})`;
}

/**
 * Members (`m`) on any of these source kinds. Member search, the Members list
 * and the segment compiler share it, so a segment saved from a list selects
 * the people it showed. Both outer keys are correlated: with stale statistics,
 * member_id alone scans the workspace's accounts once per member.
 */
export function memberSourceSql(kinds: readonly string[]): SQL<boolean> {
  const account = sql`not ${carrierIdentitySql(sql`si`)}`;
  const facts = kinds.filter((kind) => CARRIER_ONLY_KINDS.includes(kind));
  return sql<boolean>`exists (select 1 from ${schema.identities} si
    where si.workspace_id = m.workspace_id and si.member_id = m.id
      and si.source_kind = any(${sql.param(kinds)}::source_kind[])
      and ${facts.length === 0 ? account : sql`(si.source_kind = any(${sql.param(facts)}::source_kind[]) or ${account})`})`;
}

/** Linked accounts among an aggregate's identity rows; carriers never count. */
export function accountCountSql(alias: SQL = sql`i`): SQL<number> {
  return sql<number>`(count(distinct ${alias}.id) filter (where not ${carrierIdentitySql(alias)}))::int`;
}

/** Source kinds among an aggregate's accounts, carriers left out. */
export function accountSourcesSql(alias: SQL = sql`i`): SQL<string[]> {
  return sql<
    string[]
  >`array_remove(array_agg(distinct case when not ${carrierIdentitySql(alias)} then ${alias}.source_kind::text end), null)`;
}

/**
 * Whether a link joins two source accounts, rather than attaching provenance.
 * One primary-key probe per endpoint: an `id in (a, b)` form lets a stale
 * tenant estimate plan the endpoint as a scan of every account in the
 * workspace for each link.
 */
export function accountLinkSql(alias: SQL): SQL<boolean> {
  const endpoint = (column: SQL) => sql`not exists (
    select 1 from identities carrier_endpoint
    where carrier_endpoint.workspace_id = ${alias}.workspace_id
      and carrier_endpoint.id = ${column}
      and ${carrierIdentitySql(sql`carrier_endpoint`)}
    offset 0
  )`;
  return sql<boolean>`(${endpoint(sql`${alias}.a_identity_id`)} and ${endpoint(sql`${alias}.b_identity_id`)})`;
}

/** Attach provenance already on this member; this is not a merge of people. */
export async function linkCarrier(
  tx: TenantTx,
  carrier: string,
  anchor: string,
  actor: Actor,
  evidence: Record<string, unknown>,
) {
  const [a, b] = [carrier, anchor].sort();
  const [row] = await tx
    .insert(schema.links)
    .values({
      aIdentityId: a as string,
      bIdentityId: b as string,
      method: 'manual',
      confidence: 1,
      pinned: true,
      createdByType: actor.type,
      createdById: actor.id ?? null,
      evidence,
      createdAt: sql`clock_timestamp()`,
    })
    .returning({ id: schema.links.id });
  if (!row) throw new Error('Provenance attachment failed');
  return row.id;
}
