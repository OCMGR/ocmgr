/** Fixed, GUC-scoped SQL reads; the app never reads another tenant directly. */
import { MaxWorkspaces } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import { setRole } from './plan-recovery.js';
import { SWEEPER_ROLE, type TenantTx, type Tx } from './tenant.js';

async function withBillingSweeper<T>(tx: Tx, read: () => Promise<T>): Promise<T> {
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

export function billingWorkspaceIds(tx: Tx): Promise<string[]> {
  return withBillingSweeper(tx, async () =>
    (await tx.execute<{ id: string }>(sql`select id from workspaces order by id`)).rows.map(
      (row) => row.id,
    ),
  );
}

export async function readBillingWorkspace(
  tx: TenantTx,
): Promise<{ id: string; name: string } | null> {
  return (
    (
      await tx.execute<{ id: string; name: string }>(sql`
    select id, name from public.billing_family_members()
    where id = root_id and id <> current_setting('app.workspace_id')::uuid
  `)
    ).rows[0] ?? null
  );
}

export async function readWorkspaceFacts(
  tx: TenantTx,
  env: NodeJS.ProcessEnv = process.env,
  includeInstanceCount = true,
) {
  const parsed = MaxWorkspaces.safeParse(env.OCMGR_MAX_WORKSPACES);
  // Doctor diagnoses invalid configuration; ordinary settings reads stay usable.
  const max = parsed.success ? parsed.data : undefined;
  return {
    billingWorkspace: await readBillingWorkspace(tx),
    workspaceLimit:
      !includeInstanceCount || max === undefined
        ? null
        : await withBillingSweeper(tx, async () => {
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

/** Owner writers use the same GUC-scoped lookup as tenant readers. */
export async function billingFamilyMembers(tx: Tx) {
  const rows = (
    await tx.execute<{ root_id: string; id: string; name: string }>(sql`
    select * from public.billing_family_members()
  `)
  ).rows;
  const rootId = rows[0]?.root_id;
  if (!rootId) throw new Error('Billing workspace settings are missing');
  return { rootId, members: rows.map(({ id, name }) => ({ id, name })) };
}

/** One query for the selected tenant's family, monthly sums and root policy. */
export async function readBillingFamily(tx: TenantTx, now = new Date()) {
  const month = `${now.toISOString().slice(0, 7)}-01`;
  const rows = (
    await tx.execute<{
      root_id: string;
      id: string;
      name: string;
      included: number | null;
      cap: number | null;
      fraction: number;
      tier: string;
      incoming: string;
      outgoing: string;
    }>(sql`select * from public.billing_family_usage(${month}::date)`)
  ).rows;
  const root = rows[0];
  if (!root) throw new Error('Billing workspace settings are missing');
  const workspaces = rows.map((row) => ({
    id: row.id,
    name: row.name,
    holdsPlan: row.id === root.root_id,
    current: row.id === tx.workspaceId,
    eventsIn: Number(row.incoming),
    eventsOut: Number(row.outgoing),
  }));
  return {
    policy: { included: root.included, cap: root.cap, fraction: root.fraction, tier: root.tier },
    family: {
      billingWorkspaceId: root.root_id,
      billingWorkspaceName: root.name,
      workspaces,
      eventsIn: workspaces.reduce((sum, w) => sum + w.eventsIn, 0),
      eventsOut: workspaces.reduce((sum, w) => sum + w.eventsOut, 0),
    },
  };
}
