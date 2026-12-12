import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import * as schema from '../src/schema/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

it.skipIf(databaseUrl() === null)(
  'repairs existing connection event times across bounded tenant batches and maintains bulk inserts',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-connection-last-event-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_connection_last_event'));
      if (!migration) throw new Error('Missing connection last-event migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      const fixtures: { ws: string; connections: string[]; identity: string; empty: string }[] = [];
      for (const count of [102, 2]) {
        const ws = await seedWorkspace(t.system);
        const f = await t.db.tenant(ws, async (tx) => {
          const connections: string[] = [];
          let identity = '';
          for (let i = 0; i < count; i++) {
            const connectionId = await seedConnection(tx);
            const account = await seedIdentity(tx, connectionId);
            identity = account.id;
            connections.push(connectionId);
            await tx.insert(schema.activityEvents).values([
              {
                connectionId,
                identityId: account.id,
                externalId: 'newest',
                type: 'comment',
                occurredAt: new Date('2026-09-02T00:00:00Z'),
              },
              {
                connectionId,
                identityId: account.id,
                externalId: 'oldest',
                type: 'comment',
                occurredAt: new Date('2026-09-01T00:00:00Z'),
              },
            ]);
          }
          const first = connections[0];
          if (!first) throw new Error('Missing fixture');
          // A current cache value must survive a rolling upgrade's repair.
          await tx
            .update(schema.connections)
            .set({ lastEventAt: new Date('2026-09-03T00:00:00Z'), status: 'paused' })
            .where(eq(schema.connections.id, first));
          return { ws, connections, identity, empty: await seedConnection(tx) };
        });
        fixtures.push(f);
      }
      await runMigrations(t.pool);
      for (const f of fixtures)
        await t.db.tenant(f.ws, async (tx) => {
          const rows = await tx.select().from(schema.connections);
          expect(rows).toHaveLength(f.connections.length + 1);
          for (const [i, id] of f.connections.entries()) {
            expect(rows.find((r) => r.id === id)?.lastEventAt?.toISOString()).toBe(
              i === 0 ? '2026-09-03T00:00:00.000Z' : '2026-09-02T00:00:00.000Z',
            );
          }
          expect(rows.find((r) => r.id === f.empty)?.lastEventAt).toBeNull();
          expect(rows.every((r) => r.lastSuccessAt === null)).toBe(true);
          const id = f.connections.at(-1);
          if (!id) throw new Error('Missing connection');
          await tx
            .insert(schema.activityEvents)
            .values([
              {
                connectionId: id,
                identityId: f.identity,
                externalId: 'newest',
                type: 'comment',
                occurredAt: new Date('2027-01-01T00:00:00Z'),
              },
            ])
            .onConflictDoNothing();
          expect(
            (
              await tx.select().from(schema.connections).where(eq(schema.connections.id, id))
            )[0]?.lastEventAt?.toISOString(),
          ).toBe('2026-09-02T00:00:00.000Z');
          await tx.insert(schema.activityEvents).values([
            {
              connectionId: id,
              identityId: f.identity,
              externalId: 'older-new-id',
              type: 'comment',
              occurredAt: new Date('2025-01-01T00:00:00Z'),
            },
            {
              connectionId: id,
              identityId: f.identity,
              externalId: 'later',
              type: 'comment',
              occurredAt: new Date('2026-09-05T00:00:00Z'),
            },
          ]);
          expect(
            (
              await tx.select().from(schema.connections).where(eq(schema.connections.id, id))
            )[0]?.lastEventAt?.toISOString(),
          ).toBe('2026-09-05T00:00:00.000Z');
          // One statement crossing many connections exercises transition-table
          // grouping and stable connection lock ordering, including paused rows.
          await tx.execute(sql`insert into activity_events (connection_id, identity_id, external_id, type, occurred_at)
        select connection_id, id, 'bulk', 'comment', '2026-09-10T00:00:00Z'::timestamptz
        from identities where connection_id = any(${sql.param(f.connections)}::uuid[])`);
          const bulk = await tx.select().from(schema.connections);
          expect(
            bulk
              .filter((r) => r.id !== f.empty)
              .every((r) => r.lastEventAt?.toISOString() === '2026-09-10T00:00:00.000Z'),
          ).toBe(true);
        });
      // A retry after interruption may replay all statements in a nontransactional
      // migration. Function/trigger installation and the repair must be idempotent.
      const repair = await readFile(join(MIGRATIONS_FOLDER, `${migration.tag}.sql`), 'utf8');
      for (const statement of repair.split('--> statement-breakpoint'))
        await t.pool.query(statement);
      const trigger = await t.pool.query(
        "select prosecdef from pg_proc where proname = 'update_connection_last_event'",
      );
      expect(trigger.rows).toEqual([{ prosecdef: false }]);
      expect(
        (
          await t.pool.query(
            "select relforcerowsecurity from pg_class where relname = 'workspaces'",
          )
        ).rows,
      ).toEqual([{ relforcerowsecurity: true }]);
      const f = fixtures[0],
        other = fixtures[1];
      if (!f || !other) throw new Error('Missing tenant fixtures');
      const lastConnection = f.connections.at(-1);
      if (!lastConnection) throw new Error('Missing last connection');
      await expect(
        t.db.tenant(other.ws, (tx) =>
          tx.insert(schema.activityEvents).values({
            connectionId: lastConnection,
            identityId: f.identity,
            externalId: 'foreign',
            type: 'comment',
            occurredAt: new Date('2028-01-01T00:00:00Z'),
          }),
        ),
      ).rejects.toThrow();
      // Pause after history is materialized, before any connection row locks.
      // A live writer must remain available and its newer timestamp must win.
      const holder = await t.pool.connect();
      const repairClient = await t.pool.connect();
      const pool = t.pool;
      let pending: Promise<unknown> | undefined;
      try {
        await holder.query('select pg_advisory_lock(719281)');
        const statement = repair.split('--> statement-breakpoint').at(-1);
        if (!statement) throw new Error('Missing repair statement');
        pending = repairClient.query(
          statement.replace(
            "-- Only the short writes hold row locks; use the trigger's stable order.",
            `IF ws = '${f.ws}'::uuid AND '${lastConnection}'::uuid = ANY(batch_ids) THEN PERFORM pg_advisory_xact_lock(719281); END IF;`,
          ),
        );
        await expect
          .poll(
            async () =>
              (
                await pool.query(
                  "select exists(select 1 from pg_locks where locktype='advisory' and classid=0 and objid=719281 and not granted) as waiting",
                )
              ).rows[0]?.waiting,
            { timeout: 5000 },
          )
          .toBe(true);
        await t.db.tenant(f.ws, async (tx) => {
          await tx.execute(sql`set local statement_timeout = '1s'`);
          await tx.insert(schema.activityEvents).values({
            connectionId: lastConnection,
            identityId: f.identity,
            externalId: 'during-repair',
            type: 'comment',
            occurredAt: new Date('2026-09-15T00:00:00Z'),
          });
        });
      } finally {
        await holder.query('select pg_advisory_unlock(719281)');
        await pending;
        repairClient.release();
        holder.release();
      }
      expect(
        await t.db.tenant(f.ws, async (tx) =>
          (
            await tx
              .select()
              .from(schema.connections)
              .where(eq(schema.connections.id, lastConnection))
          )[0]?.lastEventAt?.toISOString(),
        ),
      ).toBe('2026-09-15T00:00:00.000Z');
      // Representative plan evidence: unrelated tenant history must not turn
      // the connection-scoped repair into a full activity scan.
      await t.db.tenant(other.ws, (tx) =>
        tx.execute(sql`
        insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
        select ${other.connections.at(-1)}::uuid, ${other.identity}::uuid,
          'plan-noise-' || n, 'comment', '2020-01-01'::timestamptz from generate_series(1,20000) n`),
      );
      await t.superuser.query('analyze activity_events');
      await t.db.tenant(f.ws, async (tx) => {
        const plan =
          await tx.execute(sql`explain (analyze, buffers, format json) select connection_id, max(occurred_at) from activity_events
        where workspace_id = ${f.ws}::uuid and connection_id = any(${sql.param(f.connections.slice(0, 100))}::uuid[]) group by connection_id`);
        if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
          expect(JSON.stringify(plan.rows)).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
          expect(JSON.stringify(plan.rows)).not.toContain('Seq Scan');
          await writeFile(
            join(tmpdir(), 'ocmgr-connection-last-event-plan.json'),
            JSON.stringify(plan.rows, null, 2),
          );
        }
      });
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'repairs a last event pinned in the future and clamps a future occurrence to now',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-connection-last-event-clamp-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_connection_last_event_clamp'));
      if (!migration) throw new Error('Missing connection last-event clamp migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      const past = new Date('2026-09-02T00:00:00Z');
      const future = new Date(Date.now() + 86_400_000 * 365);
      const ws = await seedWorkspace(t.system);
      const f = await t.db.tenant(ws, async (tx) => {
        const event = async (externalId: string, connectionId: string, occurredAt: Date) => {
          const account = await seedIdentity(tx, connectionId);
          await tx.insert(schema.activityEvents).values({
            connectionId,
            identityId: account.id,
            externalId,
            type: 'comment',
            occurredAt,
          });
          return account.id;
        };
        const both = await seedConnection(tx);
        await event('real', both, past);
        await event('claimed', both, future);
        const onlyFuture = await seedConnection(tx);
        await event('claimed', onlyFuture, future);
        const honest = await seedConnection(tx);
        const honestIdentity = await event('real', honest, past);
        return { both, onlyFuture, honest, honestIdentity };
      });
      const read = () =>
        t?.db.tenant(ws, async (tx) => {
          const rows = await tx.select().from(schema.connections);
          return Object.fromEntries(rows.map((r) => [r.id, r.lastEventAt]));
        });
      expect((await read())?.[f.both]).toEqual(future);
      await runMigrations(t.pool);
      const repaired = await read();
      expect(repaired?.[f.both]).toEqual(past);
      expect(repaired?.[f.onlyFuture]).toBeNull();
      expect(repaired?.[f.honest]).toEqual(past);
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.activityEvents).values({
          connectionId: f.honest,
          identityId: f.honestIdentity,
          externalId: 'claimed-after',
          type: 'comment',
          occurredAt: future,
        }),
      );
      const clamped = (await read())?.[f.honest];
      expect(clamped?.getTime()).toBeGreaterThan(past.getTime());
      expect(clamped?.getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
