import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

/** The `CREATE [OR REPLACE] FUNCTION refresh_member_last_seen()` statement in a migration file. */
async function functionIn(file: string): Promise<string> {
  const text = await readFile(join(MIGRATIONS_FOLDER, file), 'utf8');
  const start = text.search(/CREATE (OR REPLACE )?FUNCTION refresh_member_last_seen\(\)/);
  const end = text.indexOf('END $$;', start);
  if (start < 0 || end < 0) throw new Error(`no refresh_member_last_seen in ${file}`);
  return text
    .slice(start, end + 'END $$;'.length)
    .replace(/^CREATE FUNCTION/, 'CREATE OR REPLACE FUNCTION');
}

async function migrationFile(suffix: string): Promise<string> {
  const journal = JSON.parse(await readFile(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entry = journal.entries.find((e: { tag: string }) => e.tag.endsWith(suffix));
  if (entry === undefined) throw new Error(`no migration ending ${suffix}`);
  return `${entry.tag}.sql`;
}

describe.skipIf(databaseUrl() === null)('transactional member last_seen', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function installedDefinition(): Promise<string> {
    const { rows } = await t.pool.query<{ definition: string }>(
      "select pg_get_functiondef('refresh_member_last_seen()'::regprocedure) as definition",
    );
    const definition = rows[0]?.definition;
    if (!definition) throw new Error('missing installed last_seen trigger function');
    return definition;
  }
  it('tracks insert, timestamp updates, reassignment, and the empty old member', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c);
      const b = await seedIdentity(tx, c);
      const early = new Date('2026-01-01T00:00:00Z');
      const late = new Date('2026-02-01T00:00:00Z');
      await tx
        .update(schema.identities)
        .set({ lastSeen: early })
        .where(eq(schema.identities.id, a.id));
      await tx
        .update(schema.identities)
        .set({ lastSeen: late, memberId: a.memberId })
        .where(eq(schema.identities.id, b.id));
      let rows = await tx.select().from(schema.members);
      expect(rows.find((r) => r.id === a.memberId)?.lastSeen).toEqual(late);
      expect(rows.find((r) => r.id === b.memberId)?.lastSeen).toBeNull();
      await tx
        .update(schema.identities)
        .set({ memberId: b.memberId })
        .where(eq(schema.identities.id, b.id));
      rows = await tx.select().from(schema.members);
      expect(rows.find((r) => r.id === a.memberId)?.lastSeen).toEqual(early);
      expect(rows.find((r) => r.id === b.memberId)?.lastSeen).toEqual(late);
      await tx
        .update(schema.identities)
        .set({ lastSeen: null })
        .where(eq(schema.identities.id, b.id));
      expect(
        (await tx.select().from(schema.members).where(eq(schema.members.id, b.memberId)))[0]
          ?.lastSeen,
      ).toBeNull();
    });
  });
  it('replays the bounded online backfill for existing rows with RLS restored', async () => {
    const workspaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)];
    const expected = new Map<string, number>();
    for (const [index, ws] of workspaces.entries()) {
      expected.set(ws, index + 2);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        for (let n = 0; n < index + 2; n++) {
          const i = await seedIdentity(tx, c);
          await tx
            .update(schema.identities)
            .set({ lastSeen: new Date('2026-01-01T00:00:00Z') })
            .where(eq(schema.identities.id, i.id));
          await tx
            .update(schema.members)
            .set({ lastSeen: null })
            .where(eq(schema.members.id, i.memberId));
        }
      });
    }
    // The migrator bypasses RLS. Observe which workspace each iteration actually touches.
    await t.pool.query(`
      CREATE TABLE backfill_touches (workspace_id uuid, iterated_workspace_id uuid);
      CREATE FUNCTION record_backfill_touch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO backfill_touches VALUES (NEW.workspace_id, current_setting('app.workspace_id')::uuid);
        RETURN NEW;
      END $$;
      CREATE TRIGGER record_backfill_touch AFTER UPDATE OF last_seen ON members
      FOR EACH ROW EXECUTE FUNCTION record_backfill_touch();
    `);
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    );
    const source = journal.entries.find((e: { tag: string }) =>
      e.tag.endsWith('_members_last_seen_online'),
    );
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-seen-backfill-'));
    try {
      await mkdir(join(dir, 'meta'));
      await writeFile(
        join(dir, 'meta/_journal.json'),
        JSON.stringify({
          entries: [
            {
              ...source,
              tag: 'backfill',
              when: Math.max(...journal.entries.map((e: { when: number }) => e.when)) + 1,
            },
          ],
        }),
      );
      await writeFile(
        join(dir, 'backfill.sql'),
        await readFile(join(MIGRATIONS_FOLDER, `${source.tag}.sql`)),
      );
      await runMigrations(t.pool, dir);
      for (const ws of workspaces) {
        const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.members));
        expect(rows).toHaveLength(expected.get(ws) ?? 0);
        expect(
          rows.every((row) => row.lastSeen?.toISOString() === '2026-01-01T00:00:00.000Z'),
        ).toBe(true);
      }
      const touches = await t.pool.query(`
        SELECT workspace_id, iterated_workspace_id, count(*)::int AS n
        FROM backfill_touches GROUP BY workspace_id, iterated_workspace_id
      `);
      expect(touches.rows).toHaveLength(2);
      for (const row of touches.rows) {
        expect(row.iterated_workspace_id).toBe(row.workspace_id);
        expect(row.n).toBe(expected.get(row.workspace_id));
      }
      expect(
        (
          await t.pool.query(
            "select relforcerowsecurity from pg_class where relname = 'workspaces'",
          )
        ).rows[0]?.relforcerowsecurity,
      ).toBe(true);
    } finally {
      await t.pool.query(`
        DROP TRIGGER record_backfill_touch ON members;
        DROP FUNCTION record_backfill_touch();
        DROP TABLE backfill_touches;
      `);
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The correlated probe per member must agree with 0104's grouped join,
   * byte for byte, on every path the trigger serves — insert, timestamp
   * update, reassignment, delete, and one statement touching 500 rows. Under
   * statistics that predate the workspace, the grouped join can loop over
   * the workspace once per member. The same operations are run in two fresh
   * workspaces, one under each function, and every intermediate
   * `members.last_seen` is compared as text.
   */
  it('computes what 0104 computed, on every path, under statistics that predate the workspace', async () => {
    const probeFile = await migrationFile('_member_last_seen_by_probe');
    const probe = await functionIn(probeFile);
    const original = await functionIn(await migrationFile('_members_last_seen'));
    for (const table of ['members', 'identities']) {
      await t.superuser.query(`alter table ${table} set (autovacuum_enabled = false)`);
    }
    // Rows of another workspace fill the most-common-values list first.
    const prior = await seedWorkspace(t.system);
    await t.db.tenant(prior, async (tx) => {
      const c = await seedConnection(tx);
      for (let n = 0; n < 30; n++) await seedIdentity(tx, c);
    });
    await t.superuser.query('analyze members; analyze identities');

    const day = (d: number | null) => (d === null ? null : new Date(Date.UTC(2026, 0, 1, 0, 0, d)));
    const run = async (ws: string): Promise<(string | null)[][]> => {
      const snapshots: (string | null)[][] = [];
      const snap = async () => {
        const rows = await t.db.tenant(ws, (tx) =>
          tx.execute<{ seen: string | null; truth: boolean }>(sql`
            select m.last_seen::text as seen,
                   m.last_seen is not distinct from
                     (select max(i.last_seen) from identities i where i.member_id = m.id) as truth
            from members m order by m.created_at, m.id`),
        );
        expect(rows.rows.every((r) => r.truth)).toBe(true);
        snapshots.push(rows.rows.map((r) => r.seen));
      };
      // 110 members; identities 0..519 spread over them, some with no
      // identities at all, some whose every identity is null.
      const { members, ids } = await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        const members = (
          await tx.execute<{ id: string }>(sql`
            insert into members (created_at)
            select timestamptz '2026-01-01' + g * interval '1 second' from generate_series(0, 109) g
            returning id`)
        ).rows.map((r) => r.id);
        const rows = await tx
          .insert(schema.identities)
          .values(
            Array.from({ length: 520 }, (_, k) => ({
              connectionId: c,
              sourceKind: 'github' as const,
              externalId: `e${k}`,
              memberId: members[k % 100] as string,
              lastSeen: k % 3 === 0 ? null : day(k % 37),
            })),
          )
          .returning({ id: schema.identities.id, externalId: schema.identities.externalId });
        const ids = rows
          .sort((x, y) => Number(x.externalId.slice(1)) - Number(y.externalId.slice(1)))
          .map((r) => r.id);
        return { members, ids };
      });
      await snap();
      const at = (k: number) => ids[k] as string;
      // Timestamp updates, including to and from null.
      await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.identities)
          .set({ lastSeen: day(59) })
          .where(eq(schema.identities.id, at(0)));
        await tx
          .update(schema.identities)
          .set({ lastSeen: null })
          .where(eq(schema.identities.id, at(1)));
        await tx
          .update(schema.identities)
          .set({ lastSeen: null })
          .where(eq(schema.identities.id, at(101)));
      });
      await snap();
      // A merge: member 2's identities move to member 1; one of member 3's to 105.
      await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.identities)
          .set({ memberId: members[1] as string })
          .where(eq(schema.identities.memberId, members[2] as string));
        await tx
          .update(schema.identities)
          .set({ memberId: members[105] as string, lastSeen: day(58) })
          .where(eq(schema.identities.id, at(3)));
      });
      await snap();
      // A delete. identities is history and no role may delete from it, so
      // the trigger's DELETE branch is reachable only with the guard lifted —
      // here, inside one superuser transaction that puts it back.
      const su = await t.superuser.connect();
      try {
        await su.query('begin');
        await su.query('alter table identities disable trigger identities_no_delete');
        await su.query('delete from identities where id = any($1::uuid[])', [
          [at(0), at(4), at(104), at(204), at(304), at(404), at(504)],
        ]);
        await su.query('alter table identities enable trigger identities_no_delete');
        await su.query('commit');
      } catch (error) {
        await su.query('rollback');
        throw error;
      } finally {
        su.release();
      }
      await snap();
      // One statement over 500 rows: new timestamps for most, nulls for some,
      // and a fifth of them moved to another member.
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
          update identities i set
            last_seen = case when v.k % 5 = 0 then null
                             else timestamptz '2026-03-01' + (v.k % 41) * interval '1 hour' end,
            member_id = case when v.k % 5 = 1 then v.target::uuid else i.member_id end
          from (values ${sql.join(
            ids
              .slice(10, 510)
              .map((id, j) => sql`(${id}::uuid, ${j}::int, ${members[100 + (j % 10)]})`),
            sql`, `,
          )}) v(id, k, target)
          where i.workspace_id = ${ws}::uuid and i.id = v.id`),
      );
      await snap();
      return snapshots;
    };

    const installed = await installedDefinition();
    try {
      await t.pool.query(original);
      const before = await run(await seedWorkspace(t.system));
      await t.pool.query(probe);
      // Twice: the migration is a CREATE OR REPLACE and must be re-runnable.
      const once = await installedDefinition();
      await t.pool.query(await readFile(join(MIGRATIONS_FOLDER, probeFile), 'utf8'));
      expect(await installedDefinition()).toBe(once);
      const after = await run(await seedWorkspace(t.system));
      expect(after).toHaveLength(5);
      expect(after).toEqual(before);
      // The distinct values really moved between snapshots, so equality means something.
      expect(new Set(after.map((s) => JSON.stringify(s))).size).toBe(5);

      // The per-member probe is an index probe even with a one-row estimate.
      const ws = await seedWorkspace(t.system);
      const plan = await t.db.tenant(ws, (tx) =>
        tx.execute<{ 'QUERY PLAN': string }>(sql`
          explain update members m set last_seen = (
            select max(i.last_seen) from identities i
            where i.workspace_id = m.workspace_id and i.member_id = m.id)
          where m.id = any(array[gen_random_uuid()])`),
      );
      expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(
        'identities_member_last_seen_idx',
      );
    } finally {
      await t.pool.query(installed);
    }
  }, 60_000);

  /**
   * Every insert that references a member takes FOR KEY SHARE on its row to
   * check the foreign key. 0115's trigger locked members FOR UPDATE, so such
   * an insert waited for the whole ingest transaction that refreshed the
   * member's last_seen, and a sink sweep inserting deliveries deadlocked
   * against ingest (40P01). FOR NO KEY UPDATE, which the trigger's own UPDATE
   * takes anyway, does not conflict with it. The same insert is tried under
   * both definitions, so the test shows the old one really did block.
   */
  it('lets a foreign-key insert name a member while its last_seen is being refreshed', async () => {
    const installed = await installedDefinition();
    const previous = await functionIn(await migrationFile('_member_last_seen_by_probe'));
    const ws = await seedWorkspace(t.system);
    const { identity, tag } = await t.db.tenant(ws, async (tx) => {
      const identity = await seedIdentity(tx, await seedConnection(tx));
      const [tag] = await tx
        .insert(schema.tags)
        .values({ name: 'active' })
        .returning({ id: schema.tags.id });
      if (!tag) throw new Error('missing tag');
      return { identity, tag };
    });
    const tagWhileRefreshing = (lastSeen: Date) =>
      t.db.tenant(ws, async (holder) => {
        await holder
          .update(schema.identities)
          .set({ lastSeen })
          .where(eq(schema.identities.id, identity.id));
        // The holder stays open until the foreign-key check on a second connection finishes.
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`set local lock_timeout = '500ms'`);
          await tx.insert(schema.memberTags).values({ memberId: identity.memberId, tagId: tag.id });
        });
      });
    try {
      await t.pool.query(previous);
      await expect(tagWhileRefreshing(new Date('2026-01-01T00:00:00Z'))).rejects.toMatchObject({
        cause: { code: '55P03' },
      });
    } finally {
      await t.pool.query(installed);
    }
    await tagWhileRefreshing(new Date('2026-01-02T00:00:00Z'));
  });

  it('re-reads the winning identity after waiting for another last_seen writer', async () => {
    const ws = await seedWorkspace(t.system);
    const middle = new Date('2026-01-02T00:00:00Z');
    const { first, second } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const first = await seedIdentity(tx, connection);
      const second = await seedIdentity(tx, connection);
      await tx
        .update(schema.identities)
        .set({ memberId: first.memberId, lastSeen: new Date('2026-01-03T00:00:00Z') })
        .where(eq(schema.identities.id, second.id));
      return { first, second };
    });

    let holderPid = 0;
    let waiterPid = 0;
    await Promise.all([
      t.db.tenant(ws, async (tx) => {
        // The other identity still holds the maximum. No UPDATE of members takes
        // a row lock here: only the trigger's explicit lock serialises the writers.
        await tx
          .update(schema.identities)
          .set({ lastSeen: middle })
          .where(eq(schema.identities.id, first.id));
        const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        holderPid = rows[0]?.pid ?? 0;
        await expect
          .poll(
            async () => {
              if (!waiterPid) return false;
              const result = await t.superuser.query<{ blocked: boolean }>(
                'select $1::int = any(pg_blocking_pids($2::int)) as blocked',
                [holderPid, waiterPid],
              );
              return result.rows[0]?.blocked;
            },
            { timeout: 5000 },
          )
          .toBe(true);
      }),
      t.db.tenant(ws, async (tx) => {
        await expect.poll(() => holderPid, { timeout: 5000 }).toBeGreaterThan(0);
        const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        waiterPid = rows[0]?.pid ?? 0;
        await tx
          .update(schema.identities)
          .set({ lastSeen: null })
          .where(eq(schema.identities.id, second.id));
      }),
    ]);
    const [member] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ lastSeen: schema.members.lastSeen })
        .from(schema.members)
        .where(eq(schema.members.id, first.memberId)),
    );
    expect(member?.lastSeen).toEqual(middle);
  });
});
