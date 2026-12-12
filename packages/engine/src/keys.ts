/**
 * Blocking keys: `identity_keys` is rebuilt per identity from its observations
 * with core's `blockingKeys`; `identity_key_counts` tracks those writes and
 * drives caps and rarity scaling.
 */
import {
  BLOCKING_KEY_VERSION,
  blockingKeys,
  companyDomainFromEmail,
  type Identity,
  type IdentityKey,
} from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import {
  invalidateEmployerCounts,
  moveEmployerCounts,
  rebuildEmployerCounts,
} from './employer-counts.js';
import { type IdentityScope, loadIdentities } from './load.js';

const { identityKeys, identityKeyCounts, observations, workspaceSettings } = schema;

/** Corporate domains on more identities than `threshold`; freemail is never a domain. */
export async function excludedDomains(tx: TenantTx, threshold = 500): Promise<Set<string>> {
  const rows = await tx
    .select({
      domain: sql<string>`split_part(${observations.valueNorm}, '@', 2)`,
      n: sql<number>`count(distinct ${observations.identityId})::int`,
    })
    .from(observations)
    .where(
      sql`${observations.field} in ('email', 'commit_email') and ${observations.valueNorm} like '%@%'`,
    )
    .groupBy(sql`1`)
    .having(sql`count(distinct ${observations.identityId}) > ${threshold}`);
  const out = new Set<string>();
  for (const r of rows) {
    const d = companyDomainFromEmail(`x@${r.domain}`);
    if (d !== null) out.add(d);
  }
  return out;
}

/**
 * `excludedDomains` for the per-delivery paths (inbound webhooks and piece
 * deliveries), remembered per workspace for a minute. The full answer is one
 * aggregate over every email observation in the workspace, and those paths ask
 * it once per delivery while holding the graph fence. Caching bounds that
 * repeated work as the community grows. A domain crosses the 500-identity
 * threshold gradually, so a minute-old answer keys at most a
 * minute of deliveries the way the delivery before the crossing was keyed, and
 * `BLOCKING_CAPS` already stops a key that common from being used.
 */
const EXCLUDED_TTL_MS = 60_000;
const excludedMemo = new Map<string, { at: number; value: Set<string> }>();

export async function recentExcludedDomains(
  tx: TenantTx,
  now: () => number = Date.now,
): Promise<Set<string>> {
  const at = now();
  const hit = excludedMemo.get(tx.workspaceId);
  if (hit && at - hit.at < EXCLUDED_TTL_MS && at >= hit.at) return hit.value;
  const value = await excludedDomains(tx);
  excludedMemo.set(tx.workspaceId, { at, value });
  return value;
}

/** Tests only: forget every remembered answer. */
export function forgetExcludedDomains(): void {
  excludedMemo.clear();
}

export interface RebuildKeysOptions {
  excludedDomains?: ReadonlySet<string>;
  /**
   * `false` only for the version-behind walk, which marks the workspace's counts
   * pending, writes its pages without moving them, and ends by re-counting
   * every value (`rebaselineKeyCounts`): deltas there would be work the
   * re-count throws away. Every other writer moves the counts.
   */
  adjustCounts?: boolean;
  /** How one identity's keys are derived. Core's `blockingKeys`; a test may make it throw. */
  keyer?: (identity: Identity, options: { excludedDomains: ReadonlySet<string> }) => IdentityKey[];
}

export interface RebuildKeysResult {
  identities: number;
  keys: number;
  /**
   * Identities whose keys could not all be derived: their rows are written at
   * the current version from whichever observations could be keyed alone,
   * so one bad value never holds a
   * workspace behind. Ids only, never a value.
   */
  unkeyable: string[];
  /**
   * Identities whose derivation completed with zero keys (a one-word name, a
   * short handle): legitimately keyless, not a failure, so they are marked
   * done at this version (`identities.keys_version`) but not recorded as
   * unkeyable. Ids only.
   */
  keyless: string[];
}

/**
 * One identity's keys, and whether all of them could be derived. A keyer that
 * throws on the identity is asked again one observation at a time, and what
 * it can key alone is kept: keys that need two observations (`domain_name`)
 * are lost for that identity until it is fixed, and nothing else is.
 */
function keysOf(
  identity: Identity,
  keyer: NonNullable<RebuildKeysOptions['keyer']>,
  excluded: ReadonlySet<string>,
): { keys: IdentityKey[]; complete: boolean } {
  try {
    return { keys: keyer(identity, { excludedDomains: excluded }), complete: true };
  } catch {
    const keys = new Map<string, IdentityKey>();
    for (const o of identity.observations) {
      try {
        for (const k of keyer({ ...identity, observations: [o] }, { excludedDomains: excluded })) {
          keys.set(`${k.kind}\u0000${k.value}`, k);
        }
      } catch {
        // This observation cannot be keyed; the rest still can.
      }
    }
    return { keys: [...keys.values()], complete: false };
  }
}

type Moved = { kind: string; value: string; n: number };

/** Run `fn` under a savepoint: rolled back to on error, released on success. */
async function savepoint<T>(tx: TenantTx, fn: () => Promise<T>): Promise<T> {
  await tx.execute(sql`savepoint rebuild_keys`);
  try {
    const out = await fn();
    await tx.execute(sql`release savepoint rebuild_keys`);
    return out;
  } catch (err) {
    await tx.execute(sql`rollback to savepoint rebuild_keys`);
    throw err;
  }
}

/**
 * A database refusal of the data itself: SQLSTATE class 22 (a value it cannot
 * store) or 54 (a program limit, "index row size … exceeds"). Retrying the
 * same value cannot help, so the writer goes round it. Anything else
 * (deadlock, timeout, a lost connection) propagates.
 */
function refusedValue(err: unknown): boolean {
  // The first SQLSTATE in the cause chain (as errors.ts's pgError reads it;
  // not imported, because errors.ts reaches this module through
  // key-version.ts and the engine's import cycles are ratcheted).
  let code = '';
  for (
    let e: unknown = err;
    typeof e === 'object' && e !== null;
    e = (e as { cause?: unknown }).cause
  ) {
    const c = (e as { code?: unknown }).code;
    if (typeof c === 'string' && /^[0-9A-Z]{5}$/.test(c)) {
      code = c;
      break;
    }
  }
  return code.startsWith('22') || code.startsWith('54');
}

/** Replace these identities' rows with their derived keys; the rows Postgres deleted and wrote. */
async function writeKeys(
  tx: TenantTx,
  identities: readonly Identity[],
  keysFor: (identity: Identity) => { keys: IdentityKey[] },
  result: RebuildKeysResult,
): Promise<Moved[]> {
  const moved: Moved[] = [];
  // Every row carries the version of the forms that wrote it.
  const rows = identities.flatMap((identity) =>
    keysFor(identity).keys.map((k) => ({
      identityId: k.identityId,
      kind: k.kind,
      value: k.value,
      keyVersion: BLOCKING_KEY_VERSION,
    })),
  );
  // Delete only rows the new derivation no longer holds, or holds at an older
  // version. Most pages re-touch accounts whose keys did not change (every
  // author of a message batch), and rewriting those moved every count twice.
  // Postgres compares the stored forms, so a value it normalises on input
  // (a lone surrogate) still matches its stored row.
  const removed = await tx.execute<{ kind: IdentityKey['kind']; value: string }>(sql`
    delete from ${identityKeys} k
    where k.identity_id = any(${sql.param(identities.map((i) => i.id))}::uuid[])
      and (k.key_version is distinct from ${BLOCKING_KEY_VERSION}
        or not exists (
          select 1 from unnest(
            ${sql.param(rows.map((r) => r.identityId))}::uuid[],
            ${sql.param(rows.map((r) => r.kind))}::text[],
            ${sql.param(rows.map((r) => r.value))}::text[]
          ) as d(identity_id, kind, value)
          where d.identity_id = k.identity_id and d.kind = k.kind::text and d.value = k.value))
    returning k.kind, k.value`);
  for (const r of removed.rows) moved.push({ kind: r.kind, value: r.value, n: -1 });
  let keys = 0;
  for (const part of chunk(rows)) {
    // `do nothing`: two derived values that are one stored value write one
    // row, and the counts move by what was written.
    const written = await tx
      .insert(identityKeys)
      .values(part)
      .onConflictDoNothing()
      .returning({ kind: identityKeys.kind, value: identityKeys.value });
    keys += written.length;
    for (const r of written) moved.push({ kind: r.kind, value: r.value, n: 1 });
  }
  result.keys += keys;
  return moved;
}

/** The last resort for one identity: its old rows deleted, then each key on its own. */
async function writeKeysOneByOne(
  tx: TenantTx,
  identity: Identity,
  keys: readonly IdentityKey[],
  result: RebuildKeysResult,
): Promise<Moved[]> {
  const moved = await writeKeys(tx, [identity], () => ({ keys: [] }), result);
  for (const k of keys) {
    try {
      moved.push(...(await savepoint(tx, () => writeKeysKeep(tx, identity, k, result))));
    } catch (err) {
      if (!refusedValue(err)) throw err;
    }
  }
  return moved;
}

async function writeKeysKeep(
  tx: TenantTx,
  identity: Identity,
  k: IdentityKey,
  result: RebuildKeysResult,
): Promise<Moved[]> {
  const written = await tx
    .insert(identityKeys)
    .values({
      identityId: identity.id,
      kind: k.kind,
      value: k.value,
      keyVersion: BLOCKING_KEY_VERSION,
    })
    .onConflictDoNothing()
    .returning({ kind: identityKeys.kind, value: identityKeys.value });
  result.keys += written.length;
  return written.map((r) => ({ kind: r.kind, value: r.value, n: 1 }));
}

/**
 * Replace the blocking keys of the given identities (or all) from their
 * observations. By default, move `identity_key_counts` in the same transaction:
 * minus one for every row deleted, plus one for every row written
 * (`applyCountDeltas`).
 *
 * Every writer of `identity_keys` comes through here (ingest, avatars,
 * fragments, inbound, migration, the compat push, erasure, the key-version
 * walk). Ordinary writes keep counts equal to a GROUP BY over the keys at
 * every commit; the version-behind walk marks them pending until its final
 * recount. Without those updates, a queue-only install's counts would drift
 * and common values could score as rare, risking wrong merges.
 */
export async function rebuildKeys(
  tx: TenantTx,
  scope: IdentityScope,
  options: RebuildKeysOptions = {},
): Promise<RebuildKeysResult> {
  const identities = await loadIdentities(tx, scope);
  const result: RebuildKeysResult = {
    identities: identities.length,
    keys: 0,
    unkeyable: [],
    keyless: [],
  };
  const excluded = options.excludedDomains ?? new Set<string>();
  const keyer = options.keyer ?? blockingKeys;
  // What the statements below actually deleted and wrote, as Postgres
  // returned it. Never added up here: two JavaScript strings can be one
  // stored value (a lone surrogate is stored as U+FFFD), so the sum is
  // Postgres's (`applyCountDeltas`).
  const moved: Moved[] = [];
  const keyed = new Map<string, { keys: IdentityKey[]; complete: boolean }>();
  const keysFor = (identity: Identity) => {
    let derived = keyed.get(identity.id);
    if (derived === undefined) {
      derived = keysOf(identity, keyer, excluded);
      keyed.set(identity.id, derived);
    }
    return derived;
  };
  for (const slice of chunk(identities, 200)) {
    // Each slice runs under a savepoint so a value the database refuses
    // cannot block an ingest page or key-version walk on every attempt.
    // A refused slice is retried an identity at a time; each identity keeps
    // whatever keys the database accepts and is reported unkeyable if any
    // are refused.
    try {
      moved.push(...(await savepoint(tx, () => writeKeys(tx, slice, keysFor, result))));
    } catch (err) {
      if (!refusedValue(err)) throw err;
      for (const identity of slice) {
        try {
          moved.push(...(await savepoint(tx, () => writeKeys(tx, [identity], keysFor, result))));
        } catch (inner) {
          if (!refusedValue(inner)) throw inner;
          moved.push(...(await writeKeysOneByOne(tx, identity, keysFor(identity).keys, result)));
          if (!result.unkeyable.includes(identity.id)) result.unkeyable.push(identity.id);
        }
      }
    }
  }
  for (const [id, derived] of keyed) {
    if (!derived.complete && !result.unkeyable.includes(id)) result.unkeyable.push(id);
    else if (derived.complete && derived.keys.length === 0) result.keyless.push(id);
  }
  if (options.adjustCounts !== false) await applyCountDeltas(tx, moved);
  // Commit the completion marker with the keys and their counts, for the only
  // identities the startup probe can see: those left without a key row (a
  // complete zero-key derivation, or one whose every key was refused). An
  // identity with key rows needs no marker, so an ingest page writes no extra
  // `identities` row for it. New evidence still rebuilds a marked identity,
  // because every ingest writer calls this for the identities it touched.
  const marked = [...result.keyless, ...result.unkeyable];
  for (const part of chunk(marked)) {
    await tx.execute(sql`update ${schema.identities} set keys_version = ${BLOCKING_KEY_VERSION}
      where id = any(${sql.param(part)}::uuid[])
        and keys_version is distinct from ${BLOCKING_KEY_VERSION}::int
        and not exists (select 1 from ${identityKeys} k where k.identity_id = ${schema.identities.id})`);
  }
  // Only failures go on the workspace's diagnostic record. Zero-key identities
  // are ordinary, and an upsert of the one settings row per page would make
  // concurrent ingest pages of a workspace wait on each other until commit.
  if (result.unkeyable.length > 0) await recordUnkeyable(tx, result.unkeyable);
  return result;
}

/**
 * Add identities to the workspace's record of the ones a key writer could
 * not fully key (`workspace_settings.matching.unkeyableIdentityIds`), which
 * `get_ops_status` reports. Every writer comes through `rebuildKeys`, so an
 * ingest page's unkeyable account is recorded as
 * a walk's is, and the record accumulates (distinct ids, at most a thousand)
 * rather than being replaced by whichever walk ran last. Ids only: which
 * accounts to look at, never what they hold. A diagnostic: nothing reads it
 * to decide anything.
 */
async function recordUnkeyable(tx: TenantTx, ids: readonly string[]): Promise<void> {
  const fresh = sql`${sql.param([...ids])}::text[]`;
  await tx.execute(sql`
    insert into ${workspaceSettings} (matching)
    values (jsonb_build_object('unkeyableIdentityIds', to_jsonb(${fresh})))
    on conflict (workspace_id) do update set matching = ${workspaceSettings}.matching
      || jsonb_build_object('unkeyableIdentityIds', (
        select coalesce(jsonb_agg(x order by x), '[]'::jsonb) from (
          select distinct x from (
            select jsonb_array_elements_text(
              coalesce(${workspaceSettings}.matching -> 'unkeyableIdentityIds', '[]'::jsonb)) as x
            union select unnest(${fresh})
          ) u order by x limit 1000) d))`);
}

/**
 * Add the deltas to their count rows, never below zero, by upsert on
 * `(workspace_id, kind, value)`.
 *
 * Summed **in SQL**, `group by` before the upsert: an `INSERT … ON CONFLICT DO
 * UPDATE` may touch a row once. JavaScript strings can represent the same
 * stored value when a lone surrogate becomes U+FFFD (`B\ud83a` written, `B�`
 * read back). Summing in JavaScript could therefore fail with "cannot affect
 * row a second time" on every attempt. Rows are upserted in key order, so two
 * writers lock count rows in one order.
 *
 * An upsert because the arbiter is the primary key itself:
 * `blocking_key_kind`'s `=` is not leakproof, so a join or an `UPDATE … FROM`
 * on `kind` cannot probe that index under row security. A count that
 * reaches zero (or below: a value whose rows were never counted) is deleted,
 * so the table holds exactly the GROUP BY and no value nobody holds; an
 * erased address is one (`redact.test.ts`).
 */
async function applyCountDeltas(
  tx: TenantTx,
  deltas: readonly { kind: string; value: string; n: number }[],
): Promise<void> {
  for (const part of chunk(deltas, 20_000)) {
    const upserted = await tx.execute<{
      row: string;
      kind: string;
      value: string;
      n: number;
      delta: number;
    }>(sql`
      with changes as materialized (
        select u.kind::blocking_key_kind as kind, u.value, sum(u.n)::int as delta
        from unnest(${sql.param(part.map((d) => d.kind))}::text[], ${sql.param(part.map((d) => d.value))}::text[], ${sql.param(part.map((d) => d.n))}::int[]) as u(kind, value, n)
        group by 1, 2 having sum(u.n) <> 0
      ), written as (
        insert into ${identityKeyCounts} (kind, value, n)
        select kind, value, delta from changes order by kind, value
        on conflict (workspace_id, kind, value) do update
          set n = ${identityKeyCounts.n} + excluded.n, refreshed_at = now()
        returning ctid::text as row, kind, value, n
      ) select written.*, changes.delta from written join changes using (kind, value)`);
    await moveEmployerCounts(tx, upserted.rows);
    // A value nobody holds any more has no count row: an erased address
    // must not survive as a count's key (and a value whose rows were never
    // counted must not go negative). By ctid: these rows are this
    // statement's, locked until commit, and a tid scan needs no key compare.
    const empty = upserted.rows.filter((r) => r.n <= 0).map((r) => r.row);
    if (empty.length > 0)
      await tx.execute(
        sql`delete from ${identityKeyCounts} where ctid = any(${sql.param(empty)}::tid[])`,
      );
  }
}

/** One GROUP BY over `identity_keys` into `identity_key_counts`. */
export async function refreshKeyCounts(tx: TenantTx): Promise<{ values: number }> {
  // Replace the key counts and their employer-domain projection atomically.
  await lockWorkspace(tx, 'exclusive', 'keys.counts');
  await invalidateEmployerCounts(tx);
  await tx.delete(identityKeyCounts);
  const res = await tx.execute(sql`
    insert into ${identityKeyCounts} (kind, value, n)
    select kind, value, count(*)::int from ${identityKeys} group by kind, value
  `);
  await rebuildEmployerCounts(tx);
  return { values: res.rowCount ?? 0 };
}
