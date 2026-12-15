import type { FetchOptions, Job, PgBoss } from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';
import {
  BackfillMaxShare,
  backfillHeadsSql,
  backfillShare,
  createBackfillFairShare,
} from '../src/backfill-fair-share.js';

type Head = { id: string; workspace: string; connection: string };

/** `ready` and `running` are what the heads query reports; claims move a head into running. */
function fixture(options: { slots?: number; global?: number; maximum?: number } = {}) {
  let time = 0;
  const ready: Head[] = [];
  const running: Head[] = [];
  const lost = new Set<string>();
  const executeSql = vi.fn(async (_text: string, _values?: unknown[]) => ({
    rows: [
      {
        heads: ready.filter((head) => !running.some((r) => r.connection === head.connection)),
        running: running.map(({ workspace, connection }) => ({ workspace, connection })),
      },
    ],
  }));
  const fetch = vi.fn(async (_name: string, fetchOptions: FetchOptions) => {
    const id = fetchOptions.jobIds?.[0];
    const head = ready.find((candidate) => candidate.id === id);
    if (!head || lost.has(head.id)) return [];
    ready.splice(ready.indexOf(head), 1);
    running.push(head);
    return [{ id: head.id, data: { workspaceId: head.workspace } }] as Job<unknown>[];
  });
  const client = {
    query: (text: string, values?: unknown[]) => {
      if (text.startsWith('WITH running')) return executeSql(text, values);
      return { rows: [{ acquired: true }] };
    },
    release: vi.fn(),
  };
  const boss = {
    getDb: () => ({
      executeSql: async () => ({ rows: ready }),
      pool: { connect: async () => client },
    }),
    fetch,
  } as unknown as PgBoss;
  const fair = createBackfillFairShare(boss, 'custom_boss', 'ingest.backfill_page', {
    slots: options.slots ?? 4,
    ...(options.global === undefined ? {} : { global: options.global }),
    maximum: options.maximum ?? 0,
    now: () => time,
  });
  let pages = 0;
  /** A connection's next page, queued behind whatever is already waiting. */
  const queue = (workspace: string, connection: string) => {
    const head = { id: `${connection}-${++pages}`, workspace, connection };
    ready.push(head);
    return head;
  };
  const take = async () => {
    const [row] = await fair.fetch({ groupConcurrency: 4 });
    return row ? running.find((head) => head.id === row.id) : undefined;
  };
  const finish = (head: Head | undefined, seconds: number) => {
    if (!head) throw new Error('nothing was claimed');
    time += seconds * 1000;
    running.splice(running.indexOf(head), 1);
    fair.release(head.id);
  };
  const advance = (seconds: number) => {
    time += seconds * 1000;
  };
  return { fair, ready, running, lost, executeSql, fetch, queue, take, finish, client, advance };
}

describe('backfill page selection before the claim', () => {
  it('returns the native claim identity unchanged and charges renewed pages past heartbeat expiry', async () => {
    const f = fixture({ global: 2 });
    const originalFetch = f.fetch.getMockImplementation();
    if (!originalFetch) throw new Error('missing fetch');
    let nativeRow: Job<unknown> | undefined;
    f.fetch.mockImplementation(async (name, options) => {
      const rows = await originalFetch(name, options);
      nativeRow = rows[0];
      if (nativeRow)
        Object.assign(nativeRow, {
          retryCount: 3,
          attemptStartedOn: '2026-12-15 12:00:00.000123+00',
          heartbeatSeconds: 10,
          expireInSeconds: 900,
        });
      return rows;
    });
    f.queue('slow', 'slow-1');
    f.queue('other', 'other-1');
    const [row] = await f.fair.fetch({ includeMetadata: true });
    expect(row).toBe(nativeRow);
    expect(row).toMatchObject({ retryCount: 3, attemptStartedOn: '2026-12-15 12:00:00.000123+00' });
    expect(f.fetch.mock.calls[0]?.[1].includeMetadata).toBe(true);
    const other = await f.take();
    f.finish(other, 15);
    // A healthy page has renewed twice. Its time keeps accumulating beyond
    // the 10s heartbeat window, up to the unchanged native 900s hard timeout.
    f.advance(15);
    f.queue('slow', 'slow-2');
    f.queue('other', 'other-2');
    expect((await f.take())?.workspace).toBe('other');
  });

  it.each([
    [1, 4],
    [2, 2],
    [3, 2],
    [4, 1],
    [20, 1],
  ])('%i workspaces may each hold at most %i of four slots', (workspaces, share) => {
    expect(backfillShare(4, workspaces)).toBe(share);
  });
  it('a configured ceiling lowers only the contended share', () => {
    expect(backfillShare(4, 1, 1)).toBe(4);
    expect(backfillShare(4, 2, 1)).toBe(1);
    expect(backfillShare(4, 2, 4)).toBe(2);
    expect(BackfillMaxShare.parse(undefined)).toBe(0);
    expect(BackfillMaxShare.parse('3')).toBe(3);
    for (const value of [-1, 5, 1.5, 'bad'])
      expect(BackfillMaxShare.safeParse(value).success).toBe(false);
  });
  it('builds one parameterised statement and refuses unexpected schema names', () => {
    expect(backfillHeadsSql('custom_boss')).toContain('custom_boss.job');
    expect(backfillHeadsSql('custom_boss')).toContain('name = $1');
    expect(() => backfillHeadsSql('bad;schema')).toThrow('unexpected pg-boss schema');
    expect(() => backfillHeadsSql('custom_boss', 0)).toThrow('unexpected head limit');
  });
  it('gives a waiting workspace a slot ahead of an older backlog from one already at its share', async () => {
    const f = fixture();
    for (let n = 1; n <= 6; n++) f.queue('big', `big-${n}`);
    f.queue('small', 'small-1');
    const claimed = [await f.take(), await f.take(), await f.take(), await f.take()];
    // Oldest first up to the big workspace's share of two, then the waiting
    // workspace, then a borrowed slot once nobody below its share is waiting.
    // Oldest-first alone would give all four to the older backlog.
    expect(claimed.map((head) => head?.workspace)).toEqual(['big', 'big', 'small', 'big']);
    expect(f.running.filter((head) => head.workspace === 'big')).toHaveLength(3);
    // Every instance-wide slot is taken: no claim is attempted.
    f.fetch.mockClear();
    expect(await f.take()).toBeUndefined();
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it('lets a lone workspace borrow every slot', async () => {
    const f = fixture();
    for (let n = 1; n <= 6; n++) f.queue('only', `only-${n}`);
    const claimed = await Promise.all(Array.from({ length: 6 }, f.take));
    expect(claimed.filter(Boolean)).toHaveLength(4);
    expect(claimed.slice(4)).toEqual([undefined, undefined]);
  });
  it('holds a workspace to a configured ceiling while another workspace is waiting', async () => {
    const f = fixture({ maximum: 1 });
    for (let n = 1; n <= 4; n++) f.queue('big', `big-${n}`);
    f.queue('small', 'small-1');
    f.queue('small', 'small-2');
    const claimed = [await f.take(), await f.take()];
    expect(claimed.map((head) => head?.workspace).sort()).toEqual(['big', 'small']);
    // Both at their ceiling of one: the spare slots are borrowed, never stranded.
    expect((await f.take())?.workspace).toBeDefined();
  });
  it('serves a short-page connection many times while a long page holds its turn', async () => {
    // One instance-wide slot makes the order visible: oldest-first would alternate.
    const f = fixture({ global: 1 });
    f.queue('github', 'long');
    f.queue('discourse', 'short');
    const first = await f.take();
    expect(first?.connection).toBe('long');
    f.finish(first, 160);
    f.queue('github', 'long');
    const order: string[] = [];
    for (let n = 0; n < 12; n++) {
      const head = await f.take();
      if (!head) throw new Error('no page claimed');
      order.push(head.connection);
      f.finish(head, head.connection === 'long' ? 160 : 2);
      f.queue(head.workspace, head.connection);
    }
    // 160 seconds of long page buys the short connection 80 two-second pages,
    // not one: the first twelve claims after it all go to the short walk.
    expect(order).toEqual(Array(12).fill('short'));
  });
  it('orders connections inside one workspace by their own slot time', async () => {
    const f = fixture({ global: 1 });
    f.queue('w', 'slow');
    f.queue('w', 'quick');
    f.finish(await f.take(), 60);
    f.queue('w', 'slow');
    const order: string[] = [];
    for (let n = 0; n < 4; n++) {
      const head = await f.take();
      if (!head) throw new Error('no page claimed');
      order.push(head.connection);
      f.finish(head, 1);
      f.queue('w', head.connection);
    }
    expect(order).toEqual(['quick', 'quick', 'quick', 'quick']);
  });
  it('starts a newcomer level with the least-served contender instead of at zero', async () => {
    const f = fixture({ global: 1 });
    f.queue('old', 'old-1');
    for (let n = 0; n < 10; n++) {
      const head = await f.take();
      f.finish(head, 100);
      f.queue('old', 'old-1');
    }
    f.queue('new', 'new-1');
    const order: string[] = [];
    for (let n = 0; n < 6; n++) {
      const head = await f.take();
      if (!head) throw new Error('no page claimed');
      order.push(head.workspace);
      f.finish(head, 10);
      f.queue(head.workspace, head.connection);
    }
    // A thousand seconds of history does not hand the newcomer the next hundred pages.
    expect(order).toEqual(['old', 'new', 'old', 'new', 'old', 'new']);
  });
  it('tries the next candidate when another process wins the selected page', async () => {
    const f = fixture();
    const lost = f.queue('a', 'a-1');
    f.queue('b', 'b-1');
    f.lost.add(lost.id);
    expect((await f.take())?.connection).toBe('b-1');
    expect(f.fetch.mock.calls.map(([, options]) => options.jobIds)).toEqual([[lost.id], ['b-1-2']]);
    expect(f.fetch.mock.calls.every(([, options]) => options.batchSize === 1)).toBe(true);
  });
  it('borrows a spare slot when every head below its share loses the claim', async () => {
    const f = fixture();
    f.queue('big', 'big-1');
    f.queue('big', 'big-2');
    await f.take();
    await f.take();
    const blocked = f.queue('small', 'small-1');
    const spare = f.queue('big', 'big-3');
    // pg-boss refuses the waiting workspace's page (a concurrent cancellation, or
    // another process won it): the slot goes to the borrower, not idle.
    f.lost.add(blocked.id);
    f.fetch.mockClear();
    expect((await f.take())?.id).toBe(spare.id);
    expect(f.fetch.mock.calls.map(([, options]) => options.jobIds)).toEqual([
      [blocked.id],
      [spare.id],
    ]);
  });
  it('counts a page lost to another process against its workspace before trying more of it', async () => {
    const f = fixture();
    // Another process runs a-1 and, from the same snapshot, wins a-2 as well.
    f.running.push({ id: 'a-1', workspace: 'a', connection: 'a-1' });
    const won = f.queue('a', 'a-2');
    f.queue('a', 'a-3');
    f.queue('b', 'b-1');
    f.lost.add(won.id);
    // a now holds its share of two: the slot goes to b, not to a third page of a.
    expect((await f.take())?.connection).toBe('b-1');
  });
  it('levels a new connection with its own workspace, not with pages running elsewhere', async () => {
    const f = fixture();
    // Other processes run one page each for three other workspaces, seen from the start.
    for (const w of ['b', 'c', 'd']) f.running.push({ id: `${w}-1`, workspace: w, connection: w });
    f.queue('a', 'old');
    f.finish(await f.take(), 100);
    f.queue('a', 'old');
    f.queue('a', 'new');
    const order: string[] = [];
    for (let n = 0; n < 4; n++) {
      const head = await f.take();
      if (!head) throw new Error('no page claimed');
      order.push(head.connection);
      f.finish(head, 10);
      f.queue(head.workspace, head.connection);
    }
    // Levelled with the other workspaces' unseen connections (zero here), the
    // newcomer would take the next ten turns from the incumbent.
    expect(order).toEqual(['old', 'new', 'old', 'new']);
  });
  it('ignores a late release from a previous attempt of the same job', async () => {
    const f = fixture({ global: 1 });
    const page = f.queue('w', 'slow');
    f.queue('w', 'quick');
    const [original] = await f.fair.fetch({});
    if (!original) throw new Error('missing first attempt');
    // The retry reuses the job ID and is claimed before the expired handler exits.
    f.running.pop();
    f.ready.unshift(page);
    const retry = await f.take();
    expect(retry).toBe(page);
    f.fair.release(original.id, original);
    f.finish(retry, 60);
    f.ready.unshift(page);
    // The retry still incurred a minute of slot time despite the stale release.
    expect((await f.take())?.connection).toBe('quick');
  });
  it('treats a unique-key race on the claim as a lost claim and keeps the transaction', async () => {
    const f = fixture();
    f.queue('a', 'a-1');
    f.queue('b', 'b-1');
    const statements: string[] = [];
    const query = f.client.query;
    f.client.query = (text: string, values?: unknown[]) => {
      statements.push(text);
      return query(text, values);
    };
    f.fetch.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key value violates unique constraint "job_i2"'), {
        code: '23505',
      }),
    );
    expect((await f.take())?.connection).toBe('b-1');
    expect(statements).toContain('ROLLBACK TO SAVEPOINT backfill_claim');
    expect(statements).toContain('RELEASE SAVEPOINT backfill_claim');
    expect(f.client.release).toHaveBeenLastCalledWith(false);
  });
  it('discards a failed claim transaction and lets the next poll through', async () => {
    const f = fixture();
    const page = f.queue('w', 'c');
    f.fetch.mockRejectedValueOnce(new Error('connection lost'));
    await expect(f.take()).rejects.toThrow('connection lost');
    expect(f.client.release).toHaveBeenCalledWith(true);
    expect(await f.take()).toBe(page);
    expect(f.client.release).toHaveBeenLastCalledWith(false);
  });
  it('asks the database to skip the backlog sort while every slot is taken', async () => {
    expect(backfillHeadsSql('custom_boss')).not.toContain('$2');
    expect(backfillHeadsSql('custom_boss', 256, true)).toContain(
      '(SELECT count(*) FROM running) < $2',
    );
    const f = fixture({ global: 3 });
    f.queue('a', 'a-1');
    await f.take();
    expect(f.executeSql.mock.calls[0]?.slice(1)).toEqual([['ingest.backfill_page', 3]]);
  });
  it('passes the native fetch options through and claims nothing once stopped', async () => {
    const f = fixture();
    f.queue('a', 'a-1');
    await f.take();
    expect(f.fetch.mock.calls[0]?.[1]).toMatchObject({ groupConcurrency: 4 });
    f.queue('a', 'a-2');
    f.fair.stop();
    expect(await f.take()).toBeUndefined();
    f.fair.release('unknown');
  });
});
