/** DB tests for the outbound/cloud runner. Do not run on the performance Mac. */
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../../db/src/migrate.js';
import { APP_ROLE, SWEEPER_ROLE } from '../../db/src/tenant.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { workspaceOps } from '../../engine/src/ops.js';
import type { JobContext } from '../../jobs/src/define.js';
import {
  copyPublicationsBatch,
  pendingPublicationsBackfill,
  publicationsBackfillJob,
} from '../src/publications-backfill.js';

const columns = `workspace_id, id, topic, created_at::text, occurred_at::text, attempts,
  publish_job_id, publish_claimed_at::text, published_at::text, unpublished_at::text,
  publish_stopped_at::text, last_error, delivery_body_changed, status`;

async function beforeUpgrade(rows = 2503) {
  const folder = await mkdtemp(join(tmpdir(), 'ocmgr-publications-expand-'));
  await cp(MIGRATIONS_FOLDER, folder, {
    recursive: true,
    filter: (path) => !path.endsWith('_snapshot.json'),
  });
  const journalPath = join(folder, 'meta/_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string; when: number }[];
  };
  const entries = journal.entries;
  const expand = entries.find((entry) => entry.tag.endsWith('_outbound_publications_expand'));
  if (!expand) throw new Error('Missing Release A migration');
  journal.entries = entries.filter((entry) => entry.idx < expand.idx);
  await writeFile(journalPath, JSON.stringify(journal));
  const t = await freshDatabase({ migrationsFolder: folder });
  const ws = await seedWorkspace(t.system);
  await t.db.tenant(ws, (tx) =>
    tx.execute(sql`
    insert into outbound_events (topic, payload, created_at, occurred_at,
      attempts, publish_job_id, publish_claimed_at, published_at, unpublished_at,
      publish_stopped_at, last_error, delivery_body_changed, redacted_at)
    select 'member.merged', jsonb_build_object('sample', n),
      '2020-01-01 01:02:03.123456+00'::timestamptz + (n / 3) * interval '1 microsecond',
      '2019-12-01 01:02:03.654321+00'::timestamptz,
      case n % 7 when 0 then 0 when 1 then 0 when 2 then 2 when 3 then 9 when 4 then 0 else 1 end,
      case when n % 7 in (1, 2, 3) then gen_random_uuid() end,
      case when n % 7 in (1, 2) then now() end,
      case when n % 7 in (5, 6) then now() end,
      case when n % 7 = 4 then now() end,
      case when n % 7 = 3 then now() end,
      case when n % 7 in (2, 3, 4) then 'historical error' end,
      case when n % 7 = 6 then true when n % 7 = 5 then false end,
      case when n % 7 = 6 then now() end
    from generate_series(1, ${rows}) n
  `),
  );
  journal.entries = entries.filter((entry) => entry.idx <= expand.idx);
  await writeFile(journalPath, JSON.stringify(journal));
  await runMigrations(t.pool, folder);
  return {
    t,
    ws,
    migration: await readFile(join(folder, `${expand.tag}.sql`), 'utf8'),
    async close() {
      await t.close();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

/** Test clock skips the persisted rest; production never updates this outside the function. */
async function rested(t: TestDatabase) {
  await t.superuser.query(
    "update ops.outbound_publications_backfill set next_batch_at = '-infinity'",
  );
}
function context(t: TestDatabase): JobContext {
  return {
    db: t.db,
    jobId: randomUUID(),
    jobName: 'events.publications_backfill',
    now: () => new Date(),
    log: () => {},
    enqueue: async () => null,
  };
}
async function finish(t: TestDatabase) {
  // A new handler models a worker restart. All cursor/progress comes from SQL.
  const job = publicationsBackfillJob({
    monotonic: () => 0,
    sleep: async () => rested(t),
  });
  await rested(t);
  await job.run({}, context(t));
  expect(await pendingPublicationsBackfill(t.db)).toBeNull();
}
async function equalState(t: TestDatabase) {
  const legacy = await t.superuser.query(
    `select ${columns} from outbound_events order by workspace_id, id`,
  );
  const copied = await t.superuser.query(
    `select ${columns} from outbound_publications order by workspace_id, id`,
  );
  expect(copied.rows).toEqual(legacy.rows);
}

it.skipIf(databaseUrl() === null)(
  'expands without copying or dropping indexes, then mirrors old writes during the paced job',
  async () => {
    const f = await beforeUpgrade();
    const { t, ws } = f;
    try {
      expect(
        (await t.superuser.query('select count(*)::int as n from outbound_publications')).rows,
      ).toEqual([{ n: 0 }]);
      expect(
        (
          await t.superuser.query(`select count(*)::int as n from pg_indexes where indexname in
      ('outbound_events_pending_idx', 'outbound_events_unpublished_idx',
       'outbound_events_claimable_idx', 'outbound_events_publish_owner_idx')`)
        ).rows,
      ).toEqual([{ n: 4 }]);
      const first = await copyPublicationsBatch(t.db, ws);
      expect(first).toMatchObject({ kind: 'batch', scanned: 1000, copied: 1000, completed: false });
      // The recorded cooldown includes the 200 ms floor. Push the test clock's
      // deadline out so a slow CI observer cannot accidentally wait past it.
      expect(
        (
          await t.superuser.query(
            `select next_batch_at >= updated_at + interval '200 ms' as rested
      from ops.outbound_publications_backfill where workspace_id = $1`,
            [ws],
          )
        ).rows,
      ).toEqual([{ rested: true }]);
      await t.superuser.query(`update ops.outbound_publications_backfill
      set next_batch_at = clock_timestamp() + interval '1 minute'`);
      // A second call cannot evade the durable cooldown (including a restarted worker).
      expect(await copyPublicationsBatch(t.db, ws)).toMatchObject({ kind: 'wait' });
      const ids = (
        await t.superuser.query<{ id: string }>(
          'select id from outbound_events where workspace_id = $1 order by created_at, id',
          [ws],
        )
      ).rows;
      // One copied and one not-yet-copied row: old claims/completions are authoritative.
      for (const index of [10, 1500]) {
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`update outbound_events
        set attempts = 3, publish_job_id = ${randomUUID()}::uuid, publish_claimed_at = now(),
          published_at = null, unpublished_at = null, publish_stopped_at = null,
          last_error = 'legacy retry' where id = ${ids[index]?.id}::uuid`),
        );
      }
      // Payload-only erasure before and after a row's copy. Real restricted role.
      for (const index of [20, 1600]) {
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`update outbound_events
        set attempts = 1, last_error = null where id = ${ids[index]?.id}::uuid`),
        );
        await t.db.redactor(ws, (tx) =>
          tx.execute(sql`update outbound_events
        set payload = '{}'::jsonb, redacted_at = now() where id = ${ids[index]?.id}::uuid`),
        );
      }
      const newWs = await seedWorkspace(t.system);
      await t.db.tenant(newWs, (tx) =>
        tx.execute(sql`insert into outbound_events (topic, payload)
      values ('member.merged', '{}'::jsonb)`),
      );
      // Other tenants still cannot read or update this tenant's publication.
      expect(
        (
          await t.db.tenant(newWs, (tx) =>
            tx.execute(sql`
      select id from outbound_publications where workspace_id = ${ws}::uuid`),
          )
        ).rows,
      ).toEqual([]);
      await finish(t);
      await equalState(t);
      const progress = (await t.superuser.query('select * from ops.outbound_publications_backfill'))
        .rows;
      expect(progress).toHaveLength(2);
      expect(progress.every((p) => p.completed_at !== null)).toBe(true);
      expect(progress.find((p) => p.workspace_id === ws)?.rows_scanned).toBe('2503');
      // The caller cannot forge progress or invoke the owner operation as the app.
      await expect(
        t.db.tenant(ws, (tx) =>
          tx.execute(sql`
      select ops.copy_outbound_publications_batch(${ws}::uuid)`),
        ),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(
        t.db.sweeper((tx) =>
          tx.execute(sql`
      update ops.outbound_publications_backfill set completed_at = now()`),
        ),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'resumes after rollback from its committed microsecond cursor without recopying rows',
  async () => {
    const f = await beforeUpgrade();
    const { t, ws } = f;
    try {
      await copyPublicationsBatch(t.db, ws);
      const saved = (
        await t.superuser.query(
          `select last_created_at::text, last_id, rows_scanned,
      rows_copied from ops.outbound_publications_backfill where workspace_id = $1`,
          [ws],
        )
      ).rows;
      expect(saved[0]?.last_created_at).toMatch(/\.\d{6}\+/);
      const versions = (
        await t.superuser.query('select id, xmin::text from outbound_publications order by id')
      ).rows;
      await t.superuser.query(`create function fail_publication_copy_test() returns trigger language plpgsql as $$
      begin raise exception 'interrupted page'; end $$`);
      await t.superuser.query(`create trigger fail_publication_copy_test before insert on outbound_publications
      for each row execute function fail_publication_copy_test()`);
      await rested(t);
      await expect(copyPublicationsBatch(t.db, ws)).rejects.toMatchObject({
        cause: { message: expect.stringContaining('interrupted page') },
      });
      expect(
        (
          await t.superuser.query(
            `select last_created_at::text, last_id, rows_scanned,
      rows_copied from ops.outbound_publications_backfill where workspace_id = $1`,
            [ws],
          )
        ).rows,
      ).toEqual(saved);
      await t.superuser.query('drop trigger fail_publication_copy_test on outbound_publications');
      await t.superuser.query('drop function fail_publication_copy_test()');
      await finish(t);
      await equalState(t);
      const after = (
        await t.superuser.query('select id, xmin::text from outbound_publications order by id')
      ).rows;
      expect(after.filter((row) => versions.some((old) => old.id === row.id))).toEqual(versions);
      expect(
        (
          await t.superuser.query(
            'select rows_scanned, rows_copied from ops.outbound_publications_backfill',
          )
        ).rows,
      ).toEqual([{ rows_scanned: '2503', rows_copied: '2503' }]);
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'never waits on a row an uncommitted payload-only erasure holds, then copies its evidence',
  async () => {
    const f = await beforeUpgrade(7);
    const { t, ws } = f;
    const writer = await t.pool.connect();
    let copying: Promise<unknown> | undefined;
    try {
      // A historical delivered row has no publication yet. No forward upsert runs
      // for this payload-only UPDATE; without the source lock the copy could lose true.
      await writer.query('begin');
      await writer.query(`set local role ${APP_ROLE}`);
      await writer.query("select set_config('app.workspace_id', $1, true)", [ws]);
      await writer.query(
        `update outbound_events set payload = '{}'::jsonb, redacted_at = now()
      where workspace_id = $1 and attempts > 0 and last_error is null`,
        [ws],
      );
      // NOWAIT: even with a long lock timeout the copy never waits on a busy
      // row while holding earlier rows of its page (publishers and erasure lock
      // in other orders), so it cannot join a deadlock cycle. The page rolls back.
      const began = performance.now();
      copying = t.db.sweeper(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '5s'`);
        return tx.execute(sql`select ops.copy_outbound_publications_batch(${ws}::uuid)`);
      });
      await expect(copying).rejects.toMatchObject({ cause: { code: '55P03' } });
      expect(performance.now() - began).toBeLessThan(1000);
      expect((await t.superuser.query('select 1 from outbound_publications')).rows).toEqual([]);
      expect(
        (
          await t.superuser.query(
            'select last_id, rows_scanned from ops.outbound_publications_backfill',
          )
        ).rows,
      ).toEqual([]);
      copying = undefined;
      await writer.query('commit');
      await finish(t);
      await equalState(t);
      expect(
        (
          await t.superuser.query(`select delivery_body_changed from outbound_publications
      where attempts > 0 and last_error is null`)
        ).rows.every((r) => r.delivery_body_changed === true),
      ).toBe(true);
    } finally {
      await writer.query('rollback');
      writer.release();
      await copying?.catch(() => {});
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'halves a contended page to 50 rows, keeps that size across deferrals and successor jobs, and lets another workspace finish',
  async () => {
    const f = await beforeUpgrade(300);
    const { t, ws } = f;
    const holder = await t.pool.connect();
    try {
      // A second workspace with history the walk must still visit.
      const other = await seedWorkspace(t.system);
      await t.db.tenant(other, (tx) =>
        tx.execute(sql`insert into outbound_events (topic, payload)
          select 'member.merged', '{}'::jsonb from generate_series(1, 120)`),
      );
      // A publisher keeps the 61st row (in walk order) of the first workspace locked.
      await holder.query('begin');
      await holder.query(`set local role ${APP_ROLE}`);
      await holder.query("select set_config('app.workspace_id', $1, true)", [ws]);
      await holder.query(
        // OFFSET rows would pass through FOR UPDATE too: lock exactly one row.
        `select id from outbound_events where id = (select id from outbound_events
          where workspace_id = $1 order by created_at, id offset 60 limit 1) for update`,
        [ws],
      );
      const logs: [string, Record<string, unknown> | undefined][] = [];
      const ctx: JobContext = {
        ...context(t),
        log: (message, fields) => logs.push([message, fields]),
      };
      const job = publicationsBackfillJob({ monotonic: () => 0, sleep: async () => rested(t) });
      const progress = async (id: string) =>
        (
          await t.superuser.query(
            `select busy_count, deferrals, page_size, rows_scanned, completed_at,
              last_id is not null as moved,
              deferred_until - clock_timestamp() > interval '5 seconds' as deferred,
              deferred_until - clock_timestamp() > interval '15 seconds' as doubled
            from ops.outbound_publications_backfill where workspace_id = $1`,
            [id],
          )
        ).rows[0];
      await rested(t);
      await job.run({}, ctx);
      // 1000, 500, 250, 125 and 62 rows were busy; 50 copied, then 100 and a
      // 50-row page were busy again: deferred, the other workspace finished.
      expect(await progress(ws)).toMatchObject({
        busy_count: 2,
        deferrals: 1,
        page_size: 50,
        rows_scanned: '50',
        moved: true,
        completed_at: null,
        deferred: true,
        doubled: false,
      });
      expect(await progress(other)).toMatchObject({ busy_count: 0, rows_scanned: '120' });
      expect((await progress(other))?.completed_at).not.toBeNull();
      const warnings = logs.filter(([m]) => m === 'events: publication backfill contended');
      expect(warnings).toEqual([
        [
          'events: publication backfill contended',
          expect.objectContaining({
            workspace_id: ws,
            busy_pages: 2,
            cursor_id: expect.any(String),
          }),
        ],
      ]);
      // A successor while deferred does nothing; the sweep sees nothing pending yet.
      expect(await pendingPublicationsBackfill(t.db)).toBeNull();
      await job.run({}, ctx);
      expect((await progress(ws))?.busy_count).toBe(2);
      // Deferral over, still busy: the retry uses the stored 50 rows, the wait doubles.
      await t.superuser.query(
        `update ops.outbound_publications_backfill set deferred_until = '-infinity'
        where workspace_id = $1`,
        [ws],
      );
      expect(await pendingPublicationsBackfill(t.db)).toBe(ws);
      await job.run({}, ctx);
      expect(await progress(ws)).toMatchObject({
        busy_count: 3,
        deferrals: 2,
        page_size: 50,
        rows_scanned: '50',
        doubled: true,
      });
      const ops = await t.db.tenant(ws, (tx) => workspaceOps(tx));
      expect(ops.publicationsBackfill).toMatchObject({
        state: 'contended',
        busyPages: 3,
        rowsScanned: 50,
        busySince: expect.any(String),
        deferredUntil: expect.any(String),
      });
      // Contention ends: one copied page clears the streak, and the walk completes.
      await holder.query('commit');
      await t.superuser.query(
        "update ops.outbound_publications_backfill set deferred_until = '-infinity'",
      );
      await finish(t);
      await equalState(t);
      expect(await progress(ws)).toMatchObject({
        busy_count: 0,
        deferrals: 0,
        rows_scanned: '300',
      });
      expect((await t.db.tenant(ws, (tx) => workspaceOps(tx))).publicationsBackfill).toMatchObject({
        state: 'complete',
        busyPages: 0,
        busySince: null,
        deferredUntil: null,
      });
      // The busy note is a sweeper-only owner operation too.
      await expect(
        t.db.tenant(ws, (tx) =>
          tx.execute(sql`select ops.note_outbound_publications_busy(${ws}::uuid)`),
        ),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    } finally {
      await holder.query('rollback').catch(() => {});
      holder.release();
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'uses one sink_walk index range for the full copy CTE with a generic plan, on first and late pages',
  async () => {
    const f = await beforeUpgrade(10_000);
    const { t, ws } = f;
    try {
      // This fixture deliberately stops at the publication expansion. Apply
      // only the index successor so its historical copy SQL is also checked
      // against the current index, without running the later contract here.
      const successor = await readFile(
        join(MIGRATIONS_FOLDER, '0358_sink_walk_cover_index.sql'),
        'utf8',
      );
      for (const statement of successor.split('--> statement-breakpoint'))
        await t.pool.query(statement);
      await t.superuser.query('analyze outbound_events');
      const copy = f.migration.match(/WITH batch AS MATERIALIZED \([\s\S]*?\n {2}INTO page;/)?.[0];
      if (!copy) throw new Error('Copy CTE not found');
      const query = copy
        .replace('INTO page;', '')
        .replace(/\bws\b/g, '$1')
        .replaceAll('progress.last_created_at', '$2')
        .replaceAll('progress.last_id', '$3')
        .replace(/\bpage_rows\b/g, '1000');
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
        await tx.execute(
          sql.raw(`prepare publication_copy_plan(uuid, timestamptz, uuid) as ${query}`),
        );
        try {
          for (const at of [null, '2020-01-01 01:02:03.126456+00']) {
            const stamp = at === null ? 'NULL' : `'${at}'`;
            const plan = (
              await tx.execute(
                sql.raw(`explain (format json) execute publication_copy_plan(
            '${ws}', ${stamp}, '00000000-0000-0000-0000-000000000000')`),
              )
            ).rows;
            const text = JSON.stringify(plan);
            expect(text).toContain('outbound_events_sink_walk_cover_idx');
            expect(text).toMatch(/Index Cond[^\n]*ROW\(created_at, id\)[^\n]*>/);
            // The INSERT and cursor share one base-table read; CTE scans are fine.
            expect(text.match(/"Relation Name":"outbound_events"/g)).toHaveLength(1);
            expect(text).not.toContain('Seq Scan');
            expect(text).not.toMatch(/Filter[^\n]*last_created_at/);
          }
        } finally {
          await tx.execute(sql`deallocate publication_copy_plan`);
        }
      });
      const privilege = await t.superuser.query(
        `select has_function_privilege($1,
      'ops.copy_outbound_publications_batch(uuid, integer)', 'EXECUTE') as execute,
      has_table_privilege($1, 'outbound_events', 'UPDATE') as update_ledger`,
        [SWEEPER_ROLE],
      );
      expect(privilege.rows).toEqual([{ execute: true, update_ledger: false }]);
    } finally {
      await f.close();
    }
  },
);
