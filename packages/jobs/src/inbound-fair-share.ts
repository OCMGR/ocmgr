import { recordMetric } from '@ocmgr/telemetry';
import type { FetchOptions, Job, PgBoss } from 'pg-boss';
import { z } from 'zod';

/** Zero selects the automatic share; a positive value only lowers it under contention. */
export const InboundMaxShare = z.coerce.number().int().min(0).max(8).default(0);

export function inboundShare(slots: number, workspaces: number, maximum = 0): number {
  if (workspaces <= 1) return slots;
  return Math.max(1, Math.min(Math.ceil(slots / workspaces), maximum || slots));
}

const QUEUE = 'ingest.inbound';
const DISCOVERY_MS = 500;
const READY = `name = '${QUEUE}' AND state < 'active' AND NOT blocked`;
const WORKSPACE = "coalesce(data->>'workspaceId', '')";
const SUBJECT = "coalesce(group_id, '')";

function checkSchema(schema: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
}

/** At most two index seeks, regardless of receipt count. Future jobs are a
 * conservative contention signal; the head query checks their actual eligibility.
 */
export function inboundWorkspaceProbeSql(schema: string) {
  checkSchema(schema);
  return `WITH first AS (
    SELECT ${WORKSPACE} AS workspace FROM ${schema}.job
    WHERE ${READY} ORDER BY ${WORKSPACE} LIMIT 1
  )
  SELECT workspace FROM first
  UNION ALL
  SELECT next.workspace FROM first CROSS JOIN LATERAL (
    SELECT ${WORKSPACE} AS workspace FROM ${schema}.job
    WHERE ${READY} AND ${WORKSPACE} > first.workspace
    ORDER BY ${WORKSPACE} LIMIT 1
  ) next`;
}

/** Loose index scan of distinct workspace/subject pairs. Reject active subjects
 * BEFORE looking for due receipts: N receipts behind one active subject cost one
 * index seek, not N anti-join probes. Stop after the requested number of runnable
 * subject heads in each workspace; do not sort/materialize every subject of a
 * large import. The workspace/due index skips future-only workspaces before that walk;
 * a scalar LIMIT probe prevents a hashed EXISTS scan of the whole backlog.
 * Both partial indexes (0323/0324) start with workspace, not name: PostgreSQL
 * drops the queue equality implied by their predicate. A leading name key would
 * then be unbounded, forcing PG17 to walk the index instead of seeking directly
 * to the workspace/subject. Discovery uses 0324's coalesced keys; the due probe
 * uses 0323's plain workspace key, fixed by equality before its ordered suffix.
 * Export the statement so the DB regression explains the actual production query.
 */
export function inboundWorkspaceHeadsSql(schema: string, limit = 1) {
  checkSchema(schema);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('unexpected head limit');
  return `WITH RECURSIVE workspaces AS (
    (SELECT ${WORKSPACE} AS workspace FROM ${schema}.job
     WHERE ${READY} ORDER BY ${WORKSPACE} LIMIT 1)
    UNION ALL
    SELECT next.workspace FROM workspaces w CROSS JOIN LATERAL (
      SELECT ${WORKSPACE} AS workspace FROM ${schema}.job
      WHERE ${READY} AND ${WORKSPACE} > w.workspace
      ORDER BY ${WORKSPACE} LIMIT 1
    ) next
  ), due_workspaces AS MATERIALIZED (
    SELECT w.* FROM workspaces w WHERE w.workspace = '' OR (
      SELECT true FROM ${schema}.job
      WHERE ${READY} AND data->>'workspaceId' = w.workspace AND start_after <= now()
      ORDER BY start_after, id LIMIT 1
    )
  )
  SELECT w.workspace, head.id FROM due_workspaces w CROSS JOIN LATERAL (
    WITH RECURSIVE subjects AS (
      (SELECT ${SUBJECT} AS subject FROM ${schema}.job
       WHERE ${READY} AND ${WORKSPACE} = w.workspace ORDER BY ${SUBJECT} LIMIT 1)
      UNION ALL
      SELECT next.subject FROM subjects s CROSS JOIN LATERAL (
        SELECT ${SUBJECT} AS subject FROM ${schema}.job
        WHERE ${READY} AND ${WORKSPACE} = w.workspace AND ${SUBJECT} > s.subject
        ORDER BY ${SUBJECT} LIMIT 1
      ) next
    ), runnable AS MATERIALIZED (
      SELECT * FROM subjects s WHERE s.subject = '' OR NOT EXISTS (
        SELECT 1 FROM ${schema}.job running
        WHERE running.name = '${QUEUE}' AND running.state = 'active'
          AND running.group_id IS NOT NULL AND running.group_id = s.subject
      )
    )
    SELECT candidate.id FROM runnable s CROSS JOIN LATERAL (
      SELECT j.id FROM ${schema}.job j
      WHERE ${READY} AND ${WORKSPACE} = w.workspace AND ${SUBJECT} = s.subject
        AND j.start_after <= now()
      ORDER BY ${WORKSPACE}, ${SUBJECT}, j.start_after, j.id LIMIT 1
    ) candidate
    LIMIT ${limit}
  ) head`;
}

export async function inboundWorkspaceHeads(boss: PgBoss, schema: string, limit = 1) {
  const { rows } = await boss.getDb().executeSql(inboundWorkspaceHeadsSql(schema, limit), []);
  return rows as { workspace: string; id: string }[];
}

/** Select before claiming, not after fetching an arbitrary old receipt. The small
 * pg-boss work/fetch extension retains native locking, subject concurrency,
 * expiry, cancellation, retries and settlement. Only this queue opts in.
 */
export function createInboundFairShare(
  boss: PgBoss,
  schema: string,
  slots: number,
  maximum: number,
  now: () => number = Date.now,
) {
  checkSchema(schema);
  const active = new Map<string, number>();
  // A physical worker slot owns a fetch, not a receipt. A batch can have 16
  // rows (P12) and still consumes exactly one slot until its last row settles.
  type Claim = { rows: Map<string, Job<unknown>>; workspaces: Set<string>; expiresAt: number };
  const claims = new Set<Claim>();
  const claimed = new Map<string, Claim>();
  const served = new Map<string, number>();
  let stopped = false;
  let fetching = 0;
  let turn = 0;
  let discoveryAt = -Infinity;
  let workspaces: string[] = [];
  let admission = Promise.resolve();

  const release = (id: string, row?: Job<unknown>) => {
    const claim = claimed.get(id);
    // An expired attempt can finish after the same job ID has been retried.
    if (!claim || (row && claim.rows.get(id) !== row)) return;
    claimed.delete(id);
    claim.rows.delete(id);
    if (claim.rows.size) return;
    claims.delete(claim);
    for (const workspace of claim.workspaces) {
      const count = (active.get(workspace) ?? 1) - 1;
      if (count) active.set(workspace, count);
      else active.delete(workspace);
    }
  };
  const expireClaims = () => {
    for (const claim of claims)
      if (now() >= claim.expiresAt) for (const [id, row] of claim.rows) release(id, row);
  };
  const claim = async (options: FetchOptions, workspace: string, jobIds?: string[]) => {
    if (stopped || claims.size + fetching >= slots) return [];
    fetching++;
    active.set(workspace, (active.get(workspace) ?? 0) + 1);
    try {
      const rows = await boss.fetch<unknown>(QUEUE, {
        ...options,
        batchSize: options.batchSize ?? 1,
        ...(jobIds ? { jobIds } : {}),
      });
      if (stopped) return rows;
      // pg-boss times out a fetched batch using its longest job expiry. Allow
      // one second for handoff; prune at the next fetch without adding timers or
      // DB reads. This also recovers claims never delivered to our callback.
      const expiresAt =
        now() + Math.max(0, ...rows.map((row) => row.expireInSeconds ?? 300)) * 1000 + 1000;
      if (rows.length) {
        const claim: Claim = { rows: new Map(), workspaces: new Set(), expiresAt };
        for (const row of rows) {
          const data = row.data as { workspaceId?: unknown } | null;
          const owner = typeof data?.workspaceId === 'string' ? data.workspaceId : '';
          // Native retries can reclaim an individual job before the previous
          // batch's longest expiry. Retire its old ownership before replacing it.
          release(row.id);
          claim.rows.set(row.id, row);
          claimed.set(row.id, claim);
          claim.workspaces.add(owner);
        }
        claims.add(claim);
        // A cached solo fetch may discover a newly arrived workspace before the
        // next probe. Charge that one slot to each owner, never once per row.
        for (const owner of claim.workspaces) {
          active.set(owner, (active.get(owner) ?? 0) + 1);
          served.set(owner, ++turn);
        }
      }
      return rows;
    } finally {
      if (!stopped) {
        fetching--;
        const count = (active.get(workspace) ?? 1) - 1;
        if (count) active.set(workspace, count);
        else active.delete(workspace);
      }
    }
  };

  return {
    async fetch(options: FetchOptions): Promise<Job<unknown>[]> {
      if (stopped) return [];
      expireClaims();
      const solo = workspaces[0];
      // Cached single-workspace fetches retain native parallelism, with no head
      // query or admission gate. Reserve in-flight claims before yielding.
      if (
        now() < discoveryAt &&
        workspaces.length === 1 &&
        solo !== undefined &&
        [...active.keys()].every((workspace) => workspace === solo)
      )
        return claim(options, solo);
      const previous = admission;
      let unlock!: () => void;
      admission = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await previous;
      try {
        expireClaims();
        if (stopped || claims.size + fetching >= slots) return [];
        if (now() >= discoveryAt) {
          const { rows } = await boss.getDb().executeSql(inboundWorkspaceProbeSql(schema), []);
          if (stopped) return [];
          workspaces = rows.map((row: { workspace: string }) => row.workspace);
          discoveryAt = now() + DISCOVERY_MS;
        }
        const demand = new Set([...workspaces, ...active.keys()]);
        if (demand.size > 1) {
          recordMetric('datum.inbound.fairshare.contended', 1);
          const heads = await inboundWorkspaceHeads(boss, schema, options.batchSize ?? 1);
          if (stopped) return [];
          const byWorkspace = new Map<string, string[]>();
          for (const head of heads) {
            const ids = byWorkspace.get(head.workspace) ?? [];
            ids.push(head.id);
            byWorkspace.set(head.workspace, ids);
          }
          const waiting = new Set([...heads.map((head) => head.workspace), ...active.keys()]);
          const share = inboundShare(slots, waiting.size, maximum);
          const runnable = [...byWorkspace].map(([workspace, ids]) => ({ workspace, ids }));
          const underserved = runnable.filter((head) => (active.get(head.workspace) ?? 0) < share);
          // Borrow every spare slot when no runnable contender needs its share.
          // An active-only workspace must never strand slots or cause requeues.
          const candidates = underserved.length ? underserved : runnable;
          // Forget drained workspaces; timestamps are only relative to contenders.
          for (const workspace of served.keys())
            if (!waiting.has(workspace)) served.delete(workspace);
          candidates.sort(
            (a, b) => (served.get(a.workspace) ?? 0) - (served.get(b.workspace) ?? 0),
          );
          // Another process can win a selected head. Try the other contenders
          // once, rather than letting repeated lost claims starve them.
          for (const head of candidates) {
            const rows = await claim(
              options,
              head.workspace,
              head.ids.slice(0, options.batchSize ?? 1),
            );
            if (rows.length) return rows;
            if (!stopped) recordMetric('datum.inbound.fairshare.claim_lost', 1);
          }
          return [];
        }
        return await claim(options, workspaces[0] ?? '');
      } finally {
        unlock();
      }
    },
    /** Idempotent, including schema/setup errors, batch results and old attempts. */
    release,
    /** Stop is terminal, just like the runner's AbortController. In-flight
     * fetches may settle, but cannot repopulate state or start new claims. */
    stop() {
      stopped = true;
      claimed.clear();
      claims.clear();
      active.clear();
      served.clear();
      fetching = 0;
      workspaces = [];
      discoveryAt = -Infinity;
    },
  };
}
