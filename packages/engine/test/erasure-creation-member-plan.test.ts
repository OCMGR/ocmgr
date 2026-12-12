/**
 * Indexed creation-member lookup, including historical accounts with no event.
 * A time walk is unbounded over a long creation-to-repair interval.
 * A trigger-maintained key is indexable under tenant RLS, unlike JSON ->>.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, creationEventMember, MIGRATIONS_FOLDER, runMigrations } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
  upgradeThroughPublicationsBackfill,
} from '../../db/test/harness.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

/** Accounts per workspace, one creation event each, a second apart. */
const ACCOUNTS = 20_000;

describe.skipIf(databaseUrl() === null)('creation-member lookup plan', () => {
  let t: TestDatabase;
  let ws: string;
  const identity = randomUUID();
  const member = randomUUID();
  const created = new Date(Date.now() - (ACCOUNTS / 2) * 1000);
  beforeAll(async () => {
    const old = mkdtempSync(join(tmpdir(), 'ocmgr-creation-migration-'));
    try {
      cpSync(MIGRATIONS_FOLDER, old, { recursive: true });
      const journalPath = join(old, 'meta/_journal.json');
      const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
      const at = journal.entries.findIndex((e: { tag: string }) =>
        e.tag.endsWith('_creation_identity_lookup'),
      );
      if (at < 0) throw new Error('lookup migration missing');
      journal.entries = journal.entries.slice(0, at);
      writeFileSync(journalPath, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: old });
    } finally {
      rmSync(old, { recursive: true, force: true });
    }
    ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    for (const workspace of [ws, other])
      await t.db.tenant(workspace, async (tx) => {
        // A creation event for every account, with its page's neighbours
        // around it, and as many events of another topic.
        await tx.execute(sql`
          insert into outbound_events (topic, payload, occurred_at, created_at)
          select 'identity.created',
                 jsonb_build_object('identity_id', gen_random_uuid()::text,
                                    'member_id', gen_random_uuid()::text, 'source', 'github'),
                 now() - n * interval '1 second', now() - n * interval '1 second'
          from generate_series(1, ${ACCOUNTS}) n`);
        await tx.execute(sql`
          insert into outbound_events (topic, payload, occurred_at, created_at)
          select 'member.updated', jsonb_build_object('member_id', gen_random_uuid()::text),
                 now() - n * interval '1 second', now() - n * interval '1 second'
          from generate_series(1, ${ACCOUNTS}) n`);
      });
    // The account was created half-way through the workspace's history, in
    // a page that created a hundred others in the same second.
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`
        insert into outbound_events (topic, payload, created_at)
        select 'identity.created', jsonb_build_object('identity_id', gen_random_uuid()::text,
                                                      'member_id', gen_random_uuid()::text),
               ${created.toISOString()}::timestamptz + n * interval '1 millisecond'
        from generate_series(1, 100) n
        union all
        select 'identity.created', jsonb_build_object('identity_id', ${identity}::text,
                                                      'member_id', ${member}::text),
               ${created.toISOString()}::timestamptz + interval '150 milliseconds'`),
    );
    // Upgrade populated history: this also proves the batched backfill under FORCE RLS.
    await upgradeThroughPublicationsBackfill(t);
    await runMigrations(t.pool);
    await t.superuser.query('vacuum analyze outbound_events');
  });
  afterAll(async () => t?.close());

  it('walks the creation events from the account’s creation, not every one', async () => {
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    expect(
      await db.tenant(ws, (tx) => creationEventMember(tx, identity, created, new Date())),
    ).toBe(member);
    const query = measured.statements.find((s) => s.text.includes("'identity.created'"));
    if (query === undefined) throw new Error('the lookup was not captured');

    if (!benchmark) return;
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id',$1,true)", [ws]);
      const result = await client.query(
        `explain (analyze, buffers, format json) ${query.text}`,
        query.values,
      );
      const plan = result.rows[0]['QUERY PLAN'][0].Plan;
      const text = JSON.stringify(plan);
      expect(text).toContain('outbound_events_creation_identity_idx');
      // It reads the account's page of creation events, not the 20,000.
      expect(plan['Shared Hit Blocks'] + (plan['Shared Read Blocks'] ?? 0)).toBeLessThan(30);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
  it('bounds a missing historical event across the whole history, without guessing its member', async () => {
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    expect(
      await db.tenant(ws, (tx) => creationEventMember(tx, randomUUID(), new Date(0), new Date())),
    ).toBeUndefined();
    const query = measured.statements.find((s) => s.text.includes("'identity.created'"));
    if (!query) throw new Error('missing lookup');
    expect(query.text).toContain('e.creation_identity_id');
    if (!benchmark) return;
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id',$1,true)", [ws]);
      const result = await client.query(
        `explain (analyze, buffers, format json) ${query.text}`,
        query.values,
      );
      const plan = result.rows[0]['QUERY PLAN'][0].Plan;
      expect(JSON.stringify(plan)).toContain('outbound_events_creation_identity_idx');
      expect(plan['Shared Hit Blocks'] + (plan['Shared Read Blocks'] ?? 0)).toBeLessThan(20);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('derives the key even when supplied, and clears it atomically with erasure', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`update outbound_events set creation_identity_id = 'forged'
        where payload ->> 'identity_id' = ${identity}`);
      const [row] = (
        await tx.execute(sql`select creation_identity_id from outbound_events
        where payload ->> 'identity_id' = ${identity}`)
      ).rows;
      expect(row?.creation_identity_id).toBe(identity);
    });
    await t.db.redactor(ws, (tx) =>
      tx.execute(sql`update outbound_events set payload = '{}'::jsonb,
      redacted_at = clock_timestamp() where creation_identity_id = ${identity}`),
    );
    expect(
      await t.db.tenant(ws, (tx) => creationEventMember(tx, identity, created, new Date())),
    ).toBeUndefined();
    const result = await t.superuser.query(
      'select count(*)::int as n from outbound_events where creation_identity_id = $1',
      [identity],
    );
    expect(result.rows[0].n).toBe(0);
  });
});
