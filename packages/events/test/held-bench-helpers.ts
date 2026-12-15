// Bulk fixtures and statement capture for the opt-in held benches only.
import { type SQL, sql } from 'drizzle-orm';
import type { TestDatabase } from '../../db/test/harness.js';
import type { TenantRunner } from '../src/publish.js';

/** Keep only the commit triggers off; publication rows still get their real trigger. */
export async function bulkHeldEvents(
  t: TestDatabase,
  workspaceId: string,
  count: number,
  perCommit: number,
  hold?: { id: string; destinationId: string },
) {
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
       )
       insert into outbound_events (workspace_id, topic, payload, commit_id)
       select $1::uuid, 'member.merged',
         jsonb_build_object('member_id', gen_random_uuid(), 'merged_member_ids', '[]'::jsonb, 'method', 'review'),
         c.id
       from numbered c cross join generate_series(1, $3::int) g
       where (c.n - 1) * $3::int + g <= $2::int`,
      [workspaceId, count, perCommit],
    );
    if (hold) {
      // Called before the new timed events exist. No millions of IDs cross JS.
      await c.query(
        `insert into destination_held_deliveries
          (id, workspace_id, hold_id, destination_id, event_id, topic, original_id, state)
         select 'held_' || $2::text || '_' || e.id::text, $1::uuid, $2::uuid, $3,
           e.id, e.topic, e.id::text, 'published'
         from outbound_events e where e.workspace_id = $1::uuid`,
        [workspaceId, hold.id, hold.destinationId],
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

export async function analyzeHeld(t: TestDatabase) {
  for (const table of [
    'outbound_events',
    'outbound_publications',
    'event_commits',
    'destination_held_deliveries',
    'destination_holds',
  ])
    await t.superuser.query(`analyze ${table}`);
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
