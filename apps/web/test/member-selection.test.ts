import { beforeEach, expect, it, vi } from 'vitest';
import {
  collectMemberIds,
  SELECT_ALL_LIMIT,
  SelectAllRefusedError,
} from '../src/api/queries/members.js';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../src/api/client.js', () => ({
  api: { GET: get },
  unwrap: (value: unknown) => value,
  BASE_URL: 'http://ocmgr.test/',
}));

beforeEach(() => get.mockReset());

it('refuses a walk when its current total has grown beyond the displayed count and cap', async () => {
  get.mockResolvedValue({ members: [{ memberId: 'one' }], total: 10_001 });
  await expect(collectMemberIds({}, 9_999)).rejects.toBeInstanceOf(SelectAllRefusedError);
  expect(get).toHaveBeenCalledTimes(1);
});

function walkAtLimit(more: boolean) {
  let page = 0;
  get.mockImplementation(async () => {
    const start = page++ * 200;
    return {
      members: Array.from({ length: 200 }, (_, i) => ({ memberId: `member-${start + i}` })),
      total: SELECT_ALL_LIMIT,
      ...(start + 200 < SELECT_ALL_LIMIT || more ? { nextCursor: `page-${page}` } : {}),
    };
  });
}

it('refuses an incomplete walk at the cap and reports its count as a lower bound', async () => {
  walkAtLimit(true);
  await expect(collectMemberIds({}, SELECT_ALL_LIMIT)).rejects.toThrow('at least 10,001');
  expect(get).toHaveBeenCalledTimes(50);
});

it('accepts exactly the cap when the final page completes the walk', async () => {
  walkAtLimit(false);
  const selected = await collectMemberIds({}, SELECT_ALL_LIMIT);
  expect(selected).toHaveLength(SELECT_ALL_LIMIT);
  expect(new Set(selected).size).toBe(SELECT_ALL_LIMIT);
  expect(get).toHaveBeenCalledTimes(50);
});

it('refuses a capped total on the first response before accumulating members', async () => {
  get.mockResolvedValue({
    members: [{ memberId: 'one' }],
    total: SELECT_ALL_LIMIT,
    totalCapped: true,
    nextCursor: 'more',
  });
  await expect(collectMemberIds({}, SELECT_ALL_LIMIT)).rejects.toThrow('at least 10,001');
  expect(get).toHaveBeenCalledTimes(1);
});

it('refuses an already displayed capped total without fetching', async () => {
  await expect(collectMemberIds({}, SELECT_ALL_LIMIT, true)).rejects.toThrow('at least 10,001');
  expect(get).not.toHaveBeenCalled();
});
