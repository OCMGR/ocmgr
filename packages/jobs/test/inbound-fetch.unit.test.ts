import { describe, expect, it, vi } from 'vitest';

// Exercise the installed patch, not a copy of its SQL or worker loop.
const base = import.meta.resolve('pg-boss');
const { fetchNextJob } = await import(new URL('./plans.js', base).href);
const { default: Manager } = await import(new URL('./manager.js', base).href);
const { checkFetchArgs } = await import(new URL('./attorney.js', base).href);

describe('pg-boss inbound fetch extension', () => {
  it('binds exact IDs while retaining due, blocked, group and native locking predicates', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const query = fetchNextJob({
      schema: 'custom_boss',
      table: 'job',
      name: 'ingest.inbound',
      policy: 'short',
      limit: 1,
      groupConcurrency: 1,
      jobIds: [id],
      minPriority: 2,
    });
    expect(query.text).toContain('j.id = ANY($1::uuid[])');
    expect(query.values[0]).toEqual([id]);
    expect(query.text).toContain('FOR UPDATE OF j SKIP LOCKED');
    expect(query.text).toContain('start_after');
    expect(query.text).toContain('NOT j.blocked');
    expect(query.text).toContain('group_id');
    expect(query.text).toContain('j.priority >= $3::int');
    expect(query.values.slice(1)).toEqual([1, 2]);
  });
  it('an empty ID list claims nothing and omission leaves other queues unfiltered', () => {
    const options = { schema: 'pgboss', table: 'job', name: 'other', policy: 'short', limit: 1 };
    expect(fetchNextJob({ ...options, jobIds: [] }).values).toEqual([[]]);
    expect(fetchNextJob(options).text).not.toContain('j.id = ANY');
    expect(() => checkFetchArgs('ingest.inbound', { jobIds: 'not-an-array' })).toThrow();
  });
  it('work uses the selection hook only when supplied, with no callback or success for empty fetches', async () => {
    const manager = new Manager({}, {});
    const native = vi.spyOn(manager, 'fetch').mockResolvedValue([]);
    const selected = vi.fn(async () => []);
    const handler = vi.fn(async () => []);
    try {
      await manager.work(
        'ingest.inbound',
        { fetch: selected, groupConcurrency: 1, localConcurrency: 8 },
        handler,
      );
      await manager.work('other', {}, handler);
      expect(selected).toHaveBeenCalledTimes(8);
      expect(selected).toHaveBeenCalledWith(
        expect.objectContaining({ groupConcurrency: 1, batchSize: 1 }),
      );
      expect(native).toHaveBeenCalledTimes(1);
      expect(native.mock.calls[0]?.[0]).toBe('other');
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await Promise.all(
        manager.getWorkers().map((worker: { stop(): Promise<void> }) => worker.stop()),
      );
    }
  });
});
