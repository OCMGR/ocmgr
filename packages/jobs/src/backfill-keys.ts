import type { PgBoss } from 'pg-boss';

export const isBackfillQueue = (name: string) =>
  name === 'ingest.backfill_page' || name === 'piece.backfill';

/** Normalise UUID spelling in pending pages' text keys before polling.
 * Keep their IDs, deadlines and payloads, including the exact walk and receipt
 * a retained retry must resume. */
export async function reconcileBackfillKeys(boss: PgBoss, schema: string, queue: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`unexpected pg-boss schema ${schema}`);
  for (;;) {
    const { rows } = await boss.getDb().executeSql(
      `with pending as (
         select id from ${schema}.job
         where name = $1 and policy = 'singleton' and state < 'active'
           and singleton_key <> lower(singleton_key)
           and singleton_key = (data->>'workspaceId') || ':' || (data->>'connectionId')
         order by id limit 500 for update
       )
       update ${schema}.job j set singleton_key = lower(j.singleton_key)
       from pending where j.name = $1 and j.id = pending.id returning j.id`,
      [queue],
    );
    if (rows.length < 500) return;
  }
}
