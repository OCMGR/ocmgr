import { connectionIdNamespace } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { idScopeWhere, scopeConnectionIds } from './erasedGuard.js';

const KEY = 'slack:actors';
const MAX_ACTORS = 2000;

/** Bounded account-key lookup, including erased twins on otherwise live holders.
 * Called under the graph fence. No second tombstone copy is retained. */
export async function erasedSlackActors(
  tx: TenantTx,
  connectionId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const keys = [...new Set(ids)];
  if (!keys.length) return new Set();
  if (keys.length > MAX_ACTORS) throw new Error('Slack actor cache exceeds its bound');
  const scope = await idScopeWhere(tx, connectionId);
  // Materialize only the indexed candidate identities before checking audit
  // markers. Correlating the general erasure guard here makes RLS plans probe
  // the entire tenant audit slice once per candidate (up to 2,000 times).
  const rows = await tx.execute<{ external_id: string }>(sql`
    with candidates as materialized (
      select identities.id, identities.member_id, identities.external_id from identities
      where identities.workspace_id=${tx.workspaceId}::uuid
        and identities.external_id=any(${sql.param(keys)}::text[])
        and ${scope}
    ), markers as materialized (
      select subjects from audit_events
      where workspace_id=${tx.workspaceId}::uuid and action='member.redacted'
        and (subjects->>'memberId' in (select member_id::text from candidates)
          or (jsonb_typeof(subjects->'twinIdentityIds')='array'
            and subjects->'twinIdentityIds' ?| array(select id::text from candidates)))
    ), erased_keys as (
      select subjects->>'memberId' as member_id from markers
    ), erased_twins as (
      select jsonb_array_elements_text(subjects->'twinIdentityIds') as identity_id
      from markers where jsonb_typeof(subjects->'twinIdentityIds')='array'
    )
    select distinct candidates.external_id from candidates
    where candidates.member_id::text in (select member_id from erased_keys)
       or candidates.id::text in (select identity_id from erased_twins)
  `);
  return new Set(rows.rows.map((row) => row.external_id));
}

/** A late provider lookup must not recreate a cache entry after erasure. */
export async function withoutErasedSlackActors(
  tx: TenantTx,
  connectionId: string,
  store: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const cache = store[KEY];
  if (
    !cache ||
    typeof cache !== 'object' ||
    !('entries' in cache) ||
    !cache.entries ||
    typeof cache.entries !== 'object' ||
    Array.isArray(cache.entries)
  )
    return store;
  const [connection] = await tx
    .select({ kind: schema.connections.kind, config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (!connection || connectionIdNamespace(connection) !== 'slack') return store;
  const erased = await erasedSlackActors(tx, connectionId, Object.keys(cache.entries));
  if (!erased.size) return store;
  return {
    ...store,
    [KEY]: {
      ...cache,
      entries: Object.fromEntries(Object.entries(cache.entries).filter(([id]) => !erased.has(id))),
    },
  };
}

/** Derived cleanup uses existing app-role grants. Invalidate affected snapshots
 * and their revision fence so an in-flight writer cannot undo erasure. */
export async function eraseSlackActorCaches(
  tx: TenantTx,
  identityIds: readonly string[],
): Promise<void> {
  const scopes = new Set<string>();
  for (const ids of chunk(identityIds)) {
    const rows = await tx
      .selectDistinct({
        connectionId: schema.identities.connectionId,
        kind: schema.connections.kind,
        config: schema.connections.config,
      })
      .from(schema.identities)
      .innerJoin(schema.connections, eq(schema.connections.id, schema.identities.connectionId))
      .where(inArray(schema.identities.id, ids));
    for (const row of rows) {
      if (connectionIdNamespace(row) !== 'slack' || scopes.has(row.connectionId)) continue;
      for (const id of await scopeConnectionIds(tx, row.connectionId)) scopes.add(id);
    }
  }
  for (const ids of chunk([...scopes])) {
    const changed = await tx
      .update(schema.pieceStore)
      .set({ value: null })
      .where(
        and(
          inArray(schema.pieceStore.connectionId, ids),
          eq(schema.pieceStore.key, KEY),
          sql`${schema.pieceStore.value} is not null`,
        ),
      )
      .returning({ connectionId: schema.pieceStore.connectionId });
    if (changed.length)
      await tx
        .update(schema.pieceStates)
        .set({ revision: sql`revision+1` })
        .where(
          inArray(
            schema.pieceStates.connectionId,
            changed.map((row) => row.connectionId),
          ),
        );
  }
}
