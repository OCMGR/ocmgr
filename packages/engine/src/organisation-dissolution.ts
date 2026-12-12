/**
 * Removing an organisation nobody is in any more, and saying so.
 *
 * An organisation with no members is kept only while something a person wrote
 * hangs on it: a tag, a note, a live alias or a custom value (ADR 0036). The
 * incremental rebuild dissolves the companies its own members left;
 * the removal of the last protection is the other way one becomes an orphan,
 * so `untagOrganisation` and `deleteTag` dissolve those rows themselves rather
 * than leave them to a full rebuild nobody schedules.
 *
 * Orphans outside those changes need a separate cleanup. The hourly
 * `analytics.refresh` job sweeps them, a bounded page per workspace per run,
 * through the same delete and the same `organisation.dissolved` events.
 */
import {
  anyEstimateDisproved,
  lockWorkspace,
  schema,
  type TenantTx,
  withPlanRecovery,
} from '@ocmgr/db';
import type { RecordEventInput } from '@ocmgr/events';
import { type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { recordOrganisationEvents } from './organisation-privacy.js';
import { evaluateOrganisationSetsFor } from './organisation-sets.js';

const { organisationMembers, organisationTags, organisations } = schema;

export type DissolvedOrganisation = {
  id: string;
  key: string;
  kind: string;
  name: string;
  domain: string | null;
  github_login: string | null;
};

/**
 * Delete every unprotected, memberless organisation `scope` admits. `scope` is
 * an `and …` fragment over alias `o`, or empty for the whole workspace.
 */
export async function deleteOrphanedOrganisations(
  tx: TenantTx,
  scope: SQL,
): Promise<DissolvedOrganisation[]> {
  /*
   * A cleared custom value is a null-valued row, and it protects nothing:
   * it goes in the same statement as its company, before the foreign key is
   * checked at the statement's end. Migration 0156 grants the app role that
   * delete and a trigger confines it to cleared rows.
   */
  const removed = await tx.execute<DissolvedOrganisation>(sql`
    with doomed as (
      select o.id from ${organisations} o
      where ${unprotectedOrphan(sql.raw('o'))}
        ${scope}
      for update of o
    ), cleared as (
      delete from organisation_custom_values v using doomed d
      where v.organisation_id = d.id and v.value is null
    )
    delete from ${organisations} o using doomed d
    where o.id = d.id
    returning o.id, o.key, o.kind, o.name, o.domain, o.github_login
  `);
  if (removed.rows.length)
    await tx.execute(sql`delete from entity_images
    where organisation_key = any(${sql.param(removed.rows.map((row) => row.key))}::text[])`);
  return removed.rows;
}

/**
 * Nobody is in it and nothing a person wrote hangs on it, over alias `o`: the
 * one definition of an organisation that may be dissolved.
 */
function unprotectedOrphan(o: SQL): SQL {
  return sql`not exists (select 1 from ${organisationMembers} om where om.organisation_id = ${o}.id)
      and not exists (select 1 from ${organisationTags} ot where ot.organisation_id = ${o}.id)
      -- A note is somebody's own writing about the company, like a tag is their
      -- opinion of it (ADR 0036): the row it hangs on is kept at zero, not
      -- dissolved out from under it.
      and not exists (select 1 from notes n where n.organisation_id = ${o}.id)
      -- Exclusion decisions retain the organisation id, including after restore.
      and not exists (select 1 from organisation_exclusions ex where ex.key = ${o}.key)
      and not exists (select 1 from organisation_aliases a where (a.alias_key = ${o}.key or a.canonical_key = ${o}.key) and a.removed_at is null)
      -- A cleared value (a null-valued row) is no value.
      and not exists (select 1 from organisation_custom_values v where v.organisation_id = ${o}.id and v.value is not null)`;
}

/** `organisation.dissolved`, one per removed row. */
export function dissolvedEvents(rows: readonly DissolvedOrganisation[]): RecordEventInput[] {
  return rows.map((row) => ({
    topic: 'organisation.dissolved',
    data: {
      organisation_id: row.id,
      key: row.key,
      kind: row.kind,
      name: row.name,
      domain: row.domain,
      github_login: row.github_login,
      reason: 'no_members',
    },
  }));
}

/**
 * Dissolve these organisations if nobody is in them and nothing protects them
 * any more, recording `organisation.dissolved` for each. Returns how many went.
 */
export async function dissolveOrphanedOrganisations(
  tx: TenantTx,
  organisationIds: readonly string[],
): Promise<number> {
  let dissolved = 0;
  for (const slice of chunk([...new Set(organisationIds)])) {
    const rows = await deleteOrphanedOrganisations(
      tx,
      sql`and o.id in (${sql.join(
        slice.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
    if (rows.length > 0) {
      await recordOrganisationEvents(tx, dissolvedEvents(rows));
      await evaluateOrganisationSetsFor(
        tx,
        rows.map((r) => r.id),
      );
    }
    dissolved += rows.length;
  }
  return dissolved;
}

/**
 * Whether a whole-workspace orphan search needs ADR 0039's join recovery: a
 * bounded witness on the two large relations it anti-joins disproves their
 * near-empty estimates. Under such statistics the NOT EXISTS chain runs as a
 * nested loop that scans the tenant once per organisation (quadratic). Shared
 * by the hourly sweep and the full rebuild's cleanup, so both ask the same
 * question of the same memo.
 */
async function orphanSearchRecovery(tx: TenantTx): Promise<'joins' | false> {
  return (await anyEstimateDisproved(
    tx,
    [organisations, organisationMembers].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'organisation_relation_sample',
    })),
  ))
    ? 'joins'
    : false;
}

/**
 * Delete every unprotected orphan in the workspace: the full rebuild's cleanup.
 * The same delete as every other path, behind the same guard as the sweep,
 * because it is the same whole-workspace anti join. The caller holds the
 * workspace lock and records the events.
 */
export async function deleteAllOrphanedOrganisations(
  tx: TenantTx,
): Promise<DissolvedOrganisation[]> {
  return withPlanRecovery(tx, await orphanSearchRecovery(tx), () =>
    deleteOrphanedOrganisations(tx, sql``),
  );
}

/**
 * Run another whole-workspace anti join over `organisation_members` behind the
 * same guard: the full rebuild's zero-count update is the
 * delete's neighbour, and under unseen statistics it degrades the same way.
 */
export async function withOrphanSearchRecovery<T>(
  tx: TenantTx,
  read: () => Promise<T>,
): Promise<T> {
  return withPlanRecovery(tx, await orphanSearchRecovery(tx), read);
}

/** How many orphans one sweep dissolves in one workspace; the next run takes the rest. */
export const ORPHAN_SWEEP_LIMIT = 500;

/**
 * Dissolve up to `limit` memberless, unprotected organisations anywhere in the
 * workspace, recording `organisation.dissolved` for each.
 *
 * The incremental rebuild visits only the companies its own members touched,
 * and untagging dissolves only what it unprotected, so an untouched orphan
 * otherwise needs a full `ocmgr organisations rebuild`. This is the bounded,
 * idempotent version of that full rebuild's cleanup: the same delete, the
 * same events (so a sink whose Company
 * record still claims the community hears that it is gone, ADR 0031), and the
 * same protections — a tag, a note, a live alias or a custom value keeps the
 * row. A second run over the same state finds nothing and records nothing.
 *
 * It runs every hour in every workspace, so it looks before it locks: the
 * candidates are found without the workspace lock, and only when there are
 * some does it take the lock the rebuild takes and delete them, the delete
 * checking again, under the lock, that each is still an unprotected orphan.
 * Most hours there are none and the graph's writers never wait for it. The
 * search is a whole-workspace anti join, which ADR 0039's stale statistics
 * turn into a per-organisation scan of the tenant (quadratic); a bounded
 * witness on the two large relations decides whether it runs without nested
 * loops, and so does the delete.
 */
export async function sweepOrphanedOrganisations(
  tx: TenantTx,
  limit = ORPHAN_SWEEP_LIMIT,
): Promise<number> {
  const recovery = await orphanSearchRecovery(tx);
  const candidates = await withPlanRecovery(tx, recovery, async () =>
    (
      await tx.execute<{ id: string }>(sql`
        select c.id from ${organisations} c
        where ${unprotectedOrphan(sql.raw('c'))}
        order by c.id
        limit ${limit}
      `)
    ).rows.map((row) => row.id),
  );
  if (candidates.length === 0) return 0;
  await lockWorkspace(tx, 'exclusive', 'organisation.dissolve');
  const rows = await withPlanRecovery(tx, recovery, () =>
    deleteOrphanedOrganisations(
      tx,
      sql`and o.id in (${sql.join(
        candidates.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    ),
  );
  if (rows.length > 0) {
    await recordOrganisationEvents(tx, dissolvedEvents(rows));
    await evaluateOrganisationSetsFor(
      tx,
      rows.map((r) => r.id),
    );
  }
  return rows.length;
}
