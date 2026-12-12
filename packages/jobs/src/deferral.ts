import type { TenantDb, TenantTx } from '@ocmgr/db';

/** Expected contention, not a failed attempt. The runner rolls back the entire
 * tenant batch before calling requeue, then completes its original jobs. A
 * failed requeue still throws normally, so work is never acknowledged as lost. */
export class JobDeferredError extends Error {
  constructor(readonly requeue: () => Promise<void>) {
    super('Job deferred until contention clears');
    this.name = 'JobDeferredError';
  }
}

/** Shared by single and batched tenant jobs: never requeue with fences held. */
export async function runTenantJob(
  db: TenantDb,
  workspaceId: string,
  run: (tx: TenantTx) => Promise<void>,
): Promise<'completed' | 'deferred'> {
  try {
    await db.tenant(workspaceId, run);
    return 'completed';
  } catch (error) {
    if (!(error instanceof JobDeferredError)) throw error;
    await error.requeue();
    return 'deferred';
  }
}
