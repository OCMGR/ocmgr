import {
  connectionIdNamespace,
  connectionInstance,
  idNamespaceSelectors,
  sameConnectionInstance,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, ne, type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { MemberErasedError } from './errors.js';

/**
 * Permanent erasure fence (ADR 0016). Call under the graph lock, taking the
 * vault lock first if the operation needs it. Identity writers pass the current
 * member IDs read under that lock. Manual transport preflight may hold only
 * the vault fence; it rechecks under the graph fence before attaching facts.
 * Ingest and late results use `drop`; explicit
 * writes use the default typed conflict. The first erasure audit is the marker.
 *
 * **`identities.member_id` is current, not a cache**. Both
 * writers of `members.merged_into` — `persistDelta` (every merge path) and the
 * rebuild in `@ocmgr/db`'s cluster.ts — move the loser's identities in the same
 * transaction that tombstones it, and under the graph fence. So an identity's
 * `member_id`, read under that fence, never names a tombstone, and it is safe to
 * pass straight here, as ingest and `erasedSourceIdentities` do: `redactMember`
 * erases the resolved survivor and keys its audit row on it, and an erased
 * member can neither be merged away nor absorb another. A caller holding a
 * member id from outside the fence (a request, an old page) still resolves it
 * with `resolveMemberIds` first.
 */
export async function erasedGuard(
  tx: TenantTx,
  memberIds: Iterable<string>,
  mode: 'refuse' | 'drop' = 'refuse',
): Promise<Set<string>> {
  const erased = new Set<string>();
  for (const ids of chunk([...new Set(memberIds)])) {
    const rows = await tx
      .select({
        memberId: sql<string>`${schema.auditEvents.subjects}->>'memberId'`,
        erasedAt: schema.auditEvents.createdAt,
      })
      .from(schema.auditEvents)
      .where(
        and(
          eq(schema.auditEvents.action, 'member.redacted'),
          inArray(sql<string>`${schema.auditEvents.subjects}->>'memberId'`, ids),
        ),
      )
      .orderBy(schema.auditEvents.createdAt, schema.auditEvents.id);
    for (const row of rows) {
      if (mode === 'refuse') throw new MemberErasedError(row.memberId, row.erasedAt.toISOString());
      erased.add(row.memberId);
    }
  }
  return erased;
}

/** Explicit decisions name accounts, including erased twins on live holders.
 * Call under the graph fence. Report the original erasure, not the live holder,
 * so every surface retains the typed refusal and its audit attribution. */
export async function erasedIdentityGuard(
  tx: TenantTx,
  identityIds: Iterable<string>,
): Promise<void> {
  for (const ids of chunk([...new Set(identityIds)])) {
    const [row] = (
      await tx.execute<{ member_id: string; erased_at: Date | string }>(sql`
      select tomb.subjects->>'memberId' as member_id, tomb.created_at as erased_at
      from audit_events tomb
      where tomb.action = 'member.redacted' and (
        tomb.subjects->>'memberId' in (
          select i.member_id::text from identities i
          where i.id in (${sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
        )
        or (jsonb_typeof(tomb.subjects->'twinIdentityIds') = 'array'
          and tomb.subjects->'twinIdentityIds' ?| ${sql.param(ids)}::text[])
      )
      order by tomb.created_at, tomb.id limit 1
    `)
    ).rows;
    if (row) throw new MemberErasedError(row.member_id, new Date(row.erased_at).toISOString());
  }
}

/** Set-based form for derived writers; read surfaces retain their own contract. */
export function memberNotErasedSql(memberId: SQL): SQL {
  return sql`not exists (select 1 from audit_events erased
    where erased.action='member.redacted' and erased.subjects->>'memberId'=(${memberId})::text)`;
}

/** Global ids share one tombstone across every connection of their namespace;
 * instance ids share one across every connection of their kind that reads the
 * same instance (`connectionInstance`: a forum URL, a Circle community), and
 * stay on their connection when the config names no instance (ADR 0016).
 * The scope is the connection's, whatever provenance the identity records, so a
 * caller passes the connection and nothing else. Both shapes probe
 * `identities_connection_external_id_key`.
 * Retained identities and the first erasure audit are the tombstone; no
 * PII copy. Call under the graph fence, as for erasedGuard.
 */
export async function erasedSourceIdentities(
  tx: TenantTx,
  connectionId: string,
  externalIds: Iterable<string>,
): Promise<Map<string, { memberId: string; erasedAt: string }>> {
  const scope = await idScopeWhere(tx, connectionId);
  const result = new Map<string, { memberId: string; erasedAt: string }>();
  for (const ids of chunk([...new Set(externalIds)])) {
    const rows = await tx
      .select({
        externalId: schema.identities.externalId,
        memberId: schema.identities.memberId,
        erasedAt: schema.auditEvents.createdAt,
      })
      .from(schema.identities)
      .innerJoin(
        schema.auditEvents,
        and(
          eq(schema.auditEvents.action, 'member.redacted'),
          sql`${schema.auditEvents.subjects}->>'memberId' = ${schema.identities.memberId}::text`,
        ),
      )
      .where(
        and(
          eq(schema.identities.workspaceId, tx.workspaceId),
          scope,
          inArray(schema.identities.externalId, ids),
        ),
      )
      .orderBy(schema.auditEvents.createdAt, schema.auditEvents.id);
    for (const row of rows) {
      if (!result.has(row.externalId))
        result.set(row.externalId, {
          memberId: row.memberId,
          erasedAt: row.erasedAt.toISOString(),
        });
    }
  }
  return result;
}

/**
 * The connections `idScopeWhere` admits for `connectionId`, as ids: the one
 * connection, every connection reading the same instance, or every
 * connection of the id namespace. For rows that are not identities but are
 * keyed the same way (a forum's topic ids), such as erasure's thread titles.
 */
export async function scopeConnectionIds(tx: TenantTx, connectionId: string): Promise<string[]> {
  const where = await idScopeWhere(tx, connectionId);
  // The predicate is written over `identities.connection_id`; evaluate it for
  // each connection id by naming that column on a one-row derived table.
  const rows = await tx.execute<{ id: string }>(sql`
    select c.id from ${schema.connections} c
    where exists (select 1 from (select c.id as connection_id) ${schema.identities} where ${where})`);
  return rows.rows.map((r) => r.id);
}

/**
 * The connections an external id on `connectionId` names the same account on:
 * the scope a tombstone holds in (`erasedSourceIdentities`) and the scope a
 * twin is found in (`sourceTwins`), as a predicate on `identities`.
 */
export async function idScopeWhere(tx: TenantTx, connectionId: string): Promise<SQL> {
  const [connection] = await tx
    .select({ kind: schema.connections.kind, config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (!connection) throw new Error(`Unknown connection ${connectionId}`);
  const namespace = connectionIdNamespace(connection);
  const instance = namespace === null ? connectionInstance(connection) : null;
  if (namespace === null)
    return instance === null
      ? eq(schema.identities.connectionId, connectionId)
      : /*
         * Every connection of this kind reading the same instance (the same
         * forum, community or network): a second connection to forum A must
         * not bring A's erased user 42 back as somebody new.
         * The comparison is `connectionInstance`'s own, in JS rather than a
         * SQL twin, so http/https, `www.`, a default port and a trailing
         * slash cannot compare differently here and in `updateConnection`.
         * Path case and the query count, and nothing else does.
         * A workspace has a handful of connections of a kind.
         */
        inArray(schema.identities.connectionId, await sameInstanceConnections(tx, instance));
  return inArray(
    schema.identities.connectionId,
    tx
      .select({ id: schema.connections.id })
      .from(schema.connections)
      .where(
        and(
          eq(schema.connections.workspaceId, tx.workspaceId),
          inArray(
            sql<string>`coalesce(${schema.connections.config}->>'connector', ${schema.connections.kind}::text)`,
            idNamespaceSelectors(namespace),
          ),
        ),
      ),
  );
}

/** One of an erased person's accounts held by another, live member. */
export interface SourceTwin {
  identityId: string;
  /** The live member holding it; it is not erased. */
  memberId: string;
}

/**
 * The erased person's accounts that sit on a *different* live member:
 * for each of `memberId`'s identities, every identity with the same external id
 * under the same scope a tombstone holds in (`erasedSourceIdentities`) — a second
 * connection of the same kind, or reading the same forum, that read the same
 * account and that the matcher never joined to this member. Not one on another erased
 * member: that account is already erased with its own member. Call under the
 * graph fence, where `identities.member_id` names no tombstone.
 */
export async function sourceTwins(tx: TenantTx, memberId: string): Promise<SourceTwin[]> {
  const own = await tx
    .select({
      connectionId: schema.identities.connectionId,
      externalId: schema.identities.externalId,
    })
    .from(schema.identities)
    .where(eq(schema.identities.memberId, memberId));
  const byConnection = new Map<string, string[]>();
  for (const row of own)
    byConnection.set(row.connectionId, [
      ...(byConnection.get(row.connectionId) ?? []),
      row.externalId,
    ]);
  const found = new Map<string, string>();
  for (const [connectionId, externalIds] of byConnection) {
    const scope = await idScopeWhere(tx, connectionId);
    for (const ids of chunk(externalIds)) {
      const rows = await tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities)
        .innerJoin(schema.members, eq(schema.members.id, schema.identities.memberId))
        .where(
          and(
            eq(schema.identities.workspaceId, tx.workspaceId),
            scope,
            inArray(schema.identities.externalId, ids),
            ne(schema.identities.memberId, memberId),
            eq(schema.members.status, 'active'),
          ),
        );
      for (const row of rows) found.set(row.id, row.memberId);
    }
  }
  const erased = await erasedGuard(tx, found.values(), 'drop');
  return [...found]
    .filter(([, holder]) => !erased.has(holder))
    .map(([identityId, holder]) => ({ identityId, memberId: holder }))
    .sort((a, b) => a.identityId.localeCompare(b.identityId));
}

/**
 * Which of these identities an erasure redacted as a twin on a live member
 * (`sourceTwins`): named in a `member.redacted` row's `twinIdentityIds`. A
 * result computed before that erasure (a judgment in flight) is discarded for
 * them as it is for an erased member's own accounts. A handful of rows, through
 * the partial index on `member.redacted`.
 */
export async function erasedTwinIdentities(
  tx: TenantTx,
  identityIds: Iterable<string>,
  /** Audit rows of an erasure being resumed: it never finished closing anything. */
  exceptAudits: readonly string[] = [],
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const ids of chunk([...new Set(identityIds)])) {
    const rows = await tx.execute<{ id: string }>(sql`
      select distinct t.id from audit_events a,
        jsonb_array_elements_text(a.subjects -> 'twinIdentityIds') t(id)
      where a.action = 'member.redacted'
        and jsonb_typeof(a.subjects -> 'twinIdentityIds') = 'array'
        and a.id <> all(${sql.param([...exceptAudits])}::uuid[])
        and t.id in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )})
    `);
    for (const row of rows.rows) out.add(row.id);
  }
  return out;
}

/**
 * Which of these identities are erased accounts: on a member with a
 * `member.redacted` row (the erased member, or a holder tombstoned with it),
 * or redacted as a twin on a live member (`erasedTwinIdentities`). For read
 * surfaces that show a link's evidence: erasure clears the lines a link was
 * made on (migration 0159), and a legacy erased link, or one
 * attributed only through a member it named, is withheld here as well.
 */
export async function erasedIdentities(
  tx: TenantTx,
  identityIds: Iterable<string>,
): Promise<Set<string>> {
  const all = [...new Set(identityIds)];
  const out = await erasedTwinIdentities(tx, all);
  for (const ids of chunk(all.filter((id) => !out.has(id)))) {
    const rows = await tx
      .select({ id: schema.identities.id })
      .from(schema.identities)
      .where(
        and(
          inArray(schema.identities.id, ids),
          sql`${schema.identities.memberId} in (select (erased.subjects->>'memberId')::uuid
            from audit_events erased where erased.action = 'member.redacted')`,
        ),
      );
    for (const row of rows) out.add(row.id);
  }
  return out;
}

/**
 * {@link erasedIdentities} as a predicate, for a statement that must leave
 * erased accounts out *before* it limits: dropping them after selecting the
 * newest N decisions would evaluate fewer than asked. True when the account
 * is not on a member with a `member.redacted` row and not named as a redacted
 * twin.
 */
export function notErasedIdentitySql(identityId: SQL, boundedWorkspace?: SQL): SQL {
  // Point callers may correlate the actual outer workspace after disproving
  // its estimate. Keep the general predicate's planner freedom by default.
  const ownerErased = boundedWorkspace
    ? sql`
      select 1 from identities ei cross join lateral (
        select 1 from audit_events tomb where tomb.workspace_id=ei.workspace_id
          and tomb.action='member.redacted' and tomb.subjects->>'memberId'=ei.member_id::text
        offset 0
      ) tomb where ei.workspace_id=${boundedWorkspace} and ei.id=${identityId} offset 0
    `
    : sql`
      select 1 from identities ei join audit_events tomb
        on tomb.action = 'member.redacted' and tomb.subjects->>'memberId' = ei.member_id::text
       where ei.id = ${identityId}`;
  return sql`(not exists (${ownerErased})
    and not exists (
      select 1 from audit_events tomb
       where tomb.action = 'member.redacted'
         ${boundedWorkspace ? sql`and tomb.workspace_id=${boundedWorkspace}` : sql``}
         and jsonb_typeof(tomb.subjects -> 'twinIdentityIds') = 'array'
         and tomb.subjects -> 'twinIdentityIds' ? (${identityId})::text))`;
}

/**
 * Not an erased member: neither one a person asked to be erased, nor a holder
 * an erasure tombstoned with them (`twinOnlyHolders`, whose own
 * `member.redacted` row names the member erased as `tombstoneOf`). Every
 * list, search, headline count, export and feed leaves both out, as a
 * merged-away tombstone is left out (ADR 0016). A read by id still answers,
 * so an operator can see the erasure's audit. Uncorrelated,
 * so the database reads the marker rows once per statement, through the
 * partial index on `member.redacted`, and hashes them: `not in` over a
 * subquery is a hashed subplan, one probe per member. Using `<> all(array(…))`
 * would compare every member with every erased id. The `is not null` keeps
 * `not in` from selecting nobody should a marker row lack its id.
 */
export function notErasureTombstoneSql(memberId: SQL): SQL {
  return sql`(${memberId}) not in (select (tomb.subjects->>'memberId')::uuid from audit_events tomb
    where tomb.action = 'member.redacted' and tomb.subjects->>'memberId' is not null)`;
}

/** Aggregates already know the owner. Hash the erasure sets in the same
 * statement instead of correlating an identity lookup and twin audit scan
 * with every activity row. Exclude nulls so a partial audit cannot poison NOT IN. */
export function notErasedActivitySetSql(memberId: SQL, identityId: SQL): SQL {
  return sql`(${notErasureTombstoneSql(memberId)} and (${identityId})::text not in (
    select twin.id from audit_events tomb
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(tomb.subjects->'twinIdentityIds') = 'array'
        then tomb.subjects->'twinIdentityIds' else '[]'::jsonb end
    ) twin(id)
    where tomb.action = 'member.redacted' and twin.id is not null
  ))`;
}

/**
 * The activity feed's form of the same exclusion: not an
 * erased member's retained activity — every member `notErasureTombstoneSql`
 * leaves out — nor an account's an erasure redacted as a twin on a live
 * member (`twinIdentityIds`), which would show under that member's name.
 * Both are valueless rows. Read once and given to the statement as
 * constants, because `i.member_id` is not unique: against a subquery the
 * planner cannot see which ids it excludes, and in a workspace whose activity
 * comes from a few members it takes "<> any of them" to select nothing and
 * walks the whole feed. `undefined` when nothing has been erased, so the
 * feed's statements need no erasure predicates. Defaults to aliases `a` and
 * `i`; aggregate/filter callers can supply their own column expressions.
 */
export async function notErasedActivitySql(
  tx: TenantTx,
  columns: { memberId: SQL; identityId: SQL } = {
    memberId: sql`i.member_id`,
    identityId: sql`a.identity_id`,
  },
): Promise<SQL | undefined> {
  const rows = (
    await tx.execute<{ member_id: string | null; twins: string[] | null }>(sql`
      select tomb.subjects ->> 'memberId' as member_id,
        case when jsonb_typeof(tomb.subjects -> 'twinIdentityIds') = 'array'
          then array(select jsonb_array_elements_text(tomb.subjects -> 'twinIdentityIds')) end as twins
      from audit_events tomb where tomb.action = 'member.redacted'
    `)
  ).rows;
  const members = [...new Set(rows.flatMap((r) => (r.member_id ? [r.member_id] : [])))].sort();
  const twins = [...new Set(rows.flatMap((r) => r.twins ?? []))].sort();
  const parts: SQL[] = [];
  /*
   * One array literal, one bind parameter: a statement takes at most 65,535
   * parameters, and a workspace with tens of thousands of erasures (each
   * erased member, and each twin) would pass that and fail the whole feed.
   * Planned with its value, as an unnamed statement is, it is still a
   * constant, which Postgres hashes for `<> all`.
   */
  const list = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
  if (members.length > 0) parts.push(sql`${columns.memberId} <> all(${list(members)})`);
  if (twins.length > 0) parts.push(sql`${columns.identityId} <> all(${list(twins)})`);
  return parts.length === 0 ? undefined : sql.join(parts, sql` and `);
}

/** This workspace's connections of `instance.selector` that read the same instance. */
async function sameInstanceConnections(
  tx: TenantTx,
  instance: NonNullable<ReturnType<typeof connectionInstance>>,
): Promise<string[]> {
  const rows = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      config: schema.connections.config,
    })
    .from(schema.connections)
    .where(
      and(
        eq(schema.connections.workspaceId, tx.workspaceId),
        sql`coalesce(${schema.connections.config}->>'connector', ${schema.connections.kind}::text) = ${instance.selector}`,
      ),
    );
  return rows
    .filter((row) => {
      const other = connectionInstance({ kind: row.kind, config: row.config ?? {} });
      return other !== null && sameConnectionInstance(instance, other);
    })
    .map((row) => row.id);
}

/**
 * When a member's personal data was erased, or undefined when it was not.
 * The `member.redacted` audit row is the record of erasure, as for
 * {@link erasedGuard}; the member page reads this to show an erased record as
 * erased rather than as a live profile.
 */
export async function memberErasedAt(tx: TenantTx, memberId: string): Promise<Date | undefined> {
  const [row] = await tx
    .select({ at: sql<Date | string>`min(${schema.auditEvents.createdAt})` })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.action, 'member.redacted'),
        sql`${schema.auditEvents.subjects}->>'memberId' = ${memberId}`,
      ),
    );
  if (row?.at === null || row?.at === undefined) return undefined;
  return row.at instanceof Date ? row.at : new Date(row.at);
}
