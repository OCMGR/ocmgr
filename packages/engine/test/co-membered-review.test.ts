/**
 * `match` closes review items whose two accounts already share a member,
 * even when the workspace is newer than the statistics.
 *
 * A workspace created after the last ANALYZE is estimated at one row by every
 * RLS-filtered scan, because its id is in no most-common-values list and that
 * list already accounts for every recorded row. An `exists` over a join can
 * be flattened into a semi-join and planned as a nested loop over every
 * identity in the workspace, twice per item. This suite builds that state —
 * a workspace absent from the statistics, with autovacuum switched off so
 * nothing can analyse it halfway through — and bounds each statement at 2 s.
 *
 * It also pins what the statement closes: `open` and `skipped` items whose
 * two identities have the same member, in this workspace only; never an item
 * somebody decided, never a pair in different members, and — with an id list
 * rather than `'all'` — only items that touch one of the listed identities,
 * across more than one 500-id chunk.
 */
import { schema } from '@ocmgr/db';
import { inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { matchIdentities } from '../src/index.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

type Status = (typeof schema.REVIEW_STATUSES)[number];

interface Seeded {
  /** Items whose two identities were merged into one member, by status. */
  merged: { id: string; a: string; b: string; status: Status }[];
  /** Open items whose two identities are still two members. */
  apart: { id: string; a: string; b: string }[];
}

const TABLES = ['members', 'identities', 'review_items'] as const;

/**
 * `pairs` merged pairs and `apart` unmerged ones, all written in bulk. Every
 * seventh merged item is `skipped` and every eleventh one was decided by a
 * person (`accepted`, then `rejected` and `stale` in turn), so the status
 * filter is exercised on the same rows as the membership one.
 */
async function seed(t: TestDatabase, ws: string, pairs: number, apart: number): Promise<Seeded> {
  return t.db.tenant(ws, async (tx) => {
    const connectionId = await seedConnection(tx);
    const n = 2 * (pairs + apart);
    const members = (
      await tx.execute<{ id: string }>(
        sql`insert into members (created_at) select now() from generate_series(1, ${n}) returning id`,
      )
    ).rows.map((r) => r.id);
    const ids: string[] = [];
    const memberOf = new Map<string, string>();
    for (let from = 0; from < n; from += 500) {
      const rows = await tx
        .insert(schema.identities)
        .values(
          members.slice(from, from + 500).map((memberId, k) => ({
            connectionId,
            sourceKind: 'github' as const,
            externalId: `x${from + k}`,
            memberId,
            lastSeen: new Date(Date.UTC(2026, 0, 1 + ((from + k) % 200))),
          })),
        )
        .returning({ id: schema.identities.id, memberId: schema.identities.memberId });
      for (const r of rows) {
        ids.push(r.id);
        memberOf.set(r.id, r.memberId);
      }
    }
    const decided: Status[] = ['accepted', 'rejected', 'stale'];
    const statusOf = (i: number): Status =>
      i % 11 === 0 ? (decided[(i / 11) % 3] as Status) : i % 7 === 0 ? 'skipped' : 'open';
    const items = Array.from({ length: pairs + apart }, (_, i) => {
      const [a, b] = [ids[2 * i] as string, ids[2 * i + 1] as string].sort();
      return { a: a as string, b: b as string, status: i < pairs ? statusOf(i) : 'open' };
    });
    const created: { id: string; a: string; b: string }[] = [];
    for (let from = 0; from < items.length; from += 500) {
      const rows = await tx
        .insert(schema.reviewItems)
        .values(
          items.slice(from, from + 500).map((it) => ({
            aIdentityId: it.a,
            bIdentityId: it.b,
            score: 0.6,
            logit: 0.4,
            breakdown: {},
            status: it.status,
          })),
        )
        .returning({
          id: schema.reviewItems.id,
          a: schema.reviewItems.aIdentityId,
          b: schema.reviewItems.bIdentityId,
        });
      created.push(...rows);
    }
    // The merge, as a cache write: every merged pair's b joins a's member.
    // One statement, so the members.last_seen trigger sees all of it at once
    // under the same stale statistics.
    const merged = created.slice(0, pairs);
    await tx.execute(sql`
      update identities i set member_id = v.member_id::uuid
      from (values ${sql.join(
        merged.map((m) => sql`(${m.b}, ${memberOf.get(m.a)})`),
        sql`, `,
      )}) v(id, member_id)
      where i.workspace_id = ${ws}::uuid and i.id = v.id::uuid`);
    return {
      merged: merged.map((m, i) => ({ ...m, status: items[i]?.status as Status })),
      apart: created.slice(pairs),
    };
  });
}

async function statuses(t: TestDatabase, ws: string): Promise<Map<string, Status>> {
  const rows = await t.db.tenant(ws, (tx) =>
    tx
      .select({ id: schema.reviewItems.id, status: schema.reviewItems.status })
      .from(schema.reviewItems),
  );
  return new Map(rows.map((r) => [r.id, r.status]));
}

describe.skipIf(databaseUrl() === null)('closing co-membered review items', () => {
  let t: TestDatabase;
  let other: string;
  let otherSeeded: Seeded;

  beforeAll(async () => {
    t = await freshDatabase();
    // Nothing may analyse these tables behind the test's back: the state under
    // test is "the statistics predate this workspace", and an autoanalyze
    // halfway through would quietly turn it into the easy case.
    for (const table of TABLES) {
      await t.superuser.query(`alter table ${table} set (autovacuum_enabled = false)`);
    }
    // A workspace that exists when the statistics are taken, so the MCV list
    // accounts for every row and a later workspace's id matches none of it.
    other = await seedWorkspace(t.system);
    otherSeeded = await seed(t, other, 40, 10);
    await t.superuser.query('analyze');
  });
  afterAll(async () => {
    await t?.close();
  });

  /** Every statement of the pass must finish within 2 s for the 700-item seed. */
  const match = (ws: string, scope: readonly string[] | 'all') =>
    t.db.tenant(ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout = '2s'`);
      return matchIdentities(tx, scope);
    });

  it('closes exactly the open and skipped co-membered items, by id list and then all', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await seed(t, ws, 700, 60);
    const estimate = await t.db.tenant(ws, async (tx) => {
      const plan = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain select 1 from identities where workspace_id = ${ws}::uuid`,
      );
      return plan.rows[0]?.['QUERY PLAN'] ?? '';
    });
    // The premise: the planner has not heard of this workspace.
    expect(estimate).toMatch(/rows=1 /);

    const closable = (m: Seeded['merged'][number]) => m.status === 'open' || m.status === 'skipped';
    const before = await statuses(t, ws);

    // An id list over the first 600 pairs: 1,200 identities, three chunks.
    const first = seeded.merged.slice(0, 600);
    const scope = first.flatMap((m) => [m.a, m.b]);
    const scoped = await match(ws, scope);
    let after = await statuses(t, ws);
    const expectScoped = first.filter(closable);
    expect(scoped.review.linked).toBe(expectScoped.length);
    for (const m of seeded.merged) {
      expect(after.get(m.id), m.status).toBe(
        first.includes(m) && closable(m) ? 'linked' : m.status,
      );
    }
    for (const m of seeded.apart) expect(after.get(m.id)).toBe('open');

    const all = await match(ws, 'all');
    after = await statuses(t, ws);
    expect(all.review.linked).toBe(seeded.merged.slice(600).filter(closable).length);
    for (const m of seeded.merged) {
      expect(after.get(m.id)).toBe(closable(m) ? 'linked' : before.get(m.id));
    }
    for (const m of seeded.apart) expect(after.get(m.id)).toBe('open');

    // The workspace analysed earlier was never touched.
    const untouched = await statuses(t, other);
    for (const m of otherSeeded.merged) expect(untouched.get(m.id)).toBe(m.status);
    for (const m of otherSeeded.apart) expect(untouched.get(m.id)).toBe('open');
  }, 120_000);

  it('leaves a pair alone once it is split again', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await seed(t, ws, 3, 0);
    const [m] = seeded.merged.filter((x) => x.status === 'open');
    if (m === undefined) throw new Error('no open merged item');
    await t.db.tenant(ws, async (tx) => {
      const [fresh] = (
        await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
      ).rows;
      await tx
        .update(schema.identities)
        .set({ memberId: fresh?.id as string })
        .where(inArray(schema.identities.id, [m.b]));
    });
    await match(ws, 'all');
    expect((await statuses(t, ws)).get(m.id)).toBe('open');
  });
});
