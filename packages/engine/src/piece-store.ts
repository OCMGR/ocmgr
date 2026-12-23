import { isDeepStrictEqual } from 'node:util';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { PIECE_BUSY_MESSAGE } from '@ocmgr/pieces-host';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { assertPieceGrant } from './piece-checkpoint.js';
import { withoutErasedSlackActors } from './slack-actor-cache.js';

export const PIECE_RATE_LIMIT_MESSAGE =
  'Provider rate limit reached. Polling will resume automatically.';

/** Where a poll keeps the warning of a walk that committed without failing. */
export const PIECE_WALK_WARNING_KEY = 'ocmgr:walkWarning';

/**
 * Whether `last_error` records a poll that failed. Waiting for a local slot or a
 * provider's limit says nothing about the source, and a walk can leave a warning
 * on a poll that succeeded.
 */
export function pieceSourceFailed(lastError: string | null, walkWarning: unknown): boolean {
  return (
    lastError !== null &&
    lastError !== PIECE_BUSY_MESSAGE &&
    lastError !== PIECE_RATE_LIMIT_MESSAGE &&
    lastError !== walkWarning
  );
}

/** A successful repair can wake a failed poll. Respect a provider's cooldown. */
export async function wakeFailedPiece(tx: TenantTx, connectionId: string) {
  const states = schema.pieceStates;
  await tx
    .update(states)
    .set({ nextPollAt: new Date() })
    .where(
      and(
        eq(states.connectionId, connectionId),
        notInArray(states.lastError, [PIECE_BUSY_MESSAGE, PIECE_RATE_LIMIT_MESSAGE]),
      ),
    );
}

/** Record vendor lifecycle results even if a concurrent config edit needs a
 * later reconcile/disable to undo them. Only this invocation's changed keys
 * replace the latest store; unrelated concurrent checkpoints survive.
 *
 * Lock order: shared graph fence, connection row, piece state. Erasure holds
 * the exclusive graph fence (and invalidates cached state/revisions); keeping
 * shared prevents a merge from reading before erasure and writing after it.
 * NO KEY UPDATE serialises lifecycle merges for this connection, including
 * the first store write, and conflicts with credential saves/regrants and
 * config/disable updates. Check the grant only after taking that row lock.
 * Config changes intentionally do not reject vendor subscription bookkeeping:
 * the next reconcile must know what to delete. No graph data is written here.
 * Other connections and their foreign-key KEY SHARE checks can proceed.
 */
export async function mergePieceLifecycle(
  tx: TenantTx,
  connectionId: string,
  input: {
    previous: Record<string, unknown>;
    lifecycle: Record<string, unknown>;
    config: { enabled: boolean } & Record<string, unknown>;
    grantGeneration?: number;
  },
) {
  await lockWorkspace(tx, 'shared', 'piece.store');
  await tx
    .select({ id: schema.connections.id })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .for('no key update');
  if (input.grantGeneration !== undefined)
    await assertPieceGrant(tx, connectionId, input.grantGeneration);
  const current = await readPieceStore(tx, connectionId);
  const store: Record<string, unknown> = { ...current.store };
  for (const key of new Set([...Object.keys(input.previous), ...Object.keys(input.lifecycle)])) {
    if (isDeepStrictEqual(input.previous[key], input.lifecycle[key])) continue;
    if (Object.hasOwn(input.lifecycle, key)) store[key] = input.lifecycle[key];
    else delete store[key];
  }
  await writePieceStore(tx, connectionId, current.revision, store);
  await tx
    .update(schema.pieceStates)
    .set({ enabled: input.config.enabled, config: input.config })
    .where(eq(schema.pieceStates.connectionId, connectionId));
  return { store, revision: current.revision + 1 };
}

export async function readPieceStore(tx: TenantTx, connectionId: string) {
  const [loaded] = await tx
    .select({
      state: schema.pieceStates,
      pollClock: sql<string>`${schema.pieceStates.nextPollAt}::text`,
    })
    .from(schema.pieceStates)
    .where(eq(schema.pieceStates.connectionId, connectionId));
  const rows = await tx
    .select()
    .from(schema.pieceStore)
    .where(eq(schema.pieceStore.connectionId, connectionId));
  return {
    revision: loaded?.state.revision ?? 0,
    state: loaded?.state,
    pollClock: loaded?.pollClock,
    store: Object.fromEntries(rows.filter((r) => r.value !== null).map((r) => [r.key, r.value])),
  };
}
/** Another writer moved the store first. Nothing committed; a fresh read and retry can succeed. */
export class PieceStateConflictError extends Error {
  constructor() {
    super('Piece state changed during invocation; retry');
    this.name = 'PieceStateConflictError';
  }
}
/** Store changes and ingestion share a transaction; stale snapshots never overwrite newer polls. */
export async function writePieceStore(
  tx: TenantTx,
  connectionId: string,
  revision: number,
  store: Record<string, unknown>,
) {
  if (Buffer.byteLength(JSON.stringify(store)) > 1024 * 1024 || Object.keys(store).length > 1000)
    throw new Error('Piece store exceeds its bound');
  store = await withoutErasedSlackActors(tx, connectionId, store);
  await tx.insert(schema.pieceStates).values({ connectionId }).onConflictDoNothing();
  const [current] = await tx
    .select({ revision: schema.pieceStates.revision })
    .from(schema.pieceStates)
    .where(eq(schema.pieceStates.connectionId, connectionId))
    .for('update');
  if (current?.revision !== revision) throw new PieceStateConflictError();
  const updated = await tx
    .update(schema.pieceStates)
    .set({ revision: sql`revision+1` })
    .where(
      and(
        eq(schema.pieceStates.connectionId, connectionId),
        eq(schema.pieceStates.revision, revision),
      ),
    )
    .returning();
  if (!updated.length) throw new PieceStateConflictError();
  const previous = await tx
    .select({ key: schema.pieceStore.key })
    .from(schema.pieceStore)
    .where(eq(schema.pieceStore.connectionId, connectionId));
  const keys = new Set([...previous.map((r) => r.key), ...Object.keys(store)]);
  const rows = [...keys].map((key) => {
    if (key.length > 1024 || ['__proto__', 'constructor', 'prototype'].includes(key))
      throw new Error('Invalid piece store key');
    const value = Object.hasOwn(store, key) ? store[key] : null;
    // Reject undefined rather than turning it into a null tombstone through
    // a batched INSERT's column default.
    if (value === undefined) throw new Error('Invalid piece store value');
    return { connectionId, key, value };
  });
  // The revision fence covers this complete snapshot. Keys are unique and
  // independent, including the null tombstones retained for removed keys.
  for (const batch of chunk(rows)) {
    await tx
      .insert(schema.pieceStore)
      .values(batch)
      .onConflictDoUpdate({
        target: [
          schema.pieceStore.workspaceId,
          schema.pieceStore.connectionId,
          schema.pieceStore.key,
        ],
        set: { value: sql`excluded.value` },
      });
  }
}
