import { type FenceSite, lockWorkspace, type TenantTx, tryLockWorkspace } from '@ocmgr/db';

export const BACKGROUND_FENCE_MAX_DEFERRAL_MS = 60_000;

/** Busy jobs leave their transaction and resend; they never wait in the lock queue. */
export function backgroundFenceDelaySeconds(random: () => number = Math.random): number {
  return 2 + random() * 3;
}

/** Preserve the first deferral across resends, but bound starvation under continuous ingest. */
export async function backgroundGraphFence(
  tx: TenantTx,
  site: FenceSite,
  deferredSince: string | undefined,
  now: Date,
): Promise<boolean> {
  if (
    deferredSince &&
    now.getTime() - Date.parse(deferredSince) >= BACKGROUND_FENCE_MAX_DEFERRAL_MS
  ) {
    await lockWorkspace(tx, 'exclusive', site);
    return true;
  }
  return tryLockWorkspace(tx, 'exclusive', site);
}
