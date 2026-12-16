import type { reconcileJobIndexes } from '@ocmgr/db';
import type { Db, FetchOptions, Job, PgBoss } from 'pg-boss';
import { z } from 'zod';

/**
 * Backfill pages share a handful of slots across the whole instance (the
 * queue's `groupConcurrency`). pg-boss alone hands the next free slot to the
 * oldest ready page, which treats a 160-second GitHub page and a two-second
 * Discourse page as equal turns: a workspace with long pages, or with many
 * connections, then holds every slot while another connection's walk advances
 * one page every few minutes (load test g3).
 *
 * Selection happens before the claim, as for `ingest.inbound`, and changes only
 * *which* ready page is claimed: the claim is still pg-boss's own fetch (with
 * `jobIds`), so singleton keys, the global group limit, expiry, retries and the
 * receipt each page commits behave exactly as before. Nothing is requeued,
 * reprioritised or cut short.
 *
 * Two rules, in order:
 *  1. Workspaces. While several workspaces have backfill work (ready or
 *     running anywhere), each may hold at most ceil(slots / workspaces) of the
 *     instance's running pages, minimum one; `maximum` (OCMGR_BACKFILL_MAX_SHARE)
 *     lowers that ceiling. A slot nobody under their share can use is borrowed,
 *     so a lone workspace still gets every slot. Running counts are read from
 *     the job table, so they hold across worker processes.
 *  2. Slot time. Among the candidates, the workspace — then the connection —
 *     that has used the least slot time recently goes first. A connection whose
 *     pages are short therefore gets many pages through while a long one runs,
 *     instead of one page per round. Slot time is this process's own accounting;
 *     a workspace or connection that stops waiting is forgotten, and one that
 *     (re)appears starts level with the least-served contender rather than at
 *     zero, so a newcomer cannot starve an incumbent either.
 *
 * Each connection is already its own singleton key, so at most one of its pages
 * runs at a time. The targeted native claim bypasses the stale monitor cache;
 * the live heads query and pg-boss's unique active-key index enforce exclusion.
 */

/** Zero selects the automatic share; a positive value only lowers it under contention. */
export const BackfillMaxShare = z.coerce.number().int().min(0).max(4).default(0);

export function backfillShare(slots: number, workspaces: number, maximum = 0): number {
  if (workspaces <= 1) return slots;
  return Math.max(1, Math.min(Math.ceil(slots / workspaces), maximum || slots));
}

/**
 * Heads considered per admission: one per connection with a due page, taken
 * round-robin across workspaces (each workspace's oldest head, then each one's
 * second, …), so a workspace with hundreds of waiting connections cannot push
 * another workspace's only head out of the window. Past this many waiting
 * *workspaces* the newest are not candidates, nor counted as contenders, until
 * older heads are claimed: fairness then degrades towards oldest-first.
 */
const HEAD_LIMIT = 256;
/** Lost claims (another process won the row) tried before giving the slot back. */
const CLAIM_ATTEMPTS = 8;

function checkSchema(schema: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
}

/**
 * One JSON row: the oldest due page of every connection with nothing running
 * (pg-boss's own order within a key), workspaces interleaved, and every running
 * page of the queue with its owner. Running rows are few (the group limit), and
 * the active-row index (migration 0330) finds them without touching the
 * backlog. Heads cost a sort of the queue's due rows, so with `gated` ($2, the
 * instance-wide slot count) they are skipped while every slot is taken.
 */
export function backfillHeadsSql(schema: string, limit = HEAD_LIMIT, gated = false) {
  checkSchema(schema);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('unexpected head limit');
  const gate = gated ? 'AND (SELECT count(*) FROM running) < $2' : '';
  const owner = "lower(coalesce(data->>'workspaceId', ''))";
  const key = 'lower(coalesce(singleton_key, id::text))';
  return `WITH running AS MATERIALIZED (
    SELECT ${owner} AS workspace, ${key} AS connection
    FROM ${schema}.job WHERE name = $1 AND state = 'active'
  ), heads AS (
    SELECT DISTINCT ON (${key}) id, ${owner} AS workspace, ${key} AS connection,
      priority, created_on
    FROM ${schema}.job j
    WHERE name = $1 AND state < 'active' AND NOT blocked AND start_after <= now()
      AND ${key} NOT IN (SELECT connection FROM running) ${gate}
    ORDER BY ${key}, priority DESC, created_on, id
  ), turns AS (
    SELECT id, workspace, connection, priority, created_on, row_number() OVER (
      PARTITION BY workspace ORDER BY priority DESC, created_on, id) AS turn
    FROM heads
  ), oldest AS (
    SELECT id, workspace, connection, turn, priority, created_on FROM turns
    ORDER BY turn, priority DESC, created_on, id LIMIT ${limit}
  )
  SELECT
    (SELECT coalesce(json_agg(json_build_object(
      'id', id, 'workspace', workspace, 'connection', connection)
      ORDER BY turn, priority DESC, created_on, id), '[]'::json) FROM oldest) AS heads,
    (SELECT coalesce(json_agg(json_build_object(
      'workspace', workspace, 'connection', connection)), '[]'::json) FROM running) AS running`;
}

export interface BackfillHead {
  id: string;
  workspace: string;
  connection: string;
}

export async function backfillHeads(
  boss: PgBoss,
  schema: string,
  queue: string,
  slots?: number,
  db = boss.getDb(),
) {
  const gated = slots !== undefined;
  const { rows } = await db.executeSql(
    backfillHeadsSql(schema, HEAD_LIMIT, gated),
    gated ? [queue, slots] : [queue],
  );
  const row = (rows[0] ?? {}) as { heads?: BackfillHead[]; running?: Omit<BackfillHead, 'id'>[] };
  return { heads: row.heads ?? [], running: row.running ?? [] };
}

type Claim = { head: BackfillHead; row: Job<unknown> };

/**
 * Workers can have different local rankings. SKIP LOCKED protects one job, but
 * two workers can select different jobs for the same last slot. Take a short
 * per-queue lock before reading the running rows and keep the native UPDATE
 * on that client. A competing poll steps aside without holding a connection
 * waiting for the other process. Never hold the lock while running a page.
 */
async function withAdmission(
  boss: PgBoss,
  schema: string,
  queue: string,
  slots: number,
  claim: (db: Db) => Promise<Claim | undefined>,
) {
  // Same pg-boss 12 adapter as runner.ts. Idle queues need just one probe.
  const adapter = boss.getDb() as Db & { pool: Parameters<typeof reconcileJobIndexes>[0] };
  const due = await adapter.executeSql(
    `SELECT 1 FROM ${schema}.job WHERE name = $1 AND state < 'active'
       AND NOT blocked AND start_after <= now()
       AND (SELECT count(*) FROM ${schema}.job WHERE name = $1 AND state = 'active') < $2
       LIMIT 1`,
    [queue, slots],
  );
  if (!due.rows.length) return;
  const client = await adapter.pool.connect();
  let clean = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const lock = await client.query(
      'SELECT pg_try_advisory_xact_lock(20261214, hashtext($1)) AS acquired',
      [`${schema}:${queue}`],
    );
    const result = lock.rows[0]?.acquired
      ? await claim({ executeSql: (text, values) => client.query(text, values) })
      : undefined;
    await client.query('COMMIT');
    clean = true;
    return result;
  } finally {
    // A failed statement, BEGIN or COMMIT must not leak a transaction or lock.
    client.release(!clean);
  }
}

export interface BackfillFairShareOptions {
  /** This process's slots for the queue (`localConcurrency`). */
  slots: number;
  /** The instance-wide limit (`groupConcurrency`), when one is set. */
  global?: number;
  /** OCMGR_BACKFILL_MAX_SHARE: 0 = automatic. */
  maximum: number;
  now?: () => number;
}

export function createBackfillFairShare(
  boss: PgBoss,
  schema: string,
  queue: string,
  options: BackfillFairShareOptions,
) {
  checkSchema(schema);
  const now = options.now ?? (() => performance.now());
  const slots = options.global ?? options.slots;
  type Running = {
    row: Job<unknown>;
    workspace: string;
    connection: string;
    startedAt: number;
    expiresAt: number;
  };
  const running = new Map<string, Running>();
  // Completed slot milliseconds per `w:` workspace and `c:` connection key.
  const used = new Map<string, number>();
  let stopped = false;
  let admission = Promise.resolve();

  const release = (id: string, row?: Job<unknown>) => {
    const page = running.get(id);
    // An expired attempt can finish after a retry has claimed the same ID.
    if (!page || (row && page.row !== row)) return;
    running.delete(id);
    const spent = Math.max(0, Math.min(now(), page.expiresAt) - page.startedAt);
    for (const key of [`w:${page.workspace}`, `c:${page.connection}`])
      if (used.has(key)) used.set(key, (used.get(key) ?? 0) + spent);
  };
  /** Completed time plus the time pages this process is running have held so far. */
  const spent = (key: string) => {
    let total = used.get(key) ?? 0;
    const at = now();
    for (const page of running.values())
      if (key === `w:${page.workspace}` || key === `c:${page.connection}`)
        total += Math.max(0, at - page.startedAt);
    return total;
  };
  /**
   * Forget whoever stopped waiting; level newcomers with the least-served
   * contender. A workspace is levelled against every workspace, a connection
   * only against its own workspace's connections: connection time orders pages
   * inside a workspace, and another workspace's connections (whose pages may be
   * running in other processes, unseen here) say nothing about that order.
   */
  const level = (pages: readonly Omit<BackfillHead, 'id'>[]) => {
    const demand = new Map<string, string>();
    for (const page of pages) {
      demand.set(`w:${page.workspace}`, 'w:');
      demand.set(`c:${page.connection}`, `c:${page.workspace}`);
    }
    for (const key of used.keys()) if (!demand.has(key)) used.delete(key);
    const floors = new Map<string, number>();
    for (const key of used.keys()) {
      const group = demand.get(key) as string;
      floors.set(group, Math.min(floors.get(group) ?? Number.POSITIVE_INFINITY, spent(key)));
    }
    for (const [key, group] of demand)
      if (!used.has(key)) {
        // Credit time this process already has running for the key, so the
        // newcomer's effective total starts at the floor, not above it.
        used.set(key, 0);
        used.set(key, Math.max(0, (floors.get(group) ?? 0) - spent(key)));
      }
  };

  async function claim(db: Db, fetchOptions: FetchOptions): Promise<Claim | undefined> {
    const state = await backfillHeads(boss, schema, queue, slots, db);
    if (stopped || state.heads.length === 0) return;
    // Every instance-wide slot is taken: pg-boss would refuse each claim.
    if (state.running.length >= slots) return;
    level([...state.heads, ...state.running]);
    const holding = new Map<string, number>();
    for (const page of state.running)
      holding.set(page.workspace, (holding.get(page.workspace) ?? 0) + 1);
    const workspaces = new Set([...state.heads, ...state.running].map((p) => p.workspace));
    const share = backfillShare(slots, workspaces.size, options.maximum);
    // Workspaces by their slot time, then each workspace's heads by its
    // connections' slot time. Connection time is only compared inside a
    // workspace (it is levelled per workspace); equal workspaces keep the
    // heads query's order.
    const byWorkspace = new Map<string, { head: BackfillHead; order: number; time: number }[]>();
    state.heads.forEach((head, order) => {
      const heads = byWorkspace.get(head.workspace) ?? [];
      heads.push({ head, order, time: spent(`c:${head.connection}`) });
      byWorkspace.set(head.workspace, heads);
    });
    const ranked = [...byWorkspace]
      .map(([workspace, heads]) => ({
        time: spent(`w:${workspace}`),
        first: heads[0]?.order ?? 0,
        heads: heads.sort((a, b) => a.time - b.time || a.order - b.order),
      }))
      .sort((a, b) => a.time - b.time || a.first - b.first)
      .flatMap(({ heads }) => heads.map(({ head }) => head));
    const tried = new Set<BackfillHead>();
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
      const open = ranked.filter((head) => !tried.has(head));
      // A workspace below its share first. Borrow a spare slot when none is
      // waiting, or when every such head has lost its claim, rather than
      // leaving the slot idle until the next poll.
      const head =
        open.find((candidate) => (holding.get(candidate.workspace) ?? 0) < share) ?? open[0];
      if (!head) break;
      tried.add(head);
      // A process outside the admission lock (an older worker mid-deploy, an
      // operator) can activate the same singleton key between our read and
      // this claim; job_i2 then raises 23505. That is a lost claim, not a
      // failed transaction: roll back to the savepoint and try the next head.
      let rows: Job<unknown>[];
      await db.executeSql('SAVEPOINT backfill_claim');
      try {
        rows = await boss.fetch<unknown>(queue, {
          ...fetchOptions,
          db,
          batchSize: 1,
          jobIds: [head.id],
        });
        await db.executeSql('RELEASE SAVEPOINT backfill_claim');
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== '23505') throw error;
        await db.executeSql('ROLLBACK TO SAVEPOINT backfill_claim');
        rows = [];
      }
      const [row] = rows;
      if (row) return { head, row };
      if (stopped) return;
      // An older worker or a concurrent operator may have taken this
      // page. Conservatively count it before trying another connection.
      holding.set(head.workspace, (holding.get(head.workspace) ?? 0) + 1);
    }
    return undefined;
  }

  return {
    async fetch(fetchOptions: FetchOptions): Promise<Job<unknown>[]> {
      if (stopped) return [];
      const previous = admission;
      let unlock!: () => void;
      admission = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await previous;
      try {
        if (stopped) return [];
        const at = now();
        for (const [id, page] of running) if (at >= page.expiresAt) release(id);
        const claimed = await withAdmission(boss, schema, queue, slots, (db) =>
          claim(db, fetchOptions),
        );
        if (!claimed) return [];
        const { head, row } = claimed;
        if (!stopped) {
          // Only charge a page once its claim has committed.
          release(row.id);
          const startedAt = now();
          running.set(row.id, {
            row,
            workspace: head.workspace,
            connection: head.connection,
            startedAt,
            // This is the native hard handler timeout, NOT heartbeat expiry.
            // Renewals keep a page alive past heartbeatSeconds but never extend
            // expireInSeconds; charge that whole lifetime. One second covers
            // the timeout handoff. Admission still counts live database rows.
            expiresAt: startedAt + (row.expireInSeconds ?? 900) * 1000 + 1000,
          });
        }
        return [row];
      } finally {
        unlock();
      }
    },
    /** Idempotent: settles the slot time of a page this process claimed. */
    release,
    /** Terminal, like the runner's AbortController. */
    stop() {
      stopped = true;
      running.clear();
      used.clear();
    },
  };
}
