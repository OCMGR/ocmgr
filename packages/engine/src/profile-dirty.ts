import { inSet, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { chunk } from './chunk.js';

/** Caller holds the graph fence and the complete member set in UUID order. */
export async function markDerivedDirty(tx: TenantTx, memberIds: readonly string[]) {
  for (const ids of chunk([...new Set(memberIds)]))
    await tx
      .update(schema.members)
      .set({ derivedDirtyAt: sql`coalesce(${schema.members.derivedDirtyAt}, clock_timestamp())` })
      .where(inSet(schema.members.id, ids, 'uuid'));
}
