/** Durable, bounded second half of shared ingest profile recomputation. */
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, inArray, isNotNull, sql } from 'drizzle-orm';
import { requestEligibleEnrichment } from './enrichment-state.js';
import { erasedGuard } from './erasedGuard.js';
import { SegmentDefinitionWrite } from './ingest-transaction.js';
import { refreshOrganisationsFor } from './organisations.js';
import { deferDerivedSegments, evaluateSegmentsFor } from './segment-membership.js';
import { teamMembershipChanged } from './team-membership-changed.js';

/** One transaction per batch, even when overdue; never expand a catch-up hold. */
export const DERIVED_PROFILE_BATCH_SIZE = 200;
export const DERIVED_PROFILE_DEBOUNCE_SECONDS = 5;

export async function refreshDerivedProfiles(
  tx: TenantTx,
): Promise<{ processed: number; remaining: boolean; busy?: true }> {
  const m = schema.members;
  const hasWork = async () =>
    (await tx.select({ id: m.id }).from(m).where(isNotNull(m.derivedDirtyAt)).limit(1)).length > 0;
  if (!(await hasWork())) return { processed: 0, remaining: false };
  await lockVault(tx, 'shared', 'profile.derived');
  await lockWorkspace(tx, 'shared', 'profile.derived');
  // Queue coalescing is not a cross-process mutex (CLI drains can overlap jobs).
  // Only derived writers take this lock: organisation snapshots/counts and set
  // diffs remain single-writer without fencing ingest, matching or sink reads.
  // Order: vault -> graph -> derived mutex -> member rows -> other rows.
  const { rows } = await tx.execute<{ held: boolean }>(sql`
    select pg_catalog.pg_try_advisory_xact_lock(20261204,
      pg_catalog.hashtext((${tx.workspaceId}::uuid)::text)) as held
  `);
  if (!rows[0]?.held) return { processed: 0, remaining: true, busy: true };
  // The row version each dirty mark was read at. Clearing compares it, so a
  // mark ingest adds while this batch works (an UPDATE, so a new version)
  // survives for the next batch instead of being cleared with this one.
  const member = {
    id: m.id,
    status: m.status,
    mergedInto: m.mergedInto,
    version: sql<string>`${m}.xmin::text`,
  };
  // Probe for rows we could clear now. Ingest's NO KEY UPDATE is compatible
  // with our long-lived KEY SHARE, so using KEY SHARE for discovery would
  // let a full page of busy roots hide every newer one. Release the probe
  // locks before any derived work so ingest can mark these rows again.
  await tx.execute(sql`savepoint derived_page_probe`);
  const candidates = await tx
    .select({ id: m.id })
    .from(m)
    .where(isNotNull(m.derivedDirtyAt))
    .orderBy(m.derivedDirtyAt, m.id)
    .limit(DERIVED_PROFILE_BATCH_SIZE)
    .for('no key update', { skipLocked: true });
  await tx.execute(sql`rollback to savepoint derived_page_probe`);
  await tx.execute(sql`release savepoint derived_page_probe`);
  // Read the current version and redirect only after acquiring KEY SHARE.
  const candidateIds = candidates.map((row) => row.id);
  const dirty = await tx
    .select(member)
    .from(m)
    .where(and(inArray(m.id, candidateIds), isNotNull(m.derivedDirtyAt)))
    .orderBy(m.derivedDirtyAt, m.id)
    .for('key share', { skipLocked: true });
  const byId = new Map(dirty.map((row) => [row.id, row]));
  let frontier = dirty;
  while (frontier.length) {
    const ids = new Set(
      frontier.flatMap((row) =>
        row.mergedInto && !byId.has(row.mergedInto) ? [row.mergedInto] : [],
      ),
    );
    if (!ids.size) break;
    // Never wait while holding an earlier hop. A busy target leaves every
    // dirty root that needs it pending for a later transaction.
    frontier = await tx
      .select(member)
      .from(m)
      .where(inArray(m.id, [...ids]))
      .orderBy(m.id)
      .for('key share', { skipLocked: true });
    for (const row of frontier) byId.set(row.id, row);
  }
  const active = new Set<string>();
  const completed: { id: string; version: string }[] = [];
  for (const root of dirty) {
    let id: string | null = root.id;
    const visited = new Set<string>();
    while (id !== null && !visited.has(id)) {
      visited.add(id);
      const row = byId.get(id);
      if (!row) break;
      if (row.status === 'active') {
        active.add(row.id);
        completed.push(root);
        break;
      }
      if (row.mergedInto === null) {
        // Splits and erasure must not resurrect an inactive member.
        completed.push(root);
        break;
      }
      id = row.mergedInto;
    }
  }
  const erased = await erasedGuard(tx, active, 'drop');
  const memberIds = [...active].filter((id) => !erased.has(id));
  if (memberIds.length) {
    const coworkers = new Set<string>();
    const renamedCoworkers = new Set<string>();
    await refreshOrganisationsFor(tx, memberIds, {
      coworkers,
      renamedCoworkers,
      evaluateSegments: false,
      sharedDerived: true,
    });
    // Own members are locked. Coworkers are not: hand their evaluations and
    // definition recovery to the durable segment sweep, without lock expansion.
    let evaluationRolledBack = false;
    try {
      await tx.transaction((nested) =>
        evaluateSegmentsFor(Object.assign(nested, { workspaceId: tx.workspaceId }), memberIds, {
          by: 'profile.recompute',
          rebuilt: true,
          organisationOnly: 'own',
        }),
      );
    } catch (error) {
      if (!(error instanceof SegmentDefinitionWrite)) throw error;
      evaluationRolledBack = true;
    }
    await teamMembershipChanged(tx, memberIds, { deferredCoworkers: coworkers });
    if (evaluationRolledBack || coworkers.size)
      await deferDerivedSegments(tx, coworkers, evaluationRolledBack, renamedCoworkers.size > 0);
    await requestEligibleEnrichment(tx, memberIds);
  }
  const cleared = await clearDerivedDirty(tx, completed);
  const remaining = await hasWork();
  return {
    processed: cleared,
    remaining,
    ...(remaining && cleared === 0 ? { busy: true as const } : {}),
  };
}

/**
 * Clear the dirty marks this batch has refreshed, where each row is still the
 * version the batch read. Rows are locked in UUID order without waiting: one
 * that an ingest transaction holds now, or that changed since it was read,
 * stays dirty and is refreshed again by a later batch. Returns how many were
 * cleared.
 */
async function clearDerivedDirty(
  tx: TenantTx,
  rows: readonly { id: string; version: string }[],
): Promise<number> {
  if (!rows.length) return 0;
  const ids = rows.map((row) => row.id);
  const versions = rows.map((row) => row.version);
  const result = await tx.execute(sql`
    update ${schema.members} as target set derived_dirty_at = null
    from unnest(${sql.param(ids)}::uuid[], ${sql.param(versions)}::text[]) as read(id, version)
    where target.id = read.id and target.xmin::text = read.version
      and target.id in (
        select id from ${schema.members}
        where id = any(${sql.param(ids)}::uuid[]) order by id
        for no key update skip locked)`);
  return result.rowCount ?? 0;
}
