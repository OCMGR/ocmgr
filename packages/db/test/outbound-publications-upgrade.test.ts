import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace } from './harness.js';

async function beforePublicationUpgrade() {
  const folder = await mkdtemp(join(tmpdir(), 'ocmgr-publications-upgrade-'));
  await cp(MIGRATIONS_FOLDER, folder, {
    recursive: true,
    filter: (path) => !path.endsWith('_snapshot.json'),
  });
  const path = join(folder, 'meta/_journal.json');
  const journal = JSON.parse(await readFile(path, 'utf8')) as {
    entries: { idx: number; tag: string; when: number }[];
  };
  const entries = [...journal.entries];
  const expand = entries.find((entry) => entry.tag.endsWith('_outbound_publications_expand'));
  const guard = entries.find((entry) => entry.tag.endsWith('_outbound_publications_guard'));
  if (!expand || !guard) throw Error('Missing publication migrations');
  const through = async (idx: number) => {
    journal.entries = entries.filter((entry) => entry.idx <= idx);
    await writeFile(path, JSON.stringify(journal));
  };
  await through(expand.idx - 1);
  const t = await freshDatabase({ migrationsFolder: folder });
  const migrate = async () => {
    await through(entries.at(-1)?.idx ?? guard.idx);
    await runMigrations(t.pool, folder);
  };
  const complete = async () => {
    // Drive A's actual bounded function; skip only its persisted cooldown.
    const workspaces = (await t.superuser.query<{ id: string }>('select id from workspaces')).rows;
    for (const { id } of workspaces) {
      for (;;) {
        await t.superuser.query(
          "update ops.outbound_publications_backfill set next_batch_at = '-infinity'",
        );
        const result = await t.db.sweeper((tx) =>
          tx.execute<{ result: { kind: string; completed?: boolean } }>(
            sql`select ops.copy_outbound_publications_batch(${id}::uuid) as result`,
          ),
        );
        const page = result.rows[0]?.result;
        if (page?.kind === 'complete' || page?.completed) break;
      }
    }
  };
  return {
    t,
    guard,
    migrate,
    complete,
    guardSql: await readFile(join(folder, `${guard.tag}.sql`), 'utf8'),
    async expand() {
      await through(expand.idx);
      await runMigrations(t.pool, folder);
    },
    async finish() {
      await complete();
      await migrate();
    },
    async close() {
      await t.close();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

it.skipIf(databaseUrl() === null)(
  'forwards an old app owner completing after backfill and after publish dedup has expired',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      const id = randomUUID();
      const owner = randomUUID();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into outbound_events (id, topic, payload)
          values (${id}, 'member.merged', '{}'::jsonb)`);
        await tx.execute(sql`update outbound_events set attempts = 1,
          publish_job_id = ${owner}, publish_claimed_at = now() - interval '2 days'
          where id = ${id}`);
      });
      await f.expand();
      await f.finish();
      const state = () =>
        t.db.tenant(ws, (tx) =>
          tx.execute(sql`
        select published_at::text, publish_job_id, publish_claimed_at::text,
          attempts, delivery_body_changed from outbound_publications where id = ${id}`),
        );
      expect((await state()).rows[0]).toMatchObject({ publish_job_id: owner, attempts: 1 });
      // The real old app role, not a superuser. Completion owns the row exactly
      // as it did before the cutover; it need not know the new table exists.
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        update outbound_events set published_at = '2026-12-08 01:02:03.123456+00',
          publish_job_id = null, publish_claimed_at = null, last_error = null
        where id = ${id} and publish_job_id = ${owner}`),
      );
      expect((await state()).rows).toEqual([
        {
          published_at: '2026-12-08 01:02:03.123456+00',
          publish_job_id: null,
          publish_claimed_at: null,
          attempts: 1,
          delivery_body_changed: false,
        },
      ]);
      expect(
        (
          await t.db.tenant(other, (tx) =>
            tx.execute(sql`
        update outbound_events set attempts = 8 where id = ${id} returning id`),
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await t.db.tenant(other, (tx) =>
            tx.execute(sql`
        select id from outbound_publications where id = ${id}`),
          )
        ).rows,
      ).toEqual([]);
      // Forwarding is one-way: new publication writes cannot update the ledger.
      const before = await t.superuser.query(
        'select xmin::text from outbound_events where id = $1',
        [id],
      );
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        update outbound_publications set last_error = 'narrow only' where id = ${id}`),
      );
      expect(
        (await t.superuser.query('select xmin::text from outbound_events where id = $1', [id]))
          .rows,
      ).toEqual(before.rows);
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'keeps legacy first-attempt and erasure markers, including forwarding before backfill',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const ws = await seedWorkspace(t.system);
      const id = randomUUID();
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        insert into outbound_events (id, topic, payload) values (${id}, 'member.merged', '{"old":true}')`),
      );
      await f.expand();
      // No backfill row yet: the old app UPDATE must INSERT the missing state.
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        update outbound_events set attempts = 1, last_error = 'provider error' where id = ${id}`),
      );
      const markers = () =>
        t.db.tenant(ws, (tx) =>
          tx.execute(sql`
        select e.delivery_body_changed as legacy, p.delivery_body_changed as current, p.last_error
        from outbound_events e join outbound_publications p using (workspace_id, id) where e.id = ${id}`),
        );
      expect((await markers()).rows).toEqual([
        { legacy: false, current: false, last_error: 'provider error' },
      ]);
      await t.db.redactor(ws, (tx) =>
        tx.execute(sql`
        update outbound_events set payload = '{}', redacted_at = clock_timestamp() where id = ${id}`),
      );
      expect((await markers()).rows).toEqual([{ legacy: true, current: true, last_error: null }]);
      await f.finish();
      expect((await markers()).rows).toEqual([{ legacy: true, current: true, last_error: null }]);
      // Updating an existing narrow row must also retain legacy unknown/changed
      // evidence rather than letting the narrow first-attempt trigger reset it.
      for (const marker of [null, true]) {
        const historical = randomUUID();
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`insert into outbound_events (id, topic, payload, attempts, delivery_body_changed)
            values (${historical}, 'member.merged', '{}', 2, ${marker})`);
          await tx.execute(
            sql`update outbound_events set publish_claimed_at = now() where id = ${historical}`,
          );
          expect(
            (
              await tx.execute(sql`select attempts, delivery_body_changed from outbound_publications
            where id = ${historical}`)
            ).rows,
          ).toEqual([{ attempts: 2, delivery_body_changed: marker }]);
        });
      }
      // A new worker attempted the body, erasure changed it, then an old
      // worker claimed with its still-zero legacy attempts. Its later attempt
      // must not clear evidence already recorded by the narrow erasure trigger.
      const mixed = randomUUID();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into outbound_events (id, topic, payload)
          values (${mixed}, 'member.merged', '{"old":true}')`);
        await tx.execute(sql`update outbound_publications set attempts = 1 where id = ${mixed}`);
      });
      await t.db.redactor(ws, (tx) =>
        tx.execute(sql`update outbound_events set payload = '{}', redacted_at = clock_timestamp()
          where id = ${mixed}`),
      );
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`update outbound_events set publish_job_id = ${randomUUID()},
          publish_claimed_at = now() where id = ${mixed}`);
        await tx.execute(sql`update outbound_events set attempts = 1 where id = ${mixed}`);
        expect(
          (
            await tx.execute(sql`select attempts, delivery_body_changed from outbound_publications
          where id = ${mixed}`)
          ).rows,
        ).toEqual([{ attempts: 1, delivery_body_changed: true }]);
      });
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'never lets an old binary after Release B undo narrow completion or take over a narrow claim',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const ws = await seedWorkspace(t.system);
      await f.expand();
      const [published, claimed, idle, stopped] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      await t.db.tenant(ws, async (tx) => {
        for (const id of [published, claimed, idle, stopped])
          await tx.execute(sql`insert into outbound_events (id, topic, payload)
            values (${id}, 'member.merged', '{}')`);
      });
      await f.finish();
      const jobB = randomUUID();
      const jobA = randomUUID();
      // Release B writes only the narrow table; legacy state stays as it was.
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`update outbound_publications set attempts = 1,
          publish_job_id = ${jobB}, publish_claimed_at = now(), published_at = now()
          where id = ${published}`);
        await tx.execute(sql`update outbound_publications set attempts = 1,
          publish_job_id = ${jobB}, publish_claimed_at = now() where id = ${claimed}`);
        await tx.execute(sql`update outbound_publications set attempts = 9,
          publish_stopped_at = now(), last_error = 'stopped' where id = ${stopped}`);
      });
      const state = (id: string) =>
        t.db.tenant(ws, async (tx) => {
          const rows = await tx.execute<{
            attempts: number;
            job: string | null;
            published: boolean;
            stopped: boolean;
            last_error: string | null;
          }>(sql`select attempts, publish_job_id as job, published_at is not null as published,
            publish_stopped_at is not null as stopped, last_error
            from outbound_publications where id = ${id}`);
          return rows.rows[0];
        });
      // An old binary (deploy minute, or a rollback to A) sees stale legacy
      // state: every event looks unclaimed and unpublished to it.
      const oldClaim = (id: string) =>
        t.db.tenant(ws, (tx) =>
          tx.execute(sql`update outbound_events set publish_job_id = ${jobA},
            publish_claimed_at = now() where id = ${id}`),
        );
      for (const id of [published, claimed, idle, stopped]) await oldClaim(id);

      expect(await state(published)).toEqual({
        attempts: 1,
        job: jobB,
        published: true,
        stopped: false,
        last_error: null,
      });
      // A failed old attempt that releases its claim cannot clear completion.
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`update outbound_events set attempts = 2, publish_job_id = null,
          publish_claimed_at = null, published_at = null, last_error = 'old' where id = ${published}`),
      );
      expect(await state(published)).toMatchObject({ attempts: 1, job: jobB, published: true });
      expect(await state(stopped)).toMatchObject({
        attempts: 9,
        job: null,
        stopped: true,
        last_error: 'stopped',
      });
      // B's live claim keeps its owner; old attempts still count.
      expect(await state(claimed)).toMatchObject({ attempts: 1, job: jobB, published: false });
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`update outbound_events set attempts = 2, last_error = 'old'
          where id = ${claimed}`),
      );
      expect(await state(claimed)).toMatchObject({
        attempts: 2,
        job: jobB,
        published: false,
        last_error: null,
      });
      // An old completion still forwards to an unfinished narrow row.
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`update outbound_events set attempts = 1, published_at = now()
          where id = ${claimed}`),
      );
      expect(await state(claimed)).toMatchObject({ attempts: 2, job: jobA, published: true });
      // With no narrow owner, the old claim forwards as before.
      expect(await state(idle)).toMatchObject({ attempts: 0, job: jobA, published: false });
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'rollback reconcile in the deviation doc keeps erasure evidence for Release A retries',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const ws = await seedWorkspace(t.system);
      await f.expand();
      const id = randomUUID();
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`insert into outbound_events (id, topic, payload)
          values (${id}, 'member.merged', '{"old":true}')`),
      );
      await f.finish();
      // Release B attempts and publishes; legacy state is untouched.
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`update outbound_publications set attempts = 1, published_at = now()
          where id = ${id}`),
      );
      // A partial erasure rewrites the body without setting redacted_at.
      await t.db.redactor(ws, (tx) =>
        tx.execute(sql`update outbound_events set payload = '{"old":false}' where id = ${id}`),
      );
      const doc = await readFile(
        join(MIGRATIONS_FOLDER, '../../../docs/deviations/outbound-publications.md'),
        'utf8',
      );
      const reconcile = doc
        .split('## Rolling back from B to A')[1]
        ?.split('```sql')[1]
        ?.split('```')[0];
      if (!reconcile) throw Error('Missing rollback reconcile SQL');
      const client = await t.superuser.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        await client.query(reconcile);
        await client.query('commit');
      } finally {
        client.release();
      }
      // Release A's retry guard reads these legacy columns.
      expect(
        (
          await t.superuser.query(
            `select attempts, published_at is not null as published, delivery_body_changed
             from outbound_events where id = $1`,
            [id],
          )
        ).rows,
      ).toEqual([{ attempts: 1, published: true, delivery_body_changed: true }]);
    } finally {
      await f.close();
    }
  },
);

const guidance =
  /events\.publications_backfill.*get_ops_status → publicationsBackfill \/ ocmgr jobs status --json/;

it.skipIf(databaseUrl() === null)(
  'refuses missing or incomplete progress before index drops, then passes completed A',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      await f.expand();
      await t.db.tenant(other, (tx) =>
        tx.execute(
          sql`insert into outbound_events (topic, payload) values ('member.merged', '{}')`,
        ),
      );
      // Even fully mirrored data does not substitute for A's completion receipt.
      await expect(f.migrate()).rejects.toThrow(/has no progress row/);
      await t.superuser.query(
        'insert into ops.outbound_publications_backfill (workspace_id) values ($1)',
        [other],
      );
      await expect(f.migrate()).rejects.toThrow(guidance);
      expect(
        (
          await t.superuser.query(
            'select 1 from drizzle.__drizzle_migrations where created_at = $1',
            [f.guard.when],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await t.superuser.query(
            "select indexname from pg_indexes where indexname = 'outbound_events_pending_idx'",
          )
        ).rows,
      ).toHaveLength(1);
      await f.complete();
      // A misleading ambient tenant must not hide another workspace from the guard.
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        await client.query(f.guardSql);
        await client.query('rollback');
      } finally {
        client.release();
      }
      await f.migrate();
      expect(
        (
          await t.superuser.query(
            "select indexname from pg_indexes where indexname ~ '^outbound_events_(pending|unpublished|claimable|publish_owner)_idx$'",
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'tops up a few stragglers without overwriting newer publication state',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
      insert into outbound_events (topic, payload, attempts, published_at, delivery_body_changed)
      select 'member.merged', '{}', 2, now(), case n when 1 then true when 2 then false else null end
      from generate_series(1, 3) n`),
      );
      await f.expand();
      await f.complete();
      const rows = (await t.superuser.query('select id from outbound_events order by id')).rows;
      await t.db.tenant(ws, (tx) =>
        tx.execute(
          sql`update outbound_publications set last_error = 'new state' where id = ${rows[0]?.id}`,
        ),
      );
      await t.superuser.query('delete from outbound_publications where id <> $1', [rows[0]?.id]);
      await f.migrate();
      expect(
        (await t.superuser.query('select count(*)::int as n from outbound_publications')).rows,
      ).toEqual([{ n: 3 }]);
      expect(
        (
          await t.superuser.query('select last_error from outbound_publications where id = $1', [
            rows[0]?.id,
          ])
        ).rows,
      ).toEqual([{ last_error: 'new state' }]);
      expect(
        (
          await t.superuser.query(`select e.id from outbound_events e join outbound_publications p using (workspace_id, id)
      where (e.attempts, e.published_at, e.delivery_body_changed) is distinct from (p.attempts, p.published_at, p.delivery_body_changed)`)
        ).rows,
      ).toEqual([]);
      expect(
        (
          await t.superuser.query(
            "select relname from pg_class where relname in ('workspaces', 'outbound_events', 'outbound_publications') and not relforcerowsecurity",
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'caps top-up at 10000 total across workspaces and rolls back on excess',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const workspaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)].sort();
      for (const [i, ws] of workspaces.entries()) {
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`insert into outbound_events (topic, payload)
        select 'member.merged', '{}' from generate_series(1, ${i === 0 ? 6000 : 4001})`),
        );
      }
      await f.expand();
      // Deliberately inconsistent receipts exercise the independent anti-join.
      await t.superuser.query(
        'insert into ops.outbound_publications_backfill (workspace_id, completed_at) select id, now() from workspaces',
      );
      await expect(f.migrate()).rejects.toThrow(/10000-row total top-up limit/);
      expect(
        (await t.superuser.query('select count(*)::int as n from outbound_publications')).rows,
      ).toEqual([{ n: 0 }]);
    } finally {
      await f.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'accepts fresh empty workspaces and has covering indexes for an index-only anti-join',
  async () => {
    const f = await beforePublicationUpgrade();
    const { t } = f;
    try {
      const ws = await seedWorkspace(t.system);
      await f.expand();
      // Explain the actual guard query, under the non-superuser owner's FORCE RLS.
      const query = f.guardSql.match(
        /SELECT e\.id FROM public\.outbound_events e[\s\S]*?LIMIT remaining \+ 1/,
      )?.[0];
      if (!query) throw Error('Missing guard anti-join');
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        await client.query('set local enable_seqscan = off');
        await client.query('set local enable_bitmapscan = off');
        const plan = (
          await client.query(
            `explain ${query.replaceAll('= ws', '= $1::uuid').replace('remaining + 1', '10001')}`,
            [ws],
          )
        ).rows
          .map((r) => r['QUERY PLAN'])
          .join('\n');
        expect(plan).toContain('Anti Join');
        expect(plan.match(/Index Only Scan/g)).toHaveLength(2);
        expect(plan).not.toMatch(/Seq Scan|Bitmap|(?<!Only )Index Scan/);
        await client.query('rollback');
      } finally {
        client.release();
      }
      await f.migrate();
      expect(
        (
          await t.superuser.query(
            'select completed_at is not null as complete from ops.outbound_publications_backfill where workspace_id = $1',
            [ws],
          )
        ).rows,
      ).toEqual([{ complete: true }]);
    } finally {
      await f.close();
    }
  },
);
