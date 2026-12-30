/**
 * Provenance facts an erasure attributes by the write-time rule (ADR 0016).
 *
 * A manual fragment, an `api:<client>` push and a provider's enrichment answer
 * are not a source's account: each is an identity `fragments.ts` mints on a
 * member to carry the fact's provenance (`isProvenanceConnection`). What one
 * of them says was written *about the member it sat on*, at the moment it was
 * written. So a fact written while that member held one of the erased
 * person's accounts may be about the person — an enrichment provider is asked
 * with the member's first strong key, which could be the person's verified
 * address; a person typing a title in reads the golden record built from both
 * people's accounts — and which key or which account it was about is not
 * recorded. It is attributed as a label is: an observation written while its
 * identity was on a member the erasure's scope covers goes; one written while
 * it was on a member holding none of the person's accounts stays.
 *
 * The identity can move after the write: a merge carries the loser's
 * fragments to the survivor, and the undo carries them back with the account
 * they are pinned to. So the member a fact was written against is read from
 * the identity's own membership history (`identityWindows`), not from where it
 * sits now: a fragment written on the survivor of a wrong merge that has since
 * left with the other person's account is still a copy of the person erased.
 *
 * The erased members' own identities are not decided here; every value on
 * them goes.
 *
 * The same classifier decides which twin holders an erasure tombstones with
 * the person (`twinOnlyHolders`): a provenance identity is not an
 * account, so a holder whose only accounts were twins holds nobody else's.
 */
import { MEMBERSHIP_ACTIONS } from '@ocmgr/core';
import {
  type ErasureScope,
  identityWindows,
  membershipRecord,
  schema,
  scopeCovers,
  type TenantTx,
} from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { erasedTwinIdentities, type SourceTwin } from './erasedGuard.js';
import { isProvenanceConnection } from './fragments.js';

const { observations } = schema;

const idList = (ids: readonly string[]) =>
  sql`array(select jsonb_array_elements_text(${JSON.stringify([...ids])}::jsonb))`;

/**
 * The provenance identities that may have been on a member of `scope`: those
 * on one of its members now, and those a membership row moved onto or off one
 * of them (a legacy split names members, not identities, so every identity on
 * the members it split off is read too). Not `exclude` — the identities whose
 * every value goes anyway.
 */
async function candidates(
  tx: TenantTx,
  scope: ErasureScope,
  exclude: ReadonlySet<string>,
): Promise<string[]> {
  const members = new Set(scope.memberIds);
  if (members.size === 0) return [];
  const named = new Set<string>();
  const holders = new Set(members);
  const rows = (
    await tx.execute<{ action: string; subjects: unknown }>(sql`
      select a.action, a.subjects from audit_events a
      where (a.action = 'member.merged'
             and (a.subjects ->> 'loser' = any(${idList([...members])})
                  or a.subjects ->> 'survivor' = any(${idList([...members])})))
        or a.action in (${sql.join(
          MEMBERSHIP_ACTIONS.filter((action) => action !== 'member.merged').map((a) => sql`${a}`),
          sql`, `,
        )})
    `)
  ).rows;
  for (const row of rows) {
    const record = membershipRecord(row.action, row.subjects);
    for (const move of record.moves)
      if (members.has(move.from) || members.has(move.to)) named.add(move.identity);
    const legacy = record.legacy;
    if (legacy?.kind === 'split' && members.has(legacy.from))
      for (const to of legacy.to) holders.add(to);
    if (legacy?.kind === 'identity-split' && members.has(legacy.from)) holders.add(legacy.to);
  }
  const found = (
    await tx.execute<{ id: string; name: string; config: Record<string, unknown> | null }>(sql`
      select i.id, c.name, c.config from identities i
      join connections c on c.id = i.connection_id
      where i.member_id = any(${idList([...holders])}::uuid[])
         or i.id = any(${idList([...named])}::uuid[])
    `)
  ).rows;
  return found
    .filter(
      (row) =>
        !exclude.has(row.id) &&
        isProvenanceConnection({ name: row.name, config: row.config ?? {} }),
    )
    .map((row) => row.id)
    .sort();
}

/**
 * The observations written while their provenance identity sat on a member the
 * scope covers. The redactor uses the same IDs to clear gateway copies and the
 * original facts, under the graph lock in the erasure's first transaction.
 */
export async function windowedProvenanceObservations(
  tx: TenantTx,
  scope: ErasureScope,
  exclude: ReadonlySet<string>,
): Promise<string[]> {
  const ids = await candidates(tx, scope, exclude);
  if (ids.length === 0) return [];
  const windows = await identityWindows(tx, ids);
  const gone: string[] = [];
  for (const slice of chunk(ids)) {
    const rows = await tx
      .select({
        id: observations.id,
        identityId: observations.identityId,
        createdAt: observations.createdAt,
      })
      .from(observations)
      .where(and(inArray(observations.identityId, slice), isNull(observations.redactedAt)));
    for (const row of rows) {
      const at = row.createdAt.getTime();
      const copy = windows.some(
        (w) =>
          w.identityId === row.identityId &&
          (w.from === null || at >= w.from.getTime()) &&
          (w.to === null || at <= w.to.getTime()) &&
          scopeCovers(scope, w.memberId, row.createdAt),
      );
      if (copy) gone.push(row.id);
    }
  }
  return gone;
}

/** What an emptied fact said, on which account, and when it was written. */
export interface SaidFact {
  identityId: string;
  field: string;
  value: string;
  /** As Postgres prints it, to the microsecond. */
  at: string;
}

/** Empties the facts, and says from when each identity held one of them, and what they said. */
export async function eraseWindowedProvenance(tx: TenantTx, gone: string[], now: Date) {
  const since = new Map<string, Date>();
  /** In memory only, for `eraseCorrectedFrom`. */
  const said: SaidFact[] = [];
  let count = 0;
  for (const slice of chunk(gone)) {
    const rows = await tx
      .select({
        identityId: observations.identityId,
        field: observations.field,
        value: observations.value,
        valueNorm: observations.valueNorm,
        createdAt: observations.createdAt,
        at: sql<string>`${observations.createdAt}::text`,
      })
      .from(observations)
      .where(and(inArray(observations.id, slice), isNull(observations.redactedAt)));
    const emptied = await tx
      .update(observations)
      .set({ value: null, valueNorm: null, redactedAt: now })
      .where(and(inArray(observations.id, slice), isNull(observations.redactedAt)))
      .returning({ id: observations.id });
    count += emptied.length;
    for (const r of rows) {
      for (const value of new Set([r.value?.trim(), r.valueNorm?.trim()]))
        if (value) said.push({ identityId: r.identityId, field: r.field, value, at: r.at });
      const first = since.get(r.identityId);
      if (first === undefined || r.createdAt < first) since.set(r.identityId, r.createdAt);
    }
  }
  return { observations: count, since, said };
}

/**
 * A twin's holder whose every account was a twin of the person erased, and
 * so is tombstoned with them, with every identity it carries: the twins and
 * the provenance identities (manual, `api:`, enrichment facts) written about
 * it, all of which go.
 */
export interface TombstonedHolder {
  memberId: string;
  identityIds: string[];
}

/**
 * The holders of `twins` that hold no account of anybody else's: every
 * identity on them is one of the twins, a provenance identity
 * (`isProvenanceConnection`, which is not an account), or an account an
 * earlier erasure already redacted as a twin (`erasedTwinIdentities`), which
 * is valueless and nobody's any more. So a holder left holding
 * only such accounts is tombstoned with the person when it is next met: the
 * one holding two erased people's twins, at the second erasure, and the one an
 * earlier erasure or a split left holding only the twin, when the same person
 * is erased again. The earlier erasure's windows stay closed: the caller does
 * not give its twins to `erasureSubjects` as accounts. Under the graph fence.
 */
export async function twinOnlyHolders(
  tx: TenantTx,
  twins: readonly SourceTwin[],
): Promise<TombstonedHolder[]> {
  const twinIds = new Set(twins.map((t) => t.identityId));
  const holders = [...new Set(twins.map((t) => t.memberId))].sort();
  const out: TombstonedHolder[] = [];
  for (const holder of holders) {
    const rows = await tx
      .select({
        id: schema.identities.id,
        name: schema.connections.name,
        config: schema.connections.config,
      })
      .from(schema.identities)
      .innerJoin(schema.connections, eq(schema.connections.id, schema.identities.connectionId))
      .where(eq(schema.identities.memberId, holder));
    const accounts = rows.filter(
      (r) => !isProvenanceConnection({ name: r.name, config: r.config ?? {} }),
    );
    const others = accounts.filter((r) => !twinIds.has(r.id)).map((r) => r.id);
    const valueless =
      others.length === 0 ? new Set<string>() : await erasedTwinIdentities(tx, others);
    if (accounts.length > 0 && others.every((id) => valueless.has(id)))
      out.push({ memberId: holder, identityIds: rows.map((r) => r.id).sort() });
  }
  return out;
}
