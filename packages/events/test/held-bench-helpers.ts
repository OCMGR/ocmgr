// Bulk fixtures and statement capture for the opt-in held benches only.
import { type SQL, sql } from 'drizzle-orm';
import type { TestDatabase } from '../../db/test/harness.js';
import type { TenantRunner } from '../src/publish.js';

export type HeldLoadOptions = {
  noise?: number;
  spreadHours?: number;
  receiptState?: 'published' | 'cancelled';
  attempted?: number;
};

/** Keep only the commit triggers off; publication rows still get their real trigger. */
export async function bulkHeldEvents(
  t: TestDatabase,
  workspaceId: string,
  count: number,
  perCommit: number,
  hold?: { id: string; destinationId: string },
  { noise = 0, spreadHours = 0, receiptState = 'published', attempted = 0 }: HeldLoadOptions = {},
) {
  const total = count + noise;
  const c = await t.superuser.connect();
  try {
    await c.query('begin');
    await c.query('alter table outbound_events disable trigger outbound_events_commit_token');
    await c.query('alter table outbound_events disable trigger outbound_events_commit_order');
    await c.query(
      `with commits as (
         insert into event_commits (id, workspace_id)
         select gen_random_uuid(), $1::uuid from generate_series(1, ceil($2::numeric / $3)::int)
         returning id, seq
       ), numbered as (
         select id, row_number() over (order by seq) as n from commits
       ), positions as (
         select c.id, (c.n - 1) * $3::int + g as n
         from numbered c cross join generate_series(1, $3::int) g
         where (c.n - 1) * $3::int + g <= $2::int
       )
       insert into outbound_events (workspace_id, topic, payload, commit_id${spreadHours ? ', created_at' : ''})
       select $1::uuid,
         case when (n * $4::bigint + $2::bigint - 1) / $2::bigint >
           ((n - 1) * $4::bigint + $2::bigint - 1) / $2::bigint
           then 'member.merged' else 'activity.created' end,
         jsonb_build_object('member_id', gen_random_uuid(), 'merged_member_ids', '[]'::jsonb, 'method', 'review'),
         id${spreadHours ? ", statement_timestamp() - $5::double precision * interval '1 hour' * (($2::bigint - n)::double precision / greatest($2::bigint - 1, 1))" : ''}
       from positions order by n`,
      [workspaceId, total, perCommit, count, ...(spreadHours ? [spreadHours] : [])],
    );
    if (hold) {
      // Called before the new timed events exist. No millions of IDs cross JS.
      await c.query(
        `with numbered as (
           select e.id, e.topic, row_number() over (order by e.created_at, e.id) as n
           from outbound_events e where e.workspace_id = $1::uuid and e.topic = 'member.merged'
         ), attempts as (
           -- Include the oldest event, then evenly spaced ranks through the newest.
           select 1 + i::bigint * ($5::bigint - 1) / greatest($6::bigint - 1, 1) as n
           from generate_series(0, $6::int - 1) i
         )
         insert into destination_held_deliveries
          (id, workspace_id, hold_id, destination_id, event_id, topic, original_id, state)
         select 'held_' || $2::text || '_' || e.id::text, $1::uuid, $2::uuid, $3,
           e.id, e.topic, e.id::text, case when a.n is not null then 'attempted' else $4 end
         from numbered e left join attempts a on a.n = e.n`,
        [workspaceId, hold.id, hold.destinationId, receiptState, count, attempted],
      );
      if (spreadHours)
        await c.query(
          `update destination_holds set since = least(since,
             (select min(created_at) from outbound_events where workspace_id = $1::uuid))
           where workspace_id = $1::uuid and id = $2::uuid`,
          [workspaceId, hold.id],
        );
      await c.query(
        `update destination_holds set recorded_through_seq =
           (select max(seq) from event_commits where workspace_id = $1::uuid),
           recorded_through_id = null, recording_seq = null, recording_id = null, recorded_through_created_at = null
         where workspace_id = $1::uuid and id = $2::uuid`,
        [workspaceId, hold.id],
      );
    }
    await c.query('alter table outbound_events enable trigger outbound_events_commit_token');
    await c.query('alter table outbound_events enable trigger outbound_events_commit_order');
    await c.query('commit');
  } catch (error) {
    try {
      await c.query('rollback');
    } catch (rollbackError) {
      console.error('HELDBENCH_ROLLBACK_ERROR', rollbackError);
    }
    throw error;
  } finally {
    c.release();
  }
}

export async function analyzeHeld(t: TestDatabase, vacuum = false) {
  if (vacuum)
    await t.superuser.query('vacuum (analyze) outbound_events, destination_held_deliveries');
  for (const table of [
    'outbound_events',
    'outbound_publications',
    'event_commits',
    'destination_held_deliveries',
    'destination_holds',
  ]) {
    if (vacuum && ['outbound_events', 'destination_held_deliveries'].includes(table)) continue;
    await t.superuser.query(`analyze ${table}`);
  }
}

/** Only the disposable bench database changes; keep one time-walk index. */
export async function heldCountIndex(t: TestDatabase, cover: boolean) {
  if (cover) {
    await t.superuser.query(`create index if not exists outbound_events_sink_walk_cover_idx
      on outbound_events (workspace_id, created_at, id) include (topic)`);
    await t.superuser.query('drop index if exists outbound_events_sink_walk_idx');
  } else {
    await t.superuser.query(`create index if not exists outbound_events_sink_walk_idx
      on outbound_events (workspace_id, created_at, id)`);
    await t.superuser.query('drop index if exists outbound_events_sink_walk_cover_idx');
  }
}

/** Preserve the text plan (buffers included), with a compact scan summary beside it. */
export function heldCountPlan(plan: string) {
  const indexes = [
    ...new Set(
      [
        ...plan.matchAll(
          /\b(?:Index(?: Only)? Scan(?: Backward)? using|Bitmap Index Scan on) (\S+)/g,
        ),
      ].map((match) => match[1]),
    ),
  ];
  let scan: string | undefined;
  const heapFetches: { scan: string | undefined; heapFetches: number }[] = [];
  for (const line of plan.split('\n')) {
    if (/\b(?:Scan|Aggregate)\b/.test(line)) scan = line.trim().replace(/^->\s*/, '');
    const match = line.match(/Heap Fetches: (\d+)/);
    if (match) heapFetches.push({ scan, heapFetches: Number(match[1]) });
  }
  return { indexes, heapFetches };
}

export class HeldStatements {
  private samples = new Map<string, { text: string; values: unknown[] }>();
  readonly pages: number[] = [];
  private pageStarted = 0;
  private resolving = false;

  /** Called before the job pool sends a statement; finish after its response. */
  start(args: unknown[]): () => void {
    const config = args[0];
    const text = typeof config === 'string' ? config : (config as { text?: string })?.text;
    if (!text) return () => {};
    const values =
      (Array.isArray(args[1]) ? args[1] : (config as { values?: unknown[] }).values) ?? [];
    if (
      /^(select|insert|update)\b/i.test(text.trim()) &&
      /destination_hold|outbound_event|outbound_publication|event_commits/.test(text)
    ) {
      // Keep the most recent parameters for each query shape and state range.
      const state = values.filter((v) => ['held', 'sending', 'cancelled'].includes(String(v)));
      this.samples.set(`${text}\n${state.join(',')}`, { text, values: [...values] });
    }
    if (
      /^select .*"recorded_through_seq".* from "destination_holds" where "destination_holds"\."id" = \$1$/.test(
        text,
      )
    ) {
      this.pageStarted = performance.now();
      this.resolving = false;
    }
    if (/from "destination_holds".*for update$/.test(text)) this.resolving = true;
    const end = this.resolving && /^update "destination_holds" set /.test(text);
    return () => {
      if (end && this.pageStarted) {
        this.pages.push(performance.now() - this.pageStarted);
        this.pageStarted = 0;
        this.resolving = false;
      }
    };
  }

  async explain(run: TenantRunner) {
    for (const sample of this.samples.values()) {
      // Rebind the captured pg parameters through Drizzle. Every write runs
      // under a savepoint and is rolled back, including EXPLAIN ANALYZE inserts.
      const parts: SQL[] = [];
      let from = 0;
      for (const match of sample.text.matchAll(/\$(\d+)/g)) {
        parts.push(sql.raw(sample.text.slice(from, match.index)));
        parts.push(sql`${sql.param(sample.values[Number(match[1]) - 1])}`);
        from = match.index + match[0].length;
      }
      parts.push(sql.raw(sample.text.slice(from)));
      const plan = await run(async (tx) => {
        await tx.execute(sql`savepoint held_explain`);
        const result = await tx.execute<{ 'QUERY PLAN': string }>(
          sql`explain (analyze, buffers) ${sql.join(parts, sql``)}`,
        );
        await tx.execute(sql`rollback to savepoint held_explain`);
        return result.rows.map((r) => r['QUERY PLAN']).join('\n');
      });
      console.log('HELDEXPLAIN', JSON.stringify(sample), '\n', plan);
    }
  }
}
