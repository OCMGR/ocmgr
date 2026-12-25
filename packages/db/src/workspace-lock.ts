import { sql } from 'drizzle-orm';
import { type FenceSite, fenceAcquired, fenceFailed, fenceTryBusy } from './fence-telemetry.js';
import { inSet } from './in-set.js';
import { members } from './schema/index.js';
import type { TenantTx } from './tenant.js';

export type GraphFenceMode = 'exclusive' | 'shared';
/** Shared by both fences; vault keeps re-exporting the same public class. */
export class FenceUpgradeError extends Error {
  constructor(workspaceId: string, fence: 'vault' | 'graph' = 'vault') {
    super(
      `Cannot upgrade the ${fence} fence from shared to exclusive for workspace ${workspaceId}; take exclusive before any shared access`,
    );
    this.name = 'FenceUpgradeError';
  }
}
const pendingFences = new WeakMap<TenantTx, Promise<GraphFenceMode | undefined>>();

export async function heldGraphFence(tx: TenantTx): Promise<GraphFenceMode | undefined> {
  const { rows } = await tx.execute<{ held: string | null }>(
    sql`select pg_catalog.current_setting('ocmgr.graph_fence', true) as held`,
  );
  const workspace = tx.workspaceId.toLowerCase();
  if (rows[0]?.held === `exclusive:${workspace}`) return 'exclusive';
  if (rows[0]?.held === `shared:${workspace}`) return 'shared';
  return undefined;
}

/**
 * Graph mutation fence (ADR 0053), exclusive by default. Shared users include
 * ingest, matching, profile and rank refreshes, logos, piece storage, community
 * actions, outbox reservations, routing evaluation and ordinary sink delivery.
 * Sink redact/dissolve remain exclusive. Acquire before data writes. Transaction-local
 * `ocmgr.graph_fence` follows nested handles and savepoint rollback; shared
 * under exclusive is sufficient, exclusive under shared throws FenceUpgradeError.
 * Record modes only after acquiring the physical lock. Coalesce in-flight calls
 * per handle, but never cache ownership: raw savepoints can roll back on that
 * very same handle. Order: vault fence → graph fence → matcher lock → member
 * rows in UUID order → other row locks (segment definitions also in UUID order).
 * Ordinary reads and row-fenced OAuth refresh take neither workspace fence.
 */
export async function lockWorkspace(
  tx: TenantTx,
  mode: GraphFenceMode = 'exclusive',
  site: FenceSite = 'other',
): Promise<void> {
  await acquireGraphFence(tx, mode, site);
}

/** Background work can yield without tying up a pool connection.
 * A miss records no ownership; callers must leave the transaction and retry. */
export async function tryLockWorkspace(
  tx: TenantTx,
  mode: GraphFenceMode = 'exclusive',
  site: FenceSite = 'other',
): Promise<boolean> {
  return (await acquireGraphFence(tx, mode, site, true)) !== undefined;
}

/** Accept either held mode; an uncomposed writer still defaults to exclusive.
 * Return the acquired mode so a local write guard needs no second query.
 * The result must not be cached across savepoint rollbacks. */
export async function requireGraphFence(
  tx: TenantTx,
  site: FenceSite = 'other',
): Promise<GraphFenceMode> {
  const mode = await acquireGraphFence(tx, 'held', site);
  // Only a no-wait acquisition can return without ownership.
  if (mode === undefined) throw new Error('Graph fence acquisition returned no mode');
  return mode;
}

async function acquireGraphFence(
  tx: TenantTx,
  mode: GraphFenceMode | 'held',
  site: FenceSite = 'other',
  tryOnly = false,
): Promise<GraphFenceMode | undefined> {
  const pending = pendingFences.get(tx);
  if (pending) {
    const held = await pending;
    if (held === undefined) {
      if (pendingFences.get(tx) === pending) pendingFences.delete(tx);
      return acquireGraphFence(tx, mode, site, tryOnly);
    }
    if (mode === 'held' || held === 'exclusive' || held === mode) return held;
    throw new FenceUpgradeError(tx.workspaceId, 'graph');
  }
  const workspace = tx.workspaceId.toLowerCase();
  const shared = `shared:${workspace}`;
  const exclusive = `exclusive:${workspace}`;
  const started = performance.now();
  const acquisition = tryOnly
    ? sql`select tag, case when tag = ${shared}
        then pg_catalog.pg_try_advisory_xact_lock_shared(20260906, pg_catalog.hashtext((${workspace}::uuid)::text))
        else pg_catalog.pg_try_advisory_xact_lock(20260906, pg_catalog.hashtext((${workspace}::uuid)::text))
      end as acquired from wanted`
    : sql`select tag, true as acquired,
        public.lock_workspace(${workspace}::uuid, tag = ${shared}) from wanted`;
  const acquiring = tx
    .execute(sql`
    with previous as (
      select pg_catalog.current_setting('ocmgr.graph_fence', true) as held
    ), wanted as (
      select case when held = ${exclusive} then ${exclusive}
        when ${mode === 'held'} and held = ${shared} then ${shared}
        else ${mode === 'shared' ? shared : exclusive}::text end as tag
      from previous
      where ${mode !== 'exclusive'} or held is distinct from ${shared}
    ), acquired as materialized (
      ${acquisition}
    )
    select case when acquired then pg_catalog.set_config('ocmgr.graph_fence', tag, true)
      else null end as held from acquired
  `)
    .then(({ rows }) => {
      if (!rows.length) throw new FenceUpgradeError(tx.workspaceId, 'graph');
      if (rows[0]?.held === null) {
        fenceTryBusy('graph', mode === 'shared' ? 'shared' : 'exclusive', site);
        return undefined;
      }
      const effective = rows[0]?.held === shared ? ('shared' as const) : ('exclusive' as const);
      fenceAcquired('graph', effective, site, started);
      return effective;
    })
    .catch((error: unknown) => {
      if (!(error instanceof FenceUpgradeError))
        fenceFailed('graph', mode === 'shared' ? 'shared' : 'exclusive', site, started);
      throw error;
    });
  pendingFences.set(tx, acquiring);
  try {
    return await acquiring;
  } finally {
    if (pendingFences.get(tx) === acquiring) pendingFences.delete(tx);
  }
}

/** A no-wait member lock found a row held by another writer. Nothing was
 * written: the caller's transaction is aborted and must be left, then retried. */
export class MembersBusyError extends Error {
  constructor() {
    super('Member rows are held by another writer; retry the transaction later');
    this.name = 'MembersBusyError';
  }
}

function lockNotAvailable(error: unknown): boolean {
  for (
    let e: unknown = error, depth = 0;
    typeof e === 'object' && e !== null && depth < 8;
    e = (e as { cause?: unknown }).cause, depth++
  )
    if ((e as { code?: unknown }).code === '55P03') return true;
  return false;
}

/** Lock the complete member set before touching dependent rows. Re-read identity
 * ownership afterwards; the caller must retry if that ownership has moved. */
export async function lockMembers(
  tx: TenantTx,
  ids: readonly string[],
  mode: 'no key update' | 'update' = 'no key update',
  options: { noWait?: boolean; timeoutMs?: number } = {},
): Promise<void> {
  const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
  if (!unique.length) return;
  const timeout = options.noWait ? undefined : options.timeoutMs;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0))
    throw new Error('Member lock timeout must be a positive integer');
  let previousTimeout: string | undefined;
  if (timeout !== undefined) {
    const { rows } = await tx.execute<{ timeout: string }>(
      sql`select current_setting('lock_timeout') as timeout`,
    );
    previousTimeout = rows[0]?.timeout ?? '0';
    await tx.execute(sql`select set_config('lock_timeout', ${`${timeout}ms`}, true)`);
  }
  const query = tx
    .select({ id: members.id })
    .from(members)
    .where(inSet(members.id, unique, 'uuid'))
    .orderBy(members.id);
  try {
    // NOWAIT: a convoy behind one hot member must not also hold this
    // transaction's fences and earlier member rows while it waits (ADR 0053).
    await (options.noWait ? query.for(mode, { noWait: true }) : query.for(mode));
  } catch (error) {
    // A failure aborts the attempt; rollback restores its transaction-local setting.
    if ((options.noWait || timeout !== undefined) && lockNotAvailable(error))
      throw new MembersBusyError();
    throw error;
  }
  if (previousTimeout !== undefined)
    await tx.execute(sql`select set_config('lock_timeout', ${previousTimeout}, true)`);
}

/** Background work: take the whole set or report busy, without waiting and
 * without aborting the transaction (SKIP LOCKED, where NOWAIT raises). A false
 * result may leave some of the rows locked; the caller writes nothing, leaves
 * its transaction and comes back later. An id with no row also reads as busy. */
export async function tryLockMembers(
  tx: TenantTx,
  ids: readonly string[],
  mode: 'no key update' | 'update' = 'no key update',
): Promise<boolean> {
  const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
  if (!unique.length) return true;
  const locked = await tx
    .select({ id: members.id })
    .from(members)
    .where(inSet(members.id, unique, 'uuid'))
    .orderBy(members.id)
    .for(mode, { skipLocked: true });
  return locked.length === unique.length;
}

/** ADR 0053: one matcher writer per workspace, independent of ingest. Always
 * acquire after the graph fence and before the complete ordered member set.
 * The two-integer namespace is separate from migrations and pg-boss locks. */
export async function lockMatcher(tx: TenantTx): Promise<void> {
  await lockWorkspace(tx, 'shared', 'match.batch');
  const started = performance.now();
  try {
    await tx.execute(sql`select pg_catalog.pg_advisory_xact_lock(20261130,
      pg_catalog.hashtext((${tx.workspaceId}::uuid)::text))`);
  } catch (error) {
    fenceFailed('matcher', 'exclusive', 'match.batch', started);
    throw error;
  }
  fenceAcquired('matcher', 'exclusive', 'match.batch', started);
}

/** Same mutex and lock order as lockMatcher. On a miss the caller must abort
 * its transaction to release the shared graph fence before scheduling a retry. */
export async function tryLockMatcher(tx: TenantTx): Promise<boolean> {
  await lockWorkspace(tx, 'shared', 'match.batch');
  const started = performance.now();
  try {
    const { rows } = await tx.execute<{ acquired: boolean }>(
      sql`select pg_catalog.pg_try_advisory_xact_lock(20261130,
        pg_catalog.hashtext((${tx.workspaceId}::uuid)::text)) as acquired`,
    );
    if (!rows[0]?.acquired) {
      fenceTryBusy('matcher', 'exclusive', 'match.batch');
      return false;
    }
    fenceAcquired('matcher', 'exclusive', 'match.batch', started);
    return true;
  } catch (error) {
    fenceFailed('matcher', 'exclusive', 'match.batch', started);
    throw error;
  }
}
