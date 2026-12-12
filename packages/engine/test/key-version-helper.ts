import { BLOCKING_KEY_VERSION } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/**
 * Stamp hand-written `identity_keys` rows with the current key version
 * when a test means them to be current. `rebuildKeys` stamps its own rows;
 * rows inserted without `key_version` are treated as outdated, and
 * `matchIdentities` refuses to score them.
 */
export async function markKeysCurrent(tx: TenantTx): Promise<void> {
  await tx.execute(
    sql`update identity_keys set key_version = ${BLOCKING_KEY_VERSION}::int
        where key_version is distinct from ${BLOCKING_KEY_VERSION}::int`,
  );
}
