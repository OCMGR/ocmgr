import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { TestDatabase } from '../../db/test/harness.js';

export const MEMBERS = 20_000;

/** Statistics from before an import, as on an instance other communities fill. */
export async function staleStatistics(t: TestDatabase): Promise<void> {
  const tables = await t.superuser.query<{ name: string }>(
    `select format('%I.%I', schemaname, relname) as name from pg_stat_user_tables where schemaname = 'public'`,
  );
  await t.superuser.query(
    tables.rows.map(({ name }) => `alter table ${name} set (autovacuum_enabled = false)`).join(';'),
  );
  await t.superuser.query('analyze');
}

/** A community arriving all at once, in the shape the connectors leave it. */
export async function importCommunity(
  t: TestDatabase,
  ws: string,
  connection: string,
): Promise<void> {
  const client = await t.superuser.connect();
  try {
    await arrive(client, ws, connection);
    await client.query('select pg_stat_force_next_flush()');
  } finally {
    client.release();
  }
}

async function arrive(client: pg.PoolClient, ws: string, connection: string): Promise<void> {
  const tx = drizzle(client);
  // The rows are consistent; their foreign keys and triggers would only be slow.
  await client.query('begin');
  await client.query('set local session_replication_role = replica');
  await client.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
  const run = sql`(select id from ingest_runs where connection_id = ${connection}::uuid limit 1)`;
  await tx.execute(sql`create temp table arriving on commit drop as
    select n, gen_random_uuid() as member_id, gen_random_uuid() as identity_id,
      gen_random_uuid() as twin_id, 'company' || n % (${MEMBERS}::int / 10) || '.test' as domain
    from generate_series(1, ${MEMBERS}::int) n`);
  await tx.execute(sql`insert into members(id, last_seen)
    select member_id, now() - n % 300 * interval '1 day' from arriving`);
  await tx.execute(sql`insert into identities(id, connection_id, source_kind, external_id, member_id)
    select identity_id, ${connection}::uuid, 'github'::source_kind, 'arriving-' || n, member_id from arriving
    union all
    select twin_id, ${connection}::uuid, 'github'::source_kind, 'twin-' || n, member_id from arriving where n % 4 = 0`);
  await tx.execute(sql`insert into links(a_identity_id, b_identity_id, confidence, method, created_by_type)
    select least(identity_id, twin_id), greatest(identity_id, twin_id), 1, 'verified_email', 'system'
    from arriving where n % 4 = 0`);
  await tx.execute(sql`insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
    select identity_id, ${run}, field::observation_field, value, lower(value), field = 'email', now()
    from arriving cross join lateral (values
      ('name', 'Arriving Person ' || n), ('handle', 'arriving' || n),
      ('email', 'person' || n || '@' || domain)) v(field, value)`);
  await tx.execute(sql`insert into member_profiles(member_id, attrs)
    select member_id, jsonb_build_object('name', 'Arriving Person ' || n, 'handle', 'arriving' || n,
      'email', 'person' || n || '@' || domain) from arriving`);
  await tx.execute(sql`insert into organisations(key, kind, name, domain, member_count)
    select 'domain:' || domain, 'email_domain', domain, domain, count(*) from arriving group by domain`);
  await tx.execute(sql`insert into organisation_members(organisation_id, member_id)
    select o.id, a.member_id from arriving a join organisations o on o.key = 'domain:' || a.domain`);
  // Half of the activity is in long conversations, the rest in short ones.
  await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at, thread_ref, payload)
    select ${connection}::uuid, 'arriving-' || n || '-' || k, identity_id,
      case when k = 1 then 'issue' else 'comment' end, now() - (n * 7 + k) % 4000 * interval '1 hour',
      case when k <= 2 then 'long-' || n % (${MEMBERS}::int / 50) else 'short-' || (n + k) % ${MEMBERS}::int end,
      jsonb_build_object('title', 'Conversation ' || n)
    from arriving cross join generate_series(1, 4) k`);
  await tx.execute(sql`insert into review_items(a_identity_id, b_identity_id, score, logit, breakdown)
    select least(a.identity_id, b.identity_id), greatest(a.identity_id, b.identity_id), 0.7, 1,
      '{"tier":"probabilistic","signals":[],"anchors":[]}'::jsonb
    from arriving a join arriving b on b.n = a.n + 1 where a.n % 5 = 0`);
  await tx.execute(sql`insert into negative_assertions(a_identity_id, b_identity_id, author_type, group_id)
    select least(a.identity_id, b.identity_id), greatest(a.identity_id, b.identity_id), 'user', gen_random_uuid()
    from arriving a join arriving b on b.n = a.n + 2 where a.n % 5 = 1`);
  await tx.execute(sql`insert into member_tags(member_id, tag_id)
    select member_id, (select id from tags where name = 'sweep-tag') from arriving where n % 10 = 0`);
  await client.query('commit');
}
