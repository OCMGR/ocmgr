/**
 * Stored blocking keys are rebuilt when the key forms change.
 *
 * `identity_keys` holds every identity's blocking keys and
 * `identity_key_counts` counts them; candidates come from the first and every
 * rarity-scaled signal from the second. A normaliser change that moves a key
 * form (`BLOCKING_KEY_VERSION` in core) leaves existing identities under the
 * old form while new ones get the new one, so a common value counts as rare
 * and a twin of an old account meets nobody.
 *
 * **The version is on the rows** (`identity_keys.key_version`, migration
 * 0167). Rows this code writes carry `BLOCKING_KEY_VERSION`; rows an older
 * release wrote carry NULL, whether they predate the column or were written
 * during a rollback. A workspace is *behind* while any of its rows is not at
 * the current version. Recording this only in `workspace_settings`, a decision
 * table that `restore --decisions` overlays, could mark restored keys as
 * current when they are not.
 *
 * **The rebuild is paged and resumable, and never runs inside a match.**
 * `rebuildStaleKeys` walks the workspace's identities in keyset pages, each
 * page its own short transaction holding the graph fence only while that
 * page's keys are replaced, so memory is one page and no other writer waits
 * on more than one page. A page rebuilds the identities that hold a row not
 * at the current version (or no rows at all), so an interrupted walk resumes
 * by starting again and skipping what is done. For a version-behind walk,
 * counts remain pending until the final batched recount, so matching resumes
 * only when both keys and
 * counts are current. Batching bounds each fence hold and avoids a single
 * whole-workspace GROUP BY exceeding the statement timeout. The queue runs it
 * as `keys.rebuild` (`pipeline-jobs.ts`); `ocmgr match` and `spike` run it inline
 * before scoring. A keyless-only repair updates counts by delta and never
 * parks matching. `identities.keys_version` records completed derivations,
 * including zero keys, so startup skips them until the version changes.
 *
 * **While a workspace is behind, nothing auto-links on its keys.**
 * `matchIdentities` refuses with `KeysBehindError` before it reads a key, and
 * `match.identity` defers itself rather than spending an attempt.
 */
import { BLOCKING_KEY_VERSION } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import {
  invalidateEmployerCounts,
  prepareEmployerCounts,
  rebuildEmployerCounts,
} from './employer-counts.js';
import { KeysBehindError } from './errors.js';
import { recomputeProfiles } from './profiles.js';

export { KeysBehindError } from './errors.js';

import { legacyGithubCommitObservations } from './github-commit-profile.js';
import { excludedDomains, type RebuildKeysOptions, rebuildKeys } from './keys.js';

const { identities, identityKeyCounts, identityKeys, observations, workspaceSettings } = schema;

/**
 * The statement `keysBehind` runs: this workspace's lowest key version (NULL
 * sorting last) and its highest (NULL sorting first, read as -1), each one
 * row off one end of `identity_keys_version_idx`. Behind when there are rows
 * and either end is not the current version.
 *
 * Separate `EXISTS` probes for NULL, lower and higher versions are costed
 * from whole-table statistics. Other workspaces' NULL rows mid-upgrade can
 * make a NULL probe scan every tenant's keys on every `match.identity` job.
 * An index's first and last row under an explicit workspace are one-row
 * index-only scans whatever the statistics say. Exported so the plan test
 * explains what runs.
 */
export function keysBehindSql(workspaceId: string) {
  const ws = sql`${workspaceId}::uuid`;
  return sql`select
    (select key_version from ${identityKeys} where workspace_id = ${ws}
       order by key_version asc nulls last limit 1) as lo,
    (select coalesce(key_version, -1) from ${identityKeys} where workspace_id = ${ws}
       order by key_version desc nulls first limit 1) as hi,
    coalesce((select (matching ->> 'keyCountsPending')::boolean from ${workspaceSettings}
       where workspace_id = ${ws}), false) as pending`;
}

/**
 * Whether any of this workspace's key rows was written by another key version
 * (or before versions were recorded). Asked by every `match.identity` job,
 * once.
 *
 * "Not the current version" rather than "older": a row a newer release wrote
 * before a rollback is in forms this code does not produce either.
 */
export async function keysBehind(tx: TenantTx): Promise<boolean> {
  const v = BLOCKING_KEY_VERSION;
  const [row] = (
    await tx.execute<{ lo: number | null; hi: number | null; pending: boolean }>(
      keysBehindSql(tx.workspaceId),
    )
  ).rows;
  if (row === undefined) return false;
  // A walk that has rewritten the rows but not yet re-counted them
  // (`rebaselineKeyCounts`) is still behind: its counts are not to be read.
  if (row.pending === true) return true;
  if (row.hi === null) return false;
  return row.hi === -1 || row.lo !== v || row.hi !== v;
}

/** Live observations an older normaliser may have failed to turn into any key. */
function keylessIdentitySql(id: SQL, version: SQL): SQL {
  return sql`${version} is distinct from ${BLOCKING_KEY_VERSION}::int
    and not exists (select 1 from ${identityKeys} k where k.identity_id = ${id})
    and exists (select 1 from ${observations} o where o.identity_id = ${id}
      and o.value is not null and o.field in
        ('email', 'commit_email', 'handle', 'name', 'profile_url', 'url', 'xref', 'xref_mention', 'avatar_hash'))`;
}

/** Probe before opening a discovery savepoint: most scoped matches have keys. */
export async function scopedKeylessIds(tx: TenantTx, ids: readonly string[]): Promise<string[]> {
  const keyless: string[] = [];
  for (const part of chunk(ids)) {
    const rows = await tx.execute<{ id: string }>(sql`
      select id from ${identities} where id = any(${sql.param(part)}::uuid[])
        and ${keylessIdentitySql(sql`${identities.id}`, sql`${identities.keysVersion}`)}`);
    for (const row of rows.rows) keyless.push(row.id);
  }
  return keyless;
}

export async function repairScopedKeyless(tx: TenantTx, ids: readonly string[]): Promise<boolean> {
  const keyless = await scopedKeylessIds(tx, ids);
  if (keyless.length) await rebuildKeys(tx, keyless);
  return keyless.length > 0;
}

/**
 * Startup/terminal repair probe, deliberately separate from the per-match
 * version guard. A rollback can ingest
 * a wrapped address without producing a key, even beside entirely current rows.
 * The identity's completion marker makes even a zero-key derivation current.
 * A different version retries it, without holding matching behind on its own.
 * Erased stamps and observations that never produce keys need no repair.
 */
export async function keysNeedRebuild(tx: TenantTx): Promise<boolean> {
  if (await keysBehind(tx)) return true;
  const [row] = (
    await tx.execute<{ needed: boolean }>(sql`select exists (
    select 1 from ${identities} where ${keylessIdentitySql(sql`${identities.id}`, sql`${identities.keysVersion}`)}
  ) as needed`)
  ).rows;
  return row?.needed === true;
}

/** Throw `KeysBehindError` unless every key row is at the current version. */
export async function assertKeysCurrent(tx: TenantTx): Promise<void> {
  if (await keysBehind(tx)) throw new KeysBehindError();
}

export interface KeyVersionStatus {
  /** `BLOCKING_KEY_VERSION`: the forms this code writes. */
  version: number;
  /** Some key row is not at `version`; matching is deferred until the rebuild finishes. */
  behind: boolean;
  /** Key rows not at `version`: the rebuild's remaining work. */
  staleKeys: number;
  totalKeys: number;
  /**
   * Identities any key writer (ingest, the walk, erasure…) could not fully
   * key, accumulated. Ids, never
   * a value; the first twenty are listed.
   */
  unkeyableIdentities: number;
  unkeyableIdentityIds: string[];
}

/** How far this workspace's keys are from current, for `get_ops_status`. One index-only pass. */
export async function keyVersionStatus(tx: TenantTx): Promise<KeyVersionStatus> {
  const v = BLOCKING_KEY_VERSION;
  const [row] = (
    await tx.execute<{ stale: number; total: number }>(sql`select
      (count(*) filter (where key_version is distinct from ${v}::int))::int as stale,
      count(*)::int as total
      from ${identityKeys}`)
  ).rows;
  const stale = row?.stale ?? 0;
  const [recorded] = (
    await tx.execute<{ n: number | null; ids: string[] | null }>(
      sql`select jsonb_array_length(matching -> 'unkeyableIdentityIds') as n,
        (select array_agg(x) from (select jsonb_array_elements_text(matching -> 'unkeyableIdentityIds') as x limit 20) f) as ids
        from ${workspaceSettings}`,
    )
  ).rows;
  return {
    version: v,
    behind: stale > 0 || (await keysBehind(tx)),
    staleKeys: stale,
    totalKeys: row?.total ?? 0,
    unkeyableIdentities: recorded?.n ?? 0,
    unkeyableIdentityIds: recorded?.ids ?? [],
  };
}

/** Mark (or clear) a walk whose counts are not yet re-counted: `keysBehind` reads it. */
async function setCountsPending(tx: TenantTx, pending: boolean): Promise<void> {
  const value = sql`jsonb_build_object('keyCountsPending', ${pending}::boolean)`;
  await tx.execute(sql`
    insert into ${workspaceSettings} (matching) values (${value})
    on conflict (workspace_id) do update
      set matching = ${workspaceSettings}.matching || ${value}`);
}

/** Distinct key values re-counted per transaction by `rebaselineKeyCounts`. */
export const KEY_COUNT_REBASELINE_BATCH = 50_000;

/**
 * Set `identity_key_counts` to a GROUP BY over `identity_keys`, a batch of
 * values at a time in key order, each batch its own transaction under the
 * graph fence: counted, written (set, not added) and every count row in the
 * batch's range with no keys behind it deleted.
 *
 * A delta cannot repair an already incorrect count: a key whose form does
 * not change is deleted and rewritten as itself, a delta of zero. A missing
 * count would stay missing and score as unique. The walk therefore defers
 * count updates until this recount, which also repairs empty or stale counts.
 *
 * The batch is the next values after the previous batch's last, in
 * `(kind, value)` order. Those comparisons are filters, not index
 * conditions: `blocking_key_kind`'s operators are not leakproof, so under row
 * security nothing past `workspace_id` reaches the index (`match.ts`
 * explains), and each batch reads the workspace's keys once.
 */
export async function rebaselineKeyCounts(
  tenant: KeyRebuildRunner,
  batch = KEY_COUNT_REBASELINE_BATCH,
): Promise<{ batches: number; values: number; maxFenceMs: number }> {
  let after: { kind: string; value: string } | null = null;
  const out = { batches: 0, values: 0, maxFenceMs: 0 };
  for (;;) {
    const from: { kind: string; value: string } | null = after;
    type Step = {
      rows: number;
      last: { kind: string; value: string } | undefined;
      fenceMs: number;
    };
    const step: Step = await tenant(async (tx): Promise<Step> => {
      await lockWorkspace(tx, 'exclusive', 'keys.rebaseline');
      const started = performance.now();
      await invalidateEmployerCounts(tx);
      const past: SQL =
        from === null
          ? sql`true`
          : sql`(kind > ${from.kind}::blocking_key_kind or (kind = ${from.kind}::blocking_key_kind and value > ${from.value}))`;
      const rows: { kind: string; value: string; n: number }[] = (
        await tx.execute<{ kind: string; value: string; n: number }>(sql`
          select k.kind::text as kind, k.value, count(*)::int as n from ${identityKeys} k
          where ${past}
          group by k.kind, k.value
          -- The enum's order, the order of the filter and of the index: not
          -- the text alias's, or a batch boundary would skip or repeat values.
          order by k.kind, k.value limit ${batch}`)
      ).rows;
      const last = rows.length === batch ? rows[rows.length - 1] : undefined;
      if (rows.length > 0) {
        await tx.execute(sql`
          insert into ${identityKeyCounts} (kind, value, n)
          select u.kind::blocking_key_kind, u.value, u.n
          from unnest(${sql.param(rows.map((r) => r.kind))}::text[], ${sql.param(rows.map((r) => r.value))}::text[], ${sql.param(rows.map((r) => r.n))}::int[]) as u(kind, value, n)
          order by 1, 2
          on conflict (workspace_id, kind, value) do update
            set n = excluded.n, refreshed_at = now()`);
      }
      // Count rows in this batch's range that no key holds any more.
      const upTo =
        last === undefined
          ? sql`true`
          : sql`(kind < ${last.kind}::blocking_key_kind or (kind = ${last.kind}::blocking_key_kind and value <= ${last.value}))`;
      await tx.execute(sql`
        delete from ${identityKeyCounts}
        where ${past} and ${upTo}
          and not ((kind::text || ':' || value) = any(${sql.param(rows.map((r) => `${r.kind}:${r.value}`))}::text[]))`);
      // The completed exclusive recount publishes the domain projection too;
      // shared writers must never bootstrap it by locking workspace settings.
      if (last === undefined) await rebuildEmployerCounts(tx);
      return { rows: rows.length, last, fenceMs: Math.round(performance.now() - started) };
    });
    out.batches += 1;
    out.values += step.rows;
    out.maxFenceMs = Math.max(out.maxFenceMs, step.fenceMs);
    if (step.last === undefined) return out;
    after = { kind: step.last.kind, value: step.last.value };
  }
}

/** Identities per page: one transaction, one graph-fence hold, one page of observations in memory. */
export const KEY_REBUILD_PAGE = 2_000;

export interface KeyRebuildPage {
  /** Identities the page walked past. */
  scanned: number;
  /** Of those, the ones whose keys were rebuilt. */
  identities: number;
  /** Key rows written. */
  keys: number;
  /** Identities whose keys could not all be derived (`rebuildKeys`); written anyway. */
  unkeyable: string[];
  /** Identities whose derivation completed with zero keys; marked done at this version. */
  keyless: string[];
  /** The last identity id walked, or `null` when the walk is done. */
  next: string | null;
  /** How long the page held the graph fence, ms. */
  fenceMs: number;
}

/**
 * Rebuild one page: the next `pageSize` identities after `after` in id order,
 * of which those holding a key row not at the current version, or no key row
 * at all without a current completion marker, get their keys rewritten.
 * Keyless-only pages move counts by delta; version-behind pages wait for recount.
 * Takes the graph fence first and holds it for this page only.
 */
export async function rebuildKeysPage(
  tx: TenantTx,
  after: string | null,
  options: {
    pageSize?: number;
    /** Only repair zero-key identities when every stored key is already current. */
    onlyKeyless?: boolean;
    excludedDomains?: ReadonlySet<string>;
    keyer?: RebuildKeysOptions['keyer'];
  } = {},
): Promise<KeyRebuildPage> {
  const pageSize = options.pageSize ?? KEY_REBUILD_PAGE;
  const v = BLOCKING_KEY_VERSION;
  await lockWorkspace(tx, 'exclusive', 'keys.rebuild');
  const started = performance.now();
  const accounts = (
    await tx.execute<{ id: string; github: boolean }>(sql`select id,
      source_kind = 'github' and external_id ~ '^([0-9]+$|login:)' as github from ${identities}
      where ${after === null ? sql`true` : sql`id > ${after}::uuid`}
        ${options.onlyKeyless === true ? sql`and ${keylessIdentitySql(sql`${identities.id}`, sql`${identities.keysVersion}`)}` : sql``}
      order by id limit ${pageSize}`)
  ).rows;
  const walked = accounts.map((r) => r.id);
  if (walked.length === 0)
    return {
      scanned: 0,
      identities: 0,
      keys: 0,
      unkeyable: [],
      keyless: [],
      next: null,
      fenceMs: 0,
    };
  const stale = (
    await tx.execute<{
      id: string;
    }>(sql`select i.id from ${identities} i
      where i.id = any(${sql.param(walked)}::uuid[]) and (
        exists (
          select 1 from ${identityKeys} k
          where k.identity_id = i.id and k.key_version is distinct from ${v}::int)
        or (${keylessIdentitySql(sql`i.id`, sql`i.keys_version`)}))`)
  ).rows.map((r) => r.id);
  const rebuilt =
    stale.length === 0
      ? { identities: 0, keys: 0, unkeyable: [], keyless: [] }
      : await rebuildKeys(tx, stale, {
          // Zero-key repairs have no old rows: their deltas are exact.
          adjustCounts: options.onlyKeyless === true,
          ...(options.keyer !== undefined ? { keyer: options.keyer } : {}),
          ...(options.excludedDomains !== undefined
            ? { excludedDomains: options.excludedDomains }
            : {}),
        });
  // A cached profile may publish a login whose ownership the current keys
  // decline. Repair it in the same page transaction.
  const legacy = await legacyGithubCommitObservations(
    tx,
    accounts.filter((i) => i.github).map((i) => i.id),
  );
  if (legacy.length) {
    await recomputeProfiles(tx, [...new Set(legacy.map((o) => o.member_id))]);
  }
  return {
    scanned: walked.length,
    identities: rebuilt.identities,
    keys: rebuilt.keys,
    unkeyable: rebuilt.unkeyable,
    keyless: rebuilt.keyless,
    next: walked.length < pageSize ? null : (walked[walked.length - 1] as string),
    fenceMs: Math.round(performance.now() - started),
  };
}

export interface KeyRebuildReport {
  /** Whether stale rows or keyless observations needed a repair walk. */
  rebuilt: boolean;
  /** Whether it is still behind after the walk (an older release still writing, or a restore mid-walk). */
  behind: boolean;
  pages: number;
  scanned: number;
  identities: number;
  keys: number;
  /**
   * Identities the walk could not fully key.
   * They are written at the current version with what could be keyed, so the
   * workspace is not held behind; the count is recorded for `get_ops_status`.
   */
  unkeyable: number;
  /** Identities the walk derived zero keys for: complete, and marked done at this version. */
  keyless: number;
  /** The longest the graph fence was held by one page, ms. */
  maxFenceMs: number;
  ms: number;
}

/** A tenant transaction runner: `(fn) => db.tenant(workspaceId, fn)`. */
export type KeyRebuildRunner = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;

export interface RebuildStaleKeysOptions {
  pageSize?: number;
  /** `rebuildKeys`' keyer, for a test that makes one identity unkeyable. */
  keyer?: RebuildKeysOptions['keyer'];
  /** Values re-counted per transaction at the end (`rebaselineKeyCounts`); a test makes it small. */
  rebaselineBatch?: number;
  /** Called after each committed page. */
  onPage?: (page: KeyRebuildPage) => void;
}

/**
 * Bring a workspace's keys to `BLOCKING_KEY_VERSION`, page by page, each page
 * in its own transaction from `tenant`. Current rows also get a keyless probe;
 * when only keyless observations need repair, the walk pages over those alone.
 * Idempotent and safe to interrupt: a second walk skips what the first did,
 * and two walks at once (a CLI `match` beside the queue) each rewrite an
 * identity under the fence from the rows they find there.
 */
export async function rebuildStaleKeys(
  tenant: KeyRebuildRunner,
  options: RebuildStaleKeysOptions = {},
): Promise<KeyRebuildReport> {
  const started = performance.now();
  const report: KeyRebuildReport = {
    rebuilt: false,
    behind: false,
    pages: 0,
    scanned: 0,
    identities: 0,
    keys: 0,
    unkeyable: 0,
    keyless: 0,
    maxFenceMs: 0,
    ms: 0,
  };
  // Terminal matching calls this runner before opening its matcher transaction.
  // Release any bootstrap fence before scoring, even when keys are current.
  await tenant(prepareEmployerCounts);
  const versionBehind = await tenant((tx) => keysBehind(tx));
  if (!versionBehind && !(await tenant((tx) => keysNeedRebuild(tx)))) return report;
  report.rebuilt = true;
  // Behind until the counts are re-counted too, even once every row is current.
  if (versionBehind) await tenant((tx) => setCountsPending(tx, true));
  // Read once for the walk, outside any fence: one GROUP BY over the
  // addresses, and a domain crossing the threshold mid-walk changes nothing
  // that the next ingest's own rebuild would not.
  const excluded = await tenant((tx) => excludedDomains(tx));
  let after: string | null = null;
  for (;;) {
    const cursor: string | null = after;
    const page: KeyRebuildPage = await tenant((tx) =>
      rebuildKeysPage(tx, cursor, {
        excludedDomains: excluded,
        onlyKeyless: !versionBehind,
        ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
        ...(options.keyer !== undefined ? { keyer: options.keyer } : {}),
      }),
    );
    report.pages += 1;
    report.scanned += page.scanned;
    report.identities += page.identities;
    report.keys += page.keys;
    report.unkeyable += page.unkeyable.length;
    report.keyless += page.keyless.length;
    report.maxFenceMs = Math.max(report.maxFenceMs, page.fenceMs);
    options.onPage?.(page);
    if (page.next === null) break;
    after = page.next;
  }
  if (versionBehind) {
    const rebased = await rebaselineKeyCounts(tenant, options.rebaselineBatch);
    report.maxFenceMs = Math.max(report.maxFenceMs, rebased.maxFenceMs);
    await tenant((tx) => setCountsPending(tx, false));
  }
  report.behind = await tenant((tx) => keysBehind(tx));
  report.ms = Math.round(performance.now() - started);
  return report;
}
