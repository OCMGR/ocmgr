import {
  compareInstants,
  GamificationSnapshot,
  type GamificationView,
  instantMillis,
  microsecondBound,
  preciseIsoTimestamp,
} from '@ocmgr/core';
import { requireGraphFence, schema, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from './chunk.js';
import { erasedGuard, erasedSourceIdentities } from './erasedGuard.js';

/** Called after account ingestion under the same erasure fences. Creates no account. */
export async function recordGamification(
  tx: TenantTx,
  connectionId: string,
  input: readonly GamificationSnapshot[],
) {
  const records = z.array(GamificationSnapshot).max(1000).parse(input);
  if (records.some((r) => instantMillis(r.observedAt) > Date.now()))
    throw new Error('Gamification snapshot cannot be in the future.');
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockVault(tx, 'shared');
  await requireGraphFence(tx, 'gamification.record');
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (connection?.kind !== 'circle')
    throw new Error('Gamification snapshots require a Circle connection.');
  const totals = { written: 0, unknown: 0, erased: 0 };
  const t = schema.identityGamification;
  for (const batch of chunk(records)) {
    const accounts = await tx
      .select()
      .from(schema.identities)
      .where(
        and(
          eq(schema.identities.connectionId, connectionId),
          inArray(
            schema.identities.externalId,
            batch.map((r) => r.externalId),
          ),
        ),
      );
    const known = new Map(accounts.map((i) => [i.externalId, i]));
    const erased = await erasedGuard(
      tx,
      accounts.map((i) => i.memberId),
      'drop',
    );
    const tombstones = await erasedSourceIdentities(
      tx,
      connectionId,
      batch.map((r) => r.externalId),
    );
    const rows = new Map<string, GamificationSnapshot>();
    for (const record of batch) {
      const account = known.get(record.externalId);
      if (tombstones.has(record.externalId) || (account && erased.has(account.memberId))) {
        totals.erased++;
        continue;
      }
      if (!account) {
        totals.unknown++;
        continue;
      }
      const prior = rows.get(account.id);
      // Compare at the same precision as the upsert, including across page boundaries.
      const observedAt = microsecondBound(preciseIsoTimestamp(record.observedAt), 'floor');
      if (!prior || compareInstants(observedAt, prior.observedAt) > 0)
        rows.set(account.id, { ...record, observedAt });
    }
    if (!rows.size) continue;
    const written = await tx
      .insert(t)
      .values(
        Array.from(rows, ([identityId, { stats, observedAt }]) => ({
          connectionId,
          identityId,
          stats,
          observedAt: sql`${observedAt}::timestamptz`,
        })),
      )
      .onConflictDoUpdate({
        target: [t.workspaceId, t.connectionId, t.identityId],
        set: { stats: sql`excluded.stats`, observedAt: sql`excluded.observed_at` },
        setWhere: sql`${t.redactedAt} is null and ${t.observedAt} < excluded.observed_at`,
      })
      .returning({ id: t.identityId });
    totals.written += written.length;
  }
  return totals;
}

export async function readGamification(
  tx: TenantTx,
  identityIds: string[],
): Promise<Map<string, GamificationView>> {
  const result = new Map<string, GamificationView>();
  const t = schema.identityGamification;
  for (const ids of chunk(identityIds)) {
    const rows = await tx
      .select({
        identityId: t.identityId,
        stats: t.stats,
        observedAt: sql<string | null>`${t.observedAt}::text`,
      })
      .from(t)
      .where(and(inArray(t.identityId, ids), isNull(t.redactedAt)));
    for (const row of rows)
      if (row.observedAt)
        result.set(row.identityId, {
          observedAt: preciseIsoTimestamp(row.observedAt),
          stats: row.stats,
        });
  }
  return result;
}
