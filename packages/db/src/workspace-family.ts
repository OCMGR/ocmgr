/** Fixed, GUC-scoped SQL reads; the app never reads another tenant directly. */
import { MaxWorkspaces } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import { setRole } from './plan-recovery.js';
import { SWEEPER_ROLE, type TenantTx, type Tx } from './tenant.js';

async function withSweeper<T>(tx: Tx, read: () => Promise<T>): Promise<T> {
  const previous = (await tx.execute<{ role: string }>(sql`select current_setting('role') as role`))
    .rows[0];
  if (!previous) throw new Error('Missing database role');
  try {
    await setRole(tx, SWEEPER_ROLE);
    return await read();
  } finally {
    await setRole(tx, previous.role);
  }
}

/** Settings facts about the instance, read as the app role plus one counted total. */
export async function readWorkspaceFacts(
  tx: TenantTx,
  env: NodeJS.ProcessEnv = process.env,
  includeInstanceCount = true,
) {
  const parsed = MaxWorkspaces.safeParse(env.OCMGR_MAX_WORKSPACES);
  // Doctor diagnoses invalid configuration; ordinary settings reads stay usable.
  const max = parsed.success ? parsed.data : undefined;
  return {
    workspaceLimit:
      !includeInstanceCount || max === undefined
        ? null
        : await withSweeper(tx, async () => {
            const {
              rows: [row],
            } = await tx.execute<{ used: number }>(
              sql`select count(*)::integer as used from workspaces`,
            );
            if (!row) throw new Error('Missing workspace count');
            return { used: row.used, max };
          }),
  };
}

/**
 * This month's movement for every workspace made from the same first one, in one
 * query. The SQL function keeps its older name; its plan columns are no longer used.
 */
export async function readFamilyUsage(tx: TenantTx, now = new Date()) {
  const month = `${now.toISOString().slice(0, 7)}-01`;
  const { rows } = await tx.execute<{
    id: string;
    name: string;
    incoming: string;
    outgoing: string;
  }>(sql`select id, name, incoming, outgoing from public.billing_family_usage(${month}::date)`);
  const workspaces = rows.map((row) => ({
    id: row.id,
    name: row.name,
    current: row.id === tx.workspaceId,
    eventsIn: Number(row.incoming),
    eventsOut: Number(row.outgoing),
  }));
  return {
    workspaces,
    eventsIn: workspaces.reduce((sum, w) => sum + w.eventsIn, 0),
    eventsOut: workspaces.reduce((sum, w) => sum + w.eventsOut, 0),
  };
}
