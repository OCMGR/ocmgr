import { MembersBusyError, type TenantDb, type TenantTx } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import { IdentityMembershipChanged, lockIdentityMembers } from '../src/ingest-member-locks.js';
import { ingestTransaction } from '../src/ingest-transaction.js';

it('retries ownership races in shared transactions, then falls back to exclusive', async () => {
  const tenant = vi.fn(async (_ws, fn) => fn({}));
  const db = { tenant } as unknown as TenantDb;
  const modes: string[] = [];
  expect(
    await ingestTransaction(db, 'workspace', async (_tx, mode) => {
      modes.push(mode);
      if (mode === 'shared') throw new IdentityMembershipChanged();
      return 'committed';
    }),
  ).toBe('committed');
  expect(modes).toEqual(['shared', 'shared', 'shared', 'exclusive']);
});

it('converges on the first shared retry and never retries an unrelated failure', async () => {
  const tenant = vi.fn(async (_ws, fn) => fn({}));
  const db = { tenant } as unknown as TenantDb;
  let attempts = 0;
  await ingestTransaction(db, 'workspace', async (_tx, mode) => {
    expect(mode).toBe('shared');
    if (attempts++ === 0) throw new IdentityMembershipChanged();
  });
  expect(attempts).toBe(2);
  await expect(
    ingestTransaction(db, 'workspace', async () => {
      throw new Error('provider-independent failure');
    }),
  ).rejects.toThrow('provider-independent failure');
  expect(tenant).toHaveBeenCalledTimes(3);
});

it('checks late ownership against the original set without taking another member lock', async () => {
  const high = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const low = '00000000-0000-4000-8000-000000000001';
  const where = vi.fn().mockResolvedValue([{ id: 'identity', memberId: high }]);
  const tx = { select: vi.fn(() => ({ from: () => ({ where }) })) } as unknown as TenantTx;
  const lockedMembers = new Set([high]);
  expect(await lockIdentityMembers(tx, ['identity'], undefined, { lockedMembers })).toEqual(
    new Map([['identity', high]]),
  );
  // Covers both the ownership recheck and an ON CONFLICT winner first visible
  // after the initial set: a lower owner is never locked in this attempt.
  where.mockResolvedValueOnce([{ id: 'identity', memberId: low }]);
  await expect(
    lockIdentityMembers(tx, ['identity'], undefined, { lockedMembers }),
  ).rejects.toBeInstanceOf(IdentityMembershipChanged);
  where.mockResolvedValue([{ id: 'newly-visible', memberId: low }]);
  await expect(
    lockIdentityMembers(tx, ['newly-visible'], undefined, { lockedMembers }),
  ).rejects.toBeInstanceOf(IdentityMembershipChanged);
  // Private singleton INSERTs are the only permitted expansion.
  lockedMembers.add(low);
  expect(await lockIdentityMembers(tx, ['newly-visible'], undefined, { lockedMembers })).toEqual(
    new Map([['newly-visible', low]]),
  );
});

it('backs off only after rollback and retries the prepared commit with a fresh lock set', async () => {
  let active = false;
  const tenant = vi.fn(async (_ws, run) => {
    expect(active).toBe(false);
    active = true;
    try {
      return await run({});
    } finally {
      active = false;
    }
  });
  const db = { tenant } as unknown as TenantDb;
  const commit = vi.fn().mockRejectedValueOnce(new MembersBusyError()).mockResolvedValue('ok');
  await expect(ingestTransaction(db, 'workspace', commit, { memberBusyRetries: 1 })).resolves.toBe(
    'ok',
  );
  expect(tenant).toHaveBeenCalledTimes(2);
  expect(active).toBe(false);
  const busy = vi.fn().mockRejectedValue(new MembersBusyError());
  await expect(
    ingestTransaction(db, 'workspace', busy, { memberBusyRetries: 1 }),
  ).rejects.toBeInstanceOf(MembersBusyError);
  expect(busy).toHaveBeenCalledTimes(2);
});
