/**
 * The sweep's commit watermark (`sinks.swept_through_seq`): advanced past
 * settled commits, used by the next page, never trusted for another topic set, and never
 * the reason a late-committing event is skipped.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { deleteSinkReceipts, planSinkReceiptPrune } from '../src/sinks/receipts.js';
import {
  SWEEP_COMMIT_WINDOW,
  sweepSinkEvents,
  sweepSinkEventsPage,
} from '../src/sinks/selection.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const pageQuery = (q: string | SQLWrapper) => text(q).includes('select e.id, e.topic, e.payload');

type Fixture = { ws: string; sink: string };

describe.skipIf(databaseUrl() === null)('sink sweep commit watermark', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const seed = async (topics: string[] = ['member.updated']): Promise<Fixture> => {
    const ws = await seedWorkspace(t.system);
    const sink = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const [row] = await tx
        .insert(schema.sinks)
        .values({
          name: 'Watermark',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          verifiedAt: new Date(),
          topics,
          createdAt: new Date('2020-01-01'),
        })
        .returning();
      if (!row) throw Error('missing sink');
      return row.id;
    });
    return { ws, sink };
  };
  const insertEvents = async (tx: TenantTx, count: number, topic = 'member.updated') => {
    const rows = await tx.execute<{ id: string }>(sql`
        with m as (insert into members(id) select gen_random_uuid() from generate_series(1, ${count}) returning id)
        insert into outbound_events(topic, payload)
        select ${topic}, jsonb_build_object('member_id', id) from m returning id`);
    return rows.rows.map((r) => r.id);
  };
  /** One committed transaction recording `count` events about fresh members. */
  const record = async (f: Fixture, count: number, topic = 'member.updated') =>
    t.db.tenant(f.ws, (tx) => insertEvents(tx, count, topic));
  /** The event ids of the deliveries one sweep made. */
  const delivered = async (tx: TenantTx, rows: { deliveryId: string }[]) =>
    (
      await tx.execute<{ id: string }>(sql`
        select event_id as id from sink_deliveries
        where id = any(${sql.param(rows.map((r) => r.deliveryId))}::uuid[]) order by event_id`)
    ).rows.map((r) => r.id);
  const sweep = (f: Fixture, options: { limit?: number } = {}) =>
    t.db.tenant(f.ws, async (tx) => delivered(tx, await sweepSinkEvents(tx, options)));
  const watermark = async (f: Fixture) =>
    t.db.tenant(f.ws, async (tx) => {
      const [row] = await tx
        .select({ seq: schema.sinks.sweptThroughSeq, topics: schema.sinks.sweptTopics })
        .from(schema.sinks)
        .where(eq(schema.sinks.id, f.sink));
      const head = await tx.execute<{ head: string | null }>(
        sql`select max(seq)::text as head from event_commits`,
      );
      return { ...row, head: head.rows[0]?.head ?? null };
    });

  it('sets the watermark after a short page and reads only later commits next time', async () => {
    const f = await seed();
    expect(await watermark(f)).toMatchObject({ seq: null, topics: null });
    const first = await record(f, 3);
    // A full page settles only the commits before its last row's: here that
    // is none but the ones below this commit.
    expect(await sweep(f, { limit: 3 })).toHaveLength(3);
    const full = await watermark(f);
    expect(String(full.seq)).toBe(String(BigInt(full.head ?? '0') - 1n));
    expect(await sweep(f, { limit: 3 })).toEqual([]);
    const set = await watermark(f);
    expect(set.seq).not.toBeNull();
    expect(String(set.seq)).toBe(set.head);
    expect(set.topics).toEqual(['activity.created', 'member.redacted', 'member.updated']);

    // Behind the watermark the anti-join is not consulted at all: with a
    // receipt gone, the event stays settled instead of coming back.
    const [gone] = first;
    await t.superuser.query(
      'delete from sink_event_receipts where sink_id = $1 and event_id = $2',
      [f.sink, gone],
    );
    const later = await record(f, 2);
    const statements: string[] = [];
    const observedSweep = () =>
      t.db.tenant(f.ws, async (tx) => {
        const spy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return (q: string | SQLWrapper) => {
                if (pageQuery(q)) statements.push(text(q));
                return target.execute(q);
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        return delivered(tx, await sweepSinkEvents(spy));
      });
    expect(await observedSweep()).toEqual([...later].sort());
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('from event_commits c');
    const moved = await watermark(f);
    expect(Number(moved.seq)).toBeGreaterThan(Number(set.seq));
    expect(String(moved.seq)).toBe(moved.head);
    // No new commit: leave both the event log and receipt history alone.
    statements.length = 0;
    expect(await observedSweep()).toEqual([]);
    expect(statements).toEqual([]);
    expect(await watermark(f)).toEqual(moved);
  });

  it('reads its own uncommitted events when the visible head is already swept', async () => {
    const f = await seed();
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    await t.db.tenant(f.ws, async (tx) => {
      const event = await tx.execute<{ id: string }>(sql`
        with m as (insert into members(id) values (gen_random_uuid()) returning id)
        insert into outbound_events(topic, payload)
        select 'member.updated', jsonb_build_object('member_id', id) from m returning id`);
      expect(await delivered(tx, await sweepSinkEvents(tx))).toEqual([event.rows[0]?.id]);
    });
    expect(await sweep(f)).toEqual([]);
  });

  it('never settles the open transaction even if its commit trigger has fired', async () => {
    const f = await seed();
    const later = await t.db.tenant(f.ws, async (tx) => {
      await tx.execute(sql`set constraints outbound_events_commit_order immediate`);
      const append = async () =>
        (
          await tx.execute<{ id: string }>(sql`
        with m as (insert into members(id) values (gen_random_uuid()) returning id)
        insert into outbound_events(topic, payload)
        select 'member.updated', jsonb_build_object('member_id', id) from m returning id`)
        ).rows[0]?.id;
      const first = await append();
      expect(await delivered(tx, await sweepSinkEvents(tx))).toEqual([first]);
      return append();
    });
    expect(await sweep(f)).toEqual([later]);
  });

  it('still delivers an event whose transaction commits after the watermark with an older created_at', async () => {
    const f = await seed();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let recorded!: () => void;
    const inserted = new Promise<void>((resolve) => {
      recorded = resolve;
    });
    // The late transaction records its event first and commits last.
    const late = t.db.tenant(f.ws, async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        with m as (insert into members(id) values (gen_random_uuid()) returning id)
        insert into outbound_events(topic, payload)
        select 'member.updated', jsonb_build_object('member_id', id) from m returning id`);
      recorded();
      await held;
      return rows.rows[0]?.id as string;
    });
    await inserted;
    const [early] = await record(f, 1);
    expect(await sweep(f)).toEqual([early]);
    const before = await watermark(f);
    expect(before.seq).not.toBeNull();

    release();
    const lateId = await late;
    const times = await t.db.tenant(f.ws, (tx) =>
      tx.execute<{ id: string; older: boolean; above: boolean }>(sql`
        select l.id, l.created_at < e.created_at as older, c.seq > ${String(before.seq)}::bigint as above
        from outbound_events l join event_commits c on c.id = l.commit_id, outbound_events e
        where l.id = ${lateId}::uuid and e.id = ${early}::uuid`),
    );
    // Exactly what a (created_at, id) cursor would have skipped for ever.
    expect(times.rows).toEqual([{ id: lateId, older: true, above: true }]);
    expect(await sweep(f)).toEqual([lateId]);
  });

  it('does not round a bigint watermark up past the next commit', async () => {
    const f = await seed();
    await record(f, 1);
    // Exercise bigint precision without moving the database-wide sequence.
    // Number(9007199254740995) rounds UP to the next commit's sequence.
    await t.superuser.query('update event_commits set seq = $1 where workspace_id = $2', [
      '9007199254740995',
      f.ws,
    ]);
    expect(await sweep(f)).toHaveLength(1);
    const [next] = await record(f, 1);
    await t.superuser.query(
      'update event_commits set seq = $1 where id = (select commit_id from outbound_events where id = $2)',
      ['9007199254740996', next],
    );
    expect(String((await watermark(f)).seq)).toBe('9007199254740995');
    expect(await sweep(f)).toEqual([next]);
    expect(String((await watermark(f)).seq)).toBe('9007199254740996');
  });

  it('keeps an old event committed just before the retention floor query reachable', async () => {
    const f = await seed();
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    let lateId: string | undefined;
    await t.db.tenant(f.ws, async (tx) => {
      const racing = new Proxy(tx, {
        get(target, key, receiver) {
          if (key === 'execute')
            return async (q: string | SQLWrapper) => {
              if (text(q).includes('select e.created_at from outbound_events e') && !lateId) {
                // After any literal commit list was read, but before the
                // floor's statement snapshot. It must stop the prune boundary.
                lateId = await t.db.tenant(f.ws, async (writer) => {
                  const rows = await writer.execute<{ id: string }>(sql`
                    with m as (insert into members(id) values (gen_random_uuid()) returning id)
                    insert into outbound_events(topic, payload, created_at)
                    select 'member.updated', jsonb_build_object('member_id', id), '2026-06-01T00:00:00Z' from m
                    returning id`);
                  return rows.rows[0]?.id;
                });
              }
              return target.execute(q);
            };
          return Reflect.get(target, key, receiver);
        },
      }) as TenantTx;
      await planSinkReceiptPrune(racing, { now: new Date('2026-09-27') });
      const [row] = await tx
        .select({ boundary: schema.sinks.receiptsPrunedThrough })
        .from(schema.sinks)
        .where(eq(schema.sinks.id, f.sink));
      expect(row?.boundary).toEqual(new Date('2026-06-01'));
    });
    expect(lateId).toBeDefined();
    expect(await sweep(f)).toEqual([lateId]);
  });

  it('drains a backlog larger than one commit window', async () => {
    const f = await seed();
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    const commits = SWEEP_COMMIT_WINDOW + 1;
    const ids: string[] = [];
    for (let n = 0; n < commits; n++) ids.push(...(await record(f, 1)));
    const pages: string[][] = [];
    for (;;) {
      const page = await sweep(f);
      if (page.length === 0) break;
      pages.push(page);
    }
    expect(pages.map((p) => p.length)).toEqual([500, 500, 1]);
    expect(pages.flat().sort()).toEqual(ids.sort());
    const w = await watermark(f);
    expect(String(w.seq)).toBe(w.head);
  }, 120_000);

  it('advances across settled commits and leaves a partially read commit open', async () => {
    const f = await seed();
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    // Three commits of four events, read three at a time.
    const commits = [await record(f, 4), await record(f, 4), await record(f, 4)];
    const seqs = await t.db.tenant(f.ws, async (tx) =>
      (
        await tx.execute<{ seq: string }>(sql`
          select c.seq::text as seq from event_commits c
          join outbound_events e on e.commit_id = c.id
          where e.id = any(${sql.param(commits.map((ids) => ids[0]))}::uuid[]) order by c.seq`)
      ).rows.map((r) => r.seq),
    );
    const statements: string[] = [];
    const page = () =>
      t.db.tenant(f.ws, async (tx) => {
        const spy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return (q: string | SQLWrapper) => {
                if (pageQuery(q)) statements.push(text(q));
                return target.execute(q);
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        return delivered(tx, await sweepSinkEvents(spy, { limit: 3 }));
      });
    const below = (seq: string | undefined) => String(BigInt(seq ?? '0') - 1n);
    // Commit order, and (created_at, id) inside a commit.
    expect(await page()).toEqual([...(commits[0] ?? [])].slice(0, 3).sort());
    expect(String((await watermark(f)).seq)).toBe(below(seqs[0]));
    const second = await page();
    expect(second).toHaveLength(3);
    // The last of the first commit, then the first two of the second.
    expect(String((await watermark(f)).seq)).toBe(below(seqs[1]));
    await page();
    expect(String((await watermark(f)).seq)).toBe(below(seqs[2]));
    // Full, so it cannot speak for its own last commit yet.
    expect(await page()).toHaveLength(3);
    expect(String((await watermark(f)).seq)).toBe(below(seqs[2]));
    expect(await page()).toEqual([]);
    const done = await watermark(f);
    expect(String(done.seq)).toBe(done.head);
    expect(statements.every((q) => q.includes('from event_commits c'))).toBe(true);
    // Every event once.
    const all = await t.db.tenant(f.ws, (tx) =>
      tx.execute<{ n: number }>(sql`
        select count(*)::int as n from sink_deliveries
        where event_id = any(${sql.param(commits.flat())}::uuid[])`),
    );
    expect(all.rows[0]?.n).toBe(12);
  });

  it('resumes inside a large commit where the previous page of the run stopped', async () => {
    const f = await seed();
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    const ids = await record(f, 10);
    const statements: string[] = [];
    let cursors: Awaited<ReturnType<typeof sweepSinkEventsPage>>['cursors'] | undefined;
    const got: string[] = [];
    for (;;) {
      const page = await t.db.tenant(f.ws, async (tx) => {
        const spy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return (q: string | SQLWrapper) => {
                if (pageQuery(q)) statements.push(text(q));
                return target.execute(q);
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        const read = await sweepSinkEventsPage(spy, { limit: 3, cursors });
        got.push(...(await delivered(tx, read.created)));
        return read;
      });
      cursors = page.cursors;
      if (!page.more) break;
    }
    expect(got.sort()).toEqual([...ids].sort());
    // Pages after the first skip the rows the run already settled.
    expect(statements[0]).not.toContain('(e.created_at, e.id) >=');
    expect(statements.slice(1, 4).every((q) => q.includes('(e.created_at, e.id) >='))).toBe(true);
    const done = await watermark(f);
    expect(String(done.seq)).toBe(done.head);
  });

  it('includes the lowest event key across commits with a hint or a cursorless restart', async () => {
    const f = await seed();
    await record(f, 2);
    const first = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx, { limit: 1 }));
    expect(first.cursors.has(f.sink)).toBe(true);
    // A one-candidate restart must exclude the stored cursor itself; otherwise
    // its receipt hides the event but the cursor never makes progress.
    const resumed = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx, { limit: 1 }));
    expect(resumed.created).toHaveLength(1);
    expect(resumed.cursors.get(f.sink)?.id).not.toBe(first.cursors.get(f.sink)?.id);
    // Cleanup topics remain eligible even if their creation predates the sink.
    const id = '00000000-0000-0000-0000-000000000000';
    await t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`insert into outbound_events(id, topic, created_at, payload)
        values (${id}::uuid, 'member.redacted', '-infinity', jsonb_build_object('member_id', gen_random_uuid()))`),
    );
    const consume = async (tx: TenantTx, restart: boolean) => {
      const next = await sweepSinkEventsPage(tx, restart ? {} : { cursors: resumed.cursors });
      expect(next.more).toBe(false);
      const receipts = await tx.execute(sql`select event_id from sink_event_receipts
        where sink_id = ${f.sink}::uuid and event_id = ${id}::uuid`);
      expect(receipts.rows).toEqual([{ event_id: id }]);
    };
    // Roll back the hinted read so the restart must reach the same minimum key
    // itself. Event IDs are globally unique, including across test workspaces.
    const rollback = new Error('rollback hinted cleanup');
    await expect(
      t.db.tenant(f.ws, async (tx) => {
        await consume(tx, false);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    await t.db.tenant(f.ws, (tx) => consume(tx, true));
  });

  it('restarts through a large receipted prefix and rolls back position with page decisions', async () => {
    const f = await seed();
    const prefix = 2_500;
    const tail = 7;
    const ids = await t.db.tenant(f.ws, async (tx) => {
      // Equal timestamps force UUID tie-breaking; the microseconds must survive
      // JSON storage and reload without passing through a JavaScript Date.
      const rows = await tx.execute<{ id: string }>(sql`
        with m as (insert into members(id)
          select gen_random_uuid() from generate_series(1, ${prefix + tail}) returning id)
        insert into outbound_events(topic, payload, created_at)
        select 'member.updated', jsonb_build_object('member_id', id),
          '2026-12-11 12:00:00.123456+00'::timestamptz from m returning id`);
      const ordered = rows.rows.map((r) => r.id).sort();
      await tx.execute(sql`insert into sink_event_receipts(sink_id, event_id)
        select ${f.sink}::uuid, unnest(${sql.param(ordered.slice(0, prefix))}::uuid[])`);
      return ordered;
    });
    const state = () =>
      t.db.tenant(f.ws, async (tx) => {
        const [row] = await tx
          .select({ position: schema.sinks.sweptPosition, seq: schema.sinks.sweptThroughSeq })
          .from(schema.sinks)
          .where(eq(schema.sinks.id, f.sink));
        const counts = await tx.execute<{ receipts: number; deliveries: number }>(sql`
        select (select count(*)::int from sink_event_receipts where sink_id = ${f.sink}::uuid) as receipts,
          (select count(*)::int from sink_deliveries where sink_id = ${f.sink}::uuid) as deliveries`);
        return { ...row, ...counts.rows[0] };
      });
    const statements: string[] = [];
    // Every invocation has a new tenant transaction and NO in-memory cursor.
    for (let n = 0; n < prefix / 500; n++) {
      const page = await t.db.tenant(f.ws, (tx) => {
        const spy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return (q: string | SQLWrapper) => {
                if (text(q).includes('with candidates as materialized')) statements.push(text(q));
                return target.execute(q);
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        return sweepSinkEventsPage(spy);
      });
      expect(page).toMatchObject({ created: [], more: true, fullSinkIds: [f.sink] });
      expect((await state()).position).toMatchObject({ id: ids[(n + 1) * 500 - 1] });
    }
    expect(statements[0]).not.toContain('(e.created_at, e.id) >=');
    expect(statements.slice(1).every((q) => q.includes('(e.created_at, e.id) >='))).toBe(true);
    const before = await state();
    expect(before.position?.createdAt).toContain('.123456');
    expect(before).toMatchObject({ receipts: prefix, deliveries: 0 });
    const rollback = new Error('rollback page');
    await expect(
      t.db.tenant(f.ws, async (tx) => {
        const page = await sweepSinkEventsPage(tx, { limit: 3 });
        expect(await delivered(tx, page.created)).toEqual(ids.slice(prefix, prefix + 3));
        const [inside] = await tx
          .select({ position: schema.sinks.sweptPosition })
          .from(schema.sinks)
          .where(eq(schema.sinks.id, f.sink));
        expect(inside?.position?.id).toBe(ids[prefix + 2]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await state()).toEqual(before);
    const got: string[] = [];
    for (let n = 0; n < 3; n++) {
      const page = await t.db.tenant(f.ws, async (tx) => {
        const read = await sweepSinkEventsPage(tx, { limit: 3 });
        got.push(...(await delivered(tx, read.created)));
        return read;
      });
      expect(page.more).toBe(n < 2);
    }
    expect(got).toEqual(ids.slice(prefix));
    expect(await state()).toMatchObject({
      position: null,
      receipts: prefix + tail,
      deliveries: tail,
    });
    expect(await sweep(f)).toEqual([]);
  });

  it('ignores a cursor recorded for another topic set', async () => {
    const f = await seed(['member.updated']);
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    // Put every creation before the updates, so a stale cursor would skip all four.
    const both = await t.db.tenant(f.ws, async (tx) => {
      const rows = await tx.execute<{ id: string; topic: string }>(sql`
        with m as (insert into members(id) select gen_random_uuid() from generate_series(1, 8) returning id),
        n as (select id, row_number() over () as k from m)
        insert into outbound_events(topic, payload, created_at)
        select case when k <= 4 then 'member.created' else 'member.updated' end,
          jsonb_build_object('member_id', id), now() + k * interval '1 microsecond'
        from n returning id, topic`);
      return rows.rows;
    });
    const first = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx, { limit: 2 }));
    expect(first.cursors.get(f.sink)).toBeDefined();
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ topics: ['member.updated', 'member.created'] })
        .where(eq(schema.sinks.id, f.sink)),
    );
    const got: string[] = [];
    let cursors = first.cursors;
    for (;;) {
      const page = await t.db.tenant(f.ws, async (tx) => {
        const read = await sweepSinkEventsPage(tx, { limit: 2, cursors });
        got.push(...(await delivered(tx, read.created)));
        return read;
      });
      cursors = page.cursors;
      if (!page.more) break;
    }
    // Every creation arrives, including those ordered before the old cursor.
    const created = both.filter((row) => row.topic === 'member.created').map((row) => row.id);
    expect(got.filter((id) => created.includes(id)).sort()).toEqual([...created].sort());
  });

  it('catches up a sink far behind its head a window of commits at a time', async () => {
    const f = await seed();
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    const start = (await watermark(f)).seq;
    // Receipted but never short-paged: the state the launch-gate cell was in.
    for (let n = 0; n < SWEEP_COMMIT_WINDOW + 5; n++) await record(f, 1);
    await t.superuser.query(
      `insert into sink_event_receipts(workspace_id, sink_id, event_id)
       select workspace_id, $1, id from outbound_events where workspace_id = $2
       on conflict do nothing`,
      [f.sink, f.ws],
    );
    const fresh = await record(f, 2);
    // An editor can temporarily prevent the cursor update. With a fully
    // receipted window, retrying it immediately would do the same work.
    await t.db.tenant(f.ws, async (editor) => {
      await editor.execute(sql`select id from sinks where id = ${f.sink}::uuid for no key update`);
      const blocked = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx));
      expect(blocked).toMatchObject({ created: [], more: false, fullSinkIds: [] });
    });
    expect((await watermark(f)).seq).toBe(start);
    const first = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx));
    expect(first.created).toEqual([]);
    // The window ended short of the head, so there is more to read now.
    expect(first.more).toBe(true);
    const moved = await watermark(f);
    expect(BigInt(moved.seq ?? '0')).toBeGreaterThan(BigInt(start ?? '0'));
    expect(BigInt(moved.seq ?? '0')).toBeLessThan(BigInt(moved.head ?? '0'));
    const second = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx));
    expect(second).toMatchObject({ created: [], more: true });
    const third = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx));
    expect(third.more).toBe(false);
    expect(third.created.map((row) => row.deliveryId)).toHaveLength(2);
    expect(await t.db.tenant(f.ws, (tx) => delivered(tx, third.created))).toEqual(
      [...fresh].sort(),
    );
    const done = await watermark(f);
    expect(String(done.seq)).toBe(done.head);
  }, 120_000);

  it('ignores a watermark recorded for another topic set', async () => {
    const f = await seed(['member.updated']);
    await record(f, 2);
    // Not subscribed yet: settled by the watermark, but never receipted.
    const created = await record(f, 2, 'member.created');
    expect(await sweep(f)).toHaveLength(2);
    const narrow = await watermark(f);
    expect(narrow.topics).toEqual(['activity.created', 'member.redacted', 'member.updated']);

    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ topics: ['member.updated', 'member.created'] })
        .where(eq(schema.sinks.id, f.sink)),
    );
    // The new subscription walks back past the old watermark, as before it.
    expect(await sweep(f)).toEqual([...created].sort());
    const wide = await watermark(f);
    expect(wide.topics).toEqual([
      'activity.created',
      'member.created',
      'member.redacted',
      'member.updated',
    ]);
    expect(String(wide.seq)).toBe(wide.head);
  });

  it('delivers what a switched-off sink missed once it is switched back on', async () => {
    const f = await seed();
    await record(f, 1);
    expect(await sweep(f)).toHaveLength(1);
    await t.db.tenant(f.ws, (tx) =>
      tx.update(schema.sinks).set({ enabled: false }).where(eq(schema.sinks.id, f.sink)),
    );
    const missed = await record(f, 3);
    // Off: only cleanup is read, and that is the set the watermark now names.
    expect(await sweep(f)).toEqual([]);
    expect((await watermark(f)).topics).toEqual(['member.redacted']);
    await t.db.tenant(f.ws, (tx) =>
      tx.update(schema.sinks).set({ enabled: true }).where(eq(schema.sinks.id, f.sink)),
    );
    expect(await sweep(f)).toEqual([...missed].sort());
  });

  it('keeps the retention floor and the sweep in step across a prune', async () => {
    const f = await seed();
    // Old enough to prune, then settled and watermarked.
    await t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`
        with m as (insert into members(id) select gen_random_uuid() from generate_series(1, 4) returning id)
        insert into outbound_events(topic, payload, created_at)
        select 'member.updated', jsonb_build_object('member_id', id), '2026-06-01' from m`),
    );
    await t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`
        insert into sink_event_receipts(sink_id, event_id, created_at)
        select ${f.sink}::uuid, id, '2026-06-02' from outbound_events`),
    );
    expect(await sweep(f)).toEqual([]);
    const settled = await watermark(f);
    expect(settled.seq).not.toBeNull();
    const now = new Date('2026-09-27');
    const plan = async (clear: boolean) => {
      const rollback = new Error('rollback');
      let out: { ids: string[]; boundary: Date | null } | undefined;
      await t.db
        .tenant(f.ws, async (tx) => {
          if (clear)
            await tx
              .update(schema.sinks)
              .set({ sweptThroughSeq: null, sweptTopics: null })
              .where(eq(schema.sinks.id, f.sink));
          const ids = await planSinkReceiptPrune(tx, { now });
          const [row] = await tx
            .select({ boundary: schema.sinks.receiptsPrunedThrough })
            .from(schema.sinks)
            .where(eq(schema.sinks.id, f.sink));
          out = { ids: ids.sort(), boundary: row?.boundary ?? null };
          throw rollback;
        })
        .catch((error) => {
          if (error !== rollback) throw error;
        });
      return out;
    };
    // The watermark changes how much the floor reads, not what it finds.
    expect(await plan(false)).toEqual(await plan(true));
    const ids = await t.db.tenant(f.ws, (tx) => planSinkReceiptPrune(tx, { now }));
    expect(ids).toHaveLength(4);
    expect(await t.db.sweeper((tx) => deleteSinkReceipts(tx, f.ws, ids))).toBe(4);
    // Pruned receipts hand nothing back; a new event still arrives.
    const fresh = await record(f, 1);
    expect(await sweep(f)).toEqual(fresh);
  });

  it.skipIf(!benchmark)(
    'reads a caught-up sink in work proportional to what is new (A/B)',
    async () => {
      const size = Number(process.env.SINK_WATERMARK_EVENTS ?? 200_000);
      const f = await seed();
      // Half as one import commit, half as a hundred ordinary ones: the
      // import dominates `commit_id`'s statistics, which is the hard case.
      const recordReceipted = (count: number) =>
        t.db.tenant(f.ws, async (tx) => {
          // Seeding fires the publication and commit triggers for every row.
          // Give only the fixture extra time; the measured sweeps keep the normal timeout.
          await tx.execute(sql`set local statement_timeout = '120s'`);
          for (let left = count; left > 0; left -= 1000) {
            const ids = await insertEvents(tx, Math.min(left, 1000));
            await tx.execute(sql`insert into sink_event_receipts(sink_id, event_id)
              select ${f.sink}::uuid, unnest(${sql.param(ids)}::uuid[])`);
          }
        });
      await recordReceipted(size / 2);
      for (let n = 0; n < 100; n++) await recordReceipted(size / 200);
      // Empty delivery pages still need draining: candidates, not eligible
      // events, determine whether the durable scan has finished.
      for (;;) {
        const page = await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx));
        expect(page.created).toEqual([]);
        if (!page.more) break;
      }
      // Settle the watermark, then commit a handful of new events.
      await record(f, 5);
      await t.superuser.query('vacuum analyze outbound_events, sink_event_receipts, event_commits');
      type Explained = {
        'QUERY PLAN': { Plan: Record<string, unknown>; 'Execution Time': number }[];
      };
      const measure = async (watermarked: boolean, nestloop: boolean) => {
        const rollback = new Error('rollback');
        const totals = { ms: 0, sharedHit: 0, sharedRead: 0, rows: 0 };
        const plans: Record<string, unknown>[] = [];
        await t.db
          .tenant(f.ws, async (tx) => {
            if (!nestloop) await tx.execute(sql`set local enable_nestloop = off`);
            if (!watermarked)
              await tx
                .update(schema.sinks)
                .set({ sweptThroughSeq: null, sweptTopics: null })
                .where(eq(schema.sinks.id, f.sink));
            const proxy = new Proxy(tx, {
              get(target, key, receiver) {
                if (key === 'execute')
                  return async (q: string | SQLWrapper) => {
                    if (pageQuery(q) && typeof q !== 'string') {
                      const plan = await target.execute<Explained>(
                        sql`explain (analyze, buffers, format json) ${q.getSQL()}`,
                      );
                      const top = plan.rows[0]?.['QUERY PLAN'][0];
                      if (!top) throw Error('missing plan');
                      plans.push(top.Plan);
                      totals.ms += top['Execution Time'];
                      totals.sharedHit += top.Plan['Shared Hit Blocks'] as number;
                      totals.sharedRead += top.Plan['Shared Read Blocks'] as number;
                      totals.rows += top.Plan['Actual Rows'] as number;
                    }
                    return target.execute(q);
                  };
                return Reflect.get(target, key, receiver);
              },
            }) as TenantTx;
            await sweepSinkEvents(proxy);
            throw rollback;
          })
          .catch((error) => {
            if (error !== rollback) throw error;
          });
        if (plans.length === 0) throw Error('no page measured');
        return { ...totals, plan: JSON.stringify(plans) };
      };
      const runs = [];
      for (const nestloop of [true, false])
        for (const watermarked of [false, true])
          runs.push({ nestloop, watermarked, ...(await measure(watermarked, nestloop)) });
      writeFileSync(join(tmpdir(), 'ocmgr-sink-watermark-ab.json'), JSON.stringify(runs));
      for (const run of runs) expect(run.rows).toBe(run.watermarked ? 5 : 500);
      const blocks = (r: { sharedHit: number; sharedRead: number }) => r.sharedHit + r.sharedRead;
      for (const nestloop of [true, false]) {
        const [before, after] = runs.filter((r) => r.nestloop === nestloop);
        if (!before || !after) throw Error('missing run');
        // The event side is a seek on the new commits either way.
        expect(after.plan).toMatch(/outbound_events_commit_(created_)?idx/);
        // Include both the legacy and committed reads on an unwatermarked page.
        expect(blocks(after)).toBeLessThan(blocks(before) / (nestloop ? 20 : 2));
      }
    },
    600_000,
  );

  it.skipIf(!benchmark)(
    'bounds first, deep resumed and cursorless restart pages in a large commit',
    async () => {
      const f = await seed();
      const size = 20_000;
      const prefix = 15_000;
      const limit = 500;
      await t.db.tenant(f.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '120s'`);
        await insertEvents(tx, size);
      });
      await t.superuser.query('vacuum analyze outbound_events, sink_event_receipts, event_commits');
      type Node = Record<string, unknown> & { Plans?: Node[] };
      const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
      const work = (node: Node) =>
        (Number(node['Actual Rows'] ?? 0) +
          Number(node['Rows Removed by Filter'] ?? 0) +
          Number(node['Rows Removed by Index Recheck'] ?? 0)) *
        Number(node['Actual Loops'] ?? 0);
      const plans: { scenario: string; plan: Node }[] = [];
      let cursors: Awaited<ReturnType<typeof sweepSinkEventsPage>>['cursors'] | undefined;
      const page = (scenario?: string, restart = false) =>
        t.db.tenant(f.ws, async (tx) => {
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'execute')
                return async (q: string | SQLWrapper) => {
                  if (
                    scenario &&
                    text(q).includes('with candidates as materialized') &&
                    typeof q !== 'string'
                  ) {
                    const explained = await target.execute<{ 'QUERY PLAN': { Plan: Node }[] }>(
                      sql`explain (analyze, buffers, format json) ${q.getSQL()}`,
                    );
                    const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
                    if (!plan) throw Error('missing plan');
                    plans.push({ scenario, plan });
                  }
                  return target.execute(q);
                };
              return Reflect.get(target, key, receiver);
            },
          }) as TenantTx;
          return sweepSinkEventsPage(proxy, { limit, ...(restart ? {} : { cursors }) });
        });
      // Measure page zero, before any cursor or receipts exist.
      const first = await page('first');
      expect(first.created).toHaveLength(limit);
      cursors = first.cursors;
      // Model an older worker that receipted a large prefix without durable
      // in-commit progress. The new worker must cross it in bounded pages.
      await t.db.tenant(f.ws, (tx) =>
        tx.execute(sql`
        insert into sink_event_receipts(sink_id, event_id)
        select ${f.sink}::uuid, id from outbound_events
        order by created_at, id limit ${prefix} on conflict do nothing`),
      );
      await t.superuser.query('vacuum analyze sink_event_receipts');
      for (let n = 1; n < prefix / limit; n++) {
        const read = await page();
        expect(read).toMatchObject({ created: [], more: true });
        cursors = read.cursors;
      }
      const deep = await page('deep');
      expect(deep.created).toHaveLength(limit);
      // Drop all run-local cursor state: the tuple must come from the sink row.
      cursors = undefined;
      expect((await page('restart', true)).created).toHaveLength(limit);
      // Upgrade/recovery without a stored position must also be bounded,
      // even though its first page contains nothing but old receipts.
      await t.db.tenant(f.ws, (tx) =>
        tx.update(schema.sinks).set({ sweptPosition: null }).where(eq(schema.sinks.id, f.sink)),
      );
      expect(await page('restart-without-position', true)).toMatchObject({
        created: [],
        more: true,
      });
      expect(plans.map((p) => p.scenario)).toEqual([
        'first',
        'deep',
        'restart',
        'restart-without-position',
      ]);
      writeFileSync(join(tmpdir(), 'ocmgr-sink-candidate-pages.json'), JSON.stringify(plans));
      for (const { scenario, plan } of plans) {
        const all = nodes(plan);
        const scans = all.filter((n) => n['Relation Name'] === 'outbound_events');
        expect(scans, scenario).toHaveLength(1);
        const scan = scans[0];
        if (!scan) throw Error('missing candidate scan');
        expect(scan['Index Name'], scenario).toBe('outbound_events_commit_created_idx');
        const cond = String(scan['Index Cond']);
        expect(cond, scenario).toMatch(/workspace_id =/);
        expect(cond, scenario).toMatch(/commit_id = c.id/);
        if (scenario === 'first' || scenario === 'restart-without-position')
          expect(cond).not.toMatch(/ROW\(created_at, id\) >=/);
        else expect(cond, scenario).toMatch(/ROW\(created_at, id\) >= ROW\(/);
        // PostgreSQL reports per-loop averages. Include filtered/rechecked rows
        // and multiply by loops so repeated prefix probes cannot hide here.
        // An inclusive seek may inspect the cursor once, then excludes its ID.
        const resumed = scenario === 'deep' || scenario === 'restart';
        expect(Number(scan['Rows Removed by Filter'] ?? 0), scenario).toBeLessThan(100);
        expect(work(scan), scenario).toBeLessThanOrEqual(limit + (resumed ? 1 : 0));
        expect(Number(scan['Actual Rows']) * Number(scan['Actual Loops']), scenario).toBe(limit);
        const probes = all.filter((n) => n['Relation Name'] === 'sink_event_receipts');
        expect(probes, scenario).toHaveLength(1);
        expect(Number(probes[0]?.['Actual Loops']), scenario).toBeGreaterThan(0);
        expect(
          probes.reduce((n, p) => n + Number(p['Actual Loops']), 0),
          scenario,
        ).toBeLessThanOrEqual(limit);
        expect(
          probes.reduce((n, p) => n + work(p), 0),
          scenario,
        ).toBeLessThanOrEqual(limit);
        expect(String(probes[0]?.['Index Cond']), scenario).toMatch(/sink_id =/);
        expect(String(probes[0]?.['Index Cond']), scenario).toMatch(/event_id = e(?:_\d+)?\.id/);
        // Sorts above the candidate LIMIT may sort this page; none may consume
        // the whole commit/suffix. Inspect input rows, not top-N output rows.
        for (const sort of all.filter((n) => String(n['Node Type']).includes('Sort'))) {
          for (const input of sort.Plans ?? [])
            expect(work(input), scenario).toBeLessThanOrEqual(limit);
        }
        const blocks =
          Number(plan['Shared Hit Blocks'] ?? 0) + Number(plan['Shared Read Blocks'] ?? 0);
        expect(blocks, scenario).toBeLessThan(limit * 20);
        expect(
          Number(plan['Temp Read Blocks'] ?? 0) + Number(plan['Temp Written Blocks'] ?? 0),
        ).toBe(0);
      }
    },
    300_000,
  );

  it.skipIf(!benchmark)(
    'seeks inside a large commit to where the previous page of the run stopped',
    async () => {
      const f = await seed();
      // One import commit far larger than a page, between ordinary ones.
      for (let n = 0; n < 20; n++) await record(f, 5);
      await t.db.tenant(f.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '120s'`);
        await insertEvents(tx, 20_000);
      });
      for (let n = 0; n < 20; n++) await record(f, 5);
      await t.superuser.query('vacuum analyze outbound_events, sink_event_receipts, event_commits');
      type Node = Record<string, unknown> & { Plans?: Node[] };
      const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
      let cursors: Awaited<ReturnType<typeof sweepSinkEventsPage>>['cursors'] | undefined;
      const seeks: Node[] = [];
      for (let page = 0; page < 12; page++) {
        const read = await t.db.tenant(f.ws, async (tx) => {
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'execute')
                return async (q: string | SQLWrapper) => {
                  if (page >= 4 && pageQuery(q) && typeof q !== 'string') {
                    const plan = await target.execute<{
                      'QUERY PLAN': { Plan: Node }[];
                    }>(sql`explain (analyze, format json) ${q.getSQL()}`);
                    const top = plan.rows[0]?.['QUERY PLAN'][0];
                    if (!top) throw Error('missing plan');
                    seeks.push(
                      ...nodes(top.Plan).filter(
                        // CTE scopes can suffix the candidate alias. Include
                        // every candidate scan, even one that missed the index.
                        (n) =>
                          n['Relation Name'] === 'outbound_events' &&
                          /^e(?:_\d+)?$/.test(String(n.Alias)),
                      ),
                    );
                  }
                  return target.execute(q);
                };
              return Reflect.get(target, key, receiver);
            },
          }) as TenantTx;
          return sweepSinkEventsPage(proxy, { limit: 500, cursors });
        });
        expect(read.created).toHaveLength(500);
        cursors = read.cursors;
      }
      expect(seeks.length).toBeGreaterThan(0);
      for (const seek of seeks) {
        // The cursor is a bound on the index, so a page deep inside the
        // commit reads its own rows, not every row of the commit before them.
        expect(seek['Index Name']).toBe('outbound_events_commit_created_idx');
        expect(seek['Index Cond']).toMatch(/ROW\(created_at, id\) >=/);
        expect(Number(seek['Rows Removed by Filter'] ?? 0)).toBeLessThan(100);
      }
    },
    300_000,
  );
});
