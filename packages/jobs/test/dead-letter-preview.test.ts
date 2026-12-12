import { expect, it, vi } from 'vitest';
import { type OpsDb, previewDeadLetters } from '../src/ops.js';

it('filters retries by dead queue, source and IDs before applying the requested limit', async () => {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ present: true }] })
    .mockResolvedValueOnce({ rows: [{ source_name: 'route.deliver' }, { source_name: null }] });
  const ids = ['00000000-0000-4000-8000-000000000001'];
  expect(
    await previewDeadLetters({ query } as OpsDb, 'retry', {
      ids,
      queue: 'route.deliver',
      limit: 2,
    }),
  ).toBe(1);
  const [sql, parameters] = query.mock.calls[1] ?? [];
  expect(sql).toContain(
    "name = $1 and state = 'created' and id = any($2::uuid[]) and source_name = $3",
  );
  expect(sql).toContain('order by created_on limit 2');
  expect(parameters).toEqual(['dead', ids, 'route.deliver']);
});

it.each([
  ['retry', undefined, 100],
  ['retry', 5000, 1000],
  ['purge', undefined, 1000],
] as const)(
  'uses the %s execution bound with requested limit %s',
  async (operation, limit, expected) => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ present: true }] })
      .mockResolvedValueOnce({ rows: [{ source_name: null }, { source_name: 'route.deliver' }] });
    expect(
      await previewDeadLetters({ query } as OpsDb, operation, limit === undefined ? {} : { limit }),
    ).toBe(operation === 'purge' ? 2 : 1);
    expect(query.mock.calls[1]?.[0]).toContain(`limit ${expected}`);
  },
);

it('returns zero without querying jobs when the queue is not installed', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ present: false }] });
  expect(await previewDeadLetters({ query } as OpsDb, 'purge')).toBe(0);
  expect(query).toHaveBeenCalledTimes(1);
});
