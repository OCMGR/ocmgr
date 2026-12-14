import type { FetchOptions, Job, PgBoss } from 'pg-boss';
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
 * runs at a time; heads skip a connection whose page is running, which also
 * stops a stale `singletons_active` cache from wasting a fetch on it.
 */

/** Zero selects the automatic share; a positive value only lowers it under contention. */
export const BackfillMaxShare = z.coerce.number().int().min(0).max(4).default(0);

export function backfillShare(slots: number, workspaces: number, maximum = 0): number {
  if (workspaces <= 1) return slots;
  return Math.max(1, Math.min(Math.ceil(slots / workspaces), maximum || slots));
}

/** Heads considered per admission: enough for every connection on a large instance. */
const HEAD_LIMIT = 256;
/** Lost claims (another process won the row) tried before giving the slot back. */
const CLAIM_ATTEMPTS = 8;

function checkSchema(schema: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
}

/**
 * One JSON row: the oldest due page of every connection with nothing running
 * (pg-boss's own order within a key), and every running page of the queue with
 * its owner. Running rows are few (the group limit), and the active-row index
 * (migration 0330) finds them without touching the backlog.
 */
export function backfillHeadsSql(schema: string, limit = HEAD_LIMIT) {
  checkSchema(schema);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('unexpected head limit');
  const owner = "coalesce(data->>'workspaceId', '')";
  const key = 'coalesce(singleton_key, id::text)';
  return `WITH running AS MATERIALIZED (
    SELECT ${owner} AS workspace, ${key} AS connection
    FROM ${schema}.job WHERE name = $1 AND state = 'active'
  ), heads AS (
    SELECT DISTINCT ON (${key}) id, ${owner} AS workspace, ${key} AS connection,
      priority, created_on
    FROM ${schema}.job j
    WHERE name = $1 AND state < 'active' AND NOT blocked AND start_after <= now()
      AND ${key} NOT IN (SELECT connection FROM running)
    ORDER BY ${key}, priority DESC, created_on, id
  ), oldest AS (
    SELECT id, workspace, connection FROM heads
    ORDER BY priority DESC, created_on, id LIMIT ${limit}
  )
  SELECT
    (SELECT coalesce(json_agg(json_build_object(
      'id', id, 'workspace', workspace, 'connection', connection)), '[]'::json) FROM oldest) AS heads,
    (SELECT coalesce(json_agg(json_build_object(
      'workspace', workspace, 'connection', connection)), '[]'::json) FROM running) AS running`;
}

export interface BackfillHead {
  id: string;
  workspace: string;
  connection: string;
}

export async function backfillHeads(boss: PgBoss, schema: string, queue: string) {
  const { rows } = await boss.getDb().executeSql(backfillHeadsSql(schema), [queue]);
  const row = (rows[0] ?? {}) as { heads?: BackfillHead[]; running?: Omit<BackfillHead, 'id'>[] };
  return { heads: row.heads ?? [], running: row.running ?? [] };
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
  const now = options.now ?? Date.now;
  const slots = options.global ?? options.slots;
  type Running = { workspace: string; connection: string; startedAt: number; expiresAt: number };
  const running = new Map<string, Running>();
  // Completed slot milliseconds per `w:` workspace and `c:` connection key.
  const used = new Map<string, number>();
  let stopped = false;
  let admission = Promise.resolve();

  const release = (id: string) => {
    const page = running.get(id);
    if (!page) return;
    running.delete(id);
    const spent = Math.max(0, now() - page.startedAt);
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
  /** Forget whoever stopped waiting; level newcomers with the least-served contender. */
  const level = (demand: Set<string>) => {
    for (const key of used.keys()) if (!demand.has(key)) used.delete(key);
    for (const prefix of ['w:', 'c:']) {
      const known = [...used.keys()].filter((key) => key.startsWith(prefix)).map(spent);
      const floor = known.length ? Math.min(...known) : 0;
      for (const key of demand)
        if (key.startsWith(prefix) && !used.has(key)) {
          // Credit time this process already has running for the key, so the
          // newcomer's effective total starts at the floor, not above it.
          used.set(key, 0);
          used.set(key, Math.max(0, floor - spent(key)));
        }
    }
  };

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
        for (const [id, page] of running) if (at >= page.expiresAt) running.delete(id);
        const state = await backfillHeads(boss, schema, queue);
        if (stopped || state.heads.length === 0) return [];
        // Every instance-wide slot is taken: pg-boss would refuse each claim.
        if (state.running.length >= slots) return [];
        const demand = new Set<string>();
        for (const page of [...state.heads, ...state.running]) {
          demand.add(`w:${page.workspace}`);
          demand.add(`c:${page.connection}`);
        }
        level(demand);
        const holding = new Map<string, number>();
        for (const page of state.running)
          holding.set(page.workspace, (holding.get(page.workspace) ?? 0) + 1);
        const workspaces = new Set([...state.heads, ...state.running].map((p) => p.workspace));
        const share = backfillShare(slots, workspaces.size, options.maximum);
        const underserved = state.heads.filter(
          (head) => (holding.get(head.workspace) ?? 0) < share,
        );
        // Borrow a spare slot when no waiting workspace is below its share.
        const candidates = (underserved.length ? underserved : state.heads).map((head, order) => ({
          head,
          order,
          workspace: spent(`w:${head.workspace}`),
          connection: spent(`c:${head.connection}`),
        }));
        candidates.sort(
          (a, b) => a.workspace - b.workspace || a.connection - b.connection || a.order - b.order,
        );
        for (const { head } of candidates.slice(0, CLAIM_ATTEMPTS)) {
          const rows = await boss.fetch<unknown>(queue, {
            ...fetchOptions,
            batchSize: 1,
            jobIds: [head.id],
          });
          if (stopped) return rows;
          const [row] = rows;
          if (!row) continue;
          release(row.id);
          const startedAt = now();
          running.set(row.id, {
            workspace: head.workspace,
            connection: head.connection,
            startedAt,
            // pg-boss retries an expired page; one second covers the handoff.
            expiresAt: startedAt + (row.expireInSeconds ?? 900) * 1000 + 1000,
          });
          return rows;
        }
        return [];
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
