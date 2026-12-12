import type { FetchOptions, Job, PgBoss } from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';
import {
  createInboundFairShare,
  InboundMaxShare,
  inboundShare,
  inboundWorkspaceHeadsSql,
  inboundWorkspaceProbeSql,
} from '../src/inbound-fair-share.js';

function fixture(initial: string[], maximum = 0) {
  let time = 0;
  let next = 0;
  const workspaces = [...initial];
  const heads = [...initial];
  const executeSql = vi.fn(async (sql: string) => ({
    rows:
      sql === inboundWorkspaceProbeSql('custom_boss')
        ? workspaces.slice(0, 2).map((workspace) => ({ workspace }))
        : heads.map((workspace) => ({ workspace, id: `${workspace}-head` })),
  }));
  const send = vi.fn();
  const fetch = vi.fn(async (_name: string, options: FetchOptions) => {
    const workspaceId = options.jobIds?.[0]?.replace(/-head$/, '') ?? workspaces[0];
    if (!workspaceId) return [];
    return [{ id: String(++next), data: { workspaceId } }] as Job<unknown>[];
  });
  const boss = { getDb: () => ({ executeSql }), send, fetch } as unknown as PgBoss;
  const admission = createInboundFairShare(boss, 'custom_boss', 8, maximum, () => time);
  const take = async () => (await admission.fetch({ groupConcurrency: 1 }))[0];
  const release = (row: Job<unknown> | undefined) => {
    if (row) admission.release(row.id);
  };
  return {
    take,
    release,
    executeSql,
    send,
    fetch,
    workspaces,
    heads,
    tick: () => {
      time += 500;
    },
    workspace: (row: Job<unknown> | undefined) =>
      (row?.data as { workspaceId: string })?.workspaceId,
  };
}

describe('inbound workspace selection before fetch', () => {
  it.each([
    [1, 8],
    [2, 4],
    [3, 3],
    [8, 1],
    [20, 1],
  ])('%i workspaces receive a maximum of %i slots', (workspaces, share) => {
    expect(inboundShare(8, workspaces)).toBe(share);
  });
  it('a configured ceiling lowers only the contended share', () => {
    expect(inboundShare(8, 1, 1)).toBe(8);
    expect(inboundShare(8, 2, 2)).toBe(2);
    expect(inboundShare(8, 4, 8)).toBe(2);
    expect(InboundMaxShare.parse(undefined)).toBe(0);
    expect(InboundMaxShare.parse('3')).toBe(3);
    for (const value of [-1, 9, 1.5, 'bad'])
      expect(InboundMaxShare.safeParse(value).success).toBe(false);
  });
  it('gives a lone workspace all slots with no head query and one cheap probe per 500ms', async () => {
    const f = fixture(['a'], 1);
    const running = await Promise.all(Array.from({ length: 8 }, f.take));
    expect(running.every(Boolean)).toBe(true);
    expect(f.executeSql).toHaveBeenCalledTimes(1);
    expect(f.executeSql).toHaveBeenCalledWith(inboundWorkspaceProbeSql('custom_boss'), []);
    expect(await f.take()).toBeUndefined();
    for (let n = 0; n < 100; n++) {
      f.release(running[0]);
      running[0] = await f.take();
    }
    expect(f.executeSql).toHaveBeenCalledTimes(1);
    f.tick();
    f.release(running[0]);
    await f.take();
    expect(f.executeSql).toHaveBeenCalledTimes(2);
    expect(f.fetch.mock.calls.every(([, options]) => !options.jobIds)).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
  });
  it('keeps native fetches parallel on the cached single-workspace path', async () => {
    const f = fixture(['a']);
    f.release(await f.take());
    f.fetch.mockClear();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.fetch.mockImplementation(async () => {
      await gate;
      return [];
    });
    const pending = Array.from({ length: 8 }, f.take);
    expect(f.fetch).toHaveBeenCalledTimes(8);
    expect(await f.take()).toBeUndefined();
    expect(f.executeSql).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all(pending);
  });
  it('reserves at fetch, alternates contenders and never overclaims during concurrent calls', async () => {
    const f = fixture(['a', 'b']);
    const rows = await Promise.all(Array.from({ length: 12 }, f.take));
    expect(rows.slice(0, 8).map(f.workspace)).toEqual(['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b']);
    expect(rows.slice(8)).toEqual([undefined, undefined, undefined, undefined]);
    expect(f.fetch).toHaveBeenCalledTimes(8);
    expect(f.fetch.mock.calls.every(([, options]) => options.groupConcurrency === 1)).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
  });
  it('serves the newer contender within three admissions with seven slots held', async () => {
    const f = fixture(['held']);
    const held = await Promise.all(Array.from({ length: 7 }, f.take));
    f.workspaces.push('old-a', 'old-b', 'new');
    f.heads.splice(0, f.heads.length, 'old-a', 'old-b', 'new');
    f.tick();
    const order: string[] = [];
    for (let n = 0; n < 12; n++) {
      const row = await f.take();
      order.push(f.workspace(row));
      f.release(row);
    }
    expect(order).toEqual(Array.from({ length: 4 }, () => ['old-a', 'old-b', 'new']).flat());
    expect(order.indexOf('new') + 1).toBeLessThanOrEqual(3);
    expect(f.send).not.toHaveBeenCalled();
    held.forEach(f.release);
  });
  it('borrows every free slot when B is active but has no runnable head; zero requeues', async () => {
    const f = fixture(['b']);
    const b = await f.take();
    f.workspaces.splice(0, 1, 'a');
    f.heads.splice(0, 1, 'a');
    f.tick();
    const running = await Promise.all(Array.from({ length: 7 }, f.take));
    expect(running.map(f.workspace)).toEqual(Array(7).fill('a'));
    // Hundreds of replacements while B remains active do not spin or insert.
    for (let n = 0; n < 400; n++) {
      f.release(running[0]);
      running[0] = await f.take();
      expect(f.workspace(running[0])).toBe('a');
    }
    expect(f.send).not.toHaveBeenCalled();
    expect(f.executeSql.mock.calls.every(([sql]) => !/INSERT|UPDATE/.test(sql))).toBe(true);
    f.release(b);
  });
  it('keeps fairness requeue rate at zero even with runnable competing heads', async () => {
    const f = fixture(['a', 'b']);
    const rows = await Promise.all(Array.from({ length: 8 }, f.take));
    for (let n = 0; n < 200; n++) {
      f.release(rows[n % 8]);
      rows[n % 8] = await f.take();
    }
    expect(f.send).not.toHaveBeenCalled();
    expect(f.fetch).toHaveBeenCalledTimes(208);
    expect(f.executeSql.mock.calls.every(([sql]) => !/INSERT|UPDATE/.test(sql))).toBe(true);
  });
  it('releases idempotently, including invalid payloads, and does not poison the gate on errors', async () => {
    const f = fixture(['a', 'b']);
    f.executeSql.mockRejectedValueOnce(new Error('discovery unavailable'));
    await expect(f.take()).rejects.toThrow('discovery unavailable');
    f.fetch.mockRejectedValueOnce(new Error('claim unavailable'));
    await expect(f.take()).rejects.toThrow('claim unavailable');
    f.fetch.mockResolvedValueOnce([{ id: 'malformed', data: null }] as Job<unknown>[]);
    const malformed = await f.take();
    f.release(malformed);
    f.release(malformed);
    const rows = await Promise.all(Array.from({ length: 8 }, f.take));
    expect(rows.every(Boolean)).toBe(true);
  });
  it('tries the next contender if another process wins the selected head', async () => {
    const f = fixture(['a', 'b']);
    f.fetch.mockResolvedValueOnce([]);
    expect(f.workspace(await f.take())).toBe('b');
    expect(f.workspace(await f.take())).toBe('a');
    expect(f.fetch.mock.calls.map(([, options]) => options.jobIds)).toEqual([
      ['a-head'],
      ['b-head'],
      ['a-head'],
    ]);
    expect(f.send).not.toHaveBeenCalled();
  });
  it('returns to the native hot path after the other workspace drains', async () => {
    const f = fixture(['a', 'b']);
    const rows = await Promise.all(Array.from({ length: 8 }, f.take));
    rows.forEach(f.release);
    f.workspaces.splice(1);
    f.heads.splice(1);
    f.tick();
    f.executeSql.mockClear();
    const alone = await Promise.all(Array.from({ length: 8 }, f.take));
    expect(alone.map(f.workspace)).toEqual(Array(8).fill('a'));
    expect(f.executeSql).toHaveBeenCalledTimes(1);
    expect(f.fetch.mock.lastCall?.[1].jobIds).toBeUndefined();
  });
  it('checks active subjects before receipt lookup and rejects unsafe schemas', () => {
    const sql = inboundWorkspaceHeadsSql('custom_boss');
    expect(sql).toContain("coalesce(group_id, '') > s.subject");
    expect(sql.indexOf('runnable AS MATERIALIZED')).toBeLessThan(sql.indexOf('SELECT j.id'));
    expect(() => inboundWorkspaceHeadsSql('bad; schema')).toThrow('unexpected');
    expect(() => inboundWorkspaceProbeSql('bad; schema')).toThrow('unexpected');
  });
  it('orders the correlated candidate by workspace, subject and due time without a name key', () => {
    const sql = inboundWorkspaceHeadsSql('custom_boss');
    const candidate = sql.slice(sql.indexOf('SELECT j.id'));
    expect(candidate).toContain("name = 'ingest.inbound' AND state < 'active' AND NOT blocked");
    expect(candidate).toContain("coalesce(data->>'workspaceId', '') = w.workspace");
    expect(candidate).toContain("coalesce(group_id, '') = s.subject");
    expect(candidate).toContain(
      "ORDER BY coalesce(data->>'workspaceId', ''), coalesce(group_id, ''), j.start_after, j.id LIMIT 1",
    );
  });
  it('uses leading workspace keys for discovery and the due-time probe', () => {
    const probe = inboundWorkspaceProbeSql('custom_boss');
    const heads = inboundWorkspaceHeadsSql('custom_boss');
    for (const sql of [probe, heads]) {
      expect(sql).toContain("ORDER BY coalesce(data->>'workspaceId', '') LIMIT 1");
      expect(sql).toContain("name = 'ingest.inbound' AND state < 'active' AND NOT blocked");
      expect(sql).not.toMatch(/ORDER BY (?:j\.)?name/);
    }
    expect(probe).toContain("coalesce(data->>'workspaceId', '') > first.workspace");
    expect(heads).toContain("coalesce(data->>'workspaceId', '') > w.workspace");
    expect(heads).toContain(
      "coalesce(data->>'workspaceId', '') = w.workspace ORDER BY coalesce(group_id, '') LIMIT 1",
    );
    const due = heads.slice(
      heads.indexOf('due_workspaces AS'),
      heads.indexOf('SELECT w.workspace'),
    );
    expect(due).toContain("data->>'workspaceId' = w.workspace AND start_after <= now()");
    expect(due).toContain('ORDER BY start_after, id LIMIT 1');
  });
});
