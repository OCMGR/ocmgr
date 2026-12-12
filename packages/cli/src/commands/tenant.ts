import type { TenantTx } from '@ocmgr/db';
import { openHandles } from '../context.js';
import { DryRunRollback, isDryRunRollback } from './shared.js';

/** Run a mutation, rolling it back under `--dry-run` but keeping its result. */
export async function write<T extends object>(
  workspaceId: string,
  dryRun: boolean,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T & { dryRun?: boolean }> {
  const h = openHandles();
  try {
    try {
      return await h.db.tenant(workspaceId, async (tx) => {
        const result = await fn(tx);
        if (dryRun) throw new DryRunRollback(result);
        return result;
      });
    } catch (err) {
      if (!isDryRunRollback<T>(err)) throw err;
      return { ...err.result, dryRun: true };
    }
  } finally {
    await h.close();
  }
}

export async function read<T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
  const h = openHandles();
  try {
    return await h.db.tenant(workspaceId, fn);
  } finally {
    await h.close();
  }
}
