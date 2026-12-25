/**
 * Polling `GET /v1/events` must not skip a late-recorded event.
 *
 * `occurred_at` is the change's own time: an activity's is its source's
 * timestamp, and a merge's is read before its transaction commits. A poller
 * that remembers the newest `occurredAt` it has seen and passes it as `since`
 * would skip every event recorded after its poll with an older `occurredAt` —
 * a Slack message from 12:00 ingested at 12:30 — and every event a long
 * transaction commits after a younger one.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { listEvents, recordEvent, recordEvents } from '../src/index.js';
import { seedDeliveryWorkspace } from './workspace.js';

const merged = (memberId: string, loser: string) => ({
  member_id: memberId,
  merged_member_ids: [loser],
  method: 'review',
});
const M = (n: number) => `018f0000-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;

describe.skipIf(databaseUrl() === null)('polling the event log', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedDeliveryWorkspace(t);
  });
  afterAll(async () => {
    await t?.close();
  });

  const record = (n: number, occurredAt: Date) =>
    t.db.tenant(ws, (tx) =>
      recordEvent(tx, { topic: 'member.merged', data: merged(M(n), M(n + 50)), occurredAt }),
    );

  /** The documented poller: remember the last position, read everything after it. */
  function documentedPoller() {
    let after = '0';
    return async () => {
      const seen: string[] = [];
      for (;;) {
        const page = await t.db.tenant(ws, (tx) => listEvents(tx, { limit: 2, after }));
        for (const e of page.events) seen.push(e.id);
        after = page.events.at(-1)?.position ?? after;
        if (page.nextCursor === undefined) return seen;
        expect(page.nextCursor).toBe(after);
      }
    };
  }

  it('returns a late-recorded event and a late-committed one on the next poll, exactly once', async () => {
    const poll = documentedPoller();
    const first = await record(1, new Date('2026-09-01T12:14:00Z'));
    expect(await poll()).toEqual([first.id]);

    // Recorded after that poll, but it happened earlier: a 12:00 message read at 12:30.
    const late = await record(2, new Date('2026-09-01T12:00:00Z'));
    // And a long transaction: it records first and commits last.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let recorded!: () => void;
    const started = new Promise<void>((resolve) => {
      recorded = resolve;
    });
    const long = t.db.tenant(ws, async (tx) => {
      const event = await recordEvent(tx, {
        topic: 'member.merged',
        data: merged(M(3), M(53)),
        occurredAt: new Date('2026-09-01T12:20:00Z'),
      });
      recorded();
      await held;
      return event;
    });
    await started;
    const young = await record(4, new Date('2026-09-01T12:25:00Z'));
    const second = await poll();
    release();
    const committedLate = await long;
    const third = await poll();
    const all = [...second, ...third];
    expect(all.filter((id) => id === late.id)).toHaveLength(1);
    expect(all.filter((id) => id === young.id)).toHaveLength(1);
    expect(all.filter((id) => id === committedLate.id)).toHaveLength(1);
    expect(all).not.toContain(first.id);
    expect(await poll()).toEqual([]);
  });

  /*
   * The commit-token trigger checks only writes that name commit_id, avoiding
   * a redundant check on every publish mark and erasure.
   */
  it('checks the commit only when an update names it, and still refuses moving it', async () => {
    const { rows } = await t.superuser.query<{ def: string }>(
      `select pg_get_triggerdef(oid) as def from pg_trigger
       where tgname = 'outbound_events_commit_token'`,
    );
    expect(rows[0]?.def).toMatch(/BEFORE INSERT OR UPDATE OF commit_id ON/);
    const event = await record(9, new Date('2026-09-01T13:00:00Z'));
    const moved = await t.db
      .tenant(ws, (tx) =>
        tx.execute(
          sql`update outbound_events set commit_id = gen_random_uuid() where id = ${event.id}`,
        ),
      )
      .catch((err: { cause?: { message?: string } }) => err.cause?.message);
    expect(moved).toMatch(/does not move/);
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update outbound_publications set last_error = 'x' where id = ${event.id}`),
    );
  });

  /*
   * Concurrent writers, multi-event commits, aborts, and a poller with a small
   * page that often rests inside a commit: every committed event exactly once.
   */
  it('hands a looping poller every committed event exactly once under concurrent writers', async () => {
    const w = await seedDeliveryWorkspace(t);
    const committed = new Set<string>();
    let writing = true;
    const writer = async (n: number) => {
      for (let i = 0; i < 12; i++) {
        const size = 1 + ((n + i) % 4);
        const abort = (n + i) % 5 === 0;
        const ids = await t.db
          .tenant(w, async (tx) => {
            const out: string[] = [];
            for (let k = 0; k < size; k++)
              out.push(
                (
                  await recordEvent(tx, {
                    topic: 'member.merged',
                    data: merged(M(n), M(n + 50)),
                    occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, (i * 7 + k * 13 + n) % 60)),
                  })
                ).id,
              );
            await new Promise((r) => setTimeout(r, (n * 3 + i) % 15));
            if (abort) throw new Error('abort');
            return out;
          })
          .catch(() => [] as string[]);
        for (const id of ids) committed.add(id);
      }
    };
    const seen: string[] = [];
    let after = '0';
    const drain = async () => {
      for (;;) {
        const page = await t.db.tenant(w, (tx) => listEvents(tx, { limit: 3, after }));
        for (const e of page.events) seen.push(e.id);
        after = page.events.at(-1)?.position ?? after;
        if (page.nextCursor === undefined) return;
      }
    };
    const poller = (async () => {
      while (writing) {
        await drain();
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    await Promise.all(Array.from({ length: 8 }, (_, n) => writer(n + 1)));
    writing = false;
    await poller;
    await drain();
    expect(seen.length).toBe(new Set(seen).size);
    expect(new Set(seen)).toEqual(committed);
  });

  it('returns one transaction’s events at the same instant in the order they were recorded', async () => {
    const poll = documentedPoller();
    await poll();
    const at = new Date('2026-09-01T12:00:00Z');
    const move = (topic: string, n: number) => ({
      topic,
      occurredAt: at,
      data: { segment_id: M(90), segment_name: 'Champions', member_id: M(n), kind: 'filter' },
    });
    // Everybody enters and leaves in one recompute, as when a company they
    // belong to is replaced: a poller that reads the departure first keeps them.
    const recorded = await t.db.tenant(ws, async (tx) => {
      const ids: string[] = [];
      for (let n = 10; n < 18; n++) {
        ids.push((await recordEvent(tx, move('segment.member_entered', n))).id);
        const [left, back] = await recordEvents(tx, [
          move('segment.member_left', n),
          move('segment.member_entered', n),
        ]);
        ids.push(left?.id ?? '', back?.id ?? '');
      }
      return ids;
    });
    expect(await poll()).toEqual(recorded);
  });
});
