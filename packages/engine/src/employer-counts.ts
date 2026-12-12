/**
 * Distinct-address counts at each corporate domain and parent. Stored with the
 * employer_domain_counts table. Key writers move these counts only
 * when an email gains its first or loses its last holder.
 * A snapshot is initialized once from existing counts, then maintained in the
 * same transaction as those rows. Recounts invalidate it before replacing rows.
 * No addresses are retained here, and an empty domain is removed.
 */
import { BLOCKING_KEY_VERSION, companyDomainParents } from '@ocmgr/core';
import { heldGraphFence, lockWorkspace, schema, type TenantTx, tryLockWorkspace } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

const { workspaceSettings, identityKeyCounts, employerDomainCounts } = schema;
const FIELD = 'employerDomainCounts';
// Old binaries replace this with a numeric version and JSON map; never trust it.
const VERSION = `table:${BLOCKING_KEY_VERSION}`;

export async function invalidateEmployerCounts(tx: TenantTx): Promise<boolean> {
  await lockWorkspace(tx, 'exclusive', 'employer.domains');
  await tx.delete(employerDomainCounts);
  const result = await tx.execute(sql`update ${workspaceSettings} set matching = matching - ${FIELD}
    where matching ? ${FIELD}`);
  return (result.rowCount ?? 0) > 0;
}

/** Bootstrap a cold projection in a separate maintenance transaction if the
 * exclusive fence is immediately available. Never call inside a matcher: even
 * a try-lock retains its exclusive fence until commit. Never queue behind an
 * import or upgrade a shared fence; the read-only fallback is correct meanwhile.
 */
export async function prepareEmployerCounts(tx: TenantTx): Promise<void> {
  const current = await tx.execute(sql`select 1 from ${workspaceSettings}
    where matching -> ${FIELD} ->> 'version' = ${VERSION}`);
  if (current.rows.length) return;
  const held = await heldGraphFence(tx);
  if (held === 'shared') return;
  if (held !== 'exclusive' && !(await tryLockWorkspace(tx, 'exclusive', 'employer.domains')))
    return;
  await rebuildEmployerCounts(tx);
}

/** The hot-path read, exported for EXPLAIN checks. */
export function employerCountsSql(workspaceId: string, domains: readonly string[]) {
  return sql`select matching -> ${FIELD} ->> 'version' as version,
    array(select domain from ${employerDomainCounts}
      where workspace_id = ${workspaceId}::uuid
        and domain = any(${sql.param([...domains])}::text[]) and n >= 2) as domains
    from ${workspaceSettings} where workspace_id = ${workspaceId}::uuid`;
}

export async function readEmployerDomains(
  tx: TenantTx,
  domains: readonly string[],
): Promise<Set<string>> {
  if (domains.length === 0) return new Set();
  const [snapshot] = (
    await tx.execute<{ version: string; domains: string[] }>(
      employerCountsSql(tx.workspaceId, domains),
    )
  ).rows;
  if (snapshot?.version === VERSION) return new Set(snapshot.domains);

  // Optimistic matching must not lock settings before locking its members.
  // Only an exclusive caller can safely publish this read across concurrent
  // key writers. A shared reader can use the counts from its own statement.
  const shared = (await heldGraphFence(tx)) === 'shared';
  if (!shared) await lockWorkspace(tx, 'exclusive', 'employer.domains');
  const counts = await countEmployerDomains(tx);
  if (!shared) await storeEmployerCounts(tx, counts);
  return new Set(domains.filter((d) => (counts.get(d) ?? 0) >= 2));
}

async function countEmployerDomains(tx: TenantTx): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const rows = await tx.execute<{ value: string }>(sql`
    select value from ${identityKeyCounts} where kind = 'email' and n > 0`);
  for (const { value } of rows.rows)
    for (const d of companyDomainParents(value)) counts.set(d, (counts.get(d) ?? 0) + 1);
  return counts;
}

async function storeEmployerCounts(tx: TenantTx, counts: Map<string, number>): Promise<void> {
  await tx.delete(employerDomainCounts);
  if (counts.size)
    await tx.execute(sql`
    insert into ${employerDomainCounts} (domain, n)
    select * from unnest(${sql.param([...counts.keys()])}::text[], ${sql.param([...counts.values()])}::int[])
    order by 1`);
  const value = { version: VERSION };
  await tx.execute(sql`insert into ${workspaceSettings} (matching)
    values (jsonb_build_object(${FIELD}::text, ${JSON.stringify(value)}::jsonb))
    on conflict (workspace_id) do update set matching = ${workspaceSettings}.matching || excluded.matching`);
}

/** Publish only while no concurrent key writer can change the recount. */
export async function rebuildEmployerCounts(tx: TenantTx): Promise<void> {
  await lockWorkspace(tx, 'exclusive', 'employer.domains');
  await storeEmployerCounts(tx, await countEmployerDomains(tx));
}

/** Actual count-row transitions, after SQL has combined equal stored values. */
export async function moveEmployerCounts(
  tx: TenantTx,
  rows: readonly { kind: string; value: string; n: number; delta: number }[],
): Promise<void> {
  const deltas = new Map<string, number>();
  for (const r of rows) {
    if (r.kind !== 'email') continue;
    const delta = Number(r.n > 0) - Number(r.n - r.delta > 0);
    if (delta === 0) continue;
    for (const d of companyDomainParents(r.value)) deltas.set(d, (deltas.get(d) ?? 0) + delta);
  }
  if (![...deltas.values()].some((n) => n !== 0)) return;
  // A cold cache stays cold under shared writers. Only an exclusive rebuild
  // may publish its marker; a shared matcher derives a statement-local answer.
  // No settings row is written or locked by this path.
  const written = await tx.execute<{ row: string; n: number }>(sql`
    insert into ${employerDomainCounts} (domain, n)
    select domain, delta from unnest(
      ${sql.param([...deltas.keys()])}::text[], ${sql.param([...deltas.values()])}::int[]
    ) as changes(domain, delta)
    where delta <> 0 and exists (select 1 from ${workspaceSettings}
      where matching -> ${FIELD} ->> 'version' = ${VERSION})
    order by domain
    on conflict (workspace_id, domain) do update
      set n = ${employerDomainCounts.n} + excluded.n
    returning ctid::text as row, n`);
  const empty = written.rows.filter((r) => r.n <= 0).map((r) => r.row);
  if (empty.length)
    await tx.execute(sql`
    delete from ${employerDomainCounts} where ctid = any(${sql.param(empty)}::tid[])`);
}
