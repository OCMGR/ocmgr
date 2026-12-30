import type { TenantDb, TenantTx } from '@ocmgr/db';

/**
 * `db`, whose erasures stop where an older version's could: the redactor's part
 * is committed and the rest never runs. `redactMember` can no longer do this,
 * but such an erasure can still be in a database, and running it again must
 * finish it.
 */
export const halfErased = (db: TenantDb): TenantDb => ({
  ...db,
  erasure: async (workspaceId, redact) => {
    await db.redactor(workspaceId, redact);
    throw new Error('stopped between the two');
  },
});

/** `db`, running these in an erasure's transaction: as it starts, and when the redactor has done. */
export const whileErasing = (
  db: TenantDb,
  { before, after }: { before?: (tx: TenantTx) => unknown; after?: (tx: TenantTx) => unknown },
): TenantDb => ({
  ...db,
  erasure: (workspaceId, redact, finish) =>
    db.erasure(
      workspaceId,
      async (tx) => {
        await before?.(tx);
        const result = await redact(tx);
        await after?.(tx);
        return result;
      },
      finish,
    ),
});
