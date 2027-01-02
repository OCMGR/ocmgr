/**
 * Stale tenant statistics and the one sanctioned way to recover from them
 * (ADR 0039).
 *
 * Every workspace shares each table's statistics, so a tenant ingested since
 * the last ANALYZE can be estimated as near-empty while it holds thousands of
 * rows, and the planner then picks nested loops that repeat a whole-tenant scan
 * per outer row. A path may react to that only after it has *proved* it: the
 * plan-only estimate for a base relation or a path's exact scope is below
 * {@link NEAR_EMPTY_ESTIMATE}, and a witness query reading at most
 * {@link UNDERESTIMATE_FACTOR} times that many rows finds them all. Genuinely
 * empty or tiny tenants never pass, so they keep their ordinary plans.
 *
 * A relation no ANALYZE has ever seen (`pg_class.reltuples = -1`) is the one
 * exception to "an estimate of ten or more is believed": with no statistics the
 * planner prices the tenant at half a percent of the relation's size, so a
 * never-analysed relation of a few thousand rows estimates a tenant holding
 * all of them at a couple of dozen. Below
 * {@link NEVER_ANALYSED_ESTIMATE}, such an estimate is witnessed the same way.
 *
 * The reaction is either a query-shape change the caller makes on that answer,
 * or {@link withPlanRecovery}: `enable_nestloop` and/or `jit` off with
 * `set_config(…, true)` around the statements that need it, restored in
 * `finally`. Nothing here is a server- or role-level setting or a planner-hint
 * extension.
 *
 * `statistics.refresh` (`./statistics.ts`) closes the window this covers about a
 * minute after an import. Inside that minute a read can still be slow.
 */
import { jobApplicationName } from '@ocmgr/telemetry';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { PLAN_RECOVERY_UNNAMED } from './prepared.js';
import type { Tx } from './tenant.js';

/** Keep a plan-sensitive statement unnamed so PostgreSQL plans it for the
 * current parameters and tenant, including any transaction-local recovery
 * settings. The suffix preserves the leading SQL for instrumentation. */
export function withFreshPlan(query: SQL): SQL {
  return sql`${query} ${sql.raw(PLAN_RECOVERY_UNNAMED)}`;
}

/** An estimate at or above this is believed. */
export const NEAR_EMPTY_ESTIMATE = 10;
/** A witness must find this many times the estimate to disprove it. */
export const UNDERESTIMATE_FACTOR = 8;
/**
 * The ceiling instead of {@link NEAR_EMPTY_ESTIMATE} when a relation the probe
 * reads has never been analysed.
 *
 * With no statistics Postgres prices `workspace_id = …` at its default
 * equality selectivity, 0.5%, of the relation's estimated size: a tenant
 * holding thousands of rows can be estimated above the ten-row ceiling and
 * keep a plan whose work multiplies. Any estimate under 125 on such a
 * relation is witnessed, at most 1,000 rows — the cap segment routing uses —
 * which covers never-analysed relations of up to about 25,000 rows. Past that,
 * autovacuum's analyse threshold (fifty rows changed on a relation it has never
 * analysed) has normally run long before.
 */
export const NEVER_ANALYSED_ESTIMATE = 125;

/** A SELECT to estimate and, when needed, to count a bounded sample of. */
export interface EstimateProbe {
  /** `select <column> from …`, with no LIMIT: the relation or exact scope. */
  select: SQL;
  /** The witness subquery's alias; it names the probe in captured SQL. */
  label: string;
}

const LABEL = /^[a-z][a-z0-9_]*$/;

/*
 * One transaction's answers, shared by every read in it that asks the same
 * question.
 *
 * A write path can compile one segment predicate per live segment, and each
 * compile asks about the same tenant relations; an organisation refresh on
 * every profile recompute does the same. The answers are keyed by
 * the probe's rendered SQL and parameters and held against the transaction
 * object, so two reads share an answer exactly when they asked the same thing
 * in the same transaction, and nothing survives it: statistics move between
 * transactions, and a later transaction must look again. A savepoint is a
 * different object and asks afresh, which is merely conservative.
 *
 * What is shared, and why it is safe to share within a transaction:
 * - the plan-only estimate. It reads the statistics and the relation's size,
 *   neither of which this transaction's own work changes in any way that moves
 *   a near-empty estimate across the ten-row line;
 * - a *disproved* verdict. The witness found at least eight times the estimate,
 *   and an append-only tenant does not lose those rows before commit.
 *
 * A witness that fell short is **not** shared: the same transaction may insert
 * the rows that would disprove the estimate next time (an ingest page, then its
 * segment evaluation), so that witness runs again. It reads at most eighty rows.
 * And whatever is shared chooses a plan, never a result (ADR 0039).
 *
 * The key also names the workspace the handle was scoped to.
 * Tenant transactions set it once, but an owner transaction can scope the same
 * object to one workspace and then another (the usage rollup's adapter assigns
 * `workspaceId` onto the transaction it was given), and the same SQL under
 * row-level security is a different question in each: one workspace's
 * disproved verdict must not change another's plan. A handle with no workspace
 * (a sweeper) keys on none. The parameters are keyed as values, with a bigint
 * spelled out rather than refused by `JSON.stringify`.
 *
 * And it names the role the handle runs as, because row-level
 * security is the role's as much as the workspace's: the usage rollup's
 * adapter runs `ocmgr_app` inside an owner transaction and hands the owner
 * back the same object, still carrying `workspaceId`, so an owner probe of the
 * same SQL afterwards must not reuse the app role's answer. The role is the
 * one {@link setRole} wrote where the role was set, so keying on it costs
 * no statement; a handle whose role nobody recorded keys on none.
 */
interface PlanEstimate {
  rows: number | undefined;
  /** Every relation the plan scans, by name. */
  relations: string[];
}
interface ProbeMemo {
  estimates: Map<string, Promise<PlanEstimate>>;
  disproved: Set<string>;
  /** Whether any of a sorted set of relations has never been analysed. */
  neverAnalysed: Map<string, Promise<boolean>>;
}
const memos = new WeakMap<object, ProbeMemo>();
const dialect = new PgDialect();

function memoFor(tx: Tx): ProbeMemo {
  let memo = memos.get(tx);
  if (memo === undefined) {
    memo = { estimates: new Map(), disproved: new Set(), neverAnalysed: new Map() };
    memos.set(tx, memo);
  }
  return memo;
}

const ROLE = Symbol('ocmgr.planRole');

/** Change role and probe namespace together. A timeout, and any other
 * transaction-local settings, share the same setup round trip; the role is
 * set first in the select list, before anything the caller runs next.
 * The session is always on UTC here: weeks, months and zoneless dates in SQL
 * must not follow the time zone a self-hosted server happens to be set to.
 * Use ISO output and keep the session's date order so PostgreSQL parses
 * previously saved positions as before.
 * JIT is off as in the Postgres we ship: compiling one of these reads on a
 * server that has it on (the default) took longer than running it, enough to
 * pass an analytics read's five-second limit on 20,000 members. */
export async function setRole(
  tx: Tx,
  role: string,
  statementTimeout?: string,
  settings: Readonly<Record<string, string>> = {},
): Promise<void> {
  const timeout =
    statementTimeout === undefined
      ? sql``
      : sql`, set_config('statement_timeout', ${statementTimeout}, true)`;
  const applicationName = jobApplicationName();
  const extra = Object.entries({
    ...settings,
    ...(applicationName ? { application_name: applicationName } : {}),
  }).map(([name, value]) => sql`, set_config(${name}, ${value}, true)`);
  await tx.execute(
    withFreshPlan(
      sql`select set_config('role', ${role}, true), set_config('TimeZone', 'UTC', true), set_config('DateStyle', 'ISO', true), set_config('jit', 'off', true)${timeout}${sql.join(extra, sql``)}`,
    ),
  );
  // PostgreSQL's `none` restores the login owner, the handle's initial namespace.
  if (role === 'none') delete (tx as { [ROLE]?: string })[ROLE];
  else Object.assign(tx, { [ROLE]: role });
}

/** The role {@link setRole} last recorded on `tx`. */
export function recordedRole(tx: object): string | undefined {
  return (tx as { [ROLE]?: string })[ROLE];
}

function probeKey(tx: Tx, select: SQL): string {
  const query = dialect.sqlToQuery(select);
  const workspace = (tx as { workspaceId?: unknown }).workspaceId;
  return JSON.stringify(
    [
      typeof workspace === 'string' ? workspace : null,
      recordedRole(tx) ?? null,
      query.sql,
      query.params,
    ],
    (_key, value: unknown) => (typeof value === 'bigint' ? { bigint: value.toString() } : value),
  );
}

/** The planner's row estimate for `select`, without running it; asked once per transaction. */
export async function planRowEstimate(tx: Tx, select: SQL): Promise<number | undefined> {
  return (await planEstimate(tx, select)).rows;
}

function planEstimate(tx: Tx, select: SQL): Promise<PlanEstimate> {
  const { estimates } = memoFor(tx);
  const key = probeKey(tx, select);
  let estimate = estimates.get(key);
  if (estimate === undefined) {
    estimate = explainRows(tx, select);
    estimates.set(key, estimate);
    // A failed EXPLAIN is not an answer. The transaction is usually aborted by
    // then anyway, but nothing should replay the failure from here.
    estimate.catch(() => estimates.delete(key));
  }
  return estimate;
}

interface PlanNode {
  'Plan Rows'?: unknown;
  'Relation Name'?: unknown;
  Plans?: unknown;
}

async function explainRows(tx: Tx, select: SQL): Promise<PlanEstimate> {
  const plan = await tx.execute<{ 'QUERY PLAN': unknown }>(
    withFreshPlan(sql`explain (format json) ${select}`),
  );
  const root = plan.rows[0]?.['QUERY PLAN'];
  const top: PlanNode | undefined = Array.isArray(root) ? root[0]?.Plan : undefined;
  const estimated = top?.['Plan Rows'];
  const relations = new Set<string>();
  const walk = (node: PlanNode | undefined): void => {
    if (node === undefined || node === null || typeof node !== 'object') return;
    if (typeof node['Relation Name'] === 'string') relations.add(node['Relation Name']);
    if (Array.isArray(node.Plans)) for (const child of node.Plans) walk(child as PlanNode);
  };
  walk(top);
  return {
    rows:
      typeof estimated === 'number' && Number.isFinite(estimated) && estimated > 0
        ? estimated
        : undefined,
    relations: [...relations].sort(),
  };
}

/**
 * Whether any of `relations` has never been analysed (or vacuumed):
 * `reltuples` is -1 until the first ANALYZE or VACUUM. A catalog read, so it
 * is the same question in every workspace and role, and asked once per
 * transaction. The names are the plan's, resolved on the search path.
 */
function neverAnalysed(tx: Tx, relations: readonly string[]): Promise<boolean> {
  if (relations.length === 0) return Promise.resolve(false);
  const { neverAnalysed: memo } = memoFor(tx);
  const key = JSON.stringify(relations);
  let answer = memo.get(key);
  if (answer === undefined) {
    answer = tx
      .execute<{ never: boolean | null }>(
        withFreshPlan(sql`
        select bool_or(c.reltuples < 0) as never
        from pg_catalog.pg_class c
        where c.oid = any(array(
          select pg_catalog.to_regclass(pg_catalog.quote_ident(n))
          from unnest(${sql.param([...relations])}::text[]) n
        ))
      `),
      )
      .then((r) => r.rows[0]?.never === true);
    memo.set(key, answer);
    answer.catch(() => memo.delete(key));
  }
  return answer;
}

/** How many rows `select` returns, reading at most `limit` of them. */
export async function witnessRows(
  tx: Tx,
  select: SQL,
  limit: number,
  label: string,
): Promise<number> {
  if (!LABEL.test(label)) throw new TypeError(`invalid witness label ${label}`);
  const witness = await tx.execute<{ n: number }>(
    withFreshPlan(sql`
    select count(*)::int as n from (
      ${select} limit ${limit}
    ) ${sql.raw(label)}
  `),
  );
  return witness.rows[0]?.n ?? 0;
}

/**
 * Whether `rows` found disproves a near-empty `estimate`. `ceiling` is
 * {@link NEAR_EMPTY_ESTIMATE}, or {@link NEVER_ANALYSED_ESTIMATE} when the
 * estimate rests on no statistics at all.
 */
export function disproves(
  estimate: number | undefined,
  rows: number,
  ceiling: number = NEAR_EMPTY_ESTIMATE,
): boolean {
  return estimate !== undefined && estimate < ceiling && rows >= estimate * UNDERESTIMATE_FACTOR;
}

/**
 * The ceiling under which `estimate` is witnessed rather than believed: ten
 * rows, or {@link NEVER_ANALYSED_ESTIMATE} when a relation the plan reads has
 * never been analysed and the estimate is therefore a default selectivity
 * rather than a statistic. `undefined` when the estimate is believed.
 */
async function witnessCeiling(tx: Tx, estimate: PlanEstimate): Promise<number | undefined> {
  const rows = estimate.rows;
  if (rows === undefined) return undefined;
  if (rows < NEAR_EMPTY_ESTIMATE) return NEAR_EMPTY_ESTIMATE;
  if (rows < NEVER_ANALYSED_ESTIMATE && (await neverAnalysed(tx, estimate.relations)))
    return NEVER_ANALYSED_ESTIMATE;
  return undefined;
}

/**
 * Whether the probe's near-empty estimate is wrong. `known` is a row count the
 * caller has already read under the same scope, which stands in for the
 * witness query.
 *
 * The estimate is shared across the transaction, and so is a witness that
 * disproved it; a caller's `known` count is its own evidence and is neither
 * read from nor written to that memo.
 */
export async function estimateDisproved(
  tx: Tx,
  probe: EstimateProbe,
  known?: number,
): Promise<boolean> {
  const memo = known === undefined ? memoFor(tx) : undefined;
  const key = memo === undefined ? undefined : probeKey(tx, probe.select);
  if (memo !== undefined && key !== undefined && memo.disproved.has(key)) return true;
  const planned = await planEstimate(tx, probe.select);
  const estimate = planned.rows;
  const ceiling = await witnessCeiling(tx, planned);
  if (estimate === undefined || ceiling === undefined) return false;
  const rows =
    known ??
    (await witnessRows(tx, probe.select, Math.ceil(estimate * UNDERESTIMATE_FACTOR), probe.label));
  const disproved = disproves(estimate, rows, ceiling);
  if (disproved && memo !== undefined && key !== undefined) memo.disproved.add(key);
  return disproved;
}

/** Whether any probe's estimate is disproved; stops at the first. */
export async function anyEstimateDisproved(
  tx: Tx,
  probes: readonly EstimateProbe[],
): Promise<boolean> {
  for (const probe of probes) if (await estimateDisproved(tx, probe)) return true;
  return false;
}

/** The caller's planner settings that a recovery may change. */
export type PlannerSettings = {
  nestloop: string;
  jit: string;
};

/**
 * `'joins'` turns nested loops and JIT off; `'jit'` turns only JIT off and
 * keeps the caller's join policy. Anything falsy leaves the settings alone.
 */
export type PlanRecovery = 'joins' | 'jit';

export async function plannerSettings(tx: Tx): Promise<PlannerSettings> {
  const [row] = (
    await tx.execute<PlannerSettings>(
      withFreshPlan(sql`
      select current_setting('enable_nestloop') as nestloop, current_setting('jit') as jit
    `),
    )
  ).rows;
  return { nestloop: row?.nestloop ?? 'on', jit: row?.jit ?? 'on' };
}

/**
 * Run `read` under a proven recovery, transaction-locally.
 *
 * `known` carries settings the caller already read in this transaction (a count
 * can select `current_setting(…)` beside its result), saving a round trip. The
 * settings are restored whether `read` returns or throws, so a JavaScript error
 * a caller catches inside the same live transaction does not leave them
 * changed. After a SQL error the transaction is aborted and refuses the
 * restore; that refusal is swallowed so the original error surfaces, and the
 * transaction or savepoint rollback restores `SET LOCAL` instead. Being local,
 * nothing outlives the transaction on a pooled connection either way.
 */
export async function withPlanRecovery<T>(
  tx: Tx,
  recovery: PlanRecovery | false | null | undefined,
  read: () => Promise<T>,
  known: { nestloop?: string | undefined; jit?: string | undefined } = {},
): Promise<T> {
  if (!recovery) return read();
  const previous =
    known.jit !== undefined && (recovery === 'jit' || known.nestloop !== undefined)
      ? { nestloop: known.nestloop ?? 'on', jit: known.jit }
      : await plannerSettings(tx);
  const changed: SQL[] = [];
  const restore: SQL[] = [];
  if (recovery === 'joins' && previous.nestloop !== 'off') {
    changed.push(sql`set_config('enable_nestloop','off',true)`);
    restore.push(sql`set_config('enable_nestloop',${previous.nestloop},true)`);
  }
  if (previous.jit !== 'off') {
    changed.push(sql`set_config('jit','off',true)`);
    restore.push(sql`set_config('jit',${previous.jit},true)`);
  }
  if (changed.length === 0) return read();
  await tx.execute(withFreshPlan(sql`select ${sql.join(changed, sql`,`)}`));
  const restoring = withFreshPlan(sql`select ${sql.join(restore, sql`,`)}`);
  let result: T;
  try {
    result = await read();
  } catch (error) {
    // The restore is attempted on the error path too (the `finally` of this
    // block, written out so the original error is never replaced). A SQL error
    // has aborted the transaction, which refuses the restore; its rollback
    // restores instead, and the original error is the one worth reporting.
    await tx.execute(restoring).catch(() => undefined);
    throw error;
  }
  await tx.execute(restoring);
  return result;
}
